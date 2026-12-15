/**
 * The host-side pipeline between a session's pushed bundle and the
 * runner's own built commit: copy the bundle off the session's clone,
 * import it into the runner-owned mirror under quarantine, verify the
 * quarantined attempt against the item's scope and the rulebook, and build
 * the commit the runner actually keeps.
 *
 * `copyBundleOut(src, dest, { maxBytes })` opens `src` with
 * `O_NOFOLLOW|O_NONBLOCK` and `fstat`s the open descriptor, so a symlink
 * (ELOOP on open) and a FIFO (not a regular file, and never blocking thanks
 * to `O_NONBLOCK`) are refused without ever touching `dest`. `dest`'s parent
 * directory is created if absent.
 *
 * `importBundle({ mirror, bundle, base, token })` reads the bundle's own
 * text header directly — never trusting `git bundle verify` alone, which
 * passes a bundle this pipeline must still refuse (a satisfiable but wrong
 * prerequisite, or a truncated pack past the header — both pass `verify`,
 * which only reads the header and checks the prerequisite is satisfiable).
 * It accepts only a bundle naming exactly one ref, spelled `HEAD` or under
 * `refs/heads/`, whose one prerequisite is exactly `base`. Only once those
 * header checks pass does it run `git bundle verify` against the mirror as
 * a second, defence-in-depth gate, then lands the bundle at
 * `refs/quarantine/<token>/head` with `git fetch -c fetch.fsckObjects=true`
 * from the bundle file — never writing any other ref, including a tag or
 * `refs/replace/*`, both of which the header check alone refuses by
 * namespace. `fsckObjects` refuses a structurally malformed object (for
 * example, a tree with two entries sharing one name) before it ever enters
 * the mirror. A `bundle-invalid` reason is always a fixed phrase, naming
 * neither the ref, the bundle's own `error.message`, nor git's stderr — a
 * session names its own ref, and a reason that embedded the fetch argv or
 * stderr verbatim could echo a secret value the session wove into that ref
 * name.
 *
 * `verifyAttempt({ mirror, base, head, scope, allowRulebook, tokenValues,
 * maxBlobBytes, maxChangedEntries })` first validates `maxBlobBytes` — it
 * must be a finite integer of at least 1, or the call is refused
 * `invalid-max-blob-bytes` before `mirror` is ever touched, not even to walk
 * history — see `test/template/runner-import.test.ts` (absent in a
 * generated rig) › "refuses an invalid maxBlobBytes before ever touching the
 * mirror". It then checks,
 * in order: history shape (two codes this file names itself, since
 * neither the plan nor the design note does — `no-change` for `head ===
 * base`, `history-not-linear` for a merge commit or a base that is not an
 * ancestor); the changed-entry count against `maxChangedEntries` — refused
 * `too-many-changes` above the bound, and accepted at or under it — see
 * `test/template/runner-import.test.ts` (absent in a generated rig) ›
 * "refuses an attempt whose changed-entry count exceeds maxChangedEntries,
 * and accepts it at or under the bound"; the six
 * hard-refused paths (`.github/`, `.husky/`,
 * `.claude/hooks/dod-checks.json`, `.rig-session-run/`, `package.json`,
 * `scripts/`), refused whatever the scope or the rulebook allow-list say —
 * matched against the path
 * NFC-normalised (as `scope.mjs` does for a scope match) and, per
 * component, case-folded with trailing dots/spaces stripped
 * (`stripTrailingDotsAndSpaces`, `unattended-flag.mjs`, the same stripping
 * the rulebook gate applies), so a case or trailing-dot variant that
 * resolves to the same file on APFS/NTFS is refused identically to its
 * canonical spelling; a new symlink or gitlink
 * mode, refused regardless of scope; a rulebook path, legitimised only by a
 * non-widening `allowRulebook` entry (`isWidening`, `unattended-flag.mjs`)
 * that is itself the path's own prefix — with `.claude/queue.board` refused
 * even then, the same carve-out `guard-rulebook.mjs` enforces for a live
 * edit — and even once legitimised, still judged against the POSIX-portable
 * filename grammar and then `scope` like any other path: a `path-not-portable`
 * refusal when any `/`-separated component is empty, is `.`/`..`, or carries a
 * byte outside `[A-Za-z0-9._-]`, deliberately ahead of `scope` but behind the
 * hard-refused and rulebook checks above so their own, more specific codes
 * still fire first on a path that matches one of them; the allow-list exempts
 * a rulebook path from the rulebook gate, never from the portable check or
 * from scope; an ordinary path against `scope` (`pathInScope`, `scope.mjs`);
 * and a blob or path NAME carrying a `secrets.mjs` credential shape
 * (`findSecretValues`, called on the path text itself, not only on blob
 * content) or a swept `tokenValues` entry in its raw, base64, hex or reversed
 * form. Every refusal `reason` in this function is a fixed phrase — never
 * the path, the canonical rulebook spelling, or the blob content — so no
 * refusal can echo what it refused, regardless of which check ran first.
 *
 * `buildCommit({ mirror, base, head, message, committer, token })` runs
 * `git commit-tree <head^{tree}> -p <base> -m <message>` with `committer`
 * as both author and committer, and records the result at
 * `refs/rig/built/<token>`.
 *
 * Limits, stated rather than left to be found:
 *   - the diff is read with `--no-renames`; a moved file is seen as a
 *     delete and an add, never a rename, so a path that only reaches its
 *     new location through a rename the scope would also have covered a
 *     plain add for is not specially handled;
 *   - the diff is read with `-z`, so a path is never C-quoted
 *     (`core.quotepath`) and every check sees the raw path bytes;
 *   - the diff is read with `--no-abbrev`, so `entry.newSha` is always a
 *     FULL object id — "no new blob to sweep" is decided from the entry's
 *     own `status`/`newMode` (a delete, or a new mode of `000000`), never
 *     from whether that id happens to look like all zeros, which an
 *     ABBREVIATED id could do on an ordinary, non-empty blob — see
 *     `test/template/runner-import.test.ts` (absent in a generated rig) ›
 *     "refuses a blob carrying a credential shape even when its abbreviated
 *     diff id is all zeros, not only when the blob is truly absent" and ›
 *     "refuses a blob past maxBlobBytes even when its abbreviated diff id is
 *     all zeros, not only when the blob is truly absent";
 *   - the secret sweep is exactly `findSecretValues` (`lib/secrets.mjs`),
 *     called on both the path text and the blob content, plus a literal
 *     match on each `tokenValues` entry and its base64, hex and reversed
 *     forms — not every encoding, and not an entropy analyser;
 *     `lib/secrets.mjs`'s own header states what shapes it knows;
 *   - a changed blob's own `cat-file -s` size is read and checked against
 *     `maxBlobBytes` (default 1 MiB, `1024 * 1024`) BEFORE the blob is ever
 *     read: a blob past the bound is refused `blob-too-large` without
 *     reading or sweeping its content at all, so a whole-blob sweep never
 *     does unbounded work on an oversize blob — see
 *     `test/template/runner-import.test.ts` (absent in a generated rig) ›
 *     "refuses a changed blob past a maxBlobBytes bound, and accepts the
 *     same blob under a larger bound", › "with maxBlobBytes omitted,
 *     refuses a changed blob of exactly 1 MiB + 1 bytes and accepts one of
 *     exactly 1 MiB", and › "refuses a blob past maxBlobBytes before the
 *     secret sweep ever runs, and still catches the same credential shape
 *     once the bound allows it";
 *   - `maxBlobBytes` is validated — only a finite integer of at least 1 is
 *     accepted, so `NaN`, `Infinity`, a negative value, `0`, a non-integer, a
 *     numeric string and `null` are all refused alike, before `mirror` is
 *     ever read — see `test/template/runner-import.test.ts` (absent in a
 *     generated rig) › "refuses an invalid maxBlobBytes before ever touching
 *     the mirror";
 *   - only once a blob is within `maxBlobBytes` is it read, with a
 *     `maxBuffer` sized from its own `cat-file -s`, not a fixed cap — so a
 *     blob the sweep cannot read for any other reason (a corrupted loose
 *     object) is refused rather than silently skipped, never truncated and
 *     swept short: a read past `maxBuffer` throws, and the throw is what the
 *     refusal is built from; this module does not independently re-verify
 *     the size `cat-file -s` reported. `findSecretValues` is called with
 *     `limit` set to the blob's own read length, never its 2 MiB
 *     `DEFAULT_SCAN_LIMIT` default, so a credential shape placed past that
 *     default is still found rather than silently left unswept.
 *
 * Pinned by `test/template/runner-import.test.ts` (absent in a generated
 * rig) › "copies a plain regular file within the size bound", › "refuses a
 * symlink, and never writes the destination", › "refuses a FIFO without
 * hanging", › "refuses a hard-linked file (nlink > 1)", › "refuses a file
 * past the size bound", › "imports a well-formed single-ref bundle whose
 * prerequisite is the base, landing at refs/quarantine/<token>/head", ›
 * "refuses a bundle whose prerequisite is not the base, with no quarantine
 * ref created", › "refuses a rulebook path even when the only allow entry
 * is one isWidening would itself refuse", › "refuses .claude/queue.board
 * even when the allow-list names it exactly", › "hard-refuses a change
 * under .github/ even when scope is **", › "refuses a blob carrying the raw
 * secret value, and never echoes it in the refusal", › "has exactly one
 * parent, the base — not the session head and not a merge", › "is
 * stored at refs/rig/built/<token>, matching the returned sha", › "refuses
 * a bundle carrying a structurally malformed object (duplicate tree
 * entries), with no quarantine ref created", › "hard-refuses a non-ASCII
 * path under .github/ even when scope is ** (git diff --raw quoting, no
 * -z)", › "resolves the two remaining non-ASCII-quoting instances: .husky/
 * hard-refused, .claude/hooks/ rulebook-refused (git diff --raw, no -z)", ›
 * "hard-refuses every case/trailing-dot spelling variant of a hard-refused
 * path, even when the rulebook allow-list would otherwise legitimise it", ›
 * "refuses a blob the secret sweep cannot read, whether the cause is sheer
 * size (oversize blob + swept secret) or outright corruption (unreadable
 * blob, no secret at all)", › "never echoes a swept secret value back in a
 * refusal — importBundle's ref-name reason, and the four path-echoing
 * verifyAttempt reasons", › "refuses an allowed rulebook path that is
 * outside the item scope", › "refuses every U+017F long-s fold variant of a
 * protected path, even though toLowerCase does not fold it (APFS does)", ›
 * "refuses a changed path containing a zero-width joiner, as a
 * portable-filename-grammar violation", › "refuses a path name carrying a
 * secrets.mjs credential shape, not just a swept tokenValues entry, and
 * never echoes it", › "refuses a blob carrying a secrets.mjs credential
 * shape placed past the 2 MiB default scan limit", › "refuses a blob
 * carrying a credential shape even when its abbreviated diff id is all
 * zeros, not only when the blob is truly absent", › "refuses a blob past
 * maxBlobBytes even when its abbreviated diff id is all zeros, not only when
 * the blob is truly absent", › "refuses an invalid maxBlobBytes before ever
 * touching the mirror", and › "refuses an attempt whose changed-entry count
 * exceeds maxChangedEntries, and accepts it at or under the bound".
 */
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withoutGitLocation } from '../git-env.mjs';
import { findSecretValues } from '../lib/secrets.mjs';
import { canonicalRulebookPath, isWidening, stripTrailingDotsAndSpaces } from '../unattended-flag.mjs';
import { minimalChildEnv } from './claude-dispatch.mjs';
import { pathInScope } from './scope.mjs';

