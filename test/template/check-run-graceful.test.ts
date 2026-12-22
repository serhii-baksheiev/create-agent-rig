import { execFile, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { onlyOnWindows, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

// RP-611 — graceful stop for `--timeout`.
//
// `--timeout`'s kill used to be SIGKILL (POSIX, whole process group) or
// `taskkill /pid <pid> /T /F` (Windows) the instant the deadline fired — no
// chance for the checked command to flush, close a lock, or shut a worker
// down cleanly. `check-run.mjs` now ships an opt-in `--grace <seconds>` flag
// that gives it one.
//
// The contract under test:
//   - `--grace` is only meaningful with `--timeout`; using it alone, or with
//     a missing/zero/negative/non-numeric value, exits 2.
//   - On a timeout with `--grace G`: SIGTERM (POSIX, process group) /
//     non-forced `taskkill /T` (Windows) first, wait up to G seconds, THEN
//     SIGKILL / `taskkill /T /F`. On Windows, a non-forced `taskkill /T`
//     does not reach a console child with no window at all — there,
//     `stop.termSent` is false, no grace is ever waited, and the forced kill
//     follows at once.
//   - The journal's `check-result` record gains a `survivors` key, and
//     exactly one `check-run: survivors: <status>` stderr line is printed
//     (regardless of `RIG_RUN_DIR`), whenever `--grace` was given AND the
//     checked command actually started — after a timeout's graceful stop, AND
//     (RP-616) after a child that exits on its own before the timeout ever
//     fires. A command that never started (`outcome: 'spawn-error'`) gets
//     neither (RP-616 gate round 1): there is nothing to report a survivor
//     of. `survivors.after` records which case produced the report,
//     `'timeout'` or `'exit'`. `survivors.status` is NEVER `'none'` —
//     absence can never be proven here, only "found" or "unknown". The
//     `stop` key is added only in the timeout case, because nothing was
//     stopped in the other one.
//   - Survivor identification (POSIX) is narrowed twice over, each narrowing
//     closing a security gate-round finding against the one before it. The
//     old "any process `lsof` lists for the capture-file PATH" rule killed an
//     unrelated `tail -f` on the file, and would kill the holder of a symlink
//     swapped in at the path — fixed by requiring fd 1/2 specifically, plus a
//     before-and-after path check. That before-and-after check then proved
//     racy: `lsof` re-resolves the path by NAME partway through its own run
//     (about 130 ms on this host), so a surviving process that swapped the
//     path out and back inside that window could make `lsof` name a
//     DIFFERENT, unrelated process as the holder, and that one was reaped
//     instead (measured 2 of 20 tries). The rule now checked is descriptor
//     identity, not a second path re-check: `lsof -w -F pfiD -- <stdoutPath>
//     <stderrPath>` is asked for each pid's device (`D`, hex) and inode (`i`,
//     decimal) alongside its fd, and a pid counts only when one of its fd 1
//     or 2 records carries a `D`/`i` pair equal to `fstatSync(fd, { bigint:
//     true })` of ONE of check-run's own two held descriptors (`fds`) — a
//     record missing `D`/`i`, or matching neither descriptor, does not count.
//     The PATH check stays, but only BEFORE the `lsof` call (regular file,
//     not a symlink, same dev/inode as check-run's own descriptor) — it
//     catches an already-swapped path without racing `lsof`'s own internal
//     re-resolution; on a mismatch the scan is `'failed'`, nothing is killed,
//     and the status is `'unknown'`. The stated limit this leaves: a
//     same-user process that itself makes the run's capture file its OWN
//     stdout/stderr is indistinguishable from the run's own descendant, and
//     is treated as the run's (reported `'found'`, reaped).
//   - `findOutputHolders` is an exported test seam,
//     `({ paths, fds, candidates = LSOF_CANDIDATES }) => { scan, pids }`.
//     Importing `check-run.mjs` never runs its CLI — `main` stays guarded by
//     `invokedDirectly()`. Bounds: `lsof` gets a 5s timeout and a 64 KiB
//     `maxBuffer`; either one hit gives `'failed'`, never a truncated
//     `'complete'`. Pid ≤ 1 and the caller's own `process.pid` are never
//     returned.
//
// The independent oracle (`invariants.md`): every expected value below is
// typed by hand, and a fixture's own liveness is checked by the TEST, from a
// pid the fixture itself wrote to a file (`process.kill(pid, 0)`), never by
// asking check-run whether something is alive.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universalDir, '.claude', 'scripts');
const scriptPath = (name: string) => path.join(scriptsDir, name);

const CHECK_RUN = scriptPath('check-run.mjs');

/** The opposite of `onlyOnWindows()` — see check-run.test.ts's own copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'process-group SIGTERM/SIGKILL and setsid-based reparenting are POSIX process semantics; there is no Windows equivalent to measure',
});

type RunResult = { code: number; stdout: string; stderr: string; out: string };

const run = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        stdout,
        stderr,
        out: stdout + stderr,
      });
    });
  });

const hermeticEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('RIG_RUN_DIR' in extra)) delete env.RIG_RUN_DIR;
  return env;
};

const runCheckRun = (
  args: string[],
  { cwd, env = hermeticEnv() }: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<RunResult> => run(process.execPath, [CHECK_RUN, ...args], cwd, env);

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

// --- fixture runners --------------------------------------------------------

/** A generic fake "test runner": reads a JSON config from argv[2] and exits as configured. */
const RUNNER_SOURCE = `
const config = JSON.parse(process.argv[2] ?? '{}');
for (const line of config.lines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

/**
 * Writes its own pid to argv[2] immediately, traps SIGTERM by writing
 * argv[3] (the marker) and exiting cleanly, and otherwise sleeps 60s.
 */
const TERM_TRAP_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
const markerFile = process.argv[3];
process.on('SIGTERM', () => {
  writeFileSync(markerFile, 'termed');
  process.exit(0);
});
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 60000);
`;

/** Writes its own pid to argv[2] immediately, installs a no-op SIGTERM handler, and sleeps 60s. */
const IGNORE_TERM_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
process.on('SIGTERM', () => {});
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 60000);
`;

/** The RP-538 grandchild: ignores SIGTERM, writes its own pid, sleeps 900s. */
const GRANDCHILD_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
process.on('SIGTERM', () => {});
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 900000);
`;

/**
 * Spawns the grandchild `detached: true` (its own process group — `setsid`
 * on POSIX) with the caller-chosen stdio mode, then exits immediately — the
 * grandchild is reparented the instant this process exits.
 */
const INTERMEDIATE_SOURCE = `
import { spawn } from 'node:child_process';
const grandchildPath = process.argv[2];
const pidFile = process.argv[3];
const stdioMode = process.argv[4] === 'ignore' ? 'ignore' : 'inherit';
const child = spawn(process.execPath, [grandchildPath, pidFile], {
  detached: true,
  stdio: stdioMode,
});
child.unref();
process.exit(0);
`;

/**
 * The direct child check-run spawns: starts the intermediate (which itself
 * spawns and detaches the grandchild), waits until the grandchild's own pid
 * file exists, then sleeps 60s — so there is something in THIS process's own
 * group (the group `--timeout`'s SIGTERM/SIGKILL target) for the grandchild
 * to have already escaped by the time the deadline fires.
 */
const DIRECT_CHILD_SOURCE = `
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
const intermediatePath = process.argv[2];
const grandchildPath = process.argv[3];
const pidFile = process.argv[4];
const stdioMode = process.argv[5] === 'ignore' ? 'ignore' : 'inherit';
spawn(process.execPath, [intermediatePath, grandchildPath, pidFile, stdioMode], {
  stdio: 'inherit',
});
const deadline = Date.now() + 5000;
while (!existsSync(pidFile) && Date.now() < deadline) {
  // busy-wait briefly for the grandchild's own pid file
}
setTimeout(() => {}, 60000);
`;

/**
 * RP-616 — the RP-538 shape (direct child spawns an intermediate that
 * detaches the grandchild, which escapes check-run's own process group),
 * except the direct child EXITS 0 on its own as soon as the grandchild's pid
 * file exists, instead of sleeping — so the whole run finishes well before
 * `--timeout`, with the grandchild left behind as a survivor of a normal
 * exit rather than of a timeout's graceful stop.
 */
const DIRECT_CHILD_EXITS_SOURCE = `
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
const intermediatePath = process.argv[2];
const grandchildPath = process.argv[3];
const pidFile = process.argv[4];
const stdioMode = process.argv[5] === 'ignore' ? 'ignore' : 'inherit';
spawn(process.execPath, [intermediatePath, grandchildPath, pidFile, stdioMode], {
  stdio: 'inherit',
});
const deadline = Date.now() + 5000;
while (!existsSync(pidFile) && Date.now() < deadline) {
  // busy-wait briefly for the grandchild's own pid file
}
process.exit(0);
`;

/** A plain checked-command fixture: no TERM handling, just sleeps 60s. */
const PLAIN_SLEEP_SOURCE = `
setTimeout(() => {}, 60000);
`;

/**
 * An UNRELATED process (never part of check-run's own process group): opens
 * the given path by name as an ordinary fd (never fd 0/1/2 — `openSync`
 * always returns the lowest-numbered fd not already in use, which for a
 * plain Node process is 3 or higher), writes its own pid, and sleeps 60s —
 * the shape the new identification rule must NOT report (holding a path by
 * an arbitrary fd is not holding it as fd 1/2).
 */
const OPEN_PATH_SLEEPER_SOURCE = `
import { openSync, writeFileSync } from 'node:fs';
const targetPath = process.argv[2];
const pidFile = process.argv[3];
openSync(targetPath, 'r');
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 60000);
`;

/**
 * An UNRELATED process whose own fd 1 (stdout) is whatever the SPAWNING test
 * wired it to via the `stdio` option — this script itself never touches fd
 * 1 at all, so the same source serves both "stdout IS the genuine capture
 * file" (S3) and "stdout is a file F the test later swaps in at the capture
 * path" (S2). Writes its own pid to a SEPARATE file (never stdout, which may
 * be redirected) and sleeps 60s.
 */
const UNRELATED_SLEEPER_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 60000);
`;

// --- test plumbing -----------------------------------------------------------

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

const freshRunDir = async (): Promise<string> =>
  trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-'));
const freshCwd = async (): Promise<string> =>
  trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-cwd-'));

const loadRunJournal = async () =>
  (await import(pathToFileURL(scriptPath('run-journal.mjs')).href)) as {
    readRun: (input: { runDir: string }) => { decisions: unknown[]; events: CheckResultEvent[] };
  };

type StopRecord = {
  graceSeconds: number;
  termSent: boolean;
  exitedWithinGrace: boolean;
  killSent: boolean;
};

type SurvivorsRecord = {
  status: 'found' | 'unknown';
  pids: number[];
  reaped: number[];
  remaining: number[];
  processGroupEmpty: boolean | null;
  outputFileScan: 'complete' | 'unavailable' | 'failed';
  reason: string;
  // RP-616 — which case produced this report: a normal exit under `--grace`,
  // or (as before RP-616) a timeout's graceful stop.
  after: 'exit' | 'timeout';
};

type CheckResultEvent = {
  seq: number;
  at: string;
  kind: string;
  data: {
    schema: number;
    name: string;
    command: string;
    outcome: 'pass' | 'fail' | 'spawn-error';
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    failedTests: string[];
    tail?: string;
    log: string;
    stop?: StopRecord;
    survivors?: SurvivorsRecord;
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

/** Poll until `file` exists (or `timeoutMs` elapses) and return its trimmed text, `''` if it never appeared. */
const pollForFile = async (file: string, timeoutMs = 3000): Promise<string> => {
  const { readFile } = await import('node:fs/promises');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(file, 'utf8')).trim();
      if (text !== '') return text;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch {
    return '';
  }
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Poll until `pid` is no longer alive (or `timeoutMs` elapses). */
const waitUntilDead = async (pid: number, timeoutMs = 5000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  let alive = isAlive(pid);
  while (alive && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    alive = isAlive(pid);
  }
  return !alive;
};

/** Exact-pid cleanup for a fixture's own leftover process — never by name or pattern. */
const killIfAlive = (pid: number | null | undefined): void => {
  if (!pid || Number.isNaN(pid)) return;
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
};

// --- survivor-identification test plumbing (RP-611 gate round 1) -----------

type CapturePaths = { stdoutPath: string; stderrPath: string };

/** Poll `dir` until it holds both of check-run's own `*-stdout.tmp`/`*-stderr.tmp` capture files, or give up. */
const findCaptureFiles = async (dir: string, timeoutMs = 5000): Promise<CapturePaths | null> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      entries = [];
    }
    const stdoutName = entries.find((name) => name.endsWith('-stdout.tmp'));
    const stderrName = entries.find((name) => name.endsWith('-stderr.tmp'));
    if (stdoutName && stderrName) {
      return { stdoutPath: path.join(dir, stdoutName), stderrPath: path.join(dir, stderrName) };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
};

type LiveCheckRun = {
  pid: number | null;
  waitClose: (timeoutMs?: number) => Promise<number | null>;
  stderrText: () => string;
};

/** Spawns check-run LIVE (not through `execFile`), so the test can act while it is still running. */
const spawnCheckRunLive = (
  args: string[],
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
): LiveCheckRun => {
  const proc = spawn(process.execPath, [CHECK_RUN, ...args], { cwd, env });
  const stderrChunks: string[] = [];
  proc.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  let exited = false;
  let exitCode: number | null = null;
  const closeListeners: Array<(code: number | null) => void> = [];
  proc.on('close', (code) => {
    exited = true;
    exitCode = code;
    for (const listener of closeListeners) listener(code);
  });
  return {
    pid: proc.pid ?? null,
    stderrText: () => stderrChunks.join(''),
    waitClose: (timeoutMs = 20_000) =>
      new Promise((resolve) => {
        if (exited) {
          resolve(exitCode);
          return;
        }
        const timer = setTimeout(() => resolve(null), timeoutMs);
        closeListeners.push((code) => {
          clearTimeout(timer);
          resolve(code);
        });
      }),
  };
};

type FindOutputHoldersResult = { scan: 'complete' | 'unavailable' | 'failed'; pids: number[] };
type FindOutputHoldersFn = (input: {
  paths: [string, string];
  fds: [number, number];
  candidates?: string[];
}) => FindOutputHoldersResult;

/** The template script, imported as a module — never through its CLI (`invokedDirectly()` stays false here). */
const loadCheckRunModule = async (): Promise<{ findOutputHolders?: FindOutputHoldersFn }> =>
  (await import(pathToFileURL(CHECK_RUN).href)) as { findOutputHolders?: FindOutputHoldersFn };

/** Writes a POSIX shell script fixture and marks it executable — a fake `lsof` for the `findOutputHolders` unit tests. */
const writeExecutable = async (dir: string, name: string, source: string): Promise<string> => {
  const file = path.join(dir, name);
  await writeFile(file, source);
  await chmod(file, 0o755);
  return file;
};

/** A throwaway capture-file pair opened by this TEST process itself, for the `findOutputHolders` unit tests. */
const openDummyCapturePair = (
  dir: string,
): { paths: [string, string]; fds: [number, number]; close: () => void } => {
  const stdoutPath = path.join(dir, 'dummy-stdout.tmp');
  const stderrPath = path.join(dir, 'dummy-stderr.tmp');
  writeFileSync(stdoutPath, '');
  writeFileSync(stderrPath, '');
  const stdoutFd = openSync(stdoutPath, 'r');
  const stderrFd = openSync(stderrPath, 'r');
  return {
    paths: [stdoutPath, stderrPath],
    fds: [stdoutFd, stderrFd],
    close: () => {
      try {
        closeSync(stdoutFd);
      } catch {
        // already closed
      }
      try {
        closeSync(stderrFd);
      } catch {
        // already closed
      }
    },
  };
};

/**
 * The `lsof -F pfiD` identity of an open fd, as both the hex/decimal strings
 * `D`/`i` records carry and the raw bigints to derive a deliberately
 * mismatched value from — `fstatSync(fd, { bigint: true })`, the same call
 * (and the same precision) `findOutputHolders` itself uses.
 */
const fdIdentity = (
  fd: number,
): { deviceHex: string; inodeDec: string; dev: bigint; ino: bigint } => {
  const stat = fstatSync(fd, { bigint: true });
  return {
    deviceHex: `0x${stat.dev.toString(16)}`,
    inodeDec: stat.ino.toString(),
    dev: stat.dev,
    ino: stat.ino,
  };
};

// --- POSIX-only scenarios ----------------------------------------------------

describe('--grace gives a TERM-handling child its grace period', () => {
  it(
    "gives a child that exits on TERM its grace: the TERM handler's marker exists",
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const start = Date.now();
      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      const pidText = await pollForFile(pidFile, 500);
      const checkedPid = pidText === '' ? null : Number(pidText);

      try {
        expect(
          existsSync(markerFile),
          `the TERM handler marker was never written — the child was never given its grace ` +
            `period: ${result.out}`,
        ).toBe(true);
        expect(elapsedMs).toBeLessThan(8_000);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.outcome).toBe('fail');
        expect(record!.data.timedOut).toBe(true);
        expect(record!.data.stop).toEqual({
          graceSeconds: 10,
          termSent: true,
          exitedWithinGrace: true,
          killSent: false,
        });
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});

// Regression pin for a defect found and fixed after the controller's report:
// check-run's own exit code USED TO be taken straight from the CHECKED
// COMMAND's exit code (`return exitCode !== null ? exitCode : 1` — both the
// RIG_RUN_DIR and no-RIG_RUN_DIR return paths), with no regard for
// `timedOut`. A child that traps SIGTERM and exits 0 during its grace period
// (exactly test A's own fixture and flags) made check-run ITSELF exit 0 even
// though the recorded outcome was 'fail' and timedOut was true — a required
// check that timed out would read as green to anything that only looks at
// the process exit code (a CI job, `gate-stop-dod`), never reaching the
// journal at all. The two tests below now pin the fixed behaviour.
describe('--grace never lets a gracefully-exited child mask a timeout in check-run’s own exit code', () => {
  it(
    'a timed-out check exits non-zero even when the child exits 0 from its TERM handler under --grace',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile, 500);
      const checkedPid = pidText === '' ? null : Number(pidText);

      try {
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.outcome).toBe('fail');
        expect(record!.data.timedOut).toBe(true);

        expect(
          result.code,
          `check-run exited 0 — the journal says outcome 'fail'/timedOut true, but the ` +
            `process exit code came straight from the child's own exit(0): ${result.out}`,
        ).not.toBe(0);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );

  it(
    'the same holds without RIG_RUN_DIR — that early-return path also forwards the exit code unexamined',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv() },
      );

      const pidText = await pollForFile(pidFile, 500);
      const checkedPid = pidText === '' ? null : Number(pidText);

      try {
        expect(
          result.code,
          `check-run exited 0 with no RIG_RUN_DIR even though the check timed out: ${result.out}`,
        ).not.toBe(0);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});

