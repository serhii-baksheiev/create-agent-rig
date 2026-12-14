import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 group G8 (outside checks, owner refinement 2) —
 * `runner/checks.mjs`. Each test imports it fresh inside the `it`, so a
 * module-load failure in one test never hides the others.
 *
 * Pinned surface this file requires (RP-619-plan.md section 1,
 * "scripts/runner/checks.mjs"):
 *
 *   runOutsideChecks({ git, spawn, worktree, baseSha, pushedHead, checkRun,
 *                       attemptDir, timeoutS, graceS }) ->
 *     { ran: boolean, reason: string, results: { name: string, ok: boolean,
 *                                                 reason?: string }[] }
 *
 * where:
 *   - `git` is the same `(args, { cwd }) => { status, stdout }` port every
 *     other runner module in this PR takes (`attribution.mjs`,
 *     `observer.mjs`'s sibling tests) — used here for
 *     `git status --porcelain` (worktree clean), `git rev-parse HEAD`
 *     (pushed-head match) and `git show <baseSha>:.claude/hooks/dod-checks.json`
 *     (the base-sha read, owner refinement 2);
 *   - `spawn` is `(argv: string[], options: { cwd, env }) => { status:
 *     number }` — the one-call-per-command port this file fakes to pin the
 *     exact `check-run` invocation, never a real child process;
 *   - `readCheckCursor` is `({ attemptDir }) => last journal sequence` before
 *     each spawn, and `readCheckResult` is `({ attemptDir, name, afterSeq })
 *     => native check-result event | null` after it. A zero check-run exit is
 *     green only when its own named report has a sequence strictly after that
 *     cursor and proves the process group and output scan are safe; an older
 *     report, including one with the same name, can never stand in for it;
 *   - `checkRun` is the absolute path to `check-run.mjs`, used to build each
 *     command's argv (`node <checkRun> --name dod-<n> --timeout <timeoutS>
 *     --grace <graceS> -- /bin/sh -c <cmd>` — RP-619.md item e plus the
 *     plan's G8 bullet, which adds `--grace` to the item-e quote);
 *   - `attemptDir` is the per-attempt directory each spawned check-run gets
 *     as `RIG_RUN_DIR` (`run-journal.mjs`'s own convention, item d).
 *
 * The rules this file pins, each isolated so loosening it alone turns the
 * matching test red:
 *   - a dirty attempt worktree is never checked (`ran: false`, the reason
 *     names it), and `spawn` is never called;
 *   - a worktree `HEAD` that does not equal the pushed head is never
 *     checked, and `spawn` is never called;
 *   - `dod-checks.json` is read at `baseSha` via `git show`, not from the
 *     worktree's own working tree — a real temporary repo proves the
 *     session's own edit of the file (committed on top of `baseSha`) is
 *     ignored;
 *   - an empty list, or no `dod-checks.json` at `baseSha` at all, is
 *     `ran: false` (unchecked), never a vacuous green;
 *   - each surviving command is spawned through `check-run` exactly once,
 *     as `dod-<n>` (zero-based), with `--timeout`/`--grace`, in the attempt
 *     worktree's own cwd, with `RIG_RUN_DIR` set to `attemptDir`;
 *   - a red check (nonzero `status`) or a check-run that could not even be
 *     spawned (the port throws) is never `ok`, and the result names which
 *     one happened — `ran` stays `true`, because the outside-check attempt
 *     itself did happen; it is the per-check `results` entries that record
 *     the failure, exactly the shape `observer.mjs`'s `outcomeOf` already
 *     takes as `checks`.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const checksModuleUrl = pathToFileURL(path.join(runnerDir, 'checks.mjs')).href;
const load = () => import(checksModuleUrl);

const CHECK_RUN_PATH = path.join(scriptsDir, 'check-run.mjs');

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

/** The real `git` port, matching every other runner module's own shape. */
const gitPort = (args: string[], { cwd }: { cwd: string }): { status: number; stdout: string } => {
  try {
    const stdout = execFileSync(
      'git',
      ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
      { cwd, encoding: 'utf8', env: withoutGitLocation(), timeout: 10_000 },
    );
    return { status: 0, stdout };
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string };
    return { status: typeof err.status === 'number' ? err.status : 1, stdout: err.stdout ?? '' };
  }
};

const gitOk = (args: string[], cwd: string): string => {
  const result = gitPort(args, { cwd });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd} (status ${result.status}): ${result.stdout}`,
    );
  }
  return result.stdout.trim();
};

