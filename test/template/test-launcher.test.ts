import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { symlinksAvailable, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

// RP-666 — `scripts/test-launcher.mjs` gives every full-suite invocation an
// isolated, launcher-owned temp root instead of the shared OS TMPDIR: a
// fresh `<base>/rig-test-run-<id>/` the child's TMPDIR/TMP/TEMP point at,
// removed after the run (success, failure, SIGTERM) with the child's exit
// code preserved; a later start reclaims only roots it can PROVE are its
// own and stale, never an unowned, symlinked, live or ambiguous one; and a
// free-space preflight on the fixture volume refuses with a named ENOSPC
// diagnosis before any worker spawns. Invoked as
// `node scripts/test-launcher.mjs -- <command> [args…]`.
//
// Contract pinned here, concretely (the controller's brief, not yet
// confirmed against the Jira item's own text — this agent has no Jira
// reader):
//   - root layout: `<base>/rig-test-run-<id>/.rig-test-root.json` =
//     `{ launcher: 'rig-test-launcher', pid, hostname, startedAt }`, where
//     `pid`/`hostname` name the LAUNCHER process itself (the owner), not the
//     wrapped command — so a later run can ask the OS, by pid and hostname,
//     whether the owner is still alive. `TMPDIR`/`TMP`/`TEMP` for the child
//     are exactly `<root>/tmp`.
//   - env seams: `RIG_TEST_LAUNCHER_BASE` replaces `os.tmpdir()`,
//     `RIG_TEST_MIN_FREE_BYTES` sets the preflight threshold,
//     `RIG_TEST_FAKE_FREE_BYTES` fakes the measured free space.
//   - diagnostics: `<base>/rig-test-diagnostics/<id>.log`, the same `<id>` as
//     the removed root, bounded to DIAGNOSTICS_BOUND_BYTES (a tail of the
//     child's stderr, not a head) — pinned at 64 KiB below; outside the
//     disposable root, so it survives the root's removal.
//   - SIGTERM to the launcher: the child process tree is stopped and the
//     root removed before the launcher itself exits 143 (128 + SIGTERM's 15)
//     — pinned, not derived; a bare uncaught-signal exit would report
//     `code === null, signal === 'SIGTERM'` instead, which is NOT this.
//   - reclaim at the next start only ever removes a `rig-test-run-*` entry
//     that has a readable, well-formed marker naming this launcher, on this
//     host, whose pid is provably dead. Every other shape — no marker, a
//     live pid, another launcher, another hostname, unparsable JSON, or a
//     symlink (never followed) — is left untouched, and a case 4 test always
//     pairs its one differing attribute against a fresh dead-pid control in
//     the SAME base, so "sweep nothing" or "sweep everything" both go red.
//   - the diagnostics directory itself is never swept: a file already there
//     from an earlier run survives a later launcher start untouched.
//
// Independent oracle (invariants.md): every expected value below is typed by
// hand; a fixture's own liveness is checked by the TEST itself via
// `process.kill(pid, 0)`, and the launcher's owner pid/hostname are compared
// against what the TEST's own `spawn()` and `os.hostname()` already know —
// never against what the launcher claims about itself through some other
// channel.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHER = path.join(repoRoot, 'scripts', 'test-launcher.mjs');

const DIAGNOSTICS_BOUND_BYTES = 64 * 1024;

type LaunchOutcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

/** Caps what this TEST retains of the launcher's own stdout/stderr — the
 * child's own flood (case 2) is bounded by the launcher's diagnostics file,
 * not by what the launcher happens to echo to its own streams, but nothing
 * here should do unbounded work either way. */
const MAX_CAPTURED_BYTES = 4 * 1024 * 1024;

function capture(stream: NodeJS.ReadableStream): () => string {
  let data = '';
  stream.on('data', (chunk: Buffer) => {
    if (data.length < MAX_CAPTURED_BYTES) data += chunk.toString('utf8');
  });
  return () => data;
}

/** Spawns the launcher and returns both the live child (for signalling and
 * its own `pid`) and a promise that resolves with the full outcome on close. */
function spawnLauncher(
  args: string[],
  env: NodeJS.ProcessEnv,
): { child: ReturnType<typeof spawn>; done: Promise<LaunchOutcome> } {
  const child = spawn(process.execPath, [LAUNCHER, ...args], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = capture(child.stdout!);
  const stderr = capture(child.stderr!);
  const done = new Promise<LaunchOutcome>((resolve) => {
    child.on('close', (code, signal) =>
      resolve({ code, signal, stdout: stdout(), stderr: stderr() }),
    );
  });
  return { child, done };
}

const runLauncher = (args: string[], env: NodeJS.ProcessEnv): Promise<LaunchOutcome> =>
  spawnLauncher(args, env).done;

/** A clean env for one invocation: strips every seam this script reads (and
 * anything a `test:unit`-wrapping launcher around THIS vitest run may have
 * set) before applying the test's own overrides, so no run ever inherits
 * another's base, threshold or fake free-space figure. */
function launcherEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    'RIG_TEST_LAUNCHER_BASE',
    'RIG_TEST_MIN_FREE_BYTES',
    'RIG_TEST_FAKE_FREE_BYTES',
    'TMPDIR',
    'TMP',
    'TEMP',
  ]) {
    delete env[key];
  }
  // '1', not '0': a launcher parsing the threshold with `Number(x) || default`
  // would silently fall back to its own default on a literal zero, and every
  // test but the free-space ones would then depend on real free disk without
  // that drifting into view.
  return { ...env, RIG_TEST_MIN_FREE_BYTES: '1', ...overrides };
}