describe('--grace kills a TERM-ignoring child only after the grace elapses', () => {
  it(
    'kills a child that ignores TERM after the grace, within a bound',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'ignore-term.mjs', IGNORE_TERM_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');

      const start = Date.now();
      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '2',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the checked command never wrote its pid file: ${result.out}`).not.toBe('');
      const checkedPid = Number(pidText);

      try {
        expect(elapsedMs).toBeGreaterThanOrEqual(2_500);
        expect(elapsedMs).toBeLessThan(13_000);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.stop?.killSent).toBe(true);
        expect(record!.data.stop?.exitedWithinGrace).toBe(false);

        expect(
          await waitUntilDead(checkedPid),
          `checked command pid ${checkedPid} is still alive`,
        ).toBe(true);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});

describe('--grace reports and reaps a setsid grandchild that outlived the group kill', () => {
  it(
    'reports a setsid grandchild that outlived the kill as a survivor, never as none, and reaps it by exact pid',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
      const directChildPath = await writeFixture(cwd, 'direct-child.mjs', DIRECT_CHILD_SOURCE);
      const pidFile = path.join(cwd, 'grandchild.pid');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '2',
          '--grace',
          '1',
          '--',
          process.execPath,
          directChildPath,
          intermediatePath,
          grandchildPath,
          pidFile,
          'inherit',
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
      const grandchildPid = Number(pidText);

      try {
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('found');
        // RP-616 — this report followed a timeout's graceful stop, never a
        // normal exit.
        expect(survivors!.after).toBe('timeout');
        expect(survivors!.pids).toContain(grandchildPid);
        expect(survivors!.reaped).toContain(grandchildPid);
        expect(survivors!.outputFileScan).toBe('complete');

        const survivorLines = result.stderr
          .split('\n')
          .filter((line) => line.startsWith('check-run: survivors: '));
        expect(survivorLines, result.stderr).toHaveLength(1);
        expect(survivorLines[0]).toMatch(/^check-run: survivors: found\b/);

        expect(
          await waitUntilDead(grandchildPid),
          `grandchild pid ${grandchildPid} is still alive`,
        ).toBe(true);
      } finally {
        killIfAlive(grandchildPid);
      }
    },
  );
});

describe('--grace reports unknown, never none, for a survivor it cannot see', () => {
  it(
    'reports unknown, not none, for a setsid grandchild that also closed its output, and does not reap what it cannot identify',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
      const directChildPath = await writeFixture(cwd, 'direct-child.mjs', DIRECT_CHILD_SOURCE);
      const pidFile = path.join(cwd, 'grandchild.pid');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '2',
          '--grace',
          '1',
          '--',
          process.execPath,
          directChildPath,
          intermediatePath,
          grandchildPath,
          pidFile,
          'ignore',
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
      const grandchildPid = Number(pidText);

      try {
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('unknown');
        expect(survivors!.pids).toEqual([]);
        expect(typeof survivors!.reason, 'no reason was given for the unknown status').toBe(
          'string',
        );
        expect(
          survivors!.reason.length,
          'the reason given for the unknown status is empty',
        ).toBeGreaterThan(0);

        expect(
          isAlive(grandchildPid),
          `grandchild pid ${grandchildPid} should still be alive`,
        ).toBe(true);
      } finally {
        killIfAlive(grandchildPid);
      }
    },
  );
});

describe('without --grace, a timed-out run stays exactly today’s behaviour (regression)', () => {
  it("without --grace a timed-out run is exactly today's", { timeout: 60_000 }, async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
    const pidFile = path.join(cwd, 'checked.pid');
    const markerFile = path.join(cwd, 'marker.txt');

    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '1',
        '--',
        process.execPath,
        fixturePath,
        pidFile,
        markerFile,
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const pidText = await pollForFile(pidFile, 500);
    const checkedPid = pidText === '' ? null : Number(pidText);

    try {
      // Proves the child actually started (so "no marker" below means SIGKILL
      // was immediate, not that the command never ran at all).
      expect(pidText, `the checked command never wrote its pid file: ${result.out}`).not.toBe('');
      expect(existsSync(markerFile), 'the TERM handler ran — SIGKILL was not immediate').toBe(
        false,
      );

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(record!.data.outcome).toBe('fail');
      expect(record!.data.timedOut).toBe(true);
      expect(Object.keys(record!.data).sort()).toEqual([
        'command',
        'exitCode',
        'failedTests',
        'log',
        'name',
        'outcome',
        'schema',
        'signal',
        'tail',
        'timedOut',
      ]);

      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines).toEqual([]);
    } finally {
      killIfAlive(checkedPid);
    }
  });
});

// RP-616 — the companion regression: without --grace at all, a run that
// completes on its own (never mind a timeout) still records exactly the
// same keys it always has, with no survivors line.
describe('without --grace, a run that completes on its own stays exactly today’s behaviour (regression)', () => {
  it(
    "without --grace a run that completes on its own records exactly today's keys and prints no survivors line",
    { timeout: 60_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

      const result = await runCheckRun(
        ['--name', 'unit', '--timeout', '30', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      expect(result.code, result.out).toBe(0);

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(Object.keys(record!.data).sort()).toEqual([
        'command',
        'exitCode',
        'failedTests',
        'log',
        'name',
        'outcome',
        'schema',
        'signal',
        'timedOut',
      ]);

      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines).toEqual([]);
    },
  );
});

// RP-616 — replaces the RP-611 limit below on purpose: a run that completes
// on its own now gets the same survivor report a timeout gets, just never a
// `stop` key (nothing was stopped). `survivors.after` says which case it was.
describe('--grace reports survivors after a run that completes on its own, not only after a timeout', () => {
  it(
    'a run that completes on its own under --grace gets a survivor report after the exit',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '30',
          '--grace',
          '5',
          '--',
          ...runnerCommand(runnerPath, { exitCode: 0 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      expect(result.code, result.out).toBe(0);

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(record!.data).not.toHaveProperty('stop');

      const survivors = record!.data.survivors;
      expect(survivors, 'no survivors record was added').toBeDefined();
      expect(survivors!.after).toBe('exit');
      expect(survivors!.status).toBe('unknown');
      expect(survivors!.processGroupEmpty).toBe(true);
      expect(survivors!.outputFileScan).toBe('complete');
      expect(survivors!.pids).toEqual([]);
      expect(typeof survivors!.reason, 'no reason was given for the unknown status').toBe('string');
      expect(
        survivors!.reason.length,
        'the reason given for the unknown status is empty',
      ).toBeGreaterThan(0);

      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines, result.stderr).toHaveLength(1);
      expect(survivorLines[0]).toMatch(/^check-run: survivors: unknown\b/);
    },
  );

  it(
    'reports a setsid grandchild left behind by a run that exits on its own as found, and reaps it by exact pid',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
      const directChildPath = await writeFixture(
        cwd,
        'direct-child-exits.mjs',
        DIRECT_CHILD_EXITS_SOURCE,
      );
      const pidFile = path.join(cwd, 'grandchild.pid');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '30',
          '--grace',
          '2',
          '--',
          process.execPath,
          directChildPath,
          intermediatePath,
          grandchildPath,
          pidFile,
          'inherit',
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
      const grandchildPid = Number(pidText);

      try {
        expect(result.code, result.out).toBe(0);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data).not.toHaveProperty('stop');

        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.after).toBe('exit');
        expect(survivors!.status).toBe('found');
        expect(survivors!.pids).toContain(grandchildPid);
        expect(survivors!.reaped).toContain(grandchildPid);

        expect(
          await waitUntilDead(grandchildPid),
          `grandchild pid ${grandchildPid} is still alive`,
        ).toBe(true);

        const survivorLines = result.stderr
          .split('\n')
          .filter((line) => line.startsWith('check-run: survivors: '));
        expect(survivorLines, result.stderr).toHaveLength(1);
        expect(survivorLines[0]).toMatch(/^check-run: survivors: found\b/);
      } finally {
        killIfAlive(grandchildPid);
      }
    },
  );

  it(
    'a run that exits with a failing code under --grace keeps its own exit code and still gets the report',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '30',
          '--grace',
          '5',
          '--',
          ...runnerCommand(runnerPath, { exitCode: 3 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      expect(result.code, result.out).toBe(3);

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(record!.data).not.toHaveProperty('stop');
      expect(record!.data.survivors, 'no survivors record was added').toBeDefined();
      expect(record!.data.survivors!.after).toBe('exit');
    },
  );
});

// RP-616 gate round 1.
describe('--grace never waits on a survivor report for a command that was never started', () => {
  it(
    'a command that cannot be started under --grace prints no survivors line and takes no survivor wait',
    { timeout: 60_000 },
    async () => {
      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const missingPath = path.join(cwd, 'this-command-does-not-exist');

      const startWithGrace = Date.now();
      const result = await runCheckRun(
        ['--name', 'unit', '--timeout', '30', '--grace', '5', '--', missingPath],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedWithGrace = Date.now() - startWithGrace;

      expect(result.code, result.out).toBe(127);

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(record!.data.outcome).toBe('spawn-error');
      expect(record!.data).not.toHaveProperty('survivors');

      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors:'));
      expect(survivorLines, result.stderr).toEqual([]);

      // Relative bound: the baseline is the same command without --grace, so
      // start-up cost is in both terms.
      const startWithoutGrace = Date.now();
      await runCheckRun(['--name', 'unit', '--timeout', '30', '--', missingPath], {
        cwd,
        env: hermeticEnv({ RIG_RUN_DIR: runDir }),
      });
      const elapsedWithoutGrace = Date.now() - startWithoutGrace;

      expect(
        elapsedWithGrace - elapsedWithoutGrace,
        `with --grace took ${elapsedWithGrace}ms, without took ${elapsedWithoutGrace}ms — a ` +
          `command that never started should not pay extra for a survivor wait`,
      ).toBeLessThan(600);
    },
  );
});

// RP-616 gate round 1 (stated limit, pinned).
describe('--grace reports unknown, with the group not empty, for a redirected group member left behind by a normal exit', () => {
  it(
    'after a normal exit, a group member that redirected its output is reported unknown with the group not empty, and is not reaped',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const pidFile = path.join(cwd, 'sleeper.pid');
      const script = `sleep 60 >/dev/null 2>&1 &\necho $! > '${pidFile}'\nexit 0\n`;

      const result = await runCheckRun(
        ['--name', 'unit', '--timeout', '30', '--grace', '2', '--', '/bin/sh', '-c', script],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the backgrounded sleep never wrote its pid file: ${result.out}`).not.toBe(
        '',
      );
      const sleeperPid = Number(pidText);

      try {
        expect(result.code, result.out).toBe(0);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data).not.toHaveProperty('stop');

        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.after).toBe('exit');
        expect(survivors!.status).toBe('unknown');
        expect(survivors!.processGroupEmpty).toBe(false);
        expect(survivors!.pids).toEqual([]);

        expect(
          isAlive(sleeperPid),
          `the backgrounded sleep (pid ${sleeperPid}) should still be alive — it was never reaped`,
        ).toBe(true);

        expect(
          survivors!.reason,
          'the reason still claims the process left the group, though it never did',
        ).toContain('process group is not empty');
      } finally {
        killIfAlive(sleeperPid);
      }
    },
  );
});

