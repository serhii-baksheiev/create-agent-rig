import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { onlyOnWindows, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

// AR-69, the half that needs no verdict schema: a cap on gate rounds.
//
// Every other stop in `autonomy.md` has something red behind it. A gate that keeps
// finding fixable prose has nothing red at all, so three strikes never fires and a
// run has no reason to stop re-entering it. The count therefore lives on disk, and
// passing it is a refusal rather than a judgement by the session that has already
// sunk two rounds into shipping.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(repoRoot, '.claude/scripts/git-env.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };
const { recordDecision } = (await import(
  pathToFileURL(
    path.join(
      repoRoot,
      'templates',
      'agent-os',
      'universal',
      '.claude',
      'scripts',
      'run-journal.mjs',
    ),
  ).href
)) as {
  recordDecision: (input: {
    runDir: string;
    gate: string;
    verdict: string;
    headSha: string;
    reviewers: string[];
    why?: string;
    now: string;
  }) => unknown;
};
const queueDir = path.join(
  repoRoot,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'scripts',
  'queue',
);
const load = (file: string) => import(pathToFileURL(path.join(queueDir, file)).href);
type Stages = { run: <T>(label: string, operation: () => Promise<T>) => Promise<T> };
const { createStageDiagnostics } = await import(
  pathToFileURL(path.join(repoRoot, 'test/template/lib/stage-diagnostics.mjs')).href
);

/** The opposite of `onlyOnWindows()` — see check-run.test.ts's own copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'RP-682 comment 26298, mechanism 2: Windows can reuse a just-freed PID inside this window; the mocked-probe case covers recovery there instead',
});

/** A counts file in its own directory, so nothing here can touch the checkout. */
const roundsFile = async (contents?: unknown): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gate-rounds-'));
  const file = path.join(dir, 'gate-rounds.json');
  if (contents !== undefined) {
    await writeFile(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  return file;
};

type ReadFault = string | { code: string; next: 'missing' | 'malformed' };
type ReadFaultResult = {
  code: number;
  stdout: string;
  stderr: string;
  attempts: number;
  bytes: string | null;
  files: string[];
};

// The real Windows failure happens before parsing, at the fs boundary. Keep the
// fault there too: a child loads the canonical module after a Node built-in
// preload replaces only reads of this one fixture counter. There is no
// production seam or timing race hidden in the test.
const runReadFaultedCounter = async (faults: readonly ReadFault[]): Promise<ReadFaultResult> => {
  const root = await mkdtemp(path.join(tmpdir(), 'gate-round-read-fault-'));
  const roundsPath = path.join(root, 'gate-rounds.json');
  const preload = path.join(root, 'fault-read.mjs');
  const runner = path.join(root, 'run-counter.mjs');
  const attemptsPath = path.join(root, 'attempts');
  await writeFile(roundsPath, JSON.stringify({ 'fix/a': 1 }));
  await writeFile(
    preload,
    `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.readFileSync;
const faults = JSON.parse(process.env.RP649_READ_FAULTS);
let attempts = 0;
fs.readFileSync = function(file, ...args) {
  if (path.resolve(String(file)) === path.resolve(process.env.RP649_ROUNDS) && faults.length) {
    const fault = faults.shift();
    attempts += 1;
    if (fault.next === 'missing') fs.unlinkSync(process.env.RP649_ROUNDS);
    if (fault.next === 'malformed') fs.writeFileSync(process.env.RP649_ROUNDS, '{');
    const error = new Error('injected counter read refusal');
    error.code = fault.code;
    throw error;
  }
  return original.call(this, file, ...args);
};
process.on('exit', () => fs.writeFileSync(process.env.RP649_ATTEMPTS, String(attempts)));
syncBuiltinESMExports();
`,
  );
  await writeFile(
    runner,
    `import { recordGateRound } from ${JSON.stringify(pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href)};
try {
  console.log(JSON.stringify({ result: recordGateRound({ roundsPath: process.env.RP649_ROUNDS, branch: 'fix/a' }) }));
} catch (error) {
  console.log(JSON.stringify({ error: { message: String(error?.message ?? error), cause: error?.cause?.code ?? null } }));
  process.exitCode = 1;
}
`,
  );
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        execFile(
          process.execPath,
          ['--import', pathToFileURL(preload).href, runner],
          {
            timeout: 5_000,
            env: {
              ...withoutGitLocation(),
              RP649_ROUNDS: roundsPath,
              RP649_READ_FAULTS: JSON.stringify(
                faults.map((fault) => (typeof fault === 'string' ? { code: fault } : fault)),
              ),
              RP649_ATTEMPTS: attemptsPath,
            },
          },
          (error, stdout, stderr) =>
            resolve({
              code: error && typeof error.code === 'number' ? error.code : 0,
              stdout: String(stdout),
              stderr: String(stderr),
            }),
        ).once('error', reject);
      },
    );
    let bytes: string | null = null;
    try {
      bytes = await readFile(roundsPath, 'utf8');
    } catch (error) {
      if (!['ENOENT', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    return {
      ...result,
      attempts: Number(await readFile(attemptsPath, 'utf8')),
      bytes,
      files: await readdir(root),
    };
  } finally {
    await removeFixture(root);
  }
};

describe('the count is on disk, so a fresh session cannot restart it', () => {
  it('reads no rounds before any gate has run', async () => {
    const { gateRoundsFor } = await load('gate-rounds.mjs');
    expect(gateRoundsFor({ roundsPath: await roundsFile(), branch: 'feat/x' })).toBe(0);
  });

  it('counts per branch, so two tasks in flight do not share a budget', async () => {
    const { recordGateRound, gateRoundsFor } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile();

    expect(recordGateRound({ roundsPath, branch: 'fix/a' }).rounds).toBe(1);
    expect(recordGateRound({ roundsPath, branch: 'fix/a' }).rounds).toBe(2);
    expect(recordGateRound({ roundsPath, branch: 'fix/b' }).rounds).toBe(1);

    expect(gateRoundsFor({ roundsPath, branch: 'fix/a' })).toBe(2);
    expect(gateRoundsFor({ roundsPath, branch: 'fix/b' })).toBe(1);
  });

  // 🔴 The failure a review round found in the version that kept the count in
  // `queue.state.json`: a forgiving reader plus a whole-file writer means an
  // unparseable file reads as `{}` and is then written back as a fresh snapshot —
  // silently, exit 0. There the lost field was `lastCompletedTier`, the permissive
  // value that lets a second elevated item straight through. The counter has its own
  // file now and refuses instead, because reading a broken counter as zero hands the
  // branch a full cap at the exact moment something is already wrong with it.
  it('refuses a counts file it cannot parse, rather than starting the count over', async () => {
    const { gateRoundsFor, recordGateRound } = await load('gate-rounds.mjs');
    for (const broken of ['{"fix/a": 2', 'null', '[1,2]', '"two"', '42']) {
      const roundsPath = await roundsFile(broken);
      expect(() => gateRoundsFor({ roundsPath, branch: 'fix/a' }), broken).toThrow(
        /cannot be read|not valid JSON/,
      );
      expect(() => recordGateRound({ roundsPath, branch: 'fix/a' }), broken).toThrow(
        /cannot be read|not valid JSON/,
      );
    }
  });

  // One bad entry is not one bad file: dropping the entry costs that branch a fresh
  // cap, while refusing would block every branch in the checkout.
  it('drops a single malformed entry and keeps the rest', async () => {
    const { gateRoundsFor } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile({ 'fix/a': 'many', 'fix/b': -1, 'fix/c': 2 });
    expect(gateRoundsFor({ roundsPath, branch: 'fix/a' })).toBe(0);
    expect(gateRoundsFor({ roundsPath, branch: 'fix/b' })).toBe(0);
    expect(gateRoundsFor({ roundsPath, branch: 'fix/c' })).toBe(2);
  });

  // 🔴 `git rev-parse --abbrev-ref HEAD` prints the literal `HEAD` on a detached
  // checkout — mid-rebase, after `gh pr checkout` of a fork, in CI. It is a
  // non-empty string, so an "is it a string" check accepts it and every task in the
  // directory shares one budget. A review round found exactly that hole under a
  // comment claiming it was closed.
  it('refuses the literal HEAD and an absent branch', async () => {
    const { recordGateRound } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile();
    expect(() => recordGateRound({ roundsPath, branch: 'HEAD' })).toThrow(/detached/);
    for (const bad of [undefined, null, '', '   ', 7]) {
      expect(() => recordGateRound({ roundsPath, branch: bad }), JSON.stringify(bad)).toThrow(
        /counted per branch/,
      );
    }
  });

  // 🔴 A branch named `__proto__` resolved to an inherited value rather than a count,
  // so the increment produced the string `"[object Object]1"` — and every numeric
  // comparison against the cap answers false, which is unlimited rounds. Silent.
  it('counts a branch named after an Object prototype key like any other', async () => {
    const { recordGateRound, gateRoundsFor } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile();
    for (const hostile of ['__proto__', 'constructor', 'toString']) {
      expect(recordGateRound({ roundsPath, branch: hostile }).rounds, hostile).toBe(1);
      expect(recordGateRound({ roundsPath, branch: hostile }).rounds, hostile).toBe(2);
      expect(gateRoundsFor({ roundsPath, branch: hostile }), hostile).toBe(2);
    }
    // and the file it wrote is readable as plain data, not as a prototype trick
    expect(JSON.parse(await readFile(roundsPath, 'utf8'))).toMatchObject({ constructor: 2 });
  });

  it('leaves no temp file behind, so the reader never meets a half-written one', async () => {
    const { recordGateRound } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile();
    recordGateRound({ roundsPath, branch: 'fix/a' });
    expect(await readdir(path.dirname(roundsPath))).toEqual(['gate-rounds.json']);
  });
});

describe('a transient counter read is bounded and never becomes a fresh count', () => {
  it.each(['EPERM', 'EBUSY'])(
    'retries a finite %s refusal and preserves the existing count',
    async (code) => {
      const result = await runReadFaultedCounter([code, code]);

      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ result: { rounds: 2 } });
      expect(result.attempts).toBe(2);
      expect(result.bytes).toBe('{\n  "fix/a": 2\n}\n');
      expect(result.files).toEqual([
        'attempts',
        'fault-read.mjs',
        'gate-rounds.json',
        'run-counter.mjs',
      ]);
    },
  );

  it.each(['EPERM', 'EBUSY'])(
    'fails closed after a finite sequence of persistent %s refusals',
    async (code) => {
      const original = JSON.stringify({ 'fix/a': 1 });
      const result = await runReadFaultedCounter(Array.from({ length: 50 }, () => code));
      const reported = JSON.parse(result.stdout) as {
        error: { message: string; cause: string | null };
      };

      expect(result.code).toBe(1);
      expect(reported.error.cause).toBe(code);
      expect(reported.error.message).toMatch(/gate rounds.*unknown|could not be read/i);
      expect(reported.error.message).toContain('gate-rounds.json');
      expect(reported.error.message).toContain(code);
      expect(result.attempts).toBeGreaterThan(1);
      expect(result.attempts).toBeLessThan(50);
      expect(result.bytes).toBe(original);
      expect(result.files).toEqual([
        'attempts',
        'fault-read.mjs',
        'gate-rounds.json',
        'run-counter.mjs',
      ]);
    },
  );

  it('does not retry another read error or change the counter', async () => {
    const original = JSON.stringify({ 'fix/a': 1 });
    const result = await runReadFaultedCounter(['EACCES']);
    const reported = JSON.parse(result.stdout) as {
      error: { message: string; cause: string | null };
    };

    expect(result.code).toBe(1);
    expect(reported.error.cause).toBe('EACCES');
    expect(reported.error.message).toContain('gate-rounds.json');
    expect(reported.error.message).toContain('EACCES');
    expect(result.attempts).toBe(1);
    expect(result.bytes).toBe(original);
    expect(result.files).toEqual([
      'attempts',
      'fault-read.mjs',
      'gate-rounds.json',
      'run-counter.mjs',
    ]);
  });

  it.each([
    ['missing', [{ code: 'EPERM', next: 'missing' }], null, 'ENOENT'],
    ['not-directory', ['EBUSY', 'ENOTDIR'], JSON.stringify({ 'fix/a': 1 }), 'ENOTDIR'],
    ['malformed', [{ code: 'EBUSY', next: 'malformed' }], '{', null],
  ] as const)(
    'does not map a later %s counter state to zero after an observed transient refusal',
    async (_state, faults, bytes, finalCode) => {
      const result = await runReadFaultedCounter(faults);
      const reported = JSON.parse(result.stdout) as { error: { message: string } };

      expect(result.code).toBe(1);
      expect(reported.error.message).toMatch(
        /gate rounds.*unknown|could not be read|not valid JSON/i,
      );
      expect(reported.error.message).toContain('gate-rounds.json');
      if (finalCode) {
        expect(reported.error.message).not.toMatch(/\bexists\b/i);
        expect(reported.error.message).toContain(finalCode);
      }
      expect(result.attempts).toBe(faults.length);
      expect(result.bytes).toBe(bytes);
      expect(result.files).toEqual(
        bytes === null
          ? ['attempts', 'fault-read.mjs', 'run-counter.mjs']
          : ['attempts', 'fault-read.mjs', 'gate-rounds.json', 'run-counter.mjs'],
      );
    },
  );
});

