import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runExecFile, type RunResult } from './cli-completion.js';
import { GITHUB_PAT, pemHeader } from './secrets-fixtures.js';
import { onlyOnWindows, skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * The opposite of `onlyOnWindows()`: behaviour that exists only off Windows.
 * A SIGINT delivered to ONE pid, and the process-group semantics that make
 * that meaningful, are POSIX signal delivery — there is no Windows analogue
 * (`CreateProcess` has nothing like `process.kill(pid, 'SIGINT')` targeting a
 * single process apart from its group), so this test is measured only where
 * the capability genuinely exists — same shape as `onlyOnWindows()`, kept
 * local to this file rather than added to `env.ts` because nothing else here
 * needs it yet.
 */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'SIGINT delivered to a single pid (not its process group) is POSIX signal delivery; there is no Windows equivalent to measure',
});

// RP-290 — "[RIG 1.1][EVIDENCE] Persist required-check failure identity so a
// fresh diagnostician can answer it".
//
// RP-231's pilot ran a required `pnpm test`, it went red, and the durable
// evidence a second controller could read afterward kept neither the failing
// test's identity nor its assertion/exception — the continuation note even
// showed the identity mangled to "[path]> kept was removed" by
// `continuation.mjs`'s own path scrub. A fresh `failure-diagnostician` reading
// only what survived could answer nothing but INCONCLUSIVE.
//
// This file is written against a NEW script, `.claude/scripts/check-run.mjs`,
// which does not exist yet — every test below is expected to fail because the
// script cannot be spawned at all. Its assumed shape:
//
//   node .claude/scripts/check-run.mjs --name <check> [--timeout <seconds>]
//        -- <command> [args...]
//
//   - runs <command> [args...] with no shell interpolation of its own (argv
//     passed straight through to the child), passes its stdout/stderr through
//     to the caller's own stdout/stderr, and exits with the command's exit
//     code (a signal or a timeout exits non-zero).
//   - when RIG_RUN_DIR is declared, appends ONE run-journal event
//     (`.claude/scripts/run-journal.mjs`'s `recordEvent`) of kind
//     `check-result`, `data`: { schema: 1, name, command, outcome:
//     'pass'|'fail', exitCode, signal, timedOut, failedTests, tail (fail
//     only), log }.
//   - when RIG_RUN_DIR is undeclared, runs and exits the same way but writes
//     nothing durable, printing exactly one stderr line saying so.
//
// The independent oracle (`invariants.md`): every expected value below is
// either typed out by hand or computed from a hand-built fixture config, never
// by importing check-run.mjs's own extraction/redaction logic. Recovery tests
// read the run directory back through `run-journal.mjs`'s `readRun` — a
// module this suite does not modify — never through `check-run.mjs` itself,
// and never through the spawned child's own captured stdout, which is exactly
// the evidence RP-231 showed does not survive a fresh session.
//
// The credential fixture (`GITHUB_PAT`) is assembled at runtime by
// `secrets-fixtures.ts`, so this file itself carries no committable secret
// shape — same convention as `continuation.test.ts`.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universalDir, '.claude', 'scripts');
const scriptPath = (name: string) => path.join(scriptsDir, name);

const CHECK_RUN = scriptPath('check-run.mjs');

// RP-323 round 5 — the `body-leak` sweeps below (every filler line forced
// over the 64 KiB per-line cap, so the LOGGED text stays short regardless of
// offset count) raw-forward MORE bytes through this process's own stdout
// than a short logged line implies: `check-run.mjs` still passes the
// child's full raw output through to ITS OWN stdout, which is what this
// `execFile` captures. 64 MiB was enough for the small-filler sweeps round 4
// shipped; round 5's largest shape (a ~430-character header, swept at every
// offset, every filler now a little over double its old size) raw-forwards
// under 90 MiB — 256 MiB leaves headroom without raising it so far that a
// genuinely unbounded passthrough would still pass.
const RUN_MAX_BUFFER = 256 * 1024 * 1024;

const run = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<RunResult> => runExecFile(file, args, { cwd, env, maxBuffer: RUN_MAX_BUFFER });

const hermeticEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('RIG_RUN_DIR' in extra)) delete env.RIG_RUN_DIR;
  return env;
};

// Windows refuses a command line over 32,767 characters (spawn
// ENAMETOOLONG), so no single argument this harness passes may approach it;
// 8 KiB per argument keeps a whole command line far below that limit.
const ARGV_ENTRY_MAX_CHARS = 8 * 1024;

// A fixture runner's JSON config is test data, not a CLI argument under
// test, so nothing is lost by keeping it out of argv once it is long. One
// host this suite was run on kills a child that is given a single argument
// of 939 characters or more (`cli-completion.ts` records the measurement),
// which is far below the Windows limit above. Config longer than this goes
// through a file; real check-run arguments are left exactly as written.
const FIXTURE_CONFIG_INLINE_MAX_CHARS = 512;
const isFixtureConfig = (arg: string): boolean => arg.startsWith('{');

const runCheckRun = (
  args: string[],
  { cwd, env = hermeticEnv() }: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<RunResult> => {
  const passed = args.map((arg, index) => {
    const inlineLimit = isFixtureConfig(arg)
      ? FIXTURE_CONFIG_INLINE_MAX_CHARS
      : ARGV_ENTRY_MAX_CHARS;
    if (arg.length <= inlineLimit) return arg;
    // A fixture runner's JSON config: written beside the runner and passed as
    // `@<path>`, which `READ_RUNNER_CONFIG` below reads back unchanged.
    const file = path.join(cwd, `runner-config-${index}-${process.hrtime.bigint()}.json`);
    writeFileSync(file, arg);
    return `@${file}`;
  });
  for (const arg of passed) {
    if (arg.length > ARGV_ENTRY_MAX_CHARS) {
      throw new Error(
        `runCheckRun: an argument of ${arg.length} characters exceeds ${ARGV_ENTRY_MAX_CHARS}; ` +
          'pass large fixture data through a file',
      );
    }
  }
  return run(process.execPath, [CHECK_RUN, ...passed], cwd, env);
};

// The config line every JSON-configured fixture runner below starts with:
// argv[2] is either the JSON itself or `@<path>` to a file holding it.
const READ_RUNNER_CONFIG = `const config = JSON.parse(
  String(process.argv[2] ?? '{}').startsWith('@')
    ? (await import('node:fs')).readFileSync(String(process.argv[2]).slice(1), 'utf8')
    : (process.argv[2] ?? '{}'),
);`;

// --- fixture runners --------------------------------------------------------

/**
 * A generic fake "test runner" fixture: reads a JSON config from its own
 * argv[2] (never from a shell-interpolated string) and prints exactly what
 * the config says, then exits with the configured code. `lines` are printed
 * after `noise` filler lines — the shape a real runner uses (noise first,
 * summary last) and the shape the "keep the END of the output" bound below is
 * checked against.
 */
const RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const noise = Number(config.noise ?? 0);
const pad = typeof config.noisePad === 'number' ? ' '.repeat(config.noisePad) : '';
for (let i = 0; i < noise; i += 1) {
  process.stdout.write(\`noise line \${i}\${pad}\\n\`);
}
for (const line of config.lines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
for (const line of config.stderrLines ?? []) {
  process.stderr.write(\`\${line}\\n\`);
}
const sleepMs = Number(config.sleepMs ?? 0);
const exitCode = Number(config.exitCode ?? 0);
if (sleepMs > 0) {
  setTimeout(() => process.exit(exitCode), sleepMs);
} else {
  process.exit(exitCode);
}
`;

/** Prints its own argv back as JSON — the probe for "no shell interpolation". */
const ECHO_ARGS_SOURCE = `
process.stdout.write(JSON.stringify(process.argv.slice(2)));
process.stdout.write('\\n');
process.exit(0);
`;

/**
 * A fixture that produces exactly one line whose byte length the caller
 * controls, ending in a caller-supplied suffix — built INSIDE the child
 * rather than passed through argv, because a multi-megabyte argv value risks
 * an OS argument-length limit the test has no business tripping.
 */
const LONG_LINE_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const bytes = Number(config.longLineBytes ?? 0);
const suffix = config.longLineSuffix ?? '';
const prefixLen = Math.max(0, bytes - Buffer.byteLength(suffix, 'utf8'));
process.stdout.write('x'.repeat(prefixLen) + suffix + '\\n');
process.exit(Number(config.exitCode ?? 0));
`;

/**
 * A grandchild the timeout-kills-the-tree fixture spawns: writes its own pid
 * to `argv[2]` immediately, then sleeps well past any timeout the test uses.
 */
const GRANDCHILD_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 30000);
`;

/**
 * The direct child check-run spawns for the timeout-kills-the-tree fixture:
 * spawns the grandchild above (detached from check-run's own knowledge — it
 * never appears in check-run's own child handle) and then also sleeps, so
 * killing only the DIRECT child leaves the grandchild orphaned unless
 * check-run kills the whole tree.
 */
const PARENT_SOURCE = `
import { spawn } from 'node:child_process';
const grandchildPath = process.argv[2];
const pidFile = process.argv[3];
spawn(process.execPath, [grandchildPath, pidFile], { stdio: 'ignore' });
setTimeout(() => {}, 30000);
`;

const writeFixture = async (dir: string, name: string, source: string): Promise<string> => {
  const fixturePath = path.join(dir, name);
  await writeFile(fixturePath, source);
  return fixturePath;
};

const runnerCommand = (runnerPath: string, config: Record<string, unknown>): string[] => [
  process.execPath,
  runnerPath,
  JSON.stringify(config),
];

// Test hygiene (RP-290 review round 2) — every mkdtemp fixture directory this
// file creates is tracked here and removed in the afterEach below, so a run
// of this file does not leak a `check-run-*`/`check-run-cwd-*`/
// `check-run-capture-*` directory into the OS temp dir per test. Reset after
// each test (not accumulated for the whole file) so cleanup happens promptly
// even in a file this size.
let createdTempDirs: string[] = [];
const trackedMkdtemp = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(prefix);
  createdTempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  const dirs = createdTempDirs;
  createdTempDirs = [];
  await Promise.all(dirs.map((dir) => removeFixture(dir)));
});

const freshRunDir = async (): Promise<string> => trackedMkdtemp(path.join(tmpdir(), 'check-run-'));
const freshCwd = async (): Promise<string> => trackedMkdtemp(path.join(tmpdir(), 'check-run-cwd-'));

const loadRunJournal = async () =>
  (await import(pathToFileURL(scriptPath('run-journal.mjs')).href)) as {
    readRun: (input: { runDir: string }) => { decisions: unknown[]; events: CheckResultEvent[] };
    recordEvent: (input: Record<string, unknown>) => unknown;
  };

type CheckResultEvent = {
  seq: number;
  at: string;
  kind: string;
  data: {
    schema: number;
    name: string;
    command: string;
    outcome: 'pass' | 'fail';
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    failedTests: string[];
    tail?: string;
    log: string;
  };
};

/** The single `check-result` event a run directory carries, or undefined. */
const latestCheckResult = async (runDir: string): Promise<CheckResultEvent | undefined> => {
  const { readRun } = await loadRunJournal();
  const { events } = readRun({ runDir });
  const checkResults = events.filter(
    (event): event is CheckResultEvent => event.kind === 'check-result',
  );
  return checkResults.at(-1);
};

// --- spawning: no shell interpolation, passthrough, exit code --------------

describe('check-run.mjs spawns the given command with no shell of its own', () => {
  it('passes shell-metacharacter-shaped arguments to the child literally, never expanding them', async () => {
    const cwd = await freshCwd();
    const echoPath = await writeFixture(cwd, 'echo-args.mjs', ECHO_ARGS_SOURCE);
    const weird = ['$(echo pwned)', '*', 'two words', '`backtick`', '&& rm -rf /'];
    const result = await runCheckRun(
      ['--name', 'probe', '--', process.execPath, echoPath, ...weird],
      { cwd },
    );
    expect(result.code, result.out).toBe(0);
    expect(result.stdout).toContain(JSON.stringify(weird));
  });

  it('exits with the child command exit code on success', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
      { cwd },
    );
    expect(result.code, result.out).toBe(0);
  });

  it('exits with the child command exit code on failure', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 7 })],
      { cwd },
    );
    expect(result.code).toBe(7);
  });

  it("passes the child's stdout and stderr through to the caller's own stdout/stderr", async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: ['hello from stdout'],
          stderrLines: ['hello from stderr'],
          exitCode: 0,
        }),
      ],
      { cwd },
    );
    expect(result.stdout).toContain('hello from stdout');
    expect(result.stderr).toContain('hello from stderr');
  });
});

// --- RP-398: the Mechanical TDD additions (--vitest-json, structuredResult,
// check-boundary, gitHead/workingTreeDiff) are removed; check-run.mjs returns
// to its pre-feature (1.1.1, d5eac95) shape, which has no `--vitest-json`
// flag at all. ---------------------------------------------------------------

describe('argument parsing has no leftover TDD-only flag', () => {
  it('check-run takes no --vitest-json flag: it is refused as an unrecognised argument', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--vitest-json',
        'unit',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    // 1.1.1's parseArgs (d5eac95) has no `--vitest-json` branch, so the flag
    // falls into the `else return { error: \`unknown flag ${flag}\` }` arm —
    // printed verbatim to stderr, followed by a newline, then exit(2).
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).toBe('unknown flag --vitest-json\n');
    expect(result.stdout).toBe('');
  });
});

// --- RIG_RUN_DIR unset -------------------------------------------------------

describe('RIG_RUN_DIR unset', () => {
  it('runs the command and exits with its code, writing nothing durable', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 3 })],
      { cwd, env: hermeticEnv() },
    );
    expect(result.code).toBe(3);
  });

  it('prints exactly one stderr line explaining nothing was recorded because no run directory is declared', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
      { cwd, env: hermeticEnv() },
    );
    const notices = result.stderr.split('\n').filter((line) => /not recorded/i.test(line));
    expect(notices, result.stderr).toHaveLength(1);
    expect(notices[0]).toMatch(/run directory/i);
  });
});

// --- recording a check-result event -----------------------------------------

