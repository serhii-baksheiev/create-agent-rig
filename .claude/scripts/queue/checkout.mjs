/**
 * Which checkout are we in?
 *
 * Its own module on purpose, and the reason is a defect this seam already had:
 * the writer resolved its file from `process.cwd()` while the reader resolved
 * from the script's own location, so a close run inside `.claude/worktrees/<slug>/`
 * wrote a tier the next selection could not see — and `worktree-task` then
 * deleted the directory it had written to. Two answers to "which checkout" is
 * one answer too many, so both sides import this.
 *
 * It sits apart from `state.mjs` because the CLI needs only this much. Pulling
 * the whole tier computation (and `detect-missed-gate.mjs` behind it) into the
 * read path would make selection depend on a module it never calls.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// The sanitiser is IMPORTED, never re-derived. This repo had already ruled on
// which git variables to strip, exported the answer with its stated limit, and
// built a sweep for call sites that forget it — and this file still shipped a
// third copy, wider and wrong, which is the "two files enforcing one invariant"
// `invariants.md` names by rule. It comes from the small shared module rather
// than from `preflight.mjs`, because a CLI script has no business on the queue's
// read path: importing one there broke every fixture that copies only `queue/`.
import { GIT_CHILD_TIMEOUT_MS, GIT_STATUS_TIMEOUT_MS, withoutGitLocation } from '../git-env.mjs';

// Every `git` child this file spawns carries the same `GIT_CHILD_TIMEOUT_MS`
// bound (review round 1, item 2) — `mainCheckoutRoot`, `commonDirOf`, and the
// hand-back receipt's own `check-ref-format` call — with ONE exception:
// `checkoutIsShippable`'s own two calls carry `GIT_STATUS_TIMEOUT_MS`
// instead, a longer, dedicated bound for a `git status` over the whole tree
// (review round 2, item 3; `git-env.mjs` has the reason). A scan over both
// this file and `duplicate-work.mjs` requires exactly `timeout:
// GIT_CHILD_TIMEOUT_MS` at every OTHER discovered git-spawn site, and
// exactly `timeout: GIT_STATUS_TIMEOUT_MS` at `checkoutIsShippable`'s own —
// see `test/template/duplicate-work-git-child-bound.test.ts` (absent in a
// generated rig) › "every discovered git spawn site OTHER than
// checkoutIsShippable carries exactly `timeout: GIT_CHILD_TIMEOUT_MS` —
// never a missing bound, a numeric literal, or an expression built from it"
// and › "checkoutIsShippable's own git spawns carry exactly `timeout:
// GIT_STATUS_TIMEOUT_MS` — its own, longer bound, never the shared
// GIT_CHILD_TIMEOUT_MS (review round 2, item 3)". Limit of that scan: it
// reads one line, so an expression that continues on the line after the
// token passes it — same file › "a stated limit: an expression continuing on
// the next line still matches, indistinguishable from a bare token".

/**
 * The root of the MAIN checkout, from anywhere — main, a linked worktree, or a
 * subdirectory of either.
 *
 * `--git-common-dir` is what makes this a lookup rather than a guess: inside a
 * linked worktree it points at the main repository's `.git`, not the worktree's
 * own gitdir.
 *
 * 🔴 **The probe runs under `LC_ALL: 'C'`, because the catch CLASSIFIES git's
 * stderr and git translates it.** Under `fr_FR` the "no repository here" message
 * is *"ni ceci ni aucun de ses répertoires parents n'est un dépôt git"*; the
 * regex misses, and the legitimate fallback turns into a hard refusal from the
 * queue CLI — in a non-git directory, for anyone whose shell is not English. CI
 * runs under `C`, so CI can never see it. Note this SETS a variable rather than
 * stripping one: `GIT_CONFIG_*` is untouched.
 *
 * **Two failures fall back to `startDir`, and only those two:** there is no
 * repository above it, or git is not installed. A queue works fine in a plain
 * directory, and refusing there would break every non-git use to protect
 * nothing. **Every other failure is raised.** A bare catch here would turn
 * *dubious ownership*, a git too old for `--path-format`, or a broken binary
 * into the permissive answer — silently, with git's own explanation discarded.
 * That is the shape this whole module exists to remove, and swallowing it one
 * level up would just move it.
 *
 * 🔴 **The child's environment is sanitised through the SHARED list.** A git
 * hook exports `GIT_DIR` and `GIT_INDEX_FILE`; inherited here, they make this
 * function answer confidently about a checkout the caller is not in. A hook in
 * a linked worktree exports them **absolute**, so changing `cwd` does not save
 * you — see `git-env.mjs` for the measurements. This repository has the scar:
 * NOTES.md's `GIT_DIR` incident, 19 junk commits across two branches.
 *
 * ⚠ **Only *location* is stripped, deliberately.** A `GIT_*` prefix sweep would
 * also take `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_COUNT`, which is how containers and
 * CI inject `safe.directory` for a checkout owned by another uid — remove those
 * and git exits 128 on *dubious ownership*, which under the old bare catch came
 * back as the pre-fix behaviour with nothing printed.
 */