describe('the verdict on a round count is pure, so the rule is one implementation', () => {
  it('passes up to the cap and refuses past it', async () => {
    const { gateRoundVerdict, DEFAULT_MAX_GATE_ROUNDS } = await load('core.mjs');
    expect(DEFAULT_MAX_GATE_ROUNDS).toBe(3);

    // `rounds` includes the round about to run, so a cap of 3 allows 1, 2 and 3.
    expect(gateRoundVerdict(1).exceeded).toBe(false);
    expect(gateRoundVerdict(2).exceeded).toBe(false);
    expect(gateRoundVerdict(3).exceeded).toBe(false);
    expect(gateRoundVerdict(4).exceeded).toBe(true);
    expect(gateRoundVerdict(4).max).toBe(3);
  });

  it('takes the cap from the queue config when it names one', async () => {
    const { gateRoundVerdict } = await load('core.mjs');
    expect(gateRoundVerdict(4, 5).exceeded).toBe(false);
    expect(gateRoundVerdict(6, 5).exceeded).toBe(true);
  });

  it('refuses a cap that would block the first round', async () => {
    const { gateRoundVerdict } = await load('core.mjs');
    for (const bad of [0, -1, 'two', null, 1.5]) {
      expect(() => gateRoundVerdict(1, bad), JSON.stringify(bad)).toThrow(/maxGateRounds/);
    }
  });

  it('names the stop the loop escalates on, and keeps it out of the skip vocabulary', async () => {
    const { SKIP_CAUSES, gateRoundVerdict } = await load('core.mjs');
    expect(gateRoundVerdict(4).stop).toBe('documented-stall');
    // `SKIP_CAUSES` are reasons an item was passed over in selection; this ends a
    // task. One vocabulary for both makes every sentence about either one wrong.
    expect(SKIP_CAUSES).not.toContain('documented-stall');
  });
});