describe('recording a check-result event when RIG_RUN_DIR is declared', () => {
  it('records a pass with no tail and no failedTests entries', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    expect(result.code, result.out).toBe(0);

    const record = await latestCheckResult(runDir);
    expect(record, 'no check-result event was recorded').toBeDefined();
    expect(record!.data.schema).toBe(1);
    expect(record!.data.name).toBe('unit');
    expect(record!.data.outcome).toBe('pass');
    expect(record!.data.exitCode).toBe(0);
    expect(record!.data.signal).toBeNull();
    expect(record!.data.timedOut).toBe(false);
    expect(record!.data.failedTests).toEqual([]);
    expect(record!.data).not.toHaveProperty('tail');
  });

  it('records exactly one check-result event per invocation', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 0 })], {
      cwd,
      env: hermeticEnv({ RIG_RUN_DIR: runDir }),
    });
    const { readRun } = await loadRunJournal();
    const { events } = readRun({ runDir });
    expect(events.filter((event) => event.kind === 'check-result')).toHaveLength(1);
  });

  it('records the run-dir-relative log path, and the log file exists on disk', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { lines: ['hello'], exitCode: 0 })],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.log).not.toMatch(/^\//);
    expect(record!.data.log).toMatch(/^checks\/.*\.log$/);
    const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
    expect(logContent).toContain('hello');
  });

  it('a fresh reader, with no access to the original stdout, recovers the check name, exit code, the failing test id and the assertion line from the run directory alone', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [
            ' FAIL  test/e2e/uninstall.test.ts > uninstall > kept was removed',
            'AssertionError: expected 1 to be 0',
          ],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    expect(result.code).not.toBe(0);

    // Deliberately never reads result.stdout/result.stderr below — the
    // whole point is that this evidence survives without the original
    // process output, exactly the gap RP-231/RP-270 measured.
    const record = await latestCheckResult(runDir);
    expect(record!.data.name).toBe('unit');
    expect(record!.data.exitCode).toBe(1);
    expect(record!.data.outcome).toBe('fail');
    expect(record!.data.failedTests).toContain(
      'test/e2e/uninstall.test.ts > uninstall > kept was removed',
    );
    expect(record!.data.tail).toContain('AssertionError: expected 1 to be 0');
  });

  it('extracts a node/TAP "not ok N - <name>" failing test identity', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'tap',
        '--',
        ...runnerCommand(runnerPath, {
          lines: ['not ok 3 - test/foo.test.ts > suite > does the thing'],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests).toContain('test/foo.test.ts > suite > does the thing');
  });

  it('extracts a "×" bullet-list failing test identity', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: ['  × test/foo.test.ts > suite > another thing'],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests).toContain('test/foo.test.ts > suite > another thing');
  });

  // RP-290 security-scanner — the fix for the quadratic-backtracking shape
  // below ("bounds the cost of failure-summary-shaped lines with a long
  // whitespace run") is expected to trim trailing whitespace with a plain
  // `trimEnd()` call rather than the `\s*$` regex anchor it replaces. This
  // pins the behaviour that call must reproduce for all three failure-shaped
  // prefixes, so it stays green across that change.
  it('keeps extracting a failing-test identity with trailing whitespace', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [
            ' FAIL  test/a.test.ts > s > t   ',
            '  × test/b.test.ts > u   ',
            'not ok 3 - c   ',
          ],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests).toContain('test/a.test.ts > s > t');
    expect(record!.data.failedTests).toContain('test/b.test.ts > u');
    expect(record!.data.failedTests).toContain('c');
  });

  // RP-295 (RP-290 review follow-up, item E) — `extractFailedTestId` trims
  // trailing whitespace with `trimEnd()` on the FULL captured identity, but
  // the 300-character cap (`FAILED_TEST_MAX_CHARS`) is applied LATER, in
  // `runCheck`'s own push (`normalizedId.slice(0, FAILED_TEST_MAX_CHARS)`),
  // on the identity `normalizeFailedTestId` already returned. Cutting AFTER
  // trimming means a cut that lands on INTERIOR whitespace (whitespace that
  // was never at the identity's own true end, so `trimEnd()` never touched
  // it) can leave the STORED entry ending in whitespace anyway — exactly
  // what `trimEnd()` was meant to prevent. The fix this pins: cut first,
  // THEN trim what the cut exposed.
  it('trims trailing whitespace exposed by the 300-character cut, not only the identity’s own true end', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    // Character at index 299 (the 300th character) is a space; real content
    // continues past it, so trimEnd() on the FULL string never removes this
    // space — the true end is 'B'.repeat(50), not whitespace at all.
    const id = `${'A'.repeat(299)} ${'B'.repeat(50)}`;
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, { lines: [`FAIL ${id}`], exitCode: 1 }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    const entry = record!.data.failedTests[0];
    expect(entry, JSON.stringify(record!.data.failedTests)).toBe('A'.repeat(299));
    expect(entry, JSON.stringify(entry)).toHaveLength(299);
  });

  // RP-295, item E (second half) — a raw `\r` inside a single logical "line"
  // (makeLineFeeder only splits on `\n`; a bare `\r` used for a
  // carriage-return redraw stays embedded in the line's own content) can sit
  // INSIDE the `\S.*` capture (the `s` flag makes `.` match `\r` too), so an
  // identity can currently swallow everything the runner wrote after its own
  // `\r` — redraw junk included. The identity should stop at the first
  // embedded `\r` instead of spanning past it.
  it('stops a failing-test identity at an embedded \\r rather than swallowing what follows it', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const line = 'FAIL test/a.test.ts > case\rirrelevant redraw junk';
    await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { lines: [line], exitCode: 1 })],
      {
        cwd,
        env: hermeticEnv({ RIG_RUN_DIR: runDir }),
      },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests, JSON.stringify(record!.data.failedTests)).toEqual([
      'test/a.test.ts > case',
    ]);
  });

  it('strips ANSI escape codes from the identity and the tail', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const esc = '\u001b';
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [
            `${esc}[31m FAIL  test/e2e/x.test.ts > s > t${esc}[0m`,
            `${esc}[31mAssertionError: boom${esc}[0m`,
          ],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests).toContain('test/e2e/x.test.ts > s > t');
    expect(record!.data.tail).not.toContain(esc);
    expect(record!.data.tail).toContain('AssertionError: boom');
  });

  it('converts an absolute path to the repo root inside a test identity into a repo-relative one', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const absoluteFile = path.join(cwd, 'test', 'e2e', 'uninstall.test.ts');
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [` FAIL  ${absoluteFile} > uninstall > kept was removed`],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests).toContain(
      'test/e2e/uninstall.test.ts > uninstall > kept was removed',
    );
    expect(record!.data.failedTests.join(' ')).not.toContain(cwd);
  });

  // RP-290 — the relativize helper strips only the LITERAL
  // `${process.cwd()}${path.sep}` prefix. windows-e2e and macos-e2e both
  // showed this is not enough: on macOS the child's cwd is a REALPATH while a
  // real runner can print the identity anchored to a SYMLINKED alias of that
  // same directory (or vice versa) — two on-disk names for one directory,
  // only one of which matches the literal prefix. The two cases below
  // reproduce that mismatch on Linux, where it is otherwise unmeasured:
  // `<tmp>/real` and a symlink `<tmp>/link -> real`, check-run itself spawned
  // with `cwd` set to the LINK path (Node's own `process.cwd()` inside a
  // spawned process resolves to the REALPATH regardless of which alias it was
  // started under — verified directly against this repo's own Node/WSL
  // before writing this pair), and a fixture runner that prints the failing
  // test's identity anchored to one alias or the other. Both must relativize
  // to the exact same repo-relative id — the alias the runner happened to
  // print must never leak into the recorded evidence.
  describe('a symlinked cwd — the recorded id must not depend on which alias the runner printed', () => {
    it('strips the prefix when the runner prints the identity anchored to the REALPATH', async (ctx) => {
      skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
      const parentDir = await freshCwd();
      const realDir = path.join(parentDir, 'real');
      const linkDir = path.join(parentDir, 'link');
      await mkdir(realDir, { recursive: true });
      await symlink(realDir, linkDir);
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(realDir, 'runner.mjs', RUNNER_SOURCE);
      const resolvedReal = await realpath(linkDir);
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, {
            lines: [
              ` FAIL  ${resolvedReal}/test/e2e/uninstall.test.ts > uninstall > kept was removed`,
            ],
            exitCode: 1,
          }),
        ],
        { cwd: linkDir, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const record = await latestCheckResult(runDir);
      expect(record!.data.failedTests).toContain(
        'test/e2e/uninstall.test.ts > uninstall > kept was removed',
      );
    });

    it('keeps an identity printed under an arbitrary symlink alias of cwd absolute — resolving it would take filesystem probes driven by runner output', async (ctx) => {
      skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
      const parentDir = await freshCwd();
      const realDir = path.join(parentDir, 'real');
      const linkDir = path.join(parentDir, 'link');
      await mkdir(realDir, { recursive: true });
      await symlink(realDir, linkDir);
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(realDir, 'runner.mjs', RUNNER_SOURCE);
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, {
            lines: [` FAIL  ${linkDir}/test/e2e/uninstall.test.ts > uninstall > kept was removed`],
            exitCode: 1,
          }),
        ],
        { cwd: linkDir, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const record = await latestCheckResult(runDir);
      // The filesystem ancestor walk that used to resolve an arbitrary
      // symlink alias of cwd (`resolveAliasedPath`) was removed: security-scanner's
      // round on 24dc895 found it drove fs probes off untrusted runner
      // output (a UNC-looking alias meant an SMB/NTLM connection attempt on
      // Windows, measured 21s per id) and did unbounded work even to
      // discover the file does not exist. The identity is now kept exactly
      // as printed instead of being resolved to a repo-relative path.
      expect(record!.data.failedTests).toContain(
        `${linkDir}/test/e2e/uninstall.test.ts > uninstall > kept was removed`,
      );
    });
  });

  // RP-290 — the same subtraction: `resolveAliasedPath`'s ancestor walk did
  // an `existsSync`/`realpathSync.native` per ancestor of an already-extracted
  // failing-test identity, driven entirely by whatever the checked command's
  // own (untrusted) output happened to print. Two costs that walk paid, now
  // gone with it: a UNC-looking absolute path (`//host/share/...`) means a
  // real SMB/NTLM connection attempt on Windows before `existsSync` even
  // returns — measured 21s per id — and a very deep path walks one ancestor
  // per path segment, unbounded by anything this process controls. Neither
  // fixture below can demonstrate the SMB cost directly off Windows (there is
  // no SMB stack to probe), so the assertions are honest about being a weak
  // guard on this platform and a real one only on win32.
  // RP-295 (item: "the win32 backslash-UNC timing test order-dependence") —
  // both fixtures below used to hit the SAME literal host (`192.0.2.1`). An
  // OS-level DNS/route negative-cache primed by whichever of the two ran
  // FIRST could make the OTHER artificially fast regardless of whether
  // check-run's own fs-probing guard still holds — a REINTRODUCED probe
  // could pass the `elapsedMs` assertion by accident, on nothing but test
  // ORDER. A fresh, non-routable TEST-NET-3 (RFC 5737, 203.0.113.0/24) host
  // per call removes that shared state; this is a test-file-only fix, no
  // production behaviour changes.
  const uniqueDocIp = (): string => `203.0.113.${1 + Math.floor(Math.random() * 253)}`;

  describe('does not touch the filesystem for a UNC-looking failing-test path in runner output', () => {
    it('does not touch the filesystem for a UNC-looking failing-test path in runner output', async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      const uncPath = `//${uniqueDocIp()}/share/a/b.test.ts`;
      const start = Date.now();
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, { lines: [` FAIL  ${uncPath} > t`], exitCode: 1 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;
      // On Linux `//192.0.2.1/...` collapses to an ordinary, nonexistent
      // local path — this timing assertion is a weak guard here. The win32
      // case (below) is the one where the same shape is a real UNC path and
      // existsSync/realpathSync over it means an SMB/NTLM connection
      // attempt — that's the real guard.
      expect(elapsedMs).toBeLessThan(5000);
      const record = await latestCheckResult(runDir);
      expect(record!.data.failedTests).toContain(`${uncPath} > t`);
    });

    it('does not touch the filesystem for a backslash-form UNC-looking failing-test path (win32)', async (ctx) => {
      skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      const uncPath = `\\\\${uniqueDocIp()}\\share\\a\\b.test.ts`;
      const start = Date.now();
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, { lines: [` FAIL  ${uncPath} > t`], exitCode: 1 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;
      expect(elapsedMs).toBeLessThan(5000);
      const record = await latestCheckResult(runDir);
      // Backslash-to-forward-slash normalization of the path portion is a
      // SEPARATE, always-applied step (`normalizeFailedTestId`) that this
      // change does not touch — only the fs-probing alias walk is removed —
      // so "unchanged" here means unresolved, not un-normalized.
      expect(record!.data.failedTests).toContain(`${uncPath.split('\\').join('/')} > t`);
    });
  });

  /**
   * Builds ITS OWN deep, `/a/a/a/…`-shaped absolute path from `segments`,
   * then prints `lineCount` FAIL lines each carrying that same deep path
   * (varied only by a trailing case index) — built INSIDE the child, for the
   * same reason `LONG_LINE_RUNNER_SOURCE` is: `segments * lineCount` bytes of
   * deep-path text would risk an OS argv-length limit if assembled by the
   * caller and passed through argv instead (measured directly: passing the
   * assembled lines through argv here hits `E2BIG`).
   */
  const DEEP_PATH_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const segments = Number(config.segments ?? 0);
const lineCount = Number(config.lineCount ?? 0);
const deepPath = '/' + Array.from({ length: segments }, () => 'a').join('/') + '/b.test.ts';
for (let i = 0; i < lineCount; i += 1) {
  process.stdout.write(\` FAIL  \${deepPath} > suite > case \${i}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

  describe('bounds the cost of a very deep failing-test path', () => {
    it(
      'finishes quickly and records at most 50 entries, each at most 300 characters, for 50 lines each carrying a ~20 KB deep path',
      { timeout: 20_000 },
      async () => {
        const cwd = await freshCwd();
        const runDir = await freshRunDir();
        const runnerPath = await writeFixture(cwd, 'deep-path-runner.mjs', DEEP_PATH_RUNNER_SOURCE);
        const start = Date.now();
        await runCheckRun(
          [
            '--name',
            'unit',
            '--',
            process.execPath,
            runnerPath,
            JSON.stringify({ segments: 10_000, lineCount: 50, exitCode: 1 }),
          ],
          { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
        );
        const elapsedMs = Date.now() - start;
        // Measured ~2.9s per 10k-segment line on Windows (the ancestor walk
        // `resolveAliasedPath` performed per already-extracted failing-test
        // identity) — 50 such lines alone exceeds this bound there. On
        // Linux the same walk is fast (measured well under 1s for this
        // whole 50-line run against 24dc895), so this timing assertion is a
        // weak guard on this platform; the bounds below (entry count, entry
        // length) hold regardless of platform and are the non-vacuous part
        // of this test here.
        expect(elapsedMs).toBeLessThan(10_000);

        const record = await latestCheckResult(runDir);
        expect(record!.data.failedTests.length).toBeGreaterThan(0);
        expect(record!.data.failedTests.length).toBeLessThanOrEqual(50);
        for (const entry of record!.data.failedTests) {
          expect(entry.length).toBeLessThanOrEqual(300);
        }
      },
    );
  });

  /**
   * Builds, INSIDE the child (same E2BIG reason `DEEP_PATH_RUNNER_SOURCE`
   * above is built there rather than passed through argv), `count` lines of
   * each of the three failure-shaped prefixes `FAIL_PATTERN`/
   * `BULLET_PATTERN`/`TAP_PATTERN` recognize — ` FAIL `, `×`, `not ok N -` —
   * each carrying a `padLength`-character run of ordinary spaces, then a `\r`,
   * then a single non-whitespace tail character. security-scanner (RP-290,
   * measured at 99adf5b): all three patterns end in a lazy `(.+?)` followed
   * by `\s*$`; `.` does not match a line terminator, so the lazy group can
   * never expand past the `\r` — the match never succeeds at all — and the
   * two-sided backtracking between the greedy `\s*` and the lazy group's
   * incremental growth costs time quadratic in `padLength` trying anyway, so
   * the `FAILED_TESTS_MAX` cap never gets a chance to bound the cost.
   */
  const WHITESPACE_RUN_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const padLength = Number(config.padLength ?? 0);
const count = Number(config.count ?? 0);
const pad = ' '.repeat(padLength);
for (let i = 0; i < count; i += 1) {
  process.stdout.write('FAIL a' + pad + '\\ry\\n');
}
for (let i = 0; i < count; i += 1) {
  process.stdout.write('× a' + pad + '\\ry\\n');
}
for (let i = 0; i < count; i += 1) {
  process.stdout.write('not ok 1 - a' + pad + '\\ry\\n');
}
process.exit(Number(config.exitCode ?? 1));
`;

  describe('bounds the cost of failure-summary-shaped lines with a long whitespace run', () => {
    it(
      'finishes quickly for 20 FAIL-, ×- and not-ok-shaped lines each carrying a 60,000-character whitespace run',
      { timeout: 180_000 },
      async () => {
        const cwd = await freshCwd();
        const runDir = await freshRunDir();
        const runnerPath = await writeFixture(
          cwd,
          'whitespace-run-runner.mjs',
          WHITESPACE_RUN_RUNNER_SOURCE,
        );
        const start = Date.now();
        await runCheckRun(
          [
            '--name',
            'unit',
            '--',
            process.execPath,
            runnerPath,
            JSON.stringify({ padLength: 60_000, count: 20, exitCode: 1 }),
          ],
          { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
        );
        const elapsedMs = Date.now() - start;
        // Measured directly against 99adf5b (Linux, WSL): a single ` FAIL  a`
        // + 60,000 spaces + `\r` + `y` line costs ~1.4s against FAIL_PATTERN
        // alone, and 20 repetitions of just one of the three shapes already
        // cost 26s (FAIL), 27s (×) and 56s (not-ok) run standalone — this
        // fixture carries all three (60 lines total), so the unfixed code
        // costs on the order of two minutes end to end here; an 8s bound is
        // not a close call either way.
        expect(elapsedMs).toBeLessThan(8_000);

        // Non-vacuity: this must still be an ordinary failing run that
        // finished, not a crash — the timing bound above proves nothing if
        // check-run never got to process the output at all.
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.outcome).toBe('fail');
      },
    );
  });

  // RP-290 — a Windows runner prints a backslash-separated identity (the
  // literal-prefix strip above leaves the SEPARATORS untouched, only the
  // matched prefix is removed), and `test\e2e\uninstall.test.ts > s > t`
  // recorded verbatim is not the same identity as the forward-slash form
  // every other platform records — a fresh diagnostician correlating this
  // against the source tree, or against a duplicate failure reported from a
  // different OS, would see two different strings for one test. Both cases
  // below can be built and asserted on any platform (the runner's OWN output
  // is fully hand-crafted, never the real OS path separator), which is what
  // makes this reproducible off Windows too: a cwd-prefix immediately
  // followed by backslash-separated segments, and a cwd-prefix followed by a
  // forward slash and THEN backslash-separated segments (the shape a runner
  // that joins its own root with `/` but reports sub-paths with `\` would
  // produce).
  describe('a backslash-separated identity under cwd is normalized to forward slashes', () => {
    it('converts `<cwd>\\test\\e2e\\...` (backslash immediately after the stripped prefix) to forward slashes', async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, {
            lines: [` FAIL  ${cwd}\\test\\e2e\\uninstall.test.ts > s > t`],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const record = await latestCheckResult(runDir);
      expect(record!.data.failedTests).toContain('test/e2e/uninstall.test.ts > s > t');
    });

    it('converts `<cwd>/test\\e2e\\...` (a forward slash then backslash-separated segments) to forward slashes', async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, {
            lines: [` FAIL  ${cwd}/test\\e2e\\uninstall.test.ts > s > t`],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const record = await latestCheckResult(runDir);
      expect(record!.data.failedTests).toContain('test/e2e/uninstall.test.ts > s > t');
    });
  });

  it('never invents a failedTests entry when the output carries no recognizable failure-shaped line', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: ['Error: something exploded, no test identity here'],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.outcome).toBe('fail');
    expect(record!.data.failedTests).toEqual([]);
  });

  it('bounds failedTests to at most 50 entries, even when the output names more', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const lines = Array.from(
      { length: 80 },
      (_, i) => ` FAIL  test/many.test.ts > suite > case ${i}`,
    );
    await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { lines, exitCode: 1 })],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    // Non-vacuity: an empty array also satisfies "at most 50" — assert there
    // really are entries, or the bound below proves nothing.
    expect(record!.data.failedTests.length).toBeGreaterThan(0);
    expect(record!.data.failedTests.length).toBeLessThanOrEqual(50);
  });

  it('bounds each failedTests entry to at most 300 characters', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const longName = 'x'.repeat(500);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [` FAIL  test/many.test.ts > suite > ${longName}`],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    // Non-vacuity: an empty array also satisfies "every entry <= 300 chars"
    // vacuously — assert there really is an entry, or the loop below proves
    // nothing.
    expect(record!.data.failedTests.length).toBeGreaterThan(0);
    for (const entry of record!.data.failedTests) {
      expect(entry.length).toBeLessThanOrEqual(300);
    }
  });

  it(
    'bounds the tail to at most 60 lines and 8192 bytes, and the log file to at most 5 MiB, keeping the END of the output',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      // ~40 bytes/line * 200,000 lines ~= 8 MB of noise, comfortably over the
      // 5 MiB log cap — followed by the failing summary, so it sits at the
      // very END of the output.
      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, {
            noise: 200_000,
            noisePad: 20,
            lines: [
              ' FAIL  test/e2e/uninstall.test.ts > uninstall > kept was removed',
              'AssertionError: expected 1 to be 0',
            ],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      expect(record!.data.failedTests).toContain(
        'test/e2e/uninstall.test.ts > uninstall > kept was removed',
      );
      const tail = record!.data.tail ?? '';
      expect(tail.split('\n').length).toBeLessThanOrEqual(60);
      expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(8192);
      expect(tail).toContain('AssertionError: expected 1 to be 0');

      const logPath = path.join(runDir, record!.data.log);
      const logContent = await readFile(logPath, 'utf8');
      expect(Buffer.byteLength(logContent, 'utf8')).toBeLessThanOrEqual(5 * 1024 * 1024);
      expect(logContent).toContain('AssertionError: expected 1 to be 0');
      expect(logContent).toContain(
        'FAIL  test/e2e/uninstall.test.ts > uninstall > kept was removed',
      );
      // The END is kept, not the start: the very first noise line must not
      // have survived a 5 MiB cap over ~8 MB of input.
      expect(logContent).not.toContain('noise line 0 ');
    },
  );
});

// --- RP-398: the Mechanical TDD additions carried no trace into a
// check-result, and recorded no separate event of their own. -----------------

/**
 * Puts `cwd` under real git version control, with one commit on HEAD — the
 * pre-removal `check-run.mjs` only populates `gitHead`/`workingTreeDiff` (and
 * only then emits a `check-boundary` event) when `git rev-parse --verify
 * HEAD` resolves in `cwd`; an ordinary `mkdtemp` directory outside any
 * repository would make `gitHeadOf` fail closed to `null` regardless of
 * whether the feature is still wired up, which would pass this test
 * vacuously on the pre-removal script too. `user.email`/`user.name` are set
 * LOCALLY (never read from the real git identity) so the commit succeeds
 * even where no global identity is configured.
 */
const initGitRepo = async (cwd: string): Promise<void> => {
  const env = hermeticEnv();
  await run('git', ['init', '-q'], cwd, env);
  await run('git', ['config', 'user.email', 'check-run-test@example.invalid'], cwd, env);
  await run('git', ['config', 'user.name', 'check-run test'], cwd, env);
  const commit = await run('git', ['commit', '--allow-empty', '-q', '-m', 'init'], cwd, env);
  expect(commit.code, commit.out).toBe(0);
};

describe('a check-result carries none of the removed Mechanical TDD fields', () => {
  it('a check-result carries no git head, working-tree diff or structured result, and no check-boundary event is written', async () => {
    const cwd = await freshCwd();
    await initGitRepo(cwd);
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    expect(result.code, result.out).toBe(0);

    const { readRun } = await loadRunJournal();
    const { events } = readRun({ runDir });
    const record = events.find((event) => event.kind === 'check-result');
    expect(record, 'no check-result event was recorded').toBeDefined();
    expect(record!.data).not.toHaveProperty('gitHead');
    expect(record!.data).not.toHaveProperty('workingTreeDiff');
    expect(record!.data).not.toHaveProperty('structuredResult');
    expect(events.some((event) => event.kind === 'check-boundary')).toBe(false);
  });
});

// --- secret-shaped output never reaches durable evidence --------------------

describe('secret-shaped output is redacted before anything is written', () => {
  it('redacts a credential-shaped value out of the tail, while the assertion and identity survive', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [
            ' FAIL  test/e2e/uninstall.test.ts > uninstall > kept was removed',
            'AssertionError: expected 1 to be 0',
            `token leak: ${GITHUB_PAT}`,
          ],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.tail).not.toContain(GITHUB_PAT);
    expect(record!.data.tail).toContain('AssertionError: expected 1 to be 0');
    expect(record!.data.failedTests).toContain(
      'test/e2e/uninstall.test.ts > uninstall > kept was removed',
    );
  });

  it('redacts a credential-shaped value out of the recorded command field', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const echoPath = await writeFixture(cwd, 'echo-args.mjs', ECHO_ARGS_SOURCE);
    await runCheckRun(['--name', 'unit', '--', process.execPath, echoPath, GITHUB_PAT], {
      cwd,
      env: hermeticEnv({ RIG_RUN_DIR: runDir }),
    });
    const record = await latestCheckResult(runDir);
    expect(record!.data.command).not.toContain(GITHUB_PAT);
  });

  it('never leaves a credential-shaped value in the log file on disk', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [`secret: ${GITHUB_PAT}`, 'other output line'],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
    expect(logContent).not.toContain(GITHUB_PAT);
  });

  it('redacts a credential-shaped value embedded inside a failing test identity', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [` FAIL  test/e2e/x.test.ts > suite > ${GITHUB_PAT}`],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );
    const record = await latestCheckResult(runDir);
    expect(record!.data.failedTests.join(' ')).not.toContain(GITHUB_PAT);
  });
});

// --- timeout classification --------------------------------------------------

