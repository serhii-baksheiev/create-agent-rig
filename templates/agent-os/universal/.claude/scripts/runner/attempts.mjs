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
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
// `commonDirOf` and `attemptRecordPathOf` are owned by `queue/checkout.mjs`
// (workflow layer, shipped whether or not `runner` is installed) and
// re-exported here rather than reimplemented. `commonDirOf`'s git-common-dir
// probe, sanitised environment and locale caveat are `mainCheckoutRoot`'s own
// contract; `attemptRecordPathOf` is this store's validated record-path
// builder (RP-618 controller decision D3), imported rather than re-spelled
// here. `queue/index.mjs`'s own refusal-2 check does not import it yet —
// sharing it across both call sites remains open work, tracked separately
// from this file.
import { attemptRecordPathOf, commonDirOf } from '../queue/checkout.mjs';

export { commonDirOf };

/**
 * The record on disk: `{ status: 'ok', record }`, `{ status: 'absent' }` when
 * the file does not exist (ENOENT), or `{ status: 'unreadable', error }` for
 * every other read or parse failure — a permission error, a truncated or
 * empty file from a crash mid-rewrite. Collapsing the last two into one
 * `null` is exactly what let `reconcile` answer "absent" for a record that
 * was actually there but could not be read (RP-618 controller decision D4).
 */
const readRecord = (commonDir, item) => {
  let raw;
  try {
    raw = readFileSync(attemptRecordPathOf(commonDir, item), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', error };
  }
  try {
    return { status: 'ok', record: JSON.parse(raw) };
  } catch (error) {
    return { status: 'unreadable', error };
  }
};

/**
 * Overwrite an EXISTING record file (RP-618 controller decision D5): a temp
 * file in the same directory, fsynced, then renamed over the real path, and
 * the directory itself fsynced after the rename — rather than the previous
 * in-place `'w'` open, which truncates before it writes.
 */
const writeRecordSync = (commonDir, item, data) => {
  const finalPath = attemptRecordPathOf(commonDir, item);
  const dir = dirname(finalPath);
  const tempPath = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tempPath, 'w');
  try {
    writeFileSync(fd, JSON.stringify(data));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, finalPath);
  const dirFd = openSync(dir, 'r');
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
};

/**
 * Create the attempt record, exclusively. Exactly one of two concurrent
 * callers for the same `(commonDir, item)` gets `ok: true` — the OS's own
 * `O_EXCL` on the record's own path is what serialises them; see
 * `test/template/runner-attempts.test.ts` › "RP-618 acceptance 3".
 */
export const acquire = ({ commonDir, item, token, baseSha, branch, worktree, now }) => {
  // Validated — and therefore thrown on an invalid id — before anything on
  // disk is touched: `attemptRecordPathOf` is the one builder every store
  // operation in this file goes through (RP-618 controller decision D3).
  const path = attemptRecordPathOf(commonDir, item);
  mkdirSync(dirname(path), { recursive: true });
  const record = { item, token, baseSha, branch, worktree, acquiredAt: now };
  let fd;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') {
      // Best-effort read: the winner may still be mid-write. A loser that
      // cannot yet parse the file reports `record: null` rather than
      // crashing — `reason: 'exists'` is the part every caller relies on.
      const existing = readRecord(commonDir, item);
      return { ok: false, reason: 'exists', record: existing.status === 'ok' ? existing.record : null };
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
 * fsynced before the spawn (design note v2, item b). Refuses — throws,
 * never recreates the record — when no existing record can be read, and
 * when `effectStarted.token` does not match the record's own token
 * (RP-618 controller decision D5; see
 * `test/template/runner-attempts.test.ts` (absent in a generated rig) ›
 * "a token mismatch is refused, and the on-disk record is left exactly as
 * the winner wrote it").
 */
export const recordEffectStarted = ({ commonDir, item, effectStarted }) => {
  const existing = readRecord(commonDir, item);
  if (existing.status !== 'ok') {
    throw new Error(
      `cannot record effect-started for ${item}: no existing attempt record (${existing.status})`,
    );
  }
  if (existing.record?.token !== effectStarted?.token) {
    throw new Error(`cannot record effect-started for ${item}: token does not match the record on disk`);
  }
  writeRecordSync(commonDir, item, { ...existing.record, effectStarted });
};

/**
 * `{checkRunPid, startTime}`, appended right after the spawn — the gap
 * between `recordEffectStarted` and this is exactly what `reconcile` below
 * cannot tell apart from safety. Reads the existing record first and throws
 * rather than creating one when none can be read — unlike
 * `recordEffectStarted`, this has no token to compare against, so a call
 * after `release` is refused by the missing record alone, not by a token
 * check; this path is not yet covered by a dedicated test.
 */
export const register = ({ commonDir, item, checkRunPid, startTime }) => {
  const existing = readRecord(commonDir, item);
  if (existing.status !== 'ok') {
    throw new Error(`cannot register ${item}: no existing attempt record (${existing.status})`);
  }
  writeRecordSync(commonDir, item, { ...existing.record, registration: { checkRunPid, startTime } });
};

/** Delete the record, idempotently — a missing file is not an error. */
export const release = ({ commonDir, item }) => {
  const path = attemptRecordPathOf(commonDir, item);
  try {
    rmSync(path, { force: true });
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
 *
 * A record that EXISTS but cannot be read or parsed — truncated by a crash
 * mid-rewrite, or simply empty — reconciles to `hold`, never `absent`:
 * `absent` tells a future caller there is nothing to reconcile, which is
 * exactly the "missing registration is not evidence of safety" case this
 * function exists to refuse (RP-618 controller decision D4; see
 * `test/template/runner-attempts.test.ts` (absent in a generated rig) ›
 * "an existing but empty record file reconciles to hold, not absent"). Only
 * a record that genuinely does not exist (ENOENT) reconciles to `absent`.
 */
export const reconcile = ({ commonDir, item, now, isAlive }) => {
  // `now` is accepted for a future windowed-staleness policy; v0 reconciles
  // purely from the presence of a registration, never from elapsed time.
  void now;
  const read = readRecord(commonDir, item);
  if (read.status === 'absent') return { verdict: 'absent', reason: `no attempt record for ${item}` };
  if (read.status === 'unreadable') {
    return {
      verdict: 'hold',
      reason:
        `attempt record for ${item} exists but could not be read — a missing registration is not evidence of safety`,
    };
  }
  const record = read.record;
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