describe('an interrupt to check-run itself still kills at once, even under --grace', () => {
  it(
    'an interrupt sent to check-run itself still kills at once, even with --grace',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const checkRunProcess = spawn(
        process.execPath,
        [
          CHECK_RUN,
          '--name',
          'unit',
          '--timeout',
          '30',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const stderrChunks: string[] = [];
      checkRunProcess.stderr?.on('data', (chunk: Buffer) =>
        stderrChunks.push(chunk.toString('utf8')),
      );

      let checkedPid: number | null = null;
      let checkRunExited = false;
      checkRunProcess.on('close', () => {
        checkRunExited = true;
      });
      try {
        const pidText = await pollForFile(pidFile);
        expect(pidText, 'the checked command never wrote its pid file').not.toBe('');
        checkedPid = Number(pidText);

        process.kill(checkRunProcess.pid!, 'SIGINT');

        const code: number | null = await new Promise<number | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 10_000);
          checkRunProcess.on('close', (exitCode) => {
            clearTimeout(timer);
            resolve(exitCode);
          });
        });
        expect(code, 'check-run did not exit within 10s of being interrupted').toBe(130);
        expect(
          existsSync(markerFile),
          'the checked command finished its grace-period handler instead of being killed at once',
        ).toBe(false);

        // An interrupt is an immediate kill, not a graceful stop — no
        // survivor report of any kind is printed for it.
        const stderrText = stderrChunks.join('');
        const survivorLines = stderrText
          .split('\n')
          .filter((line) => line.startsWith('check-run: survivors:'));
        expect(survivorLines, stderrText).toEqual([]);
      } finally {
        killIfAlive(checkedPid);
        if (!checkRunExited) killIfAlive(checkRunProcess.pid ?? null);
      }
    },
  );
});