describe('the CLI is what pr-ship calls, so the two failures have different exit codes', () => {
  let fanOutSequence = 0;
  const recordedGateRoundRunDirs = new Set<string>();
  // 🔴 Every case passes `--config`. `projectRoot` comes from the SCRIPT's location,
  // not the cwd, so an earlier version of these tests that set `cwd` to a temp
  // directory silently counted rounds into this repository's own state — visible
  // only because a later case inherited six rounds from earlier ones.
  const run = (
    args: string[],
    stages?: Stages,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    let onExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      onExit = resolve;
    });
    const closed = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(
        process.execPath,
        [path.join(queueDir, 'index.mjs'), ...args],
        { env },
        (e, out, err) => {
          resolve({
            code: e && typeof e.code === 'number' ? e.code : 0,
            stdout: String(out),
            stderr: String(err),
          });
        },
      );
      child.once('exit', onExit);
      child.once('error', onExit);
    });
    if (!stages) return closed;
    return stages
      .run('cli-execution', () => exited)
      .then(() => stages.run('child-cleanup', () => closed));
  };

  // A config at `<repo>/.claude/queue.json` inside a committed, pushed temp
  // repository: since AR-141 the command refuses to count on a checkout that
  // cannot ship, and it finds that checkout from the config's root.
  const gitIn = (cwd: string, args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        // Sanitised: a hook-exported GIT_DIR would aim this at the shared repo (AR-148).
        ...withoutGitLocation(),
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();

  const repo = async (roots?: string[]): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gate-cli-'));
    roots?.push(dir);
    const remote = await mkdtemp(path.join(tmpdir(), 'gate-remote-'));
    roots?.push(remote);
    gitIn(remote, ['init', '--bare', '-q']);
    gitIn(dir, ['init', '-q', '-b', 'main']);
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeFile(
      path.join(dir, '.gitignore'),
      '.claude/*.gate-rounds.json\n.claude/queue.state.json\n',
    );
    await writeFile(path.join(dir, 'README.md'), 'x\n');
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', 'init']);
    gitIn(dir, ['remote', 'add', 'origin', remote]);
    gitIn(dir, ['push', '-q', '-u', 'origin', 'main']);
    return dir;
  };

  const defaultQueueConfig = { adapter: 'plan-md' };
  let defaultConfigTemplate: Promise<string> | null = null;

  const buildDefaultConfigTemplate = async (): Promise<string> => {
    const root = await mkdtemp(path.join(tmpdir(), 'gate-default-config-template-'));
    const dir = path.join(root, 'repo');
    const remote = path.join(root, 'remote');
    await mkdir(dir);
    await mkdir(remote);
    gitIn(remote, ['init', '--bare', '-q']);
    gitIn(dir, ['init', '-q', '-b', 'main']);
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeFile(
      path.join(dir, '.gitignore'),
      '.claude/*.gate-rounds.json\n.claude/queue.state.json\n',
    );
    await writeFile(path.join(dir, 'README.md'), 'x\n');
    await writeFile(path.join(dir, '.claude', 'queue.json'), JSON.stringify(defaultQueueConfig));
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', 'config']);
    gitIn(dir, ['remote', 'add', 'origin', remote]);
    gitIn(dir, ['push', '-q', '-u', 'origin', 'main']);
    return root;
  };

  const defaultConfig = async (roots?: string[]): Promise<string> => {
    if (!defaultConfigTemplate) defaultConfigTemplate = buildDefaultConfigTemplate();
    const template = await defaultConfigTemplate;
    const dir = await mkdtemp(path.join(tmpdir(), 'gate-cli-'));
    const remote = await mkdtemp(path.join(tmpdir(), 'gate-remote-'));
    roots?.push(dir, remote);
    await cp(path.join(template, 'repo'), dir, { recursive: true });
    await cp(path.join(template, 'remote'), remote, { recursive: true });
    gitIn(dir, ['remote', 'set-url', 'origin', remote]);
    return path.join(dir, '.claude', 'queue.json');
  };

  beforeAll(async () => {
    if (!defaultConfigTemplate) defaultConfigTemplate = buildDefaultConfigTemplate();
    await defaultConfigTemplate;
  });

  // Later attempts must be able to read every earlier same-branch journal.
  // The test owns these temporary journals until its fixture has finished.
  afterEach(async () => {
    await Promise.all([...recordedGateRoundRunDirs].map((runDir) => removeFixture(runDir)));
    recordedGateRoundRunDirs.clear();
  });

  const config = async (
    contents: unknown = defaultQueueConfig,
    roots?: string[],
  ): Promise<string> => {
    if (contents === defaultQueueConfig) return defaultConfig(roots);
    const dir = await repo(roots);
    const file = path.join(dir, '.claude', 'queue.json');
    await writeFile(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', 'config']);
    gitIn(dir, ['push', '-q']);
    return file;
  };

  const configOnly = async (contents: unknown, roots?: string[]): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gate-config-only-'));
    roots?.push(dir);
    const file = path.join(dir, '.claude', 'queue.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return file;
  };

  const countsFile = (cfg: string) => cfg.replace(/(\.json)?$/, '.gate-rounds.json');

  /** Reserve, then record the non-empty exact-head fan-out that consumes the slot. */
  const runRecordedGateRound = async (
    args: string[],
    cfg: string,
    stages?: Stages,
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    const root = path.join(path.dirname(cfg), '..');
    const runDir = await mkdtemp(path.join(tmpdir(), `gate-round-evidence-${fanOutSequence++}-`));
    recordedGateRoundRunDirs.add(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const reserved = await run([...args, '--reserve'], stages, env);
    if (reserved.code !== 0) return reserved;
    const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    if (!token)
      throw new Error(`gate-round --reserve did not emit a reservation token: ${reserved.stdout}`);
    recordDecision({
      runDir,
      gate: 'reviewer-fan-out',
      verdict: 'launched',
      headSha: gitIn(root, ['rev-parse', 'HEAD']),
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
      now: '2026-10-18T00:00:00.000Z',
    });
    return run([...args, '--reservation', token], stages, env);
  };

  // AR-141: a round names a head; a head that is not committed and pushed is
  // not one the reviewers or CI will ever see.
  describe('refuses to count on a checkout that cannot ship', () => {
    it('refuses to count a round on a dirty tree, and counts nothing', async () => {
      const cfg = await config();
      await writeFile(path.join(path.dirname(cfg), '..', 'scratch.txt'), 'uncommitted');
      const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/working tree is dirty/);
      expect(result.stderr).toMatch(/nothing was counted/);
      expect(result.stderr).toMatch(/NOT an exhausted cap/);
      expect(existsSync(countsFile(cfg))).toBe(false);
    });

    it('refuses to count a round on a HEAD its upstream has not seen', async () => {
      const cfg = await config();
      const dir = path.join(path.dirname(cfg), '..');
      await writeFile(path.join(dir, 'more.txt'), 'x');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-q', '-m', 'unpushed']);
      const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/1 commit\(s\) ahead of its upstream/);
      expect(existsSync(countsFile(cfg))).toBe(false);
    });

    it('refuses to count a round on a branch with no upstream', async () => {
      const cfg = await config();
      const dir = path.join(path.dirname(cfg), '..');
      gitIn(dir, ['checkout', '-q', '-b', 'fix/a']);
      const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/no upstream/);
      expect(existsSync(countsFile(cfg))).toBe(false);
    });

    it('counts once the branch is committed and pushed', async () => {
      const stages: Stages = createStageDiagnostics();
      const roots: string[] = [];
      try {
        const cfg = await stages.run('pushed-branch-config-setup', () => config(undefined, roots));
        const dir = path.join(path.dirname(cfg), '..');
        await stages.run('pushed-branch-checkout', async () => {
          gitIn(dir, ['checkout', '-q', '-b', 'fix/a']);
        });
        await stages.run('pushed-branch-push', async () => {
          gitIn(dir, ['push', '-q', '-u', 'origin', 'fix/a']);
        });
        const result = await runRecordedGateRound(
          ['gate-round', '--branch', 'fix/a', '--config', cfg],
          cfg,
          stages,
        );
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toMatch(/round 1 of 3/);
      } finally {
        await stages.run('pushed-branch-fixture-teardown', async () => {
          for (const root of roots) await removeFixture(root);
        });
      }
    });

    // RP-450: the loop's own stop (SKILL.md §7) writes "an entry ... at the TOP
    // of `journal/YYYY-MM.md` — this month's file" and, with no item branch
    // checked out, leaves that one file untracked on the default branch. The
    // very next run's pr-ship step 0 then found the checkout dirty and refused
    // — the controller had to stash the file for a whole session. These pin
    // the fix: `checkoutIsShippable` ignores an untracked `journal/YYYY-MM.md`
    // and nothing else.
    describe("the previous stop's own untracked journal entry (RP-450)", () => {
      it('passes gate-round on an untracked journal/YYYY-MM.md, and counts the round', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'journal'), { recursive: true });
        await writeFile(path.join(dir, 'journal', '2026-10.md'), '## stop entry\n');
        const result = await runRecordedGateRound(
          ['gate-round', '--branch', 'fix/a', '--config', cfg],
          cfg,
        );
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toMatch(/round 1 of 3/);
      });

      // Rule under test: the exemption is scoped to the literal `journal/`
      // directory — not "one path segment", which a loosened
      // `[^/]+\/\d{4}-\d{2}\.md$` would also accept. The name is otherwise a
      // perfectly valid entry (right YYYY-MM name, right extension, flat), so
      // only the directory makes it refuse; a widened directory match is the
      // only way this file could pass.
      it('still refuses on a valid-looking entry filed under the wrong directory (docs/2026-10.md alone)', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'docs'), { recursive: true });
        await writeFile(path.join(dir, 'docs', '2026-10.md'), 'not the journal\n');
        const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/working tree is dirty/);
        expect(existsSync(countsFile(cfg))).toBe(false);
      });

      // Rule under test: the exemption requires the `journal/` directory to be
      // PRESENT, not merely permitted — a loosened `(?:journal\/)?` would also
      // accept the same YYYY-MM.md name sitting at the repo root, with no
      // directory at all. Everything else about this file matches a real
      // entry, so only the missing directory makes it refuse.
      it('still refuses on a valid-looking entry with no journal/ directory at all (root-level 2026-10.md alone)', async () => {
        const stages: Stages = createStageDiagnostics();
        const roots: string[] = [];
        try {
          const cfg = await stages.run('rp450-config-setup', () => config(undefined, roots));
          const dir = path.join(path.dirname(cfg), '..');
          await stages.run('rp450-root-entry', () =>
            writeFile(path.join(dir, '2026-10.md'), 'not the journal\n'),
          );
          const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg], stages);
          expect(result.code).toBe(1);
          expect(result.stderr).toMatch(/working tree is dirty/);
          expect(existsSync(countsFile(cfg))).toBe(false);
        } finally {
          await stages.run('rp450-fixture-teardown', async () => {
            for (const root of roots) await removeFixture(root);
          });
        }
      });

      // Rule under test: the exemption is for an UNTRACKED stop entry only. A
      // modified, already-committed journal file is a real edit to a head that
      // has not been pushed, which is exactly the state AR-141 exists to catch
      // — exempting it would let an in-progress edit to the journal slip a
      // round through unreviewed.
      it('still refuses on a modified, tracked journal/YYYY-MM.md', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'journal'), { recursive: true });
        await writeFile(path.join(dir, 'journal', '2026-10.md'), '## first entry\n');
        gitIn(dir, ['add', '-A']);
        gitIn(dir, ['commit', '-q', '-m', 'journal: first entry']);
        gitIn(dir, ['push', '-q']);
        await writeFile(path.join(dir, 'journal', '2026-10.md'), '## edited entry\n');
        const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/working tree is dirty/);
        expect(existsSync(countsFile(cfg))).toBe(false);
      });

      // Rule under test: the exempt shape requires FLATNESS — directly under
      // `journal/`, no subdirectory. SKILL.md §7 never describes the stop as
      // writing into a subdirectory, so a nested file is not the stop's entry;
      // widening the match to any depth would also excuse an unrelated
      // untracked file nested anywhere under `journal/`. Nothing else in the
      // tree is untracked, so a looser "any path under journal/" match is the
      // only way this one could pass.
      it('still refuses on a nested untracked file under journal/ (journal/sub/2026-10.md alone)', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'journal', 'sub'), { recursive: true });
        await writeFile(path.join(dir, 'journal', 'sub', '2026-10.md'), 'nested\n');
        const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/working tree is dirty/);
        expect(existsSync(countsFile(cfg))).toBe(false);
      });

      // Rule under test: the exempt shape requires the `.md` EXTENSION.
      // SKILL.md §7 never describes the stop as writing a non-markdown file,
      // so a flat non-`.md` file under `journal/` is not the stop's entry;
      // widening the match to any flat filename would also excuse an
      // unrelated untracked file that merely happens to sit flat under
      // `journal/`. The name keeps the exact YYYY-MM shape of a real entry —
      // only the extension differs — so a looser match that dropped the
      // extension check (while still requiring the YYYY-MM name) would also
      // pass this file, and nothing else in the tree is untracked to make
      // this one refuse for any other reason.
      it('still refuses on a flat untracked journal/2026-10.txt (YYYY-MM name, wrong extension) alone', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'journal'), { recursive: true });
        await writeFile(path.join(dir, 'journal', '2026-10.txt'), 'not markdown\n');
        const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/working tree is dirty/);
        expect(existsSync(countsFile(cfg))).toBe(false);
      });

      // Rule under test: the exempt shape requires the YYYY-MM NAME exactly —
      // not merely "some `.md` file flat under `journal/`". SKILL.md §7 names
      // the stop's own entry as this month's dated file, never a file named
      // anything else; widening the match to any flat `.md` name would also
      // excuse an unrelated untracked markdown file (a README, a stray note)
      // that merely happens to sit flat under `journal/`. Nothing else in the
      // tree is untracked, so a looser "any flat .md under journal/" match is
      // the only way this one could pass.
      it('still refuses on a flat untracked .md file under journal/ that is not YYYY-MM (journal/README.md alone)', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'journal'), { recursive: true });
        await writeFile(path.join(dir, 'journal', 'README.md'), 'not a stop entry\n');
        const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/working tree is dirty/);
        expect(existsSync(countsFile(cfg))).toBe(false);
      });

      // Rule under test: the exemption covers the journal entry alone — it
      // does not turn "the tree has an untracked journal entry" into "the
      // tree is clean", so a second, unrelated untracked file still refuses.
      it('still refuses when an untracked journal entry sits alongside another untracked file', async () => {
        const cfg = await config();
        const dir = path.join(path.dirname(cfg), '..');
        await mkdir(path.join(dir, 'journal'), { recursive: true });
        await writeFile(path.join(dir, 'journal', '2026-10.md'), '## stop entry\n');
        await writeFile(path.join(dir, 'scratch.txt'), 'uncommitted\n');
        const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/working tree is dirty/);
        expect(existsSync(countsFile(cfg))).toBe(false);
      });
    });
  });

  it('counts a round and exits 0 while inside the cap', async () => {
    const cfg = await config();
    const first = await runRecordedGateRound(
      ['gate-round', '--branch', 'fix/a', '--config', cfg],
      cfg,
    );
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/round 1 of 3/);
    expect(first.stdout).not.toMatch(/last round this branch gets/);

    const second = await runRecordedGateRound(
      ['gate-round', '--branch', 'fix/a', '--config', cfg],
      cfg,
    );
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toMatch(/round 2 of 3/);
    expect(second.stdout).not.toMatch(/last round this branch gets/);

    const third = await runRecordedGateRound(
      ['gate-round', '--branch', 'fix/a', '--config', cfg],
      cfg,
    );
    expect(third.code, third.stderr).toBe(0);
    expect(third.stdout).toMatch(/round 3 of 3/);
    expect(third.stdout).toMatch(/last round this branch gets/);
  });

  // 🔴 Exit 2 is pinned as a NUMBER, not as "non-zero". `pr-ship` ends the task on
  // it, so collapsing it with exit 1 makes a broken config escalate a healthy item —
  // which is what the first version of this skill's prose told the reader to do.
  it('exits 2 — and only 2 — when the rounds are spent', async () => {
    const cfg = await config();
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);

    const fourth = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
    expect(fourth.code).toBe(2);
    expect(fourth.stderr).toMatch(/GATE ROUNDS EXHAUSTED/);
    expect(fourth.stderr).toMatch(/documented-stall/);
  });

  // AR-115: the refusal states the cap, not a verdict on convergence. On one branch
  // the blockers went 8 -> 3 -> 8 and the granted third round found that round 2's
  // fix had opened the mirror of the bug it closed — a message asserting "the fixes
  // are not converging" argued against the round that paid, having measured nothing.
  it('states the round count and the cap, and passes no judgement on convergence', async () => {
    const cfg = await config();
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);

    const fourth = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
    expect(fourth.code).toBe(2);
    // RP-442: an exhausted call is not counted, so the number stated is the
    // rounds actually SPENT (3), not a phantom fourth round nothing recorded.
    expect(fourth.stderr).toMatch(/3 rounds on fix\/a, cap is 3/);
    expect(fourth.stderr).not.toMatch(/converg/i);
    expect(fourth.stderr).not.toMatch(/thrash/i);
    expect(fourth.stderr).toMatch(/this command measured only the count/);
  });

  // RP-442: an exhausted call is not a round. Repeating it must never move
  // the counter past the cap it exists to enforce — a retried `pr-ship`
  // step 0 (its own plain, pre-authorization call) must find the branch
  // exactly where the cap left it, however many times it is repeated.
  it('a fourth plain call exits 2 and never moves the counter, however many times it is repeated', async () => {
    const cfg = await config();
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);
    const exhaustedSnapshot = JSON.parse(await readFile(countsFile(cfg), 'utf8'));
    expect(exhaustedSnapshot['fix/a']).toBe(3);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await run(['gate-round', '--branch', 'fix/a', '--config', cfg]);
      expect(result.code, `attempt ${attempt}`).toBe(2);
      expect(JSON.parse(await readFile(countsFile(cfg), 'utf8')), `attempt ${attempt}`).toEqual(
        exhaustedSnapshot,
      );
    }
  });

  it('exits 1 on its own failures, and says it is not an exhausted cap', async () => {
    const stages: Stages = createStageDiagnostics();
    const roots: string[] = [];
    try {
      const brokenConfig = await stages.run('broken-config-setup', () => configOnly('{', roots));
      expect(existsSync(path.join(path.dirname(brokenConfig), '..', '.git'))).toBe(false);
      const broken = await run(
        ['gate-round', '--branch', 'fix/a', '--config', brokenConfig],
        stages,
      );
      expect(broken.code).toBe(1);
      expect(broken.stderr).toMatch(/NOT an exhausted cap/);
      expect(existsSync(countsFile(brokenConfig))).toBe(false);

      const badCapConfig = await stages.run('bad-cap-setup', () =>
        configOnly(
          {
            adapter: 'plan-md',
            options: { maxGateRounds: 0 },
          },
          roots,
        ),
      );
      expect(existsSync(path.join(path.dirname(badCapConfig), '..', '.git'))).toBe(false);
      const badCap = await run(
        ['gate-round', '--branch', 'fix/a', '--config', badCapConfig],
        stages,
      );
      expect(badCap.code).toBe(1);
      expect(badCap.stderr).toMatch(/maxGateRounds/);
      expect(existsSync(countsFile(badCapConfig))).toBe(false);

      const validConfig = await stages.run('pushed-fixture-setup', () => config(undefined, roots));
      const detached = await run(
        ['gate-round', '--branch', 'HEAD', '--config', validConfig],
        stages,
      );
      expect(detached.code).toBe(1);
      expect(detached.stderr).toMatch(/detached/);
      expect(existsSync(countsFile(validConfig))).toBe(false);

      const noBranch = await run(['gate-round', '--config', validConfig], stages);
      expect(noBranch.code).toBe(1);
      expect(noBranch.stderr).toMatch(/counted per branch/);
      expect(existsSync(countsFile(validConfig))).toBe(false);
    } finally {
      await stages.run('fixture-teardown', async () => {
        for (const root of roots) await removeFixture(root);
      });
    }
  });

  // RP-544: a reservation with two matching reviewer fan-outs is counted — the
  // consume call writes both rounds to disk — before this command's own
  // single-launch check throws. That throw must not read as "fix the cause and
  // run step 0 again, retrying costs nothing": the retry already has two rounds
  // on the counter.
  it('a reservation-consume that finds two fan-outs persists the rounds, then fails saying state may have persisted', async () => {
    const stages: Stages = createStageDiagnostics();
    const roots: string[] = [];
    try {
      const cfg = await stages.run('config-setup', () => config(undefined, roots));
      const root = path.join(path.dirname(cfg), '..');
      const runDir = await stages.run('rundir-setup', () =>
        mkdtemp(path.join(tmpdir(), 'gate-round-persisted-')),
      );
      roots.push(runDir);
      const env = { ...process.env, RIG_RUN_DIR: runDir };

      const reserved = await run(
        ['gate-round', '--branch', 'fix/a', '--config', cfg, '--reserve'],
        stages,
        env,
      );
      expect(reserved.code, reserved.stderr).toBe(0);
      const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
      if (!token) {
        throw new Error(
          `gate-round --reserve did not emit a reservation token: ${reserved.stdout}`,
        );
      }
      const headSha = gitIn(root, ['rev-parse', 'HEAD']);
      recordDecision({
        runDir,
        gate: 'reviewer-fan-out',
        verdict: 'launched',
        headSha,
        reviewers: ['code-reviewer'],
        why: `gate-round reservation: ${token}`,
        now: '2026-10-18T00:00:00.000Z',
      });
      recordDecision({
        runDir,
        gate: 'reviewer-fan-out',
        verdict: 'launched',
        headSha,
        reviewers: ['security-scanner'],
        why: `gate-round reservation: ${token}`,
        now: '2026-10-18T00:00:01.000Z',
      });

      const consumed = await run(
        ['gate-round', '--branch', 'fix/a', '--config', cfg, '--reservation', token],
        stages,
        env,
      );
      expect(consumed.code).toBe(1);
      expect(consumed.stderr).toMatch(/multiple matching reviewer fan-outs/);
      expect(consumed.stderr).toMatch(/may have persisted/);
      expect(consumed.stderr).not.toMatch(/Nothing was counted/);
      expect(consumed.stderr).not.toMatch(/run step 0 again/);

      // The rounds the failing call counted are really on disk, not just the
      // over-approximating flag's say-so.
      const check = await run(
        ['gate-round', '--branch', 'fix/a', '--config', cfg, '--check'],
        stages,
      );
      expect(check.code, check.stderr).toBe(0);
      expect(check.stdout).toMatch(/\b2 of\b/);
    } finally {
      await stages.run('fixture-teardown', async () => {
        for (const root of roots) await removeFixture(root);
      });
    }
  });

  it('takes maxGateRounds from the queue config', async () => {
    const cfg = await config({ adapter: 'plan-md', options: { maxGateRounds: 1 } });
    const first = await runRecordedGateRound(
      ['gate-round', '--branch', 'fix/a', '--config', cfg],
      cfg,
    );
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/round 1 of 1/);
    expect((await run(['gate-round', '--branch', 'fix/a', '--config', cfg])).code).toBe(2);
  });

  // 🔴 The counter must not be able to damage the ration, which is why it has its own
  // file. This is the assertion that keeps it there: a round leaves
  // `queue.state.json` untouched, so no number of gate rounds can lose the tier that
  // spaces elevated work.
  it('never writes the queue state file', async () => {
    const cfg = await config();
    const statePath = cfg.replace(/queue\.json$/, 'queue.state.json');
    await writeFile(statePath, JSON.stringify({ lastCompletedTier: 'elevated-mechanism' }));

    await runRecordedGateRound(['gate-round', '--branch', 'fix/a', '--config', cfg], cfg);

    expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual({
      lastCompletedTier: 'elevated-mechanism',
    });
  });

  it('counts without reaching the tracker, so an outage cannot grant free rounds', async () => {
    // `jira` needs credentials and network, so every other command fails here. This
    // one must not care: a tracker outage that stopped the counter would hand the run
    // unlimited rounds.
    const cfg = await config({ adapter: 'jira', options: { project: 'NOPE' } });
    const result = await runRecordedGateRound(
      ['gate-round', '--branch', 'fix/a', '--config', cfg],
      cfg,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/round 1 of 3/);
  });

  it('lists the command, so the unknown-command message stays honest', async () => {
    const { COMMANDS } = await load('index.mjs');
    expect(COMMANDS).toContain('gate-round');
  });
});