/** Paths refused whatever `scope` and `allowRulebook` say. One constant. */
export const HARD_REFUSED_PATHS = Object.freeze([
  '.github/',
  '.husky/',
  '.claude/hooks/dod-checks.json',
  '.rig-session-run/',
  'package.json',
  'scripts/',
]);

/**
 * NFC-normalise, case-fold and strip each component's trailing dots/spaces
 * (`stripTrailingDotsAndSpaces`) — the same folding the rulebook gate
 * (`canonicalRulebookPath`) and `scope.mjs` already apply, so a path that
 * resolves to the same file on a case-insensitive or trailing-dot-folding
 * filesystem (APFS, NTFS) is judged identically to its canonical spelling.
 */
const foldHardRefusedCandidate = (rel) =>
  rel
    .normalize('NFC')
    .split('/')
    .map((component) => stripTrailingDotsAndSpaces(component).toLowerCase())
    .join('/');

const FOLDED_HARD_REFUSED_PATHS = HARD_REFUSED_PATHS.map(foldHardRefusedCandidate);

const isHardRefusedPath = (rel) => {
  const folded = foldHardRefusedCandidate(rel);
  return FOLDED_HARD_REFUSED_PATHS.some((entry) =>
    entry.endsWith('/') ? folded.startsWith(entry) : folded === entry,
  );
};