/** Polls `predicate` (sync, cheap) until true or `timeoutMs` elapses. */
async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitUntil: timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Like `waitUntil`, but also races the launcher's own exit: with the
 * script missing (or any other early failure) the launcher exits almost at
 * once and the wrapped child never runs, so a plain file-poll would just
 * burn its whole timeout before reporting a generic "timed out" — this
 * fails the instant `done` settles instead, with the launcher's own
 * exit code and stderr in the message.
 */
async function waitForOrExit(
  predicate: () => boolean,
  done: Promise<LaunchOutcome>,
  timeoutMs = 5000,
): Promise<void> {
  let exited: LaunchOutcome | undefined;
  done.then((outcome) => {
    exited = outcome;
  });
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (exited) {
      throw new Error(
        `launcher exited (code=${exited.code}, signal=${exited.signal}) before the condition was met: ${exited.stderr}`,
      );
    }
    if (Date.now() >= deadline) throw new Error('waitForOrExit: timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Races `promise` against a timer so a launcher that never closes (held
 * pipes, a crash that leaves stdio open) fails fast with a clear reason
 * instead of silently burning the whole test's own timeout. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]);
}

/** Every `rig-test-run-*` entry directly under `dir` (lstat — never resolves a symlink). */
async function rootEntries(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => name.startsWith('rig-test-run-'));
}

// --- the fixture child: one configurable script, written once -------------

/**
 * Reads a JSON config from argv[2] and, in order: installs a no-op SIGTERM
 * handler when `config.ignoreTerm` (and does the same to a non-detached
 * grandchild when `config.grandchildPidFile` is given, so a tree-wide kill is
 * actually exercised rather than one pid dying on its own), writes its own
 * pid to `config.pidFile` (so the TEST can check liveness independently),
 * reads the owner marker from `<root>/.rig-test-root.json` (root = the
 * parent of its own TMPDIR), probes the tmp dir with a real write, and
 * writes `{ tmp, root, marker, pid, envTmp, probeOk, probePath }` to
 * `config.reportPath` (outside the root, so it survives the root's
 * removal). Then, optionally, waits for `config.waitForFile` to appear,
 * floods stderr between two sentinels (`config.floodBytes`), sleeps
 * `config.sleepMs`, and exits `config.exitCode ?? 0`.
 */
const FIXTURE_CHILD_SOURCE = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const config = JSON.parse(process.argv[2] ?? '{}');

if (config.ignoreTerm) process.on('SIGTERM', () => {});
if (config.pidFile) writeFileSync(config.pidFile, String(process.pid));

