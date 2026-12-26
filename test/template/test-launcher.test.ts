import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { modeBitsExist, symlinksAvailable, skipUnless } from '../helpers/env.js';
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

// RP-686 — how long the signal-window fixtures below stall the launcher's
// own main thread, synchronously, right after its one child_process.spawn()
// call returns and before it would reach its signal-handler registration.
// Large enough that the fixture child (a fresh `node` process) has always
// finished starting and written both its pid files well before the stall
// ends, so the test's own poll-then-signal sequence lands inside the stall
// deterministically rather than by a timing coincidence.
const SIGNAL_WINDOW_STALL_MS = 1000;

type LaunchOutcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type ExitRecord = { code: number | null; signal: NodeJS.Signals | null; at: number };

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
): {
  child: ReturnType<typeof spawn>;
  done: Promise<LaunchOutcome>;
  /** The launcher's own `exit` event (code, signal, and when it fired),
   * recorded independently of `done` — which resolves on `close` and can be
   * held open indefinitely by an orphaned descendant still holding the
   * inherited stdio pipes. `undefined` until the launcher process itself
   * has exited. */
  getExit: () => ExitRecord | undefined;
} {
  const child = spawn(process.execPath, [LAUNCHER, ...args], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = capture(child.stdout!);
  const stderr = capture(child.stderr!);
  let exitRecord: ExitRecord | undefined;
  child.on('exit', (code, signal) => {
    exitRecord = { code, signal, at: Date.now() };
  });
  const done = new Promise<LaunchOutcome>((resolve) => {
    child.on('close', (code, signal) =>
      resolve({ code, signal, stdout: stdout(), stderr: stderr() }),
    );
  });
  return { child, done, getExit: () => exitRecord };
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

/**
 * Composes a diagnostic message for a launcher that failed to react to a
 * signal within a deadline: the launcher's own exit (code, signal, and how
 * long after the signal it exited — or, when it has not exited at all, how
 * long it has been since the signal with no exit), whether the direct child
 * is still alive, and whether a `rig-test-run-*` root remains under `base`.
 * These are exactly the facts that tell apart a launcher defect (the signal
 * took no effect; the child and root are still there) from a runner-side
 * stall (the launcher process itself — not just its handling of the signal
 * — was held up, but is otherwise intact) — see RP-686's diagnosis.
 */
async function describeSignalTimeout(options: {
  getExit: () => ExitRecord | undefined;
  killedAt: number;
  childPid: number | undefined;
  base: string;
  label: string;
}): Promise<string> {
  const exit = options.getExit();
  const exitPart = exit
    ? `launcher exited (code=${exit.code}, signal=${exit.signal}) ${exit.at - options.killedAt}ms after the signal`
    : `launcher has not exited ${Date.now() - options.killedAt}ms after the signal`;
  const childAlivePart =
    options.childPid === undefined
      ? 'direct child pid unknown'
      : `direct child alive=${isAlive(options.childPid)}`;
  const rootPart = `rig-test-run-* root present=${(await rootEntries(options.base)).length > 0}`;
  return `${options.label}: ${exitPart}; ${childAlivePart}; ${rootPart}`;
}

/** Like `withTimeout`, but on timeout rejects with a message computed by
 * `describe()` instead of a fixed string — so a recurrence of this timeout
 * carries the diagnostic facts `describeSignalTimeout` names. */
function withTimeoutDiagnostics<T>(
  promise: Promise<T>,
  timeoutMs: number,
  describe: () => Promise<string>,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => {
        describe()
          .then((message) => reject(new Error(message)))
          .catch(reject);
      }, timeoutMs);
    }),
  ]);
}

/** Like `waitUntil`, but on timeout rejects with a message computed by
 * `describe()` instead of a fixed string — the predicate-polling counterpart
 * to `withTimeoutDiagnostics`, for a test that tracks the launcher's exit
 * itself rather than racing a promise. */
async function waitUntilOrDiagnose(
  predicate: () => boolean,
  timeoutMs: number,
  describe: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(await describe());
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Every `rig-test-run-*` entry directly under `dir` (lstat — never resolves a symlink). */
async function rootEntries(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => name.startsWith('rig-test-run-'));
}

/** A pid safe to signal: a file that failed to write, or was emptied by a
 * race, reads as 0 or NaN — `kill(0, …)` signals the whole process GROUP,
 * and `kill(NaN, …)` throws for an unrelated reason. Neither is "the
 * fixture is dead". Module scope: every fixture-liveness check in this file
 * uses the same definition. */
function safePid(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 1) throw new Error(`refusing to signal an unsafe pid: ${raw}`);
  return n;
}

/** The test's own, independent liveness oracle — never the launcher's say-so. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// --- the fixture child: one configurable script, written once -------------

/**
 * Reads a JSON config from argv[2] and, in order: installs a no-op SIGTERM
 * handler when `config.ignoreTerm` (and does the same to a grandchild when
 * `config.grandchildPidFile` is given, normally non-detached so a tree-wide
 * kill is actually exercised rather than one pid dying on its own; the
 * Windows release-controlled close fixtures are the deliberate exception),
 * writes its own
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
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const config = JSON.parse(process.argv[2] ?? '{}');

// Renamed into place, so a waiting reader never sees an empty file.
const publish = (file, text) => {
  writeFileSync(\`\${file}.tmp\`, text);
  renameSync(\`\${file}.tmp\`, file);
};

if (config.ignoreTerm) process.on('SIGTERM', () => {});
if (config.pidFile) publish(config.pidFile, String(process.pid));

if (config.grandchildPidFile) {
  // Deliberately NOT detached by default: it stays in the same process group
  // this process (and the launcher's own child) is in, so the launcher can
  // only prove it stops the whole tree by actually reaching down to it. The
  // Windows release-controlled close fixture must be detached, because a
  // non-detached child remains in the parent's Job Object and is killed when
  // that parent exits even with ignored stdio.
  const releaseControlledGrandchild =
    process.platform === 'win32' && Boolean(config.grandchildReleaseFile);
  const grandchildStdio = config.grandchildInheritStderr
    ? ['ignore', 'ignore', 'inherit']
    : 'ignore';
  spawn(
    process.execPath,
    [
      process.argv[1],
      JSON.stringify({
        pidFile: config.grandchildPidFile,
        ignoreTerm: true,
        waitForFile: config.grandchildReleaseFile,
        sleepMs: releaseControlledGrandchild ? undefined : 120000,
      }),
    ],
    { stdio: grandchildStdio, detached: releaseControlledGrandchild },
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
  publish(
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

/**
 * RP-686 — a `--import` preload for the LAUNCHER process alone. It blocks
 * the launcher's own main thread, synchronously, for `RIG_TEST_STALL_MS`
 * immediately after the launcher's first `child_process.spawn()` call
 * returns — i.e. for exactly the gap between the launcher creating the
 * wrapped child and (before the RP-686 fix) registering its
 * SIGTERM/SIGINT/SIGHUP handlers. A signal delivered to the launcher while
 * it is blocked in `Atomics.wait` only takes JS-visible effect once the
 * event loop resumes, so a signal sent during the stall necessarily lands
 * inside that gap — this does not depend on winning a sub-millisecond race.
 *
 * `NODE_OPTIONS` (and so this preload) is inherited by the wrapped fixture
 * child too, because the launcher spawns it with `...process.env` — see
 * `scripts/test-launcher.mjs`. The guard below keeps this a no-op there:
 * only the launcher's own entry script matches `RIG_TEST_LAUNCHER_ENTRY`,
 * exactly the pattern the pre-existing preloaders in this file already use.
 */
const SIGNAL_WINDOW_PRELOAD_SOURCE = `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalSpawn = childProcess.spawn;
  let stalled = false;
  childProcess.spawn = function stallOnceAfterFirstSpawn(command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (!stalled) {
      stalled = true;
      const stallMs = Number(process.env.RIG_TEST_STALL_MS || 0);
      if (stallMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
      }
    }
    return child;
  };
  syncBuiltinESMExports();
}
`;