describe('the survivor report is printed even without RIG_RUN_DIR', () => {
  it('the survivor report is visible without RIG_RUN_DIR', { timeout: 60_000 }, async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const cwd = await freshCwd();
    const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
    const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
    const directChildPath = await writeFixture(cwd, 'direct-child.mjs', DIRECT_CHILD_SOURCE);
    const pidFile = path.join(cwd, 'grandchild.pid');

    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '2',
        '--grace',
        '1',
        '--',
        process.execPath,
        directChildPath,
        intermediatePath,
        grandchildPath,
        pidFile,
        'inherit',
      ],
      { cwd, env: hermeticEnv() },
    );

    const pidText = await pollForFile(pidFile);
    expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
    const grandchildPid = Number(pidText);

    try {
      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines, result.stderr).toHaveLength(1);
      expect(survivorLines[0]).toMatch(/^check-run: survivors: found\b/);
    } finally {
      killIfAlive(grandchildPid);
    }
  });
});

// --- RP-611 gate round 1: survivor identification narrowed to fd 1/2 -------
//
// A security probe in gate round 1 found the old "any process `lsof` lists
// for the capture-file PATH" rule killed an unrelated `tail -f` on the file,
// and would kill the holder of a symlink swapped in at the path. The three
// scenarios below spawn check-run LIVE (`spawnCheckRunLive`), with `TMPDIR`
// pointed at the test's own temp dir so the capture files can be found by
// name while the checked command (a plain 60s sleeper) is still running —
// well before its own `--timeout` fires, since the unrelated process under
// test is never a member of check-run's process group and is unaffected by
// when the group SIGTERM/SIGKILL lands.