if (config.grandchildPidFile) {
  // Deliberately NOT detached: it stays in the same process group this
  // process (and the launcher's own child) is in, so the launcher can only
  // prove it stops the whole tree by actually reaching down to it — a
  // detached/setsid escapee is a stated limit of this fixture, not a case it
  // claims to cover.
  spawn(
    process.execPath,
    [process.argv[1], JSON.stringify({ pidFile: config.grandchildPidFile, ignoreTerm: true, sleepMs: 120000 })],
    { stdio: 'ignore' },
  );
}

const envTmp = {
  TMPDIR: process.env.TMPDIR || null,
  TMP: process.env.TMP || null,
  TEMP: process.env.TEMP || null,
};
const tmp = envTmp.TMPDIR || envTmp.TMP || envTmp.TEMP || '';
const root = tmp ? path.dirname(tmp) : '';
let marker = null;
if (root) {
  try {
    marker = JSON.parse(readFileSync(path.join(root, '.rig-test-root.json'), 'utf8'));
  } catch {
    marker = null;
  }
}

let probeOk = false;
let probePath = '';
if (tmp) {
  try {
    probePath = path.join(tmp, 'probe-' + process.pid + '.txt');
    writeFileSync(probePath, 'probe');
    probeOk = existsSync(probePath);
  } catch {
    probeOk = false;
  }
}

if (config.reportPath) {
  writeFileSync(
    config.reportPath,
    JSON.stringify({ tmp, root, marker, pid: process.pid, envTmp, probeOk, probePath }),
  );
}

function proceed() {
  if (config.floodBytes) {
    process.stderr.write('STDERR-START-SENTINEL\\n');
    process.stderr.write('X'.repeat(config.floodBytes));
    process.stderr.write('\\nSTDERR-END-SENTINEL\\n');
    // Never call process.exit() right after a large write: on a piped
    // stream it truncates the queue instead of draining it (measured: a
    // 1 MiB write immediately followed by exit() delivered only one pipe
    // buffer, about 64 KiB, and never delivered the trailing sentinel at
    // all). Setting exitCode and returning lets the event loop drain the
    // streams and exit on its own.
    process.exitCode = config.exitCode ?? 0;
    return;
  }
  if (config.sleepMs) {
    setTimeout(() => process.exit(config.exitCode ?? 0), config.sleepMs);
  } else {
    process.exit(config.exitCode ?? 0);
  }
}

