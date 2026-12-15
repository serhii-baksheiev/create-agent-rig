#!/usr/bin/env node
// RP-666 — gives every full-suite invocation an isolated, launcher-owned temp
// root instead of the shared OS TMPDIR, and refuses to start a run the
// fixture volume cannot afford.
//
// Invoked as `node scripts/test-launcher.mjs -- <command> [args…]`. Exactly
// one literal `--` is expected as the first argument; everything after it is
// the wrapped command, spawned as-is (no shell).
//
// What it does, in order: reclaim stale roots this launcher provably owns
// and that are provably dead (startup sweep, never crossing into a root it
// cannot prove is its own) → a free-space preflight on the base volume →
// create `<base>/rig-test-run-<id>/` (marker + `tmp/`), `<id>` a short
// random hex run id, retried on a name collision under `base` → spawn the
// command with `TMPDIR`/`TMP`/`TEMP` pointed at `<root>/tmp` → on exit,
// write a bounded tail of the child's stderr to
// `<base>/rig-test-diagnostics/<id>.log` (outside the root, so it survives
// the root's removal) ONLY when the run failed (nonzero exit) or was
// interrupted, then remove the root and preserve the child's exit code. A
// missing-binary spawn failure is reported the same way — named on stderr,
// root removed, nonzero exit — never an uncaught crash. SIGTERM/SIGINT to
// the launcher stop the child's whole process tree, remove the root, and
// exit 128+signal.
//
// Env seams: `RIG_TEST_LAUNCHER_BASE` replaces `os.tmpdir()`,
// `RIG_TEST_MIN_FREE_BYTES` sets the preflight threshold,
// `RIG_TEST_FAKE_FREE_BYTES` fakes the measured free space (tests only).
//
// Limits, stated rather than implied:
//   - the startup reclaim sweep proves ownership from the marker file alone
//     (this launcher's name, this host, a pid the OS now reports dead via
//     `process.kill(pid, 0)` returning ESRCH) — see
//     test/template/test-launcher.test.ts › "removes a stale rig-test-run-*
//     root whose marker names this launcher, this host, and a now-dead
//     pid" and the five "never reclaims …" cases beside it. No case in that
//     file exercises a pid this process cannot signal for a reason OTHER
//     than ESRCH (EPERM, a foreign pid namespace) — `isAlive` treats that as
//     alive rather than proof of staleness, but this is not test-backed.
//   - a `rig-test-run-*` entry that is itself a symlink is never followed and
//     never removed, whatever its target looks like — see › "never follows a
//     rig-test-run-* symlink, and leaves its target untouched".
//   - stopping the child's process tree sends SIGTERM to the whole process
//     group first (POSIX) or `taskkill /T` (Windows), then escalates to a
//     hard kill after a short grace period — a child that ignores SIGTERM is
//     exactly what › "stops the child process tree … when SIGTERM reaches the
//     launcher" exercises. The grandchild-kill path is POSIX-only; the
//     Windows branch (reached when `pnpm test` runs on the `windows-e2e` jobs
//     in e2e.yml) has not run on Windows at all and is not exercised by any
//     test in this repository.
//   - wiring this launcher into `test:unit`/`test` lengthens `TMPDIR` by one
//     `rig-test-run-<id>/tmp` segment under the base. On this machine, that
//     was enough to push `test/template/queue-claim-verified.test.ts`'s
//     same-account-claim race over a filesystem's name-length limit, because
//     that test derived a FILE NAME from a hex ENCODING of the absolute
//     path (which doubles the path's own length into the filename); it now
//     hashes the path instead (a fixed-length sha256 hex digest). The fix
//     belongs to that test, not to this launcher.
//   - `createRoot`'s retry on a run-id name collision (`EEXIST` from the
//     plain, non-recursive `mkdir`) is not exercised by any test in this
//     repository.
//   - a command that fails to spawn SYNCHRONOUSLY, rather than emitting
//     'error' (some Windows `EINVAL` shapes), is not handled by the
//     `child.on('error', …)` listener below — it propagates out of `main()`
//     to the top-level `.catch`, which prints it and exits 1, but leaves the
//     root for the next start's reclaim sweep rather than removing it
//     immediately. Not exercised by any test in this repository.

import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MARKER_FILE = '.rig-test-root.json';
const RUN_PREFIX = 'rig-test-run-';
const DIAGNOSTICS_DIR = 'rig-test-diagnostics';
const DIAGNOSTICS_BOUND_BYTES = 64 * 1024;
/** A marker file this launcher ever writes is a few hundred bytes; a file
 * larger than this was never produced by this launcher, so it is never read
 * in full. */