export const mainCheckoutRoot = (startDir) => {
  try {
    const gitDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        cwd: startDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        // `LC_ALL: 'C'` — see the note on classifying stderr, above.
        env: { ...withoutGitLocation(), LC_ALL: 'C', LANGUAGE: '' },
        timeout: GIT_CHILD_TIMEOUT_MS,
      },
    ).trim();
    // `resolve`, because git answers with forward slashes on Windows
    // (`C:/Users/...`) and every caller compares against a native path.
    return gitDir ? resolve(dirname(gitDir)) : startDir;
  } catch (error) {
    if (error?.code === 'ENOENT') return startDir; // git is not installed
    const stderr = String(error?.stderr ?? '');
    // `error?.code === undefined` — an ordinary exit — guards the fallback the
    // same way it guards `commonDirOf`'s, just below: a node failure (a
    // timeout, a maxBuffer overrun) can leave this exact stderr text sitting
    // in an inherited pipe from an UNRELATED earlier attempt, and that is
    // node's own failure, never git's "not a git repository" answer.
    if (error?.code === undefined && /not a git repository|not a work tree/i.test(stderr)) {
      return startDir;
    }
    throw new Error(
      `could not determine the main checkout for ${startDir}: ${stderr.trim() || error?.message}`,
      { cause: error },
    );
  }
};

/**
 * The git COMMON directory itself (RP-618) — inside a linked worktree this is
 * the MAIN repository's `.git`, never the worktree's own private
 * `.git/worktrees/<name>` gitdir. `mainCheckoutRoot`, above, runs the same
 * probe and then takes `dirname()` of it to answer "which project root is
 * this"; the runner's attempt store (`runner/attempts.mjs`) needs the `.git`
 * directory itself, one step earlier than that, so this is its own small
 * git call rather than a derivation from `mainCheckoutRoot`'s already-resolved
 * (and already-fallen-back-to-`startDir`) answer — deriving from that would
 * have to tell "resolved to startDir's parent" apart from "fell back to
 * startDir", which the return value alone cannot do.
 *
 * Same fallback contract as `mainCheckoutRoot`, deliberately kept identical:
 * no repository above `cwd`, or git not installed, answers `cwd` itself;
 * every other git failure is raised rather than silently answering the
 * permissive case. See `mainCheckoutRoot`'s own comments for the sanitised
 * environment and the locale-classification caveat — both apply here
 * unchanged.
 *
 * Accepted only as a single absolute line — a git too old for
 * `--path-format=absolute` passes the unrecognised flag through to stdout
 * rather than failing on it, so the raw answer can be a relative, multi-line
 * string; this throws on that shape instead of resolving it, see
 * `test/template/queue-runner-refusal.test.ts` (absent in a generated rig) ›
 * "a PATH-stubbed git that echoes --path-format=absolute and prints a
 * relative, multi-line path makes commonDirOf throw".
 */
export const commonDirOf = (cwd) => {
  try {
    const stdout = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...withoutGitLocation(), LC_ALL: 'C', LANGUAGE: '' },
        timeout: GIT_CHILD_TIMEOUT_MS,
      },
    );
    const lines = stdout.split(/\r?\n/).filter((line) => line !== '');
    if (lines.length !== 1 || !isAbsolute(lines[0])) {
      throw new Error(
        `git answered --git-common-dir with an unexpected shape (expected one absolute ` +
          `line): ${JSON.stringify(stdout)}`,
      );
    }
    return resolve(lines[0]);
  } catch (error) {
    if (error?.code === 'ENOENT') return cwd; // git is not installed
    const stderr = String(error?.stderr ?? '');
    // `error?.code === undefined` — an ordinary exit — before trusting this
    // stderr text: a node failure (a timeout, a maxBuffer overrun) reports
    // `error.code`, and can leave git's exact "not a git repository" text
    // sitting in an inherited pipe from an unrelated earlier attempt. That is
    // node's own failure, never git's answer, and must not fall back to cwd.
    if (error?.code === undefined && /not a git repository|not a work tree/i.test(stderr)) {
      return cwd;
    }
    throw new Error(
      `could not determine the git common directory for ${cwd}: ${stderr.trim() || error?.message}`,
      { cause: error },
    );
  }
};