let fixtureRoot: string;
let childScript: string;
let signalWindowPreloadPath: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(path.join(await realpath(tmpdir()), 'rp666-fixtures-'));
  childScript = path.join(fixtureRoot, 'child.mjs');
  await writeFile(childScript, FIXTURE_CHILD_SOURCE);
  signalWindowPreloadPath = path.join(fixtureRoot, 'stall-after-spawn.mjs');
  await writeFile(signalWindowPreloadPath, SIGNAL_WINDOW_PRELOAD_SOURCE);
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
  it('durably records lifecycle empty before atomically promoting the marker to launching', async () => {
    const preloaderPath = path.join(workDir, 'observe-launcher-pre-launching.mjs');
    const observationPath = path.join(workDir, 'pre-launching-marker.json');
    // This launcher-only preloader observes the marker destination
    // synchronously before its first atomic rename. That is the real
    // transition from the pre-spawn record to `launching`, without a
    // filesystem-watch scheduling race or a production-only test seam.
    await writeFile(
      preloaderPath,
      `
import fs from 'node:fs';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalRenameSync = fs.renameSync;
  let observed = false;
  fs.renameSync = function observedRenameSync(from, to) {
    if (!observed && path.basename(String(to)) === '.rig-test-root.json' && String(from).endsWith('.tmp')) {
      const marker = JSON.parse(readFileSync(String(to), 'utf8'));
      writeFileSync(process.env.RIG_TEST_PRELAUNCHING_OBSERVATION, JSON.stringify(marker), { flag: 'wx' });
      observed = true;
    }
    return originalRenameSync.call(this, from, to);
  };
  syncBuiltinESMExports();
}
`,
    );

    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_PRELAUNCHING_OBSERVATION: observationPath,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    expect(outcome.code, outcome.stderr).toBe(0);
    const preLaunchingMarker = JSON.parse(await readFile(observationPath, 'utf8')) as {
      lifecycle?: string;
      childPgid?: number;
    };
    expect(preLaunchingMarker.lifecycle).toBe('empty');
    expect(
      preLaunchingMarker.childPgid,
      'no child identity may be claimed before the launch transition begins',
    ).toBeUndefined();
  });

  it('durably records lifecycle launching before it spawns the wrapped child', async () => {
    const preloaderPath = path.join(workDir, 'observe-launcher-pre-spawn.mjs');
    const observationPath = path.join(workDir, 'pre-spawn-marker.json');
    // This preloader runs only in the launcher process. It patches the
    // built-in spawn binding before the launcher imports it, then snapshots
    // the marker synchronously immediately before delegating the ONE exact
    // fixture-child spawn. It is therefore an observation of the real
    // launch boundary, not a timer-based race or a production test seam.
    await writeFile(
      preloaderPath,
      `
import childProcess from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function observedSpawn(command, args, options) {
    const directFixtureSpawn =
      command === process.execPath &&
      Array.isArray(args) &&
      args[0] === process.env.RIG_TEST_FIXTURE_CHILD_ENTRY &&
      typeof options?.env?.TMPDIR === 'string';
    const encodedWindowsPayload = options?.env?.RIG_TEST_WINDOWS_JOB_PAYLOAD;
    let windowsJobFixtureSpawn = false;
    if (
      process.platform === 'win32' &&
      typeof command === 'string' &&
      path.isAbsolute(command) &&
      path.basename(command).toLowerCase() === 'powershell.exe' &&
      typeof encodedWindowsPayload === 'string' &&
      typeof options?.env?.TMPDIR === 'string'
    ) {
      try {
        const payload = JSON.parse(Buffer.from(encodedWindowsPayload, 'base64').toString('utf8'));
        windowsJobFixtureSpawn =
          payload.executable === process.execPath &&
          Array.isArray(payload.args) &&
          payload.args[0] === process.env.RIG_TEST_FIXTURE_CHILD_ENTRY &&
          typeof payload.cwd === 'string' &&
          typeof payload.statusPath === 'string' &&
          typeof payload.cancelPath === 'string';
      } catch {
        windowsJobFixtureSpawn = false;
      }
    }
    if (directFixtureSpawn || windowsJobFixtureSpawn) {
      const root = path.dirname(options.env.TMPDIR);
      const marker = JSON.parse(readFileSync(path.join(root, '.rig-test-root.json'), 'utf8'));
      writeFileSync(process.env.RIG_TEST_PRESPAWN_OBSERVATION, JSON.stringify(marker), { flag: 'wx' });
    }
    return originalSpawn.call(this, command, args, options);
  };
  syncBuiltinESMExports();
}
`,
    );

    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_FIXTURE_CHILD_ENTRY: childScript,
        RIG_TEST_PRESPAWN_OBSERVATION: observationPath,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    expect(outcome.code, outcome.stderr).toBe(0);
    const preSpawnMarker = JSON.parse(await readFile(observationPath, 'utf8')) as {
      lifecycle?: string;
      childPgid?: number;
    };
    expect(preSpawnMarker.lifecycle).toBe('launching');
    expect(
      preSpawnMarker.childPgid,
      'no child identity may be claimed before the wrapped child is actually spawned',
    ).toBeUndefined();
  });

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
      marker: {
        launcher: string;
        pid: number;
        hostname: string;
        startedAt: unknown;
        lifecycle?: string;
        childPgid?: number;
      } | null;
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
    // The fixture reads this marker before it writes its own report, while
    // the wrapped command is still executing. POSIX can durably identify the
    // detached child group and may therefore advance to `running`; Windows
    // has no equivalent identity here, so it must remain fail-closed in
    // `launching` rather than claim that recovery can prove the tree is gone.
    expect(report.marker?.lifecycle).toBe(process.platform === 'win32' ? 'launching' : 'running');
    if (process.platform !== 'win32') {
      expect(
        report.marker?.childPgid,
        'a live POSIX child is its detached process-group leader, and recovery needs that identity',
      ).toBe(report.pid);
    }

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

  it('creates its launcher-owned root and tmp directory with owner-only permissions', async (ctx) => {
    skipUnless(ctx, modeBitsExist().ok, modeBitsExist().reason);

    // If the current umask already removes every group/other bit, a default
    // mkdir would satisfy the assertion by accident. The test stays
    // non-vacuous only when the platform default would expose traversal.
    const defaultMode = 0o777 & ~process.umask();
    skipUnless(
      ctx,
      (defaultMode & 0o077) !== 0,
      `the ambient umask (${process.umask().toString(8)}) already denies every group/other bit on a new directory by itself`,
    );

    const reportPath = path.join(workDir, 'private-root-report.json');
    const releaseFile = path.join(workDir, 'release-private-root-child');
    const { done } = spawnLauncher(
      ['--', ...childCommand({ reportPath, waitForFile: releaseFile, exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    try {
      await waitForOrExit(() => existsSync(reportPath), done);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
        root: string;
        tmp: string;
      };
      const [rootStat, tmpStat] = await Promise.all([stat(report.root), stat(report.tmp)]);

      expect(
        rootStat.mode & 0o077,
        'the isolated root must deny traversal to group and other users even when the ambient umask would allow it',
      ).toBe(0);
      expect(
        tmpStat.mode & 0o077,
        'the child TMPDIR inside the isolated root must also deny group and other users',
      ).toBe(0);
    } finally {
      await writeFile(releaseFile, 'release');
      await withTimeout(
        done,
        5000,
        'launcher did not close after the private-root fixture release',
      );
    }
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

  it('a failing child that writes nothing to stderr still leaves a diagnostics file', async () => {
    const reportPath = path.join(workDir, 'report.json');
    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 3 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(3);
    // Confirms the premise: this child really captured nothing, so an
    // absent diagnostics file could not be explained by a flood that failed
    // to arrive on this test's own stderr capture.
    expect(outcome.stderr).toBe('');

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
    const id = path.basename(report.root).replace(/^rig-test-run-/, '');
    const diagDir = path.join(base, 'rig-test-diagnostics');
    const diagPath = path.join(diagDir, `${id}.log`);

    expect(
      existsSync(diagPath),
      `a failing run must leave a diagnostics file at ${diagPath} even when the child wrote nothing to stderr`,
    ).toBe(true);
  });

  it('stops the child process tree and removes the root when SIGTERM reaches the launcher, exiting 143', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGTERM/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done, getExit } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    let childProvenDead = false;
    let grandchildProvenDead = false;

    try {
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      // Independent oracle: the test itself asks the OS whether each pid is
      // alive, both before and after — never the launcher's own say-so.
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      const killedAt = Date.now();
      child.kill('SIGTERM');
      const outcome = await withTimeoutDiagnostics(done, 5000, () =>
        describeSignalTimeout({
          getExit,
          killedAt,
          childPid,
          base,
          label: 'launcher did not close within 5s of receiving SIGTERM',
        }),
      );

      expect(outcome.code, outcome.stderr).toBe(143);
      expect(outcome.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      childProvenDead = true;
      grandchildProvenDead = true;
      expect(isAlive(childPid), 'the direct child must be dead after the signal').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      // Kill only a pid the assertions above did NOT already prove dead — a
      // pid already proven dead gets SIGKILLed against a possibly-reused
      // number otherwise.
      for (const [file, provenDead] of [
        [pidFile, childProvenDead],
        [grandchildPidFile, grandchildProvenDead],
      ] as const) {
        if (provenDead || !existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });

  it('a SIGTERM that reaches the launcher while it is stalled between spawning the child and registering its signal handlers still stops the tree, removes the root, and exits 143', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGTERM/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done, getExit } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_STALL_MS: String(SIGNAL_WINDOW_STALL_MS),
        NODE_OPTIONS: `--import=${pathToFileURL(signalWindowPreloadPath).href}`,
      }),
    );

    let childProvenDead = false;
    let grandchildProvenDead = false;

    try {
      // The launcher's main thread cannot make progress — and so cannot
      // reach its signal-handler registration — until the preload's stall
      // ends. The fixture child is a separate OS process and keeps running
      // throughout, so by the time its pid files exist the launcher is
      // still, deterministically, inside the stalled window.
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      const killedAt = Date.now();
      child.kill('SIGTERM');
      const outcome = await withTimeoutDiagnostics(done, 5000, () =>
        describeSignalTimeout({
          getExit,
          killedAt,
          childPid,
          base,
          label:
            'launcher did not close within 5s of a SIGTERM delivered during the pre-handler-registration stall',
        }),
      );

      expect(outcome.code, outcome.stderr).toBe(143);
      expect(outcome.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      childProvenDead = true;
      grandchildProvenDead = true;
      expect(isAlive(childPid), 'the direct child must be dead after the signal').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      for (const [file, provenDead] of [
        [pidFile, childProvenDead],
        [grandchildPidFile, grandchildProvenDead],
      ] as const) {
        if (provenDead || !existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });

  it('retains its root when POSIX tree stop is denied only for the live fixture group', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'process-group denial is POSIX-only');

    const preloaderPath = path.join(workDir, 'deny-fixture-tree-stop.mjs');
    const releasePath = path.join(workDir, 'release-fixture-child');
    const reportPath = path.join(workDir, 'denied-stop-report.json');
    // This runs only in the launcher. It learns the exact fixture child's
    // detached group at the real spawn boundary, then returns EPERM only for
    // probes or TERM/KILL requests to that negative group id. All other
    // process operations delegate unchanged.
    await writeFile(
      preloaderPath,
      `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalSpawn = childProcess.spawn;
  const originalKill = process.kill;
  let fixtureGroup;
  childProcess.spawn = function observedSpawn(command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (command === process.execPath && Array.isArray(args) && args[0] === process.env.RIG_TEST_FIXTURE_CHILD_ENTRY) {
      fixtureGroup = -child.pid;
    }
    return child;
  };
  process.kill = function denyFixtureGroup(target, signal) {
    if (target === fixtureGroup && (signal === 0 || signal === 'SIGTERM' || signal === 'SIGKILL')) {
      const error = new Error('fixture-owned process-group stop denied');
      error.code = 'EPERM';
      throw error;
    }
    return originalKill.call(this, target, signal);
  };
  syncBuiltinESMExports();
}
`,
    );

    const { child, done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          pidFile: path.join(workDir, 'denied-stop-child.pid'),
          reportPath,
          waitForFile: releasePath,
          exitCode: 0,
        }),
      ],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_FIXTURE_CHILD_ENTRY: childScript,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    let fixturePid: number | undefined;
    let launcherExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.once('exit', (code, signal) => {
      launcherExit = { code, signal };
    });

    try {
      await waitForOrExit(() => existsSync(reportPath), done, 3000);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
        root: string;
        pid: number;
      };
      fixturePid = report.pid;
      expect(
        isAlive(fixturePid),
        'the exact fixture child must be alive before launcher SIGTERM',
      ).toBe(true);

      child.kill('SIGTERM');
      await waitUntil(() => launcherExit !== undefined, 5000);

      expect(launcherExit?.code, JSON.stringify(launcherExit)).toBe(143);
      expect(launcherExit?.signal).toBeNull();
      expect(
        isAlive(fixturePid),
        'the denied fixture group must remain alive until its release file',
      ).toBe(true);
      expect(
        existsSync(report.root),
        'a launcher that cannot stop its live fixture group must retain that group’s root',
      ).toBe(true);
    } finally {
      await writeFile(releasePath, 'release');
      if (fixturePid !== undefined) {
        await waitUntil(() => !isAlive(fixturePid!), 3000);
      }
      await withTimeout(
        done,
        5000,
        'launcher pipes did not close after the fixture released itself',
      );
    }
  });

  it('retains its root when successful POSIX TERM and KILL leave the fixture group observable', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'process-group liveness is POSIX-only');

    const preloaderPath = path.join(workDir, 'pretend-stop-fixture-tree.mjs');
    const releasePath = path.join(workDir, 'release-observable-fixture-child');
    const reportPath = path.join(workDir, 'observable-stop-report.json');
    // Only the exact negative process-group id returned for this fixture
    // child is intercepted. TERM and KILL report success without touching a
    // process, while the real `signal 0` probe continues to observe that
    // group. Every unrelated process operation delegates unchanged.
    await writeFile(
      preloaderPath,
      `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalSpawn = childProcess.spawn;
  const originalKill = process.kill;
  let fixtureGroup;
  childProcess.spawn = function observedSpawn(command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (command === process.execPath && Array.isArray(args) && args[0] === process.env.RIG_TEST_FIXTURE_CHILD_ENTRY) {
      fixtureGroup = -child.pid;
    }
    return child;
  };
  process.kill = function pretendFixtureGroupStopped(target, signal) {
    if (target === fixtureGroup && (signal === 'SIGTERM' || signal === 'SIGKILL')) return true;
    return originalKill.call(this, target, signal);
  };
  syncBuiltinESMExports();
}
`,
    );

    const { child, done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          pidFile: path.join(workDir, 'observable-stop-child.pid'),
          reportPath,
          waitForFile: releasePath,
          exitCode: 0,
        }),
      ],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_FIXTURE_CHILD_ENTRY: childScript,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    let fixturePid: number | undefined;
    let launcherExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.once('exit', (code, signal) => {
      launcherExit = { code, signal };
    });

    try {
      await waitForOrExit(() => existsSync(reportPath), done, 3000);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
        root: string;
        pid: number;
      };
      fixturePid = report.pid;
      expect(
        isAlive(fixturePid),
        'the exact fixture child must be alive before launcher SIGTERM',
      ).toBe(true);

      child.kill('SIGTERM');
      await waitUntil(() => launcherExit !== undefined, 5000);

      expect(launcherExit?.code, JSON.stringify(launcherExit)).toBe(143);
      expect(launcherExit?.signal).toBeNull();
      expect(
        isAlive(fixturePid),
        'signal 0 must still observe the fixture group after its fake TERM/KILL requests',
      ).toBe(true);
      expect(
        existsSync(report.root),
        'a launcher whose completed stop still leaves the fixture group observable must retain its root',
      ).toBe(true);
    } finally {
      await writeFile(releasePath, 'release');
      if (fixturePid !== undefined) {
        await waitUntil(() => !isAlive(fixturePid!), 3000);
      }
      await withTimeout(
        done,
        5000,
        'launcher pipes did not close after the fixture released itself',
      );
    }
  });

  it('SIGINT stops the tree, removes the root and exits 130', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGINT/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done, getExit } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    let childProvenDead = false;
    let grandchildProvenDead = false;

    try {
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      const killedAt = Date.now();
      child.kill('SIGINT');
      const outcome = await withTimeoutDiagnostics(done, 5000, () =>
        describeSignalTimeout({
          getExit,
          killedAt,
          childPid,
          base,
          label: 'launcher did not close within 5s of receiving SIGINT',
        }),
      );

      expect(outcome.code, outcome.stderr).toBe(130);
      expect(outcome.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      childProvenDead = true;
      grandchildProvenDead = true;
      expect(isAlive(childPid), 'the direct child must be dead after the signal').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      for (const [file, provenDead] of [
        [pidFile, childProvenDead],
        [grandchildPidFile, grandchildProvenDead],
      ] as const) {
        if (provenDead || !existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });

  it('a SIGINT that reaches the launcher while it is stalled between spawning the child and registering its signal handlers still stops the tree, removes the root, and exits 130', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGINT/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done, getExit } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_STALL_MS: String(SIGNAL_WINDOW_STALL_MS),
        NODE_OPTIONS: `--import=${pathToFileURL(signalWindowPreloadPath).href}`,
      }),
    );

    let childProvenDead = false;
    let grandchildProvenDead = false;

    try {
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      const killedAt = Date.now();
      child.kill('SIGINT');
      const outcome = await withTimeoutDiagnostics(done, 5000, () =>
        describeSignalTimeout({
          getExit,
          killedAt,
          childPid,
          base,
          label:
            'launcher did not close within 5s of a SIGINT delivered during the pre-handler-registration stall',
        }),
      );

      expect(outcome.code, outcome.stderr).toBe(130);
      expect(outcome.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      childProvenDead = true;
      grandchildProvenDead = true;
      expect(isAlive(childPid), 'the direct child must be dead after the signal').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      for (const [file, provenDead] of [
        [pidFile, childProvenDead],
        [grandchildPidFile, grandchildProvenDead],
      ] as const) {
        if (provenDead || !existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });

  it('SIGHUP stops the tree, removes the root and exits 129', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGHUP/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    // Not `done` (it resolves on 'close', which an orphaned child still
    // holding the inherited stdout pipe open can delay indefinitely): the
    // launcher's own exit, captured directly and independently of its stdio.
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal, at: Date.now() };
    });
    done.catch(() => {});

    let childProvenDead = false;
    let grandchildProvenDead = false;

    try {
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      const killedAt = Date.now();
      child.kill('SIGHUP');
      await waitUntilOrDiagnose(
        () => exitInfo !== undefined,
        5000,
        () =>
          describeSignalTimeout({
            getExit: () => exitInfo,
            killedAt,
            childPid,
            base,
            label: 'launcher did not close within 5s of receiving SIGHUP',
          }),
      );

      expect(exitInfo?.code, JSON.stringify(exitInfo)).toBe(129);
      expect(exitInfo?.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      childProvenDead = true;
      grandchildProvenDead = true;
      expect(isAlive(childPid), 'the direct child must be dead after SIGHUP').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      for (const [file, provenDead] of [
        [pidFile, childProvenDead],
        [grandchildPidFile, grandchildProvenDead],
      ] as const) {
        if (provenDead || !existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });

  it('a SIGHUP that reaches the launcher while it is stalled between spawning the child and registering its signal handlers still stops the tree, removes the root, and exits 129', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGHUP/process-tree semantics are POSIX-only');

    const pidFile = path.join(workDir, 'child.pid');
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const { child, done } = spawnLauncher(
      ['--', ...childCommand({ pidFile, grandchildPidFile, ignoreTerm: true, sleepMs: 60_000 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_STALL_MS: String(SIGNAL_WINDOW_STALL_MS),
        NODE_OPTIONS: `--import=${pathToFileURL(signalWindowPreloadPath).href}`,
      }),
    );

    // Not `done` (it resolves on 'close', which an orphaned child still
    // holding the inherited stdout pipe open can delay indefinitely): the
    // launcher's own exit, captured directly and independently of its stdio.
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal, at: Date.now() };
    });
    done.catch(() => {});

    let childProvenDead = false;
    let grandchildProvenDead = false;

    try {
      await waitForOrExit(() => existsSync(pidFile) && existsSync(grandchildPidFile), done, 3000);
      const childPid = safePid(await readFile(pidFile, 'utf8'));
      const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(isAlive(childPid), 'the direct child must be alive before the signal').toBe(true);
      expect(isAlive(grandchildPid), 'the grandchild must be alive before the signal').toBe(true);

      const killedAt = Date.now();
      child.kill('SIGHUP');
      await waitUntilOrDiagnose(
        () => exitInfo !== undefined,
        5000,
        () =>
          describeSignalTimeout({
            getExit: () => exitInfo,
            killedAt,
            childPid,
            base,
            label:
              'launcher did not close within 5s of a SIGHUP delivered during the pre-handler-registration stall',
          }),
      );

      expect(exitInfo?.code, JSON.stringify(exitInfo)).toBe(129);
      expect(exitInfo?.signal).toBeNull();

      await waitUntil(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000);
      childProvenDead = true;
      grandchildProvenDead = true;
      expect(isAlive(childPid), 'the direct child must be dead after SIGHUP').toBe(false);
      expect(
        isAlive(grandchildPid),
        'the grandchild must be dead too — a tree stop, not one pid',
      ).toBe(false);

      expect(await rootEntries(base)).toEqual([]);
    } finally {
      for (const [file, provenDead] of [
        [pidFile, childProvenDead],
        [grandchildPidFile, grandchildProvenDead],
      ] as const) {
        if (provenDead || !existsSync(file)) continue;
        try {
          process.kill(safePid(await readFile(file, 'utf8')), 'SIGKILL');
        } catch {
          // already gone, or the pid was never safe to begin with
        }
      }
    }
  });

  it("a child killed by a signal makes the launcher exit 128 plus that signal's number", async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'POSIX signal-to-exit-code mapping is POSIX-only',
    );

    // The child kills ITSELF with SIGKILL, rather than this test sending the
    // signal — so `close` reports exactly what a real OOM-killed `vitest`
    // would: code=null, signal='SIGKILL'. The expected 137 is a literal, not
    // `os.constants.signals.SIGKILL` — the same computation the launcher's
    // own fix is expected to use must not also be this test's oracle.
    const outcome = await runLauncher(
      ['--', process.execPath, '-e', "process.kill(process.pid, 'SIGKILL')"],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(137);
    expect(outcome.signal).toBeNull();
    expect(await rootEntries(base)).toEqual([]);
  });

  it('an interrupted run writes diagnostics', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'SIGTERM/process-tree semantics are POSIX-only');

    const SENTINEL = 'INTERRUPTED-RUN-SENTINEL';
    // A plain inline child (not the shared fixture): it writes its sentinel
    // once, then idles forever until the launcher stops it — there is
    // nothing here but what this test needs to observe.
    const { child, done } = spawnLauncher(
      [
        '--',
        process.execPath,
        '-e',
        `process.stderr.write(${JSON.stringify(SENTINEL)} + '\\n'); setInterval(() => {}, 1000);`,
      ],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    let sawSentinel = false;
    child.stderr!.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes(SENTINEL)) sawSentinel = true;
    });

    await waitForOrExit(() => sawSentinel, done, 3000);

    const entries = await rootEntries(base);
    expect(entries, 'exactly one active run while the child is alive').toHaveLength(1);
    const id = entries[0]!.replace(/^rig-test-run-/, '');

    child.kill('SIGTERM');
    const outcome = await withTimeout(
      done,
      5000,
      'launcher did not close within 5s of receiving SIGTERM',
    );
    expect(outcome.code, outcome.stderr).toBe(143);

    const diagPath = path.join(base, 'rig-test-diagnostics', `${id}.log`);
    expect(existsSync(diagPath), `expected a diagnostics file at ${diagPath}`).toBe(true);
    expect(await readFile(diagPath, 'utf8')).toContain(SENTINEL);
  });

  it('after a failing child exits, a grandchild it left behind is stopped before the root is removed', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'process-group semantics are POSIX-only');

    // The grandchild is spawned non-detached (same process group as the
    // direct child), sleeps 120s, and ignores SIGTERM — the fixture's
    // documented limit on what it can prove. The direct child waits for the
    // grandchild's own pid file before exiting 1, so the grandchild is
    // already running by the time the failing exit happens.
    const grandchildPidFile = path.join(workDir, 'grandchild.pid');
    const outcome = await runLauncher(
      ['--', ...childCommand({ grandchildPidFile, waitForFile: grandchildPidFile, exitCode: 1 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(outcome.code, outcome.stderr).toBe(1);
    expect(await rootEntries(base), 'the root must be removed once the launcher exits').toEqual([]);

    const grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
    let grandchildProvenDead = false;
    try {
      await waitUntil(() => !isAlive(grandchildPid), 2000);
      grandchildProvenDead = true;
      expect(
        isAlive(grandchildPid),
        'a grandchild the failing child left behind must be stopped, not merely orphaned, by the time the root it used is removed',
      ).toBe(false);
    } finally {
      if (!grandchildProvenDead) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  });

  it('retains its root on Windows when an ordinary child exit leaves its own detached-stdio grandchild alive', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'ordinary close gap is Windows-only');

    const grandchildPidFile = path.join(workDir, 'windows-close-grandchild.pid');
    const grandchildReleaseFile = path.join(workDir, 'release-windows-close-grandchild');
    const reportPath = path.join(workDir, 'windows-close-report.json');
    let grandchildPid: number | undefined;

    try {
      const outcome = await runLauncher(
        [
          '--',
          ...childCommand({
            grandchildPidFile,
            grandchildReleaseFile,
            reportPath,
            waitForFile: grandchildPidFile,
            exitCode: 1,
          }),
        ],
        launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
      );

      expect(outcome.code, outcome.stderr).toBe(1);
      expect(outcome.signal).toBeNull();

      const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
      grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(
        isAlive(grandchildPid),
        'the fixture-owned grandchild must still be alive immediately before its root is checked',
      ).toBe(true);
      expect(
        existsSync(report.root),
        'an ordinary close may not remove a root while its own detached-stdio grandchild is alive',
      ).toBe(true);
    } finally {
      // The fixture owns this exact process. Releasing it through its
      // configured file avoids taskkill, a negative pid or any non-fixture
      // process control, even after the assertion above fails.
      await writeFile(grandchildReleaseFile, 'release');
      if (grandchildPid !== undefined) {
        await waitUntil(() => !isAlive(grandchildPid!), 5000);
      }
    }
  });

  it('on Windows returns while a retained-root grandchild still holds the inherited stderr pipe', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'ordinary close gap is Windows-only');

    const grandchildPidFile = path.join(workDir, 'windows-pipe-grandchild.pid');
    const grandchildReleaseFile = path.join(workDir, 'release-windows-pipe-grandchild');
    const reportPath = path.join(workDir, 'windows-pipe-report.json');
    const { done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          grandchildPidFile,
          grandchildReleaseFile,
          grandchildInheritStderr: true,
          reportPath,
          waitForFile: grandchildPidFile,
          exitCode: 1,
        }),
      ],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );
    let grandchildPid: number | undefined;

    try {
      await waitForOrExit(() => existsSync(reportPath) && existsSync(grandchildPidFile), done);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
      grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(
        isAlive(grandchildPid),
        'the fixture-owned grandchild must hold the inherited pipe',
      ).toBe(true);

      const outcome = await withTimeout(
        done,
        2000,
        'launcher waited for the live grandchild to release its inherited stderr pipe',
      );
      expect(outcome.code, outcome.stderr).toBe(1);
      expect(outcome.signal).toBeNull();
      expect(
        existsSync(report.root),
        'the root must remain while the grandchild still holds the inherited stderr pipe',
      ).toBe(true);
    } finally {
      await writeFile(grandchildReleaseFile, 'release');
      if (grandchildPid !== undefined) {
        await waitUntil(() => !isAlive(grandchildPid!), 5000);
      }
      await withTimeout(
        done,
        5000,
        'launcher did not close after the fixture released its inherited pipe',
      );
    }
  });

  it('on Windows retains its root when the exact Job supervisor reports an ambiguous exit', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'Windows Job supervision is Windows-only');

    const preloaderPath = path.join(workDir, 'make-job-supervisor-exit-ambiguous.mjs');
    const supervisorObservedPath = path.join(workDir, 'ambiguous-job-supervisor-observed');
    const reportPath = path.join(workDir, 'ambiguous-job-supervisor-report.json');

    // This observes the one Windows supervisor process selected by its
    // qualified executable and private payload. The real supervisor, its
    // status file, and its child all remain untouched; only what the launcher
    // observes as the supervisor's completion is made non-proof (97).
    await writeFile(
      preloaderPath,
      `
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

function isExactFixtureSupervisor(command, options) {
  if (
    process.platform !== 'win32' ||
    typeof command !== 'string' ||
    !path.isAbsolute(command) ||
    path.basename(command).toLowerCase() !== 'powershell.exe'
  ) return false;
  const encoded = options?.env?.RIG_TEST_WINDOWS_JOB_PAYLOAD;
  if (typeof encoded !== 'string') return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    return (
      payload.executable === process.execPath &&
      Array.isArray(payload.args) &&
      payload.args[0] === process.env.RIG_TEST_FIXTURE_CHILD_ENTRY &&
      typeof payload.cwd === 'string' &&
      typeof payload.statusPath === 'string' &&
      typeof payload.cancelPath === 'string'
    );
  } catch {
    return false;
  }
}

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function observeAmbiguousSupervisor(command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (!isExactFixtureSupervisor(command, options)) return child;
    const originalEmit = child.emit;
    child.emit = function reportAmbiguousExit(event, ...values) {
      if (event !== 'exit') return originalEmit.call(this, event, ...values);
      try {
        Object.defineProperty(this, 'exitCode', { configurable: true, value: 97, writable: true });
      } catch {
        this.exitCode = 97;
      }
      writeFileSync(process.env.RIG_TEST_SUPERVISOR_OBSERVED, '97', { flag: 'wx' });
      return originalEmit.call(this, event, 97, ...values.slice(1));
    };
    return child;
  };
  syncBuiltinESMExports();
}
`,
    );

    const outcome = await runLauncher(
      ['--', ...childCommand({ reportPath, exitCode: 0 })],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_FIXTURE_CHILD_ENTRY: childScript,
        RIG_TEST_SUPERVISOR_OBSERVED: supervisorObservedPath,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    expect(
      existsSync(supervisorObservedPath),
      'the exact supervisor exit must have been observed',
    ).toBe(true);
    const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
    expect(outcome.signal).toBeNull();
    expect(
      existsSync(report.root),
      'an ambiguous Windows supervisor completion may not authorize root removal',
    ).toBe(true);
  });

  it('on Windows removes its root only after SIGINT stops its exact child and detached grandchild', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'Windows Job shutdown is Windows-only');

    const preloaderPath = path.join(workDir, 'interrupt-launcher-after-fixture-ready.mjs');
    const interruptFile = path.join(workDir, 'request-launcher-sigint');
    const interruptObservedFile = path.join(workDir, 'launcher-sigint-observed');
    const directPidFile = path.join(workDir, 'windows-interrupt-child.pid');
    const directReleaseFile = path.join(workDir, 'release-windows-interrupt-child');
    const grandchildPidFile = path.join(workDir, 'windows-interrupt-grandchild.pid');
    const grandchildReleaseFile = path.join(workDir, 'release-windows-interrupt-grandchild');
    const reportPath = path.join(workDir, 'windows-interrupt-report.json');

    // The preloader runs only in the launcher. It refuses only the launcher's
    // legacy `taskkill` request, then emits SIGINT after this test writes its
    // private readiness signal. A correct Windows Job implementation therefore
    // has to terminate the exact fixture-owned Job rather than accepting a
    // successful-looking taskkill result or a process-wide test signal.
    await writeFile(
      preloaderPath,
      `
import childProcess from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function refuseOnlyLegacyTaskkill(command, args, options) {
    if (command === 'taskkill') {
      return originalSpawn.call(this, process.execPath, ['-e', 'process.exit(1)'], options);
    }
    return originalSpawn.call(this, command, args, options);
  };
  syncBuiltinESMExports();

  const poll = setInterval(() => {
    if (!existsSync(process.env.RIG_TEST_INTERRUPT_FILE)) return;
    clearInterval(poll);
    writeFileSync(process.env.RIG_TEST_INTERRUPT_OBSERVED_FILE, 'SIGINT', { flag: 'wx' });
    process.emit('SIGINT', 'SIGINT');
  }, 10);
  poll.unref();
}
`,
    );

    const { done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          pidFile: directPidFile,
          grandchildPidFile,
          grandchildReleaseFile,
          reportPath,
          waitForFile: directReleaseFile,
          exitCode: 1,
        }),
      ],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_INTERRUPT_FILE: interruptFile,
        RIG_TEST_INTERRUPT_OBSERVED_FILE: interruptObservedFile,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    let directPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      // Each process writes its own pid only after it has started. The test
      // independently probes both exact pids before authorizing SIGINT, so a
      // passing result cannot be explained by a child that never existed.
      await waitForOrExit(
        () => existsSync(reportPath) && existsSync(directPidFile) && existsSync(grandchildPidFile),
        done,
      );
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
        pid: number;
        root: string;
      };
      directPid = safePid(await readFile(directPidFile, 'utf8'));
      grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(report.pid).toBe(directPid);
      expect(isAlive(directPid), 'the exact direct fixture child must be alive before SIGINT').toBe(
        true,
      );
      expect(
        isAlive(grandchildPid),
        'the exact detached fixture grandchild must be alive before SIGINT',
      ).toBe(true);

      await writeFile(interruptFile, 'SIGINT');
      await waitForOrExit(() => existsSync(interruptObservedFile), done);

      const outcome = await withTimeout(
        done,
        5000,
        'launcher did not close within 5s of the preloader-issued SIGINT',
      );
      expect(outcome.code, outcome.stderr).toBe(130);
      expect(outcome.signal).toBeNull();
      expect(
        {
          directAlive: isAlive(directPid),
          grandchildAlive: isAlive(grandchildPid),
        },
        'SIGINT must stop both exact fixture-owned processes before the root is removed',
      ).toEqual({ directAlive: false, grandchildAlive: false });
      expect(
        existsSync(report.root),
        'the root may be removed only after the owned Windows Job is empty',
      ).toBe(false);
    } finally {
      // These release files address only the fixture-owned processes. They
      // make a failing legacy implementation recoverable without a PID-tree
      // traversal, even when it exits before proving shutdown.
      await writeFile(directReleaseFile, 'release');
      await writeFile(grandchildReleaseFile, 'release');
      if (directPid !== undefined) await waitUntil(() => !isAlive(directPid!), 5000);
      if (grandchildPid !== undefined) await waitUntil(() => !isAlive(grandchildPid!), 5000);
      await withTimeout(done, 5000, 'launcher did not close after fixture release');
    }
  });

  it('on Windows removes its root when the final detached descendant exits during the live Job completion handoff', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'Windows Job lifecycle is Windows-only');

    const preloaderPath = path.join(workDir, 'release-last-descendant-before-job-complete.mjs');
    const completionObservedPath = path.join(workDir, 'live-job-completion-observed-empty');
    const directReleaseFile = path.join(workDir, 'release-windows-live-complete-child');
    const grandchildPidFile = path.join(workDir, 'windows-live-complete-grandchild.pid');
    const grandchildReleaseFile = path.join(workDir, 'release-windows-live-complete-grandchild');
    const reportPath = path.join(workDir, 'windows-live-complete-report.json');

    // This preloader only holds the launcher's private completion write until
    // the fixture's already-observed detached descendant has ended. It does
    // not alter a status result or Windows Job file, so the ordinary helper
    // must freshly establish that the Job is empty at its completion boundary.
    await writeFile(
      preloaderPath,
      `
import fsPromises from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalWriteFile = fsPromises.writeFile;
  let released = false;
  fsPromises.writeFile = async function releaseLastFixtureDescendant(filePath, contents, options) {
    const isCompletion = path.basename(String(filePath)).startsWith('.rig-windows-job-complete-');
    if (isCompletion && !released) {
      released = true;
      writeFileSync(process.env.RIG_TEST_LIVE_COMPLETE_GRANDCHILD_RELEASE, 'release', { flag: 'wx' });
      const pid = Number(readFileSync(process.env.RIG_TEST_LIVE_COMPLETE_GRANDCHILD_PID, 'utf8'));
      const deadline = Date.now() + 3000;
      while (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, 0);
          if (Date.now() >= deadline) throw new Error('fixture grandchild remained alive before completion');
          await new Promise((resolve) => setTimeout(resolve, 10));
        } catch (error) {
          if (error?.code === 'ESRCH') break;
          throw error;
        }
      }
      writeFileSync(process.env.RIG_TEST_LIVE_COMPLETE_OBSERVED, 'empty', { flag: 'wx' });
    }
    return originalWriteFile.call(this, filePath, contents, options);
  };
  syncBuiltinESMExports();
}
`,
    );

    const { done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          grandchildPidFile,
          grandchildReleaseFile,
          reportPath,
          waitForFile: directReleaseFile,
          exitCode: 1,
        }),
      ],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_LIVE_COMPLETE_GRANDCHILD_RELEASE: grandchildReleaseFile,
        RIG_TEST_LIVE_COMPLETE_GRANDCHILD_PID: grandchildPidFile,
        RIG_TEST_LIVE_COMPLETE_OBSERVED: completionObservedPath,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    let grandchildPid: number | undefined;
    try {
      await waitForOrExit(() => existsSync(reportPath) && existsSync(grandchildPidFile), done);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
      grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(
        isAlive(grandchildPid),
        'the exact fixture descendant must be live before the direct child exits',
      ).toBe(true);

      await writeFile(directReleaseFile, 'release');
      await waitForOrExit(() => existsSync(completionObservedPath), done);
      const outcome = await withTimeout(
        done,
        5000,
        'launcher did not close after the final fixture descendant ended during Job completion',
      );

      expect(outcome.code, outcome.stderr).toBe(1);
      expect(outcome.signal).toBeNull();
      expect(
        isAlive(grandchildPid),
        'the controlled final fixture descendant must have ended',
      ).toBe(false);
      expect(
        existsSync(report.root),
        'a Job that became empty during ordinary completion must permit removal of its isolated root',
      ).toBe(false);
    } finally {
      await writeFile(directReleaseFile, 'release');
      await writeFile(grandchildReleaseFile, 'release');
      if (grandchildPid !== undefined) await waitUntil(() => !isAlive(grandchildPid!), 5000);
      await withTimeout(done, 5000, 'launcher did not close after fixture release');
    }
  });

  it('on Windows removes its root when a live descendant exits during an expired live-decision wait, after a direct child that ran past 5 s', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'Windows Job lifecycle is Windows-only');

    const preloaderPath = path.join(workDir, 'block-live-job-completion.mjs');
    const directReleaseFile = path.join(workDir, 'release-windows-expired-wait-child');
    const grandchildPidFile = path.join(workDir, 'windows-expired-wait-grandchild.pid');
    const grandchildReleaseFile = path.join(workDir, 'release-windows-expired-wait-grandchild');
    const reportPath = path.join(workDir, 'windows-expired-wait-report.json');

    // Unconditionally swallows every write aimed at the live completion
    // marker — never letting it land — whether or not the launcher's own
    // JS-side acknowledgment even attempts it (a separate, already
    // reported blocker: ack-deadline-anchored-at-spawn). That isolates
    // this test to the C# live-decision branch alone: the wait must
    // always time out as "unknown" here, whichever of the two blockers
    // is fixed first.
    await writeFile(
      preloaderPath,
      `
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalWriteFile = fsPromises.writeFile;
  fsPromises.writeFile = async function blockLiveJobCompletion(filePath, contents, options) {
    if (path.basename(String(filePath)).startsWith('.rig-windows-job-complete-')) return;
    return originalWriteFile.call(this, filePath, contents, options);
  };
  syncBuiltinESMExports();
}
`,
    );

    const { done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          grandchildPidFile,
          grandchildReleaseFile,
          reportPath,
          waitForFile: directReleaseFile,
          exitCode: 1,
        }),
      ],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    let grandchildPid: number | undefined;
    try {
      await waitForOrExit(() => existsSync(reportPath) && existsSync(grandchildPidFile), done);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
      grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(
        isAlive(grandchildPid),
        'the exact fixture descendant must be live before the direct child exits',
      ).toBe(true);

      // Keeps the direct child running past the 5 s window this
      // blocker's report measured, deterministically — the test itself
      // controls exactly when the direct child is allowed to exit,
      // rather than a best-effort sleep inside the fixture.
      await new Promise((resolve) => setTimeout(resolve, 6000));
      expect(
        isAlive(grandchildPid),
        'the exact fixture descendant must still be live when the direct child is released past 5 s',
      ).toBe(true);

      await writeFile(directReleaseFile, 'release');
      // A short buffer for the direct child to actually exit and the
      // supervisor to capture the Job state and enter its live-decision
      // wait — the descendant released next must die DURING that wait,
      // not before it starts.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await writeFile(grandchildReleaseFile, 'release');
      await waitUntil(() => !isAlive(grandchildPid!), 5000);

      const outcome = await withTimeout(
        done,
        10000,
        'launcher did not close after its live-decision wait expired',
      );

      expect(outcome.signal).toBeNull();
      expect(
        isAlive(grandchildPid),
        'the exact fixture descendant must have ended before the launcher closed',
      ).toBe(false);
      expect(
        existsSync(report.root),
        'an expired live-decision wait must re-query the Job: a descendant that exited during the wait leaves it genuinely empty, and the root must be removable rather than reported stale-live',
      ).toBe(false);
    } finally {
      await writeFile(directReleaseFile, 'release').catch(() => {});
      await writeFile(grandchildReleaseFile, 'release').catch(() => {});
      if (grandchildPid !== undefined) await waitUntil(() => !isAlive(grandchildPid!), 5000);
      await withTimeout(done, 10000, 'launcher did not close after fixture release');
    }
  }, 30000);

  it('on Windows gives SIGINT precedence over ordinary completion after a live Job result', async (ctx) => {
    skipUnless(ctx, process.platform === 'win32', 'Windows Job lifecycle is Windows-only');

    const preloaderPath = path.join(workDir, 'interrupt-after-live-job-result.mjs');
    const interruptObservedPath = path.join(workDir, 'live-job-result-interrupt-observed');
    const directReleaseFile = path.join(workDir, 'release-windows-live-result-child');
    const grandchildPidFile = path.join(workDir, 'windows-live-result-grandchild.pid');
    const grandchildReleaseFile = path.join(workDir, 'release-windows-live-result-grandchild');
    const reportPath = path.join(workDir, 'windows-live-result-report.json');

    // The preloader changes neither supervisor output nor its status files.
    // It emits once only after a successful launcher read has proved the Job
    // result live; a missing/unparseable file is deliberately not a signal.
    await writeFile(
      preloaderPath,
      `
import fsPromises from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

function isLiveJobResult(filePath, contents) {
  const basename = path.basename(String(filePath));
  const currentStatus = basename.startsWith('.rig-windows-job-status-');
  const futureReady = basename.startsWith('.rig-windows-job-ready-');
  if (!currentStatus && !futureReady) return false;
  try {
    return JSON.parse(String(contents)).State === 'live';
  } catch {
    return futureReady && String(contents).trim() === 'live';
  }
}

if (process.argv[1] === process.env.RIG_TEST_LAUNCHER_ENTRY) {
  const originalReadFile = fsPromises.readFile;
  let emitted = false;
  fsPromises.readFile = async function interruptAfterLiveResult(filePath, ...args) {
    const contents = await originalReadFile.call(this, filePath, ...args);
    if (!emitted && isLiveJobResult(filePath, contents)) {
      emitted = true;
      writeFileSync(process.env.RIG_TEST_LIVE_RESULT_INTERRUPT_OBSERVED, 'SIGINT', { flag: 'wx' });
      process.emit('SIGINT', 'SIGINT');
    }
    return contents;
  };
  syncBuiltinESMExports();
}
`,
    );

    const { done } = spawnLauncher(
      [
        '--',
        ...childCommand({
          grandchildPidFile,
          grandchildReleaseFile,
          reportPath,
          waitForFile: directReleaseFile,
          exitCode: 1,
        }),
      ],
      launcherEnv({
        RIG_TEST_LAUNCHER_BASE: base,
        RIG_TEST_LAUNCHER_ENTRY: LAUNCHER,
        RIG_TEST_LIVE_RESULT_INTERRUPT_OBSERVED: interruptObservedPath,
        NODE_OPTIONS: `--import=${pathToFileURL(preloaderPath).href}`,
      }),
    );

    let grandchildPid: number | undefined;
    try {
      await waitForOrExit(() => existsSync(reportPath) && existsSync(grandchildPidFile), done);
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
      grandchildPid = safePid(await readFile(grandchildPidFile, 'utf8'));
      expect(
        isAlive(grandchildPid),
        'the exact detached fixture grandchild must be alive before the live Job result',
      ).toBe(true);

      await writeFile(directReleaseFile, 'release');
      await waitForOrExit(() => existsSync(interruptObservedPath), done);
      const outcome = await withTimeout(
        done,
        5000,
        'launcher did not close within 5s of SIGINT after the live Job result',
      );
      expect(outcome.code, outcome.stderr).toBe(130);
      expect(outcome.signal).toBeNull();
      expect(
        isAlive(grandchildPid),
        'SIGINT must stop the exact detached grandchild before removing the root',
      ).toBe(false);
      expect(
        existsSync(report.root),
        'the root may be removed only after the interrupted Job is empty',
      ).toBe(false);
    } finally {
      await writeFile(directReleaseFile, 'release');
      await writeFile(grandchildReleaseFile, 'release');
      if (grandchildPid !== undefined) await waitUntil(() => !isAlive(grandchildPid!), 5000);
      await withTimeout(done, 5000, 'launcher did not close after fixture release');
    }
  });
});

