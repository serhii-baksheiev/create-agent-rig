import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { modeBitsDeny, skipUnless } from '../helpers/env.js';

// RP-225 slice 1 — before this change the run journal assumed one writer (its
// header then said "⚠ It assumes one writer"). The upcoming observe-only
// dispatch hooks fire reviewers in parallel, and each one is expected to call
// `recordEvent`/`recordDecision` against the SAME run directory — which is
// exactly the case the header disclaims. Without a lock, two writers can read
// the files, compute the same `seq`, and both append it: `readRun` then refuses
// the whole run forever (`unusable`), which is a permanently lost trace rather
// than one dropped record.
//
// This file pins the intended fix: `append()` takes an exclusive lock file
// (`<runDir>/.journal.lock`, opened `wx`), waits out contention in short steps
// up to a bounded number of steps (~2s nominal), reclaims a lock whose mtime is stale (~10s), and
// gives up with a NEW failure kind, `'busy'` — classified by `isTraceExhausted`
// the same as `'unusable'`/`'ended'`, because a busy lock is a lost RECORD, not
// a reason to stop the run that lost it. `readRun` stays lock-free (many
// concurrent readers is not the problem this item was filed for) and grows one
// new tolerance: a final line with no trailing newline is a record another
// writer has not finished flushing, and is skipped rather than refused.
// `append()` keeps the strict, existing behaviour on that same case — a writer
// must never build the next `seq` on top of a line it cannot fully trust.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const modulePath = path.join(scriptsDir, 'run-journal.mjs');
const moduleUrl = pathToFileURL(modulePath).href;

const T0 = '2026-09-24T09:00:00.000Z';
const T1 = '2026-09-24T09:01:00.000Z';
const T2 = '2026-09-24T09:02:00.000Z';

interface JournalRecord {
  seq: number;
  at: string;
  [key: string]: unknown;
}

interface RunView {
  decisions: JournalRecord[];
  events: JournalRecord[];
  ended: boolean;
}

interface Journal {
  recordEvent(input: Record<string, unknown>): JournalRecord | Promise<JournalRecord>;
  readRun(input: Record<string, unknown>): RunView | Promise<RunView>;
  JOURNAL_FAILURES: readonly string[];
  LOCK_MAX_ATTEMPTS: number;
  isTraceExhausted(error: unknown): boolean;
}

const load = async (): Promise<Journal> => (await import(moduleUrl)) as unknown as Journal;

const newRunDir = (): Promise<string> => mkdtemp(path.join(tmpdir(), 'run-writers-'));

const lockPathFor = (runDir: string): string => path.join(runDir, '.journal.lock');

/**
 * The native Windows race once reported every writer as `busy`, but its output
 * did not say whether the planted owner had become live again or which lock
 * artifact remained.  This is deliberately a categorical, post-race snapshot:
 * it never prints an owner token, and it cannot prove what happened while the
 * children were competing.
 */
