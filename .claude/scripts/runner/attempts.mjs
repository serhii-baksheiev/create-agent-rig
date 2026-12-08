/**
 * The runner's attempt store (RP-618 — design note v2 c25502, item b).
 * All upstream test pointers in this script name the generator suite, absent in a generated rig.
 *
 * Trust model: LOCAL — one machine, one clone, sequential (RP-403 v0 scope).
 * One record per item, at `<git-common-dir>/rig-runner/attempts/<item>.json`,
 * created exclusively (`wx`) and fsynced, reusing the shape of
 * `run-journal.mjs`'s own lock (`openSync(path, 'wx')` then a write before the
 * fd is ever closed) — `acquireLock`/`releaseLock` there are not exported, so
 * this is its own small copy of that SHAPE rather than an import of them; the
 * record's own file IS the lock here, with no separate lock file, because
 * nothing else ever needs to write this path concurrently with `acquire`
 * itself.
 *
 * Declared limit, stated here and tested
 * (`test/template/runner-attempts.test.ts` › "RP-618 scope — the declared
 * limit"): two clones on one machine are not protected against each other —
 * the store lives under ONE clone's own `.git`, so a second clone's `.git`
 * has no relationship to the first and both acquire the same item
 * independently. An origin-ref store is the later multi-host path.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// `commonDirOf` is owned by `queue/checkout.mjs` (workflow layer, shipped
// whether or not `runner` is installed) and re-exported here rather than
// reimplemented — the git-common-dir probe, its sanitised environment and its
// locale caveat are `mainCheckoutRoot`'s own contract, and a second copy here
// would be the exact "two files enforcing one invariant" `invariants.md` warns
// against.
import { commonDirOf } from '../queue/checkout.mjs';

export { commonDirOf };

const recordPathOf = (commonDir, item) =>
  join(commonDir, 'rig-runner', 'attempts', `${item}.json`);

/** The record on disk, parsed, or `null` when it is absent or unreadable. */
const readRecord = (commonDir, item) => {
  try {
    return JSON.parse(readFileSync(recordPathOf(commonDir, item), 'utf8'));
  } catch {
    return null;
  }
};

/** Overwrite an EXISTING record file, fsynced before the fd closes. */
const writeRecordSync = (commonDir, item, data) => {
  const fd = openSync(recordPathOf(commonDir, item), 'w');
  try {
    writeFileSync(fd, JSON.stringify(data));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/**
 * Create the attempt record, exclusively. Exactly one of two concurrent
 * callers for the same `(commonDir, item)` gets `ok: true` — the OS's own
 * `O_EXCL` on the record's own path is what serialises them; see
 * `test/template/runner-attempts.test.ts` › "RP-618 acceptance 3".
 */
export const acquire = ({ commonDir, item, token, baseSha, branch, worktree, now }) => {
  mkdirSync(join(commonDir, 'rig-runner', 'attempts'), { recursive: true });
  const path = recordPathOf(commonDir, item);
  const record = { item, token, baseSha, branch, worktree, acquiredAt: now };
  let fd;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') {
      // Best-effort read: the winner may still be mid-write. A loser that
      // cannot yet parse the file reports `record: null` rather than
      // crashing — `reason: 'exists'` is the part every caller relies on.
      return { ok: false, reason: 'exists', record: readRecord(commonDir, item) };
    }
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { ok: true, record };
};

/**
 * `effect-started{token, harness, permissionMode, argvDigest, maxTurns}`,
 * fsynced before the spawn (design note v2, item b).
 */
export const recordEffectStarted = ({ commonDir, item, effectStarted }) => {
  const record = readRecord(commonDir, item);
  writeRecordSync(commonDir, item, { ...record, effectStarted });
};

/**
 * `{checkRunPid, startTime}`, appended right after the spawn — the gap
 * between `recordEffectStarted` and this is exactly what `reconcile` below
 * cannot tell apart from safety.
 */
export const register = ({ commonDir, item, checkRunPid, startTime }) => {
  const record = readRecord(commonDir, item);
  writeRecordSync(commonDir, item, { ...record, registration: { checkRunPid, startTime } });
};

/** Delete the record, idempotently — a missing file is not an error. */
export const release = ({ commonDir, item }) => {
  try {
    rmSync(recordPathOf(commonDir, item), { force: true });
  } catch {
    // Already gone, or the parent directory never existed — nothing to do.
  }
};

/**
 * Reconcile an attempt at start-up: an attempt with no terminal marker
 * becomes `interrupted`, with the observed facts, or `hold`. **A missing
 * registration is not evidence of safety** — it reconciles to `hold`
 * regardless of what `isAlive` reports, never to `interrupted`, because a
 * crash between the spawn and the registration leaves no process identity to
 * confirm anything against. Reconciling never clears the record; a `hold` is
 * not a release.
 */
export const reconcile = ({ commonDir, item, now, isAlive }) => {
  // `now` is accepted for a future windowed-staleness policy; v0 reconciles
  // purely from the presence of a registration, never from elapsed time.
  void now;
  const record = readRecord(commonDir, item);
  if (!record) return { verdict: 'absent', reason: `no attempt record for ${item}` };
  if (!record.registration) {
    return {
      verdict: 'hold',
      reason:
        'effect-started with no registration recorded — a missing registration is not evidence of safety',
    };
  }
  const { checkRunPid, startTime } = record.registration;
  if (isAlive(checkRunPid)) {
    return { verdict: 'hold', reason: 'the registered check-run process is still alive' };
  }
  return {
    verdict: 'interrupted',
    reason: 'the registered process is confirmed dead',
    observed: { checkRunPid, startTime },
  };
};