// A tracker id, never a path fragment: no `/`, no leading `.`, no `..`. Ids
// come from adapters that read them off a tracker response (Jira `issue.key`,
// a GitHub issue number, a plan-md counter) with no shape guarantee of their
// own — this is where the runner's attempt store (`runner/attempts.mjs`)
// turns such an id into a filesystem path, so this is where it is validated
// (RP-618 controller decision D3 — see `test/template/runner-attempts.test.ts`
// (absent in a generated rig) › "acquire refuses a path-traversal item id, and
// never creates a file outside the store").
const VALID_ATTEMPT_ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The runner's attempt-record path for `item` under `commonDir` (RP-618) —
 * `<commonDir>/rig-runner/attempts/<item>.json`. Throws on an id outside
 * `VALID_ATTEMPT_ITEM_ID`, or one containing `..`, rather than joining it into
 * the path: an unvalidated id here is a path a hostile or malformed tracker
 * response could walk out of the store entirely.
 */
export const attemptRecordPathOf = (commonDir, item) => {
  if (
    typeof item !== 'string' ||
    !VALID_ATTEMPT_ITEM_ID.test(item) ||
    item.includes('..')
  ) {
    throw new Error(`invalid runner attempt item id: ${JSON.stringify(item)}`);
  }
  return join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
};

// This lives with the attempt path because duplicate-work is a workflow-layer
// consumer: it must recognise a hand-back without importing runner code.
export const handedBackReceiptPathOf = (commonDir, item) => {
  attemptRecordPathOf(commonDir, item);
  return join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
};

const receiptIo = { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, writeFileSync };