describe('scripts/test-launcher.mjs: startup reclaim of stale roots', () => {
  it('removes a stale rig-test-run-* root whose marker names this launcher, this host, and a now-dead pid', async () => {
    const stalePid = await deadPid();
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      // This is the only marker state that has positive pre-spawn evidence:
      // no child was ever created, so no child lifecycle identity is missing.
      validMarkerJSON(stalePid, { lifecycle: 'empty' }),
    );

    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), `expected the dead-pid stale root ${control} to be reclaimed`).toBe(
      false,
    );
    expect(outcome.code, outcome.stderr).toBe(0);
  });

  it('retains a dead launching root because a child lifecycle may still be unknown', async () => {
    // `launching` is the durable state the wrapper must record before it
    // starts the child. A launcher killed in this interval leaves no reliable
    // child identity, so a later start must retain the root rather than
    // delete a possibly-live run's TMPDIR. Unlike the preceding
    // `lifecycle: empty` control, lifecycle state is the sole deciding
    // attribute here.
    const ambiguous = await writeStaleRoot(
      'rig-test-run-launching-unknown-child',
      validMarkerJSON(await deadPid(), { lifecycle: 'launching' }),
    );

    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(
      existsSync(ambiguous),
      'a dead launcher in lifecycle=launching has no reliable child identity and must be retained',
    ).toBe(true);
    expect(outcome.code, outcome.stderr).toBe(0);
  });

  it('retains dead markers whose lifecycle cannot prove that a child tree is gone', async () => {
    // Both shapes name this launcher, this host and a launcher PID the OS
    // has proved dead. Neither can prove the child lifecycle: a pre-schema
    // marker records no lifecycle at all, and `running` without a child
    // identity cannot establish that the detached tree has ended. This is
    // deliberately cross-platform; it does not assume POSIX process groups
    // or Windows-specific replacement identity.
    const deadOwnerPid = await deadPid();
    const ambiguousMarkers = [
      ['legacy-no-lifecycle', validMarkerJSON(deadOwnerPid)],
      ['running-without-child-identity', validMarkerJSON(deadOwnerPid, { lifecycle: 'running' })],
    ] as const;
    const roots = await Promise.all(
      ambiguousMarkers.map(([name, marker]) => writeStaleRoot(`rig-test-run-${name}`, marker)),
    );

    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    for (const [index, [name]] of ambiguousMarkers.entries()) {
      expect(
        existsSync(roots[index]!),
        `${name} cannot prove its child tree is gone and must be retained`,
      ).toBe(true);
    }
    expect(outcome.code, outcome.stderr).toBe(0);
  });

  it('never reclaims a root whose marker names a pid that is still alive', async () => {
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid(), { lifecycle: 'empty' }),
    );
    const live = await writeStaleRoot(
      'rig-test-run-live-variant',
      validMarkerJSON(process.pid, { lifecycle: 'empty' }),
    );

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
      validMarkerJSON(await deadPid(), { lifecycle: 'empty' }),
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
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(dead, { lifecycle: 'empty' }),
    );
    const otherLauncher = await writeStaleRoot(
      'rig-test-run-other-launcher',
      validMarkerJSON(dead, { launcher: 'some-other-tool', lifecycle: 'empty' }),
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
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(dead, { lifecycle: 'empty' }),
    );
    const otherHost = await writeStaleRoot(
      'rig-test-run-other-host',
      validMarkerJSON(dead, { hostname: `not-${hostname()}`, lifecycle: 'empty' }),
    );

    await runLauncher(
      ['--', ...childCommand({ exitCode: 0 })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect(existsSync(control), 'the dead-pid control must still be reclaimed').toBe(false);
    expect(
      existsSync(otherHost),
      'a different hostname’s marker proves nothing about liveness here',
    ).toBe(true);
  });

  it('never reclaims a root whose marker file is not valid JSON', async () => {
    const control = await writeStaleRoot(
      'rig-test-run-dead-control',
      validMarkerJSON(await deadPid(), { lifecycle: 'empty' }),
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
      validMarkerJSON(await deadPid(), { lifecycle: 'empty' }),
    );

    // The target lives OUTSIDE the base/prefix entirely, and on its own looks
    // exactly like a valid, stale, reclaimable root — the only thing standing
    // between it and removal is that the entry under `base` is a symlink.
    const target = path.join(workDir, 'real-target-not-under-base');
    await mkdir(path.join(target, 'tmp'), { recursive: true });
    await writeFile(
      path.join(target, '.rig-test-root.json'),
      validMarkerJSON(await deadPid(), { lifecycle: 'empty' }),
    );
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
      validMarkerJSON(await deadPid(), { lifecycle: 'empty' }),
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

  it('a later start retains a root whose launcher is dead but whose child process group is still alive', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'process-group liveness is POSIX-only');

    // Detached, so the sleeper is the leader of its own session: its pid IS
    // its process-group id, exactly what a marker's `childPgid` field names.
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      detached: true,
      stdio: 'ignore',
    });
    const sleeperPid = sleeper.pid;
    if (sleeperPid === undefined) throw new Error('sleeper fixture reported no pid');

    try {
      await waitUntil(() => isAlive(sleeperPid), 2000);

      // Both roots name a dead LAUNCHER pid — they differ only in childPgid,
      // so only that one attribute can be what decides reclaim vs. retain.
      const control = await writeStaleRoot(
        'rig-test-run-dead-control',
        validMarkerJSON(await deadPid(), {
          lifecycle: 'running',
          childPgid: await deadPid(),
        }),
      );
      const live = await writeStaleRoot(
        'rig-test-run-live-childpgid',
        validMarkerJSON(await deadPid(), { lifecycle: 'running', childPgid: sleeperPid }),
      );

      await runLauncher(
        ['--', ...childCommand({ exitCode: 0 })],
        launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
      );

      expect(
        existsSync(control),
        'a root whose launcher AND recorded child process group are both dead must still be reclaimed',
      ).toBe(false);
      expect(
        existsSync(live),
        'a root whose launcher is dead but whose recorded child process group is still alive must be retained',
      ).toBe(true);
    } finally {
      // `sleeper.kill()`, not a raw `process.kill(sleeperPid, …)` — Node
      // itself tracks whether this handle's process has already exited and
      // no-ops rather than signalling a possibly-reused pid.
      sleeper.kill('SIGKILL');
    }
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

  it('an empty or negative RIG_TEST_MIN_FREE_BYTES is refused, never disables the preflight', async () => {
    // Abundant fake free space: the only thing that can still refuse the
    // run is the threshold's own validation, never the ordinary "free <
    // required" comparison falling back to a passing default.
    const ABUNDANT_FAKE_FREE_BYTES = Number.MAX_SAFE_INTEGER;

    for (const invalidThreshold of ['', '-1']) {
      const markerPath = path.join(workDir, `child-ran-${invalidThreshold || 'empty'}.marker`);
      const outcome = await runLauncher(
        ['--', ...childCommand({ pidFile: markerPath, exitCode: 0 })],
        launcherEnv({
          RIG_TEST_LAUNCHER_BASE: base,
          RIG_TEST_MIN_FREE_BYTES: invalidThreshold,
          RIG_TEST_FAKE_FREE_BYTES: String(ABUNDANT_FAKE_FREE_BYTES),
        }),
      );

      // `.soft`: so a failure on `''` does not stop `'-1'` from being
      // observed in the same run.
      expect
        .soft(
          outcome.code,
          `RIG_TEST_MIN_FREE_BYTES=${JSON.stringify(invalidThreshold)} must be refused rather than silently fall back to a passing default: ${outcome.stderr}`,
        )
        .not.toBe(0);
      expect.soft(existsSync(markerPath), 'the child must never have been spawned').toBe(false);
      expect
        .soft(await rootEntries(base), 'no root may be left behind by a refused run')
        .toEqual([]);
    }
  });
});