const MARKER_MAX_BYTES = 4096;
/**
 * Measured 2026-12-15 on macOS (Darwin 27.2.0, this machine, load average
 * 27–35 from unrelated concurrent sessions): `env -u RIG_RUN_DIR
 * RIG_TEST_LAUNCHER_BASE=<dedicated dir> RIG_TEST_MIN_FREE_BYTES=1 node
 * scripts/test-launcher.mjs -- pnpm exec vitest run --project unit --project
 * template`, sampled with `du -sk` on the base every 2s, peaked at
 * 213,057,536 bytes. That run did not finish green, so this is a floor, not
 * a verified maximum, and it covers `unit`+`template` only — not
 * the `e2e` project `pnpm test` also wraps. Default is that peak, doubled
 * and rounded up to 512 MiB.
 */
const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024;
const GRACE_PERIOD_MS = 1500;

function parseCommand(argv) {
  if (argv[0] !== '--' || argv.length < 2) {
    throw new Error('usage: test-launcher.mjs -- <command> [args…]');
  }
  return argv.slice(1);
}

function envInt(name) {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** A pid safe to pass to `process.kill`: a positive integer greater than 1,
 * so a malformed or missing value (0, a negative group id, NaN) is never
 * signalled. */
function isSafePid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

/** True unless the OS can prove `pid` on this host is gone (ESRCH). Any other
 * outcome — alive, or a permission/namespace error that leaves it unknown —
 * is "not provably dead", so staleness is never claimed on a guess. */
function isAlive(pid) {
  if (!isSafePid(pid)) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/** Reads and validates one `rig-test-run-*` entry's marker. Returns the
 * parsed marker only when every ownership fact is itself trustworthy —
 * never on a read error, an oversized file, invalid JSON, or a shape missing
 * what ownership needs. */
async function readOwnedMarker(entryPath) {
  const markerPath = path.join(entryPath, MARKER_FILE);
  let markerStat;
  try {
    markerStat = await lstat(markerPath);
  } catch {
    return null;
  }
  if (!markerStat.isFile() || markerStat.size > MARKER_MAX_BYTES) return null;
  let raw;
  try {
    raw = await readFile(markerPath, 'utf8');
  } catch {
    return null;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    marker &&
    marker.launcher === 'rig-test-launcher' &&
    typeof marker.hostname === 'string' &&
    isSafePid(marker.pid)
  ) {
    return marker;
  }
  return null;
}

/**
 * Removes every `rig-test-run-*` entry directly under `base` that this
 * launcher can PROVE is its own and stale: a real directory (never a
 * symlink — `lstat`, never followed), with a readable, well-formed marker
 * naming this launcher, this host, and a pid the OS now reports dead. Every
 * other shape is left untouched.
 */
async function reclaimStaleRoots(base) {
  const names = await readdir(base).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(RUN_PREFIX)) continue;
    const entryPath = path.join(base, name);
    let entryStat;
    try {
      entryStat = await lstat(entryPath);
    } catch {
      continue;
    }
    if (!entryStat.isDirectory()) continue; // a symlink (or anything else) is never followed
    const marker = await readOwnedMarker(entryPath);
    if (!marker) continue;
    if (marker.hostname !== hostname()) continue;
    if (isAlive(marker.pid)) continue;
    await rm(entryPath, { recursive: true, force: true }).catch(() => {});
  }
}

async function measureFreeBytes(base) {
  const fake = envInt('RIG_TEST_FAKE_FREE_BYTES');
  if (fake !== undefined) return fake;
  const info = await statfs(base);
  return info.bavail * info.bsize;
}

async function preflightFreeSpace(base) {
  const required = envInt('RIG_TEST_MIN_FREE_BYTES') ?? DEFAULT_MIN_FREE_BYTES;
  const free = await measureFreeBytes(base);
  if (free >= required) return;
  process.stderr.write(
    `test-launcher: ENOSPC — refusing to start on ${base}: ` +
      `${free} bytes free, ${required} bytes required\n`,
  );
  process.exitCode = 1;
  throw new ENOSPCRefusal();
}

class ENOSPCRefusal extends Error {}

/** Stops `pid`'s whole process tree. POSIX: `pid` is the leader of its own
 * process group (the launcher spawns it `detached`), so a signal to `-pid`
 * reaches it and everything under it — test/template/test-launcher.test.ts
 * › "stops the child process tree and removes the root when SIGTERM
 * reaches the launcher, exiting 143". Windows: `taskkill /T` walks the tree
 * Windows itself records; this branch has not run on Windows and is not
 * exercised by any test in this repository. */
async function stopTree(pid) {
  if (!isSafePid(pid)) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' });
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // already gone
  }
  await new Promise((resolve) => setTimeout(resolve, GRACE_PERIOD_MS));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** A bounded tail of stderr bytes: never holds more than
 * `DIAGNOSTICS_BOUND_BYTES`, dropping from the head as new data arrives. */
class TailBuffer {
  #bound;
  #buf = Buffer.alloc(0);

  constructor(bound) {
    this.#bound = bound;
  }

  push(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    if (this.#buf.length > this.#bound) {
      this.#buf = this.#buf.subarray(this.#buf.length - this.#bound);
    }
  }

  get length() {
    return this.#buf.length;
  }