/** A fake `git` port that answers a fixed table of calls and throws on anything unexpected. */
const fakeGit = (table: Record<string, { status: number; stdout: string }>) => (args: string[]) => {
  const key = args.join(' ');
  const hit = table[key];
  if (!hit) throw new Error(`fakeGit: no table entry for "${key}"`);
  return hit;
};

/** A `spawn` fake that records every call and answers from a fixed queue, one per call. */
const recordingSpawn = (answers: Array<{ status: number } | Error>) => {
  const calls: Array<{ argv: string[]; options: { cwd?: string; env?: Record<string, string> } }> =
    [];
  const spawn = (argv: string[], options: { cwd?: string; env?: Record<string, string> }) => {
    const answer = answers[calls.length];
    calls.push({ argv, options });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { spawn, calls };
};

const cleanCheckCursor = () => 0;
const cleanCheckResult = ({
  name,
  afterSeq,
}: {
  attemptDir: string;
  name: string;
  afterSeq: number;
}) => ({
  seq: afterSeq + 1,
  kind: 'check-result',
  data: {
    name,
    survivors: {
      status: 'unknown',
      remaining: [],
      processGroupEmpty: true,
      outputFileScan: 'complete',
    },
  },
});

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const dir = roots.pop();
    if (dir) await removeFixture(dir);
  }
});

describe('RP-619 G8 — runOutsideChecks: a dirty attempt worktree', () => {
  it('a dirty attempt worktree is not checked and never reads as green', async () => {
    const { runOutsideChecks } = await load();
    const git = fakeGit({
      'status --porcelain': { status: 0, stdout: ' M some-file.txt\n' },
    });
    const { spawn, calls } = recordingSpawn([]);

    const result = await runOutsideChecks({
      git,
      spawn,
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(result.ran).toBe(false);
    expect(typeof result.reason).toBe('string');
    expect(result.reason.length).toBeGreaterThan(0);
    expect(result.results).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('RP-619 G8 — runOutsideChecks: dod-checks.json is read at baseSha', () => {
  it("dod-checks.json is read at the base sha, so the session's edit of it is ignored", async () => {
    const { runOutsideChecks } = await load();
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rp619-checks-')));
    roots.push(root);
    const origin = path.join(root, 'origin.git');
    const main = path.join(root, 'main');
    const worktree = path.join(root, 'worktree');

    gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
    gitOk(['clone', '-q', origin, main], root);
    await mkdir(path.join(main, '.claude', 'hooks'), { recursive: true });
    await writeFile(path.join(main, '.claude', 'hooks', 'dod-checks.json'), '["true"]\n');
    gitOk(['add', '-A'], main);
    gitOk(['commit', '-q', '-m', 'base: dod-checks.json runs true'], main);
    gitOk(['push', '-q', '-u', 'origin', 'master'], main);
    const baseSha = gitOk(['rev-parse', 'HEAD'], main);

    gitOk(['worktree', 'add', '-q', '-b', 'runner/rp619-ab12cd34', worktree, baseSha], main);
    // The attempt (session) commit, changing the checked-out copy to run
    // "false" instead — `runOutsideChecks` must never read this version.
    await writeFile(path.join(worktree, '.claude', 'hooks', 'dod-checks.json'), '["false"]\n');
    gitOk(['add', '-A'], worktree);
    gitOk(['commit', '-q', '-m', 'attempt: edits dod-checks.json'], worktree);
    const pushedHead = gitOk(['rev-parse', 'HEAD'], worktree);

    const { spawn, calls } = recordingSpawn([{ status: 0 }]);

    const result = await runOutsideChecks({
      git: gitPort,
      spawn,
      readCheckCursor: cleanCheckCursor,
      readCheckResult: cleanCheckResult,
      worktree,
      baseSha,
      pushedHead,
      checkRun: CHECK_RUN_PATH,
      attemptDir: path.join(root, 'attempt-dir'),
      timeoutS: 300,
      graceS: 20,
    });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (!call) throw new Error('expected the outside check to be spawned');
    // The spawned shell command is the BASE version ("true"), never the
    // attempt's own edit ("false") — this is the one assertion the real git
    // repo exists to prove.
    expect(call.argv).toContain('true');
    expect(call.argv).not.toContain('false');
    expect(result.ran).toBe(true);
    expect(result.results).toEqual([{ name: 'dod-0', ok: true }]);
  });
});

describe('RP-619 G8 — runOutsideChecks: no checks to run', () => {
  it('an empty list or no dod-checks.json is ran:false (unchecked), never green', async () => {
    const { runOutsideChecks } = await load();

    const commonArgs = {
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    };

    // No dod-checks.json at baseSha at all: `git show` fails.
    const missingFile = recordingSpawn([]);
    const resultMissing = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 128, stdout: '' },
      }),
      spawn: missingFile.spawn,
      ...commonArgs,
    });
    expect(resultMissing.ran).toBe(false);
    expect(resultMissing.results).toEqual([]);
    expect(missingFile.calls).toEqual([]);

    // dod-checks.json exists at baseSha but is an empty array.
    const emptyList = recordingSpawn([]);
    const resultEmpty = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '[]\n' },
      }),
      spawn: emptyList.spawn,
      ...commonArgs,
    });
    expect(resultEmpty.ran).toBe(false);
    expect(resultEmpty.results).toEqual([]);
    expect(emptyList.calls).toEqual([]);
  });
});