if (config.waitForFile) {
  const deadline = Date.now() + 10000;
  const tick = () => {
    if (existsSync(config.waitForFile) || Date.now() >= deadline) return proceed();
    setTimeout(tick, 25);
  };
  tick();
} else {
  proceed();
}
`;

let fixtureRoot: string;
let childScript: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(path.join(await realpath(tmpdir()), 'rp666-fixtures-'));
  childScript = path.join(fixtureRoot, 'child.mjs');
  await writeFile(childScript, FIXTURE_CHILD_SOURCE);
});

afterAll(async () => {
  await removeFixture(fixtureRoot);
});

const childCommand = (config: Record<string, unknown>): string[] => [
  process.execPath,
  childScript,
  JSON.stringify(config),
];

/** A pid that was real a moment ago and is provably dead now — never a
 * guessed number, which could collide with something actually alive. */
async function deadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const { pid } = proc;
    proc.on('exit', () => {
      if (pid === undefined) {
        reject(new Error('spawned fixture process reported no pid'));
        return;
      }
      resolve(pid);
    });
    proc.on('error', reject);
  });
}

const validMarkerJSON = (pid: number, overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    launcher: 'rig-test-launcher',
    pid,
    hostname: hostname(),
    startedAt: new Date().toISOString(),
    ...overrides,
  });

/** Creates `<base>/<dirName>/tmp` and, unless `marker` is null, writes it as
 * the `.rig-test-root.json` content verbatim (so a deliberately malformed
 * string can be passed). Returns the root's full path. */
async function writeStaleRoot(dirName: string, marker: string | null): Promise<string> {
  const rootPath = path.join(base, dirName);
  await mkdir(path.join(rootPath, 'tmp'), { recursive: true });
  if (marker !== null) await writeFile(path.join(rootPath, '.rig-test-root.json'), marker);
  return rootPath;
}

let base: string;
let workDir: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(await realpath(tmpdir()), 'rp666-base-'));
  workDir = await mkdtemp(path.join(await realpath(tmpdir()), 'rp666-work-'));
});

afterEach(async () => {
  await removeFixture(base);
  await removeFixture(workDir);
});

describe('scripts/test-launcher.mjs: running the wrapped command', () => {
  it('isolates the child under a fresh rig-test-run-* root under the base, and exits 0 on success', async () => {
    const reportPath = path.join(workDir, 'report.json');
    const { child, done } = spawnLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );
    // The independent oracle for the marker's `pid`: this test's own spawn()
    // already knows the launcher process's real pid — never ask the launcher
    // about itself through any other channel.
    const launcherPid = child.pid;
    const outcome = await done;

    expect(outcome.code, outcome.stderr).toBe(0);

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
      tmp: string;
      root: string;
      marker: { launcher: string; pid: number; hostname: string; startedAt: unknown } | null;
      pid: number;
    };

    expect(path.dirname(report.root)).toBe(base);
    expect(path.basename(report.root)).toMatch(/^rig-test-run-.+$/);
    expect(report.tmp).toBe(path.join(report.root, 'tmp'));

    expect(report.marker).not.toBeNull();
    expect(report.marker?.launcher).toBe('rig-test-launcher');
    expect(report.marker?.hostname).toBe(hostname());
    expect(typeof report.marker?.startedAt).not.toBe('undefined');

    expect(
      report.marker?.pid,
      'the marker names the LAUNCHER process, not the wrapped command',
    ).toBe(launcherPid);

    expect(await rootEntries(base)).toEqual([]);
  });

  it('keeps the root path short: the run id is at most 12 characters', async () => {
    const reportPath = path.join(workDir, 'report.json');
    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(0);

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
    const RUN_PREFIX_LENGTH = 'rig-test-run-'.length;
    expect(
      path.basename(report.root).length,
      `root basename "${path.basename(report.root)}" must be no more than ${RUN_PREFIX_LENGTH + 12} characters (prefix + a 12-character id)`,
    ).toBeLessThanOrEqual(RUN_PREFIX_LENGTH + 12);
  });

  it('removes its root when the child command cannot be spawned', async () => {
    const missingCommand = '/definitely-not-a-real-command-rp666';
    const outcome = await runLauncher(
      ['--', missingCommand],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(
      await rootEntries(base),
      'no root may be left behind when the child never started',
    ).toEqual([]);
    expect(
      outcome.code,
      'a spawn failure must still exit nonzero, never null/signal',
    ).not.toBeNull();
    expect(outcome.code).not.toBe(0);
    expect(
      outcome.stderr,
      'the failure must name itself (the launcher’s own error prefix, not a raw crash dump) and the command that could not run',
    ).toMatch(/^test-launcher: /m);
    expect(outcome.stderr).toContain(missingCommand);
  });

  it('sets TMPDIR, TMP and TEMP all to the same writable root-owned directory', async () => {
    const reportPath = path.join(workDir, 'report.json');
    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(0);

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
      tmp: string;
      envTmp: { TMPDIR: string | null; TMP: string | null; TEMP: string | null };
      probeOk: boolean;
      probePath: string;
    };

    // All three variables, not just whichever one the child happened to
    // read first — a launcher that sets only TMPDIR would pass every OTHER
    // assertion in this file while silently leaking the real TMP/TEMP.
    expect(report.envTmp.TMPDIR).toBe(report.tmp);
    expect(report.envTmp.TMP).toBe(report.tmp);
    expect(report.envTmp.TEMP).toBe(report.tmp);

    // The child actually wrote into the directory, proving it exists and is
    // writable — not just that an env var happens to name a path.
    expect(report.probeOk, 'the child must be able to write a file under its own TMPDIR').toBe(
      true,
    );
    expect(path.dirname(report.probePath)).toBe(report.tmp);
  });

  it('propagates the child exit code on failure, removes the root, and writes bounded diagnostics outside it', async () => {
    const reportPath = path.join(workDir, 'report.json');
    const floodBytes = 16 * DIAGNOSTICS_BOUND_BYTES;
    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 3, floodBytes })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code).toBe(3);
    expect(await rootEntries(base)).toEqual([]);

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
    const id = path.basename(report.root).replace(/^rig-test-run-/, '');
    const diagDir = path.join(base, 'rig-test-diagnostics');
    const diagPath = path.join(diagDir, `${id}.log`);

    expect(existsSync(diagPath), `expected a diagnostics file at ${diagPath}`).toBe(true);
    const diagContent = await readFile(diagPath, 'utf8');

    expect(diagContent.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(diagContent, 'utf8')).toBeLessThanOrEqual(DIAGNOSTICS_BOUND_BYTES);
    // A tail, not a head: the end sentinel the flood writes last survives
    // truncation and the start sentinel it writes first does not.
    expect(diagContent).toContain('STDERR-END-SENTINEL');
    expect(diagContent).not.toContain('STDERR-START-SENTINEL');
  });

  it('writes diagnostics only for a failing or interrupted run: a successful child that writes to stderr leaves no new file in the diagnostics directory', async () => {
    const reportPath = path.join(workDir, 'report.json');
    const floodBytes = 4 * 1024;
    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 0, floodBytes })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(0);
    // The flood really arrived on this test's own stderr capture — otherwise
    // an absence of a diagnostics file would pass vacuously because the
    // child never actually wrote anything worth diagnosing.
    expect(outcome.stderr).toContain('STDERR-END-SENTINEL');

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
    const id = path.basename(report.root).replace(/^rig-test-run-/, '');
    const diagDir = path.join(base, 'rig-test-diagnostics');
    const diagPath = path.join(diagDir, `${id}.log`);

    expect(
      existsSync(diagPath),
      'a successful run must never write a diagnostics file for itself',
    ).toBe(false);
    expect(
      await readdir(diagDir).catch(() => []),
      'the diagnostics directory must gain no entry at all for a successful run',
    ).toEqual([]);
  });

  it('stops the child process tree and removes the root when SIGTERM reaches the launcher, exiting 143', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGTERM/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    // A safe pid to signal: a file that failed to write, or was emptied by a
    // race, reads as 0 or NaN — `kill(0, …)` signals the whole process
    // GROUP, and `kill(NaN, …)` throws for an unrelated reason. Neither is
    // "the fixture is dead".
    const safePid = (raw: string): number => {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 1)
        throw new Error(`refusing to signal an unsafe pid: ${raw}`);
      return n;
    };
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      // Independent oracle: the test itself asks the OS whether each pid is
      // alive, both before and after — never the launcher's own say-so.
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      child.kill('SIGTERM');
      const outcome = await withTimeout(
        done,
        5000,
        'launcher did not close within 5s of receiving SIGTERM',
      );

      expect(outcome.code, outcome.stderr).toBe(143);
      expect(outcome.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      expect(isAlive(childPid), 'the direct child must be dead after the signal').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      for (const file of [pidFile, grandchildPidFile]) {
        if (!existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });
});

describe('scripts/test-launcher.mjs: startup reclaim of stale roots', () => {
  it('removes a stale rig-test-run-* root whose marker names this launcher, this host, and a now-dead pid', async () => {
    const stalePid = await deadPid();
    const control = await writeStaleRoot('rig-test-run-dead-control', validMarkerJSON(stalePid));

    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), `expected the dead-pid stale root ${control} to be reclaimed`).toBe(
      false,
    );
    expect(outcome.code, outcome.stderr).toBe(0);
  });

  it('never reclaims a root whose marker names a pid that is still alive', async () => {
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid()),
    );
    const live = await writeStaleRoot('rig-test-run-live-variant', validMarkerJSON(process.pid));

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(existsSync(live), 'a root naming a pid this test KNOWS is alive must be retained').toBe(
      true,
    );
  });

  it('never reclaims a rig-test-run-* directory with no marker file at all', async () => {
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid()),
    );
    const unmarked = await writeStaleRoot('rig-test-run-no-marker', null);

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(
      existsSync(unmarked),
      'an unmarked directory has no ownership proof and must be retained',
    ).toBe(true);
  });

  it('never reclaims a root whose marker names a different launcher', async () => {
    const dead = await deadPid();
    const control = await writeStaleRoot('rig-test-run-dead-control', validMarkerJSON(dead));
    const otherLauncher = await writeStaleRoot(
      'rig-test-run-other-launcher',
      validMarkerJSON(dead, { launcher: 'some-other-tool' }),
    );

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(
      existsSync(otherLauncher),
      'a root owned by a different launcher is never this launcher’s to remove',
    ).toBe(true);
  });

  it('never reclaims a root whose marker names a different hostname', async () => {
    const dead = await deadPid();
    const control = await writeStaleRoot('rig-test-run-dead-control', validMarkerJSON(dead));
    const otherHost = await writeStaleRoot(
      'rig-test-run-other-host',
      validMarkerJSON(dead, { hostname: `not-${hostname()}` }),
    );

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(
      existsSync(otherHost),
      'a pid namespace is per-host, so a different hostname’s marker proves nothing about liveness here',
    ).toBe(true);
  });

  it('never reclaims a root whose marker file is not valid JSON', async () => {
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid()),
    );
    const malformed = await writeStaleRoot('rig-test-run-malformed-marker', '{ not valid json');

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(
      existsSync(malformed),
      'an unreadable marker is ambiguous ownership, never proof of staleness',
    ).toBe(true);
  });

  it('never follows a rig-test-run-* symlink, and leaves its target untouched', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);

    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid()),
    );

    // The target lives OUTSIDE the base/prefix entirely, and on its own looks
    // exactly like a valid, stale, reclaimable root — the only thing standing
    // between it and removal is that the entry under `base` is a symlink.
    const target = path.join(workDir, 'real-target-not-under-base');
    await mkdir(path.join(target, 'tmp'), { recursive: true });
    await writeFile(path.join(target, '.rig-test-root.json'), validMarkerJSON(await deadPid()));
    const sentinelFile = path.join(target, 'do-not-touch.txt');
    await writeFile(sentinelFile, 'untouched');

    const link = path.join(base, 'rig-test-run-symlink-fixture');
    await symlink(target, link, 'dir');

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(
      lstatSync(link).isSymbolicLink(),
      'the symlink entry itself must survive, as a symlink',
    ).toBe(true);
    expect(existsSync(target), 'the symlink target directory must never be removed').toBe(true);
    expect(
      await readFile(sentinelFile, 'utf8'),
      'the target’s own contents must be untouched',
    ).toBe('untouched');
  });

  it('never sweeps the diagnostics directory itself: a log left by an earlier run survives a later start', async () => {
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid()),
    );

    const diagDir = path.join(base, 'rig-test-diagnostics');
    await mkdir(diagDir, { recursive: true });
    const oldLog = path.join(diagDir, 'retained-from-an-earlier-run.log');
    await writeFile(oldLog, 'earlier evidence, not this run’s to clean up');

    // A failing child, not a trivial success: a run that writes ITS OWN
    // diagnostics log into the same directory is the stronger case — the
    // directory is actively used this run and the old file must still
    // survive being written next to.
    const reportPath = path.join(workDir, 'report.json');
    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 7 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(7);
    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(existsSync(oldLog), 'a prior run’s retained diagnostics must never be swept').toBe(true);
    expect(await readFile(oldLog, 'utf8')).toBe('earlier evidence, not this run’s to clean up');
  });
});

describe('scripts/test-launcher.mjs: concurrent runs', () => {
  it('two concurrent runs get separate roots, and finishing one never disturbs the other’s still-running root', async () => {
    const reportA = path.join(workDir, 'report-a.json');
    const reportB = path.join(workDir, 'report-b.json');
    const goFile = path.join(workDir, 'go-b');

    // A finishes almost at once; B blocks until the test lets it go, so the
    // test can observe A gone while B's root is still in use.
    const runA = spawnLauncher(
      ['--', ...childCommand({ reportPath: reportA, exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );
    const runB = spawnLauncher(
      ['--', ...childCommand({ reportPath: reportB, waitForFile: goFile, exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    try {
      await waitForOrExit(() => existsSync(reportA), runA.done, 5000);
      await waitForOrExit(() => existsSync(reportB), runB.done, 5000);

      const rootA = (JSON.parse(await readFile(reportA, 'utf8')) as { root: string }).root;
      const rootB = (JSON.parse(await readFile(reportB, 'utf8')) as { root: string }).root;
      expect(rootA).not.toBe(rootB);

      const outcomeA = await runA.done;
      expect(outcomeA.code, outcomeA.stderr).toBe(0);
      expect(existsSync(rootA), 'A’s own root must be gone once A finished').toBe(false);
      expect(
        existsSync(rootB),
        'B is still running: its root must be untouched by A’s cleanup',
      ).toBe(true);

      await writeFile(goFile, 'go');
      const outcomeB = await runB.done;
      expect(outcomeB.code, outcomeB.stderr).toBe(0);
      expect(existsSync(rootB), 'B’s own root must be gone once B finished').toBe(false);
    } finally {
      if (!existsSync(goFile)) await writeFile(goFile, 'go').catch(() => {});
    }
  });
});

describe('scripts/test-launcher.mjs: free-space preflight', () => {
  const FAKE_FREE_BYTES = 123_456;
  const MIN_FREE_BYTES = 5_000_000_000;

  it('refuses with ENOSPC, naming the volume and the measured/required bytes, before spawning the child', async () => {
    const markerPath = path.join(workDir, 'child-ran.marker');
    const outcome = await runLauncher(
      ['--', ...childCommand({ pidFile: markerPath, exitCode: 0 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_MIN_FREE_BYTES: String(MIN_FREE_BYTES),
        RIG_TEST_FAKE_FREE_BYTES: String(FAKE_FREE_BYTES),
      }),
    );

    expect(outcome.code).not.toBe(0);
    expect(existsSync(markerPath), 'the child must never have been spawned').toBe(false);
    expect(outcome.stderr).toMatch(/ENOSPC/);
    expect(outcome.stderr).toContain(base);
    expect(outcome.stderr).toContain(String(FAKE_FREE_BYTES));
    expect(outcome.stderr).toContain(String(MIN_FREE_BYTES));
    expect(await rootEntries(base), 'no root may be left behind by a refused run').toEqual([]);
  });

  it('spawns the child normally when the measured free space is at or above the threshold (control)', async () => {
    const markerPath = path.join(workDir, 'child-ran.marker');
    const outcome = await runLauncher(
      ['--', ...childCommand({ pidFile: markerPath, exitCode: 0 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_MIN_FREE_BYTES: String(MIN_FREE_BYTES),
        RIG_TEST_FAKE_FREE_BYTES: String(MIN_FREE_BYTES),
      }),
    );

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(
      existsSync(markerPath),
      'the child must have run when free space is at the threshold',
    ).toBe(true);
  });

  it('refuses on the REAL measured free space of the fixture volume, not only the faked figure', async () => {
    // No RIG_TEST_FAKE_FREE_BYTES at all: a launcher that only ever compares
    // the fake env var (and never calls the real statfs/df-equivalent on
    // `base`) would pass every other test in this file and still never
    // refuse a genuinely full disk. An impossibly high threshold forces the
    // refusal without needing an actually-full volume to test on.
    const markerPath = path.join(workDir, 'child-ran.marker');
    const outcome = await runLauncher(
      ['--', ...childCommand({ pidFile: markerPath, exitCode: 0 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER),
      }),
    );

    expect(outcome.code).not.toBe(0);
    expect(existsSync(markerPath), 'the child must never have been spawned').toBe(false);
    expect(outcome.stderr).toMatch(/ENOSPC/);
    expect(outcome.stderr).toContain(base);
    expect(outcome.stderr).toContain(String(Number.MAX_SAFE_INTEGER));
    expect(await rootEntries(base), 'no root may be left behind by a refused run').toEqual([]);
  });
});