describe('--timeout classifies a hung command as a timed-out failure', () => {
  it(
    'kills a command sleeping 30s under a 1s timeout, classifies it fail/timedOut, and returns well under the deadline',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      const start = Date.now();
      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--',
          ...runnerCommand(runnerPath, { sleepMs: 30_000, exitCode: 0 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      expect(result.code).not.toBe(0);
      expect(elapsedMs).toBeLessThan(15_000);

      const record = await latestCheckResult(runDir);
      expect(record!.data.outcome).toBe('fail');
      expect(record!.data.timedOut).toBe(true);
    },
  );
});

// --- non-vacuity: the evidence exists only because check-run wrote it -------
//
// RP-290 review round 1 — the previous version of this block never ran
// check-run.mjs at all: it recorded an unrelated `branch-created` event by
// hand and asserted no `check-result` turned up, which is true of ANY run
// directory that never saw a check-run invocation, whether or not check-run
// itself still records evidence correctly. It could not go red if the
// recording call were deleted from check-run.mjs. The pair below fixes that:
// the SAME fixture, run the SAME way, once WITHOUT check-run (plain spawn)
// and once THROUGH check-run — so removing check-run's own recordEvent call
// makes the second test fail while the first stays green, which is what
// makes the first test's "no evidence" meaningful rather than tautological.

describe('non-vacuity — this evidence exists only because check-run wrote it', () => {
  const FIXTURE_LINES = [' FAIL  test/e2e/uninstall.test.ts > uninstall > kept was removed'];

  it('running the fixture directly (no check-run, RIG_RUN_DIR set) leaves the run journal with no check-result evidence', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

    const direct = await run(
      process.execPath,
      [runnerPath, JSON.stringify({ lines: FIXTURE_LINES, exitCode: 1 })],
      cwd,
      hermeticEnv({ RIG_RUN_DIR: runDir }),
    );
    expect(direct.code, direct.out).toBe(1);

    const record = await latestCheckResult(runDir);
    expect(record).toBeUndefined();

    const { readRun } = await loadRunJournal();
    const { events } = readRun({ runDir });
    const serialised = JSON.stringify(events);
    expect(serialised).not.toContain('kept was removed');
  });

  it('the SAME fixture run through check-run.mjs (RIG_RUN_DIR set) DOES carry check-result evidence — the paired case that makes the test above meaningful', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

    await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { lines: FIXTURE_LINES, exitCode: 1 })],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    expect(record, 'no check-result event was recorded').toBeDefined();
    expect(record!.data.outcome).toBe('fail');
    expect(record!.data.failedTests).toContain(
      'test/e2e/uninstall.test.ts > uninstall > kept was removed',
    );
  });
});

// --- spawn errors: a command that cannot be started at all ------------------
//
// RP-290 review round 1 blocker 1 — a command that fails to even START (a
// missing executable) is currently indistinguishable, in the recorded
// evidence, from a command that ran and exited non-zero: both land as
// outcome 'fail'. A fresh diagnostician reading only the journal cannot tell
// "the test failed" from "the check command was misconfigured/missing" —
// which is a different fix in a different place.

describe('a command that cannot be started at all', () => {
  it('exits non-zero and prints a stderr line naming the spawn failure', async () => {
    const cwd = await freshCwd();
    const missing = `no-such-command-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const result = await runCheckRun(['--name', 'probe', '--', missing], { cwd });

    expect(result.code).not.toBe(0);
    const spawnLines = result.stderr.split('\n').filter((line) => /spawn/i.test(line));
    expect(spawnLines, result.out).not.toHaveLength(0);
  });

  it("records outcome 'spawn-error' in the journal — never 'fail' — with no failedTests and no tail", async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const missing = `no-such-command-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    await runCheckRun(['--name', 'unit', '--', missing], {
      cwd,
      env: hermeticEnv({ RIG_RUN_DIR: runDir }),
    });

    const record = await latestCheckResult(runDir);
    expect(record, 'no check-result event was recorded').toBeDefined();
    expect(record!.data.outcome).toBe('spawn-error');
    expect(record!.data.failedTests).toEqual([]);
    expect(record!.data).not.toHaveProperty('tail');
  });

  it('leaves no check-run capture temp file behind after a spawn-error run', async () => {
    const cwd = await freshCwd();
    const captureTmpDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-capture-'));
    const missing = `no-such-command-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    await runCheckRun(['--name', 'unit', '--', missing], {
      cwd,
      env: hermeticEnv({ TMPDIR: captureTmpDir, TEMP: captureTmpDir, TMP: captureTmpDir }),
    });

    const leftover = (await readdir(captureTmpDir)).filter((name) => name.startsWith('check-run-'));
    expect(leftover, leftover.join(', ')).toEqual([]);
  });
});

describe('temp capture files do not leak after an ordinary failing run', () => {
  it('leaves no check-run capture temp file behind after a normal failing run', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const captureTmpDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-capture-'));
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

    await runCheckRun(
      ['--name', 'unit', '--', ...runnerCommand(runnerPath, { lines: ['boom'], exitCode: 1 })],
      {
        cwd,
        env: hermeticEnv({
          RIG_RUN_DIR: runDir,
          TMPDIR: captureTmpDir,
          TEMP: captureTmpDir,
          TMP: captureTmpDir,
        }),
      },
    );

    const leftover = (await readdir(captureTmpDir)).filter((name) => name.startsWith('check-run-'));
    expect(leftover, leftover.join(', ')).toEqual([]);
  });
});

// --- Windows .cmd shims: no shell interpolation of an argument --------------
//
// RP-290 review round 1 — a `.cmd`/`.bat` command on Windows is spawned by
// Node through `cmd.exe` even without `shell: true`; an argument containing a
// shell metacharacter (`&`) has to survive as ONE literal argument rather
// than being read as a second command. This can only be measured on Windows
// itself — `onlyOnWindows()` is the named, reason-carrying skip
// `platform-skips.test.ts` requires in place of a bare platform check.

describe('Windows .cmd shims are run without shell interpolation of the argument', () => {
  it('passes an argument containing a space and & through a .cmd shim literally, and exits with its code', async (ctx) => {
    skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const cmdPath = path.join(cwd, 'fake.cmd');
    await writeFile(cmdPath, '@echo off\r\necho %1\r\nexit /b 3\r\n');
    const weirdArg = 'a b&c';

    const result = await runCheckRun(['--name', 'cmdshim', '--', cmdPath, weirdArg], {
      cwd,
      env: hermeticEnv({ RIG_RUN_DIR: runDir }),
    });

    expect(result.code).toBe(3);
    expect(result.stdout).toContain(weirdArg);
    // Nothing after the `&` ran as a second command (e.g. `c` interpreted as
    // its own command line) — cmd.exe's own "not recognized" message is the
    // tell if the argument leaked out of its quoting.
    expect(result.stdout).not.toMatch(/is not recognized as an internal or external command/i);

    const record = await latestCheckResult(runDir);
    expect(record!.data.outcome).toBe('fail');
    expect(record!.data.exitCode).toBe(3);
  });
});

// --- Windows .cmd shims: a `%*`-forwarding shim, for the two suites below --
//
// A single fixture shape backs both suites: `fwd.cmd` (a `.cmd` shim that
// forwards its own argv verbatim, via `%*`, to a Node script) plus `argv.js`
// (a Node script that writes `JSON.stringify(process.argv.slice(2))` to a
// FIXED path baked into its own source at fixture-creation time — never
// passed as one of the forwarded arguments, since the whole point of `%*` is
// that check-run's own argument is the only thing that reaches it). Building
// this once here, rather than duplicating fake.cmd's shape, is what lets the
// refusal suite below assert "argv.js never ran" simply by asserting the
// marker its OWN `marker.cmd` writes never appears, with nothing about the
// fixture itself in question.

/** A `.cmd` shim that forwards every argument it receives, verbatim, to `argvJsPath` via `%*`. */
const fwdCmdSource = (argvJsPath: string): string =>
  `@echo off\r\n"${process.execPath}" "${argvJsPath}" %*\r\n`;

/** Writes its own forwarded argv to `argvJsonPath` (baked in, never one of the forwarded args) and exits 3. */
const argvJsSource = (argvJsonPath: string): string => `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvJsonPath)}, JSON.stringify(process.argv.slice(2)));
process.exit(3);
`;

/** A `.cmd` that writes `pwned.txt` next to itself — the tell that an injected argument ran as a second command. */
const MARKER_CMD_SOURCE = '@echo off\r\necho pwned> "%~dp0pwned.txt"\r\n';

// vitest 5's `it.each` never passes a `TestContext` to the row callback
// (measured against this suite's own vitest — array-of-arrays and
// array-of-scalars rows alike leave the trailing param `undefined`), so the
// `ctx.skip(reason)` shape `skipUnless` needs is unavailable inside `.each`.
// Each case below is therefore its own named `it(...)`, matching the shape
// `skipUnless` is used in everywhere else in this file, rather than a
// parametrised table.

/** Runs one "refuses this argument" case; shared by every case in the describe block below. */
const expectCmdRefusal = async (
  ctx: Parameters<typeof skipUnless>[0],
  weirdArgFor: (marker: string) => string,
): Promise<void> => {
  skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

  const cwd = await freshCwd();
  const runDir = await freshRunDir();
  const argvJsonPath = path.join(cwd, 'argv.json');
  const argvJsPath = await writeFixture(cwd, 'argv.js', argvJsSource(argvJsonPath));
  const fwdPath = await writeFixture(cwd, 'fwd.cmd', fwdCmdSource(argvJsPath));
  const markerPath = await writeFixture(cwd, 'marker.cmd', MARKER_CMD_SOURCE);
  const pwnedPath = path.join(cwd, 'pwned.txt');
  const weirdArg = weirdArgFor(markerPath);

  const result = await runCheckRun(['--name', 'cmdshim-refuse', '--', fwdPath, weirdArg], {
    cwd,
    env: hermeticEnv({ RIG_RUN_DIR: runDir }),
  });

  expect(result.code, result.out).not.toBe(0);

  let pwnedExists = true;
  try {
    await readFile(pwnedPath);
  } catch {
    pwnedExists = false;
  }
  expect(pwnedExists, 'marker.cmd ran — the injected argument was not refused').toBe(false);

  let argvJsonExists = true;
  try {
    await readFile(argvJsonPath);
  } catch {
    argvJsonExists = false;
  }
  expect(
    argvJsonExists,
    'argv.js ran — check-run spawned cmd.exe instead of refusing the argument first',
  ).toBe(false);

  const cmdLines = result.stderr.split('\n').filter((line) => /cmd\.exe/i.test(line));
  expect(cmdLines, result.out).toHaveLength(1);

  const record = await latestCheckResult(runDir);
  expect(record, 'no check-result event was recorded').toBeDefined();
  expect(record!.data.outcome).toBe('spawn-error');
  expect(record!.data.failedTests).toEqual([]);
  expect(record!.data).not.toHaveProperty('tail');
};

describe('a cmd.exe-routed argument containing a double quote, CR or LF is refused before spawning (RP-290 round 2)', () => {
  // RP-290 review round 2 — round 1's `escapeCmdArgument` single-pass
  // caret-escape handles ordinary shell metacharacters, but an EMBEDDED
  // double quote (or a raw CR/LF, which cmd.exe treats as a command
  // separator no quoting survives) is exactly the shape a cmd.exe command
  // line cannot be made unconditionally safe against by escaping alone. The
  // design decision this suite pins: check-run refuses such an argument
  // BEFORE ever spawning cmd.exe, rather than trusting the escape to hold —
  // exits non-zero, prints exactly one stderr line naming cmd.exe, and
  // journals outcome 'spawn-error' (never 'fail') with no `tail`, the same
  // "nothing ran" shape the missing-command spawn-error case already uses.
  it('refuses `x"&<marker.cmd>` without ever running marker.cmd', async (ctx) => {
    await expectCmdRefusal(ctx, (marker) => `x"&${marker}`);
  });

  it('refuses `a"|<marker.cmd>` without ever running marker.cmd', async (ctx) => {
    await expectCmdRefusal(ctx, (marker) => `a"|${marker}`);
  });

  it('refuses `x"&<marker.cmd>&"y` without ever running marker.cmd', async (ctx) => {
    await expectCmdRefusal(ctx, (marker) => `x"&${marker}&"y`);
  });
});

/** Runs one "arrives literally" case; shared by every case in the describe block below. */
const expectLiteralPassthrough = async (
  ctx: Parameters<typeof skipUnless>[0],
  arg: string,
): Promise<void> => {
  skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

  const cwd = await freshCwd();
  const runDir = await freshRunDir();
  const argvJsonPath = path.join(cwd, 'argv.json');
  const argvJsPath = await writeFixture(cwd, 'argv.js', argvJsSource(argvJsonPath));
  const fwdPath = await writeFixture(cwd, 'fwd.cmd', fwdCmdSource(argvJsPath));

  const result = await runCheckRun(['--name', 'cmdshim-literal', '--', fwdPath, arg], {
    cwd,
    env: hermeticEnv({ RIG_RUN_DIR: runDir }),
  });

  expect(result.code, result.out).toBe(3);
  const argvJson = JSON.parse(await readFile(argvJsonPath, 'utf8')) as string[];
  expect(argvJson).toEqual([arg]);
};

describe('a cmd.exe-routed argument with no quote/CR/LF still arrives literally through the %* shim', () => {
  // The refusal above must not become a blanket refusal of every cmd.exe
  // metacharacter — ordinary shell-metacharacter-shaped arguments (the ones
  // round 1's escaping already targets) still have to reach the child
  // UNCHANGED, including an argument that is the empty string.
  it('passes `a b&c` through unchanged, and the exit code still passes through', async (ctx) => {
    await expectLiteralPassthrough(ctx, 'a b&c');
  });

  it('passes `%PATH%` through unchanged, and the exit code still passes through', async (ctx) => {
    await expectLiteralPassthrough(ctx, '%PATH%');
  });

  it('passes `!PATH!` through unchanged, and the exit code still passes through', async (ctx) => {
    await expectLiteralPassthrough(ctx, '!PATH!');
  });

  it('passes `^caret` through unchanged, and the exit code still passes through', async (ctx) => {
    await expectLiteralPassthrough(ctx, '^caret');
  });

  it('passes a trailing backslash through unchanged, and the exit code still passes through', async (ctx) => {
    await expectLiteralPassthrough(ctx, 'trail\\');
  });

  it('passes the empty string through unchanged, and the exit code still passes through', async (ctx) => {
    await expectLiteralPassthrough(ctx, '');
  });
});

// --- Windows .cmd shims: the batch file's own resolved PATH has a space -----
//
// code-reviewer, reproduced on win32 (RP-290) — `escapeCmdArgument` wraps the
// batch file's own PATH in quotes and then CARET-ESCAPES those quotes
// (`^"…^"`) rather than leaving them as real cmd.exe quote delimiters. A
// caret-escaped quote does not suppress cmd.exe's own whitespace
// word-splitting, so a resolved `.cmd`/`.bat` PATH containing a SPACE (e.g.
// `C:\Program Files\nodejs\npm.cmd`) is split into two command-line tokens at
// that space, and cmd.exe reports the first fragment "is not recognized as an
// internal or external command" — the checked command never runs, and the run
// is journalled `outcome: 'fail'` regardless. This is a defect distinct from
// the metacharacter escaping above: a bare space is not one of
// `CMD_META_CHARS`, so no amount of caret-escaping that set touches it. Two
// cases exercise the same defect through the two ways `resolveBatchFile`
// arrives at a spaced path: `command[0]` supplied already-absolute, and
// `command[0]` supplied bare and resolved through a PATH entry that itself
// contains a space.

describe('a cmd.exe-routed batch file whose own resolved PATH contains a space', () => {
  /**
   * Writes its own forwarded argv to `argvJsonPath` and exits 0 — unlike
   * `argvJsSource` above (which exits 3, the marker for "the wrapped program
   * ran"), a CLEAN exit is needed here so the journalled `outcome` is
   * `'pass'`: the assertion this pair of tests makes is that the run reaches
   * the wrapped program at all, and `'pass'` is the only outcome that cannot
   * also be produced by cmd.exe's own "not recognized" failure.
   */
  const argvJsExitZeroSource = (argvJsonPath: string): string => `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvJsonPath)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`;

  const SPACE_ARGS = ['a b&c', '%PATH%'];

  it('runs the shim by its ABSOLUTE path when that path contains a space', async (ctx) => {
    skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

    const parentDir = await freshCwd();
    const spacedDir = path.join(parentDir, 'check run space');
    await mkdir(spacedDir, { recursive: true });
    const runDir = await freshRunDir();
    const argvJsonPath = path.join(spacedDir, 'argv.json');
    const argvJsPath = await writeFixture(spacedDir, 'argv.js', argvJsExitZeroSource(argvJsonPath));
    const fwdPath = await writeFixture(spacedDir, 'fwd.cmd', fwdCmdSource(argvJsPath));

    const result = await runCheckRun(
      ['--name', 'cmdshim-space-abs', '--', fwdPath, ...SPACE_ARGS],
      { cwd: parentDir, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    expect(result.code, result.out).toBe(0);
    const argvJson = JSON.parse(await readFile(argvJsonPath, 'utf8')) as string[];
    expect(argvJson).toEqual(SPACE_ARGS);

    const record = await latestCheckResult(runDir);
    expect(record!.data.outcome).toBe('pass');
  });

  it('runs the shim by its BARE NAME, resolved through a PATH entry that contains a space', async (ctx) => {
    skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

    const parentDir = await freshCwd();
    const spacedDir = path.join(parentDir, 'check run space');
    await mkdir(spacedDir, { recursive: true });
    const runDir = await freshRunDir();
    const argvJsonPath = path.join(spacedDir, 'argv.json');
    const argvJsPath = await writeFixture(spacedDir, 'argv.js', argvJsExitZeroSource(argvJsonPath));
    await writeFixture(spacedDir, 'fwd.cmd', fwdCmdSource(argvJsPath));

    const env = hermeticEnv({ RIG_RUN_DIR: runDir });
    const existingPath = env.PATH ?? env.Path ?? env.path ?? '';
    delete env.PATH;
    delete env.Path;
    delete env.path;
    env.PATH = `${spacedDir}${path.delimiter}${existingPath}`;

    const result = await runCheckRun(
      ['--name', 'cmdshim-space-bare', '--', 'fwd.cmd', ...SPACE_ARGS],
      { cwd: parentDir, env },
    );

    expect(result.code, result.out).toBe(0);
    const argvJson = JSON.parse(await readFile(argvJsonPath, 'utf8')) as string[];
    expect(argvJson).toEqual(SPACE_ARGS);

    const record = await latestCheckResult(runDir);
    expect(record!.data.outcome).toBe('pass');
  });
});

// --- Windows .cmd shims: a cmd token separator inside the batch path itself -
//
// RP-290 (security-scanner, win32, 11bcbbe) — on the cmd.exe route the BATCH
// FILE PATH TOKEN itself (not one of the checked command's own ARGUMENTS,
// which the suites above already cover) is split by cmd.exe at `,` `;` `=`
// and Unicode whitespace (e.g. U+00A0) exactly as ordinary
// argument-separating whitespace. A directory name containing one of these
// characters resolves to a truncated first token that a planted sibling
// `tools.cmd` can satisfy instead of the file actually named — and the run
// is journalled `pass` even though the named file never ran. Demonstrated:
// an absolute `<dir>\tools,v2\lint.cmd` ran a planted `<dir>\tools.cmd`, and
// a relative `echo;x\lint.cmd` ran cmd's own builtin echo.

/** Writes `marker.cmd`-shaped output ("target") to a FIXED, baked-in absolute path and exits 0. */
const LINT_CMD_SOURCE = (markerPath: string): string =>
  `@echo off\r\necho target> "${markerPath}"\r\nexit /b 0\r\n`;

/** The planted sibling `tools.cmd` a cmd.exe token split could run instead of the named file. */
const DECOY_CMD_SOURCE = (markerPath: string): string =>
  `@echo off\r\necho decoy> "${markerPath}"\r\nexit /b 0\r\n`;

// The fourth separator category is Unicode whitespace, not the ordinary
// ASCII space (0x20) — an ASCII space is already caret-escaped by
// `CMD_PATH_META_CHARS` (`escapeCmdBatchPath`'s own comment, "a cmd.exe-routed
// batch file whose own resolved PATH contains a space"), so a directory name
// built from a plain space does not reproduce this defect: verified directly
// against 11bcbbe (`tools v2` absolute: target ran, decoy did not, outcome
// 'pass' — already correct). U+00A0 (NO-BREAK SPACE) is not in that
// character class and reproduces the same decoy-execution defect the comma/
// semicolon/equals cases do — verified the same way (`tools<U+00A0>v2`
// absolute: the decoy ran, journalled 'pass').
const NBSP_DIR_NAME = `tools${String.fromCodePoint(0xa0)}v2`;

/**
 * Runs one "only the named lint.cmd ran" case for `dirName`, invoking it
 * either by its ABSOLUTE path or by a RELATIVE path with `cwd` set to the
 * shared parent — the two ways `resolveBatchFile`/the cmd.exe command line
 * arrives at the same directory token.
 */
const expectOnlyTargetRuns = async (
  ctx: Parameters<typeof skipUnless>[0],
  dirName: string,
  invoke: 'absolute' | 'relative',
): Promise<void> => {
  skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

  const tmp = await freshCwd();
  const runDir = await freshRunDir();
  const targetDir = path.join(tmp, dirName);
  await mkdir(targetDir, { recursive: true });
  const targetRanPath = path.join(tmp, 'target-ran');
  const decoyRanPath = path.join(tmp, 'decoy-ran');
  await writeFixture(targetDir, 'lint.cmd', LINT_CMD_SOURCE(targetRanPath));
  await writeFixture(tmp, 'tools.cmd', DECOY_CMD_SOURCE(decoyRanPath));

  const lintPath =
    invoke === 'absolute' ? path.join(targetDir, 'lint.cmd') : path.join(dirName, 'lint.cmd');

  const result = await runCheckRun(['--name', 'lint-token-sep', '--', lintPath], {
    cwd: tmp,
    env: hermeticEnv({ RIG_RUN_DIR: runDir }),
  });

  let targetRan = true;
  try {
    await readFile(targetRanPath);
  } catch {
    targetRan = false;
  }
  expect(targetRan, 'lint.cmd never ran — the named file was not the one invoked').toBe(true);

  let decoyRan = true;
  try {
    await readFile(decoyRanPath);
  } catch {
    decoyRan = false;
  }
  expect(
    decoyRan,
    'the decoy tools.cmd ran instead of the named lint.cmd — the path token was split at a separator',
  ).toBe(false);

  expect(result.code, result.out).toBe(0);

  const record = await latestCheckResult(runDir);
  expect(record!.data.outcome).toBe('pass');
};

describe('a cmd.exe-routed batch path containing a cmd token separator runs only the named file', () => {
  it('runs only lint.cmd, not decoy tools.cmd, by its ABSOLUTE path under "tools,v2"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tools,v2', 'absolute');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its RELATIVE path under "tools,v2"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tools,v2', 'relative');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its ABSOLUTE path under "tools;v2"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tools;v2', 'absolute');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its RELATIVE path under "tools;v2"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tools;v2', 'relative');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its ABSOLUTE path under "tools=v2"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tools=v2', 'absolute');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its RELATIVE path under "tools=v2"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tools=v2', 'relative');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its ABSOLUTE path under a U+00A0 (NBSP) separator', async (ctx) => {
    await expectOnlyTargetRuns(ctx, NBSP_DIR_NAME, 'absolute');
  });

  it('runs only lint.cmd, not decoy tools.cmd, by its RELATIVE path under a U+00A0 (NBSP) separator', async (ctx) => {
    await expectOnlyTargetRuns(ctx, NBSP_DIR_NAME, 'relative');
  });
});