describe('RP-619 G8 — runOutsideChecks: an unreadable DoD configuration', () => {
  it('malformed JSON or any non-array DoD configuration is unverifiable, not a completed check run', async () => {
    const { runOutsideChecks } = await load();
    const commonArgs = {
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    };

    for (const stdout of ['{not-json', '{}', '"pnpm test"']) {
      const child = recordingSpawn([]);
      const result = await runOutsideChecks({
        git: fakeGit({
          'status --porcelain': { status: 0, stdout: '' },
          'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
          'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout },
        }),
        spawn: child.spawn,
        ...commonArgs,
      });

      expect(result).toMatchObject({ ran: false, results: [] });
      expect(result.reason).toMatch(/invalid|unverifiable/);
      expect(child.calls).toEqual([]);
    }
  });
});

describe('RP-619 G8 — runOutsideChecks: non-runnable DoD entries', () => {
  it('refuses any entry rejected by isRunnableDodEntry, while whitespace is still executed for its shell verdict', async () => {
    const { runOutsideChecks } = await load();
    const commonArgs = {
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    };
    const gitFor = (commands: unknown[]) =>
      fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': {
          status: 0,
          stdout: JSON.stringify(commands),
        },
      });

    for (const command of [null, '', 'bad\0entry']) {
      const child = recordingSpawn([]);
      const result = await runOutsideChecks({
        git: gitFor([command]),
        spawn: child.spawn,
        ...commonArgs,
      });
      expect(result).toMatchObject({ ran: false, results: [] });
      expect(result.reason).toMatch(/invalid|unverifiable/);
      expect(child.calls).toEqual([]);
    }

    const whitespace = recordingSpawn([{ status: 7 }]);
    const result = await runOutsideChecks({
      git: gitFor([' ']),
      spawn: whitespace.spawn,
      readCheckCursor: cleanCheckCursor,
      readCheckResult: cleanCheckResult,
      ...commonArgs,
    });
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-exit-7' }],
    });
    expect(whitespace.calls).toHaveLength(1);
    const [call] = whitespace.calls;
    if (!call) throw new Error('expected the whitespace check to be spawned');
    expect(call.argv.at(-1)).toBe(' ');
  });
});