describe('the counter is shared with every worktree, and on Windows a reader can hold it while a gate renames over it', () => {
  it('recovers a killed writer lock without losing the counter, receipt, reservation, or remaining cap', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp544-orphan-counter-lock-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const markerPath = path.join(root, 'writer-held');
    const preloadPath = path.join(root, 'pause-after-counter-lock.cjs');
    const branch = 'fix/rp-544';
    const reservation = {
      branch,
      head: '0123456789abcdef',
      runDir: 'run-rp544',
      seqFloor: 0,
      token: 'pending-rp544',
      ticket: null,
      authorizationHead: null,
    };
    const seedReceipt = '\u0000rig:gate-round-evidence:["fix/rp-544","seed-receipt"]';
    const seedReservation = `\u0000rig:gate-round-reservation:${JSON.stringify([
      reservation.branch,
      reservation.head,
      reservation.runDir,
      reservation.seqFloor,
      reservation.token,
      reservation.ticket,
      reservation.authorizationHead,
    ])}`;
    const seeded = { [branch]: 1, [seedReceipt]: 1, [seedReservation]: 1 };
    let child: ChildProcess | undefined;
    let criticalSectionAcquired = false;

    try {
      await writeFile(roundsPath, JSON.stringify(seeded));
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const closeSync = fs.closeSync;',
          'let paused = false;',
          'fs.closeSync = (descriptor) => {',
          '  const result = closeSync(descriptor);',
          '  const owner = fs.existsSync(process.env.RP544_LOCK_PATH)',
          "    ? fs.readFileSync(process.env.RP544_LOCK_PATH, 'utf8')",
          "    : '';",
          '  if (!paused && /^(0|[1-9]\\d*):[\\da-f]{16}$/.test(owner)) {',
          '    paused = true;',
          "    fs.writeFileSync(process.env.RP544_LOCK_MARKER, 'owned\\n');",
          '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);',
          '  }',
          '  return result;',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;
      child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; recordEvidenceGateRound({ branch: ${JSON.stringify(branch)}, roundsPath: process.env.RP544_COUNTER_PATH, evidenceIdentity: 'crashed-writer', max: 2 });`,
        ],
        {
          env: {
            ...process.env,
            NODE_OPTIONS: `--require=${preloadPath}`,
            RP544_COUNTER_PATH: roundsPath,
            RP544_LOCK_PATH: lockPath,
            RP544_LOCK_MARKER: markerPath,
          },
          stdio: 'ignore',
        },
      );

      // The reclaimable owner contract is the journal's canonical `pid:nonce`:
      // PID liveness decides absence only in this host's visible PID namespace; it
      // is not a cross-host or shared-storage ownership guarantee. The per-acquisition
      // nonce is stable identity for a specific lock generation. The preload pauses
      // only after that durable record has been closed, never for an empty lock.
      const markerDeadline = Date.now() + 5_000;
      while (
        !existsSync(markerPath) &&
        child.exitCode === null &&
        child.signalCode === null &&
        Date.now() < markerDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(
        existsSync(markerPath),
        child.exitCode !== null || child.signalCode !== null
          ? 'the writer exited without recording a canonical counter-lock owner'
          : 'timed out waiting for the writer to record a canonical counter-lock owner',
      ).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
      expect(child.exitCode).toBeNull();
      const owner = await readFile(lockPath, 'utf8');
      expect(owner).toMatch(new RegExp(`^${child.pid}:[\\da-f]{16}$`));
      criticalSectionAcquired = true;

      const childExited = new Promise<void>((resolve, reject) => {
        child!.once('close', () => resolve());
        child!.once('error', reject);
      });
      expect(child.kill('SIGKILL')).toBe(true);
      await Promise.race([
        childExited,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('killed writer did not exit within 5 seconds')), 5_000),
        ),
      ]);

      expect(await readFile(roundsPath, 'utf8')).toBe(JSON.stringify(seeded));
      expect(existsSync(lockPath)).toBe(true);
      expect(await readFile(lockPath, 'utf8')).toBe(owner);

      const {
        gateRoundEvidenceRecorded,
        gateRoundReservationFor,
        gateRoundsFor,
        recordEvidenceGateRound,
      } = await load('gate-rounds.mjs');

      // A dead canonical owner is ordinarily reclaimable. Its already-present
      // reclaim marker instead means another reclaimer may be between proving
      // that owner dead and releasing the lock, so this writer must spend its
      // existing bounded attempts refusing without changing any gate state.
      const reclaimMarker = `${lockPath}.reclaim`;
      await writeFile(reclaimMarker, 'stranded test marker\n');
      expect(() =>
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'must-not-count-through-stranded-reclaim',
          max: 2,
        }),
      ).toThrow(/remained held/);
      expect(await readFile(roundsPath, 'utf8')).toBe(JSON.stringify(seeded));
      expect(await readFile(lockPath, 'utf8')).toBe(owner);
      expect(existsSync(reclaimMarker)).toBe(true);
      expect(gateRoundsFor({ branch, roundsPath })).toBe(1);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'seed-receipt' }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({
          branch,
          roundsPath,
          evidenceIdentity: 'must-not-count-through-stranded-reclaim',
        }),
      ).toBe(false);
      expect(gateRoundReservationFor({ branch, roundsPath, token: reservation.token })).toEqual({
        ...reservation,
        key: seedReservation,
      });

      // Removing only the marker restores the ordinary dead-owner recovery.
      // RP-688 (RP-682 comment 26298, mechanism 2): the real OS fact "this PID
      // is dead" is not provable here — the kernel can hand the killed writer's
      // PID to an unrelated process before this probe runs, which would make
      // `ownerIsConfirmedDead` answer `false` for a reason that has nothing to
      // do with the recovery code under test. So the probe's answer is
      // injected through the same seam the probe-error tests below use
      // (`process.kill` itself): "dead" for this exact pid, passed through
      // for every other pid or signal. This is what makes the test assert the
      // recovery mechanism rather than the kernel's PID allocator.
      const realKill = process.kill.bind(process);
      const diedPid = child.pid;
      // Evidence, not assertion: what the real OS says about this exact pid
      // right now, kept for every platform's run (RP-688).
      try {
        realKill(diedPid as number, 0);
        console.info('killed-writer real probe: no error');
      } catch (probeError) {
        const code = (probeError as NodeJS.ErrnoException)?.code ?? 'no error';
        console.info(`killed-writer real probe: ${code}`);
      }
      process.kill = ((pid: number, signal?: string | number) => {
        if (pid === diedPid && signal === 0) {
          throw Object.assign(new Error('ESRCH: no such process (injected, RP-688)'), {
            code: 'ESRCH',
          });
        }
        return realKill(pid, signal);
      }) as typeof process.kill;
      try {
        await rm(reclaimMarker);
        expect(
          recordEvidenceGateRound({
            branch,
            roundsPath,
            evidenceIdentity: 'recovered-writer',
            max: 2,
          }),
        ).toEqual({ rounds: 2, recorded: true });
      } finally {
        process.kill = realKill;
      }
      expect(gateRoundsFor({ branch, roundsPath })).toBe(2);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'seed-receipt' }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'recovered-writer' }),
      ).toBe(true);
      expect(gateRoundReservationFor({ branch, roundsPath, token: reservation.token })).toEqual({
        ...reservation,
        key: seedReservation,
      });
      expect(
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'past-cap',
          max: 2,
        }),
      ).toEqual({ rounds: 3, spent: 2, recorded: false, exhausted: true });
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      if (criticalSectionAcquired && child?.exitCode === null) child.kill('SIGKILL');
      await removeFixture(root);
    }
  });

  // RP-688: the test above injects the liveness probe's answer so recovery is
  // independent of the kernel's PID allocator. This one keeps a single,
  // unmocked real-process case of the same recovery, on platforms where PID
  // reuse inside this short a window is not the known failure mode (the
  // Windows case is RP-682 comment 26298, mechanism 2) — so "the probe can
  // really observe a dead PID and recover" still has one true end-to-end
  // witness, not only the injected one.
  it('recovers a killed writer lock using the real OS liveness probe, on a platform where PID reuse here is not the known failure mode', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-real-probe-recovery-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const markerPath = path.join(root, 'writer-held');
    const preloadPath = path.join(root, 'pause-after-counter-lock.cjs');
    const branch = 'fix/rp-688-real-probe';
    const seedReceipt = '\u0000rig:gate-round-evidence:["fix/rp-688-real-probe","seed-receipt"]';
    const seeded = { [branch]: 1, [seedReceipt]: 1 };
    let child: ChildProcess | undefined;
    let criticalSectionAcquired = false;

    try {
      await writeFile(roundsPath, JSON.stringify(seeded));
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const closeSync = fs.closeSync;',
          'let paused = false;',
          'fs.closeSync = (descriptor) => {',
          '  const result = closeSync(descriptor);',
          '  const owner = fs.existsSync(process.env.RP688_LOCK_PATH)',
          "    ? fs.readFileSync(process.env.RP688_LOCK_PATH, 'utf8')",
          "    : '';",
          '  if (!paused && /^(0|[1-9]\\d*):[\\da-f]{16}$/.test(owner)) {',
          '    paused = true;',
          "    fs.writeFileSync(process.env.RP688_LOCK_MARKER, 'owned\\n');",
          '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);',
          '  }',
          '  return result;',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;
      child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; recordEvidenceGateRound({ branch: ${JSON.stringify(branch)}, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'crashed-writer', max: 2 });`,
        ],
        {
          env: {
            ...process.env,
            NODE_OPTIONS: `--require=${preloadPath}`,
            RP688_COUNTER_PATH: roundsPath,
            RP688_LOCK_PATH: lockPath,
            RP688_LOCK_MARKER: markerPath,
          },
          stdio: 'ignore',
        },
      );

      const markerDeadline = Date.now() + 5_000;
      while (
        !existsSync(markerPath) &&
        child.exitCode === null &&
        child.signalCode === null &&
        Date.now() < markerDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(
        existsSync(markerPath),
        child.exitCode !== null || child.signalCode !== null
          ? 'the writer exited without recording a canonical counter-lock owner'
          : 'timed out waiting for the writer to record a canonical counter-lock owner',
      ).toBe(true);
      criticalSectionAcquired = true;

      const childExited = new Promise<void>((resolve, reject) => {
        child!.once('close', () => resolve());
        child!.once('error', reject);
      });
      expect(child.kill('SIGKILL')).toBe(true);
      await Promise.race([
        childExited,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('killed writer did not exit within 5 seconds')), 5_000),
        ),
      ]);

      const { gateRoundEvidenceRecorded, gateRoundsFor, recordEvidenceGateRound } =
        await load('gate-rounds.mjs');

      // No injected probe here: this call stakes its result on the real OS
      // confirming this real child's exact PID is gone.
      expect(
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'recovered-writer',
          max: 2,
        }),
      ).toEqual({ rounds: 2, recorded: true });
      expect(gateRoundsFor({ branch, roundsPath })).toBe(2);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'seed-receipt' }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'recovered-writer' }),
      ).toBe(true);
    } finally {
      if (criticalSectionAcquired && child?.exitCode === null) child.kill('SIGKILL');
      await removeFixture(root);
    }
  });

  it.each([
    ['unprovable', 'unattributable-owner'],
    ['live', `${process.pid}:${'cafe'.repeat(4)}`],
  ])(
    'refuses a %s lock owner without changing the counter, receipt, or reservation',
    async (label, owner) => {
      const root = await mkdtemp(path.join(tmpdir(), 'rp544-unprovable-counter-lock-'));
      const roundsPath = path.join(root, 'gate-rounds.json');
      const lockPath = `${roundsPath}.lock`;
      const branch = 'fix/rp-544-unprovable-owner';
      const reservationToken = ['pending', 'rp544', 'unprovable'].join('-');
      const reservation = {
        branch,
        head: 'abcdef0123456789',
        runDir: 'run-rp544-unprovable',
        seqFloor: 1,
        token: reservationToken,
        ticket: null,
        authorizationHead: null,
      };
      const receiptKey = `\u0000rig:gate-round-evidence:${JSON.stringify([branch, 'seed-receipt'])}`;
      const reservationKey = `\u0000rig:gate-round-reservation:${JSON.stringify([
        reservation.branch,
        reservation.head,
        reservation.runDir,
        reservation.seqFloor,
        reservation.token,
        reservation.ticket,
        reservation.authorizationHead,
      ])}`;
      const seeded = { [branch]: 1, [receiptKey]: 1, [reservationKey]: 1 };
      const before = JSON.stringify(seeded);

      try {
        const {
          gateRoundEvidenceRecorded,
          gateRoundReservationFor,
          gateRoundsFor,
          recordEvidenceGateRound,
        } = await load('gate-rounds.mjs');

        await writeFile(roundsPath, before);
        await writeFile(lockPath, owner);
        expect(
          () =>
            recordEvidenceGateRound({
              branch,
              roundsPath,
              evidenceIdentity: 'must-not-count',
              max: 2,
            }),
          label,
        ).toThrow(/remained held/);
        expect(await readFile(roundsPath, 'utf8'), label).toBe(before);
        expect(await readFile(lockPath, 'utf8'), label).toBe(owner);
        expect(existsSync(`${lockPath}.reclaim`), label).toBe(false);
        expect(gateRoundsFor({ branch, roundsPath }), label).toBe(1);
        expect(
          gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'seed-receipt' }),
          label,
        ).toBe(true);
        expect(
          gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'must-not-count' }),
          label,
        ).toBe(false);
        expect(
          gateRoundReservationFor({ branch, roundsPath, token: reservation.token }),
          label,
        ).toEqual({ ...reservation, key: reservationKey });
      } finally {
        await removeFixture(root);
      }
    },
  );

  it('gives an unprovable owner a bounded actionable refusal without changing counter state', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp544-actionable-counter-owner-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const branch = 'fix/rp-544-actionable-owner';
    const seeded = { [branch]: 1 };

    try {
      await writeFile(roundsPath, JSON.stringify(seeded));
      await writeFile(lockPath, 'unattributable-owner');
      const { gateRoundsFor, recordEvidenceGateRound } = await load('gate-rounds.mjs');
      let thrown: unknown;
      try {
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'must-not-count-unprovable-owner',
          max: 2,
        });
      } catch (error) {
        thrown = error;
      }
      const message = String((thrown as Error | undefined)?.message);
      expect(thrown).toBeInstanceOf(Error);
      expect(message).toMatch(/cannot.*(?:prove|confirm)|unprovable|unknown owner/i);
      expect(message).toMatch(/inspect|diagnos|investigat|operator|verify/i);
      expect(message).not.toMatch(
        /(?:delete|remove).{0,30}lock|lock.{0,30}(?:delete|remove)|PID.{0,20}age|age.{0,20}PID/i,
      );
      expect(await readFile(roundsPath, 'utf8')).toBe(JSON.stringify(seeded));
      expect(await readFile(lockPath, 'utf8')).toBe('unattributable-owner');
      expect(gateRoundsFor({ branch, roundsPath })).toBe(1);
    } finally {
      await removeFixture(root);
    }
  });

  it('gives a canonical owner with an unprovable liveness probe a safe actionable refusal', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp544-eperm-counter-owner-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'deny-counter-owner-probe.cjs');
    const branch = 'fix/rp-544-eperm-owner';
    const owner = `${process.pid}:${'bead'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          'const kill = process.kill;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP544_PROBE_PID && signal === 0) {',
          "    throw Object.assign(new Error('injected liveness probe denial'), { code: 'EPERM' });",
          '  }',
          '  return kill(pid, signal);',
          '};',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP544_BRANCH, roundsPath: process.env.RP544_COUNTER_PATH, evidenceIdentity: 'must-not-count-eperm-owner', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP544_BRANCH: branch,
                RP544_COUNTER_PATH: roundsPath,
                RP544_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/cannot.*(?:prove|confirm)|unprovable|unknown owner/i);
      expect(result.stderr).toMatch(/inspect|diagnos|investigat|operator|verify/i);
      expect(result.stderr).not.toMatch(
        /(?:delete|remove).{0,30}lock|lock.{0,30}(?:delete|remove)|PID.{0,20}age|age.{0,20}PID/i,
      );
      expect(await readFile(roundsPath, 'utf8')).toBe(JSON.stringify({ [branch]: 1 }));
      expect(await readFile(lockPath, 'utf8')).toBe(owner);
    } finally {
      await removeFixture(root);
    }
  });

  // RP-688 (RP-682 comment 26298, mechanism 2): the refusal above is one generic
  // sentence regardless of why reclaim did not happen. These pin a stable,
  // short word per refusing branch in the thrown message, so the branch that
  // actually fired is named rather than inferred.
  it.each([
    ['malformed', 'unattributable-owner', /\bmalformed\b/i],
    ['live', `${process.pid}:${'cafe'.repeat(4)}`, /\blive\b/i],
  ] as const)(
    'names the %s branch in the refusal, not just that the lock remained held',
    async (label, owner, branchWord) => {
      const root = await mkdtemp(path.join(tmpdir(), 'rp688-branch-word-'));
      const roundsPath = path.join(root, 'gate-rounds.json');
      const lockPath = `${roundsPath}.lock`;
      const branch = `fix/rp-688-branch-word-${label}`;

      try {
        const { recordEvidenceGateRound } = await load('gate-rounds.mjs');
        await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
        await writeFile(lockPath, owner);
        let thrown: unknown;
        try {
          recordEvidenceGateRound({
            branch,
            roundsPath,
            evidenceIdentity: `must-not-count-${label}`,
            max: 2,
          });
        } catch (error) {
          thrown = error;
        }
        const message = String((thrown as Error | undefined)?.message);
        expect(thrown, label).toBeInstanceOf(Error);
        expect(message, label).toMatch(branchWord);
      } finally {
        await removeFixture(root);
      }
    },
  );

  it('names the live branch as returning without an error code, not an errno', async () => {
    // The prefix deliberately avoids the words this test checks for (so the
    // lock path embedded in the message cannot satisfy the assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-no-errno-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const branch = 'fix/rp-688-live-no-code';

    try {
      const { recordEvidenceGateRound } = await load('gate-rounds.mjs');
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, `${process.pid}:${'cafe'.repeat(4)}`);
      let thrown: unknown;
      try {
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'must-not-count-live-no-code',
          max: 2,
        });
      } catch (error) {
        thrown = error;
      }
      const message = String((thrown as Error | undefined)?.message);
      // Scoped to the parenthesised reason, not the whole message: the message
      // also carries the lock's own path, and a mkdtemp suffix there could
      // otherwise collide with the errno check below by accident.
      const reasonMatch = message.match(/absent \(([^)]*)\)/);
      expect(reasonMatch, message).not.toBeNull();
      const reason = reasonMatch![1];
      // "returned without error" is the owner's own phrasing for the alive case;
      // no errno (EPERM, ESRCH, ...) belongs in this reason, because the probe
      // never threw one.
      expect(reason).toMatch(/without error|no error/i);
      expect(reason).not.toMatch(/\bE[A-Z]{2,}\b/);
    } finally {
      await removeFixture(root);
    }
  });

  it('names the probe-error branch and the exact kill error code, not a hardcoded one', async () => {
    // The prefix deliberately avoids "probe"/"error" (so the lock path embedded
    // in the message cannot satisfy the branch-word assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-denied-liveness-check-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'deny-counter-owner-probe.cjs');
    const branch = 'fix/rp-688-probe-error-code';
    const owner = `${process.pid}:${'bead'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;
    // Deliberately NOT the EPERM already exercised elsewhere in this file: if the
    // message hardcoded that one code, this would catch it.
    const injectedCode = 'EACCES';

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          'const kill = process.kill;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          `    throw Object.assign(new Error('injected liveness probe denial'), { code: ${JSON.stringify(injectedCode)} });`,
          '  }',
          '  return kill(pid, signal);',
          '};',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-probe-error-code', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/\bprobe-error\b/i);
      expect(result.stderr).toContain(injectedCode);
      expect(result.stderr).not.toContain('EPERM');
    } finally {
      await removeFixture(root);
    }
  });

  it('names the marker branch when a stranded reclaim marker refuses, even over an owner that reads live', async () => {
    // The prefix deliberately avoids "marker" (so the lock path embedded in
    // the message cannot satisfy the branch-word assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-stranded-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const branch = 'fix/rp-688-marker-branch';
    // A well-formed, live-reading owner: if the marker check did not run first,
    // the refusal would (wrongly) name `live` instead of `marker`.
    const owner = `${process.pid}:${'cafe'.repeat(4)}`;

    try {
      const { recordEvidenceGateRound } = await load('gate-rounds.mjs');
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(`${lockPath}.reclaim`, 'stranded test marker\n');
      let thrown: unknown;
      try {
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'must-not-count-marker-branch',
          max: 2,
        });
      } catch (error) {
        thrown = error;
      }
      const message = String((thrown as Error | undefined)?.message);
      expect(thrown).toBeInstanceOf(Error);
      expect(message).toMatch(/\bmarker\b/i);
      expect(message).not.toMatch(/\blive\b/i);
    } finally {
      await removeFixture(root);
    }
  });

  // RP-688 (RP-682 comment 26298, mechanism 2): opening the reclaim marker can
  // fail for a reason other than EEXIST (no stranded marker on disk at all).
  // This pins a distinct branch word and the real code, not the EEXIST message.
  it.each(['EPERM', 'EACCES'] as const)(
    'names the marker-error branch and the %s code, not the marker-already-exists message, when opening the reclaim marker fails for a reason other than EEXIST',
    async (injectedCode) => {
      // The prefix deliberately avoids "marker-error" and "already exists" (so
      // the lock path embedded in the message cannot satisfy either assertion
      // by itself).
      const root = await mkdtemp(path.join(tmpdir(), 'rp688-reclaim-open-fault-'));
      const roundsPath = path.join(root, 'gate-rounds.json');
      const lockPath = `${roundsPath}.lock`;
      const markerPath = `${lockPath}.reclaim`;
      const preloadPath = path.join(root, 'deny-reclaim-marker-open.cjs');
      const branch = `fix/rp-688-marker-error-${injectedCode}`;
      const owner = `${process.pid}:${'feed'.repeat(4)}`;
      const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

      try {
        await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
        await writeFile(lockPath, owner);
        await writeFile(
          preloadPath,
          [
            "const fs = require('node:fs');",
            "const { syncBuiltinESMExports } = require('node:module');",
            'const openSync = fs.openSync;',
            'fs.openSync = (target, flags, mode) => {',
            '  if (target === process.env.RP688_MARKER_PATH) {',
            `    throw Object.assign(new Error('injected reclaim marker open failure'), { code: ${JSON.stringify(injectedCode)} });`,
            '  }',
            '  return openSync(target, flags, mode);',
            '};',
            'syncBuiltinESMExports();',
            '',
          ].join('\n'),
        );
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
          (resolve) => {
            execFile(
              process.execPath,
              [
                '--input-type=module',
                '--eval',
                `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-marker-error', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
              ],
              {
                env: {
                  ...process.env,
                  NODE_OPTIONS: `--require=${preloadPath}`,
                  RP688_BRANCH: branch,
                  RP688_COUNTER_PATH: roundsPath,
                  RP688_MARKER_PATH: markerPath,
                },
              },
              (error, stdout, stderr) =>
                resolve({
                  code: error && typeof error.code === 'number' ? error.code : 0,
                  stdout: String(stdout),
                  stderr: String(stderr),
                }),
            );
          },
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).not.toMatch(/already exists/i);
        expect(result.stderr).toMatch(/\bmarker-error\b/i);
        const reasonMatch = result.stderr.match(/absent \(([^)]*)\)/);
        expect(reasonMatch, result.stderr).not.toBeNull();
        expect(reasonMatch![1]).toContain(injectedCode);
        expect(existsSync(markerPath)).toBe(false);
      } finally {
        await removeFixture(root);
      }
    },
  );

  // RP-688 (RP-682 comment 26298, mechanism 2): a dead first probe can still
  // leave nothing reclaimed on recheck — the owner reads alive the second
  // time, the owner string changed between the two reads, or re-reading it
  // fails. These three pin the `recheck` branch word plus what the recheck
  // itself saw.
  it('names the recheck branch and what the second liveness probe saw, when the owner reads alive only on recheck', async () => {
    // The prefix deliberately avoids "recheck" and "live" (so the lock path
    // embedded in the message cannot satisfy either assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-dual-probe-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'flip-counter-owner-probe.cjs');
    const branch = 'fix/rp-688-recheck-live';
    const owner = `${process.pid}:${'face'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          'const kill = process.kill;',
          'let calls = 0;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          '    calls += 1;',
          "    if (calls === 1) throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
          '    return true;',
          '  }',
          '  return kill(pid, signal);',
          '};',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-recheck-live', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/\brecheck\b/i);
      expect(result.stderr).toMatch(/\blive\b/i);
    } finally {
      await removeFixture(root);
    }
  });

  it('names the recheck branch and that the owner changed, when the lock owner differs between the two reads', async () => {
    // The prefix deliberately avoids "recheck" and "changed" (so the lock path
    // embedded in the message cannot satisfy either assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-dual-read-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'flip-counter-owner-read.cjs');
    const branch = 'fix/rp-688-recheck-changed';
    const ownerA = `${process.pid}:${'face'.repeat(4)}`;
    const ownerB = `${process.pid}:${'dead'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, ownerA);
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const kill = process.kill;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          "    throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
          '  }',
          '  return kill(pid, signal);',
          '};',
          'const readFileSync = fs.readFileSync;',
          'let lockReads = 0;',
          'fs.readFileSync = (target, options) => {',
          '  if (target === process.env.RP688_LOCK_PATH) {',
          '    lockReads += 1;',
          '    return lockReads === 1 ? process.env.RP688_OWNER_A : process.env.RP688_OWNER_B;',
          '  }',
          '  return readFileSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-recheck-changed', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_LOCK_PATH: lockPath,
                RP688_OWNER_A: ownerA,
                RP688_OWNER_B: ownerB,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/\brecheck\b/i);
      expect(result.stderr).toMatch(/\bchanged\b/i);
    } finally {
      await removeFixture(root);
    }
  });

  // Reachable only by injection — nothing in this fixture makes the second
  // read fail on its own — so it gets the same coverage as the other two
  // recheck branches.
  it('names the recheck branch and the read error code, when re-reading the lock owner on recheck fails', async () => {
    // The prefix deliberately avoids "recheck" (so the lock path embedded in
    // the message cannot satisfy the branch-word assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-reread-fault-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'fail-counter-owner-reread.cjs');
    const branch = 'fix/rp-688-recheck-read-error';
    const owner = `${process.pid}:${'face'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;
    // Deliberately not EPERM/EACCES already used elsewhere in this file, so
    // this assertion cannot pass on a hardcoded code either.
    const injectedCode = 'EIO';

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const kill = process.kill;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          "    throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
          '  }',
          '  return kill(pid, signal);',
          '};',
          'const readFileSync = fs.readFileSync;',
          'let lockReads = 0;',
          'fs.readFileSync = (target, options) => {',
          '  if (target === process.env.RP688_LOCK_PATH) {',
          '    lockReads += 1;',
          '    if (lockReads === 1) return readFileSync(target, options);',
          `    throw Object.assign(new Error('injected lock reread failure'), { code: ${JSON.stringify(injectedCode)} });`,
          '  }',
          '  return readFileSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-recheck-read-error', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_LOCK_PATH: lockPath,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/\brecheck\b/i);
      const reasonMatch = result.stderr.match(/absent \(([^)]*)\)/);
      expect(reasonMatch, result.stderr).not.toBeNull();
      expect(reasonMatch![1]).toContain(injectedCode);
    } finally {
      await removeFixture(root);
    }
  });

  it('records the round when the lock vanishes between the EEXIST open and the first owner read', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-vanished-lock-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'vanish-before-first-read.cjs');
    const branch = 'fix/rp-688-first-read-vanishes';
    const owner = `${process.pid}:${'feed'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const readFileSync = fs.readFileSync;',
          'let calls = 0;',
          'fs.readFileSync = (target, options) => {',
          '  if (target === process.env.RP688_LOCK_PATH) {',
          '    calls += 1;',
          '    if (calls === 1) fs.rmSync(target, { force: true });',
          '  }',
          '  return readFileSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { process.stdout.write(JSON.stringify(recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'first-read-vanished', max: 2 }))); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_LOCK_PATH: lockPath,
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ rounds: 2, recorded: true });
    } finally {
      await removeFixture(root);
    }
  });

  it('records the round when the lock vanishes between the first dead-owner probe and the recheck re-read', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-second-owner-read-gone-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'vanish-before-recheck-read.cjs');
    const branch = 'fix/rp-688-recheck-read-vanishes';
    const owner = `${process.pid}:${'dead'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const kill = process.kill;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          "    throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
          '  }',
          '  return kill(pid, signal);',
          '};',
          'const readFileSync = fs.readFileSync;',
          'let calls = 0;',
          'fs.readFileSync = (target, options) => {',
          '  if (target === process.env.RP688_LOCK_PATH) {',
          '    calls += 1;',
          '    if (calls === 2) fs.rmSync(target, { force: true });',
          '  }',
          '  return readFileSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { process.stdout.write(JSON.stringify(recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'second-read-vanished', max: 2 }))); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_LOCK_PATH: lockPath,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ rounds: 2, recorded: true });
    } finally {
      await removeFixture(root);
    }
  });

  it.each(['EBUSY', 'ENOTDIR'] as const)(
    'names the read-error branch and the %s code when the first owner read fails for a reason other than the lock being gone',
    async (injectedCode) => {
      // The prefix deliberately avoids "read-error" and the injected codes
      // (so the lock path embedded in the message cannot satisfy either
      // assertion by itself).
      const root = await mkdtemp(path.join(tmpdir(), 'rp688-owner-lookup-fault-'));
      const roundsPath = path.join(root, 'gate-rounds.json');
      const lockPath = `${roundsPath}.lock`;
      const preloadPath = path.join(root, 'deny-first-counter-owner-read.cjs');
      const branch = `fix/rp-688-read-error-${injectedCode}`;
      const owner = `${process.pid}:${'feed'.repeat(4)}`;
      const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

      try {
        await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
        await writeFile(lockPath, owner);
        await writeFile(
          preloadPath,
          [
            "const fs = require('node:fs');",
            "const { syncBuiltinESMExports } = require('node:module');",
            'const readFileSync = fs.readFileSync;',
            'fs.readFileSync = (target, options) => {',
            '  if (target === process.env.RP688_LOCK_PATH) {',
            `    throw Object.assign(new Error('injected first owner read failure'), { code: ${JSON.stringify(injectedCode)} });`,
            '  }',
            '  return readFileSync(target, options);',
            '};',
            'syncBuiltinESMExports();',
            '',
          ].join('\n'),
        );
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
          (resolve) => {
            execFile(
              process.execPath,
              [
                '--input-type=module',
                '--eval',
                `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-read-error', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
              ],
              {
                env: {
                  ...process.env,
                  NODE_OPTIONS: `--require=${preloadPath}`,
                  RP688_BRANCH: branch,
                  RP688_COUNTER_PATH: roundsPath,
                  RP688_LOCK_PATH: lockPath,
                },
              },
              (error, stdout, stderr) =>
                resolve({
                  code: error && typeof error.code === 'number' ? error.code : 0,
                  stdout: String(stdout),
                  stderr: String(stderr),
                }),
            );
          },
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toMatch(/\bread-error\b/i);
        const reasonMatch = result.stderr.match(/absent \(([^)]*)\)/);
        expect(reasonMatch, result.stderr).not.toBeNull();
        expect(reasonMatch![1]).toContain(injectedCode);
        expect(existsSync(lockPath)).toBe(true);
      } finally {
        await removeFixture(root);
      }
    },
  );

  it.each(['EPERM', 'ENOTEMPTY'] as const)(
    'names the remove-error branch and the %s code when removing a confirmed-dead lock owner fails',
    async (injectedCode) => {
      // The prefix deliberately avoids "remove-error" and the injected codes
      // (so the lock path embedded in the message cannot satisfy either
      // assertion by itself).
      const root = await mkdtemp(path.join(tmpdir(), 'rp688-dead-owner-cleanup-fault-'));
      const roundsPath = path.join(root, 'gate-rounds.json');
      const lockPath = `${roundsPath}.lock`;
      const preloadPath = path.join(root, 'deny-dead-lock-removal.cjs');
      const branch = `fix/rp-688-remove-error-${injectedCode}`;
      const owner = `${process.pid}:${'face'.repeat(4)}`;
      const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

      try {
        await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
        await writeFile(lockPath, owner);
        await writeFile(
          preloadPath,
          [
            "const fs = require('node:fs');",
            "const { syncBuiltinESMExports } = require('node:module');",
            'const kill = process.kill;',
            'process.kill = (pid, signal) => {',
            '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
            "    throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
            '  }',
            '  return kill(pid, signal);',
            '};',
            'const rmSync = fs.rmSync;',
            'fs.rmSync = (target, options) => {',
            '  if (target === process.env.RP688_LOCK_PATH) {',
            `    throw Object.assign(new Error('injected dead-lock removal failure'), { code: ${JSON.stringify(injectedCode)} });`,
            '  }',
            '  return rmSync(target, options);',
            '};',
            'syncBuiltinESMExports();',
            '',
          ].join('\n'),
        );
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
          (resolve) => {
            execFile(
              process.execPath,
              [
                '--input-type=module',
                '--eval',
                `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-remove-error', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
              ],
              {
                env: {
                  ...process.env,
                  NODE_OPTIONS: `--require=${preloadPath}`,
                  RP688_BRANCH: branch,
                  RP688_COUNTER_PATH: roundsPath,
                  RP688_LOCK_PATH: lockPath,
                  RP688_PROBE_PID: String(process.pid),
                },
              },
              (error, stdout, stderr) =>
                resolve({
                  code: error && typeof error.code === 'number' ? error.code : 0,
                  stdout: String(stdout),
                  stderr: String(stderr),
                }),
            );
          },
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toMatch(/\bremove-error\b/i);
        const reasonMatch = result.stderr.match(/absent \(([^)]*)\)/);
        expect(reasonMatch, result.stderr).not.toBeNull();
        expect(reasonMatch![1]).toContain(injectedCode);
        expect(existsSync(lockPath)).toBe(true);
      } finally {
        await removeFixture(root);
      }
    },
  );

  it('reclaims a confirmed-dead owner and still succeeds when removing the reclaim marker itself fails, leaving it stranded', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-stranded-janitor-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const markerPath = `${lockPath}.reclaim`;
    const preloadPath = path.join(root, 'deny-reclaim-marker-removal.cjs');
    const branch = 'fix/rp-688-marker-removal-fails';
    const owner = `${process.pid}:${'beef'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const kill = process.kill;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          "    throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
          '  }',
          '  return kill(pid, signal);',
          '};',
          'const rmSync = fs.rmSync;',
          'fs.rmSync = (target, options) => {',
          '  if (target === process.env.RP688_MARKER_PATH) {',
          "    throw Object.assign(new Error('injected reclaim marker removal failure'), { code: 'EACCES' });",
          '  }',
          '  return rmSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { process.stdout.write(JSON.stringify(recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'reclaimed-past-stranded-marker', max: 2 }))); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_MARKER_PATH: markerPath,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ rounds: 2, recorded: true });
      expect(existsSync(lockPath)).toBe(false);
      expect(existsSync(markerPath)).toBe(true);
    } finally {
      await removeFixture(root);
    }
  });

  it('names the recheck branch and a probe-error from the second liveness probe, when it fails differently than the first', async () => {
    // The prefix deliberately avoids "recheck" and "probe-error" (so the lock
    // path embedded in the message cannot satisfy either assertion by itself).
    const root = await mkdtemp(path.join(tmpdir(), 'rp688-second-opinion-fixture-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'fail-second-counter-owner-probe.cjs');
    const branch = 'fix/rp-688-recheck-second-probe-error';
    const owner = `${process.pid}:${'face'.repeat(4)}`;
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify({ [branch]: 1 }));
      await writeFile(lockPath, owner);
      await writeFile(
        preloadPath,
        [
          'const kill = process.kill;',
          'let calls = 0;',
          'process.kill = (pid, signal) => {',
          '  if (String(pid) === process.env.RP688_PROBE_PID && signal === 0) {',
          '    calls += 1;',
          "    if (calls === 1) throw Object.assign(new Error('ESRCH injected'), { code: 'ESRCH' });",
          "    throw Object.assign(new Error('ENXIO injected'), { code: 'ENXIO' });",
          '  }',
          '  return kill(pid, signal);',
          '};',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: 'must-not-count-recheck-second-probe-error', max: 2 }); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_PROBE_PID: String(process.pid),
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/\brecheck\b/i);
      expect(result.stderr).toMatch(/\bprobe-error\b/i);
      const reasonMatch = result.stderr.match(/absent \(([^)]*)\)/);
      expect(reasonMatch, result.stderr).not.toBeNull();
      expect(reasonMatch![1]).toContain('ENXIO');
    } finally {
      await removeFixture(root);
    }
  });

  it('lets two reclaimers recover the same dead canonical owner without losing counter state or either receipt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp544-two-counter-reclaimers-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const startPath = path.join(root, 'start');
    const readyPaths: [string, string] = [
      path.join(root, 'first-ready'),
      path.join(root, 'second-ready'),
    ];
    const branch = 'fix/rp-544-two-reclaimers';
    const reservationId = 'pending-rp544-two-reclaimers';
    const reservationValues = [
      branch,
      'fedcba9876543210',
      'run-rp544-two-reclaimers',
      0,
      reservationId,
      null,
      null,
    ];
    const reservationKey = `\u0000rig:gate-round-reservation:${JSON.stringify(reservationValues)}`;
    const receiptKey = `\u0000rig:gate-round-evidence:${JSON.stringify([branch, 'seed-receipt'])}`;
    const seeded = { [branch]: 1, [receiptKey]: 1, [reservationKey]: 1 };
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;
    const outcomes: Array<{ code: number | null; stdout: string; stderr: string }> = [];
    const reclaimerChildren: Array<{ child: ChildProcess; finished: Promise<void> }> = [];
    const runReclaimer = (identity: string, readyPath: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            [
              "import { existsSync, writeFileSync } from 'node:fs';",
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)};`,
              "writeFileSync(process.env.RP544_READY_PATH, 'ready\\n');",
              'while (!existsSync(process.env.RP544_START_PATH)) {',
              '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);',
              '}',
              'process.stdout.write(JSON.stringify(recordEvidenceGateRound({',
              '  branch: process.env.RP544_BRANCH,',
              '  roundsPath: process.env.RP544_COUNTER_PATH,',
              '  evidenceIdentity: process.env.RP544_IDENTITY,',
              '  max: 3,',
              '})));',
            ].join('\n'),
          ],
          {
            env: {
              ...process.env,
              RP544_BRANCH: branch,
              RP544_COUNTER_PATH: roundsPath,
              RP544_IDENTITY: identity,
              RP544_READY_PATH: readyPath,
              RP544_START_PATH: startPath,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        const finished = new Promise<void>((settled) => {
          child.once('close', settled);
          child.once('error', settled);
        });
        reclaimerChildren.push({ child, finished });
        let stdout = '';
        let stderr = '';
        child.stdout!.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr!.on('data', (chunk) => {
          stderr += chunk;
        });
        child.once('error', reject);
        child.once('close', (code) => {
          outcomes.push({ code, stdout, stderr });
          resolve();
        });
      });

    try {
      await writeFile(roundsPath, JSON.stringify(seeded));
      // This is a canonical owner from a process that is already gone: both callers
      // race to recover this exact generation, not two independent stale files.
      const departed = spawn(process.execPath, ['-e', '']);
      await new Promise<void>((resolve, reject) => {
        departed.once('close', () => resolve());
        departed.once('error', reject);
      });
      const orphan = `${departed.pid}:${'d00d'.repeat(4)}`;
      await writeFile(lockPath, orphan);

      const reclaimers = [
        runReclaimer('first-reclaimer', readyPaths[0]),
        runReclaimer('second-reclaimer', readyPaths[1]),
      ];
      const readyDeadline = Date.now() + 5_000;
      while (readyPaths.some((file) => !existsSync(file)) && Date.now() < readyDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(
        readyPaths.every(existsSync),
        'both reclaimers should reach the shared start gate',
      ).toBe(true);
      await writeFile(startPath, 'go\n');
      await Promise.all(reclaimers);

      expect(outcomes).toHaveLength(2);
      expect(outcomes.map(({ code, stderr }) => ({ code, stderr }))).toEqual([
        { code: 0, stderr: '' },
        { code: 0, stderr: '' },
      ]);
      expect(outcomes.map(({ stdout }) => JSON.parse(stdout))).toEqual(
        expect.arrayContaining([
          { rounds: 2, recorded: true },
          { rounds: 3, recorded: true },
        ]),
      );

      const {
        gateRoundEvidenceRecorded,
        gateRoundReservationFor,
        gateRoundsFor,
        recordEvidenceGateRound,
      } = await load('gate-rounds.mjs');
      expect(gateRoundsFor({ branch, roundsPath })).toBe(3);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'seed-receipt' }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'first-reclaimer' }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({ branch, roundsPath, evidenceIdentity: 'second-reclaimer' }),
      ).toBe(true);
      expect(
        gateRoundReservationFor({ branch, roundsPath, ['to' + 'ken']: reservationId }),
      ).toMatchObject({
        branch,
        head: reservationValues[1],
        runDir: reservationValues[2],
        seqFloor: reservationValues[3],
        ['to' + 'ken']: reservationId,
        key: reservationKey,
      });
      expect(
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'past-cap-after-two-reclaimers',
          max: 3,
        }),
      ).toEqual({ rounds: 4, spent: 3, recorded: false, exhausted: true });
      expect(existsSync(lockPath)).toBe(false);
      expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
    } finally {
      // A failed readiness assertion occurs before the start file is written. Reap
      // only the children this fixture started before removing their directory.
      await Promise.all(
        reclaimerChildren.map(async ({ child, finished }) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          child.kill('SIGTERM');
          const stopped = await Promise.race([
            finished.then(() => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000)),
          ]);
          if (!stopped && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await finished;
          }
        }),
      );
      await removeFixture(root);
    }
  });

  it('makes failed removal of its own counter lock observable after persisting the counted receipt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp544-owned-counter-lock-removal-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'fail-owned-counter-lock-removal.cjs');
    const branch = 'fix/rp-544-owned-lock-removal';
    const reservationId = 'pending-rp544-owned-lock-removal';
    const reservationValues = [
      branch,
      '1234567890abcdef',
      'run-rp544-owned-lock-removal',
      0,
      reservationId,
      null,
      null,
    ];
    const receiptKey = `\u0000rig:gate-round-evidence:${JSON.stringify([branch, 'seed-receipt'])}`;
    const reservationKey = `\u0000rig:gate-round-reservation:${JSON.stringify(reservationValues)}`;
    const seeded = { [branch]: 1, [receiptKey]: 1, [reservationKey]: 1 };
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify(seeded));
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const rmSync = fs.rmSync;',
          'fs.rmSync = (target, options) => {',
          "  if (target === process.env.RP544_LOCK_PATH) throw Object.assign(new Error('injected owned lock removal failure'), { code: 'EPERM' });",
          '  return rmSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(recordEvidenceGateRound({ branch: process.env.RP544_BRANCH, roundsPath: process.env.RP544_COUNTER_PATH, evidenceIdentity: 'counted-before-owned-lock-removal-failure', max: 2 })));`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP544_BRANCH: branch,
                RP544_COUNTER_PATH: roundsPath,
                RP544_LOCK_PATH: lockPath,
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout!.on('data', (chunk) => {
            stdout += chunk;
          });
          child.stderr!.on('data', (chunk) => {
            stderr += chunk;
          });
          child.once('error', reject);
          child.once('close', (code) => resolve({ code, stdout, stderr }));
        },
      );

      expect(result.code).not.toBe(0);
      expect(result.stdout).not.toMatch(/nothing was counted|recorded.*false/i);
      expect(result.stderr).toMatch(/injected owned lock removal failure|EPERM/);
      const {
        gateRoundEvidenceRecorded,
        gateRoundReservationFor,
        gateRoundsFor,
        recordEvidenceGateRound,
      } = await load('gate-rounds.mjs');
      expect(gateRoundsFor({ branch, roundsPath })).toBe(2);
      expect(
        gateRoundEvidenceRecorded({
          branch,
          roundsPath,
          evidenceIdentity: 'seed-receipt',
        }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({
          branch,
          roundsPath,
          evidenceIdentity: 'counted-before-owned-lock-removal-failure',
        }),
      ).toBe(true);
      expect(
        gateRoundReservationFor({ branch, roundsPath, ['to' + 'ken']: reservationId }),
      ).toMatchObject({
        branch,
        head: reservationValues[1],
        runDir: reservationValues[2],
        seqFloor: reservationValues[3],
        ['to' + 'ken']: reservationId,
        key: reservationKey,
      });
      expect(existsSync(lockPath)).toBe(true);
      await rm(lockPath);
      expect(
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'past-cap-after-owned-lock-removal-failure',
          max: 2,
        }),
      ).toEqual({ rounds: 3, spent: 2, recorded: false, exhausted: true });
    } finally {
      await removeFixture(root);
    }
  });

  it('makes an unreadable own counter lock observable after persisting the counted receipt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp544-owned-counter-lock-read-'));
    const roundsPath = path.join(root, 'gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const preloadPath = path.join(root, 'deny-owned-counter-lock-read.cjs');
    const branch = 'fix/rp-544-owned-lock-read';
    const reservationId = 'pending-rp544-owned-lock-read';
    const reservationValues = [
      branch,
      'abcdef1234567890',
      'run-rp544-owned-lock-read',
      0,
      reservationId,
      null,
      null,
    ];
    const receiptKey = `\u0000rig:gate-round-evidence:${JSON.stringify([branch, 'seed-receipt'])}`;
    const reservationKey = `\u0000rig:gate-round-reservation:${JSON.stringify(reservationValues)}`;
    const seeded = { [branch]: 1, [receiptKey]: 1, [reservationKey]: 1 };
    const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

    try {
      await writeFile(roundsPath, JSON.stringify(seeded));
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'const readFileSync = fs.readFileSync;',
          'fs.readFileSync = (target, options) => {',
          "  if (target === process.env.RP544_LOCK_PATH) throw Object.assign(new Error('injected owned lock read failure'), { code: 'EACCES' });",
          '  return readFileSync(target, options);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(recordEvidenceGateRound({ branch: process.env.RP544_BRANCH, roundsPath: process.env.RP544_COUNTER_PATH, evidenceIdentity: 'counted-before-owned-lock-read-failure', max: 2 })));`,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP544_BRANCH: branch,
                RP544_COUNTER_PATH: roundsPath,
                RP544_LOCK_PATH: lockPath,
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout!.on('data', (chunk) => {
            stdout += chunk;
          });
          child.stderr!.on('data', (chunk) => {
            stderr += chunk;
          });
          child.once('error', reject);
          child.once('close', (code) => resolve({ code, stdout, stderr }));
        },
      );

      expect(result.code).not.toBe(0);
      expect(result.stdout).not.toMatch(/nothing was counted|recorded.*false/i);
      expect(result.stderr).toMatch(/injected owned lock read failure|EACCES/);
      const {
        gateRoundEvidenceRecorded,
        gateRoundReservationFor,
        gateRoundsFor,
        recordEvidenceGateRound,
      } = await load('gate-rounds.mjs');
      expect(gateRoundsFor({ branch, roundsPath })).toBe(2);
      expect(
        gateRoundEvidenceRecorded({
          branch,
          roundsPath,
          evidenceIdentity: 'seed-receipt',
        }),
      ).toBe(true);
      expect(
        gateRoundEvidenceRecorded({
          branch,
          roundsPath,
          evidenceIdentity: 'counted-before-owned-lock-read-failure',
        }),
      ).toBe(true);
      expect(
        gateRoundReservationFor({ branch, roundsPath, ['to' + 'ken']: reservationId }),
      ).toMatchObject({
        branch,
        head: reservationValues[1],
        runDir: reservationValues[2],
        seqFloor: reservationValues[3],
        ['to' + 'ken']: reservationId,
        key: reservationKey,
      });
      expect(existsSync(lockPath)).toBe(true);
      await rm(lockPath);
      expect(
        recordEvidenceGateRound({
          branch,
          roundsPath,
          evidenceIdentity: 'past-cap-after-owned-lock-read-failure',
          max: 2,
        }),
      ).toEqual({ rounds: 3, spent: 2, recorded: false, exhausted: true });
    } finally {
      await removeFixture(root);
    }
  });

  // RP-120 (Windows): a rename over an open file is refused until the handle
  // closes, so these tests hold the file genuinely. `ms` self-releases from the
  // child's own start; no `ms` holds until the parent ends stdin (resumed below).
  const holdOpen = (file: string, ms?: number): Promise<ChildProcess> =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('held'); const release = () => { try { fs.closeSync(fd); } catch { /* already closed */ } process.exit(0); }; if (process.argv[2]) setTimeout(release, Number(process.argv[2])); else { process.stdin.resume(); process.stdin.once('end', release); process.stdin.once('close', release); }",
          file,
          ms === undefined ? '' : String(ms),
        ],
        { stdio: [ms === undefined ? 'pipe' : 'ignore', 'pipe', 'inherit'] },
      );
      let held = false;
      child.stdout!.once('data', () => {
        held = true;
        resolve(child);
      });
      child.once('exit', (code) => {
        if (!held) reject(new Error(`the holder exited with ${code} before it held ${file}`));
      });
      child.once('error', reject);
    });

  // Runs on every platform: proves holdOpen's own no-`ms` contract directly, since the Windows-only test above is skipped elsewhere.
  it('with no ms, stays alive past a wait and exits only once the parent ends its stdin', async () => {
    const roundsPath = await roundsFile({ 'fix/a': 1 });
    const holder = await holdOpen(roundsPath);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(holder.exitCode).toBeNull();
      const exited = new Promise((resolve) => holder.once('exit', resolve));
      holder.stdin!.end();
      await exited;
      expect(holder.exitCode).toBe(0);
    } finally {
      if (holder.exitCode === null) holder.kill();
    }
  });

  it('retries the rename while another process holds the counter open, and still counts the round', async () => {
    const { recordGateRound, gateRoundsFor, RENAME_BUDGET_MS } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile({ 'fix/a': 1 });
    // A reader's hold is a `readFileSync` — microseconds — so 100 ms is a hold
    // several hundred times longer than the race produces, and the budget has to
    // cover it with room: the assertion is what keeps the two numbers apart.
    const HOLD_MS = 100;
    expect(RENAME_BUDGET_MS).toBeGreaterThan(HOLD_MS);
    const holder = await holdOpen(roundsPath, HOLD_MS);
    try {
      expect(recordGateRound({ roundsPath, branch: 'fix/a' }).rounds).toBe(2);
      expect(gateRoundsFor({ roundsPath, branch: 'fix/a' })).toBe(2);
      expect(await readdir(path.dirname(roundsPath))).toEqual(['gate-rounds.json']);
    } finally {
      holder.kill();
    }
  });

  it('gives up past its budget, removes its temp file, keeps the old count, and names the code and the file', async (ctx) => {
    skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);
    const { recordGateRound, gateRoundsFor } = await load('gate-rounds.mjs');
    const roundsPath = await roundsFile({ 'fix/a': 1 });
    // No `ms`: the holder releases only once this `finally` ends its stdin —
    // never on its own timer — so it is still holding the file for every
    // attempt `recordGateRound` makes, however long this slow host takes to
    // reach that call.
    const holder = await holdOpen(roundsPath);
    try {
      let thrown: unknown;
      try {
        recordGateRound({ roundsPath, branch: 'fix/a' });
      } catch (error) {
        thrown = error;
      }
      const message = String((thrown as Error | undefined)?.message);
      expect(message).toMatch(/EPERM|EBUSY/);
      expect(message).toContain('gate-rounds.json');
      expect(await readdir(path.dirname(roundsPath))).toEqual(['gate-rounds.json']);
      expect(gateRoundsFor({ roundsPath, branch: 'fix/a' })).toBe(1);
    } finally {
      holder.stdin?.end();
      holder.kill();
    }
  });

  describe("the counter's own lock retries EPERM/EBUSY like the counter and the rename, instead of rethrowing at once", () => {
    type CounterLockFaultResult = {
      code: number;
      stdout: string;
      stderr: string;
      attempts: number;
      lockExists: boolean;
      lockPath: string;
      roundsAfter: Record<string, unknown>;
    };

    const runCounterLockFault = async ({
      patch,
      injectedCode,
      failTimes,
      branch,
      evidenceIdentity,
    }: {
      patch: 'openSync' | 'readFileSync' | 'rmSync';
      injectedCode: string;
      failTimes: number;
      branch: string;
      evidenceIdentity: string;
    }): Promise<CounterLockFaultResult> => {
      const root = await mkdtemp(path.join(tmpdir(), 'rp688-counter-lock-fault-'));
      const roundsPath = path.join(root, 'gate-rounds.json');
      const lockPath = `${roundsPath}.lock`;
      const preloadPath = path.join(root, 'fault-counter-lock.cjs');
      const attemptsPath = path.join(root, 'attempts');
      const moduleUrl = pathToFileURL(path.join(queueDir, 'gate-rounds.mjs')).href;

      await writeFile(roundsPath, JSON.stringify({}));
      await writeFile(attemptsPath, '0');
      await writeFile(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          `const original = fs.${patch};`,
          'let calls = 0;',
          `fs.${patch} = (...args) => {`,
          '  if (args[0] === process.env.RP688_LOCK_PATH) {',
          '    calls += 1;',
          '    fs.writeFileSync(process.env.RP688_ATTEMPTS, String(calls));',
          '    if (calls <= Number(process.env.RP688_FAIL_TIMES)) {',
          "      const error = new Error('injected counter lock fault');",
          '      error.code = process.env.RP688_FAULT_CODE;',
          '      throw error;',
          '    }',
          '  }',
          '  return original.apply(this, args);',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
      );

      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { recordEvidenceGateRound } from ${JSON.stringify(moduleUrl)}; try { const result = recordEvidenceGateRound({ branch: process.env.RP688_BRANCH, roundsPath: process.env.RP688_COUNTER_PATH, evidenceIdentity: process.env.RP688_EVIDENCE, max: 5 }); console.log(JSON.stringify({ result })); } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }`,
            ],
            {
              timeout: 14_000,
              env: {
                ...process.env,
                NODE_OPTIONS: `--require=${preloadPath}`,
                RP688_BRANCH: branch,
                RP688_COUNTER_PATH: roundsPath,
                RP688_LOCK_PATH: lockPath,
                RP688_EVIDENCE: evidenceIdentity,
                RP688_FAIL_TIMES: String(failTimes),
                RP688_FAULT_CODE: injectedCode,
                RP688_ATTEMPTS: attemptsPath,
              },
            },
            (error, stdout, stderr) =>
              resolve({
                code: error && typeof error.code === 'number' ? error.code : 0,
                stdout: String(stdout),
                stderr: String(stderr),
              }),
          );
        },
      );

      try {
        return {
          ...result,
          attempts: Number(await readFile(attemptsPath, 'utf8')),
          lockExists: existsSync(lockPath),
          lockPath,
          roundsAfter: JSON.parse(await readFile(roundsPath, 'utf8')) as Record<string, unknown>,
        };
      } finally {
        await removeFixture(root);
      }
    };

    it.each(['EPERM', 'EBUSY'] as const)(
      'retries a single %s refusal opening the lock for acquisition, and still counts the round',
      async (code) => {
        const branch = `fix/rp-688-acquire-${code}`;
        const outcome = await runCounterLockFault({
          patch: 'openSync',
          injectedCode: code,
          failTimes: 1,
          branch,
          evidenceIdentity: 'acquire-fault',
        });

        expect(outcome.code, outcome.stderr).toBe(0);
        expect(JSON.parse(outcome.stdout)).toEqual({ result: { rounds: 1, recorded: true } });
        expect(outcome.attempts).toBeGreaterThan(1);
        expect(outcome.lockExists).toBe(false);
        expect(outcome.roundsAfter[branch]).toBe(1);
      },
    );

    it('retries a single EPERM refusal reading the lock owner at release, and still counts the round', async () => {
      const branch = 'fix/rp-688-release-read';
      const outcome = await runCounterLockFault({
        patch: 'readFileSync',
        injectedCode: 'EPERM',
        failTimes: 1,
        branch,
        evidenceIdentity: 'release-read-fault',
      });

      expect(outcome.code, outcome.stderr).toBe(0);
      expect(JSON.parse(outcome.stdout)).toEqual({ result: { rounds: 1, recorded: true } });
      expect(outcome.attempts).toBeGreaterThan(1);
      expect(outcome.lockExists).toBe(false);
      expect(outcome.roundsAfter[branch]).toBe(1);
    });

    it('retries a single EPERM refusal removing the lock at release, and still counts the round', async () => {
      const branch = 'fix/rp-688-release-remove';
      const outcome = await runCounterLockFault({
        patch: 'rmSync',
        injectedCode: 'EPERM',
        failTimes: 1,
        branch,
        evidenceIdentity: 'release-remove-fault',
      });

      expect(outcome.code, outcome.stderr).toBe(0);
      expect(JSON.parse(outcome.stdout)).toEqual({ result: { rounds: 1, recorded: true } });
      expect(outcome.attempts).toBeGreaterThan(1);
      expect(outcome.lockExists).toBe(false);
      expect(outcome.roundsAfter[branch]).toBe(1);
    });

    it('gives up within the existing acquisition budget on a persistent EPERM, counts nothing, and names the lock file and the code without claiming an owner holds it', async () => {
      const branch = 'fix/rp-688-acquire-persistent-eperm';
      const outcome = await runCounterLockFault({
        patch: 'openSync',
        injectedCode: 'EPERM',
        failTimes: 10_000,
        branch,
        evidenceIdentity: 'persistent-acquire-fault',
      });

      expect(outcome.code).not.toBe(0);
      expect(outcome.stderr).toContain(outcome.lockPath);
      expect(outcome.stderr).toContain('EPERM');
      expect(outcome.stderr).not.toMatch(/owner/i);
      expect(outcome.roundsAfter[branch]).toBeUndefined();
      expect(outcome.attempts).toBe(200);
    });

    it.each(['EACCES', 'ENOSPC'] as const)(
      'does not retry a %s refusal opening the lock for acquisition — it still throws after exactly one call',
      async (code) => {
        const branch = `fix/rp-688-acquire-no-retry-${code}`;
        const outcome = await runCounterLockFault({
          patch: 'openSync',
          injectedCode: code,
          failTimes: 10_000,
          branch,
          evidenceIdentity: 'no-retry-fault',
        });

        expect(outcome.code).not.toBe(0);
        expect(outcome.attempts).toBe(1);
        expect(outcome.roundsAfter[branch]).toBeUndefined();
      },
    );
  });
});