/** The POSIX portable filename character set, one component at a time. */
const PORTABLE_COMPONENT = /^[A-Za-z0-9._-]+$/;

/**
 * Whether every `/`-separated component of a changed path is non-empty, is
 * neither `.` nor `..`, and matches the POSIX portable filename character
 * set. Refused ahead of `scope` (but behind the hard-refused and rulebook
 * checks, which name their own, more specific codes first), rather than
 * chasing each Unicode case-fold special case individually: any byte outside
 * `[A-Za-z0-9._-]` is refused, whatever it is — see
 * `test/template/runner-import.test.ts` (absent in a generated rig) ›
 * "refuses every U+017F long-s fold variant of a protected path, even though
 * toLowerCase does not fold it (APFS does)" and › "refuses a changed path
 * containing a zero-width joiner, as a portable-filename-grammar violation".
 */
const isPortablePath = (rel) =>
  rel
    .split('/')
    .every((component) => component !== '.' && component !== '..' && PORTABLE_COMPONENT.test(component));

const gitEnv = () => ({
  ...withoutGitLocation(minimalChildEnv()),
  GIT_NO_REPLACE_OBJECTS: '1',
});

/**
 * @param {string} src
 * @param {string} dest
 * @param {{ maxBytes: number }} options
 * @returns {Promise<undefined | { refused: string, reason: string }>}
 */