  /** The raw bytes, not a decoded string — a truncation can land mid
   * multi-byte UTF-8 sequence, and re-encoding a decoded `toString()` back to
   * disk could grow past the bound by replacing the cut sequence. */
  get bytes() {
    return this.#buf;
  }
}

/** How many hex characters make up a run id: 6 random bytes, so
 * `rig-test-run-<id>` stays short even once nested under a volume whose own
 * path is already long — see test-launcher.test.ts › "keeps the root path
 * short: the run id is at most 12 characters". */
const RUN_ID_BYTES = 6;
/** Bounded retry count for a run-id name collision under `base`; a
 * collision this unlikely (2^48 space) is not expected to repeat, so this
 * only guards against ever looping unboundedly. */
const MAX_ROOT_CREATE_ATTEMPTS = 20;

/** Creates `<base>/rig-test-run-<id>/` with a plain (non-recursive) `mkdir`
 * so a name collision surfaces as `EEXIST` rather than silently succeeding
 * into a directory another run already owns, and retries only that error,
 * a bounded number of times. Returns the id and the created root's path. */
async function createRoot(base) {
  for (let attempt = 0; attempt < MAX_ROOT_CREATE_ATTEMPTS; attempt += 1) {
    const id = crypto.randomBytes(RUN_ID_BYTES).toString('hex');
    const root = path.join(base, `${RUN_PREFIX}${id}`);
    try {
      await mkdir(root);
      return { id, root };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(
    `could not create a unique rig-test-run-* root under ${base} after ${MAX_ROOT_CREATE_ATTEMPTS} attempts`,
  );
}

async function main() {
  const command = parseCommand(process.argv.slice(2));
  const base = process.env.RIG_TEST_LAUNCHER_BASE || tmpdir();

  await mkdir(base, { recursive: true });
  await reclaimStaleRoots(base);
  await preflightFreeSpace(base);

  const { id, root } = await createRoot(base);
  const tmp = path.join(root, 'tmp');
  await mkdir(tmp, { recursive: true });
  await writeFile(
    path.join(root, MARKER_FILE),
    JSON.stringify({
      launcher: 'rig-test-launcher',
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
    }),
  );

  const diagDir = path.join(base, DIAGNOSTICS_DIR);
  await mkdir(diagDir, { recursive: true });
  const diagPath = path.join(diagDir, `${id}.log`);

  const [exe, ...args] = command;
  const child = spawn(exe, args, {
    cwd: process.cwd(),
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    stdio: ['ignore', 'inherit', 'pipe'],
    detached: process.platform !== 'win32',
  });

  const tail = new TailBuffer(DIAGNOSTICS_BOUND_BYTES);
  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
    tail.push(chunk);
  });

  let handlingSignal = false;
  let finished = false;

  // Diagnostics are a record of what went WRONG, so they are written only
  // when the run itself was not a plain success: a nonzero exit, including
  // the 128+signal codes the SIGTERM/SIGINT path below produces. A
  // successful run leaves no new file in the diagnostics directory, however
  // much the child wrote to stderr — see
  // test-launcher.test.ts › "writes diagnostics only for a failing or
  // interrupted run: a successful child that writes to stderr leaves no new
  // file in the diagnostics directory".
  async function finish(code) {
    if (finished) return;
    finished = true;
    if (code !== 0 && tail.length > 0) {
      await writeFile(diagPath, tail.bytes).catch(() => {});
    }
    await rm(root, { recursive: true, force: true }).catch(() => {});
    process.exit(code);
  }

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      if (handlingSignal) return;
      handlingSignal = true;
      const signalNumber = sig === 'SIGTERM' ? 15 : 2;
      stopTree(child.pid)
        .then(() => finish(128 + signalNumber))
        .catch(() => finish(128 + signalNumber));
    });
  }

  // A missing binary (ENOENT) fires 'error' here, and — measured on this
  // launcher's own platform — 'close' right behind it with a code that says
  // nothing about the real failure (`-2`, no signal); `finish`'s `finished`
  // guard makes whichever handler runs first the one that counts. Named on
  // stderr, root removed, exit 1 — see test-launcher.test.ts › "removes its
  // root when the child command cannot be spawned". A command that fails to
  // spawn synchronously instead of emitting 'error' (some Windows EINVAL
  // cases) is not covered by this handler; see this file's Limits.
  child.on('error', (err) => {
    if (handlingSignal || finished) return;
    process.stderr.write(`test-launcher: cannot spawn ${exe}: ${err?.message || err}\n`);
    finish(1);
  });

  child.on('close', (code, signal) => {
    if (handlingSignal || finished) return;
    if (signal) {
      finish(128 + (signal === 'SIGTERM' ? 15 : signal === 'SIGINT' ? 2 : 1));
      return;
    }
    finish(code ?? 1);
  });
}

main().catch((err) => {
  if (err instanceof ENOSPCRefusal) {
    process.exit(process.exitCode ?? 1);
  }
  process.stderr.write(`test-launcher: ${err?.stack || err}\n`);
  process.exit(1);
});