describe('RP-619 G8 — runOutsideChecks: asynchronous check-run port', () => {
  it('awaits an async spawn result before deciding that a green check is ok', async () => {
    const { runOutsideChecks } = await load();
    const calls: string[][] = [];
    const spawn = async (argv: string[]) => {
      calls.push(argv);
      return { status: 0 };
    };

    const result = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '["pnpm test"]' },
      }),
      spawn,
      readCheckCursor: cleanCheckCursor,
      readCheckResult: cleanCheckResult,
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(calls).toHaveLength(1);
    expect(result).toEqual({ ran: true, results: [{ name: 'dod-0', ok: true }] });
  });
});

describe('RP-619 G8 — runOutsideChecks: the exact check-run invocation', () => {
  it('each command runs through check-run as dod-<n> with --timeout and --grace, in the attempt worktree, with RIG_RUN_DIR set to the attempt directory', async () => {
    const { runOutsideChecks } = await load();
    const git = fakeGit({
      'status --porcelain': { status: 0, stdout: '' },
      'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
      'show sha-base0001:.claude/hooks/dod-checks.json': {
        status: 0,
        stdout: '["pnpm test:unit", "pnpm lint"]\n',
      },
    });
    const { spawn, calls } = recordingSpawn([{ status: 0 }, { status: 0 }]);

    const result = await runOutsideChecks({
      git,
      spawn,
      readCheckCursor: cleanCheckCursor,
      readCheckResult: cleanCheckResult,
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(calls).toHaveLength(2);
    const [firstCall, secondCall] = calls;
    if (!firstCall || !secondCall) throw new Error('expected both outside checks to be spawned');
    expect(firstCall.argv).toEqual([
      'node',
      CHECK_RUN_PATH,
      '--name',
      'dod-0',
      '--timeout',
      '300',
      '--grace',
      '20',
      '--',
      '/bin/sh',
      '-c',
      'pnpm test:unit',
    ]);
    expect(firstCall.options.cwd).toBe('/fake/worktree');
    expect(firstCall.options.env).toMatchObject({ RIG_RUN_DIR: '/fake/attempt-dir' });

    expect(secondCall.argv).toEqual([
      'node',
      CHECK_RUN_PATH,
      '--name',
      'dod-1',
      '--timeout',
      '300',
      '--grace',
      '20',
      '--',
      '/bin/sh',
      '-c',
      'pnpm lint',
    ]);
    expect(secondCall.options.cwd).toBe('/fake/worktree');
    expect(secondCall.options.env).toMatchObject({ RIG_RUN_DIR: '/fake/attempt-dir' });

    expect(result.ran).toBe(true);
    expect(result.results).toEqual([
      { name: 'dod-0', ok: true },
      { name: 'dod-1', ok: true },
    ]);
  });
});

describe('RP-619 G8 — runOutsideChecks: a red or unrunnable check', () => {
  it('a red check or a check-run that could not run is not ok, and the result names it', async () => {
    const { runOutsideChecks } = await load();
    const git = fakeGit({
      'status --porcelain': { status: 0, stdout: '' },
      'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
      'show sha-base0001:.claude/hooks/dod-checks.json': {
        status: 0,
        stdout: '["cmd-ok", "cmd-red", "cmd-boom"]\n',
      },
    });
    const { spawn } = recordingSpawn([
      { status: 0 },
      { status: 1 },
      new Error('ENOENT: check-run could not be spawned'),
    ]);

    const result = await runOutsideChecks({
      git,
      spawn,
      readCheckCursor: cleanCheckCursor,
      readCheckResult: cleanCheckResult,
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(result.ran).toBe(true);
    expect(result.results).toHaveLength(3);
    expect(result.results[0]).toEqual({ name: 'dod-0', ok: true });

    expect(result.results[1].name).toBe('dod-1');
    expect(result.results[1].ok).toBe(false);
    expect(typeof result.results[1].reason).toBe('string');
    expect(result.results[1].reason.length).toBeGreaterThan(0);

    expect(result.results[2].name).toBe('dod-2');
    expect(result.results[2].ok).toBe(false);
    expect(typeof result.results[2].reason).toBe('string');
    expect(result.results[2].reason.length).toBeGreaterThan(0);
    // The two failure reasons name DIFFERENT things: a check that ran and
    // came back red is not the same fact as a check-run that never started.
    expect(result.results[1].reason).not.toBe(result.results[2].reason);
  });
});

describe('RP-619 security — runOutsideChecks reads each named native report', () => {
  it('does not mark a zero-exit check green when its matching report names a surviving process', async () => {
    const { runOutsideChecks } = await load();
    const reportQueries: Array<{ attemptDir: string; name: string; afterSeq: number }> = [];
    const attemptDir = '/fake/attempt-dir';
    const staleCleanReport = {
      seq: 17,
      kind: 'check-result',
      data: {
        name: 'dod-earlier',
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
    };
    const matchingSurvivorReport = {
      seq: 18,
      kind: 'check-result',
      data: {
        name: 'dod-0',
        survivors: {
          status: 'found',
          remaining: [{ pid: 4242 }],
          processGroupEmpty: false,
          outputFileScan: 'complete',
        },
      },
    };
    const readCheckResult = ({
      attemptDir: queriedAttemptDir,
      name,
      afterSeq,
    }: {
      attemptDir: string;
      name: string;
      afterSeq: number;
    }) => {
      reportQueries.push({ attemptDir: queriedAttemptDir, name, afterSeq });
      return name === matchingSurvivorReport.data.name ? matchingSurvivorReport : staleCleanReport;
    };

    const result = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '["pnpm test"]\n' },
      }),
      spawn: recordingSpawn([{ status: 0 }]).spawn,
      readCheckCursor: ({ attemptDir: queriedAttemptDir }: { attemptDir: string }) => {
        expect(queriedAttemptDir).toBe(attemptDir);
        return staleCleanReport.seq;
      },
      readCheckResult,
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir,
      timeoutS: 300,
      graceS: 20,
    });

    expect(reportQueries).toEqual([{ attemptDir, name: 'dod-0', afterSeq: staleCleanReport.seq }]);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivors' }],
    });
  });

  it('does not mark a zero-exit check green when its matching survivor scan is unavailable', async () => {
    const { runOutsideChecks } = await load();
    const attemptDir = '/fake/attempt-dir';
    const result = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '["pnpm test"]\n' },
      }),
      spawn: recordingSpawn([{ status: 0 }]).spawn,
      readCheckCursor: () => 0,
      readCheckResult: ({
        attemptDir: queriedAttemptDir,
        name,
        afterSeq,
      }: {
        attemptDir: string;
        name: string;
        afterSeq: number;
      }) => {
        expect({ attemptDir: queriedAttemptDir, name, afterSeq }).toEqual({
          attemptDir,
          name: 'dod-0',
          afterSeq: 0,
        });
        return {
          seq: 1,
          kind: 'check-result',
          data: {
            name,
            survivors: {
              status: 'unknown',
              remaining: [],
              processGroupEmpty: null,
              outputFileScan: 'unavailable',
            },
          },
        };
      },
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir,
      timeoutS: 300,
      graceS: 20,
    });

    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivor-scan-unavailable' }],
    });
  });

  it('does not mark a zero-exit check green when the native reader has no matching report', async () => {
    const { runOutsideChecks } = await load();
    const result = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '["pnpm test"]\n' },
      }),
      spawn: recordingSpawn([{ status: 0 }]).spawn,
      readCheckCursor: () => 0,
      readCheckResult: ({
        attemptDir,
        name,
        afterSeq,
      }: {
        attemptDir: string;
        name: string;
        afterSeq: number;
      }) => {
        expect({ attemptDir, name, afterSeq }).toEqual({
          attemptDir: '/fake/attempt-dir',
          name: 'dod-0',
          afterSeq: 0,
        });
        return null;
      },
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
    });
  });

  it('does not accept a stale same-name report that predates the current check-run spawn', async () => {
    const { runOutsideChecks } = await load();
    const staleEvent = {
      seq: 41,
      kind: 'check-result',
      data: {
        name: 'dod-0',
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
    };
    const result = await runOutsideChecks({
      git: fakeGit({
        'status --porcelain': { status: 0, stdout: '' },
        'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
        'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '["pnpm test"]\n' },
      }),
      spawn: recordingSpawn([{ status: 0 }]).spawn,
      readCheckCursor: ({ attemptDir }: { attemptDir: string }) => {
        expect(attemptDir).toBe('/fake/attempt-dir');
        return staleEvent.seq;
      },
      readCheckResult: ({
        attemptDir,
        name,
        afterSeq,
      }: {
        attemptDir: string;
        name: string;
        afterSeq: number;
      }) => {
        expect({ attemptDir, name, afterSeq }).toEqual({
          attemptDir: '/fake/attempt-dir',
          name: 'dod-0',
          afterSeq: staleEvent.seq,
        });
        return staleEvent;
      },
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-stale' }],
    });
  });
});