const livenessAfterRace = (
  pid: string,
): 'alive' | 'absent' | 'permission-denied' | 'unreadable' => {
  try {
    process.kill(Number(pid), 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'absent';
    if (code === 'EPERM') return 'permission-denied';
    return 'unreadable';
  }
};

const lockStateAfterRace = async (
  lockPath: string,
  planted: string,
): Promise<'planted' | 'absent' | 'other-canonical' | 'malformed' | 'unreadable'> => {
  try {
    const value = await readFile(lockPath, 'utf8');
    if (value === planted) return 'planted';
    if (/^\d+:[0-9a-f]+$/.test(value)) return 'other-canonical';
    return 'malformed';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    return 'unreadable';
  }
};

const markerStateAfterRace = async (
  markerPath: string,
): Promise<'present' | 'absent' | 'unreadable'> => {
  try {
    await readFile(markerPath, 'utf8');
    return 'present';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    return 'unreadable';
  }
};

/** The parsed lines of one journal file; an absent file is zero records. */
const linesIn = async (runDir: string, file: string): Promise<JournalRecord[]> => {
  let raw: string;
  try {
    raw = await readFile(path.join(runDir, file), 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JournalRecord);
};

/**
 * The refusal, whichever way it arrives — mirrors `run-journal.test.ts`'s own
 * helper of the same name, kept as its own small copy here rather than a
 * shared import: two test files agreeing on one three-line helper is not the
 * "one mechanism, one implementation" case `invariants.md` is about — that
 * rule is for the module under test, not for test scaffolding.
 */
const refusalFrom = async (call: () => unknown): Promise<Error & { failure?: unknown }> => {
  let outcome: unknown;
  try {
    outcome = await call();
  } catch (error) {
    return error as Error & { failure?: unknown };
  }
  throw new Error(`expected a refusal, but the call returned ${JSON.stringify(outcome)}`);
};

/**
 * One child process, calling `recordEvent` against `runDir` and exiting.
 *
 * The child's own startup and module-resolution time varies far more than
 * the internal read-then-write gap this test is trying to hit, so releasing
 * writers by a fixed delay after spawning them is a guess. Instead each
 * child, as its very first action, drops a `readyPath` file — signalling "I
 * am about to enter the spin-wait" — and only then spin-waits on `gatePath`
 * before calling `recordEvent`. The parent (below) waits for every
 * `readyPath` to exist before creating `gatePath`, so the release is
 * synchronised on the children's actual readiness rather than on a guessed
 * duration. This is test-only synchronisation, not a seam into the module
 * under test: every writer still calls the ordinary, current
 * `recordEvent({ runDir, kind, now })`.
 */
const spawnWriter = (
  runDir: string,
  kind: string,
  now: string,
  gatePath: string,
  readyPath: string,
): Promise<{ code: number; out: string; pid: number | undefined }> => {
  const program = [
    "import { existsSync, writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(readyPath)}, '');`,
    `while (!existsSync(${JSON.stringify(gatePath)})) { /* spin until released */ }`,
    `const { recordEvent } = await import(${JSON.stringify(moduleUrl)});`,
    `await recordEvent({ runDir: ${JSON.stringify(runDir)}, kind: ${JSON.stringify(kind)}, now: ${JSON.stringify(now)} });`,
  ].join('\n');
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--input-type=module', '--eval', program],
      { env: process.env },
      (error, stdout, stderr) => {
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          out: stdout + stderr,
          pid: child.pid,
        });
      },
    );
  });
};

/**
 * A real process holding the journal's public multi-run lock API until the
 * parent releases it. The ready file proves the lock exists before the parent
 * alters its mtime; no clock-based guess is used to arrange the overlap.
 */
const holdJournalLock = (
  runDir: string,
  readyPath: string,
  releasePath: string,
): { done: Promise<{ code: number; out: string }> } => {
  const program = [
    "import { existsSync, writeFileSync } from 'node:fs';",
    `const { withRunJournalLocks } = await import(${JSON.stringify(moduleUrl)});`,
    `withRunJournalLocks([${JSON.stringify(runDir)}], () => {`,
    `  writeFileSync(${JSON.stringify(readyPath)}, 'ready\\n');`,
    `  while (!existsSync(${JSON.stringify(releasePath)})) {`,
    '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);',
    '  }',
    '});',
  ].join('\n');
  const child = execFile(process.execPath, ['--input-type=module', '--eval', program], {
    env: process.env,
  });
  let out = '';
  child.stdout?.on('data', (chunk: Buffer | string) => {
    out += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    out += chunk.toString();
  });

  return {
    done: new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code: code ?? 1, out }));
    }),
  };
};

/**
 * A PID no process can hold: inside the signed 32-bit range `process.kill`
 * accepts, a multiple of 4 (Windows ignores an ID's two low bits) and far above
 * every OS's PID ceiling. RP-598: this removes the leading, unconfirmed
 * hypothesis for the Windows flake (a sampled dead PID being reused).
 */
const NEVER_ASSIGNED_PID = '2147483644';