describe('--grace never reports or kills a process that merely opened the capture file by path', () => {
  it(
    "does not report or kill an unrelated process that opened the run's capture file by path",
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const captureDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-capture-'));
      const sleeperPath = await writeFixture(cwd, 'sleeper.mjs', PLAIN_SLEEP_SOURCE);

      const live = spawnCheckRunLive(
        ['--name', 'unit', '--timeout', '3', '--grace', '1', '--', process.execPath, sleeperPath],
        {
          cwd,
          env: hermeticEnv({
            RIG_RUN_DIR: runDir,
            TMPDIR: captureDir,
            TEMP: captureDir,
            TMP: captureDir,
          }),
        },
      );

      const captures = await findCaptureFiles(captureDir);
      expect(captures, 'check-run never created its capture files').not.toBeNull();

      const openerPath = await writeFixture(cwd, 'opener.mjs', OPEN_PATH_SLEEPER_SOURCE);
      const openerPidFile = path.join(cwd, 'opener.pid');
      const opener = spawn(process.execPath, [openerPath, captures!.stdoutPath, openerPidFile], {
        cwd,
        stdio: 'ignore',
      });

      let openerPid: number | null = null;
      try {
        const openerPidText = await pollForFile(openerPidFile);
        expect(openerPidText, 'the unrelated opener never wrote its pid file').not.toBe('');
        openerPid = Number(openerPidText);

        await live.waitClose();

        expect(
          isAlive(openerPid),
          `the unrelated opener (pid ${openerPid}) was killed, though it never held fd 1/2`,
        ).toBe(true);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.pids).not.toContain(openerPid);
        expect(survivors!.status).toBe('unknown');
      } finally {
        killIfAlive(openerPid);
        opener.kill('SIGKILL');
      }
    },
  );
});

describe('--grace never kills the holder of a file swapped in at the capture path', () => {
  it(
    'does not kill the holder of a file swapped in at the capture path, and reports unknown',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const captureDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-capture-'));
      const sleeperPath = await writeFixture(cwd, 'sleeper.mjs', PLAIN_SLEEP_SOURCE);

      const live = spawnCheckRunLive(
        ['--name', 'unit', '--timeout', '3', '--grace', '1', '--', process.execPath, sleeperPath],
        {
          cwd,
          env: hermeticEnv({
            RIG_RUN_DIR: runDir,
            TMPDIR: captureDir,
            TEMP: captureDir,
            TMP: captureDir,
          }),
        },
      );

      const captures = await findCaptureFiles(captureDir);
      expect(captures, 'check-run never created its capture files').not.toBeNull();

      const fPath = path.join(cwd, 'swapped-in.log');
      writeFileSync(fPath, '');
      const unrelatedPath = await writeFixture(cwd, 'unrelated.mjs', UNRELATED_SLEEPER_SOURCE);
      const unrelatedPidFile = path.join(cwd, 'unrelated.pid');
      const fFd = openSync(fPath, 'w');
      const unrelated = spawn(process.execPath, [unrelatedPath, unrelatedPidFile], {
        cwd,
        stdio: ['ignore', fFd, 'ignore'],
      });
      closeSync(fFd);

      let unrelatedPid: number | null = null;
      try {
        const unrelatedPidText = await pollForFile(unrelatedPidFile);
        expect(unrelatedPidText, 'the unrelated process never wrote its pid file').not.toBe('');
        unrelatedPid = Number(unrelatedPidText);

        // Swap the capture path out from under check-run, once it exists —
        // the unrelated process already holds F as its own fd 1.
        unlinkSync(captures!.stdoutPath);
        symlinkSync(fPath, captures!.stdoutPath);

        await live.waitClose();

        expect(
          isAlive(unrelatedPid),
          `the unrelated holder of the swapped-in file (pid ${unrelatedPid}) was killed`,
        ).toBe(true);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('unknown');
        expect(survivors!.outputFileScan).toBe('failed');
        expect(survivors!.pids).toEqual([]);
      } finally {
        killIfAlive(unrelatedPid);
        unrelated.kill('SIGKILL');
      }
    },
  );
});