describe('scripts/test-launcher.mjs: diagnostics directory safety', () => {
  it('diagnostics are written with owner-only permissions and never through a symlinked diagnostics directory', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    skipUnless(ctx, modeBitsExist().ok, modeBitsExist().reason);

    // A file created with the default mode (no explicit `mode` option) under
    // the ambient umask — if THAT already denies every group/other bit, an
    // owner-only mode could never be told apart from the environment's own
    // default here, and the assertion below would be vacuous.
    const defaultMode = 0o666 & ~process.umask();
    skipUnless(
      ctx,
      (defaultMode & 0o077) !== 0,
      `the ambient umask (${process.umask().toString(8)}) already denies every group/other bit on a new file by itself, so an explicit owner-only mode could never be told apart from the default here`,
    );

    // Part 1: a pre-created symlink standing in for the diagnostics
    // directory must never be followed. The launcher still has to exit with
    // the child's own code, but no diagnostics file may land in the
    // symlink's target.
    const symlinkTarget = path.join(workDir, 'diagnostics-symlink-target');
    await mkdir(symlinkTarget, { recursive: true });
    await symlink(symlinkTarget, path.join(base, 'rig-test-diagnostics'), 'dir');

    const floodBytes = 4 * 1024;
    const outcome = await runLauncher(
      ['--', ...childCommand({ exitCode: 5, floodBytes })],
      launcherEnv({ RIG_TEST_LAUNCHER_BASE: base }),
    );

    expect.soft(outcome.code, outcome.stderr).toBe(5);
    expect
      .soft(
        await readdir(symlinkTarget),
        'no diagnostics file may be written through a pre-created symlink standing in for the diagnostics directory',
      )
      .toEqual([]);
    expect
      .soft(
        lstatSync(path.join(base, 'rig-test-diagnostics')).isSymbolicLink(),
        'the symlink entry itself must survive, untouched, as a symlink',
      )
      .toBe(true);

    // Part 2: a normal run's own diagnostics file is owner-only, whatever
    // the ambient umask would otherwise allow — a separate, unsymlinked base
    // so part 1's refusal cannot be what keeps this file from existing.
    const normalBase = await mkdtemp(path.join(await realpath(tmpdir()), 'rp666-diag-mode-'));
    try {
      const reportPath = path.join(workDir, 'mode-report.json');
      const normalOutcome = await runLauncher(
        ['--', ...childCommand({ reportPath, exitCode: 4, floodBytes })],
        launcherEnv({ RIG_TEST_LAUNCHER_BASE: normalBase }),
      );
      expect.soft(normalOutcome.code, normalOutcome.stderr).toBe(4);

      const report = JSON.parse(await readFile(reportPath, 'utf8')) as { root: string };
      const id = path.basename(report.root).replace(/^rig-test-run-/, '');
      const diagPath = path.join(normalBase, 'rig-test-diagnostics', `${id}.log`);
      const diagStat = await stat(diagPath);
      expect
        .soft(
          diagStat.mode & 0o077,
          `diagnostics file mode must deny every group/other bit (ambient umask ${process.umask().toString(8)} would otherwise allow ${(defaultMode & 0o077).toString(8)})`,
        )
        .toBe(0);
    } finally {
      await removeFixture(normalBase);
    }
  });
});