export async function copyBundleOut(src, dest, { maxBytes }) {
  let handle;
  try {
    handle = await open(src, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    return {
      refused: 'not-regular-file',
      reason: `cannot open ${src} without following a symlink: ${error?.code ?? error?.message ?? 'open failed'}`,
    };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1) {
      return { refused: 'not-regular-file', reason: 'source is not a plain, singly-linked regular file' };
    }
    if (info.size > maxBytes) {
      return { refused: 'oversize', reason: `source exceeds the ${maxBytes}-byte bound` };
    }
    const data = await handle.readFile();
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, data);
    return undefined;
  } finally {
    await handle.close();
  }
}

/** The bundle's own text header, parsed without trusting `git bundle verify` alone. */
async function readBundleHeader(bundlePath) {
  const CAP = 64 * 1024;
  const handle = await open(bundlePath, fsConstants.O_RDONLY);
  let buffer;
  try {
    buffer = Buffer.alloc(CAP);
    const { bytesRead } = await handle.read(buffer, 0, CAP, 0);
    buffer = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  const separator = buffer.indexOf('\n\n');
  if (separator === -1) return null;
  const lines = buffer.subarray(0, separator).toString('utf8').split('\n');
  if (lines.length === 0 || !lines[0].startsWith('#')) return null;

  const prerequisites = [];
  const refs = [];
  for (const line of lines.slice(1)) {
    if (line === '') continue;
    if (line.startsWith('-')) {
      const match = /^-([0-9a-f]{40,64})/.exec(line);
      if (!match) return null;
      prerequisites.push(match[1]);
      continue;
    }
    const match = /^([0-9a-f]{40,64}) (.+)$/.exec(line);
    if (!match) return null;
    refs.push({ sha: match[1], name: match[2] });
  }
  return { prerequisites, refs };
}

/**
 * @param {{ mirror: string, bundle: string, base: string, token: string }} args
 * @returns {Promise<string | { refused: 'bundle-invalid', reason: string }>}
 */
export async function importBundle({ mirror, bundle, base, token }) {
  const header = await readBundleHeader(bundle);
  if (header === null) {
    return { refused: 'bundle-invalid', reason: 'the bundle header could not be parsed' };
  }
  if (header.refs.length !== 1) {
    return { refused: 'bundle-invalid', reason: 'the bundle must name exactly one ref' };
  }
  const [ref] = header.refs;
  if (ref.name !== 'HEAD' && !ref.name.startsWith('refs/heads/')) {
    return { refused: 'bundle-invalid', reason: 'the bundle ref is neither HEAD nor under refs/heads/' };
  }
  if (header.prerequisites.length !== 1 || header.prerequisites[0] !== base) {
    return { refused: 'bundle-invalid', reason: 'the bundle prerequisite does not match the expected base' };
  }

  const env = gitEnv();
  const resolvedBundle = path.resolve(bundle);

  // Defence-in-depth, never the only gate (this file's own header): a
  // satisfiable-but-wrong prerequisite, or a truncated pack past the header,
  // both pass `bundle verify` — the header checks above and the fsck'd fetch
  // below are what actually decide this.
  try {
    execFileSync('git', ['-C', mirror, 'bundle', 'verify', resolvedBundle], {
      encoding: 'utf8',
      env: env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return { refused: 'bundle-invalid', reason: 'the bundle failed verification against the mirror' };
  }

  const target = `refs/quarantine/${token}/head`;
  const fetchArgs = [
    '-C',
    mirror,
    '-c',
    'fetch.fsckObjects=true',
    'fetch',
    '--no-tags',
    '--quiet',
    resolvedBundle,
    `${ref.name}:${target}`,
  ];
  try {
    execFileSync('git', fetchArgs, { encoding: 'utf8', env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    // Fixed phrase only: the argv above carries the session's own ref name,
    // and git's stderr is session-influenced text too, so neither reaches
    // the reason (this file's header; a session could otherwise smuggle a
    // swept secret value out through the ref it names).
    return { refused: 'bundle-invalid', reason: 'importing the bundle into the mirror failed' };
  }
  return execFileSync('git', ['-C', mirror, 'rev-parse', target], { encoding: 'utf8', env }).trim();
}

/**
 * `git diff --raw --no-renames -z` output, NUL-split rather than parsed from
 * the default tab/newline form. Without `-z`, git C-quotes a path carrying a
 * non-ASCII byte (`core.quotepath`), and a quoted string never matches a
 * `startsWith('.github/')`-style check or `canonicalRulebookPath` at all —
 * `-z` never quotes, so every check below sees the raw path.
 *
 * With `--no-renames`, each record is exactly two NUL-terminated fields: the
 * `:oldmode newmode oldsha newsha status` line (no score, since a rename/copy
 * status never appears without `-M`/`-C`), then the path.
 */
function parseRawDiffZ(output) {
  const tokens = output.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i].slice(1).trim().split(/\s+/);
    const [oldMode, newMode, oldSha, newSha, status] = meta;
    entries.push({ oldMode, newMode, oldSha, newSha, status, path: tokens[i + 1] });
  }
  return entries;
}

/**
 * Whether `value` is NOT a finite integer of at least 1. `Number.isInteger`
 * is false for `NaN`, `Infinity`, a non-integer, and any non-number (a
 * string, `null`), so this one check rejects every invalid shape without a
 * separate `typeof` test — see `test/template/runner-import.test.ts`
 * (absent in a generated rig) › "refuses an invalid maxBlobBytes before
 * ever touching the mirror".
 */
const isInvalidPositiveInteger = (value) => !(Number.isInteger(value) && value >= 1);

/** Every literal form a swept secret value is checked against. */
function sweepVariants(tokenValues) {
  const variants = [];
  for (const raw of Array.isArray(tokenValues) ? tokenValues : []) {
    if (typeof raw !== 'string' || raw === '') continue;
    variants.push(raw);
    variants.push(Buffer.from(raw, 'utf8').toString('base64'));
    variants.push(Buffer.from(raw, 'utf8').toString('hex'));
    variants.push(raw.split('').reverse().join(''));
  }
  return variants;
}

/**
 * @param {{ mirror: string, base: string, head: string, scope: unknown,
 *   allowRulebook: string[], tokenValues: string[], maxBlobBytes?: number,
 *   maxChangedEntries?: number }} args
 * @returns {Promise<{ ok: true } | { refused: string, reason: string }>}
 */
export async function verifyAttempt({
  mirror,
  base,
  head,
  scope,
  allowRulebook,
  tokenValues,
  maxBlobBytes = 1024 * 1024,
  maxChangedEntries = 2000,
}) {
  // Validated before any git call, including the mirror-touching history
  // checks below — see `test/template/runner-import.test.ts` (absent in a
  // generated rig) › "refuses an invalid maxBlobBytes before ever touching
  // the mirror".
  if (isInvalidPositiveInteger(maxBlobBytes)) {
    return {
      refused: 'invalid-max-blob-bytes',
      reason: 'maxBlobBytes must be a finite integer of at least 1',
    };
  }
  if (isInvalidPositiveInteger(maxChangedEntries)) {
    return {
      refused: 'invalid-max-changed-entries',
      reason: 'maxChangedEntries must be a finite integer of at least 1',
    };
  }

  const env = gitEnv();
  const git = (args) => execFileSync('git', ['-C', mirror, ...args], { encoding: 'utf8', env });

  // DECISION (this file's header, and the test's own header): no code is
  // pinned upstream for either history refusal, so `no-change` and
  // `history-not-linear` are named here.
  if (head === base) {
    return { refused: 'no-change', reason: 'head equals base; there is no change to verify' };
  }

  let mergeCount;
  try {
    mergeCount = git(['rev-list', '--merges', '--count', `${base}..${head}`]).trim();
  } catch {
    return { refused: 'history-not-linear', reason: 'could not walk history between base and head' };
  }
  if (mergeCount !== '0') {
    return { refused: 'history-not-linear', reason: 'history between base and head contains a merge commit' };
  }
  try {
    git(['merge-base', '--is-ancestor', base, head]);
  } catch {
    return { refused: 'history-not-linear', reason: 'base is not an ancestor of head' };
  }

  let rawDiff;
  try {
    rawDiff = git(['diff', '--raw', '--no-renames', '--no-abbrev', '-z', base, head]);
  } catch {
    return { refused: 'history-not-linear', reason: 'could not diff base and head' };
  }
  const entries = rawDiff === '' ? [] : parseRawDiffZ(rawDiff);

  // Refused above the configured bound, accepted at or under it — see
  // `test/template/runner-import.test.ts` (absent in a generated rig) ›
  // "refuses an attempt whose changed-entry count exceeds maxChangedEntries,
  // and accepts it at or under the bound".
  if (entries.length > maxChangedEntries) {
    return {
      refused: 'too-many-changes',
      reason: 'the attempt changes more entries than the configured bound',
    };
  }

  for (const entry of entries) {
    if (isHardRefusedPath(entry.path)) {
      return { refused: 'hard-refused-path', reason: 'a changed path is refused regardless of scope' };
    }
  }

  for (const entry of entries) {
    if (entry.newMode === '120000' || entry.newMode === '160000') {
      return { refused: 'diff-out-of-scope', reason: 'a new symlink or gitlink is never in scope' };
    }
  }

  for (const entry of entries) {
    const canonical = canonicalRulebookPath(entry.path);
    if (canonical !== undefined) {
      if (canonical === '.claude/queue.board') {
        return {
          refused: 'diff-out-of-scope',
          reason: '.claude/queue.board is refused even when the allow-list names it',
        };
      }
      const legitimate = (Array.isArray(allowRulebook) ? allowRulebook : []).filter(
        (entryAllow) => !isWidening(entryAllow),
      );
      const allowed = legitimate.some(
        (entryAllow) => canonical === entryAllow || canonical.startsWith(entryAllow),
      );
      if (!allowed) {
        return { refused: 'diff-out-of-scope', reason: 'a rulebook path has no covering allow entry' };
      }
      // A legitimising allow entry exempts a rulebook path from the
      // RULEBOOK gate only — it still has to pass the portable-filename
      // grammar and `scope` below like any other path, so this falls
      // through rather than `continue`s.
    }
    if (!isPortablePath(entry.path)) {
      return {
        refused: 'path-not-portable',
        reason: 'a changed path name is not a portable POSIX filename',
      };
    }
    if (!pathInScope(scope, entry.path)) {
      return { refused: 'diff-out-of-scope', reason: 'a changed path is outside the item scope' };
    }
  }

  const variants = sweepVariants(tokenValues);
  for (const entry of entries) {
    if (findSecretValues(entry.path).length > 0) {
      return {
        refused: 'secret-in-diff',
        reason: 'a changed path name carries a recognised credential shape',
      };
    }
    if (variants.some((value) => entry.path.includes(value))) {
      return { refused: 'secret-in-diff', reason: 'a changed path name carries a swept secret value' };
    }
  }

  const sweptClean = new Set();
  for (const entry of entries) {
    // "No new blob" is decided from the entry's own status/mode, never from
    // `entry.newSha`'s characters — see `test/template/runner-import.test.ts`
    // (absent in a generated rig) › "refuses a blob carrying a credential
    // shape even when its abbreviated diff id is all zeros, not only when
    // the blob is truly absent" and › "refuses a blob past maxBlobBytes even
    // when its abbreviated diff id is all zeros, not only when the blob is
    // truly absent".
    if (entry.status === 'D' || entry.newMode === '000000') continue;
    if (sweptClean.has(entry.newSha)) continue;

    let size;
    try {
      const sizeOutput = git(['cat-file', '-s', entry.newSha]).trim();
      size = Number.parseInt(sizeOutput, 10);
      if (!Number.isInteger(size) || size < 0) {
        throw new Error('cat-file -s did not report a usable size');
      }
    } catch {
      return {
        refused: 'secret-in-diff',
        reason: 'a changed blob could not be read for the secret sweep',
      };
    }
    // The size bound is enforced from the blob's own declared size, BEFORE
    // the blob is ever read — a changed blob past `maxBlobBytes` (default
    // 1 MiB) is refused `blob-too-large` without reading or sweeping its
    // content, so a whole-blob sweep never does unbounded work on an
    // oversize blob.
    if (size > maxBlobBytes) {
      return {
        refused: 'blob-too-large',
        reason: 'a changed blob exceeds the configured size bound',
      };
    }
    let blob;
    try {
      // Sized from the blob's own declared size, never Node's 1 MiB default
      // `maxBuffer` — a blob this sweep cannot read, for any reason (a
      // corrupted loose object; size is already bounded above), must be
      // refused, never silently skipped past both the credential-shape and
      // the swept-value check below.
      blob = execFileSync('git', ['-C', mirror, 'cat-file', '-p', entry.newSha], {
        encoding: 'utf8',
        env: env,
        maxBuffer: size + 1024,
      });
    } catch {
      return {
        refused: 'secret-in-diff',
        reason: 'a changed blob could not be read for the secret sweep',
      };
    }
    // `limit` is the blob's own length, never `findSecretValues`'s 2 MiB
    // `DEFAULT_SCAN_LIMIT` default — a shape placed past that default must
    // still be found, not silently left unswept.
    if (findSecretValues(blob, { limit: blob.length }).length > 0) {
      return {
        refused: 'secret-in-diff',
        reason: 'a changed blob carries a recognised credential shape',
      };
    }
    if (variants.some((value) => blob.includes(value))) {
      return { refused: 'secret-in-diff', reason: 'a changed blob carries a swept secret value' };
    }
    sweptClean.add(entry.newSha);
  }

  return { ok: true };
}

/**
 * @param {{ mirror: string, base: string, head: string, message: string,
 *   committer: { name: string, email: string }, token: string }} args
 * @returns {Promise<string>}
 */
export async function buildCommit({ mirror, base, head, message, committer, token }) {
  const baseEnv = gitEnv();
  const tree = execFileSync('git', ['-C', mirror, 'rev-parse', `${head}^{tree}`], {
    encoding: 'utf8',
    env: baseEnv,
  }).trim();
  const commitEnv = {
    ...baseEnv,
    GIT_AUTHOR_NAME: committer.name,
    GIT_AUTHOR_EMAIL: committer.email,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
  };
  const built = execFileSync('git', ['-C', mirror, 'commit-tree', tree, '-p', base, '-m', message], {
    encoding: 'utf8',
    env: commitEnv,
  }).trim();
  execFileSync('git', ['-C', mirror, 'update-ref', `refs/rig/built/${token}`, built], {
    encoding: 'utf8',
    env: baseEnv,
  });
  return built;
}