describe('--grace treats a same-user fd-1 holder of the genuine capture file as the run’s own (stated limit)', () => {
  it(
    "treats a same-user process that made the run's capture file its own stdout as the run's",
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const captureDir = await trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-capture-'));
      const sleeperPath = await writeFixture(cwd, 'sleeper.mjs', PLAIN_SLEEP_SOURCE);

      const live = spawnCheckRunLive(
        ['--name', 'unit', '--timeout', '3', '--grace', '1', '--', process.execPath, sleeperPath],
        {
          cwd,
          env: hermeticEnv({
            RIG_RUN_DIR: runDir,
            TMPDIR: captureDir,
            TEMP: captureDir,
            TMP: captureDir,
          }),
        },
      );

      const captures = await findCaptureFiles(captureDir);
      expect(captures, 'check-run never created its capture files').not.toBeNull();

      const unrelatedPath = await writeFixture(cwd, 'unrelated.mjs', UNRELATED_SLEEPER_SOURCE);
      const unrelatedPidFile = path.join(cwd, 'unrelated.pid');
      const stdoutFd = openSync(captures!.stdoutPath, 'a');
      spawn(process.execPath, [unrelatedPath, unrelatedPidFile], {
        cwd,
        stdio: ['ignore', stdoutFd, 'ignore'],
      });
      closeSync(stdoutFd);

      let unrelatedPid: number | null = null;
      try {
        const unrelatedPidText = await pollForFile(unrelatedPidFile);
        expect(unrelatedPidText, 'the unrelated process never wrote its pid file').not.toBe('');
        unrelatedPid = Number(unrelatedPidText);

        await live.waitClose();

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('found');
        expect(survivors!.pids).toContain(unrelatedPid);
        expect(survivors!.reaped).toContain(unrelatedPid);

        expect(
          await waitUntilDead(unrelatedPid),
          `the unrelated fd-1 holder (pid ${unrelatedPid}) is still alive`,
        ).toBe(true);
      } finally {
        killIfAlive(unrelatedPid);
      }
    },
  );
});

// --- RP-611 gate round 1: unit tests of the exported `findOutputHolders` seam