// --- Windows .cmd shims: an allowlist-refused character in the batch path ---
//
// security-scanner, reproduced on win32 at 585465a (RP-290) — U+180E
// (MONGOLIAN VOWEL SEPARATOR) is a cmd.exe/`iswspace` token separator but is
// NOT matched by JS `\s` (it lost its Unicode whitespace property in Unicode
// 6.3, and the credential/path scanning in this codebase is JS-regex-based),
// so a batch path under `tools<U+180E>v2` split at that character exactly the
// way the comma/semicolon/equals/NBSP cases above already do, and the planted
// sibling `tools.cmd` ran in its place while the run was still journalled
// `pass`. Chasing this one character with another entry in a deny-list is the
// same defect shape as every case above it, so the fix moves to an ALLOWLIST
// on the cmd.exe batch-path route instead: every character of the resolved
// path must be printable ASCII, a Unicode letter/mark/number (`\p{L}\p{M}\p{N}`),
// JS `\s`, or U+0085 (NEL) — anything else is refused BEFORE check-run ever
// spawns cmd.exe, with outcome `spawn-error` (never `pass` or `fail`), no
// `tail`, and neither the named file nor any decoy sibling ever runs. U+200B
// (ZERO WIDTH SPACE, also Cf and also outside JS `\s`) is included below
// specifically because it is not the character the defect was demonstrated
// with — an allowlist refuses it on the same general ground, where a patch
// aimed only at U+180E would not.
//
// Special characters are built with `String.fromCodePoint` in the test source
// itself (never as a literal invisible character), matching this file's own
// `NBSP_DIR_NAME` convention just above and avoiding an eslint
// `no-irregular-whitespace` violation.

const U180E_DIR_NAME = `tools${String.fromCodePoint(0x180e)}v2`;
const U200B_DIR_NAME = `tools${String.fromCodePoint(0x200b)}v2`;

/**
 * Runs one "refused before spawning" case for `dirName` on the cmd.exe
 * batch-path route: builds the same target/decoy fixture pair
 * `expectOnlyTargetRuns` uses, but asserts the ALLOWLIST refusal shape
 * instead — neither the named `lint.cmd` NOR the decoy `tools.cmd` ever
 * runs, check-run exits non-zero, prints exactly one stderr line naming
 * cmd.exe, and the run is journalled `spawn-error` (never `pass` or `fail`)
 * with no `tail` — the same "nothing ran" shape the missing-command and
 * cmd-argument-refusal spawn-error cases already use.
 */
const expectBatchPathRefused = async (
  ctx: Parameters<typeof skipUnless>[0],
  dirName: string,
  invoke: 'absolute' | 'relative',
): Promise<void> => {
  skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

  const tmp = await freshCwd();
  const runDir = await freshRunDir();
  const targetDir = path.join(tmp, dirName);
  await mkdir(targetDir, { recursive: true });
  const targetRanPath = path.join(tmp, 'target-ran');
  const decoyRanPath = path.join(tmp, 'decoy-ran');
  await writeFixture(targetDir, 'lint.cmd', LINT_CMD_SOURCE(targetRanPath));
  await writeFixture(tmp, 'tools.cmd', DECOY_CMD_SOURCE(decoyRanPath));

  const lintPath =
    invoke === 'absolute' ? path.join(targetDir, 'lint.cmd') : path.join(dirName, 'lint.cmd');

  const result = await runCheckRun(['--name', 'lint-path-refuse', '--', lintPath], {
    cwd: tmp,
    env: hermeticEnv({ RIG_RUN_DIR: runDir }),
  });

  expect(result.code, result.out).not.toBe(0);

  let targetRan = true;
  try {
    await readFile(targetRanPath);
  } catch {
    targetRan = false;
  }
  expect(targetRan, 'lint.cmd ran — the unsafe path was not refused before spawning').toBe(false);

  let decoyRan = true;
  try {
    await readFile(decoyRanPath);
  } catch {
    decoyRan = false;
  }
  expect(
    decoyRan,
    'the decoy tools.cmd ran — the unsafe path was not refused before spawning',
  ).toBe(false);

  const cmdLines = result.stderr.split('\n').filter((line) => /cmd\.exe/i.test(line));
  expect(cmdLines, result.out).toHaveLength(1);

  const record = await latestCheckResult(runDir);
  expect(record, 'no check-result event was recorded').toBeDefined();
  expect(record!.data.outcome).toBe('spawn-error');
  expect(record!.data.failedTests).toEqual([]);
  expect(record!.data).not.toHaveProperty('tail');
};

describe('a cmd.exe-routed batch path containing a character outside the allowlist is refused before spawning', () => {
  it('refuses the ABSOLUTE path under a U+180E (MONGOLIAN VOWEL SEPARATOR) character, without running lint.cmd or the decoy', async (ctx) => {
    await expectBatchPathRefused(ctx, U180E_DIR_NAME, 'absolute');
  });

  it('refuses the RELATIVE path under a U+180E (MONGOLIAN VOWEL SEPARATOR) character, without running lint.cmd or the decoy', async (ctx) => {
    await expectBatchPathRefused(ctx, U180E_DIR_NAME, 'relative');
  });

  it('refuses the ABSOLUTE path under a U+200B (ZERO WIDTH SPACE) character, without running lint.cmd or the decoy', async (ctx) => {
    await expectBatchPathRefused(ctx, U200B_DIR_NAME, 'absolute');
  });
});

describe('a cmd.exe-routed batch path containing ordinary non-English letters is not refused by the allowlist', () => {
  // The allowlist above must not become a blanket refusal of every non-ASCII
  // character — an accented Latin letter and Cyrillic letters are `\p{L}`
  // and must still reach the named file, exactly as the plain-ASCII cases in
  // "a cmd.exe-routed batch path containing a cmd token separator" do.
  it('runs only lint.cmd, not decoy tools.cmd, by its ABSOLUTE path under "tëst-дир"', async (ctx) => {
    await expectOnlyTargetRuns(ctx, 'tëst-дир', 'absolute');
  });
});

// --- a PEM private-key block spans multiple lines ----------------------------
//
// RP-290 review round 1 — `findSecretValues` (and the `private-key-block`
// pattern it carries) is applied PER LINE, and only the BEGIN line matches
// that pattern's shape. Today's per-line redaction therefore replaces only
// the BEGIN line with `[redacted]` and lets the base64 KEY BODY and the END
// line — the actual key material — straight through to both the tail and the
// log file on disk. check-run needs to track "inside an unterminated PEM
// block" across lines and redact the whole span, the same whole-unit rule
// `continuation.mjs` already applies to a single field (see that module's
// header, "Limits").

describe('a PEM private-key block spans multiple lines and must be redacted as a whole', () => {
  const PEM_BODY_LINES = [
    'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN',
    'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN',
    'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLzz',
  ];
  const PEM_END = '-----END RSA PRIVATE KEY-----';

  it('redacts the body and END line of a terminated PEM block, while a line after END survives', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const afterLine = 'ordinary text after the key block';

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [pemHeader(), ...PEM_BODY_LINES, PEM_END, afterLine],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
    const tail = record!.data.tail ?? '';

    for (const bodyLine of PEM_BODY_LINES) {
      expect(logContent, 'key body leaked into the log').not.toContain(bodyLine);
      expect(tail, 'key body leaked into the tail').not.toContain(bodyLine);
    }
    expect(logContent, 'END line leaked into the log').not.toContain(PEM_END);
    expect(tail, 'END line leaked into the tail').not.toContain(PEM_END);

    expect(logContent, 'text after END did not survive in the log').toContain(afterLine);
    expect(tail, 'text after END did not survive in the tail').toContain(afterLine);
  });

  it('redacts everything after an UNTERMINATED BEGIN block, to the end of the output', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [pemHeader(), ...PEM_BODY_LINES],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
    for (const bodyLine of PEM_BODY_LINES) {
      expect(logContent, 'key body leaked into the log with no END line at all').not.toContain(
        bodyLine,
      );
    }
  });
});

// --- a PEM header sitting at the very end of an over-length line ------------
//
// RP-290 review round 2 — the PEM state machine reads the ALREADY-PROCESSED
// line: `LINE_MAX_BYTES` (64 KiB) truncates a still-pending line to
// `[redacted: line over 65536 bytes]` BEFORE the PEM header check ever runs
// over it, ahead of and independent from the PEM/credential logic per the
// module header's "Bounds". A header sitting at the very END of a line that
// was already over that cap therefore never gets seen — `inPemBlock` never
// arms — and the body/END lines that follow go through completely
// unprotected. Built INSIDE the child (never passed through argv) for the
// same reason `LONG_LINE_RUNNER_SOURCE` is — see that fixture's own comment.

/** One line of `prefixBytes` 'x' immediately followed by `header` (no newline between them), then each of `afterLines` as its own line. */
const PEM_AT_LINE_END_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const prefixBytes = Number(config.prefixBytes ?? 0);
process.stdout.write('x'.repeat(prefixBytes) + config.header + '\\n');
for (const line of config.afterLines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

describe('a PEM header sitting at the very end of a line already over the 64 KiB line cap', () => {
  const BODY_LINES = [
    'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN',
    'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN',
  ];
  const END_LINE = '-----END RSA PRIVATE KEY-----';

  it(
    'still redacts the body and END line that follow it, while a line after END survives',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-at-line-end-runner.mjs',
        PEM_AT_LINE_END_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            prefixBytes: 70 * 1024,
            header: pemHeader(),
            afterLines: [...BODY_LINES, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      for (const bodyLine of BODY_LINES) {
        expect(logContent, 'key body leaked into the log').not.toContain(bodyLine);
        expect(tail, 'key body leaked into the tail').not.toContain(bodyLine);
      }
      expect(logContent, 'END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'END line leaked into the tail').not.toContain(END_LINE);

      expect(logContent, 'text after END did not survive in the log').toContain('after-ok');
      expect(tail, 'text after END did not survive in the tail').toContain('after-ok');
    },
  );
});

// --- a PEM block whose BEGIN and END sit on the SAME line --------------------
//
// RP-290 review round 2 — the per-line state machine only checks for the END
// marker INSIDE the `if (inPemBlock)` branch; a line whose BEGIN and END both
// match arrives with `inPemBlock` still false, so it takes the `else if
// (PRIVATE_KEY_HEADER_PATTERN...)` branch instead, which arms `inPemBlock`
// but never checks for END on that same line. The block never closes —
// every line from here to the end of the stream, including the failing
// test's own identity line, is swallowed as "still inside the key".

describe('a PEM block whose BEGIN and END markers sit on the SAME line', () => {
  it('redacts the one-line key, and does not swallow the FAIL identity on the line that follows it', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const oneLineKey = JSON.stringify(`${pemHeader()}\nAAAA\n-----END RSA PRIVATE KEY-----`);

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [oneLineKey, ' FAIL  test/z.test.ts > s > t'],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

    expect(logContent, 'the one-line key leaked into the log').not.toContain(oneLineKey);
    expect(
      record!.data.failedTests,
      'the FAIL identity on the line after the one-line key was swallowed',
    ).toContain('test/z.test.ts > s > t');
  });
});

// --- PEM marker ordering: END followed by a NEW BEGIN on the SAME line ------
//
// RP-295 (RP-290 review follow-up, item A) — the `if (inPemBlock)` branch
// only ever checks for an END marker and, if found, unconditionally
// disarms: `if (PRIVATE_KEY_END_PATTERN.test(relativized)) inPemBlock =
// false;`. A line that closes one key AND opens a second on the SAME line
// (two keys concatenated with no newline between the first END and the
// second BEGIN) is misread as "block closed", and the second key's own body
// — on the lines that follow — is never redacted. The rule this pins:
// armed iff the LAST BEGIN on the line comes after the LAST END.

describe('a line carries END followed by a NEW BEGIN — the block must stay armed for what follows', () => {
  it('keeps the block armed for the second key body when END and a new BEGIN sit on the SAME line', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const firstKeyBody = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
    const secondKeyBody = 'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN';
    const pemEnd = '-----END RSA PRIVATE KEY-----';

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [
            pemHeader(),
            firstKeyBody,
            `${pemEnd} ${pemHeader()}`,
            secondKeyBody,
            pemEnd,
            'after-ok',
          ],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

    expect(
      logContent,
      'the second key body leaked — the block was wrongly disarmed by the END on the same line as the new BEGIN',
    ).not.toContain(secondKeyBody);
    expect(logContent, 'text after the final END did not survive').toContain('after-ok');
  });
});

// --- PEM marker ordering: a BEGIN followed by >256 chars on an over-length line
//
// RP-295 (RP-290 review follow-up, item A, second half) — the `overLimit`
// branch only ever inspects `meta.tail`, the last `OVERFLOW_TAIL_CHARS`
// (256) raw characters of the CURRENT pending line. A BEGIN header sitting
// EARLY in an over-length (> 64 KiB) line, followed by more than 256
// characters of further content still on that SAME line before it closes,
// is pushed entirely out of that rolling window by the time the line
// finally closes — `tail` holds only trailing filler, no header — so
// `inPemBlock` never arms and the key's body on the lines that follow goes
// out completely unredacted.

const PEM_HEADER_THEN_OVERFLOW_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
process.stdout.write(config.header + 'z'.repeat(Number(config.suffixBytes ?? 0)) + '\\n');
for (const line of config.afterLines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

describe('a BEGIN header followed by more than 256 characters on the SAME over-length line', () => {
  it(
    'still arms the block, even though the small rolling tail no longer contains the header once the line closes',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'header-then-overflow-runner.mjs',
        PEM_HEADER_THEN_OVERFLOW_RUNNER_SOURCE,
      );
      const bodyLine = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
      const endLine = '-----END RSA PRIVATE KEY-----';

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            header: pemHeader(),
            suffixBytes: 70 * 1024,
            afterLines: [bodyLine, endLine, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        logContent,
        'the key body leaked — a BEGIN header more than 256 characters from the end of an over-length line never armed the block',
      ).not.toContain(bodyLine);
      expect(logContent, 'the END line leaked').not.toContain(endLine);
      expect(logContent, 'text after END did not survive').toContain('after-ok');
    },
  );
});

// --- a BEGIN header split across the 64 KiB read-CHUNK boundary --------------
//
// RP-295 gate round 2 (reviewer, reproduced on head a861085) — `appendSegment`
// (above `makeLineFeeder`) matches `PRIVATE_KEY_HEADER_PATTERN`/
// `PRIVATE_KEY_END_PATTERN` against `tail + segment` as each chunk streams in
// from `passThroughAndProcess`'s `createReadStream`, whose default
// `highWaterMark` is 64 KiB (65536 bytes) — the exact byte count this module
// also uses for `LINE_MAX_BYTES` — and records whichever marker's LAST match
// wins as this line's `lastLineMarker`. A BEGIN header whose own bytes
// straddle that on-disk read boundary is split into two segments, NEITHER of
// which contains the whole header shape on its own; this pins that
// `lastLineMarker` still comes back `'begin'` once both segments have been
// fed — independent of, and in addition to, the >256-char-tail gap the "more
// than 256 characters" describe above already covers (there, the header is
// intact within ONE segment; here, the header itself is cut in half). 65526
// filler bytes ahead of the header lands the chunk split exactly 10 bytes
// into the 31-byte header text, and 2000 filler bytes after it push the
// header out of the small rolling tail window too — both gaps this
// tail-carrying design closes together.

const PEM_STRADDLE_CHUNK_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
process.stdout.write(
  'z'.repeat(Number(config.prefixBytes ?? 0)) +
    config.header +
    'z'.repeat(Number(config.suffixBytes ?? 0)) +
    '\\n',
);
for (const line of config.afterLines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

describe('a BEGIN header whose own bytes straddle the 64 KiB read-chunk boundary', () => {
  it(
    'still arms the block, even though neither disk-read chunk contains the whole header on its own',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-straddle-chunk-runner.mjs',
        PEM_STRADDLE_CHUNK_RUNNER_SOURCE,
      );
      const bodyLine = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
      const endLine = '-----END RSA PRIVATE KEY-----';

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            prefixBytes: 65526,
            header: pemHeader(),
            suffixBytes: 2000,
            afterLines: [bodyLine, endLine, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        logContent,
        'the key body leaked — a BEGIN header split across the 64 KiB read-chunk boundary never armed the block',
      ).not.toContain(bodyLine);
      expect(logContent, 'the END line leaked').not.toContain(endLine);
      expect(logContent, 'text after END did not survive').toContain('after-ok');
    },
  );
});

// --- a BEGIN header carrying an embedded ANSI code ---------------------------
//
// RP-295 gate round 2 (reviewer, reproduced on head a861085) — `appendSegment`
// strips ANSI escape codes from `tail + segment` (`stripAnsi`, ahead of both
// `lastMatchIndex` calls) before ever matching `PRIVATE_KEY_HEADER_PATTERN`
// against it — this pins that an ANSI escape code embedded inside the header
// itself — early in an over-length line, more than 256 characters from its
// end, so the small rolling tail cannot see it either — still lets
// `lastLineMarker` come back `'begin'` once the escape is stripped, exactly
// the shape `findSecretValues` would flag.

describe('a BEGIN header carrying an embedded ANSI code, followed by more than 256 characters on the SAME over-length line', () => {
  it(
    'still arms the block — the header shape must be checked after stripping ANSI, not on the raw segment',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'header-ansi-then-overflow-runner.mjs',
        PEM_HEADER_THEN_OVERFLOW_RUNNER_SOURCE,
      );
      const bodyLine = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
      const endLine = '-----END RSA PRIVATE KEY-----';
      // 'RSA ' → 'RSA' + ESC[31m, dropping the trailing space so the ANSI
      // code sits directly between "RSA" and "PRIVATE" — the shape the
      // reviewer named.
      const headerWithAnsi = pemHeader().replace('RSA ', 'RSA\u001b[31m');

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            header: headerWithAnsi,
            suffixBytes: 70 * 1024,
            afterLines: [bodyLine, endLine, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        logContent,
        'the key body leaked — an ANSI code embedded inside the BEGIN header defeated the raw (unstripped) per-segment header scan',
      ).not.toContain(bodyLine);
      expect(logContent, 'the END line leaked').not.toContain(endLine);
      expect(logContent, 'text after END did not survive').toContain('after-ok');
    },
  );
});