describe('RP-619 G8 — runOutsideChecks: a HEAD that is not the pushed head', () => {
  it('a worktree HEAD different from the pushed head is not checked', async () => {
    const { runOutsideChecks } = await load();
    const git = fakeGit({
      'status --porcelain': { status: 0, stdout: '' },
      'rev-parse HEAD': { status: 0, stdout: 'sha-different0001\n' },
    });
    const { spawn, calls } = recordingSpawn([]);

    const result = await runOutsideChecks({
      git,
      spawn,
      readCheckCursor: cleanCheckCursor,
      readCheckResult: cleanCheckResult,
      worktree: '/fake/worktree',
      baseSha: 'sha-base0001',
      pushedHead: 'sha-head0001',
      checkRun: CHECK_RUN_PATH,
      attemptDir: '/fake/attempt-dir',
      timeoutS: 300,
      graceS: 20,
    });

    expect(result.ran).toBe(false);
    expect(typeof result.reason).toBe('string');
    expect(result.reason.length).toBeGreaterThan(0);
    expect(result.results).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("RP-619 r4 S1 — runOutsideChecks never hands a DoD child the runner's ambient secrets", () => {
  it('a planted secret-shaped variable never reaches the spawned DoD check env, while RIG_RUN_DIR does', async () => {
    const { runOutsideChecks } = await load();
    const git = fakeGit({
      'status --porcelain': { status: 0, stdout: '' },
      'rev-parse HEAD': { status: 0, stdout: 'sha-head0001\n' },
      'show sha-base0001:.claude/hooks/dod-checks.json': { status: 0, stdout: '["pnpm test"]\n' },
    });
    const { spawn, calls } = recordingSpawn([{ status: 0 }]);

    // Runtime-assembled fake secret values (never a real-looking literal).
    const fakeJiraToken = ['fake', 'jira', 'token', '0000'].join('-');
    const fakeGithubToken = ['fake', 'gh', 'token', '0000'].join('-');
    const plantedNames = [
      'JIRA_API_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'CLAUDE_API_KEY',
      'RIG_SECRET_X',
    ];
    const previous = new Map(plantedNames.map((name) => [name, process.env[name]]));
    process.env.JIRA_API_TOKEN = fakeJiraToken;
    process.env.GITHUB_TOKEN = fakeGithubToken;
    process.env.GH_TOKEN = fakeGithubToken;
    process.env.CLAUDE_API_KEY = fakeJiraToken;
    process.env.RIG_SECRET_X = fakeJiraToken;

    try {
      await runOutsideChecks({
        git,
        spawn,
        readCheckCursor: cleanCheckCursor,
        readCheckResult: cleanCheckResult,
        worktree: '/fake/worktree',
        baseSha: 'sha-base0001',
        pushedHead: 'sha-head0001',
        checkRun: CHECK_RUN_PATH,
        attemptDir: '/fake/attempt-dir',
        timeoutS: 300,
        graceS: 20,
      });
    } finally {
      for (const name of plantedNames) {
        const original = previous.get(name);
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
      }
    }

    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (!call) throw new Error('expected the outside check to be spawned');
    const env = call.options.env ?? {};
    for (const name of plantedNames) {
      expect(env).not.toHaveProperty(name);
    }
    expect(env).toMatchObject({ RIG_RUN_DIR: '/fake/attempt-dir' });
  });
});