describe('findOutputHolders (exported test seam)', () => {
  // The independent oracle (`invariants.md`): `findOutputHolders`'s own
  // `spawnSync` timeout, typed by hand here rather than imported from the
  // module under test, so every elapsed-time bound below is checked against
  // a value these tests own, not one the implementation could silently
  // drift without a test noticing.
  const LSOF_TIMEOUT_MS = 5_000;

  it('reports unavailable when no lsof candidate exists', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    try {
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: ['/nonexistent/lsof'],
      });
      expect(result).toEqual({ scan: 'unavailable', pids: [] });
    } finally {
      pair.close();
    }
  });

  it('reports failed when lsof exits with an error', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    try {
      const fakeLsof = await writeExecutable(
        dir,
        'fake-lsof-error.sh',
        '#!/bin/sh\necho boom 1>&2\nexit 2\n',
      );
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });
      expect(result.scan).toBe('failed');
    } finally {
      pair.close();
    }
  });

  it('reports failed, never a truncated complete, when lsof output exceeds 64 KiB', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    try {
      // 8000 * ~9 bytes ("p<n>\nf1\n") comfortably exceeds the 64 KiB cap.
      const hugeOutputSource =
        '#!/bin/sh\ni=0\nwhile [ $i -lt 8000 ]; do\n  printf "p%d\\nf1\\n" "$i"\n  i=$((i+1))\ndone\nexit 0\n';
      const fakeLsof = await writeExecutable(dir, 'fake-lsof-huge.sh', hugeOutputSource);
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });
      expect(result.scan).toBe('failed');
    } finally {
      pair.close();
    }
  });

  it('reports failed when lsof does not answer within 5 s', { timeout: 20_000 }, async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    const pidFile = path.join(dir, 'fake-lsof-hang.pid');
    try {
      const fakeLsof = await writeExecutable(
        dir,
        'fake-lsof-hang.sh',
        `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 10\n`,
      );
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const start = Date.now();
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });
      const elapsedMs = Date.now() - start;
      expect(result.scan).toBe('failed');
      expect(elapsedMs).toBeLessThan(8_000);
    } finally {
      pair.close();
      const pidText = await pollForFile(pidFile, 2000);
      if (pidText !== '') {
        const fakePid = Number(pidText);
        const stillAlive = isAlive(fakePid);
        killIfAlive(fakePid);
        expect(
          stillAlive,
          `the fake lsof's own sleep (pid ${fakePid}) survived the 5s timeout`,
        ).toBe(false);
      }
    }
  });

  // RP-621. `spawnSync`'s own `timeout` option, with no `killSignal` given,
  // defaults to a plain SIGTERM when it fires, and then WAITS for the child
  // to actually exit before returning — so an `lsof` that ignores TERM would
  // keep `findOutputHolders` blocked until that `lsof` chooses to exit,
  // never at the 5s budget the option was given for. This is distinct from
  // the test above: that fake (`exec sleep 10`) DOES die on TERM, which is
  // exactly why it alone cannot pin a missing `killSignal: 'SIGKILL'`.
  it(
    'reports failed and kills an lsof that ignores TERM, at its own timeout rather than when lsof chooses to exit',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const dir = await freshCwd();
      const pair = openDummyCapturePair(dir);
      const pidFile = path.join(dir, 'fake-lsof-ignore-term.pid');
      let fakePid: number | null = null;
      try {
        // Writes its own pid first, then traps TERM to a no-op and loops to
        // a SELF-deadline (30s) rather than forever — so even if
        // `findOutputHolders` leaves this fake running past its own 5s
        // budget, the fake still exits on its own eventually and this test
        // (which blocks on `spawnSync`, and so blocks the whole vitest
        // worker for as long as the fake survives) comes back red for the
        // right reason instead of hanging the suite. Each `sleep 1` inside
        // the loop is its own short-lived child that expires within a
        // second regardless of what happens to this script, so nothing here
        // needs to be hunted down afterwards by name — only this script's
        // own pid, read from `pidFile`, is killed below.
        const fakeLsof = await writeExecutable(
          dir,
          'fake-lsof-ignore-term.sh',
          `#!/bin/sh\n` +
            `echo $$ > '${pidFile}'\n` +
            `trap '' TERM\n` +
            `end=$(( $(date +%s) + 30 ))\n` +
            `while [ $(date +%s) -lt $end ]; do sleep 1; done\n`,
        );
        const mod = await loadCheckRunModule();
        expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf(
          'function',
        );

        const start = Date.now();
        const result = mod.findOutputHolders!({
          paths: pair.paths,
          fds: pair.fds,
          candidates: [fakeLsof],
        });
        const elapsedMs = Date.now() - start;

        const pidText = await pollForFile(pidFile, 2000);
        fakePid = pidText === '' ? null : Number(pidText);
        const aliveRightAfterReturn = fakePid === null ? false : isAlive(fakePid);
        // Allow at most one short re-check for reaping — never longer.
        let stillAlive = aliveRightAfterReturn;
        if (aliveRightAfterReturn && fakePid !== null) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          stillAlive = isAlive(fakePid);
        }

        expect(result.scan).toBe('failed');
        expect(result.pids).toEqual([]);
        expect(
          elapsedMs,
          `findOutputHolders took ${elapsedMs}ms against its own ${LSOF_TIMEOUT_MS}ms lsof ` +
            `timeout — it waited for the TERM-ignoring fake lsof to exit on its own instead of ` +
            `killing it at its own deadline`,
        ).toBeLessThan(LSOF_TIMEOUT_MS * 1.6);
        expect(fakePid, 'the fake lsof never wrote its pid file').not.toBeNull();
        expect(
          stillAlive,
          `the fake lsof (pid ${fakePid}) that ignores TERM is still alive after ` +
            `findOutputHolders returned`,
        ).toBe(false);
      } finally {
        pair.close();
        if (fakePid === null) {
          const pidText = await pollForFile(pidFile, 500);
          if (pidText !== '') fakePid = Number(pidText);
        }
        killIfAlive(fakePid);
      }
    },
  );

  // RP-621 gate round 1 (stated limit). `lsof` makes its own blocking stat
  // calls in a helper process it forks (`man lsof`, "BLOCKS AND TIMEOUTS").
  // The fake below mirrors that shape: it forks a background helper that
  // inherits its own stdout, then both the helper and the main script trap
  // TERM to a no-op and loop to their own self-deadlines, rather than
  // looping forever — so if a regression ever made the scan itself stop
  // ending at its timeout, this test still comes back instead of hanging
  // the suite.
  it(
    'ends the scan at its timeout even when a helper lsof forked holds its output and is stuck, and leaves that helper alive',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const dir = await freshCwd();
      const pair = openDummyCapturePair(dir);
      const helperPidFile = path.join(dir, 'fake-lsof-helper.pid');
      const mainPidFile = path.join(dir, 'fake-lsof-main.pid');
      let helperPid: number | null = null;
      let mainPid: number | null = null;
      try {
        const fakeLsof = await writeExecutable(
          dir,
          'fake-lsof-stuck-helper.sh',
          `#!/bin/sh\n` +
            `( trap '' TERM; end=$(( $(date +%s) + 30 )); while [ $(date +%s) -lt $end ]; do sleep 1; done ) &\n` +
            `echo $! > '${helperPidFile}'\n` +
            `echo $$ > '${mainPidFile}'\n` +
            `trap '' TERM\n` +
            `end=$(( $(date +%s) + 30 ))\n` +
            `while [ $(date +%s) -lt $end ]; do sleep 1; done\n`,
        );
        const mod = await loadCheckRunModule();
        expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf(
          'function',
        );

        const start = Date.now();
        const result = mod.findOutputHolders!({
          paths: pair.paths,
          fds: pair.fds,
          candidates: [fakeLsof],
        });
        const elapsedMs = Date.now() - start;

        const helperPidText = await pollForFile(helperPidFile, 2000);
        const mainPidText = await pollForFile(mainPidFile, 2000);
        helperPid = helperPidText === '' ? null : Number(helperPidText);
        mainPid = mainPidText === '' ? null : Number(mainPidText);

        expect(helperPidText, 'the forked helper never wrote its pid file').not.toBe('');
        expect(mainPidText, 'the fake lsof never wrote its own pid file').not.toBe('');
        expect(
          helperPid !== null && Number.isInteger(helperPid) && helperPid > 1,
          `the helper pid file did not hold a valid pid: ${helperPidText}`,
        ).toBe(true);
        expect(
          mainPid !== null && Number.isInteger(mainPid) && mainPid > 1,
          `the main fake-lsof pid file did not hold a valid pid: ${mainPidText}`,
        ).toBe(true);
        expect(
          helperPid,
          'the helper and the main fake lsof pid files named the same process',
        ).not.toBe(mainPid);

        expect(result.scan).toBe('failed');
        expect(result.pids).toEqual([]);
        expect(
          elapsedMs,
          `findOutputHolders took ${elapsedMs}ms against its own ${LSOF_TIMEOUT_MS}ms lsof ` +
            `timeout`,
        ).toBeLessThan(LSOF_TIMEOUT_MS * 1.6);

        // The stated limit this test pins: the scan itself ends at its
        // timeout, but a helper process the main lsof forked and left
        // behind is never reached by that same timeout.
        expect(
          isAlive(helperPid!),
          `the forked helper (pid ${helperPid}) is no longer alive right after ` +
            `findOutputHolders returned — the limit this test pins no longer holds`,
        ).toBe(true);
      } finally {
        pair.close();
        if (helperPid === null) {
          const pidText = await pollForFile(helperPidFile, 500);
          if (pidText !== '') helperPid = Number(pidText);
        }
        if (mainPid === null) {
          const pidText = await pollForFile(mainPidFile, 500);
          if (pidText !== '') mainPid = Number(pidText);
        }
        killIfAlive(helperPid);
        killIfAlive(mainPid);
      }
    },
  );

  it('identifies only fd 1 or 2 holders, and never pid 1 or itself', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    try {
      const selfPid = process.pid;
      const { deviceHex, inodeDec } = fdIdentity(pair.fds[0]);
      // `p1` and the caller's own pid each carry a MATCHING D/i pair too —
      // without one, both used to be dropped by the missing identity before
      // ever reaching the `pid > 1 && pid !== process.pid` guard, so a guard
      // regression (prose-reviewer/code-reviewer round 3) could pass this
      // test unnoticed. Only `p999991` (fd 3, never 1/2) is still exercised
      // without an identity, since the fd check alone already excludes it.
      const lines = [
        'p1',
        'f1',
        `D${deviceHex}`,
        `i${inodeDec}`,
        `p${selfPid}`,
        'f2',
        `D${deviceHex}`,
        `i${inodeDec}`,
        'p999991',
        'f3',
        'p999992',
        'f1',
        `D${deviceHex}`,
        `i${inodeDec}`,
        '',
      ].join('\n');
      const fakeLsof = await writeExecutable(
        dir,
        'fake-lsof-fixed.sh',
        `#!/bin/sh\ncat <<'EOF'\n${lines}EOF\nexit 0\n`,
      );
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });
      expect(result.scan).toBe('complete');
      expect(result.pids).toEqual([999992]);
    } finally {
      pair.close();
    }
  });

  // RP-611 gate round (security-scanner): the pre/post PATH check around the
  // `lsof` call raced `lsof`'s own internal re-resolution of the path by
  // NAME (about 130ms on this host) — a surviving process that swapped the
  // path out and back inside that window could make `lsof` name a
  // DIFFERENT, unrelated process as the fd 1/2 holder, and that one was
  // reaped instead (measured 2 of 20 tries). The fix drops the POST-call
  // path check and instead checks DESCRIPTOR IDENTITY straight from `lsof
  // -F pfiD`'s own `D` (device, hex) and `i` (inode, decimal) fields against
  // `fstatSync(fd, { bigint: true })` of check-run's own held descriptors —
  // nothing here re-resolves a path a second time.
  it("identifies a holder only when lsof's own device and inode for its fd 1 or 2 match the file check-run holds", async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    try {
      const stdoutIdentity = fdIdentity(pair.fds[0]);
      const stderrIdentity = fdIdentity(pair.fds[1]);
      const { deviceHex, inodeDec } = stdoutIdentity;
      // Chosen to match NEITHER descriptor `findOutputHolders` was given —
      // the stdout/stderr dummy pair is created back to back (`openDummyCapturePair`)
      // and can land on consecutive inodes on the same device, so "stdout's
      // value + 1" risked legitimately matching the STDERR descriptor instead
      // of being a genuine mismatch (found by the gate round after the
      // implementation landed: 999982 matched because its "wrong" inode was
      // exactly the stderr file's real one). A value past the larger of the
      // two, by more than either could plausibly differ by, matches neither.
      const wrongInode =
        (stdoutIdentity.ino > stderrIdentity.ino ? stdoutIdentity.ino : stderrIdentity.ino) +
        1_000_003n;
      const wrongDevice =
        (stdoutIdentity.dev > stderrIdentity.dev ? stdoutIdentity.dev : stderrIdentity.dev) +
        1_000_003n;
      const wrongDeviceHex = `0x${wrongDevice.toString(16)}`;
      const wrongInodeDec = wrongInode.toString();
      const lines = [
        // Positive: fd 1, matching D and i.
        'p999981',
        'f1',
        `D${deviceHex}`,
        `i${inodeDec}`,
        // Negative: fd 1, matching D but the WRONG i.
        'p999982',
        'f1',
        `D${deviceHex}`,
        `i${wrongInodeDec}`,
        // Negative: fd 2, matching i but the WRONG D.
        'p999983',
        'f2',
        `D${wrongDeviceHex}`,
        `i${inodeDec}`,
        // Negative: fd 1, no D/i lines at all.
        'p999984',
        'f1',
        // Negative: matching D and i, but the WRONG fd (3, not 1/2).
        'p999985',
        'f3',
        `D${deviceHex}`,
        `i${inodeDec}`,
        // Positive: fd 2, matching D and i (the fd-2 case).
        'p999986',
        'f2',
        `D${deviceHex}`,
        `i${inodeDec}`,
        '',
      ].join('\n');
      const fakeLsof = await writeExecutable(
        dir,
        'fake-lsof-identity.sh',
        `#!/bin/sh\ncat <<'EOF'\n${lines}EOF\nexit 0\n`,
      );
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });
      expect(result.scan).toBe('complete');
      expect(result.pids).toEqual([999981, 999986]);
    } finally {
      pair.close();
    }
  });

  it('reports failed when a capture path is no longer the file check-run holds', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    try {
      // Replace the file at the SAME name — `pair.fds[0]` still points to the
      // old (now unlinked) inode.
      unlinkSync(pair.paths[0]);
      writeFileSync(pair.paths[0], '');

      const fakeLsof = await writeExecutable(dir, 'fake-lsof-noop.sh', '#!/bin/sh\nexit 0\n');
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });
      expect(result.scan).toBe('failed');
    } finally {
      pair.close();
    }
  });
});