// --- a complete BEGIN..END pair sits early inside one over-limit line -------
//
// RP-295 gate round 2 (reviewer, reproduced on head a861085) — `runCheck`'s
// `makeProcessLine` arms `inPemBlock` from `meta.lastLineMarker === 'begin'`
// and disarms it from `'end'`, one check covering both directions rather than
// only "no marker at all found in the small rolling `tail`". This pins that,
// for a complete key (BEGIN, body, END) sitting early in a single over-limit
// line, followed by enough filler to push BOTH markers out of that tail
// window, `lastLineMarker` still comes back `'end'` — not `'begin'` — for
// this line, because `appendSegment` evaluates the WHOLE incoming segment
// (however large), not only the small rolling `tail`; so `inPemBlock`
// correctly closes rather than staying wrongly armed for every line that
// follows, swallowing a legitimate FAIL identity along with the (imaginary)
// rest of a key that already ended.

const PEM_COMPLETE_THEN_OVERFLOW_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
process.stdout.write(
  config.header + (config.body ?? '') + config.end + 'z'.repeat(Number(config.suffixBytes ?? 0)) + '\\n',
);
for (const line of config.afterLines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

describe('a complete BEGIN..END pair sits early inside a single over-limit line, followed only by filler', () => {
  it(
    'closes the block on that same line, so a normal FAIL line and the line after it are not swallowed',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-complete-then-overflow-runner.mjs',
        PEM_COMPLETE_THEN_OVERFLOW_RUNNER_SOURCE,
      );
      const endLine = '-----END RSA PRIVATE KEY-----';

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            header: pemHeader(),
            end: endLine,
            suffixBytes: 70000,
            afterLines: [' FAIL  test/x.test.ts > suite > case', 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        record!.data.failedTests,
        'the FAIL identity on the line after the over-limit line was swallowed — the complete BEGIN..END pair early in that line never closed the block',
      ).toContain('test/x.test.ts > suite > case');
      expect(logContent, 'text after the FAIL line did not survive').toContain('after-ok');
    },
  );
});

// --- END then a NEW BEGIN, both inside the tail window of an over-limit line
//
// RP-295 gate round 2 (reviewer) — the round-1 fix ("keeps the block armed for
// the second key body when END and a new BEGIN sit on the SAME line", above)
// is exercised only on a NORMAL-length line. The overLimit branch carries the
// same `beginIndex > endIndex` ordering rule over `meta.tail` (see the
// comment above `runCheck`'s `makeProcessLine`), but nothing pins that
// specific branch — reverting it back to "any END unconditionally disarms"
// would not turn any existing test red. This is the over-limit variant of
// that same pin.

const PEM_OVERLIMIT_END_THEN_BEGIN_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
process.stdout.write(
  'z'.repeat(Number(config.prefixBytes ?? 0)) + config.end + ' ' + config.header + '\\n',
);
for (const line of config.afterLines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

describe('a line carries END followed by a NEW BEGIN, both within the tail window of an over-limit line', () => {
  it(
    'keeps the block armed for the second key body — the over-limit branch variant of the same-line END-then-BEGIN rule',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-overlimit-end-then-begin-runner.mjs',
        PEM_OVERLIMIT_END_THEN_BEGIN_RUNNER_SOURCE,
      );
      const pemEnd = '-----END RSA PRIVATE KEY-----';
      const secondKeyBody = 'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN';

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            prefixBytes: 70000,
            end: pemEnd,
            header: pemHeader(),
            afterLines: [secondKeyBody, pemEnd, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        logContent,
        'the second key body leaked — the over-limit branch was wrongly disarmed by the END on the same line as the new BEGIN',
      ).not.toContain(secondKeyBody);
      expect(logContent, 'text after the final END did not survive').toContain('after-ok');
    },
  );
});

// --- a long-padded BEGIN header straddles the read-chunk boundary on a -----
// --- NORMAL-length line (never over the 64 KiB LINE_MAX_BYTES cap) ---------
//
// RP-295 gate round 3 (security-scanner, regression vs base a4d55a8) —
// `appendSegment`'s rolling `tail` is truncated to the last `OVERFLOW_TAIL_CHARS`
// (256) RAW characters at the END of every segment (`tail = (tail +
// segment).slice(-OVERFLOW_TAIL_CHARS)`), REGARDLESS of whether the marker
// match on THIS segment succeeded. A private-key header whose own padding
// (`[A-Z0-9 ]*` between `-----BEGIN ` and `PRIVATE KEY-----`) is longer than
// that 256-character window, and whose bytes straddle a disk-read chunk
// boundary such that MORE than 256 characters of padding land in the FIRST
// segment ahead of the split, has its own `-----BEGIN ` prefix pushed
// entirely out of `tail` before the second segment (carrying the rest of the
// padding and the `PRIVATE KEY-----` literal) ever arrives — the
// reconstructed `tail + segment` for the second segment starts mid-padding,
// with no `-----BEGIN ` literal left for the pattern to match at all, so
// `lastLineMarker` never becomes `'begin'`, `inPemBlock` never arms, and the
// key body on the lines that follow goes out completely unredacted. This is
// independent of every existing straddle/overflow test in this file: those
// use a SHORT, exact-match header (31 bytes, well under the 256-character
// tail window) and/or an OVER-LIMIT line (`LINE_MAX_BYTES`, 64 KiB) whose own
// redaction is unrelated to this bug; here the header itself carries the
// padding, and the LINE as a whole stays well under the 64 KiB per-line cap
// — "still under the line limit", per the blocker's own wording — so the
// `[redacted: line over 65536 bytes]` marker never applies at all.
//
// The boundary this straddles is a FILE-level running byte offset, not a
// per-line one: a filler line, terminated by its own newline (so
// `makeLineFeeder`'s per-line `tail` resets to empty, per `resetLine`),
// accumulates enough prior bytes that the 64 KiB read-chunk boundary falls
// inside the very NEXT (short) line's own header, more than 256 characters
// into the header's own padding.

/** A short filler line, then a header (+ small suffix) on its OWN line, then each of `afterLines` — built INSIDE the child, never passed through argv, so a multi-KB header/filler pair never risks an OS argument-length limit. */
const PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
process.stdout.write('F'.repeat(Number(config.priorLineBytes ?? 0)) + '\\n');
process.stdout.write(config.header + (config.suffix ?? '') + '\\n');
for (const line of config.afterLines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

// The default `highWaterMark` `passThroughAndProcess`'s `createReadStream`
// reads with — the same byte count `LINE_MAX_BYTES` uses.
const READ_CHUNK_BOUNDARY = 64 * 1024;
// Comfortably past `OVERFLOW_TAIL_CHARS` (256): this many of the header's own
// padding characters must land BEFORE the boundary for its `-----BEGIN `
// prefix to be pushed out of the rolling `tail` before the second segment
// (carrying the rest of the padding and `PRIVATE KEY-----`) ever arrives.
const HEADER_BYTES_BEFORE_BOUNDARY = 300;

/**
 * `priorLineBytes` for `PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE` so the
 * header's OWN line starts exactly `HEADER_BYTES_BEFORE_BOUNDARY` bytes
 * before `READ_CHUNK_BOUNDARY` — the header straddles the boundary, while the
 * header's own LINE (header + a short suffix) stays far under the 64 KiB
 * per-line cap, since only the ONE preceding filler line, not this one,
 * carries the bulk of the bytes.
 */
const priorLineBytesForStraddle = (): number => {
  const headerStart = READ_CHUNK_BOUNDARY - HEADER_BYTES_BEFORE_BOUNDARY;
  // the filler line is `'F'.repeat(priorLineBytes) + '\\n'` — priorLineBytes
  // bytes of 'F' plus one newline byte lands the header at `headerStart`.
  return headerStart - 1;
};

describe('a long-padded BEGIN header straddles the 64 KiB read-chunk boundary on a NORMAL-length line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';

  const expectStraddleRedacted = (header: string) => {
    return async () => {
      // Sanity check on the fixture itself, not on check-run.mjs: the header
      // must actually straddle the boundary (part before, part after) for
      // this test to exercise the bug at all.
      expect(
        header.length,
        'the header is not long enough to straddle the boundary',
      ).toBeGreaterThan(HEADER_BYTES_BEFORE_BOUNDARY);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-normal-line-straddle-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForStraddle(),
            header,
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a long-padded BEGIN header straddling the read-chunk ' +
          'boundary on a normal-length line never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(
        logContent,
        'the line after END was swallowed — the log never reached "after-ok"',
      ).toContain('after-ok');
      expect(
        tail,
        'the line after END was swallowed — the tail never reached "after-ok"',
      ).toContain('after-ok');
    };
  };

  it(
    'redacts the body and END line when the header is padded with 400 spaces',
    { timeout: 20_000 },
    expectStraddleRedacted(pemHeader(' '.repeat(400))),
  );

  it(
    'redacts the body and END line when the header is padded with 400 uppercase letters',
    { timeout: 20_000 },
    expectStraddleRedacted(pemHeader('A'.repeat(400))),
  );

  it(
    'redacts the body and END line when the header is padded with ~120 ANSI reset codes (stripped to nothing, but RAW-length long enough to straddle)',
    { timeout: 20_000 },
    expectStraddleRedacted(pemHeader('\u001b[0m'.repeat(120))),
  );
});

// --- an OSC escape sequence sits INSIDE a PEM BEGIN header -------------------
//
// RP-323 (security-scanner battery, shapes s28/s29) — `stripAnsi`
// (`ANSI_PATTERN`, `/\x1b\[[0-9;]*[a-zA-Z]/g`) matches
// only a CSI sequence (`ESC [ … letter`). An OSC sequence — a terminal TITLE
// (`ESC ] 0 ; text BEL`) or HYPERLINK (`ESC ] 8 ; ; url ST`, where ST is
// `ESC \`) — starts with `ESC ]`, not `ESC [`, so `stripAnsi` leaves it
// untouched. Embedded inside a `-----BEGIN … PRIVATE KEY-----` header, its own
// bytes (`\x1b`, `]`, `;`, the terminator) fall outside the
// `private-key-block` pattern's `[A-Z0-9 ]*` padding class, so the header
// fails to match at all: `findSecretValues` on the per-line credential scan
// does not flag it, and `lastMatchIndex` against `PRIVATE_KEY_HEADER_PATTERN`
// (run on `stripAnsi(...)` output) does not
// arm `inPemBlock` either. The block never opens, and every line of key body
// that follows goes out completely unredacted — on a normal-length line
// (this suite) and on an over-limit one (the next suite).

const OSC_TITLE = (text: string): string => `\u001b]0;${text}\u0007`; // ESC ] 0 ; text BEL
const OSC_HYPERLINK = (url: string): string => `\u001b]8;;${url}\u001b\\`; // ESC ] 8 ; ; url ST (ESC \)

/** `pemHeader()` with `osc` spliced between "RSA" and " PRIVATE" — the same
 * insertion point the existing embedded-ANSI-code test above uses. */
const pemHeaderWithOsc = (osc: string): string => pemHeader().replace('RSA ', `RSA${osc} `);

