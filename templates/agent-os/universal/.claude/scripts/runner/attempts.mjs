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
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
// `commonDirOf` and `attemptRecordPathOf` are owned by `queue/checkout.mjs`
// (workflow layer, shipped whether or not `runner` is installed) and
// re-exported here rather than reimplemented. `commonDirOf`'s git-common-dir
// probe, sanitised environment and locale caveat are `mainCheckoutRoot`'s own
// contract; `attemptRecordPathOf` is this store's validated record-path
// builder (RP-618 controller decision D3), imported rather than re-spelled
// here — `queue/index.mjs`'s own refusal-2 check imports the same builder,
// so both call sites share one decision. `receiptDirectoriesAreSafe` is the
// same non-symlink-ancestor check `writeHandedBackReceipt`/
// `readHandedBackReceipt` already apply to the hand-back receipt directories
// (RP-619 r4, the symlink-store class) — reused here for the attempt
// store's own `rig-runner/` and `attempts/` ancestors rather than
// re-spelled, per `invariants.md`'s "one mechanism, one implementation".
import { attemptRecordPathOf, commonDirOf, receiptDirectoriesAreSafe } from '../queue/checkout.mjs';

export { commonDirOf };

/**
 * Throws when `rig-runner/` or `attempts/` under `commonDir` is a symlink —
 * every store read and write below calls this before touching disk, so a
 * session that cannot write INTO the store cannot make it follow a link OUT
 * of it either (RP-619 r4, the symlink-store class). Fails closed: unlike
 * `receiptDirectoriesAreSafe`'s callers, which treat a symlinked ancestor as
 * "no receipt here" (a read with a safe negative answer), the attempt store
 * has no such safe negative — `listRecords` returning `[]` through a
 * symlink is read by `runner.mjs` as "nothing in flight", which is unsafe.
 */
const assertAttemptDirectoriesAreSafe = (commonDir) => {
  const attemptsDir = dirname(attemptRecordPathOf(commonDir, 'RP-0'));
  const runnerDir = dirname(attemptsDir);
  if (!receiptDirectoriesAreSafe(runnerDir, attemptsDir, lstatSync)) {
    throw new Error(`refusing symlinked attempt store ancestor under ${commonDir}`);
  }
};

const isAttemptRecordShape = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  typeof value.item === 'string' &&
  typeof value.token === 'string';

/**
 * The record on disk: `{ status: 'ok', record }`, `{ status: 'absent' }` when
 * the file does not exist (ENOENT), or `{ status: 'unreadable', error }` for
 * every other read or parse failure — a permission error, a truncated or
 * empty file from a crash mid-rewrite, or JSON that parses but is not a
 * plain object with a string `token` (e.g. literal `null`). Collapsing those
 * into one `unreadable` is what lets `reconcile` answer "hold", never a
 * thrown `TypeError` (RP-618 controller decision D4; see
 * `test/template/runner-attempts.test.ts` (absent in a generated rig) › "a
 * null record reconciles to hold without throwing a TypeError, and a
 * token-less recordEffectStarted is refused rather than silently written").
 *
 * Exported for `revalidate.mjs`'s `--runner-attempt` mode, which needs the
 * same absent/unreadable/ok distinction on a single record without going
 * through `listRecords`' throw-on-unreadable sweep.
 */
