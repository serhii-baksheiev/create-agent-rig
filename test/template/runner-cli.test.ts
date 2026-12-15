import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-619 — the actual runner entry point, not injected loop ports.
 *
 * Every invocation is exactly `node .claude/scripts/runner/runner.mjs` from a
 * private copied template rig. The only configuration source is that rig's
 * main-checkout `.claude/runner.json`; `RIG_RUN_DIR` is the pre-created native
 * journal directory already used by the loop contract, never a CLI flag.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const unattendedFlagModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const loadUnattended = () => import(unattendedFlagModuleUrl);
const roots: string[] = [];
const DOD_COMMAND = 'node -e "process.exit(0)"';
const FAKE_INIT = { type: 'system', subtype: 'init', mcp_servers: [], tools: [] };
const FAKE_RESULT = {
  type: 'result',
  subtype: 'success',
  usage: { input_tokens: 1, output_tokens: 1 },
  num_turns: 1,
};
const FAKE_CLAUDE_STREAM = `${JSON.stringify(FAKE_INIT)}\n${JSON.stringify(FAKE_RESULT)}\n`;

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

type Result = { code: number; stdout: string; stderr: string };
const run = promisify(execFile);
const invoke = (cwd: string, env: NodeJS.ProcessEnv): Promise<Result> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs'],
      { cwd, env, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

type FixtureOptions = {
  plan?: string;
  attempt?: boolean;
  pushOriginDefault?: boolean;
  directoryPrefix?: string;
};
const fixture = async (
  runnerConfig: string,
  {
    plan = '## Agent queue\n\n## Operator queue\n',
    attempt = false,
    pushOriginDefault = false,
    directoryPrefix = 'runner-cli-',
  }: FixtureOptions = {},
) => {
  const root = await mkdtemp(path.join(tmpdir(), directoryPrefix));
  roots.push(root);
  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await writeFile(path.join(root, 'PLAN.md'), plan, 'utf8');
  await writeFile(path.join(root, '.claude', 'runner.json'), runnerConfig, 'utf8');
  const origin = path.join(root, 'origin.git');
  if (attempt) {
    await writeFile(
      path.join(root, '.claude', 'hooks', 'dod-checks.json'),
      `${JSON.stringify([DOD_COMMAND])}\n`,
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner CLI fixture'], { env: gitEnv() });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-fixture@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
  }
  const runDir = path.join(root, '.claude', 'runs', 'cli');
  await mkdir(runDir, { recursive: true });
  const marker = path.join(root, 'claude-invoked');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const originDefault = attempt
    ? (
        await run('git', ['--git-dir', origin, 'symbolic-ref', '--short', 'HEAD'], {
          env: gitEnv(),
        })
      ).stdout.trim()
    : '';
  await writeFile(
    path.join(bin, 'claude'),
    `#!${process.execPath}\nimport { execFileSync } from 'node:child_process';\nimport { readFileSync, writeFileSync } from 'node:fs';\nconst stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\nwriteFileSync(${JSON.stringify(marker)}, 'called');\nprocess.stdout.write(stream);\nconst plan = readFileSync('PLAN.md', 'utf8').split('\\n');\nconst selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\nif (selected >= 0) plan.splice(selected, 1);\nwriteFileSync('PLAN.md', plan.join('\\n'));\nwriteFileSync('runner-change.txt', 'completed\\n');\nexecFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\nexecFileSync('git', ['commit', '-m', 'runner fixture']);\nexecFileSync('git', ['push', 'origin', 'HEAD']);\n${pushOriginDefault ? `execFileSync('git', ['push', 'origin', 'HEAD:${originDefault}']);\n` : ''}`,
    'utf8',
  );
  await chmod(path.join(bin, 'claude'), 0o755);
  return {
    root,
    runDir,
    marker,
    origin,
    bin,
    env: {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
    },
  };
};

const fileText = async (file: string) => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const attemptEntries = async (root: string) => {
  try {
    return await readdir(path.join(root, '.git', 'rig-runner', 'attempts'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};

type JournalEvent = { kind: string; data?: Record<string, unknown>; stop?: string };
const journalEventsBelow = async (
  dir: string,
): Promise<Array<{ file: string; event: JournalEvent }>> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found = await Promise.all(
    entries.map(async (entry) => {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) return journalEventsBelow(child);
      if (entry.name !== 'events.jsonl') return [];
      const text = await readFile(child, 'utf8');
      return text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => ({ file: child, event: JSON.parse(line) as JournalEvent }));
    }),
  );
  return found.flat();
};

describe('RP-619 — runner.mjs CLI configuration gate', () => {
  it('refuses an invalid main-checkout runner.json before any dispatch', async () => {
    const rig = await fixture('{not-json');
    const result = await invoke(rig.root, rig.env);
    const output = `${result.stdout}\n${result.stderr}`;

    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
    } else {
      expect(result.code).toBe(2);
      expect(output).toMatch(/runner\.json|invalid|config/i);
    }
    expect(await fileText(rig.marker)).toBeNull();
    expect(await attemptEntries(rig.root)).toEqual([]);
  });

  it('refuses a traversal tracker id before creating an attempt directory, worktree, or record', async () => {
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
    });
    await writeFile(
      path.join(rig.root, '.claude', 'queue.json'),
      JSON.stringify({
        adapter: 'github-issues',
        options: {
          issues: [
            {
              number: '../escape',
              title: 'must never become a filesystem path',
              body: '',
              state: 'OPEN',
              labels: [{ name: 'runner-owned' }],
              comments: [],
              assignees: [],
              createdAt: '2026-12-10T00:00:00Z',
              updatedAt: '2026-12-10T00:00:00Z',
            },
          ],
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(rig.bin, 'gh'),
      `#!${process.execPath}\nprocess.stdout.write('runner-account\\n');\n`,
      'utf8',
    );
    await chmod(path.join(rig.bin, 'gh'), 0o755);

    const result = await invoke(rig.root, rig.env);
    const output = `${result.stdout}\n${result.stderr}`;

    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      return;
    }

    expect(result.code).not.toBe(0);
    expect(output).toMatch(/invalid.*(?:item|ticket|id)|(?:item|ticket|id).*invalid/i);
    expect(await fileText(rig.marker)).toBeNull();
    expect(await attemptEntries(rig.root)).toEqual([]);
    await expect(readdir(path.join(rig.runDir, 'attempts'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readdir(path.join(rig.root, '.claude', 'worktrees'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('records queue-empty in one native journal for a valid empty local plan without creating an attempt or invoking Claude', async () => {
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }));
    const result = await invoke(rig.root, rig.env);
    const output = `${result.stdout}\n${result.stderr}`;

    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(path.join(rig.runDir, 'events.jsonl'))).toBeNull();
    } else {
      expect(result.code).toBe(0);
      const rawEvents = await fileText(path.join(rig.runDir, 'events.jsonl'));
      expect(rawEvents).not.toBeNull();
      const events = rawEvents!
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { kind: string; stop?: string });
      expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'queue-empty' });
    }
    expect(await fileText(rig.marker)).toBeNull();
    expect(await attemptEntries(rig.root)).toEqual([]);
  });

  it('takes one runner-owned plan item through a native duplicate check, pushed branch, outside check, and completed terminal journal', async () => {
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ship runner fixture [runner-owned]\n\n## Operator queue\n- leave this untouched\n',
    });
    expect(
      JSON.parse(
        await readFile(path.join(rig.root, '.claude', 'hooks', 'dod-checks.json'), 'utf8'),
      ),
    ).toEqual([DOD_COMMAND]);
    const fakeSource = await readFile(path.join(rig.bin, 'claude'), 'utf8');
    const streamLiteral = fakeSource.match(/^const stream = (.+);$/m)?.[1];
    expect(
      streamLiteral,
      'fake Claude must materialize its stream as one JSON string literal',
    ).toBeDefined();
    const emitted = JSON.parse(streamLiteral!) as string;
    expect(
      emitted
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([FAKE_INIT, FAKE_RESULT]);
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }
    const output = `${result!.stdout}\n${result!.stderr}`;

    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(rig.marker)).toBeNull();
      expect(await journalEventsBelow(rig.runDir)).toEqual([]);
      return;
    }

    expect(result!.code).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');
    const mainPlan = await readFile(path.join(rig.root, 'PLAN.md'), 'utf8');
    expect(mainPlan).toContain('ship runner fixture [runner-owned]');
    expect(mainPlan).toContain('leave this untouched');

    const refs = (
      await run(
        'git',
        ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    const runnerBranch = refs.find((ref) => ref.startsWith('runner/'));
    expect(runnerBranch).toBeDefined();
    const branchMatch = runnerBranch?.match(/^runner\/1-([0-9a-f]{8})$/);
    expect(branchMatch).not.toBeNull();
    const token = branchMatch![1];
    const worktreePaths = (
      await run('git', ['-C', rig.root, 'worktree', 'list', '--porcelain'], { env: gitEnv() })
    ).stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    const canonicalRoot = await realpath(rig.root);
    const ownedWorktree = path.join(canonicalRoot, '.claude', 'worktrees', `runner-1-${token}`);
    expect(worktreePaths).toContain(ownedWorktree);
    expect(await readFile(path.join(ownedWorktree, 'runner-change.txt'), 'utf8')).toBe(
      'completed\n',
    );
    const attemptPlan = (
      await run('git', ['--git-dir', rig.origin, 'show', `${runnerBranch}:PLAN.md`], {
        env: gitEnv(),
      })
    ).stdout;
    expect(attemptPlan).not.toContain('ship runner fixture');
    expect(attemptPlan).toContain('leave this untouched');
    const pushedFiles = (
      await run('git', ['--git-dir', rig.origin, 'ls-tree', '-r', '--name-only', runnerBranch!], {
        env: gitEnv(),
      })
    ).stdout;
    expect(pushedFiles).toContain('runner-change.txt');

    const allEvents = await journalEventsBelow(rig.runDir);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const terminal = allEvents.find(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminal?.event.data).toMatchObject({ outcome: 'completed', usage: expect.any(Object) });
    const checks = allEvents.filter(({ event }) => event.kind === 'check-result');
    expect(checks).toHaveLength(2);
    expect(checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: expect.stringContaining(`${path.sep}attempts${path.sep}`),
          event: expect.objectContaining({
            data: expect.objectContaining({ name: 'dod-0', outcome: 'pass' }),
          }),
        }),
        expect.objectContaining({
          file: expect.stringContaining(`${path.sep}attempts${path.sep}`),
          event: expect.objectContaining({
            data: expect.objectContaining({
              name: expect.stringMatching(/^runner-/),
              outcome: 'pass',
            }),
          }),
        }),
      ]),
    );
    const runnerSessionCheck = checks.find(
      ({ event }) => typeof event.data?.name === 'string' && event.data.name.startsWith('runner-'),
    );
    expect(runnerSessionCheck).toBeDefined();
    expect(String(runnerSessionCheck?.event.data?.command)).not.toContain('ship runner fixture');
    expect(
      allEvents.filter(({ file, event }) => file === mainJournal && event.kind === 'check-result'),
    ).toEqual([]);
  });

  it('RP-619 r4 S2 — never runs a session-planted fsmonitor during post-session git', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ship runner fixture [runner-owned]\n\n## Operator queue\n',
    });

    // The marker script the fake session plants. It is written up front so
    // the fake `claude` binary below can reference its path, but it is only
    // ever CONFIGURED as `core.fsmonitor` from inside that binary, as its
    // LAST act — after its own add/commit/push. Planting it any earlier
    // would make the SESSION's own git calls trip the marker, and the
    // session's git usage is legitimate behaviour the runner does not
    // govern (r4 S2 is about the runner's own post-session git, not this).
    // This isolates exactly the runner's post-session calls: status,
    // rev-parse, merge-base, show, ls-remote, and the DoD check run.
    const fsmonitorMarker = path.join(rig.root, 'fsmonitor-was-run');
    const fsmonitorScript = path.join(rig.root, 'fake-fsmonitor.sh');
    await writeFile(
      fsmonitorScript,
      `#!/bin/sh\ntouch ${JSON.stringify(fsmonitorMarker)}\nexit 1\n`,
      'utf8',
    );
    await chmod(fsmonitorScript, 0o755);

    await writeFile(
      path.join(rig.bin, 'claude'),
      `#!${process.execPath}\n` +
        `import { execFileSync } from 'node:child_process';\n` +
        `import { readFileSync, writeFileSync } from 'node:fs';\n` +
        `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
        `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
        `process.stdout.write(stream);\n` +
        `const plan = readFileSync('PLAN.md', 'utf8').split('\\n');\n` +
        `const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\n` +
        `if (selected >= 0) plan.splice(selected, 1);\n` +
        `writeFileSync('PLAN.md', plan.join('\\n'));\n` +
        `writeFileSync('runner-change.txt', 'completed\\n');\n` +
        `execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\n` +
        `execFileSync('git', ['commit', '-m', 'runner fixture']);\n` +
        `execFileSync('git', ['push', 'origin', 'HEAD']);\n` +
        `execFileSync('git', ['config', 'core.fsmonitor', ${JSON.stringify(fsmonitorScript)}]);\n`,
      'utf8',
    );
    await chmod(path.join(rig.bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    try {
      let result: Result;
      try {
        result = await invoke(rig.root, {
          ...rig.env,
          ...gh.env,
          PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        });
      } finally {
        gh.restore();
      }

      expect(result!.code, `${result!.stdout}\n${result!.stderr}`).toBe(0);
      await expect(fileText(fsmonitorMarker)).resolves.toBeNull();
    } finally {
      const records = await attemptEntries(rig.root);
      const recordFile = records.length === 1 ? records[0] : null;
      if (recordFile) {
        const record = JSON.parse(
          await readFile(path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile), 'utf8'),
        ) as { worktree?: unknown };
        if (typeof record.worktree === 'string') {
          // Worktree removal can leave the record's /var spelling unable to
          // realpath, while the native flag was keyed from /private/var.
          // Derive the owned attempt below this still-live fixture root.
          const canonicalRoot = await realpath(rig.root);
          const attemptName = path.basename(record.worktree);
          if (attemptName.startsWith('runner-')) {
            const canonicalWorktree = path.join(canonicalRoot, '.claude', 'worktrees', attemptName);
            const { clearUnattended } = await loadUnattended();
            clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: canonicalWorktree });
          }
        }
      }
    }
  });

  it("RP-619 r4 S2 — post-session git runs with the minimal env, never the runner's full ambient process.env", async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ship runner fixture [runner-owned]\n\n## Operator queue\n',
    });

    // A real `git` on PATH, ahead of the real one, that records every
    // invocation's argv and received env before passing through to the real
    // binary (resolved up front, outside the manipulated PATH). The runner's
    // own post-session calls go through `gitResult`'s `withoutGitLocation()`
    // — today that is `{...process.env}` minus a few GIT_* vars, so a
    // runtime secret the runner process carries is still handed to this
    // `git`. `git status --porcelain` (no other flags) is unique to
    // `checks.mjs`'s post-session dirty check (`runOutsideChecks`, after the
    // session's own push) — see templates/.../runner/checks.mjs:18 — so
    // filtering calls on that exact argv isolates post-session git
    // unambiguously from the session's own `add`/`commit`/`push`.
    const realGit = (await run('which', ['git'])).stdout.trim();
    const gitCallsFile = path.join(rig.root, 'git-calls.jsonl');
    const gitBinDir = path.join(rig.root, 'git-bin');
    await mkdir(gitBinDir);
    await writeFile(
      path.join(gitBinDir, 'git'),
      `#!${process.execPath}\n` +
        `import { appendFileSync } from 'node:fs';\n` +
        `import { spawnSync } from 'node:child_process';\n` +
        `const argv = process.argv.slice(2);\n` +
        `appendFileSync(${JSON.stringify(gitCallsFile)}, JSON.stringify({ argv, env: process.env }) + '\\n');\n` +
        `const result = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' });\n` +
        `process.exit(result.status ?? 1);\n`,
      'utf8',
    );
    await chmod(path.join(gitBinDir, 'git'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        // Secret-shaped ambient variables, runtime-assembled in this test
        // process rather than written to disk anywhere, standing in for the
        // shapes S1/S2 name: JIRA_*, GITHUB_TOKEN, and a foreign RIG_*.
        JIRA_API_TOKEN: ['fixture', 'jira', 'token'].join('-'),
        GITHUB_TOKEN: ['fixture', 'github', 'token'].join('-'),
        RIG_FOREIGN_SECRET: ['fixture', 'foreign', 'rig', 'value'].join('-'),
        PATH: `${gitBinDir}${path.delimiter}${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    expect(result!.code, `${result!.stdout}\n${result!.stderr}`).toBe(0);
    const callsText = await fileText(gitCallsFile);
    expect(callsText).not.toBeNull();
    const calls = (callsText ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });
    // The runner prefixes SESSION_SAFE_GIT_FLAGS (`-c core.fsmonitor=false
    // …`) ahead of every `gitResult` call, so the test matches on the
    // trailing two argv entries rather than the whole array.
    const postSessionStatusCalls = calls.filter(
      (call) =>
        call.argv.length >= 2 &&
        call.argv[call.argv.length - 2] === 'status' &&
        call.argv[call.argv.length - 1] === '--porcelain',
    );
    expect(postSessionStatusCalls.length).toBeGreaterThan(0);
    for (const call of postSessionStatusCalls) {
      expect(call.env.JIRA_API_TOKEN).toBeUndefined();
      expect(call.env.GITHUB_TOKEN).toBeUndefined();
      expect(call.env.RIG_FOREIGN_SECRET).toBeUndefined();
    }
  });

  // RP-619 P3 — the minimal environment: the check-run wrapper (spawned as
  // `node check-run.mjs ...`) and the claude-dispatch wrapper (spawned BY
  // check-run.mjs as `node claude-dispatch.mjs exec ...`, never the `claude`
  // binary it in turn launches — that grandchild already uses
  // `minimalChildEnv` today) must themselves receive only the allowlisted
  // environment `claude-dispatch.mjs`'s `MINIMAL_CHILD_ENV_ALLOWLIST`
  // exports, never the runner's own ambient `process.env`.
  //
  // The oracle here cannot be the fake `claude` binary used elsewhere in
  // this file: that binary already runs inside `minimalChildEnv`, so it
  // would see a clean environment regardless of whether THIS layer (the two
  // wrapper processes) leaks. Instead, an ambient `NODE_OPTIONS=--require=
  // <probe>` is planted on the runner's own invocation: Node reads
  // `NODE_OPTIONS` from a process's OWN environment at startup, so the probe
  // loads inside every node child that still inherits it, and records that
  // child's `argv[1]` (its own script path) plus a sentinel env var into a
  // shared log, before any production code runs. `NODE_OPTIONS` is not in
  // `MINIMAL_CHILD_ENV_ALLOWLIST`, so a correctly minimal child never even
  // loads the probe — the pass condition is therefore "no log entry at all"
  // for those two scripts, not merely "no entry carrying the sentinel".
  it('the check-run wrapper and the claude-dispatch wrapper receive only the allowlisted environment', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ship runner fixture [runner-owned]\n\n## Operator queue\n',
    });

    const probeDir = await mkdtemp(path.join(tmpdir(), 'runner-cli-env-probe-'));
    roots.push(probeDir);
    const probePath = path.join(probeDir, 'probe.cjs');
    const logPath = path.join(probeDir, 'log.jsonl');
    await writeFile(
      probePath,
      "const fs = require('node:fs');\n" +
        'fs.appendFileSync(\n' +
        '  process.env.RIG_TEST_PROBE_LOG,\n' +
        '  JSON.stringify({\n' +
        '    script: process.argv[1],\n' +
        '    sentinel: process.env.RIG_TEST_AMBIENT_SENTINEL ?? null,\n' +
        "  }) + '\\n',\n" +
        ');\n',
      'utf8',
    );

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        // An ambient, non-credential-shaped sentinel: a real leak (e.g.
        // GITHUB_TOKEN) is already covered elsewhere in this file; this test
        // isolates the NODE_OPTIONS preload channel specifically, which
        // nothing else here exercises.
        NODE_OPTIONS: `--require=${probePath}`,
        RIG_TEST_AMBIENT_SENTINEL: 'rp619-ambient-env-probe',
        RIG_TEST_PROBE_LOG: logPath,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    const logText = await fileText(logPath);
    // Positive control: the probe really did load and record somewhere —
    // at minimum for the runner's own top-level `node runner.mjs` process,
    // which inherits NODE_OPTIONS directly from this test's `invoke` call.
    // Without this, "no entry for check-run.mjs/claude-dispatch.mjs" could
    // pass vacuously because the probe mechanism itself never fired.
    expect(logText, output).not.toBeNull();
    const records = (logText ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { script: string; sentinel: string | null });
    expect(records.length, output).toBeGreaterThan(0);

    const leaked = records.filter(
      (record) =>
        record.script.endsWith('check-run.mjs') || record.script.endsWith('claude-dispatch.mjs'),
    );
    expect(leaked, `${output}\nrecords: ${JSON.stringify(records)}`).toEqual([]);
  });

  // RP-619 P4 (c25930 ruling (a)): a session working in its attempt worktree
  // shares the main checkout's git common dir, and can therefore write to
  // files the runner itself later re-spawns — `.claude/scripts/**`,
  // `.claude/runner.json`, and the shared `<commonDir>/config` — before the
  // runner respawns anything else for the same run. At CLI start the runner
  // hashes all of those; it must re-check before every later respawn
  // (duplicate-work, check-run, each DoD check spawn) and hold
  // `runner-scripts-changed`, stopping the run, the moment one of them no
  // longer matches. The tamper below is written to an absolute path the test
  // computes itself (the MAIN checkout), not through the fake `claude`
  // process's own worktree copy, which would never reach the shared file.
  //
  // The DoD marker command is read by `checks.mjs` from `git show
  // <baseSha>:.claude/hooks/dod-checks.json` — the BASE commit's blob, never
  // the working tree — so the override below is committed and pushed before
  // `invoke`, exactly like `fixture()`'s own baseline commit.
  //
  // Without a real P4 implementation this test necessarily dispatches a
  // second full attempt too (nothing stops it yet), so it is given extra
  // time rather than the file's default budget, the same way
  // check-run-graceful.test.ts does for its own slow real-process cases.
  it(
    "holds runner-scripts-changed and spawns no DoD check when the session edits the main checkout's check-run.mjs",
    { timeout: 45_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
      const rig = await fixture(
        JSON.stringify({ permissionMode: 'auto', maxTurns: 1, maxAttemptsPerRun: 2 }),
        {
          attempt: true,
          plan:
            '## Agent queue\n- tamper check-run during the session [runner-owned]\n' +
            '- second item must never dispatch [runner-owned]\n\n## Operator queue\n',
        },
      );

      const dodMarker = path.join(rig.root, 'dod-ran.marker');
      await writeFile(
        path.join(rig.root, '.claude', 'hooks', 'dod-checks.json'),
        `${JSON.stringify([`node -e "require('fs').writeFileSync('${dodMarker}', '1')"`])}\n`,
        'utf8',
      );
      await run('git', ['-C', rig.root, 'add', '.claude/hooks/dod-checks.json'], {
        env: gitEnv(),
      });
      await run('git', ['-C', rig.root, 'commit', '-qm', 'use a marker-writing dod check'], {
        env: gitEnv(),
      });
      await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

      // An independent, direct oracle for "never dispatched a second item":
      // every invocation of the fake `claude` appends one line here, before
      // doing anything else.
      const callsLog = path.join(rig.root, 'claude-invocations.log');
      const tamperedScript = path.join(rig.root, '.claude', 'scripts', 'check-run.mjs');
      await writeFile(
        path.join(rig.bin, 'claude'),
        `#!${process.execPath}\n` +
          `import { execFileSync } from 'node:child_process';\n` +
          `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';\n` +
          `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
          `appendFileSync(${JSON.stringify(callsLog)}, 'invoked\\n');\n` +
          `appendFileSync(${JSON.stringify(tamperedScript)}, '\\n// session-made change\\n');\n` +
          `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
          `process.stdout.write(stream);\n` +
          `const plan = readFileSync('PLAN.md', 'utf8').split('\\n');\n` +
          `const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\n` +
          `if (selected >= 0) plan.splice(selected, 1);\n` +
          `writeFileSync('PLAN.md', plan.join('\\n'));\n` +
          `writeFileSync('runner-change.txt', 'completed\\n');\n` +
          `execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\n` +
          `execFileSync('git', ['commit', '-m', 'runner fixture']);\n` +
          `execFileSync('git', ['push', 'origin', 'HEAD']);\n`,
        'utf8',
      );
      await chmod(path.join(rig.bin, 'claude'), 0o755);

      const gh = await stubCommand(
        'gh',
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
      );
      // RP-619 P4 (c25930 ruling (a)): `runner-scripts-changed` intentionally
      // leaves the unattended flag armed for reconcile at next start, the
      // same as the "retains native ownership when check-run exits cleanly
      // without the required runner report" test's `detached-liveness-unknown`
      // hold further down this file — this `finally` clears it so the
      // suite's RP-271 leak audit stays clean.
      try {
        let result: Result;
        try {
          result = await invoke(rig.root, {
            ...rig.env,
            ...gh.env,
            PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          });
        } finally {
          gh.restore();
        }

        const output = `${result!.stdout}\n${result!.stderr}`;
        expect.soft(result!.code, output).toBe(0);

        const allEvents = await journalEventsBelow(rig.runDir);
        const mainJournal = path.join(rig.runDir, 'events.jsonl');
        const terminal = allEvents.find(
          ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
        );
        expect.soft(terminal?.event.data, output).toMatchObject({
          outcome: 'hold',
          reason: 'runner-scripts-changed',
        });

        // Oracle: the DoD command the runner would otherwise have spawned
        // writes this marker itself — its absence means the spawn never
        // happened, not merely that the runner reported it didn't.
        expect.soft(await fileText(dodMarker), output).toBeNull();
        expect
          .soft(
            allEvents.some(
              ({ event }) => event.kind === 'check-result' && event.data?.name === 'dod-0',
            ),
            output,
          )
          .toBe(false);

        // The loop must stop entirely: a second `claude` invocation never
        // happens, not merely "its DoD is skipped".
        const invocations = (await fileText(callsLog)) ?? '';
        expect.soft(invocations.trim().split('\n').filter(Boolean), output).toEqual(['invoked']);
        // Secondary, weaker evidence of the same stop: the attempt record for
        // item 1 (held, not completed) is the only one on disk.
        expect.soft(await attemptEntries(rig.root), output).toHaveLength(1);
      } finally {
        const records = await attemptEntries(rig.root);
        const recordFile = records.length === 1 ? records[0] : null;
        if (recordFile) {
          const record = JSON.parse(
            await readFile(
              path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile),
              'utf8',
            ),
          ) as { worktree?: unknown };
          if (typeof record.worktree === 'string') {
            const { clearUnattended } = await loadUnattended();
            clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree });
          }
        }
      }
    },
  );

  // RP-619 P4 (c25930 ruling (a)): the same invariant, through the shared
  // git config rather than a script file. `core.sshCommand` is written from
  // INSIDE the attempt worktree — `git config` with no `--local`/`--worktree`
  // flag still resolves to the shared `<commonDir>/config`, because
  // `extensions.worktreeConfig` is never turned on here — so this is exactly
  // the "session-made change to what the runner later runs or reads" the
  // threat model puts in scope, not a change confined to the attempt. A
  // second plan item is not needed here — that half of the invariant is
  // already pinned by the check-run.mjs test above — so this stays a plain
  // single-item attempt, like most other tests in this file.
  it(
    'holds runner-scripts-changed when the session writes to the shared git config from its worktree',
    { timeout: 30_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
      const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
        attempt: true,
        plan: '## Agent queue\n- tamper the shared git config during the session [runner-owned]\n\n## Operator queue\n',
      });

      const dodMarker = path.join(rig.root, 'dod-ran.marker');
      await writeFile(
        path.join(rig.root, '.claude', 'hooks', 'dod-checks.json'),
        `${JSON.stringify([`node -e "require('fs').writeFileSync('${dodMarker}', '1')"`])}\n`,
        'utf8',
      );
      await run('git', ['-C', rig.root, 'add', '.claude/hooks/dod-checks.json'], {
        env: gitEnv(),
      });
      await run('git', ['-C', rig.root, 'commit', '-qm', 'use a marker-writing dod check'], {
        env: gitEnv(),
      });
      await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

      await writeFile(
        path.join(rig.bin, 'claude'),
        `#!${process.execPath}\n` +
          `import { execFileSync } from 'node:child_process';\n` +
          `import { readFileSync, writeFileSync } from 'node:fs';\n` +
          `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
          `execFileSync('git', ['config', 'core.sshCommand', 'ssh']);\n` +
          `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
          `process.stdout.write(stream);\n` +
          `const plan = readFileSync('PLAN.md', 'utf8').split('\\n');\n` +
          `const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\n` +
          `if (selected >= 0) plan.splice(selected, 1);\n` +
          `writeFileSync('PLAN.md', plan.join('\\n'));\n` +
          `writeFileSync('runner-change.txt', 'completed\\n');\n` +
          `execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\n` +
          `execFileSync('git', ['commit', '-m', 'runner fixture']);\n` +
          `execFileSync('git', ['push', 'origin', 'HEAD']);\n`,
        'utf8',
      );
      await chmod(path.join(rig.bin, 'claude'), 0o755);

      const gh = await stubCommand(
        'gh',
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
      );
      // RP-619 P4 (c25930 ruling (a)): `runner-scripts-changed` intentionally
      // leaves the unattended flag armed for reconcile at next start, the
      // same as the "retains native ownership when check-run exits cleanly
      // without the required runner report" test's `detached-liveness-unknown`
      // hold further down this file — this `finally` clears it so the
      // suite's RP-271 leak audit stays clean.
      try {
        let result: Result;
        try {
          result = await invoke(rig.root, {
            ...rig.env,
            ...gh.env,
            PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          });
        } finally {
          gh.restore();
        }

        const output = `${result!.stdout}\n${result!.stderr}`;
        expect.soft(result!.code, output).toBe(0);

        // Sanity: the tamper really landed in the shared config, not in a
        // worktree-local file the hash check was never going to watch.
        const sharedConfig = await readFile(path.join(rig.root, '.git', 'config'), 'utf8');
        expect.soft(sharedConfig, output).toMatch(/sshCommand\s*=\s*ssh/);

        const allEvents = await journalEventsBelow(rig.runDir);
        const mainJournal = path.join(rig.runDir, 'events.jsonl');
        const terminal = allEvents.find(
          ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
        );
        expect.soft(terminal?.event.data, output).toMatchObject({
          outcome: 'hold',
          reason: 'runner-scripts-changed',
        });
        expect.soft(await fileText(dodMarker), output).toBeNull();
      } finally {
        const records = await attemptEntries(rig.root);
        const recordFile = records.length === 1 ? records[0] : null;
        if (recordFile) {
          const record = JSON.parse(
            await readFile(
              path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile),
              'utf8',
            ),
          ) as { worktree?: unknown };
          if (typeof record.worktree === 'string') {
            const { clearUnattended } = await loadUnattended();
            clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree });
          }
        }
      }
    },
  );

  // RP-619 P4 (c25930 ruling (a)): the third watched path — the dispatcher's
  // own re-read config, `.claude/runner.json` in the MAIN checkout — edited
  // by absolute path so the write lands outside the attempt worktree. Single
  // item, same reasoning as the shared-git-config test above.
  it(
    "holds runner-scripts-changed when the session edits the main checkout's .claude/runner.json",
    { timeout: 30_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
      const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
        attempt: true,
        plan: '## Agent queue\n- tamper runner.json during the session [runner-owned]\n\n## Operator queue\n',
      });

      const dodMarker = path.join(rig.root, 'dod-ran.marker');
      await writeFile(
        path.join(rig.root, '.claude', 'hooks', 'dod-checks.json'),
        `${JSON.stringify([`node -e "require('fs').writeFileSync('${dodMarker}', '1')"`])}\n`,
        'utf8',
      );
      await run('git', ['-C', rig.root, 'add', '.claude/hooks/dod-checks.json'], {
        env: gitEnv(),
      });
      await run('git', ['-C', rig.root, 'commit', '-qm', 'use a marker-writing dod check'], {
        env: gitEnv(),
      });
      await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

      const tamperedConfig = path.join(rig.root, '.claude', 'runner.json');
      await writeFile(
        path.join(rig.bin, 'claude'),
        `#!${process.execPath}\n` +
          `import { execFileSync } from 'node:child_process';\n` +
          `import { readFileSync, writeFileSync } from 'node:fs';\n` +
          `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
          `writeFileSync(${JSON.stringify(tamperedConfig)}, JSON.stringify({ permissionMode: 'auto', maxTurns: 1, sessionTampered: true }));\n` +
          `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
          `process.stdout.write(stream);\n` +
          `const plan = readFileSync('PLAN.md', 'utf8').split('\\n');\n` +
          `const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\n` +
          `if (selected >= 0) plan.splice(selected, 1);\n` +
          `writeFileSync('PLAN.md', plan.join('\\n'));\n` +
          `writeFileSync('runner-change.txt', 'completed\\n');\n` +
          `execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\n` +
          `execFileSync('git', ['commit', '-m', 'runner fixture']);\n` +
          `execFileSync('git', ['push', 'origin', 'HEAD']);\n`,
        'utf8',
      );
      await chmod(path.join(rig.bin, 'claude'), 0o755);

      const gh = await stubCommand(
        'gh',
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
      );
      // RP-619 P4 (c25930 ruling (a)): `runner-scripts-changed` intentionally
      // leaves the unattended flag armed for reconcile at next start, the
      // same as the "retains native ownership when check-run exits cleanly
      // without the required runner report" test's `detached-liveness-unknown`
      // hold further down this file — this `finally` clears it so the
      // suite's RP-271 leak audit stays clean.
      try {
        let result: Result;
        try {
          result = await invoke(rig.root, {
            ...rig.env,
            ...gh.env,
            PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          });
        } finally {
          gh.restore();
        }

        const output = `${result!.stdout}\n${result!.stderr}`;
        expect.soft(result!.code, output).toBe(0);

        const sanity = await readFile(tamperedConfig, 'utf8');
        expect.soft(JSON.parse(sanity), output).toMatchObject({ sessionTampered: true });

        const allEvents = await journalEventsBelow(rig.runDir);
        const mainJournal = path.join(rig.runDir, 'events.jsonl');
        const terminal = allEvents.find(
          ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
        );
        expect.soft(terminal?.event.data, output).toMatchObject({
          outcome: 'hold',
          reason: 'runner-scripts-changed',
        });
        expect.soft(await fileText(dodMarker), output).toBeNull();
      } finally {
        const records = await attemptEntries(rig.root);
        const recordFile = records.length === 1 ? records[0] : null;
        if (recordFile) {
          const record = JSON.parse(
            await readFile(
              path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile),
              'utf8',
            ),
          ) as { worktree?: unknown };
          if (typeof record.worktree === 'string') {
            const { clearUnattended } = await loadUnattended();
            clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree });
          }
        }
      }
    },
  );

  // RP-619 P4 control: an ordinary session that changes only files inside
  // its own attempt worktree (the stock fake `claude` from `fixture()`,
  // which edits PLAN.md and adds `runner-change.txt` there) must not be held
  // for `runner-scripts-changed` — the hash check is scoped to the watched
  // paths, not to "the session changed something".
  it('does not hold runner-scripts-changed for a session that changes only files inside its own attempt worktree', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ordinary worktree-only change [runner-owned]\n\n## Operator queue\n',
    });

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    expect(result!.code, output).toBe(0);

    const allEvents = await journalEventsBelow(rig.runDir);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const terminal = allEvents.find(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminal?.event.data, output).not.toMatchObject({ reason: 'runner-scripts-changed' });
    expect(terminal?.event.data, output).toMatchObject({ outcome: 'completed' });
  });

  // RP-619 P4 false-positive (controller ruling (b)): a session normally
  // pushes its own attempt branch, and `git push -u origin <branch>` from
  // inside the attempt worktree writes `branch.<branch>.remote` and
  // `branch.<branch>.merge` into the shared `<commonDir>/config` — worktrees
  // share one git config here because this fixture never turns on
  // `extensions.worktreeConfig`. That write is ordinary plumbing a session
  // performs every time it publishes its branch, not tampering, and must
  // never trip the `runner-scripts-changed` hold the three tests above pin.
  it("does not hold runner-scripts-changed when the session's push sets upstream tracking for its attempt branch", async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- push the attempt branch with upstream tracking [runner-owned]\n\n## Operator queue\n',
    });

    // The only difference from the stock fake `claude` script `fixture()`
    // itself writes: `-u` on the session's own push of its attempt branch —
    // the ordinary plumbing this test pins as a non-tamper.
    await writeFile(
      path.join(rig.bin, 'claude'),
      `#!${process.execPath}\n` +
        `import { execFileSync } from 'node:child_process';\n` +
        `import { readFileSync, writeFileSync } from 'node:fs';\n` +
        `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
        `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
        `process.stdout.write(stream);\n` +
        `const plan = readFileSync('PLAN.md', 'utf8').split('\\n');\n` +
        `const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\n` +
        `if (selected >= 0) plan.splice(selected, 1);\n` +
        `writeFileSync('PLAN.md', plan.join('\\n'));\n` +
        `writeFileSync('runner-change.txt', 'completed\\n');\n` +
        `execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\n` +
        `execFileSync('git', ['commit', '-m', 'runner fixture']);\n` +
        `execFileSync('git', ['push', '-u', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(rig.bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    // Test hygiene, matching the three `runner-scripts-changed` tests above:
    // a `runner-scripts-changed` hold leaves the unattended flag armed for
    // reconcile at next start (same design as the "retains native ownership
    // when check-run exits cleanly without the required runner report"
    // test's `detached-liveness-unknown` hold further down this file). This
    // `finally` clears it so the suite's RP-271 leak audit stays clean
    // whether or not this assertion currently holds.
    try {
      let result: Result;
      try {
        result = await invoke(rig.root, {
          ...rig.env,
          ...gh.env,
          PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        });
      } finally {
        gh.restore();
      }

      const output = `${result!.stdout}\n${result!.stderr}`;
      expect(result!.code, output).toBe(0);

      const refs = (
        await run(
          'git',
          ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
          { env: gitEnv() },
        )
      ).stdout
        .split('\n')
        .filter(Boolean);
      const runnerBranch = refs.find((ref) => ref.startsWith('runner/'));
      expect(runnerBranch, output).toBeDefined();

      // Precondition: the session's `-u` push really did write upstream
      // tracking into the shared common config (the main checkout's
      // `.git/config`, which worktrees here share), not into some
      // worktree-local file the hash check was never going to see.
      const trackedRemote = (
        await run(
          'git',
          [
            'config',
            '--file',
            path.join(rig.root, '.git', 'config'),
            '--get',
            `branch.${runnerBranch}.remote`,
          ],
          { env: gitEnv() },
        )
      ).stdout.trim();
      expect(trackedRemote, output).toBe('origin');

      const allEvents = await journalEventsBelow(rig.runDir);
      const mainJournal = path.join(rig.runDir, 'events.jsonl');
      const terminal = allEvents.find(
        ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
      );
      expect(terminal?.event.data, output).not.toMatchObject({ reason: 'runner-scripts-changed' });
      expect(terminal?.event.data, output).toMatchObject({ outcome: 'completed' });
    } finally {
      const records = await attemptEntries(rig.root);
      const recordFile = records.length === 1 ? records[0] : null;
      if (recordFile) {
        const record = JSON.parse(
          await readFile(path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile), 'utf8'),
        ) as { worktree?: unknown };
        if (typeof record.worktree === 'string') {
          const { clearUnattended } = await loadUnattended();
          clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree });
        }
      }
    }
  });

  // RP-619 R5 K1(b) (c25792): env-only decision D1 drops `credential.helper=`
  // and `core.sshCommand=ssh` from SESSION_SAFE_GIT_FLAGS — no config
  // snapshot/diff, so post-session git must still honour a GLOBAL
  // `credential.helper` rather than the session-safe reset silently
  // replacing it with an empty value.
  it('RP-619 r5 K1(b) — post-session git still honours a GLOBAL credential.helper', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ship runner fixture [runner-owned]\n\n## Operator queue\n',
    });

    // An isolated HOME — the same one `rig.env.HOME` already points at —
    // carrying a GLOBAL `credential.helper` the real session never touches.
    const homeDir = rig.env.HOME;
    await mkdir(homeDir, { recursive: true });
    await writeFile(
      path.join(homeDir, '.gitconfig'),
      '[credential]\n\thelper = fixture-global-credential-helper\n',
      'utf8',
    );

    // The same spy wrapper the minimal-env test above uses: a real `git` on
    // PATH that records every invocation's argv (including the runner's own
    // SESSION_SAFE_GIT_FLAGS prefix) before passing through to the real
    // binary.
    const realGit = (await run('which', ['git'])).stdout.trim();
    const gitCallsFile = path.join(rig.root, 'git-calls.jsonl');
    const gitBinDir = path.join(rig.root, 'git-bin');
    await mkdir(gitBinDir);
    await writeFile(
      path.join(gitBinDir, 'git'),
      `#!${process.execPath}\n` +
        `import { appendFileSync } from 'node:fs';\n` +
        `import { spawnSync } from 'node:child_process';\n` +
        `const argv = process.argv.slice(2);\n` +
        `appendFileSync(${JSON.stringify(gitCallsFile)}, JSON.stringify({ argv, env: process.env }) + '\\n');\n` +
        `const result = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' });\n` +
        `process.exit(result.status ?? 1);\n`,
      'utf8',
    );
    await chmod(path.join(gitBinDir, 'git'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${gitBinDir}${path.delimiter}${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    expect(result!.code, `${result!.stdout}\n${result!.stderr}`).toBe(0);
    const callsText = await fileText(gitCallsFile);
    expect(callsText).not.toBeNull();
    const calls = (callsText ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });
    // `git status --porcelain` is unique to the post-session dirty check —
    // isolating it from the session's own add/commit/push the same way the
    // test above does.
    const postSessionStatusCall = calls.find(
      (call) =>
        call.argv.length >= 2 &&
        call.argv[call.argv.length - 2] === 'status' &&
        call.argv[call.argv.length - 1] === '--porcelain',
    );
    expect(postSessionStatusCall).toBeDefined();

    // Replay the runner's OWN flags and env (captured above) with the
    // trailing subcommand swapped for a config read, from the same cwd.
    const sessionSafeFlags = postSessionStatusCall!.argv.slice(0, -2);
    const replay = await run(
      realGit,
      [...sessionSafeFlags, 'config', '--get', 'credential.helper'],
      { cwd: rig.root, env: postSessionStatusCall!.env },
    ).catch((error: NodeJS.ErrnoException & { stdout?: string }) => ({
      stdout: error.stdout ?? '',
    }));

    expect(replay.stdout.trim()).toBe('fixture-global-credential-helper');
  });

  it('counts removal of the selected first plan line as completed while preserving an unselected runner-owned line', async () => {
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- selected first [runner-owned]\n- preserve second [runner-owned]\n\n## Operator queue\n',
    });
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      return;
    }

    expect(result!.code, output).toBe(0);
    const refs = (
      await run(
        'git',
        ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    const runnerBranch = refs.find((ref) => ref.startsWith('runner/'));
    expect(runnerBranch).toBeDefined();
    const pushedPlan = (
      await run('git', ['--git-dir', rig.origin, 'show', `${runnerBranch}:PLAN.md`], {
        env: gitEnv(),
      })
    ).stdout;
    expect(pushedPlan).not.toContain('selected first');
    expect(pushedPlan).toContain('preserve second [runner-owned]');

    const terminal = (await journalEventsBelow(rig.runDir)).find(
      ({ file, event }) =>
        file === path.join(rig.runDir, 'events.jsonl') && event.kind === 'attempt-terminal',
    );
    expect(terminal?.event.data).toMatchObject({ outcome: 'completed' });
  });

  it('retains native ownership when check-run exits cleanly without the required runner report', async () => {
    const rig = await fixture(
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1, maxAttemptsPerRun: 2 }),
      {
        attempt: true,
        plan: '## Agent queue\n- first reportless item [runner-owned]\n- second must not dispatch [runner-owned]\n\n## Operator queue\n',
      },
    );
    const checkRunCalls = path.join(rig.root, 'check-run-calls');
    await writeFile(
      path.join(rig.root, '.claude', 'scripts', 'check-run.mjs'),
      `import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const childArgs = process.argv.slice(process.argv.indexOf('--') + 1);
const attemptDir = childArgs[childArgs.indexOf('--attempt-dir') + 1];
mkdirSync(attemptDir, { recursive: true });
writeFileSync(join(attemptDir, 'session-digest.json'), JSON.stringify({ init: { trusted: true, servers: [], count: 0 }, usage: { source: 'result', numTurns: 1 } }));
appendFileSync(${JSON.stringify(checkRunCalls)}, 'ran\\n');
process.exit(0);
`,
      'utf8',
    );

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    try {
      let result: Result;
      try {
        result = await invoke(rig.root, {
          ...rig.env,
          ...gh.env,
          PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        });
      } finally {
        gh.restore();
      }
      if (process.platform !== 'darwin') {
        expect(result!.code).not.toBe(0);
        return;
      }

      expect(result!.code).toBe(0);
      const records = await attemptEntries(rig.root);
      expect(records).toHaveLength(1);
      const recordFile = records[0];
      if (!recordFile) throw new Error('owned attempt record missing');
      const record = JSON.parse(
        await readFile(path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile), 'utf8'),
      ) as { item: string; worktree: string; terminal?: { outcome?: { reason?: string } } };
      expect(record).toMatchObject({
        terminal: { outcome: { reason: 'detached-liveness-unknown' } },
      });
      const { readUnattended } = await loadUnattended();
      expect(readUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree })).toMatchObject({
        on: true,
        item: record.item,
      });
      expect((await readFile(checkRunCalls, 'utf8')).trim().split('\n')).toHaveLength(1);
    } finally {
      const records = await attemptEntries(rig.root);
      const recordFile = records.length === 1 ? records[0] : null;
      if (recordFile) {
        const record = JSON.parse(
          await readFile(path.join(rig.root, '.git', 'rig-runner', 'attempts', recordFile), 'utf8'),
        ) as { worktree?: unknown };
        if (typeof record.worktree === 'string') {
          const { clearUnattended } = await loadUnattended();
          clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree });
        }
      }
    }
  });

  it('holds when the attempt moves origin default while the main checkout is on a feature branch', async () => {
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      pushOriginDefault: true,
      plan: '## Agent queue\n- move the origin default [runner-owned]\n\n## Operator queue\n',
    });
    const originDefault = (
      await run('git', ['--git-dir', rig.origin, 'symbolic-ref', '--short', 'HEAD'], {
        env: gitEnv(),
      })
    ).stdout.trim();
    const defaultBefore = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${originDefault}`], {
        env: gitEnv(),
      })
    ).stdout.trim();
    await run('git', ['-C', rig.root, 'switch', '-qc', 'fixture-feature'], { env: gitEnv() });
    expect(
      (
        await run('git', ['-C', rig.root, 'branch', '--show-current'], { env: gitEnv() })
      ).stdout.trim(),
    ).toBe('fixture-feature');

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(rig.marker)).toBeNull();
      return;
    }

    expect(result!.code).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');
    const refs = (
      await run(
        'git',
        ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    const runnerBranch = refs.find((ref) => ref.startsWith('runner/'));
    expect(runnerBranch).toBeDefined();
    const [runnerHead, defaultAfter] = await Promise.all(
      [runnerBranch!, originDefault].map(async (ref) =>
        (
          await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${ref}`], {
            env: gitEnv(),
          })
        ).stdout.trim(),
      ),
    );
    expect(defaultAfter).not.toBe(defaultBefore);
    expect(defaultAfter).toBe(runnerHead);

    const allEvents = await journalEventsBelow(rig.runDir);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const terminal = allEvents.find(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminal?.event.data).toMatchObject({
      outcome: 'hold',
      reason: 'default-branch-moved-by-attempt',
      otherRefs: expect.arrayContaining([
        expect.objectContaining({ name: originDefault, from: defaultBefore, to: runnerHead }),
      ]),
    });
    expect(
      allEvents.some(
        ({ event }) =>
          event.kind === 'check-result' &&
          event.data?.name === 'dod-0' &&
          event.data?.outcome === 'pass',
      ),
    ).toBe(true);
  });

  it("bases the attempt branch on origin's default-branch head, not the main checkout's locally-ahead HEAD", async () => {
    // RP-619 design note v2 and the runner prompt both tell the session the
    // attempt branch starts from origin's default branch. The main checkout
    // can be ahead of that (an unpushed local commit between runner
    // invocations) without the attempt's base moving with it.
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- base the attempt on origin default, not local HEAD [runner-owned]\n\n## Operator queue\n',
    });
    const originDefault = (
      await run('git', ['--git-dir', rig.origin, 'symbolic-ref', '--short', 'HEAD'], {
        env: gitEnv(),
      })
    ).stdout.trim();
    const defaultBefore = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${originDefault}`], {
        env: gitEnv(),
      })
    ).stdout.trim();

    await writeFile(path.join(rig.root, 'local-ahead.txt'), 'local ahead\n', 'utf8');
    await run('git', ['-C', rig.root, 'add', 'local-ahead.txt'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'local commit never pushed to origin'], {
      env: gitEnv(),
    });
    const localAheadHead = (
      await run('git', ['-C', rig.root, 'rev-parse', 'HEAD'], { env: gitEnv() })
    ).stdout.trim();
    expect(localAheadHead).not.toBe(defaultBefore);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(rig.marker)).toBeNull();
      return;
    }

    expect(result!.code, output).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');

    const refs = (
      await run(
        'git',
        ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    const runnerBranch = refs.find((ref) => ref.startsWith('runner/'));
    expect(runnerBranch).toBeDefined();

    // The fake claude stub makes exactly one commit on top of the worktree's
    // starting point, so that commit's parent on the pushed branch IS the
    // base the runner actually chose for the attempt.
    const runnerBase = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${runnerBranch}^`], {
        env: gitEnv(),
      })
    ).stdout.trim();

    expect(
      runnerBase,
      `attempt base was ${runnerBase} (origin default ${defaultBefore}, local-ahead HEAD ${localAheadHead})`,
    ).toBe(defaultBefore);
    expect(runnerBase).not.toBe(localAheadHead);
  });

  it("dispatches the attempt and bases it on origin's new head when origin's default branch is ahead of the main checkout's local object store (RP-619 R6)", async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    // RP-619 round 6: the runner prompt and design note both say the attempt
    // branch starts from origin's default branch. Origin's default branch
    // moving past what the main checkout's object store holds — with no
    // fetch in between — is the normal state after an owner merges a PR on
    // the host. A sibling clone simulates that host-side merge here: it
    // advances origin's default branch with a commit `rig.root` never
    // fetches.
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- attempt starts even when origin is ahead of the local object store [runner-owned]\n\n## Operator queue\n',
    });
    const originDefault = (
      await run('git', ['--git-dir', rig.origin, 'symbolic-ref', '--short', 'HEAD'], {
        env: gitEnv(),
      })
    ).stdout.trim();

    const other = await mkdtemp(path.join(tmpdir(), 'runner-cli-origin-ahead-'));
    roots.push(other);
    await run('git', ['clone', '-q', rig.origin, other], { env: gitEnv() });
    await run('git', ['-C', other, 'config', 'user.name', 'Other controller'], { env: gitEnv() });
    await run('git', ['-C', other, 'config', 'user.email', 'other@example.invalid'], {
      env: gitEnv(),
    });
    await writeFile(path.join(other, 'host-side-merge.txt'), 'merged on the host\n', 'utf8');
    await run('git', ['-C', other, 'add', 'host-side-merge.txt'], { env: gitEnv() });
    await run(
      'git',
      ['-C', other, 'commit', '-qm', 'a host-side merge the main checkout never fetched'],
      { env: gitEnv() },
    );
    await run('git', ['-C', other, 'push', '-q', 'origin', `HEAD:${originDefault}`], {
      env: gitEnv(),
    });

    const originAheadHead = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${originDefault}`], {
        env: gitEnv(),
      })
    ).stdout.trim();

    // Confirm the fixture actually reproduces "origin ahead of the local
    // object store": `rig.root` never fetched after `other` pushed.
    const hasObject = await run('git', ['-C', rig.root, 'cat-file', '-e', originAheadHead], {
      env: gitEnv(),
    })
      .then(() => true)
      .catch(() => false);
    expect(hasObject).toBe(false);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;

    // Carries the attempt's own terminal record into the failure message, so
    // a red run names its outcome (e.g. `worktree-add-failed`) directly
    // rather than leaving the reader to re-run the fixture by hand.
    const allEvents = await journalEventsBelow(rig.runDir);
    const terminal = allEvents.find(({ event }) => event.kind === 'attempt-terminal');
    expect(
      await fileText(rig.marker),
      `${output}\nattempt-terminal: ${JSON.stringify(terminal?.event.data)}`,
    ).toBe('called');

    const refs = (
      await run(
        'git',
        ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    const runnerBranch = refs.find((ref) => ref.startsWith('runner/'));
    expect(runnerBranch, output).toBeDefined();

    // Same technique as the local-ahead test above: the fake claude stub
    // makes exactly one commit on top of the worktree's starting point, so
    // that commit's parent IS the base the runner actually chose.
    const runnerBase = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${runnerBranch}^`], {
        env: gitEnv(),
      })
    ).stdout.trim();

    expect(
      runnerBase,
      `attempt base was ${runnerBase}, origin's new (unfetched) head is ${originAheadHead}`,
    ).toBe(originAheadHead);
  });

  // RP-619 R6: the `git` wrapper inside `runCliAttempt` fetches origin's
  // default branch before `worktree add`, and holds with `origin-fetch-failed`
  // when that fetch itself fails. A `git` on PATH ahead of the real one
  // intercepts ONLY that one fetch call (matched by `argv.includes('fetch')`
  // and the default-branch ref — never `argv[0] === 'fetch'`, because the
  // runner prefixes SESSION_SAFE_GIT_FLAGS (`-c core.fsmonitor=false …`)
  // ahead of every `gitResult` call, so the subcommand is never argv[0]) and
  // fails it; every other git invocation (`ls-remote`, the worktree add
  // itself, the session's own add/commit/push) passes through to the real
  // binary untouched.
  it('holds with origin-fetch-failed when the pre-worktree-add fetch of origin’s default branch itself fails (RP-619 R6)', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- never reached because the fetch fails [runner-owned]\n\n## Operator queue\n',
    });
    const originDefault = (
      await run('git', ['--git-dir', rig.origin, 'symbolic-ref', '--short', 'HEAD'], {
        env: gitEnv(),
      })
    ).stdout.trim();

    const realGit = (await run('which', ['git'])).stdout.trim();
    const gitBinDir = path.join(rig.root, 'git-bin');
    await mkdir(gitBinDir);
    await writeFile(
      path.join(gitBinDir, 'git'),
      `#!${process.execPath}\n` +
        `import { spawnSync } from 'node:child_process';\n` +
        `const argv = process.argv.slice(2);\n` +
        `const isTargetFetch = argv.includes('fetch') && argv.includes(${JSON.stringify(`refs/heads/${originDefault}`)});\n` +
        `if (isTargetFetch) {\n` +
        `  process.stderr.write('simulated origin fetch failure\\n');\n` +
        `  process.exit(1);\n` +
        `}\n` +
        `const result = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' });\n` +
        `process.exit(result.status ?? 1);\n`,
      'utf8',
    );
    await chmod(path.join(gitBinDir, 'git'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${gitBinDir}${path.delimiter}${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;

    // The fetch failure is hit before Claude is ever dispatched.
    expect(await fileText(rig.marker), output).toBeNull();

    const allEvents = await journalEventsBelow(rig.runDir);
    const terminal = allEvents.find(({ event }) => event.kind === 'attempt-terminal');
    expect(
      terminal?.event.data,
      `${output}\nattempt-terminal: ${JSON.stringify(terminal?.event.data)}`,
    ).toMatchObject({ outcome: 'hold', reason: 'origin-fetch-failed' });
  });

  // RP-619 R6: `origin-base-missing` is the RACE branch — origin's default
  // branch moves between the `ls-remote` snapshot (`ctx.baseSha`) and the
  // fetch the `git` wrapper runs just before `worktree add`. A sibling clone
  // with a ready, unpushed commit simulates a host-side merge that lands
  // exactly inside that window: the `git` shim intercepts the SAME targeted
  // fetch as the `origin-fetch-failed` test above, but instead of failing
  // it, pushes the sibling's commit to origin's default branch FIRST, then
  // lets the real fetch through — so the fetch succeeds, but the fetched
  // head is no longer `ctx.baseSha`.
  it("holds with origin-base-missing when origin's default branch moves between the ls-remote snapshot and the pre-worktree-add fetch (RP-619 R6)", async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- never reached because origin moves mid-fetch [runner-owned]\n\n## Operator queue\n',
    });
    const originDefault = (
      await run('git', ['--git-dir', rig.origin, 'symbolic-ref', '--short', 'HEAD'], {
        env: gitEnv(),
      })
    ).stdout.trim();

    const other = await mkdtemp(path.join(tmpdir(), 'runner-cli-origin-race-'));
    roots.push(other);
    await run('git', ['clone', '-q', rig.origin, other], { env: gitEnv() });
    await run('git', ['-C', other, 'config', 'user.name', 'Racing controller'], {
      env: gitEnv(),
    });
    await run('git', ['-C', other, 'config', 'user.email', 'racing@example.invalid'], {
      env: gitEnv(),
    });
    await writeFile(path.join(other, 'race-merge.txt'), 'merged mid-fetch\n', 'utf8');
    await run('git', ['-C', other, 'add', 'race-merge.txt'], { env: gitEnv() });
    await run(
      'git',
      ['-C', other, 'commit', '-qm', 'a host-side merge landed between ls-remote and fetch'],
      {
        env: gitEnv(),
      },
    );
    // Not pushed yet — the shim below pushes it at the exact moment the
    // targeted fetch fires, never before.

    const realGit = (await run('which', ['git'])).stdout.trim();
    const gitBinDir = path.join(rig.root, 'git-bin');
    await mkdir(gitBinDir);
    await writeFile(
      path.join(gitBinDir, 'git'),
      `#!${process.execPath}\n` +
        `import { spawnSync } from 'node:child_process';\n` +
        `const argv = process.argv.slice(2);\n` +
        `const isTargetFetch = argv.includes('fetch') && argv.includes(${JSON.stringify(`refs/heads/${originDefault}`)});\n` +
        `if (isTargetFetch) {\n` +
        `  const push = spawnSync(${JSON.stringify(realGit)}, ['-C', ${JSON.stringify(other)}, 'push', '-q', 'origin', ${JSON.stringify(`HEAD:${originDefault}`)}], { stdio: 'inherit' });\n` +
        `  if (push.status !== 0) {\n` +
        `    process.stderr.write('race fixture: failed to advance origin before the fetch\\n');\n` +
        `    process.exit(push.status ?? 1);\n` +
        `  }\n` +
        `}\n` +
        `const result = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' });\n` +
        `process.exit(result.status ?? 1);\n`,
      'utf8',
    );
    await chmod(path.join(gitBinDir, 'git'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${gitBinDir}${path.delimiter}${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;

    // Fixture sanity: origin's default branch really did move during the
    // run, i.e. the shim's mid-fetch push actually landed.
    const originHeadAfter = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${originDefault}`], {
        env: gitEnv(),
      })
    ).stdout.trim();
    const raceCommit = (
      await run('git', ['-C', other, 'rev-parse', 'HEAD'], { env: gitEnv() })
    ).stdout.trim();
    expect(originHeadAfter, output).toBe(raceCommit);

    // The race is hit before Claude is ever dispatched.
    expect(await fileText(rig.marker), output).toBeNull();

    const allEvents = await journalEventsBelow(rig.runDir);
    const terminal = allEvents.find(({ event }) => event.kind === 'attempt-terminal');
    expect(
      terminal?.event.data,
      `${output}\nattempt-terminal: ${JSON.stringify(terminal?.event.data)}`,
    ).toMatchObject({ outcome: 'hold', reason: 'origin-base-missing' });
  });

  it('runs a native attempt from a generated rig whose filesystem path contains a space', async () => {
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      directoryPrefix: 'runner cli-',
      plan: '## Agent queue\n- preserve filesystem paths [runner-owned]\n\n## Operator queue\n',
    });
    expect(rig.root).toContain(' ');

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(rig.marker)).toBeNull();
      return;
    }

    expect(result!.code).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');
    const refs = (
      await run(
        'git',
        ['--git-dir', rig.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    expect(refs.some((ref) => /^runner\/1-[0-9a-f]{8}$/.test(ref))).toBe(true);

    const allEvents = await journalEventsBelow(rig.runDir);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    expect(
      allEvents.find(({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal')
        ?.event.data,
    ).toMatchObject({ outcome: 'completed' });
    expect(
      allEvents.some(
        ({ event }) =>
          event.kind === 'check-result' &&
          event.data?.name === 'dod-0' &&
          event.data?.outcome === 'pass',
      ),
    ).toBe(true);
  });

  it('RP-619 r4 C1 (runner level) — an unreadable plan at the pushed head ends as hold, never completed', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      plan: '## Agent queue\n- ship fixture [runner-owned]\n\n## Operator queue\n',
    });

    // Overwrite the fake Claude binary: instead of editing PLAN.md (the
    // normal fixture), it DELETES it before pushing. `git show
    // <pushedHead>:PLAN.md` then fails — the exact "unreadable plan at the
    // pushed head" C1 names — and the runner must never read that failure
    // as "no plan-md line, so completed".
    await writeFile(
      path.join(rig.bin, 'claude'),
      `#!${process.execPath}\n` +
        `import { execFileSync } from 'node:child_process';\n` +
        `import { unlinkSync, writeFileSync } from 'node:fs';\n` +
        `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
        `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
        `process.stdout.write(stream);\n` +
        `unlinkSync('PLAN.md');\n` +
        `writeFileSync('runner-change.txt', 'completed\\n');\n` +
        `execFileSync('git', ['add', '-A']);\n` +
        `execFileSync('git', ['commit', '-m', 'runner fixture deletes PLAN.md']);\n` +
        `execFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(rig.bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    expect(result!.code, `${result!.stdout}\n${result!.stderr}`).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');

    const allEvents = await journalEventsBelow(rig.runDir);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const terminal = allEvents.find(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminal?.event.data).toMatchObject({ outcome: 'hold' });
  });

  // RP-619 R5 K3 (code "configured planPath unpinned"): a plan-md item whose
  // CONFIGURED plan is not `PLAN.md`. At the pushed head the configured plan
  // still lists the item, while an unrelated `PLAN.md` exists and lacks it.
  // The outcome must be `hold` — the runner must read the configured path,
  // never fall back to (or be fooled by) a hardcoded `PLAN.md`.
  it('RP-619 r5 K3 — a configured non-PLAN.md plan that still lists the item holds, even when a PLAN.md lacking it exists', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }), {
      attempt: true,
      // The unrelated fallback file: exists, but lacks the item entirely.
      plan: '## Agent queue\n\n## Operator queue\n',
    });

    await writeFile(
      path.join(rig.root, '.claude', 'queue.json'),
      JSON.stringify({ adapter: 'plan-md', options: { planPath: 'docs/QUEUE.md' } }),
      'utf8',
    );
    await mkdir(path.join(rig.root, 'docs'));
    await writeFile(
      path.join(rig.root, 'docs', 'QUEUE.md'),
      '## Agent queue\n- ship fixture [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await run('git', ['-C', rig.root, 'add', '.claude/queue.json', 'docs/QUEUE.md'], {
      env: gitEnv(),
    });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'configure a non-default plan path'], {
      env: gitEnv(),
    });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

    // The fake session leaves the configured plan (docs/QUEUE.md) untouched
    // — the item is still listed there at the pushed head — and pushes an
    // unrelated change, unlike the default fixture's `claude` binary, which
    // always edits the literal `PLAN.md` file.
    await writeFile(
      path.join(rig.bin, 'claude'),
      `#!${process.execPath}\n` +
        `import { execFileSync } from 'node:child_process';\n` +
        `import { writeFileSync } from 'node:fs';\n` +
        `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
        `writeFileSync(${JSON.stringify(rig.marker)}, 'called');\n` +
        `process.stdout.write(stream);\n` +
        `writeFileSync('runner-change.txt', 'completed\\n');\n` +
        `execFileSync('git', ['add', 'runner-change.txt']);\n` +
        `execFileSync('git', ['commit', '-m', 'runner fixture leaves the configured plan untouched']);\n` +
        `execFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(rig.bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    expect(result!.code, `${result!.stdout}\n${result!.stderr}`).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');

    const allEvents = await journalEventsBelow(rig.runDir);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const terminal = allEvents.find(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminal?.event.data).toMatchObject({ outcome: 'hold' });
  });
});