describe('scripts/test-launcher.mjs test helpers: the signal-timeout diagnostic', () => {
  it('names the launcher’s own exit, the elapsed time since the signal, the direct child’s liveness, and whether a root remains', async () => {
    const diagBase = await mkdtemp(path.join(await realpath(tmpdir()), 'rp686-diag-base-'));
    try {
      await mkdir(path.join(diagBase, 'rig-test-run-cheap-stub'), { recursive: true });
      const deadChildPid = await deadPid();
      const killedAt = 5_000;
      const exitRecord: ExitRecord = { code: 143, signal: null, at: killedAt + 1500 };

      // A never-settling promise and a short deadline: this drives the
      // timeout branch of `withTimeoutDiagnostics` cheaply, with no real
      // launcher, child or signal involved.
      await expect(
        withTimeoutDiagnostics(new Promise<void>(() => {}), 10, () =>
          describeSignalTimeout({
            getExit: () => exitRecord,
            killedAt,
            childPid: deadChildPid,
            base: diagBase,
            label: 'stub timeout',
          }),
        ),
      ).rejects.toThrow(
        /code=143.*signal=null.*1500ms after the signal.*alive=false.*root present=true/s,
      );
    } finally {
      await removeFixture(diagBase);
    }
  });

  it('reports that the launcher has not exited, and names how long it has been, when getExit still returns nothing at the deadline', async () => {
    const diagBase = await mkdtemp(path.join(await realpath(tmpdir()), 'rp686-diag-base-'));
    try {
      const deadChildPid = await deadPid();
      const killedAt = Date.now() - 2_000;

      await expect(
        withTimeoutDiagnostics(new Promise<void>(() => {}), 10, () =>
          describeSignalTimeout({
            getExit: () => undefined,
            killedAt,
            childPid: deadChildPid,
            base: diagBase,
            label: 'stub timeout',
          }),
        ),
      ).rejects.toThrow(/has not exited \d+ms after the signal.*alive=false.*root present=false/s);
    } finally {
      await removeFixture(diagBase);
    }
  });
});