describe('--grace argument validation', () => {
  it('rejects --grace without --timeout, naming both flags', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--grace', '5', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).toContain('--grace');
    expect(result.stderr).toContain('--timeout');
  });

  it('rejects a zero --grace value even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        '0',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    // Today --grace is entirely unrecognised, so this currently fails with
    // exactly "unknown flag --grace" — once --grace is a recognised flag,
    // a bad VALUE must be refused by a different message than "unrecognised
    // flag", or this flag is still not actually being validated.
    expect(result.stderr).not.toContain('unknown flag');
  });

  it('rejects a non-numeric --grace value even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        'abc',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).not.toContain('unknown flag');
  });

  it('rejects a negative --grace value even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        '-1',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).not.toContain('unknown flag');
  });

  it('rejects a --grace flag with no value at all, even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).not.toContain('unknown flag');
  });
});

// --- Windows-only scenario ---------------------------------------------------

describe('--grace on Windows', () => {
  it(
    'on Windows a TERM-ignoring child is killed within the bound and the report is unknown',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'ignore-term.mjs', IGNORE_TERM_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');

      const start = Date.now();
      await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      const pidText = await pollForFile(pidFile);
      expect(pidText, 'the checked command never wrote its pid file').not.toBe('');
      const checkedPid = Number(pidText);

      try {
        // A non-forced `taskkill /T` never reaches a console child with no
        // window — so no grace is actually waited here at all.
        expect(elapsedMs).toBeLessThan(1_000 + 10_000);
        expect(
          await waitUntilDead(checkedPid),
          `checked command pid ${checkedPid} is still alive`,
        ).toBe(true);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('unknown');
        expect(survivors!.processGroupEmpty).toBeNull();
        expect(survivors!.outputFileScan).toBe('unavailable');
        expect(record!.data.stop?.termSent).toBe(false);
        expect(record!.data.stop?.exitedWithinGrace).toBe(false);
        expect(record!.data.stop?.killSent).toBe(true);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );

  // RP-616.
  it(
    'on Windows a run that exits on its own under --grace is reported unknown',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '30',
          '--grace',
          '5',
          '--',
          ...runnerCommand(runnerPath, { exitCode: 0 }),
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      expect(result.code, result.out).toBe(0);

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(record!.data).not.toHaveProperty('stop');

      const survivors = record!.data.survivors;
      expect(survivors, 'no survivors record was added').toBeDefined();
      expect(survivors!.after).toBe('exit');
      expect(survivors!.status).toBe('unknown');
      expect(survivors!.processGroupEmpty).toBeNull();
      expect(survivors!.outputFileScan).toBe('unavailable');

      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines, result.stderr).toHaveLength(1);
    },
  );
});

// RP-690: `inodeMatches` (the gate before `findOutputHolders` trusts a
// path/fd pair enough to ask lsof about it) compares `dev`/`ino` as plain
// Numbers. An NTFS file id is 64 bits; above 2**53 two distinct ids can
// round to the same Number. `fs.lstatSync`/`fs.fstatSync` are patched on the
// CJS `fs` module and re-synced into this file's already-imported ESM
// `node:fs` binding (`syncBuiltinESMExports`) so the capture path/fd report
// two ids that are equal as Number and distinct as BigInt, for ONLY that one
// path/fd — every other path/fd, including `findOutputHolders`'s own
// `fstatSync(fd, { bigint: true })` call against any other capture, goes to
// the real implementation, so the lsof match stays genuine there.
// Independent-oracle check: `Number(a) === Number(b)` is asserted directly
// in the test, never inferred from the module under test.
describe('findOutputHolders: a 64-bit id collapse at the Number-compared gate (RP-690)', () => {
  it('two distinct bigint ids that collapse to one Number are refused as a swap', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const dir = await freshCwd();
    const pair = openDummyCapturePair(dir);
    const fsCjs = createRequire(import.meta.url)('node:fs');
    const originalLstatSync = fsCjs.lstatSync;
    const originalFstatSync = fsCjs.fstatSync;
    try {
      const INO_BEFORE = 2n ** 60n + 1n;
      const INO_AFTER = 2n ** 60n + 2n;
      // The oracle this test relies on: the two ids really do collapse.
      expect(Number(INO_BEFORE)).toBe(Number(INO_AFTER));
      const FAKE_DEV = 9n;
      // Type-aware, like file-identity-bigint.test.ts's fakeStat: the SAME
      // id projects as BigInt or as the collapsed Number depending on how
      // it was asked, so a bigint call is faked too, not routed to the real
      // stat.
      const fakeStat = (ino: bigint, bigint?: boolean) => ({
        isFile: () => true,
        isSymbolicLink: () => false,
        dev: bigint ? FAKE_DEV : Number(FAKE_DEV),
        ino: bigint ? ino : Number(ino),
      });

      fsCjs.lstatSync = (target: string, options?: { bigint?: boolean }) => {
        if (target !== pair.paths[0]) return originalLstatSync(target, options);
        return fakeStat(INO_BEFORE, options?.bigint);
      };
      fsCjs.fstatSync = (fd: number, options?: { bigint?: boolean }) => {
        if (fd !== pair.fds[0]) return originalFstatSync(fd, options);
        return fakeStat(INO_AFTER, options?.bigint);
      };
      syncBuiltinESMExports();

      const { deviceHex, inodeDec } = fdIdentity(pair.fds[0]);
      const fakeLsof = await writeExecutable(
        dir,
        'fake-lsof-bigint-collapse.sh',
        `#!/bin/sh\ncat <<'EOF'\np999987\nf1\nD${deviceHex}\ni${inodeDec}\nEOF\nexit 0\n`,
      );
      const mod = await loadCheckRunModule();
      expect(mod.findOutputHolders, 'findOutputHolders is not exported yet').toBeTypeOf('function');
      const result = mod.findOutputHolders!({
        paths: pair.paths,
        fds: pair.fds,
        candidates: [fakeLsof],
      });

      // Desired/fixed behaviour: two ids that differ as BigInt are refused
      // as a swap, exactly like the small-inode swap case above — not
      // treated as a match because they collapsed to the same Number.
      expect(result).toEqual({ scan: 'failed', pids: [] });
    } finally {
      fsCjs.lstatSync = originalLstatSync;
      fsCjs.fstatSync = originalFstatSync;
      syncBuiltinESMExports();
      pair.close();
    }
  });
});