// Exported so the runner's attempt store (`runner/attempts.mjs`) can apply
// the same non-symlink-ancestor check to its own store directories (RP-619
// r4, the symlink-store class) — reused rather than re-spelled, per
// `invariants.md`'s "one mechanism, one implementation".
export const receiptDirectoriesAreSafe = (runnerDir, dir, lstat) => {
  for (const directory of [runnerDir, dir]) {
    try {
      if (lstat(directory).isSymbolicLink()) return false;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return true;
};

export const writeHandedBackReceipt = ({ commonDir, item, receipt }, io = receiptIo, platform = process.platform) => {
  const file = handedBackReceiptPathOf(commonDir, item);
  const dir = dirname(file);
  const runnerDir = dirname(dir);
  if (!receiptDirectoriesAreSafe(runnerDir, dir, io.lstatSync)) {
    throw new Error(`refusing symlinked hand-back receipt directory for ${item}`);
  }
  io.mkdirSync(dir, { recursive: true });
  // The ENOENT that means "no receipt file yet" comes ONLY from this
  // existence check — never from anything `readHandedBackReceipt` throws
  // below (review round 2, blocker B1). Before this split, both lived in
  // one `try`/`catch (error) { if (error?.code !== 'ENOENT') throw error; }`:
  // a git spawn ENOENT from INSIDE `readHandedBackReceipt` (git missing
  // entirely) carries that identical code, and the shared catch could not
  // tell it apart from "the file itself does not exist" — so a write for a
  // DIFFERENT branch/head silently overwrote an existing receipt whenever
  // git could not even be spawned. See
  // test/template/runner-receipt-security.test.ts (absent in a generated
  // rig) › "never overwrites an existing receipt for a different
  // branch/head when git cannot be spawned at all (RP-684 review round 2
  // B1)".
  let fileExists = true;
  try {
    io.lstatSync(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    fileExists = false;
  }
  if (fileExists) {
    // A resumed write of the SAME receipt is accepted (RP-619 r4 C2): a kill
    // right after `writeReceipt` leaves no-overwrite refusing every later
    // attempt forever, and per c25706 hand-back is the only exit for a
    // completed attempt. Read through `readHandedBackReceipt` itself —
    // never a second, looser copy of its trust checks — so a foreign,
    // malformed or symlinked receipt at that path is never read as a match.
    // Any THROW from this call (a git spawn failure, a timed-out
    // `check-ref-format`) is a refusal, not "no receipt": it propagates
    // straight out of this function, leaving the existing file untouched,
    // rather than being caught here — the one property the split above
    // exists to give this call.
    const existing = readHandedBackReceipt({ commonDir, item });
    if (existing !== null && existing.branch === receipt.branch && existing.headSha === receipt.headSha) {
      return;
    }
    // RP-619 r5 K4 (decision D2, Jira c25792): one hand-back receipt per
    // item, never re-keyed to a different branch/head automatically — the
    // message names the existing file and the manual recovery, so the
    // owner can act on it directly rather than guessing a path.
    throw new Error(
      `hand-back receipt already exists for ${item} at ${file} for a different branch/head; ` +
        `remove it once you have confirmed the earlier branch is resolved`,
    );
  }
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = io.openSync(temp, 'wx', 0o600);
  try {
    io.writeFileSync(fd, `${JSON.stringify(receipt)}\n`, { encoding: 'utf8' });
    io.fsyncSync(fd);
  } finally {
    io.closeSync(fd);
  }
  io.renameSync(temp, file);
  if (platform !== 'win32') {
    const dirFd = io.openSync(dir, 'r');
    try {
      io.fsyncSync(dirFd);
    } finally {
      io.closeSync(dirFd);
    }
  }
};

// `check-ref-format`'s own stderr for the one answer this function treats as
// "no receipt" — a single, short, fixed-shape line, never unbounded output —
// so the bound below is generous for that one line and nothing more (review
// round 2, item 2).
const CHECK_REF_FORMAT_STDERR_MAX_BUFFER = 4096;

const escapeForRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Git's own exact wording for an invalid branch name (measured directly,
// git 2.54.0: `git check-ref-format --branch 'bad..name'` exits 128 with
// `fatal: 'bad..name' is not a valid branch name` on stderr) — matched only
// under the forced `LC_ALL=C` the child below is given, never a second
// language this function would have to keep in sync with git's own
// translations.
const invalidBranchNameStderr = (branch) =>
  new RegExp(`^fatal: '${escapeForRegExp(branch)}' is not a valid branch name$`);

export const readHandedBackReceipt = ({ commonDir, item }) => {
  const file = handedBackReceiptPathOf(commonDir, item);
  let receipt;
  try {
    const dir = dirname(file);
    if (!receiptDirectoriesAreSafe(dirname(dir), dir, lstatSync)) return null;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null;
    const candidate = JSON.parse(readFileSync(file, 'utf8'));
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      Object.keys(candidate).sort().join(',') !== 'branch,headSha' ||
      typeof candidate.branch !== 'string' ||
      !candidate.branch.includes(item) ||
      typeof candidate.headSha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(candidate.headSha)
    ) return null;
    receipt = candidate;
  } catch {
    return null;
  }
  // The branch-name confirmation runs OUTSIDE the read/parse try above, and
  // on purpose (review round 1, item 3): a timed-out or otherwise-unreached
  // `check-ref-format` must not read as "no receipt", which `null` is
  // everywhere else in this function. Distinguished by what the child
  // itself reports, never by "did git merely exit nonzero" (review round 2,
  // item 2 — that used to read EVERY numeric exit status as "invalid branch
  // name", which also swallowed a plain exit 1/2 and an unrelated exit 128):
  // only an ordinary exit (no `error.code`) with BOTH `error.status === 128`
  // AND git's own exact "is not a valid branch name" text (captured below,
  // under a forced `LC_ALL=C` so the match cannot miss under another locale)
  // is read as `null`. A 128 with no stderr at all is not that answer and is
  // re-thrown like any other.
  // Every other outcome — any other status, a signal, a spawn error, a
  // timeout, a 128 with OTHER, non-matching text, or a 128 that also carries
  // `error.code` (node's own failure — a maxBuffer overrun or a timeout after
  // the exit) — is re-thrown rather than swallowed. This function has
  // two callers: the CLI in
  // `duplicate-work.mjs` already forces `unverifiable` on any throw here —
  // see that file's Limits section — and `writeHandedBackReceipt`, above in
  // this same file, treats a throw here as a refusal to write rather than
  // "no receipt file yet" (review round 2, blocker B1). See
  // `test/template/duplicate-work-git-child-bound.test.ts` (absent in a
  // generated rig), the "queue/checkout.mjs readHandedBackReceipt: only
  // git's own invalid-branch-name answer reads as "no receipt" (review
  // round 2, item 2)" describe block.
  try {
    execFileSync('git', ['check-ref-format', '--branch', receipt.branch], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      // `LC_ALL: 'C'` — the exact-text match above can only ever recognise
      // git's ENGLISH wording; see `mainCheckoutRoot`'s own comment for the
      // same locale-classification caveat.
      env: { ...withoutGitLocation(), LC_ALL: 'C', LANGUAGE: '' },
      timeout: GIT_CHILD_TIMEOUT_MS,
      maxBuffer: CHECK_REF_FORMAT_STDERR_MAX_BUFFER,
    });
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
    const matchesInvalidBranchName = invalidBranchNameStderr(receipt.branch).test(stderr);
    if (error?.status === 128 && error?.code === undefined && matchesInvalidBranchName) return null;
    throw error;
  }
  return receipt;
};

/**
 * An untracked journal entry (`journal/YYYY-MM.md`) does not refuse —
 * `gate-rounds.test.ts` (absent in
 * a generated rig) › "passes gate-round on an untracked journal/YYYY-MM.md, and
 * counts the round" (RP-450).
 *
 * A second gate-round process can briefly leave the current counter's lock,
 * exact reclaim marker, or decimal-PID write temp untracked. Those are counter
 * state, not source dirt;
 * `gate-round-evidence.test.ts` (absent in a generated rig) › "treats the
 * counter lock held by another reservation as internal state, while still
 * refusing source dirt" and › "treats the current counter temp write as
 * internal state, while refusing other dirty paths" (RP-521), and › "treats
 * only the current untracked counter reclaim marker as internal state"
 * pin the exact exception. A tracked change, another counter's lock or
 * reclaim marker, or any other untracked path still refuses the round.
 */
const JOURNAL_ENTRY = /^\?\? journal\/\d{4}-\d{2}\.md$/;

const currentCounterArtifact = (root, counterPath) => {
  if (typeof counterPath !== 'string' || counterPath === '') return null;
  const withinRoot = relative(root, counterPath).replaceAll('\\', '/');
  if (withinRoot === '' || withinRoot === '..' || withinRoot.startsWith('../')) return null;
  const prefix = `?? ${withinRoot}.`;
  return (line) =>
    line === `${prefix}lock` ||
    line === `${prefix}lock.reclaim` ||
    (line.startsWith(prefix) && /^[1-9]\d*\.tmp$/.test(line.slice(prefix.length)));
};

/**
 * Is this checkout in a state a gate round may be counted against (AR-141)?
 *
 * A round is counted per branch and the fan-out's verdicts name a head. On one
 * branch two rounds were counted before a commit that pre-commit then refused,
 * so the counter and the records named a head that never shipped. The three
 * states that make a head unshippable are decidable from git alone: a dirty
 * working tree (tracked or untracked, bar that journal entry and the current
 * counter's internal artifacts), a branch with no
 * upstream, and commits the upstream has not seen. `{ ok: true }` otherwise; a git that cannot answer
 * is reported as such, never as clean.
 *
 * Bounded: two git calls, each with `GIT_STATUS_TIMEOUT_MS` — its own,
 * longer 30-second bound (review round 2, item 3; `git-env.mjs` has the
 * reason: a `git status` over a whole working tree is legitimately slower
 * than the ref lookups the rest of this pair of files makes, so it is not
 * the shared `GIT_CHILD_TIMEOUT_MS` other git spawns in this file carry) —
 * and the porcelain output is read only for lines other than that entry or
 * an explicitly supplied current counter's lock, exact reclaim marker, or
 * decimal-PID temp. The upstream question has one catch for three states —
 * a detached HEAD, a branch with no upstream, an upstream that is gone —
 * and names none of them apart; the refusal is right for all three.
 */
export const checkoutIsShippable = (root, { counterPath } = {}) => {
  const git = (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: withoutGitLocation(),
      timeout: GIT_STATUS_TIMEOUT_MS,
    }).trim();
  let status;
  try {
    status = git(['status', '--porcelain', '--untracked-files=all']);
  } catch (error) {
    return { ok: false, why: `git could not read the working tree at ${root}: ${error.message}` };
  }
  const isCurrentCounterArtifact = currentCounterArtifact(root, counterPath);
  const dirty = status
    .split('\n')
    .filter(
      (line) => line !== '' && !JOURNAL_ENTRY.test(line) && !isCurrentCounterArtifact?.(line),
    );
  if (dirty.length > 0) {
    return {
      ok: false,
      why: 'the working tree is dirty — a round counted now would name a head that has not ' +
        'been committed; commit (and push) first',
    };
  }
  let ahead;
  try {
    ahead = git(['rev-list', '--count', '@{upstream}..HEAD']);
  } catch {
    return {
      ok: false,
      why: 'HEAD has no upstream — push the branch first, so the round names a head the ' +
        'reviewers and CI can see',
    };
  }
  if (ahead !== '0') {
    return {
      ok: false,
      why: `HEAD is ${ahead} commit(s) ahead of its upstream — push first, so the round names ` +
        'the head that ships',
    };
  }
  return { ok: true };
};