// RP-666 round 3, code-reviewer blocker
// `scripts/test-launcher.mjs|job-state|ack-deadline-anchored-at-spawn`:
// `acknowledgeLiveWindowsJob` (round 3: inlined inside `main()`, win32-only,
// not exported or port-injectable) set its 5s acknowledgment deadline once
// at call time — immediately after spawn — and never revisited it. The
// ready marker it is waiting for is written by the Windows Job supervisor
// only after the DIRECT CHILD exits, so for any wrapped command that runs
// longer than 5s (every real `pnpm test`/`test:unit` invocation), the
// deadline had already expired before the marker could even appear, and the
// "complete" acknowledgment this function exists to make was unreachable.
//
// RP-666 round 4, code-reviewer blocker
// `test/template/test-launcher.test.ts|test-integrity|ack anchoring test
// passes on the round-3 Date.now() deadline`: by round 3's close the
// function had moved to `scripts/lib/windows-job.mjs` with no deadline at
// all, but the test below drove time through a fake clock that only the
// function's own `sleep` calls advanced, plus an injected `now` port the
// function never reads. A transcription probe showed that body still PASSED
// against the reintroduced round-3 regression (`deadline = Date.now() +
// 5000` read at call time): the fake `sleep` consumed no real time, so
// ~100 iterations finished in a few real milliseconds, well inside any
// real-clock 5s deadline. The rewrite below measures the real clock the
// regression itself reads, so restoring that regression makes it fail.
describe('scripts/lib/windows-job.mjs: the live Job completion acknowledgment', () => {
  it('anchors its acknowledgment deadline to when the ready marker appears, not to when it is first called', async () => {
    const WINDOWS_JOB_LIB = path.join(repoRoot, 'scripts', 'lib', 'windows-job.mjs');
    let acknowledgeLiveWindowsJob: (ports: {
      sleep: (ms: number) => Promise<void>;
      readReady: () => Promise<{ State?: string } | undefined>;
      writeComplete: () => Promise<void>;
      stopped: () => boolean;
    }) => Promise<void>;
    try {
      ({ acknowledgeLiveWindowsJob } = (await import(pathToFileURL(WINDOWS_JOB_LIB).href)) as {
        acknowledgeLiveWindowsJob: typeof acknowledgeLiveWindowsJob;
      });
    } catch (err) {
      throw new Error(
        `expected scripts/lib/windows-job.mjs to export acknowledgeLiveWindowsJob(ports): ${err}`,
        { cause: err },
      );
    }

    // Real time, not simulated time: the round-3 regression read the real
    // clock (`Date.now() + 5000` at call time), so only a scenario that
    // distinguishes real elapsed time can tell the fixed function apart
    // from that regression — a fake clock advanced solely by counting
    // `sleep` calls cannot, because it never has to wait for anything. The
    // ready marker does not appear until MARKER_AFTER_MS of REAL elapsed
    // time since the first read, which is past the regression's own fixed
    // deadline — standing in for a wrapped command whose own runtime is
    // unknown in advance and ordinarily exceeds 5s (every real `pnpm
    // test`/`test:unit` invocation).
    const ROUND3_DEADLINE_MS = 5000;
    const MARKER_AFTER_MS = 5500;
    // A generous real-time ceiling, read by the fake `sleep` itself: if the
    // function never gives up and the marker fake above is wrong, this
    // rejects with a clear message (ending the poll loop) instead of this
    // test hanging indefinitely.
    const REAL_CEILING_MS = 20_000;

    const firstReadAt = Date.now();
    let notReadyReads = 0;
    const readReady = async (): Promise<{ State?: string } | undefined> => {
      if (Date.now() - firstReadAt < MARKER_AFTER_MS) {
        notReadyReads += 1;
        return undefined;
      }
      return { State: 'live' };
    };
    const sleep = () =>
      new Promise<void>((resolve, reject) => {
        if (Date.now() - firstReadAt > REAL_CEILING_MS) {
          reject(
            new Error(
              `acknowledgeLiveWindowsJob ran past a ${REAL_CEILING_MS}ms real-time test ceiling without finishing`,
            ),
          );
          return;
        }
        setTimeout(resolve, 25);
      });
    let completeCalls = 0;
    let completedAt = 0;
    const writeComplete = async () => {
      completeCalls += 1;
      completedAt = Date.now();
    };
    const stopped = () => false;

    await expect(
      acknowledgeLiveWindowsJob({ sleep, readReady, writeComplete, stopped }),
    ).resolves.toBeUndefined();

    // Premise: the fake was actually read as not-ready before it reported
    // live, or this proves nothing about waiting for the marker.
    expect(
      notReadyReads,
      'the marker fake must be read as not-ready at least once before it reports live, or this test cannot distinguish waiting from an immediate read',
    ).toBeGreaterThan(0);

    // Discriminating assertion: a deadline anchored at call time (the
    // round-3 regression) gives up at ROUND3_DEADLINE_MS and never calls
    // writeComplete, so resolving alone does not catch it — only
    // `completeCalls` does.
    expect(
      completeCalls,
      'the ready marker appeared only after 5.5 real seconds; a deadline anchored at call time (the round-3 regression) would have given up at 5s and never acknowledged it',
    ).toBeGreaterThanOrEqual(1);
    expect(
      completedAt - firstReadAt,
      "the acknowledgment must land at or after the round-3 regression's own fixed deadline, proving it was not reached by that deadline alone",
    ).toBeGreaterThanOrEqual(ROUND3_DEADLINE_MS);
  }, 25_000);

  // Regression found during RP-666 Green: the extracted function calls
  // `writeComplete()` outside any try, so a rejected write becomes a
  // rejection of `acknowledgeLiveWindowsJob` itself instead of a retried
  // write — the original inlined closure caught and retried it.
  it('a writeComplete that rejects does not reject acknowledgeLiveWindowsJob, and the write is retried', async () => {
    const WINDOWS_JOB_LIB = path.join(repoRoot, 'scripts', 'lib', 'windows-job.mjs');
    let acknowledgeLiveWindowsJob: (ports: {
      sleep: (ms: number) => Promise<void>;
      readReady: () => Promise<{ State?: string } | undefined>;
      writeComplete: () => Promise<void>;
      stopped: () => boolean;
    }) => Promise<void>;
    try {
      ({ acknowledgeLiveWindowsJob } = (await import(pathToFileURL(WINDOWS_JOB_LIB).href)) as {
        acknowledgeLiveWindowsJob: typeof acknowledgeLiveWindowsJob;
      });
    } catch (err) {
      throw new Error(
        `expected scripts/lib/windows-job.mjs to export acknowledgeLiveWindowsJob(ports): ${err}`,
        { cause: err },
      );
    }

    const sleep = async () => {};
    // `readReady` resolves ready on its very first call: the regression is
    // in the write path, not in waiting for the marker.
    const readReady = async (): Promise<{ State?: string } | undefined> => ({ State: 'live' });
    let writeCalls = 0;
    const writeComplete = async () => {
      writeCalls += 1;
      if (writeCalls === 1) {
        throw new Error('simulated transient write failure');
      }
    };
    const stopped = () => false;

    await expect(
      acknowledgeLiveWindowsJob({ sleep, readReady, writeComplete, stopped }),
    ).resolves.toBeUndefined();

    expect(
      writeCalls,
      'a rejected writeComplete must be retried, not left as an unhandled rejection that kills the caller',
    ).toBeGreaterThanOrEqual(2);
  });
});