describe('an OSC escape sequence inside a PEM BEGIN header', () => {
  const BODY_LINES = [
    'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN',
    'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN',
  ];
  const END_LINE = '-----END RSA PRIVATE KEY-----';

  const expectOscHeaderRedacted = (header: string) => {
    return async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, {
            lines: [header, ...BODY_LINES, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      for (const bodyLine of BODY_LINES) {
        expect(logContent, 'key body leaked into the log').not.toContain(bodyLine);
        expect(tail, 'key body leaked into the tail').not.toContain(bodyLine);
      }
      expect(logContent, 'END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'text after END did not survive').toContain('after-ok');
    };
  };

  it('still arms the block — OSC title and hyperlink sequences are stripped before the header is matched', async () => {
    await expectOscHeaderRedacted(pemHeaderWithOsc(OSC_TITLE('x')))();
    await expectOscHeaderRedacted(pemHeaderWithOsc(OSC_HYPERLINK('http://example.invalid')))();
  });
});

// --- the same OSC-in-header shape, on an OVER-LIMIT line ---------------------
//
// RP-323 (security-scanner battery, shape s29) — the over-limit branch never
// re-scans the whole line at all; it relies entirely on `makeLineFeeder`'s
// incremental `lastLineMarker`, itself computed from `stripAnsi(tail +
// segment)` — the exact same CSI-only `stripAnsi` as
// above, so the gap is identical, only reached through the chunked/tail path
// rather than the whole-line one.

describe('an OSC escape sequence inside a PEM BEGIN header, on a line already over the 64 KiB cap', () => {
  const BODY_LINES = [
    'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN',
    'OPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN',
  ];
  const END_LINE = '-----END RSA PRIVATE KEY-----';

  const expectOscHeaderRedactedOverLimit = (header: string) => {
    return async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-at-line-end-osc-runner.mjs',
        PEM_AT_LINE_END_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            prefixBytes: 70 * 1024,
            header,
            afterLines: [...BODY_LINES, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      for (const bodyLine of BODY_LINES) {
        expect(logContent, 'key body leaked into the log').not.toContain(bodyLine);
        expect(tail, 'key body leaked into the tail').not.toContain(bodyLine);
      }
      expect(logContent, 'END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'text after END did not survive').toContain('after-ok');
    };
  };

  it(
    'still arms the block for an OSC title sequence embedded in the header',
    { timeout: 20_000 },
    expectOscHeaderRedactedOverLimit(pemHeaderWithOsc(OSC_TITLE('x'))),
  );

  it(
    'still arms the block for an OSC hyperlink sequence embedded in the header',
    { timeout: 20_000 },
    expectOscHeaderRedactedOverLimit(pemHeaderWithOsc(OSC_HYPERLINK('http://example.invalid'))),
  );
});

// --- a padded BEGIN header crosses a 64 KiB read chunk, on an OVER-LIMIT line
//
// RP-323 (security-scanner battery, shape s27) — the "a long-padded BEGIN
// header straddles the 64 KiB read-chunk boundary" suite above proves the fix
// only for a NORMAL-length line, where `runCheck` re-derives the marker from
// one scan of the WHOLE (already relativized) line and never consults
// `meta.lastLineMarker` at all. An OVER-LIMIT line has no such whole-line
// text to re-scan — `runCheck`'s `overLimit` branch trusts
// `meta.lastLineMarker` outright — so the same
// padded-header-crosses-a-chunk gap `OVERFLOW_TAIL_CHARS` (256) leaves open
// is still live there: reuses the exact straddle construction above
// (`PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE`, `priorLineBytesForStraddle`),
// adding only a large `suffix` on the header's own line so that line's total
// byte length crosses `LINE_MAX_BYTES` (64 KiB) and is itself read through
// the incremental/`overLimit` path instead of the whole-line one.

describe('a padded BEGIN header crosses the 64 KiB read-chunk boundary on a line that is ITSELF over the 64 KiB cap', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  // Large enough that header (~427 bytes, 400-char padding) + this suffix
  // pushes the header's OWN line past the 65536-byte (64 KiB) per-line cap —
  // the one thing the NORMAL-length straddle suite above deliberately avoids.
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;

  it(
    'still arms the block, even though the line itself is over the 64 KiB per-line cap',
    { timeout: 20_000 },
    async () => {
      const header = pemHeader('A'.repeat(400));
      // Sanity check on the fixture itself: header + suffix must actually
      // cross LINE_MAX_BYTES (64 KiB === READ_CHUNK_BOUNDARY, by coincidence
      // of this module's own constants) for this line to take the overLimit
      // path at all.
      expect(
        header.length + OVER_LIMIT_SUFFIX_BYTES,
        'the fixture does not actually push the header line over the 64 KiB cap',
      ).toBeGreaterThan(READ_CHUNK_BOUNDARY);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-overlimit-padded-straddle-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForStraddle(),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a padded BEGIN header crossing the read-chunk ' +
          'boundary on an OVER-LIMIT line never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- a BEGIN header matches the credential pattern only AFTER relativize ----
//
// RP-323 (security-scanner battery, shape s31) — for a NORMAL-length line,
// `runCheck` relativizes BEFORE checking for a PEM marker or a credential
// (`relativize(stripAnsi(rawLine))`, consumed by both
// `findSecretValues` and `lastMatchIndex` on the very next lines). For an
// OVER-LIMIT line, the marker instead comes from `makeLineFeeder`'s
// incremental `lastLineMarker`, computed inside `appendSegment` straight from
// `stripAnsi(tail + segment)` — RAW stdout text that
// `relativize` is never applied to at all, anywhere in that path. A header
// whose own padding is the check's own `cwd` (disallowed characters — `/`,
// lowercase — break the `[A-Z0-9 ]*` padding class outright) matches the
// `private-key-block` pattern only once that `cwd` prefix is stripped out —
// exactly what the per-line path already does and the incremental path does
// not, so this is live ONLY on an over-limit line.

describe('a BEGIN header that matches the credential pattern only after cwd is relativized out of it, on an over-limit line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  // A deliberately SEPARATE copy of `lib/secrets.mjs`'s `private-key-block`
  // pattern, for the fixture's own sanity check only — never imported from
  // production, so this sanity check cannot be satisfied merely by
  // production checking its own work (`invariants.md`, "the
  // independent-oracle invariant").
  const PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

  it(
    'still arms the block — the over-limit incremental marker scan must relativize before matching, the same as the per-line scan already does',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-relativize-only-runner.mjs',
        PEM_AT_LINE_END_RUNNER_SOURCE,
      );
      // `relativize`'s own prefix candidates always include the literal `cwd`
      // argument this script was spawned with, plus a trailing separator
      // (check-run.mjs's `buildPrefixCandidates`) — so `${cwd}/` is a prefix
      // that, once stripped, leaves an empty padding, which the
      // `private-key-block` pattern's `[A-Z0-9 ]*` class accepts (zero
      // occurrences).
      const header = `-----BEGIN ${cwd}/PRIVATE KEY-----`;
      // Sanity check: the raw (unrelativized) header must NOT already match
      // the pattern on its own — otherwise this test would not be exercising
      // "matches only after relativize" at all.
      expect(
        PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK.test(header),
        'the raw header already matches without relativize — the fixture does not isolate the bug',
      ).toBe(false);

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            prefixBytes: 70 * 1024,
            header,
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a header matching the pattern only after relativize ' +
          'never armed the block on the over-limit path',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round-1 review: the closing dashes of a long-padded header are
// themselves split by the read-chunk boundary, on an OVER-LIMIT line --------
//
// The straddle suites above place the split somewhere IN the padding, before
// `PRIVATE KEY-----` ever starts. The carry is dropped with nothing to
// replace it, and the ordinary `OVERFLOW_TAIL_CHARS` (256) tail that takes
// over no longer reaches back far enough to contain `-----BEGIN ` at all
// once a header this long (432 characters) has already scrolled past it.

const priorLineBytesForOffset = (offset: number): number => READ_CHUNK_BOUNDARY - offset - 1;

describe('a long-padded BEGIN header has its own CLOSING dashes split by the 64 KiB read-chunk boundary, on a line ITSELF over the 64 KiB cap', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const header = pemHeader('A'.repeat(400) + ' RSA ');

  const expectClosingDashSplitRedacted = (offset: number) => {
    return async () => {
      expect(
        header.length,
        'the header is not long enough for this offset to land inside its closing dashes',
      ).toBeGreaterThan(offset);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-closing-dash-split-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(offset),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        `the key body leaked into the log — the read-chunk boundary split the header's closing dashes ${offset} characters in and never armed the block`,
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    };
  };

  for (const offset of [428, 429, 430, 431]) {
    it(
      `still arms the block when the boundary falls ${offset} characters into the header`,
      { timeout: 20_000 },
      expectClosingDashSplitRedacted(offset),
    );
  }
});

// --- RP-323 round-1 review: an OSC opener itself is split by the read-chunk
// boundary, inside a BEGIN header, on an OVER-LIMIT line --------------------
//
// The whole-segment OSC suites above place the escape sequence entirely
// inside ONE chunk, where `stripAnsi`'s `OSC_PATTERN` sees both its opener
// and its terminator together and strips it whole.

describe('an OSC opener is split by the 64 KiB read-chunk boundary inside a BEGIN header, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const header = `-----BEGIN ${'A'.repeat(287)}${OSC_TITLE('x')} RSA PRIVATE KEY-----`;
  // Lands right after the two-character OSC opener (`ESC` `]`), before the
  // rest of the sequence (`0;x` + BEL) ever arrives.
  const OFFSET = '-----BEGIN '.length + 287 + 2;

  it(
    'still arms the block, even though the OSC opener itself is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-osc-opener-split-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — an OSC opener split across the read-chunk boundary never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round-1 review: a CSI opener itself is split by the read-chunk
// boundary, inside a BEGIN header, on an OVER-LIMIT line --------------------
//
// The embedded-ANSI-code suite above places the whole CSI sequence inside
// ONE chunk. A split landing partway through the OPENER (`ESC` `[` in one
// chunk, the rest — `31m` — in the next) leaves the first chunk's evaluated
// text ending in a raw, unstripped `ESC` `[`, the same carry-breaking shape
// the OSC suite above pins, for the CSI form `ANSI_PATTERN` itself already
// recognises once whole.

describe('a CSI opener is split by the 64 KiB read-chunk boundary inside a BEGIN header, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const header = `-----BEGIN ${'A'.repeat(300)}\u001b[31m RSA PRIVATE KEY-----`;
  // Lands right after the two-character CSI opener (`ESC` `[`), before the
  // rest of the sequence (`31m`) ever arrives.
  const OFFSET = '-----BEGIN '.length + 300 + 2;

  it(
    'still arms the block, even though the CSI opener itself is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-csi-opener-split-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a CSI opener split across the read-chunk boundary never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round-1 review: an OSC 8 hyperlink URL longer than the tail
// window sits INSIDE a BEGIN header, on an OVER-LIMIT line, no padding ------
//
// `OSC_HYPERLINK`'s own URL has no length bound in the pattern itself; once
// it is longer than `OVERFLOW_TAIL_CHARS` (256), a read-chunk boundary
// landing anywhere inside the URL (with no `-----BEGIN `-adjacent padding at
// all) leaves the chunk carrying the boundary without the sequence's own
// terminator, so `stripAnsi` cannot strip it on that call — the same
// carry-breaking shape the OSC-opener suite above pins, reached here purely
// from the URL's own length rather than from any padding choice.

describe('an OSC 8 hyperlink URL longer than 256 characters is split by the 64 KiB read-chunk boundary inside a BEGIN header, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const LONG_URL = `http://${'a'.repeat(300)}`;
  const header = `-----BEGIN ${OSC_HYPERLINK(LONG_URL)} RSA PRIVATE KEY-----`;
  // Lands inside the URL itself, past `OVERFLOW_TAIL_CHARS` (256) — far
  // enough in that the rolling 256-character tail, once the open-header
  // carry itself breaks on the raw (unterminated) OSC bytes, no longer
  // reaches back to `-----BEGIN ` either.
  const OFFSET = 280;

  it(
    'still arms the block, even though the hyperlink URL itself is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(LONG_URL.length, 'the URL is not long enough').toBeGreaterThan(256);
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-osc-hyperlink-split-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a hyperlink URL split across the read-chunk boundary never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round-1 review: the cwd TEXT itself is split by the read-chunk
// boundary, inside a BEGIN header that matches only after relativize, on an
// OVER-LIMIT line, after ~300 characters of padding --------------------------
//
// The over-limit relativize suite above holds `cwd` whole within the single
// segment that carries the rest of the header.

describe('a BEGIN header matches the credential pattern only after relativize, and the cwd TEXT ITSELF is split by the 64 KiB read-chunk boundary, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const PADDING = 'A'.repeat(300);
  // A deliberately SEPARATE copy of `lib/secrets.mjs`'s `private-key-block`
  // pattern, for the fixture's own sanity check only — never imported from
  // production, so this sanity check cannot be satisfied merely by
  // production checking its own work (`invariants.md`, "the
  // independent-oracle invariant").
  const PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

  it(
    'still arms the block, even though the cwd text itself is split across the boundary',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-cwd-split-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      const header = `-----BEGIN ${PADDING}${cwd}/PRIVATE KEY-----`;
      expect(
        PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK.test(header),
        'the raw header already matches without relativize — the fixture does not isolate the bug',
      ).toBe(false);

      const splitIntoCwd = Math.floor(cwd.length / 2);
      expect(splitIntoCwd, 'cwd is too short to split inside it').toBeGreaterThan(0);
      const offset = '-----BEGIN '.length + PADDING.length + splitIntoCwd;
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(offset);

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(offset),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — the cwd text split across the read-chunk boundary never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round-1 review: the fail-closed cap on the open-header carry ---
//
// `OPEN_HEADER_MAX_CHARS` (4096) bounds how far the open-header carry above
// may grow across chunks before this feeder arms the block outright instead
// (`lastLineMarker = 'begin'`) rather than carrying an unbounded-length
// prefix forward. This pins that assignment directly: a BEGIN header that
// pads past the cap while being read across more than one 64 KiB chunk, with
// no closing `PRIVATE KEY-----` anywhere on the line.

describe('a BEGIN header pads past the 4096-character open-header cap while crossing the 64 KiB read-chunk boundary, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  // Never closed with `PRIVATE KEY-----` on this line at all — the carry
  // would otherwise simply keep growing until the real closing text arrives.
  const PADDING_BYTES = 70_000;
  const OFFSET = 2000;

  it(
    'still arms the block once the carried-forward header text crosses the cap',
    { timeout: 20_000 },
    async () => {
      const header = `-----BEGIN ${'A'.repeat(PADDING_BYTES)}`;
      expect(header.length, 'the header is not long enough to cross the cap').toBeGreaterThan(
        4096 + OFFSET,
      );

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-open-header-cap-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — the open-header cap never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round-2 review: a NON-key BEGIN header crosses the open-header
// cap on an over-limit line, arming the block for every later line ----------
//
// The fail-closed cap test above pads an actual (unspecified-kind) BEGIN
// header past `OPEN_HEADER_MAX_CHARS` with no closing `PRIVATE KEY-----` on
// the line and treats the resulting `lastLineMarker = 'begin'` as correct —
// there is no way to tell, from that header alone, whether it would have
// closed as a private key given more padding. A `CERTIFICATE` or
// `PUBLIC KEY` header is not that case: it is never a private key, so no
// `PRIVATE KEY-----`/END ever follows it, and the SAME cap arms `inPemBlock`
// for the rest of the run regardless — redacting every later line, including
// a later FAIL line and the line after it, which drops the failing test's
// own identity out of `failedTests` and swallows the line that follows it.

describe('a NON-key BEGIN header crosses the open-header cap on an over-limit line and arms the block for every later line', () => {
  const OVER_LIMIT_SUFFIX_CHARS = 70_000;
  const FAIL_LINE = 'FAIL test/a.test.ts > does a thing';

  const expectNonKeyHeaderNeverArms = (header: string) => {
    return async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-non-key-overlimit-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: 0,
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_CHARS),
            afterLines: [FAIL_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        record!.data.failedTests,
        'a later FAIL line was swallowed by a block a non-key header armed',
      ).toContain('test/a.test.ts > does a thing');
      expect(
        logContent,
        'the line after the FAIL line was swallowed by a block a non-key header armed',
      ).toContain('after-ok');
    };
  };

  it(
    'still records the later FAIL line and after-ok, for a CERTIFICATE header',
    { timeout: 20_000 },
    expectNonKeyHeaderNeverArms('-----BEGIN CERTIFICATE-----'),
  );

  it(
    'still records the later FAIL line and after-ok, for a PUBLIC KEY header',
    { timeout: 20_000 },
    expectNonKeyHeaderNeverArms('-----BEGIN PUBLIC KEY-----'),
  );
});

// --- RP-323 round-2 review: an escape sequence sits INSIDE the `-----BEGIN `
// marker itself, with the read-chunk edge landing more than 256 characters
// into the header, on an OVER-LIMIT line -------------------------------------
//
// The OSC/CSI suites above all split an escape sequence that sits AFTER the
// marker has already closed to `-----BEGIN ` in the raw text (padding, a
// hyperlink URL, the header's own closing dashes). Here the escape sequence
// instead sits BETWEEN the dashes and `BEGIN`, or wraps `BEGIN` itself, so
// `rawText.includes(OPEN_HEADER_START)` never finds the literal, contiguous
// `-----BEGIN ` substring at all — the carry this round adds never arms —
// and once the read-chunk edge lands more than `OVERFLOW_TAIL_CHARS` (256)
// characters past the marker, the small rolling tail that takes over has
// already scrolled the dashes and `BEGIN` out of view on both sides of the
// split.

describe('an OSC 8 hyperlink wraps the word BEGIN itself, inside the marker, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const LONG_URL = `http://${'a'.repeat(300)}`;
  const header = `-----${OSC_HYPERLINK(LONG_URL)}BEGIN${OSC_HYPERLINK('')} RSA PRIVATE KEY-----`;
  const OFFSET = 300;

  it(
    'still arms the block, even though the hyperlink wrapping BEGIN itself is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-osc-hyperlink-wraps-begin-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a hyperlink wrapping BEGIN itself, split across the read-chunk boundary, never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

describe('an OSC title sits inside the dashes of the marker itself, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const header = `--${OSC_TITLE('x'.repeat(300))}---BEGIN RSA PRIVATE KEY-----`;
  const OFFSET = 290;

  it(
    'still arms the block, even though the title sits inside the dashes and is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-osc-title-inside-dashes-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        "the key body leaked into the log — a title sitting inside the marker's own dashes, split across the read-chunk boundary, never armed the block",
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

describe('a CSI sequence sits between BEG and IN inside the marker itself, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const header = `-----BEG\u001b[1mIN ${'A'.repeat(400)} RSA PRIVATE KEY-----`;
  const OFFSET = 300;

  it(
    'still arms the block, even though the CSI sequence splits BEGIN itself and the padding is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-csi-inside-begin-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a CSI sequence splitting BEGIN itself, with the padding split across the read-chunk boundary, never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

describe('a CSI sequence sits between the first dash and the remaining dashes of the marker, on an OVER-LIMIT line', () => {
  const BODY_LINE = 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN';
  const END_LINE = '-----END RSA PRIVATE KEY-----';
  const OVER_LIMIT_SUFFIX_BYTES = 70_000;
  const header = `-\u001b[0m----BEGIN ${'A'.repeat(300)} RSA PRIVATE KEY-----`;
  const OFFSET = 300;

  it(
    'still arms the block, even though the CSI sequence splits the opening dashes and the padding is split across the boundary',
    { timeout: 20_000 },
    async () => {
      expect(header.length, 'the header is not long enough for this split').toBeGreaterThan(OFFSET);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-csi-inside-dashes-runner.mjs',
        PEM_NORMAL_LINE_STRADDLE_RUNNER_SOURCE,
      );

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            priorLineBytes: priorLineBytesForOffset(OFFSET),
            header,
            suffix: 'z'.repeat(OVER_LIMIT_SUFFIX_BYTES),
            afterLines: [BODY_LINE, END_LINE, 'after-ok'],
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(
        logContent,
        'the key body leaked into the log — a CSI sequence splitting the opening dashes, with the padding split across the read-chunk boundary, never armed the block',
      ).not.toContain(BODY_LINE);
      expect(tail, 'the key body leaked into the tail').not.toContain(BODY_LINE);
      expect(logContent, 'the END line leaked into the log').not.toContain(END_LINE);
      expect(tail, 'the END line leaked into the tail').not.toContain(END_LINE);
      expect(logContent, 'the line after END was swallowed').toContain('after-ok');
    },
  );
});

// --- RP-323 round 4 (owner-authorised) — EVERY read-chunk split offset in
// ONE run, per shape, not one pinned offset per test -------------------------
//
// Round 3 (code-reviewer and security-scanner, both reproduced end to end)
// found leaks the suites above missed, because each of those suites pins a
// single hand-picked `OFFSET` — a shape can pass at the offsets the suite
// happened to try and still fail at a neighbouring one. `priorLineBytesForOffset`
// above places exactly ONE split per run; `fillerBytesFor` below generalises
// that same placement to MANY splits inside one run's output stream, each
// split landing in its own over-limit line, so a single `check-run` invocation
// covers every offset from 1 to (header length − 1) for a given shape.
//
// `SWEEP_RUNNER_SOURCE` is built entirely inside the child — never through
// argv — for the reason `LONG_LINE_RUNNER_SOURCE`'s own comment gives: only
// the (small, "a few hundred characters at most") header/END text and a mode
// flag cross argv at all; every filler and padding byte is generated by the
// child from a length the child itself computes.

/**
 * Builds, inside the child, however many over-limit lines a sweep needs —
 * one per split offset — from a header or END string handed to it as a
 * plain (small) string, never as bulk data through argv. `fillerBytesFor`
 * is `priorLineBytesForOffset`'s own placement rule, read off the RUNNING
 * byte position instead of a fixed zero, so it keeps landing each successive
 * split exactly `offset` characters into the NEXT marker text, one marker
 * after another in the same stream.
 *
 * RP-323 round 5 review: `fillerBytesFor` used to return the bare residue
 * (0..LINE_MAX-1) — a NORMAL-length line, held WHOLE and RAW in the log
 * buffer. With hundreds of offsets in one run, that raw filler is what
 * `LOG_MAX_BYTES` (5 MiB) fills up on, long before the sweep reaches its
 * later offsets — which this sweep's own `check-run.test.ts` assertion had
 * no way to notice, since it only checked offsets it could find a leak
 * marker for, never asking whether an offset's marker was even still in the
 * log to look at. The residue is now pushed to always land OVER the 64 KiB
 * per-line cap instead (adding an exact multiple of `LINE_MAX`, so the
 * read-chunk-boundary placement math below is unaffected — only a multiple
 * of the modulus ever gets added) — `check-run.mjs` then replaces the
 * filler with its own short `[redacted: line over ... bytes]` marker, and a
 * sweep of hundreds of offsets stays well under `LOG_MAX_BYTES` raw. Each
 * case also writes a short `offset <n>` line of its own after the body/END
 * pair, so `findMissingOffsetMarkers` (below) can tell "this offset's own
 * marker is missing because the log was trimmed before the sweep ever
 * looked" apart from "this offset's marker is present and its body is
 * correctly absent" — the first is a trimmed, meaningless check; only the
 * second is the leak check this sweep exists for.
 *
 * `mode: 'body-leak'` sweeps a BEGIN-shaped `header`, printing a per-offset
 * unique key body plus an END line after each split; `mode:
 * 'body-leak-prefixed'` is the same sweep, except the split offset it covers
 * is relative to `markerSuffix` alone — `prefix` (round 5: a stray,
 * never-resolved escape and the padding that puts it more than
 * `OPEN_HEADER_MAX_CHARS` characters ahead of the marker) is fixed, UNSWEPT
 * text on the SAME line ahead of it, so a run covering every split inside
 * `markerSuffix` costs the same as sweeping `markerSuffix` on its own, not
 * one inside the whole (much longer) line; `mode: 'fail-sweep'` sweeps a
 * NON-key `header`, printing a per-offset unique FAIL line instead of a key
 * body; `mode: 'end-sweep'` re-arms the block with a fixed, normal BEGIN
 * `header` and a normal body line before each split END (`endText`), then
 * prints a per-offset unique FAIL line.
 */
const SWEEP_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const LINE_MAX = 65536;
let pos = 0;
const write = (text) => {
  process.stdout.write(text);
  pos += Buffer.byteLength(text, 'utf8');
};
const fillerBytesFor = (offset) => {
  const target = -(pos + 1 + offset);
  const residue = ((target % LINE_MAX) + LINE_MAX) % LINE_MAX;
  return residue + (residue === 0 ? 2 : 1) * LINE_MAX;
};

if (config.mode === 'body-leak' || config.mode === 'fail-sweep') {
  const header = config.header;
  const suffixLen = Math.max(1, LINE_MAX - header.length + 1);
  for (let offset = 1; offset < header.length; offset += 1) {
    write('F'.repeat(fillerBytesFor(offset)) + '\\n');
    write(header + 'z'.repeat(suffixLen) + '\\n');
    if (config.mode === 'body-leak') {
      write('BODY_' + offset + '_X7Q\\n');
      write('-----END RSA PRIVATE KEY-----\\n');
      write('offset ' + offset + '\\n');
    } else {
      write('FAIL test/x.test.ts > k' + offset + '\\n');
    }
  }
} else if (config.mode === 'body-leak-prefixed') {
  const prefix = config.prefix;
  const markerSuffix = config.markerSuffix;
  const header = prefix + markerSuffix;
  const suffixLen = Math.max(1, LINE_MAX - header.length + 1);
  for (let offset = 1; offset < markerSuffix.length; offset += 1) {
    write('F'.repeat(fillerBytesFor(prefix.length + offset)) + '\\n');
    write(header + 'z'.repeat(suffixLen) + '\\n');
    write('BODY_' + offset + '_X7Q\\n');
    write('-----END RSA PRIVATE KEY-----\\n');
    write('offset ' + offset + '\\n');
  }
} else if (config.mode === 'end-sweep') {
  const header = config.header;
  const endText = config.endText;
  const suffixLen = Math.max(1, LINE_MAX - endText.length + 1);
  for (let offset = 1; offset < endText.length; offset += 1) {
    write(header + '\\n');
    write('MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAuABCDEFGHIJKLMN\\n');
    write('F'.repeat(fillerBytesFor(offset)) + '\\n');
    write(endText + 'z'.repeat(suffixLen) + '\\n');
    write('FAIL test/end.test.ts > k' + offset + '\\n');
  }
}
write('after-ok\\n');
process.exit(Number(config.exitCode ?? 1));
`;

/** Every offset (out of 1..`lengthLike.length - 1`) whose unique body marker survived into `logContent` unredacted. */
const findLeakingOffsets = (lengthLike: { length: number }, logContent: string): number[] => {
  const leaking: number[] = [];
  for (let offset = 1; offset < lengthLike.length; offset += 1) {
    if (logContent.includes(`BODY_${offset}_X7Q`)) leaking.push(offset);
  }
  return leaking;
};

/**
 * Every offset (out of 1..`lengthLike.length - 1`) whose own short `offset
 * <n>` line never reached `logContent` at all — round 5 review: this is
 * what tells a trimmed log APART from a genuinely safe one. A missing
 * marker means this offset's own slice of the log was pushed out by
 * `LOG_MAX_BYTES` before the sweep ever got to look at it, so a PASSING
 * leak check for that same offset (`findLeakingOffsets` above never finding
 * its body marker either) is not evidence of anything — the body marker
 * would be just as absent whether it was safely redacted or never logged.
 * Checked on whole LINES of `logContent` (never substring `.includes`):
 * `offset 1` is a literal prefix of `offset 10`, `offset 11`, ... and a
 * substring search would read every one of those as covering offset 1 too.
 */
const findMissingOffsetMarkers = (lengthLike: { length: number }, logContent: string): number[] => {
  const lines = new Set(logContent.split('\n'));
  const missing: number[] = [];
  for (let offset = 1; offset < lengthLike.length; offset += 1) {
    if (!lines.has(`offset ${offset}`)) missing.push(offset);
  }
  return missing;
};

/** Runs one `mode: 'body-leak'` sweep for `header` and returns the recorded log and tail. */
const runBodyLeakSweep = async (
  header: string,
  cwd: string,
  runDir: string,
): Promise<{ logContent: string; tail: string }> => {
  const runnerPath = await writeFixture(cwd, 'pem-edge-sweep-runner.mjs', SWEEP_RUNNER_SOURCE);
  await runCheckRun(
    [
      '--name',
      'unit',
      '--',
      process.execPath,
      runnerPath,
      JSON.stringify({ mode: 'body-leak', header, exitCode: 1 }),
    ],
    { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
  );
  const record = await latestCheckResult(runDir);
  const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
  const tail = record!.data.tail ?? '';
  return { logContent, tail };
};

/**
 * Runs one `mode: 'body-leak-prefixed'` sweep: `prefix` is fixed, UNSWEPT
 * text ahead of `markerSuffix` on the SAME line — see `SWEEP_RUNNER_SOURCE`'s
 * own comment for why the split offset this covers is relative to
 * `markerSuffix` alone.
 */
const runPrefixedBodyLeakSweep = async (
  prefix: string,
  markerSuffix: string,
  cwd: string,
  runDir: string,
): Promise<{ logContent: string; tail: string }> => {
  const runnerPath = await writeFixture(cwd, 'pem-prefixed-sweep-runner.mjs', SWEEP_RUNNER_SOURCE);
  await runCheckRun(
    [
      '--name',
      'unit',
      '--',
      process.execPath,
      runnerPath,
      JSON.stringify({ mode: 'body-leak-prefixed', prefix, markerSuffix, exitCode: 1 }),
    ],
    { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
  );
  const record = await latestCheckResult(runDir);
  const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
  const tail = record!.data.tail ?? '';
  return { logContent, tail };
};

/** Shared by every `mode: 'body-leak'`-shaped assertion below — asserts the sweep saw EVERY offset before trusting that none of them leaked. */
const expectSweepFoundNoLeak = (
  lengthLike: { length: number },
  logContent: string,
  tail: string,
) => {
  const missingOffsetMarkers = findMissingOffsetMarkers(lengthLike, logContent);
  const leakingOffsets = findLeakingOffsets(lengthLike, logContent);

  expect(
    missingOffsetMarkers,
    `the log never shows a per-offset marker for split offset(s) [${missingOffsetMarkers.join(', ')}] ` +
      `out of 1..${lengthLike.length - 1} — the log was trimmed before this sweep could even look at ` +
      'them, so the leak check below is not meaningful for those offsets',
  ).toEqual([]);
  expect(
    leakingOffsets,
    `the key body leaked at read-chunk-boundary offset(s) [${leakingOffsets.join(', ')}] ` +
      `out of 1..${lengthLike.length - 1} — at least one split of this header never armed the block`,
  ).toEqual([]);
  expect(tail, 'a key body leaked into the tail').not.toMatch(/BODY_\d+_X7Q/);
  expect(
    logContent,
    'the run never reached its final sentinel — the sweep output was truncated',
  ).toContain('after-ok');
};

const expectNoBodyLeakSweep = (header: string) => {
  return async () => {
    expect(
      header.length,
      'the header is too short for this sweep to cover any split offset at all',
    ).toBeGreaterThan(1);

    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const { logContent, tail } = await runBodyLeakSweep(header, cwd, runDir);

    expectSweepFoundNoLeak(header, logContent, tail);
  };
};

/**
 * RP-323 round 5 — a stray, unresolvable escape sitting more than
 * `OPEN_HEADER_MAX_CHARS` (4096) characters before the header, on the SAME
 * line, defeats `decideOpenHeaderCarry` (`.claude/scripts/check-run.mjs`):
 * it reads the FIRST unresolved escape in its evaluated text, not the one
 * nearest the header — on purpose, so a marker split by a LATER escape is
 * still carried from the earliest one. Two escapes neither `ANSI_PATTERN`
 * nor `OSC_PATTERN` ever resolves make the "first" one permanent: cursor-hide
 * (`ESC [ ? 2 5 l` — the `?` byte is outside `ANSI_PATTERN`'s `[0-9;]*`) and
 * a G0 charset designation (`ESC ( B` — not `[`-led, so it is not a CSI
 * sequence `ANSI_PATTERN` accepts either). Placed near the START of the
 * line, with enough padding after it, EVERY split inside `markerSuffix`
 * (which sits far enough along the same line) is also more than 4096
 * characters from this stray escape — the "too far to carry" branch, which
 * drops the carry outright instead of ever reaching the header's own
 * (closer, still legitimately open) escape.
 */
const CURSOR_HIDE_ESCAPE = '\u001b[?25l';
const DESIGNATE_G0_ESCAPE = '\u001b(B';
const STRAY_ESCAPE_PREFIX = `${CURSOR_HIDE_ESCAPE}${DESIGNATE_G0_ESCAPE}${'Z'.repeat(4100)}`;

const expectNoPrefixedBodyLeakSweep = (prefix: string, markerSuffix: string) => {
  return async () => {
    expect(
      markerSuffix.length,
      'the marker shape is too short for this sweep to cover any split offset at all',
    ).toBeGreaterThan(1);
    expect(
      prefix.length,
      'the stray escape needs more than 4096 characters ahead of the marker for this fixture to isolate the round-5 bug',
    ).toBeGreaterThan(4096);

    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const { logContent, tail } = await runPrefixedBodyLeakSweep(prefix, markerSuffix, cwd, runDir);

    expectSweepFoundNoLeak(markerSuffix, logContent, tail);
  };
};

describe('RP-323 round 4 — an edge sweep across EVERY read-chunk split offset inside a BEGIN header, one run per shape', () => {
  it(
    's27: 400 uppercase characters of padding, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`-----BEGIN ${'A'.repeat(400)} RSA PRIVATE KEY-----`),
  );

  it(
    'an OSC title inside 287 characters of padding, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`-----BEGIN ${'A'.repeat(287)}${OSC_TITLE('x')} RSA PRIVATE KEY-----`),
  );

  it(
    'a 300-character OSC 8 hyperlink URL inside the padding, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(
      `-----BEGIN ${OSC_HYPERLINK(`http://${'a'.repeat(300)}`)} RSA PRIVATE KEY-----`,
    ),
  );

  it(
    'H: a 300-character OSC 8 hyperlink URL wraps the word BEGIN itself, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(
      `-----${OSC_HYPERLINK(`http://${'a'.repeat(300)}`)}BEGIN${OSC_HYPERLINK('')} RSA PRIVATE KEY-----`,
    ),
  );

  it(
    'a short OSC 8 hyperlink splits BEG|IN, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`-----BEG${OSC_HYPERLINK('http://x')}IN RSA PRIVATE KEY-----`),
  );

  it(
    'a short OSC 8 hyperlink sits between the second and the remaining dash pairs, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`--${OSC_HYPERLINK('http://x')}---BEGIN RSA PRIVATE KEY-----`),
  );

  it(
    'a dashed OSC 8 hyperlink URL splits BEG|IN, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(
      `-----BEG${OSC_HYPERLINK('http://my-host.example/a-b-c')}IN RSA PRIVATE KEY-----`,
    ),
  );

  it(
    'a dashed OSC title sits between the second and the remaining dash pairs, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`--${OSC_TITLE('build-step-1')}---BEGIN RSA PRIVATE KEY-----`),
  );

  it(
    'a dashed OSC title sits inside the padding after RSA, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`-----BEGIN RSA ${OSC_TITLE('a-----b')}PRIVATE KEY-----`),
  );

  it(
    'P: an OSC title sits inside the marker’s own dashes, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`--${OSC_TITLE('x'.repeat(300))}---BEGIN RSA PRIVATE KEY-----`),
  );

  it(
    'I: a CSI sequence sits between BEG and IN, with 400 characters of padding, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`-----BEG\u001b[1mIN ${'A'.repeat(400)} RSA PRIVATE KEY-----`),
  );

  it(
    'Q: a CSI sequence sits after the first dash, with 300 characters of padding, swept at every offset',
    { timeout: 60_000 },
    expectNoBodyLeakSweep(`-\u001b[0m----BEGIN ${'A'.repeat(300)} RSA PRIVATE KEY-----`),
  );
});

// --- RP-323 round 4 — a BEGIN marker split by a long OSC title AND the
// check's own cwd, swept at every offset -------------------------------------
//
// The cwd must be known before the header string can be built, so this shape
// cannot share `expectNoBodyLeakSweep`'s header-first signature; it otherwise
// runs the same `mode: 'body-leak'` sweep and the same leak check.
//
// RP-323 round 5 review: the original fixture here read `G${cwd}IN` — the
// cwd with NO separator after it. `relativize` only ever strips a
// candidate's own text TOGETHER WITH its trailing separator
// (`buildPrefixCandidates`, `.claude/scripts/check-run.mjs`: every candidate
// carries a `/` or `\` of its own) — with none in the fixture, `relativize`
// never touches this text at all, so the premise this test's own name
// stated ("the cwd is relativized out") was false; the sanity check below
// only ever exercised a DIFFERENT, over-eager rule (`pendingCandidateStatus`
// reading `'complete'` the moment `remainder` merely STARTS WITH the
// candidate, separator or not) that arms the block regardless of whether
// `relativize` could ever have stripped this text. The fixture now carries
// the separator the real relativize step needs, so the normalized text this
// test's own name describes is the thing actually being exercised.
const cwdSeparatorMarkerSuffix = (cwd: string): string =>
  `-----BE${OSC_TITLE('x'.repeat(300))}G${cwd}/IN RSA PRIVATE KEY-----`;

// A deliberately SEPARATE copy of `lib/secrets.mjs`'s `private-key-block`
// pattern, for each fixture's own sanity check only — never imported from
// production (`invariants.md`, "the independent-oracle invariant").
const PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

describe('RP-323 round 4 — a BEGIN marker split by a >256-character OSC title with the check’s own cwd and its own path separator after it, swept at every offset', () => {
  it(
    'matches the credential pattern only once the OSC title is stripped and the cwd (with its own separator) is relativized out, for every split offset',
    { timeout: 60_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const header = cwdSeparatorMarkerSuffix(cwd);
      expect(
        PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK.test(header),
        'the raw header already matches without stripping the OSC title and relativizing cwd — the fixture does not isolate the bug',
      ).toBe(false);

      const { logContent, tail } = await runBodyLeakSweep(header, cwd, runDir);

      expectSweepFoundNoLeak(header, logContent, tail);
    },
  );

  it(
    'ordinary output naming the cwd, with no separator the real header needs, never arms the block on its own', // round 5 review item 3's non-arming case
    { timeout: 30_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const LINE_MAX = 65536;
      const padTo = (text: string) => text + 'z'.repeat(Math.max(1, LINE_MAX - text.length + 1));
      // Neither line below contains `-----BEGIN ` anywhere — only a bare run
      // of dashes (or a single dash) immediately followed by the cwd, the
      // shape `pendingCandidateStatus` (`.claude/scripts/check-run.mjs`)
      // reads as `'complete'` the moment `remainder` merely STARTS WITH the
      // candidate text, separator or not — ordinary log output naming the
      // check's own working directory must not be read as an open header.
      const lines = [
        padTo(`-----${cwd}.log`),
        padTo(`-${cwd} done`),
        'FAIL test/x.test.ts > after-cwd',
        'after-ok',
      ];
      const runnerPath = await writeFixture(
        cwd,
        'cwd-non-arming-runner.mjs',
        `process.stdout.write(${JSON.stringify(lines.join('\n') + '\n')});\nprocess.exit(1);\n`,
      );

      await runCheckRun(['--name', 'unit', '--', process.execPath, runnerPath], {
        cwd,
        env: hermeticEnv({ RIG_RUN_DIR: runDir }),
      });

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');

      expect(
        record!.data.failedTests,
        'ordinary output naming the cwd wrongly armed the block, swallowing the FAIL identity that followed it',
      ).toContain('test/x.test.ts > after-cwd');
      expect(
        logContent,
        'ordinary output naming the cwd wrongly armed the block, swallowing the line after the FAIL identity',
      ).toContain('after-ok');
    },
  );
});

// --- RP-323 round 5 (owner-authorised) — a stray, unresolvable escape more
// than OPEN_HEADER_MAX_CHARS characters before the header defeats the
// per-chunk carry, swept at every offset inside the header -------------------
//
// `STRAY_ESCAPE_PREFIX`'s own comment (above) states the mechanism; each
// case below pairs it with one of the marker shapes round 4 already swept
// bare — P (an OSC title inside the marker's own dashes), H (a 300-character
// OSC 8 hyperlink wrapping BEGIN itself), and the cwd-with-separator shape
// this review round's item 3 fixed, above.

describe('RP-323 round 5 — a stray, unresolvable escape more than 4096 characters before the header defeats the per-chunk carry, swept at every offset inside the header', () => {
  it(
    'P: an OSC title sits inside the marker’s own dashes, behind a stray cursor-hide/charset escape pair more than 4096 characters ahead of it',
    { timeout: 60_000 },
    expectNoPrefixedBodyLeakSweep(
      STRAY_ESCAPE_PREFIX,
      `--${OSC_TITLE('x'.repeat(300))}---BEGIN RSA PRIVATE KEY-----`,
    ),
  );

  it(
    'H: a 300-character OSC 8 hyperlink URL wraps the word BEGIN itself, behind a stray cursor-hide/charset escape pair more than 4096 characters ahead of it',
    { timeout: 60_000 },
    expectNoPrefixedBodyLeakSweep(
      STRAY_ESCAPE_PREFIX,
      `-----${OSC_HYPERLINK(`http://${'a'.repeat(300)}`)}BEGIN${OSC_HYPERLINK('')} RSA PRIVATE KEY-----`,
    ),
  );

  it(
    'the cwd-with-separator shape, behind a stray cursor-hide/charset escape pair more than 4096 characters ahead of it',
    { timeout: 60_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const markerSuffix = cwdSeparatorMarkerSuffix(cwd);
      expect(
        PRIVATE_KEY_HEADER_PATTERN_FOR_SANITY_CHECK.test(markerSuffix),
        'the raw marker already matches without stripping the OSC title and relativizing cwd — the fixture does not isolate the bug',
      ).toBe(false);

      const { logContent, tail } = await runPrefixedBodyLeakSweep(
        STRAY_ESCAPE_PREFIX,
        markerSuffix,
        cwd,
        runDir,
      );

      expectSweepFoundNoLeak(markerSuffix, logContent, tail);
    },
  );
});

// --- RP-323 round 4 — a NON-key header never arms the block, swept at every
// offset, so a later FAIL identity is never swallowed ------------------------
//
// The single-offset version of this pin lives above, under "a NON-key BEGIN
// header crosses the open-header cap"; this sweeps every split offset for the
// same two header kinds, not only the one that crosses the open-header cap.

const expectNonArmingFailSweep = (header: string) => {
  return async () => {
    expect(
      header.length,
      'the header is too short for this sweep to cover any split offset at all',
    ).toBeGreaterThan(1);

    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(
      cwd,
      'pem-non-arming-sweep-runner.mjs',
      SWEEP_RUNNER_SOURCE,
    );

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        process.execPath,
        runnerPath,
        JSON.stringify({ mode: 'fail-sweep', header, exitCode: 1 }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    const missingOffsets: number[] = [];
    for (let offset = 1; offset < header.length; offset += 1) {
      if (!record!.data.failedTests.includes(`test/x.test.ts > k${offset}`)) {
        missingOffsets.push(offset);
      }
    }

    expect(
      missingOffsets,
      `the FAIL identity after offset(s) [${missingOffsets.join(', ')}] out of 1..${header.length - 1} ` +
        'was swallowed — a non-key BEGIN header wrongly armed the block at that split',
    ).toEqual([]);
  };
};

describe('RP-323 round 4 — a non-key BEGIN header never arms the block, swept at every offset', () => {
  it(
    'a CERTIFICATE header never swallows the FAIL line that follows it, at every split offset',
    { timeout: 30_000 },
    expectNonArmingFailSweep('-----BEGIN CERTIFICATE-----'),
  );

  it(
    'a PUBLIC KEY header never swallows the FAIL line that follows it, at every split offset',
    { timeout: 30_000 },
    expectNonArmingFailSweep('-----BEGIN PUBLIC KEY-----'),
  );
});

// --- RP-323 round 4 — a split END marker must still close the block, swept
// at every offset -------------------------------------------------------------
//
// Every sweep above splits a BEGIN header. This one re-arms the block with a
// normal (short) BEGIN header and body line, then splits the CLOSING
// `-----END RSA PRIVATE KEY-----` itself at every offset, and checks that the
// FAIL line after it is never swallowed — a BEGIN split and an END split are
// independent carries, and nothing above pins the END side at all.

describe('RP-323 round 4 — a split END marker still closes the block, swept at every offset', () => {
  it(
    'the FAIL line after a split END survives at every offset the split can land on',
    { timeout: 30_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(
        cwd,
        'pem-end-split-sweep-runner.mjs',
        SWEEP_RUNNER_SOURCE,
      );
      const header = pemHeader();
      const endText = '-----END RSA PRIVATE KEY-----';

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({ mode: 'end-sweep', header, endText, exitCode: 1 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const record = await latestCheckResult(runDir);
      const missingOffsets: number[] = [];
      for (let offset = 1; offset < endText.length; offset += 1) {
        if (!record!.data.failedTests.includes(`test/end.test.ts > k${offset}`)) {
          missingOffsets.push(offset);
        }
      }

      expect(
        missingOffsets,
        `the FAIL identity after END-split offset(s) [${missingOffsets.join(', ')}] out of 1..${endText.length - 1} ` +
          'was swallowed — a split END marker left the block wrongly armed at that split',
      ).toEqual([]);
    },
  );
});

// --- bounded time: a 20 MB single line of OSC-like noise --------------------
//
// RP-323 — a pin that the OSC gap above, once closed, must not be closed by
// something that scans unboundedly for a terminator that may never arrive.
// Many UNTERMINATED `ESC ]` openers (no BEL, no ST) in a single very large
// line is the adversarial input for exactly that failure mode: it is built
// INSIDE the child (never passed through argv) for the same reason
// `LONG_LINE_RUNNER_SOURCE` is — see that fixture's own comment.

const OSC_NOISE_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const bytes = Number(config.lineBytes ?? 0);
const opener = '\\u001b]';
const repeats = Math.ceil(bytes / opener.length);
process.stdout.write(opener.repeat(repeats).slice(0, bytes) + '\\n');
process.exit(Number(config.exitCode ?? 0));
`;

describe('a 20 MB single line of OSC-like noise (many unterminated ESC ] openers)', () => {
  it('finishes within a bounded time', { timeout: 30_000 }, async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'osc-noise-runner.mjs', OSC_NOISE_RUNNER_SOURCE);
    const start = Date.now();

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        process.execPath,
        runnerPath,
        JSON.stringify({ lineBytes: 20 * 1024 * 1024, exitCode: 1 }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(25_000);
  });
});

// --- bounded time: a 20 MB line exercising the open-header carry path ------
//
// Built INSIDE the child (never passed through argv) for the same reason
// `LONG_LINE_RUNNER_SOURCE` is — see that fixture's own comment.

const BEGIN_THEN_PADDING_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const bytes = Number(config.lineBytes ?? 0);
const opener = '-----BEGIN ';
const paddingBytes = Math.max(bytes - opener.length, 0);
process.stdout.write(opener + 'A'.repeat(paddingBytes) + '\\n');
process.exit(Number(config.exitCode ?? 0));
`;

const REPEATED_BEGIN_RUNNER_SOURCE = `
${READ_RUNNER_CONFIG}
const bytes = Number(config.lineBytes ?? 0);
const unit = '-----BEGIN ' + 'A'.repeat(4090);
const repeats = Math.ceil(bytes / unit.length);
process.stdout.write(unit.repeat(repeats).slice(0, bytes) + '\\n');
process.exit(Number(config.exitCode ?? 0));
`;

describe('a 20 MB single line of BEGIN followed only by padding (the open-header carry never closes)', () => {
  it('finishes within a bounded time', { timeout: 30_000 }, async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(
      cwd,
      'begin-then-padding-runner.mjs',
      BEGIN_THEN_PADDING_RUNNER_SOURCE,
    );
    const start = Date.now();

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        process.execPath,
        runnerPath,
        JSON.stringify({ lineBytes: 20 * 1024 * 1024, exitCode: 1 }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(25_000);
  });
});

describe('a 20 MB single line of repeated BEGIN openers, each padded to just under the 4096-character open-header cap', () => {
  it('finishes within a bounded time', { timeout: 30_000 }, async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(
      cwd,
      'repeated-begin-runner.mjs',
      REPEATED_BEGIN_RUNNER_SOURCE,
    );
    const start = Date.now();

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        process.execPath,
        runnerPath,
        JSON.stringify({ lineBytes: 20 * 1024 * 1024, exitCode: 1 }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(25_000);
  });
});

// --- a single line longer than the credential scan limit ---------------------
//
// RP-290 review round 1 — `findSecretValues` reads at most `DEFAULT_SCAN_LIMIT`
// (2 MiB) of the text it is given (`lib/secrets.mjs`'s own stated bound). A
// single output line longer than that, ending in a credential-shaped value
// past the 2 MiB mark, is invisible to the per-line secret scan today — the
// line passes through untouched, credential included. check-run needs its
// own length bound on a single line, independent of the credential scan,
// that replaces an over-long line with a marker rather than trusting the
// scan to have seen all of it.

describe('a single line longer than the credential scan limit', () => {
  it(
    'replaces an over-long line ending in a credential with a marker, never the credential, and finishes quickly',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'long-line-runner.mjs', LONG_LINE_RUNNER_SOURCE);
      const start = Date.now();

      await runCheckRun(
        [
          '--name',
          'unit',
          '--',
          process.execPath,
          runnerPath,
          JSON.stringify({
            longLineBytes: 3 * 1024 * 1024,
            longLineSuffix: GITHUB_PAT,
            exitCode: 1,
          }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;
      expect(elapsedMs).toBeLessThan(20_000);

      const record = await latestCheckResult(runDir);
      const logContent = await readFile(path.join(runDir, record!.data.log), 'utf8');
      const tail = record!.data.tail ?? '';

      expect(logContent, 'credential leaked into the log').not.toContain(GITHUB_PAT);
      expect(tail, 'credential leaked into the tail').not.toContain(GITHUB_PAT);
      expect(logContent).toMatch(/\[redacted: line over \d+ bytes\]/);
    },
  );
});

// --- a tail whose final line is itself very long -----------------------------
//
// RP-290 review round 1 — `buildTail` trims by shifting WHOLE lines off the
// front until the joined text fits `TAIL_MAX_BYTES`. When the last surviving
// line is itself longer than `TAIL_MAX_BYTES`, that shift-loop removes it
// too — the only line left — and the tail comes back EMPTY, discarding the
// one line a reader needed most (the assertion). The fix has to trim WITHIN
// a line that is itself over the cap, not just drop it.

describe('a tail whose final line is itself longer than the tail byte cap', () => {
  it('keeps the tail non-empty, within the byte cap, and ending with the tail of the long assertion line', async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const longAssertion = `AssertionError: ${'x'.repeat(9000)}`;

    await runCheckRun(
      [
        '--name',
        'unit',
        '--',
        ...runnerCommand(runnerPath, {
          lines: [' FAIL  test/a.test.ts > s > t', longAssertion],
          exitCode: 1,
        }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const record = await latestCheckResult(runDir);
    const tail = record!.data.tail ?? '';

    expect(tail.length, 'the tail came back empty').toBeGreaterThan(0);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(8192);
    expect(tail.endsWith(longAssertion.slice(-100)), tail.slice(-120)).toBe(true);
  });
});

// --- --timeout kills the whole process tree, not only the direct child -----
//
// RP-290 review round 1 — `child.kill('SIGKILL')` on timeout kills only the
// DIRECT child check-run spawned. A check command that itself spawns a
// worker/child process (a test runner spawning workers is the ordinary
// shape) leaves that descendant running as an orphan once the direct child
// is gone — exactly the shape a hung worker process leaks across runs.

describe('--timeout kills the whole process tree, not only the direct child', () => {
  it(
    'a grandchild process spawned by the checked command is no longer alive after check-run returns',
    { timeout: 20_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const parentPath = await writeFixture(cwd, 'parent.mjs', PARENT_SOURCE);
      const pidFile = path.join(cwd, 'grandchild.pid');

      const start = Date.now();
      await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--',
          process.execPath,
          parentPath,
          grandchildPath,
          pidFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;
      expect(elapsedMs).toBeLessThan(15_000);

      // The grandchild writes its own pid almost immediately; poll briefly
      // rather than assuming it has already landed on disk.
      let pidText = '';
      for (let i = 0; i < 30 && pidText === ''; i += 1) {
        try {
          pidText = (await readFile(pidFile, 'utf8')).trim();
        } catch {
          // not written yet
        }
        if (pidText === '') await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pidText, 'the grandchild never wrote its pid file').not.toBe('');
      const grandchildPid = Number(pidText);

      const isAlive = (): boolean => {
        try {
          process.kill(grandchildPid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // Allow up to ~3s of polling after check-run has already returned.
      let alive = isAlive();
      for (let i = 0; i < 30 && alive; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        alive = isAlive();
      }
      expect(alive, `grandchild pid ${grandchildPid} is still alive`).toBe(false);
    },
  );
});

// --- an interrupt sent to check-run itself, not its process group ----------
//
// RP-290 review round 2 — check-run installs no `SIGINT` handler today, so
// Node's own default action applies: the process is torn down immediately by
// the kernel, the `finally` block that removes the capture temp files never
// runs, and — because the checked command is spawned `detached: true` (its
// OWN process group, exactly so a `--timeout` kill can target the whole tree
// without also targeting check-run's own callers) — a SIGINT sent to check-run
// alone never reaches that child at all. An operator hitting Ctrl-C on a
// required check would leave the check still running to completion in the
// background and a temp file behind. Fixed shape: check-run installs its own
// `SIGINT` handler, kills the checked command's whole tree the same way
// `--timeout` already does, cleans up its capture files, and exits — well
// under the ~6s the fixture below would otherwise still be running for.

/**
 * Writes its own pid to `pidFile` immediately (the poll below needs it before
 * the interrupt is even sent), then after ~6s writes `markerFile` and exits
 * cleanly — the fixture never reaches that write if it is killed first.
 */
const SIGINT_FIXTURE_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
const markerFile = process.argv[3];
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {
  writeFileSync(markerFile, 'done');
  process.exit(0);
}, 6000);
`;

describe('an interrupt (SIGINT) delivered to check-run itself, not its process group', () => {
  it(
    'kills the checked command and removes its own capture files, rather than dying immediately and leaking both',
    { timeout: 20_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const captureTmpDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-capture-'));
      const fixturePath = await writeFixture(cwd, 'sigint-fixture.mjs', SIGINT_FIXTURE_SOURCE);
      const pidFile = path.join(cwd, 'checked-command.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const spawnStart = Date.now();
      const checkRunProcess = spawn(
        process.execPath,
        [CHECK_RUN, '--name', 'unit', '--', process.execPath, fixturePath, pidFile, markerFile],
        {
          cwd,
          env: hermeticEnv({
            RIG_RUN_DIR: runDir,
            TMPDIR: captureTmpDir,
            TEMP: captureTmpDir,
            TMP: captureTmpDir,
          }),
        },
      );

      // The checked command writes its own pid almost immediately; poll
      // briefly rather than assuming it has already landed on disk.
      let pidText = '';
      for (let i = 0; i < 30 && pidText === ''; i += 1) {
        try {
          pidText = (await readFile(pidFile, 'utf8')).trim();
        } catch {
          // not written yet
        }
        if (pidText === '') await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pidText, 'the checked command never wrote its pid file').not.toBe('');
      const checkedCommandPid = Number(pidText);

      await new Promise((resolve) => setTimeout(resolve, 1000));
      // check-run's OWN pid, never the negative/group form — the whole point
      // is that check-run itself must propagate the kill to its child's tree,
      // because the child sits in a DIFFERENT process group and a SIGINT
      // aimed only at check-run would never reach it on its own.
      process.kill(checkRunProcess.pid!, 'SIGINT');

      const killedAt = Date.now();
      await new Promise<void>((resolve) => checkRunProcess.on('close', () => resolve()));
      const exitElapsedMs = Date.now() - killedAt;
      expect(exitElapsedMs, 'check-run did not exit within ~3s of being interrupted').toBeLessThan(
        3000,
      );

      // Wait out the fixture's own ~6s delay (measuring from the ORIGINAL
      // spawn, not from the interrupt) before checking the marker never
      // appeared — a marker written after check-run already exited would
      // prove the checked command kept running unattended.
      const remainingMs = 7000 - (Date.now() - spawnStart);
      if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, remainingMs));

      let markerWritten = true;
      try {
        await readFile(markerFile, 'utf8');
      } catch {
        markerWritten = false;
      }
      expect(
        markerWritten,
        'the checked command finished and wrote its marker — it kept running after the interrupt',
      ).toBe(false);

      const isAlive = (): boolean => {
        try {
          process.kill(checkedCommandPid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(isAlive(), `checked command pid ${checkedCommandPid} is still alive`).toBe(false);

      const leftover = (await readdir(captureTmpDir)).filter((name) =>
        name.startsWith('check-run-'),
      );
      expect(leftover, leftover.join(', ')).toEqual([]);
    },
  );
});

// --- a signal arriving AFTER the child closes, during read-back -------------
//
// RP-295 (RP-290 review follow-up, item B) — `removeInterruptHandlers()`
// runs immediately once the checked command's own `close`/`error` event
// resolves — BEFORE the two capture files are read back
// (`passThroughAndProcess`) and unlinked (the outer `finally`). A
// SIGINT/SIGTERM landing in that window is no longer caught by this
// process's own handler: Node's default action tears the process down
// immediately, and the capture temp files it was about to remove are left
// behind. The window is normally too narrow to hit from outside reliably —
// this needs a deterministic seam to land the signal inside it rather than
// racing real disk I/O. `DELAY_READBACK_PRELOAD_SOURCE` below is a
// TEST-OWNED fixture (no production file is touched) loaded with `node
// --import`: it monkeypatches `fs.createReadStream` for the CHILD `node`
// process only (the one running check-run.mjs, which this file only ever
// spawns), via `node:module`'s own `syncBuiltinESMExports` — the same
// technique `content-blind-revalidation.test.ts` already uses (there,
// in-process, to patch `readFileSync` before a dynamic `import()`) — so the
// FIRST read-back call blocks for a caller-controlled delay
// (`CHECK_RUN_TEST_READBACK_DELAY_MS`) before it ever reaches the real file.

const DELAY_READBACK_PRELOAD_SOURCE = `
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';

const delayMs = Number(process.env.CHECK_RUN_TEST_READBACK_DELAY_MS || '0');
if (delayMs > 0) {
  const require = createRequire(import.meta.url);
  const fs = require('node:fs');
  const realCreateReadStream = fs.createReadStream;
  fs.createReadStream = (...args) => {
    const proxy = new PassThrough();
    // Deliberately NOT unref()'d: check-run.mjs's own entry point ends in a
    // top-level await (\`process.exitCode = await runCheck(parsed);\`), and an
    // unref'd timer does not count as pending event-loop work — with nothing
    // else keeping the loop alive, Node treats the still-unsettled await as
    // "Unsettled Top-Level Await" and exits with code 13 almost immediately,
    // never actually waiting out the delay this preload exists to create.
    setTimeout(() => {
      const real = realCreateReadStream(...args);
      real.on('error', (error) => proxy.destroy(error));
      real.pipe(proxy);
    }, delayMs);
    return proxy;
  };
  syncBuiltinESMExports();
}
`;

describe('a signal arriving after the checked command closes, before read-back finishes', () => {
  it(
    'still removes the capture temp files when SIGINT arrives in that window',
    { timeout: 20_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const captureTmpDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-capture-'));
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
      const preloadPath = await writeFixture(
        cwd,
        'delay-readback-preload.mjs',
        DELAY_READBACK_PRELOAD_SOURCE,
      );

      const checkRunProcess = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          CHECK_RUN,
          '--name',
          'unit',
          '--',
          ...runnerCommand(runnerPath, { lines: ['hello'], exitCode: 0 }),
        ],
        {
          cwd,
          env: hermeticEnv({
            RIG_RUN_DIR: runDir,
            TMPDIR: captureTmpDir,
            TEMP: captureTmpDir,
            TMP: captureTmpDir,
            CHECK_RUN_TEST_READBACK_DELAY_MS: '5000',
          }),
        },
      );

      // The checked command (RUNNER_SOURCE, no sleep configured) exits
      // almost immediately; the 5s artificial read-back delay above
      // guarantees check-run is still awaiting the FIRST
      // `passThroughAndProcess` call — past `removeInterruptHandlers()`,
      // past the capture fds' `closeSync`, and short of the `finally` that
      // unlinks the capture files — well before this fixed wait elapses.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      process.kill(checkRunProcess.pid!, 'SIGINT');

      await new Promise<void>((resolve) => checkRunProcess.on('close', () => resolve()));

      const leftover = (await readdir(captureTmpDir)).filter((name) =>
        name.startsWith('check-run-'),
      );
      expect(
        leftover,
        `capture files leaked after a SIGINT during read-back: ${leftover.join(', ')}`,
      ).toEqual([]);
    },
  );
});

// --- a SIGINT arriving after the direct child closes must still kill a -----
// --- leftover process in its OWN process group (RP-295 gate round 3,    ---
// --- blocker C) ---------------------------------------------------------
//
// RP-295 gate round 2 added, inside `onInterrupt`: `if (!childClosed)
// killChildTree(child);` — its own comment reasons that once the child has
// closed there is "no process (tree) left to kill", so the call would be a
// harmless no-op or, worse, hit a DIFFERENT process the OS has since reused
// that pid for. That reasoning holds for the DIRECT child's own pid, but
// `killChildTree` on POSIX never signals that pid alone — it signals the
// WHOLE PROCESS GROUP (`process.kill(-child.pid, 'SIGKILL')`, the module
// header's "Timeout kills the whole process tree"), spawned `detached: true`
// exactly so a hung WORKER the checked command spawned is killed along with
// it. A process group is not torn down the moment its LEADER (the direct
// child) exits — it persists for as long as ANY member is still alive, and
// POSIX never reuses a process-group id while a member of it still lives, so
// the "different process reusing the pid" risk the comment names does not
// apply to the GROUP id the way it does to a single pid. A checked command
// that backgrounds a worker and exits itself — an ordinary shape (a shell's
// own `&` job control; a runner that detaches a long-lived watcher) — leaves
// that worker alive in the SAME group, and this guard now refuses to kill it
// the moment a SIGINT lands after the direct child has already closed,
// exactly the leak `killChildTree` exists to prevent. Controller decision
// (gate round 3): REVERT the guard to base (pre-round-2) behaviour —
// `killChildTree(child)` unconditionally, every time `onInterrupt` runs.
//
// This reuses the SAME deterministic seam as "a signal arriving after the
// checked command closes, before read-back finishes" above
// (`DELAY_READBACK_PRELOAD_SOURCE`, `CHECK_RUN_TEST_READBACK_DELAY_MS`) to
// land the SIGINT inside the narrow window after the direct child has
// closed but before cleanup has finished, and the SAME
// spawn-a-same-group-grandchild shape as "--timeout kills the whole process
// tree, not only the direct child" above (`GRANDCHILD_SOURCE`) for the
// leftover process itself — except here the DIRECT child exits immediately
// after spawning it, rather than being killed by a `--timeout`.

/** Spawns a grandchild in its OWN (inherited) process group — no `detached` of its own — then exits immediately, well before any interrupt this test sends. */
const CLOSING_PARENT_SOURCE = `
import { spawn } from 'node:child_process';
const grandchildPath = process.argv[2];
const pidFile = process.argv[3];
spawn(process.execPath, [grandchildPath, pidFile], { stdio: 'ignore' });
process.exit(0);
`;

describe('a SIGINT arriving after the direct child has closed must still kill a leftover process in its OWN process group', () => {
  it(
    "kills a still-alive backgrounded process from the checked command's own process group, even though the direct child already closed",
    { timeout: 20_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const parentPath = await writeFixture(cwd, 'closing-parent.mjs', CLOSING_PARENT_SOURCE);
      const preloadPath = await writeFixture(
        cwd,
        'delay-readback-preload.mjs',
        DELAY_READBACK_PRELOAD_SOURCE,
      );
      const pidFile = path.join(cwd, 'grandchild.pid');

      const checkRunProcess = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          CHECK_RUN,
          '--name',
          'unit',
          '--',
          process.execPath,
          parentPath,
          grandchildPath,
          pidFile,
        ],
        {
          cwd,
          env: hermeticEnv({
            RIG_RUN_DIR: runDir,
            CHECK_RUN_TEST_READBACK_DELAY_MS: '5000',
          }),
        },
      );

      // The grandchild writes its own pid almost immediately, and the direct
      // child (CLOSING_PARENT_SOURCE) exits right after spawning it — poll
      // briefly for the pid file rather than assuming it has already landed.
      let pidText = '';
      for (let i = 0; i < 30 && pidText === ''; i += 1) {
        try {
          pidText = (await readFile(pidFile, 'utf8')).trim();
        } catch {
          // not written yet
        }
        if (pidText === '') await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pidText, 'the grandchild never wrote its pid file').not.toBe('');
      const grandchildPid = Number(pidText);

      // The direct child closes almost immediately; the 5s artificial
      // read-back delay guarantees check-run is still inside the window
      // between the child's own `close` event and this run's cleanup —
      // the direct child has already closed by the time this SIGINT lands.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      process.kill(checkRunProcess.pid!, 'SIGINT');

      await new Promise<void>((resolve) => checkRunProcess.on('close', () => resolve()));

      const isAlive = (): boolean => {
        try {
          process.kill(grandchildPid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // Allow up to ~3s of polling after check-run has already returned.
      let alive = isAlive();
      for (let i = 0; i < 30 && alive; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        alive = isAlive();
      }
      expect(
        alive,
        `a leftover process (pid ${grandchildPid}) from the checked command's own process group ` +
          'was still alive after a SIGINT arriving once the direct child had already closed — ' +
          'the process-group kill was skipped',
      ).toBe(false);
    },
  );
});

// --- documented limits (RP-295 triage of RP-290 review advisories) ----------
//
// Each test below asserts that the module HEADER states a specific,
// already-decided limit — never that the underlying behaviour changes. Per
// `.claude/rules/invariants.md`'s "state the limits, and test them": a
// limits comment is the module's own claim about how far it can be trusted,
// and nothing checks prose on its own, so it drifts unless something reads
// it back. These are DECLINE-with-a-stated-limit outcomes from the RP-295
// triage, not TAKE fixes — see the journal / PR description for the
// per-item reasoning.

describe('the module header states its own backpressure limit (RP-295, item D)', () => {
  // `passThroughAndProcess` calls `dest.write(chunk)` without ever checking
  // its return value or pausing `readStream` on backpressure. The header
  // currently claims "never loading the whole thing into memory at once"
  // with no caveat for a slow/stalled DESTINATION
  // reader (the caller's own stdout/stderr) — that promise holds for the
  // bounded, chunk-at-a-time SOURCE read, but not for how much unflushed
  // data can queue at the destination end when it cannot keep up. A cheap,
  // non-flaky, in-scope (test-file-only) reproduction of the memory bound
  // itself was not available without either exporting `passThroughAndProcess`
  // for direct unit testing or a real multi-hundred-MB stalled-pipe/RSS
  // measurement (cross-platform-fragile, and heavy for this suite) — both
  // implementation changes outside a test-writer's scope — so this item is
  // declined with a stated limit instead of a behavioural fix.
  it('names that a stalled destination reader is not memory-bounded, since dest.write() backpressure is not honoured', async () => {
    const source = await readFile(CHECK_RUN, 'utf8');
    expect(
      source,
      'the header still claims "never loading the whole thing into memory at once" with no caveat for a stalled/slow destination reader — passThroughAndProcess calls dest.write(chunk) without checking its return value or pausing the source stream on backpressure',
    ).toMatch(/backpressure/i);
  });
});

describe('the CMD_PATH_META_CHARS comment correctly describes what JS \\s matches (RP-295, item G)', () => {
  it('does not attribute Unicode-whitespace matching to the u flag, and names U+2028, U+2029 and U+FEFF alongside the Space_Separator set', async () => {
    const source = await readFile(CHECK_RUN, 'utf8');
    expect(
      source,
      'the comment still reads "`u`-flagged `\\s`" — JS `\\s` matches the same WhiteSpace/LineTerminator set with or without the u flag; the flag has nothing to do with it',
    ).not.toContain('`u`-flagged `\\s`');
    expect(
      source,
      "the comment's own list of what \\s matches omits U+2028 (LINE SEPARATOR), which \\s DOES match as a line terminator",
    ).toContain('U+2028');
    expect(
      source,
      "the comment's own list of what \\s matches omits U+2029 (PARAGRAPH SEPARATOR), which \\s DOES match as a line terminator",
    ).toContain('U+2029');
    expect(
      source,
      "the comment's own list of what \\s matches omits U+FEFF (ZERO WIDTH NO-BREAK SPACE / BOM), which \\s DOES match",
    ).toContain('U+FEFF');
  });
});

describe('declined RP-290 review advisories, each pinned as a one-line header limit (RP-295)', () => {
  it('states that a journalled check-result does not itself wire the check into the gate-stop-dod Definition-of-Done gate', async () => {
    const source = await readFile(CHECK_RUN, 'utf8');
    expect(
      source,
      'the header never mentions gate-stop-dod or dod-checks.json — a reader could assume a journalled check-result is automatically enforced by the stop gate, when wiring it in is a separate, config-driven step',
    ).toMatch(/gate-stop-dod|dod-checks\.json/);
  });

  it('documents the trade-off that the cmd.exe batch-path allowlist also refuses ordinary, SAFE non-ASCII punctuation', async () => {
    const source = await readFile(CHECK_RUN, 'utf8');
    expect(
      source,
      'the header documents Unicode letters/marks/numbers passing the allowlist, but never states that an ordinary, SAFE non-ASCII punctuation mark (a typographic apostrophe as in "O’Brien", full-width brackets) is refused too, not only an unsafe shape',
    ).toMatch(/non-ASCII punctuation|typographic apostrophe|full-width/i);
  });

  it('states that the macOS /private-prefix rule reads process.platform directly and has no non-darwin test coverage', async () => {
    const source = await readFile(CHECK_RUN, 'utf8');
    expect(
      source,
      'the header documents the /private-prefix rule itself but never states that DARWIN is read from process.platform directly (not injectable), so the rule has no test coverage off macOS',
    ).toMatch(/not injectable|cannot be exercised|no non-darwin|untestable off (macOS|darwin)/i);
  });

  it('states that relativize strips only the FIRST matching prefix candidate per value', async () => {
    const source = await readFile(CHECK_RUN, 'utf8');
    expect(
      source,
      'relativize returns as soon as ONE candidate prefix matches — a value carrying TWO differently-spelled absolute forms of cwd (e.g. the raw cwd and its realpath) on the same line has only the first found form stripped; the header never states this',
    ).toMatch(/only the first matching prefix|first matching prefix candidate/i);
  });
});

// --- wired into Core ---------------------------------------------------------

describe('check-run.mjs is wired into Core', () => {
  it('layers.json lists the script under the process (Core) array', async () => {
    const manifest = JSON.parse(
      await readFile(path.join(universalDir, 'layers.json'), 'utf8'),
    ) as Record<string, string[]>;
    expect(manifest['process']).toContain('.claude/scripts/check-run.mjs');
  });
});

// Silence "unused import" if a future edit trims mkdir/writeFile usage above —
// both are used by writeFixture; mkdir is kept available for any fixture that
// later needs a nested directory.
void mkdir;