export const readRecord = (commonDir, item) => {
  assertAttemptDirectoriesAreSafe(commonDir);
  let raw;
  try {
    raw = readFileSync(attemptRecordPathOf(commonDir, item), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', error };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { status: 'unreadable', error };
  }
  if (!isAttemptRecordShape(parsed)) {
    return {
      status: 'unreadable',
      error: new Error(`attempt record for ${item} is not a plain object with a string token`),
    };
  }
  return { status: 'ok', record: parsed };
};

/**
 * Overwrite an EXISTING record file (RP-618 controller decision D5): a temp
 * file in the same directory, fsynced, then renamed over the real path —
 * rather than the previous in-place `'w'` open, which truncates before it
 * writes.
 */
const writeRecordSync = (commonDir, item, data) => {
  assertAttemptDirectoriesAreSafe(commonDir);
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
  if (process.platform !== 'win32') {
    const dirFd = openSync(dir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
};

/**
 * Create the attempt record, exclusively. Exactly one of two concurrent
 * callers for the same `(commonDir, item)` gets `ok: true` — the OS's own
 * `O_EXCL` on the record's own path is what serialises them; see
 * `test/template/runner-attempts.test.ts` › "RP-618 acceptance 3".
 */
export const acquire = ({
  commonDir,
  item,
  token,
  baseSha,
  branch,
  worktree,
  now,
  scopeBaseline,
  scopeBaselineError,
}) => {
  // Validated — and therefore thrown on an invalid id — before anything on
  // disk is touched: `attemptRecordPathOf` is the one builder every store
  // operation in this file goes through (RP-618 controller decision D3).
  const path = attemptRecordPathOf(commonDir, item);
  assertAttemptDirectoriesAreSafe(commonDir);
  mkdirSync(dirname(path), { recursive: true });
  // Both additive: omitted entirely when the caller does not pass one, so a
  // pre-existing record's shape — and every reader of it — stays as it was.
  const record = {
    item,
    token,
    baseSha,
    branch,
    worktree,
    acquiredAt: now,
    ...(scopeBaseline !== undefined ? { scopeBaseline } : {}),
    ...(scopeBaselineError !== undefined ? { scopeBaselineError } : {}),
  };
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
 * cannot tell apart from safety. Throws rather than creating a record when
 * none can be read, and when `token` does not match the record's own token
 * — see `test/template/runner-attempts.test.ts` (absent in a generated rig)
 * › "a token mismatch is refused, and the on-disk record is left exactly as
 * the winner wrote it" and › "register on a missing record throws and
 * creates no file".
 */
export const register = ({ commonDir, item, token, checkRunPid, startTime }) => {
  const existing = readRecord(commonDir, item);
  if (existing.status !== 'ok') {
    throw new Error(`cannot register ${item}: no existing attempt record (${existing.status})`);
  }
  if (existing.record.token !== token) {
    throw new Error(`cannot register ${item}: token does not match the record on disk`);
  }
  writeRecordSync(commonDir, item, { ...existing.record, registration: { checkRunPid, startTime } });
};

export const listRecords = ({ commonDir }) => {
  assertAttemptDirectoriesAreSafe(commonDir);
  const attemptsDir = dirname(attemptRecordPathOf(commonDir, 'RP-0'));
  let names;
  try {
    names = readdirSync(attemptsDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const item = name.slice(0, -'.json'.length);
      const read = readRecord(commonDir, item);
      if (read.status !== 'ok' || read.record.item !== item) {
        throw new Error(`attempt record ${name} is unreadable`);
      }
      return read.record;
    })
    .sort((left, right) => left.item.localeCompare(right.item));
};

export const recordFlagIntent = ({ commonDir, item, token, flagIntent }) => {
  const read = readRecord(commonDir, item);
  if (read.status !== 'ok') throw new Error(`cannot record flag intent for ${item}`);
  if (read.record.token !== token) throw new Error(`cannot record flag intent for ${item}: token mismatch`);
  const record = { ...read.record, flagIntent };
  writeRecordSync(commonDir, item, record);
  return record;
};

export const recordTerminal = ({ commonDir, item, token, outcome, now }) => {
  const read = readRecord(commonDir, item);
  if (read.status !== 'ok') throw new Error(`cannot record terminal for ${item}`);
  if (read.record.token !== token) throw new Error(`cannot record terminal for ${item}: token mismatch`);
  const record = { ...read.record, terminal: { outcome, at: now } };
  writeRecordSync(commonDir, item, record);
  return record;
};

export const recordGate = ({ commonDir, item, token, gate }) => {
  const read = readRecord(commonDir, item);
  if (read.status !== 'ok') throw new Error(`cannot record gate for ${item}`);
  if (read.record.token !== token) throw new Error(`cannot record gate for ${item}: token mismatch`);
  writeRecordSync(commonDir, item, { ...read.record, gate });
};

export const TERMINAL_STEPS = ['store', 'journal', 'release'];

/** 1 for the attempt's own session; each fix session after it adds one. */
export const sessionOf = (record) => record.session ?? 1;

/** The name `check-run` records a session's result under. */
export const checkNameOf = (record) =>
  sessionOf(record) === 1 ? `runner-${record.token}` : `runner-${record.token}-fix-${sessionOf(record) - 1}`;

/** Whether an ended session's record stays for `hand-back` instead of being released. */
export const isKept = (record) => {
  const outcome = record.terminal?.outcome?.outcome;
  return outcome === 'completed' || (outcome === 'hold' && sessionOf(record) > 1);
};

export const reconcileTerminal = async ({ commonDir, item, journal, afterStep }) => {
  const read = readRecord(commonDir, item);
  if (read.status === 'absent') return;
  if (read.status === 'unreadable') {
    throw new Error(`cannot reconcile terminal record for ${item}: unreadable`);
  }
  const record = read.record;
  if (!record.terminal) {
    throw new Error(`cannot reconcile terminal record for ${item}: terminal marker is missing`);
  }
  const session = sessionOf(record);

  afterStep('store');
  if (!record.terminalJournaled) {
    if (!(await journal.hasTerminal(record.token, session))) {
      await journal.appendTerminal({ token: record.token, session, item, terminal: record.terminal });
    }
    afterStep('journal');
    writeRecordSync(commonDir, item, { ...record, terminalJournaled: true });
  }
  if (isKept(record)) return;
  release({ commonDir, item });
  afterStep('release');
};

/**
 * Makes a completed attempt ready for one more session, in one write: drops
 * what the new session must earn again and keeps the rest, `gate` included.
 */
export const reopen = ({ commonDir, item, token }) => {
  const read = readRecord(commonDir, item);
  if (read.status !== 'ok') throw new Error(`cannot reopen ${item}: no readable record`);
  if (read.record.token !== token) throw new Error(`cannot reopen ${item}: token mismatch`);
  if (read.record.terminal?.outcome?.outcome !== 'completed') {
    throw new Error(`cannot reopen ${item}: its session did not complete`);
  }
  const record = { ...read.record, session: sessionOf(read.record) + 1 };
  for (const key of ['terminal', 'terminalJournaled', 'registration', 'effectStarted', 'flagIntent']) {
    delete record[key];
  }
  writeRecordSync(commonDir, item, record);
  return record;
};

/**
 * Delete the record, idempotently — a missing file is not an error
 * (`force: true` on `rmSync`). Every other failure propagates rather than
 * being swallowed; see `test/template/runner-handback.test.ts` (absent in a
 * generated rig) › "release cannot delete the record (EACCES): handBack
 * does not return ok:true and does not report delete-record done, and the
 * record is still there".
 */
export const release = ({ commonDir, item }) => {
  assertAttemptDirectoriesAreSafe(commonDir);
  const path = attemptRecordPathOf(commonDir, item);
  rmSync(path, { force: true });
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