/** A real process ID whose owner is confirmed to have exited. */
const confirmedDeadPid = (): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--eval', 'process.stdout.write(String(process.pid))'],
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });

/** Whether this host can prove the public EPERM liveness boundary with PID 1. */
const pidOneProbeIsDenied = (): boolean => {
  try {
    process.kill(1, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Polls until every path in `paths` exists, or gives up after `timeoutMs`. */
const waitForAll = async (paths: string[], timeoutMs: number): Promise<void> => {
  const { existsSync } = await import('node:fs');
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((candidate) => existsSync(candidate))) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${paths.filter((c) => !existsSync(c)).join(', ')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('the journal accepts more than one writer in the same run directory', () => {
  // 🔴 Without the start gate in `spawnWriter`, this is the one test in the
  // file most likely to pass BY ACCIDENT today: eight independent `node`
  // process launches spread over tens of milliseconds of OS scheduling
  // jitter are NOT guaranteed to land inside each other's read-then-write
  // window, and a run with no collision reads back as a perfectly good
  // sequence even with zero locking — Green for the wrong reason. Measured
  // that way, one run in four passed. The gate removes the launch jitter as
  // a variable — every writer is released from its spin-wait once ALL eight
  // have signalled ready, so the release itself is synchronised rather than
  // guessed — and the assertion is still written against the literal,
  // intended outcome (readRun succeeds, seq is exactly 1..8): a release
  // under contention reports the real defect (a refused,
  // permanently-unusable run) and a release with no contention would still
  // pass. Measured eight consecutive full-file runs with the readiness
  // barrier: this case failed on the collision in seven of eight; the eighth
  // ran with no detectable collision and passed. That residual is the
  // honest shape of a race test at the boundary of hardware concurrency this
  // repository does not control (vCPU count, host scheduler quantum under
  // WSL2) — the fix in this item (the exclusive lock) is what turns this from
  // "usually red" into "always green", which is exactly the property the Red
  // step cannot manufacture by tightening a test-only barrier alone.
  it('eight concurrent recordEvent calls land as one run with seq exactly 1..8', async () => {
    const runDir = await newRunDir();
    const gatePath = path.join(runDir, '.start-gate');
    const readyPaths = Array.from({ length: 8 }, (_unused, index) =>
      path.join(runDir, `.ready-${index}`),
    );

    const spawned = Promise.all(
      Array.from({ length: 8 }, (_unused, index) =>
        spawnWriter(runDir, `writer-${index}`, T0, gatePath, readyPaths[index]!),
      ),
    );
    await waitForAll(readyPaths, 10_000);
    await writeFile(gatePath, '');

    const results = await spawned;

    expect(
      results.map((r) => r.code),
      results.map((r) => r.out).join('\n---\n'),
    ).toEqual(Array.from({ length: 8 }, () => 0));

    const { readRun } = await load();
    const run = await readRun({ runDir });
    expect(run.decisions).toEqual([]);
    expect(run.events.map((record) => record.seq).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });
});

describe('a stale lock is reclaimed rather than honoured forever', () => {
  it('reclaims the canonical lock of a confirmed-dead owner and leaves no lock file behind', async () => {
    const runDir = await newRunDir();
    const lockPath = lockPathFor(runDir);
    const ownerPid = await confirmedDeadPid();
    // The child has already exited when execFile invokes its callback. The
    // fixture uses the actual lock-token grammar, not an empty placeholder,
    // so a reclaim may distinguish a dead owner from a malformed record.
    await writeFile(lockPath, `${ownerPid}:${'dead'.repeat(4)}`);
    const staleMtime = new Date(Date.now() - 60_000);
    await utimes(lockPath, staleMtime, staleMtime);

    const { recordEvent } = await load();
    const record = await recordEvent({ runDir, kind: 'after-stale-lock', now: T0 });

    expect(record).toMatchObject({ seq: 1, at: T0, kind: 'after-stale-lock' });
    expect(await linesIn(runDir, 'events.jsonl')).toEqual([record]);
    const after = await readdir(runDir);
    expect(after).not.toContain('.journal.lock');
  });
});

describe('an old journal lock still owned by a live process', () => {
  it('is not reclaimed when its canonical owner remains alive', async () => {
    const runDir = await newRunDir();
    const lockPath = lockPathFor(runDir);
    const readyPath = path.join(runDir, '.live-owner-ready');
    const releasePath = path.join(runDir, '.release-live-owner');
    const holder = holdJournalLock(runDir, readyPath, releasePath);

    try {
      await waitForAll([readyPath], 5_000);
      const before = await readFile(lockPath, 'utf8');
      const [owner, nonce] = before.split(':');
      expect(Number(owner)).toBeGreaterThan(0);
      expect(nonce).toMatch(/^[\da-f]+$/);
      expect(nonce).toHaveLength(16);
      const staleMtime = new Date(Date.now() - 60_000);
      await utimes(lockPath, staleMtime, staleMtime);

      const { recordEvent } = await load();
      const error = await refusalFrom(() =>
        recordEvent({ runDir, kind: 'must-not-steal', now: T0 }),
      );

      expect(error.failure).toBe('busy');
      expect(await readFile(lockPath, 'utf8')).toBe(before);
      expect(await linesIn(runDir, 'events.jsonl')).toEqual([]);
    } finally {
      await writeFile(releasePath, 'release\n');
      await expect(holder.done).resolves.toMatchObject({ code: 0 });
    }
  });
});

describe('an old journal lock whose ownership cannot be established', () => {
  it('fails closed without deleting the ambiguous lock or appending an event', async () => {
    const runDir = await newRunDir();
    const lockPath = lockPathFor(runDir);
    await writeFile(lockPath, 'unattributable-owner');
    const staleMtime = new Date(Date.now() - 60_000);
    await utimes(lockPath, staleMtime, staleMtime);

    const { recordEvent } = await load();
    const error = await refusalFrom(() =>
      recordEvent({ runDir, kind: 'ambiguous-owner', now: T0 }),
    );

    expect(error.failure).toBe('busy');
    expect(await readFile(lockPath, 'utf8')).toBe('unattributable-owner');
    expect(await linesIn(runDir, 'events.jsonl')).toEqual([]);
  });
});

describe('an old journal lock whose PID probe is permission denied', () => {
  it.runIf(pidOneProbeIsDenied())(
    'does not reclaim a canonical lock when liveness returns EPERM',
    async () => {
      const runDir = await newRunDir();
      const lockPath = lockPathFor(runDir);
      const preserved = `1:${'cafe'.repeat(4)}`;
      await writeFile(lockPath, preserved);
      const staleMtime = new Date(Date.now() - 60_000);
      await utimes(lockPath, staleMtime, staleMtime);

      const { recordEvent } = await load();
      const error = await refusalFrom(() => recordEvent({ runDir, kind: 'denied-owner', now: T0 }));

      expect(error.failure).toBe('busy');
      expect(await readFile(lockPath, 'utf8')).toBe(preserved);
      expect(await linesIn(runDir, 'events.jsonl')).toEqual([]);
    },
  );
});

// code-reviewer r1 (fa745a0): "stat-then-rm reclaim and path-only release: two
// writers seeing a stale lock both hold it; 19 of 30 stress runs broke
// readRun." `acquireLock`'s reclaim is stat-the-path, then (after a gap where
// another process runs the same steps) rm-the-path and retry — nothing ties
// the stat, the rm, or the eventual open to one process's OWN attempt. Two
// writers that both see the same stale lock can interleave as: A removes the
// original stale file and opens a fresh one of its own; B, already committed
// to reclaiming, then removes THAT fresh file (by path, not by any check that
// it is the one B saw) and opens its own — both now believe they hold the one
// lock `append()` was supposed to make exclusive, and the same path-only
// unlink in `releaseLock` repeats the mistake on the way out. This is also
// checklist item 6's ownership defect, not a second one next to it: a release
// or a reclaim that never checks whose lock is on disk is exactly "a writer
// whose lock was taken over removes another writer's lock" — the two
// blockers describe one gap in the same two functions. The module exposes no
// seam to plant a foreign owner's token directly, so this stress is the only
// test in this file for that gap; it is written to make the interleaving
// likely rather than merely possible.
describe('a stale lock reclaimed by two writers at once must not double-admit', () => {
  it('plants a stale-lock owner PID that this host reports as nonexistent', () => {
    let code: string | undefined;
    try {
      process.kill(Number(NEVER_ASSIGNED_PID), 0);
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe('ESRCH');
  });

  it('runs the eight-writer race against a pre-planted stale lock repeatedly, and readRun never breaks', async () => {
    // RP-438: 20 iterations hit this project's testTimeout (15_000) once on
    // the hosted macOS runner (e2e.yml run 37575066233, attempt 1, job
    // 112642003632, at least 15_017ms); a re-run of the same head took
    // 9_426ms. Lowered to 10, then (RP-535, local measurement 2026-12-09)
    // this one test still ran 2.3-5.2s locally at 10 iterations against
    // passing runs that were themselves 2x slower hosted — again the number
    // to lower, not the budget. Lowered to 6. The race is probabilistic:
    // against a throwaway copy of the module with the stale-lock reclaim's
    // exclusive-marker serialisation reverted (the RP-225 fix this test
    // exists for), 6 iterations caught the double-admit in 3 of 5 runs,
    // while 5 of 5 runs stayed clean against the real, fixed module — so 6
    // still catches the bug most of the time, less often than 10 would. A
    // single clean run is a property of the race, not a sign the fixture is
    // wrong. If a slower host needs more headroom still, lower this number,
    // not the budget.
    const iterations = 6;
    const failures: string[] = [];
    const ownerPid = NEVER_ASSIGNED_PID;

    for (let iteration = 0; iteration < iterations; iteration += 1) {
      const runDir = await newRunDir();
      const lockPath = lockPathFor(runDir);
      const plantedLock = `${ownerPid}:${'dead'.repeat(4)}`;
      await writeFile(lockPath, plantedLock);
      const staleMtime = new Date(Date.now() - 60_000);
      await utimes(lockPath, staleMtime, staleMtime);

      const gatePath = path.join(runDir, '.start-gate');
      const readyPaths = Array.from({ length: 8 }, (_unused, index) =>
        path.join(runDir, `.ready-${index}`),
      );
      const spawned = Promise.all(
        Array.from({ length: 8 }, (_unused, index) =>
          spawnWriter(runDir, `writer-${index}`, T0, gatePath, readyPaths[index]!),
        ),
      );
      await waitForAll(readyPaths, 10_000);
      await writeFile(gatePath, '');
      const results = await spawned;

      if (results.some((result) => result.code !== 0)) {
        const raceDiagnostic = JSON.stringify({
          diagnostic: 'rp522-stale-lock-race',
          iteration,
          plantedOwnerPid: Number(ownerPid),
          plantedOwnerLivenessAfterChildren: livenessAfterRace(ownerPid),
          mainLockAfterChildren: await lockStateAfterRace(lockPath, plantedLock),
          reclaimMarkerAfterChildren: await markerStateAfterRace(
            path.join(runDir, '.journal.lock.reclaim'),
          ),
          nonzeroWriters: results.filter((result) => result.code !== 0).length,
          plantedOwnerIsAWriter: results.some((result) => String(result.pid) === ownerPid),
        });
        failures.push(
          `iteration ${iteration}: a writer process exited nonzero\n${raceDiagnostic}\n` +
            results.map((result) => result.out).join('\n---\n'),
        );
        continue;
      }

      const wanted = Array.from({ length: 8 }, (_unused, index) => index + 1);
      try {
        const { readRun } = await load();
        const run = await readRun({ runDir });
        const seqs = run.events.map((record) => record.seq).sort((a, b) => a - b);
        if (JSON.stringify(seqs) !== JSON.stringify(wanted)) {
          failures.push(`iteration ${iteration}: seq ${JSON.stringify(seqs)}, wanted 1..8`);
        }
      } catch (error) {
        failures.push(`iteration ${iteration}: readRun refused — ${(error as Error).message}`);
      }
    }

    // Every iteration runs to completion rather than stopping at the first
    // collision, so the failure COUNT is itself evidence — the same shape the
    // reviewer measured against this exact fixture (19 of 30 runs unusable).
    expect(failures, `${failures.length} of ${iterations} iterations broke readRun`).toEqual([]);
  });
});

describe('a lock nobody releases fails the write, not the run', () => {
  it('throws a `busy` RunJournalError within a bounded time when the lock is fresh and held, and writes nothing', async () => {
    const runDir = await newRunDir();
    const lockPath = lockPathFor(runDir);
    // Fresh — well inside any staleness threshold — and never removed: the
    // shape of a second writer genuinely overlapping a live one.
    await writeFile(lockPath, '');

    const startedAt = Date.now();
    const error = await refusalFrom(() => recordEventOrThrowIfNoLock(runDir, T0));
    const elapsedMs = Date.now() - startedAt;

    // Bounded, not merely "eventually": a wait that never gives up would
    // convert one stuck writer into a hung caller. The bound is the COUNT of
    // lock opens the call really made, pinned from the design's own literals
    // (2 s nominal / 25 ms steps) — not an upper wall-clock reading: a first
    // version asserted elapsed < 4 s and hosted macOS measured 4850 ms, because
    // an Atomics.wait step there sleeps longer than asked. The lower bound
    // below is safe on any host (a step never wakes early): it catches a loop
    // that stopped sleeping; the count catches one that tries more or less.
    expect(error.failure).toBe('busy');
    const attempts = Math.ceil(2_000 / 25);
    expect((error as { attempts?: unknown }).attempts).toBe(attempts);
    // First attempt reclaims instead of sleeping, the last one does not sleep.
    expect(elapsedMs).toBeGreaterThanOrEqual((attempts - 2) * 25 - 50);
    const { isTraceExhausted } = await load();
    // Same "record lost, work continues" semantics as `unusable`/`ended` — a
    // caller must not abandon the run over a lock another writer is holding.
    expect(isTraceExhausted(error)).toBe(true);

    expect(await linesIn(runDir, 'events.jsonl')).toEqual([]);
    // The case budget only backstops a hang; macOS spent ~4.9 s in these 78
    // sleeps, so the template project's default budget, not a tighter
    // per-case one, applies.
  });

  it('lists `busy` in the exported failure vocabulary', async () => {
    const { JOURNAL_FAILURES } = await load();
    // The contract is the KIND, not the message text (`invariants.md`'s own
    // reasoning for every other kind in this file) — a caller matching on
    // `error.failure === 'busy'` needs the value to exist in the one list that
    // documents what this module can fail as.
    expect(JOURNAL_FAILURES).toContain('busy');
  });
});

/**
 * `recordEvent` with today's signature, called for the "busy" case above.
 *
 * A separate name rather than calling `recordEvent` directly: the intended
 * design takes no new argument for this — the lock file's own presence and
 * mtime are what `append()` reads — so this is not an injection seam, it is
 * exactly `recordEvent({ runDir, kind, now })`, named here only so the 🔴
 * comment on the call site above can say what it is testing without repeating
 * the object literal twice.
 */
const recordEventOrThrowIfNoLock = async (runDir: string, now: string) => {
  const { recordEvent } = await load();
  return recordEvent({ runDir, kind: 'should-not-land', now });
};

describe('readRun tolerates a record another writer has not finished flushing', () => {
  it('returns the complete records and skips a final line with no trailing newline', async () => {
    const runDir = await newRunDir();
    const complete = { seq: 1, at: T0, kind: 'first', data: null };
    // The second line is exactly what a torn write leaves: no trailing
    // newline, and not even a complete JSON value — `readRun` must not care
    // which, because a genuinely concurrent writer is not done yet either way.
    const torn = `{"seq":2,"at":"${T1}","kind":"secon`;
    await writeFile(path.join(runDir, 'events.jsonl'), `${JSON.stringify(complete)}\n${torn}`);

    const { readRun } = await load();
    const run = await readRun({ runDir });

    expect(run.events).toEqual([complete]);
    expect(run.decisions).toEqual([]);
    expect(run.ended).toBe(false);
  });

  it('still refuses to append on top of that same unterminated tail', async () => {
    const runDir = await newRunDir();
    const complete = { seq: 1, at: T0, kind: 'first', data: null };
    const torn = `{"seq":2,"at":"${T1}","kind":"secon`;
    await writeFile(path.join(runDir, 'events.jsonl'), `${JSON.stringify(complete)}\n${torn}`);

    const { recordEvent } = await load();
    // Reading is one thing; building the NEXT seq on top of a line nobody can
    // vouch for is another. `append()` keeps the module's existing strictness
    // here — a writer must never guess what `seq` 2 turns out to be.
    const error = await refusalFrom(() => recordEvent({ runDir, kind: 'second', now: T2 }));
    expect((error as Error & { failure?: unknown }).failure).toBe('unusable');
  });

  it('refuses to append on top of a complete record that lacks its trailing newline (RP-500)', async () => {
    const runDir = await newRunDir();
    const eventsPath = path.join(runDir, 'events.jsonl');
    // A tail that PARSES is still unterminated: appending after it glues the
    // next record onto the same line, and `readRun` then refuses the run.
    const unterminated = JSON.stringify({ seq: 1, at: T0, kind: 'first', data: null });
    await writeFile(eventsPath, unterminated);

    const { recordEvent, readRun } = await load();
    const error = await refusalFrom(() => recordEvent({ runDir, kind: 'second', now: T2 }));
    expect((error as Error & { failure?: unknown }).failure).toBe('unusable');

    expect(await readFile(eventsPath, 'utf8')).toBe(unterminated);
    await expect(Promise.resolve(readRun({ runDir }))).resolves.toBeDefined();
  });
});

// code-reviewer's advisory list, promoted: "EACCES/EPERM on a non-writable dir
// read as contention". `acquireLock`'s `openSync(lockPath, 'wx')` fails with
// EACCES when the DIRECTORY cannot be written to, not only when a lock file is
// genuinely held — and today's `contended` check treats EACCES exactly like
// EEXIST. With no lock file ever planted here, `statSync(lockPath)` then finds
// nothing to reclaim, so the loop just keeps retrying the doomed open until
// `LOCK_WAIT_MS` elapses and reports `'busy'` — "another writer is holding it",
// about a directory that never had one. `'busy'` also tells a caller the record
// is merely lost and a later retry might land; an unwritable directory does not
// become writable by waiting, so that is the wrong instruction as well as the
// wrong word.
describe('a run directory with no write permission is not "busy"', () => {
  beforeEach((ctx) => skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason));

  const rootless = process.getuid === undefined || process.getuid() !== 0;

  it.runIf(rootless)(
    'fails fast as a non-busy refusal when the directory cannot even hold a lock file',
    async () => {
      const runDir = await newRunDir();
      await chmod(runDir, 0o555);

      const startedAt = Date.now();
      const error = await refusalFrom(() => recordEventOrThrowIfNoLock(runDir, T0));
      const elapsedMs = Date.now() - startedAt;

      await chmod(runDir, 0o755);

      // Not `'busy'`: no lock file was ever planted, so there is no other
      // writer to report as holding one.
      expect((error as Error & { failure?: unknown }).failure).not.toBe('busy');
      // And fast — today's misclassification spins out the whole LOCK_WAIT_MS
      // (~2s nominal) bound before giving up; a correct refusal has no wait to do at
      // all, since the directory was never going to become writable.
      expect(elapsedMs).toBeLessThan(500);
    },
  );
});
