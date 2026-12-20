/**
 * RP-619 P7 — the host-side check between an attempt's pushed branch and the
 * item it was dispatched for: is the `base..head` diff inside the item's
 * declared scope, free of anything `lib/secrets.mjs` or the dispatch token
 * recognise as a credential, and within the two configured bounds. Ported
 * from `verifyAttempt` (research commit d9e7f585, `runner/import.mjs`), with
 * the owner's RP-619 c25930 ruling (b) dropping the six hard-refused paths,
 * the POSIX-portable filename grammar, and both history refusals
 * (`no-change`, `history-not-linear`). `importBundle` and `buildCommit` are a
 * different module entirely and are not ported here either. The ported
 * module's own `allowRulebook`/rulebook-path legitimisation stayed dropped
 * until RP-685 below reintroduced a narrower version of it — a per-ITEM
 * `allow` list, never the ported module's own single top-level one.
 *
 * `gitDir` is the directory `git -C <gitDir>` reads the diff and every blob
 * from — a PLAIN repository (the main checkout's own git dir, per the plan's
 * own line: "Run it against the main checkout's git dir instead of the
 * mirror"), never a mirror or a bundle.
 *
 * `verifyAttemptDiff({ gitDir, base, head, scope, tokenValues, maxBlobBytes,
 * maxChangedEntries, allow })` first validates `maxBlobBytes` — it must be a finite
 * integer of at least 1, or the call is refused `invalid-max-blob-bytes`
 * before `gitDir` is ever touched. It then reads the raw diff between `base`
 * and `head` (`--no-renames --no-abbrev -z`, see `parseRawDiffZ` below for
 * why), checks the changed-entry count against `maxChangedEntries` (refused
 * `too-many-changes` above the bound, accepted at or under it), then for
 * every changed entry: `pathInScope` (`runner/scope.mjs`, RP-619 P6) against
 * `scope` — refused `diff-out-of-scope` — and a `findSecretValues` /
 * swept-`tokenValues` check against the path name itself, refused
 * `secret-in-diff`. Only once every entry's path has cleared scope does it
 * sweep each changed blob's content: a changed blob's own `cat-file -s` size
 * is checked against `maxBlobBytes` (default 1 MiB, `1024 * 1024`) BEFORE
 * the blob is ever read — a blob past the bound is refused `blob-too-large`
 * without reading or sweeping its content at all — and only once a blob is
 * within bound is it read, with a `maxBuffer` sized from its own
 * `cat-file -s`, never a fixed cap, so a blob the sweep cannot read for any
 * other reason (a corrupted loose object) is refused rather than silently
 * skipped. `findSecretValues` is called with `limit` set to the blob's own
 * read length, never its 2 MiB `DEFAULT_SCAN_LIMIT` default, so a credential
 * shape placed past that default is still found. Every refusal `reason` in
 * this function is a fixed phrase — never the path or the blob content — so
 * no refusal can echo what it refused.
 *
 * A changed entry with a symlink or gitlink as its new mode is refused
 * `diff-out-of-scope` before any blob is read — and, since RP-685 round 1
 * below, before any other per-entry check runs on it, rulebook or not.
 * Deletions have new mode `000000` and still go through the path scope and
 * secret checks.
 *
 * RP-685 — the per-item rulebook allow list. `allow` (default `[]`) is the
 * item's own `items[<key>].allow` list (`runner/config.mjs`, validated
 * there — the shape and the five allow-eligible families). Once every
 * entry has cleared the symlink/gitlink refusal above, each entry's path is
 * checked against `isRulebookPath` (`unattended-flag.mjs`, the one source
 * for "is this path part of the rulebook"): a rulebook path must equal,
 * exactly, an entry of `allow`, or the whole attempt is refused
 * `rulebook-outside-allow` — see `test/template/runner-verify.test.ts`
 * (absent in a generated rig), the "RP-685 — verifyAttemptDiff: the per-item
 * rulebook allow list" describe block: › "refuses a changed rulebook path
 * that is off the item's allow list, even though it is outside scope
 * entirely", › "accepts a changed rulebook path that is exactly on the
 * item's allow list, even though it is outside scope entirely", and ›
 * "refuses any changed rulebook path for an item with no allow list at all".
 * A rulebook path's exemption is from `scope`
 * ONLY — checked instead of `scope`, never in addition to it, so a rulebook
 * path is never incidentally "in scope" and a non-rulebook path is never
 * judged against `allow` — it is never an exemption from the symlink/gitlink
 * refusal or the secret sweep further below, both of which still run on a
 * rulebook path exactly as on any other, see
 * `test/template/runner-verify.test.ts` (absent in a generated rig), the
 * "RP-685 round 2 — verifyAttemptDiff: the secret sweep still runs on an
 * allow-listed rulebook path" describe block: › "refuses an allow-listed
 * rule file whose new content carries a credential value, with the same
 * blob-sweep reason an ordinary file would get" and › "refuses an
 * allow-listed rulebook path whose own name carries a secrets.mjs credential
 * shape, proving the path-name sweep is not skipped for a rulebook path
 * either". RP-685 round 1 fixed the original
 * gap, where the rulebook loop's own `continue` inside the scope loop also
 * skipped that scope loop's symlink/gitlink check for a rulebook path — see
 * `test/template/runner-verify.test.ts` (absent in a generated rig), the
 * "RP-685 round 1 — verifyAttemptDiff: a symlink or gitlink at an
 * allow-listed rulebook path" describe block: ›
 * "refuses an existing allow-listed rule file type-changed to a symlink", ›
 * "refuses a new symlink written at an allow-listed CLAUDE.md", and ›
 * "refuses a gitlink written at an allow-listed AGENTS.md". A non-rulebook
 * path is unaffected and goes through the existing scope/secret checks
 * exactly as before.
 *
 * Limits, ported from `verifyAttempt` and still true here:
 *   - the diff is read with `--no-renames`, so a moved file is seen as a
 *     delete and an add;
 *   - the diff is read with `-z`, so a path is never C-quoted
 *     (`core.quotepath`);
 *   - the diff is read with `--no-abbrev`, so "no new blob to sweep" is
 *     decided from the entry's own `status`/`newMode` alone, never from
 *     whether `entry.newSha` happens to look like all zeros — see
 *     `test/template/runner-verify.test.ts` (absent in a generated rig) ›
 *     "refuses a blob carrying a credential shape even when its abbreviated
 *     diff id is all zeros, not only when the blob is truly absent" and ›
 *     "refuses a blob past maxBlobBytes even when its abbreviated diff id is
 *     all zeros, not only when the blob is truly absent";
 *   - the secret sweep is exactly `findSecretValues` (`lib/secrets.mjs`),
 *     called on both the path text and the blob content, plus a literal
 *     match on each `tokenValues` entry and its base64, hex and reversed
 *     forms — not every encoding, and not an entropy analyser;
 *     `lib/secrets.mjs`'s own header states what shapes it knows;
 *   - `maxBlobBytes` is validated — only a finite integer of at least 1 is
 *     accepted, so `NaN`, `Infinity`, a negative value, `0`, a non-integer, a
 *     numeric string and `null` are all refused alike, before `gitDir` is
 *     ever read — see `test/template/runner-verify.test.ts` (absent in a
 *     generated rig) › "refuses an invalid maxBlobBytes before ever touching
 *     the git directory";
 *   - every git spawn runs with `GIT_NO_REPLACE_OBJECTS=1` on top of the
 *     sanitised environment (`withoutGitLocation`, `git-env.mjs`), so a
 *     `refs/replace` object planted for a changed blob's sha cannot mask a
 *     credential from the sweep;
 *   - `isRulebookPath`'s own classification (`unattended-flag.mjs`) compares
 *     case-folded ASCII and a stripped trailing run of dots/spaces only — it
 *     does not fold any character a filesystem's own case-insensitive
 *     comparison folds beyond simple ASCII case. A filesystem that folds
 *     further (APFS folds U+017F LATIN SMALL LETTER LONG S to `s`) can make a
 *     diff path this classification does NOT read as a rulebook path resolve,
 *     on disk, to a file that actually is one. That needs a deliberately
 *     crafted path and is not caught here — see
 *     `test/template/unattended-flag.test.ts` (absent in a generated rig) ›
 *     "is false for a "skills" path spelled with U+017F in place of the first
 *     "s", while the plain spelling is true" for `isRulebookPath` itself, and
 *     this file's own `test/template/runner-verify.test.ts` (absent in a
 *     generated rig) › "refuses a changed path spelled with U+017F (LATIN
 *     SMALL LETTER LONG S) in "skills" by scope alone, never
 *     rulebook-outside-allow" for the behaviour this limit produces;
 *   - the raw diff is read with `--ignore-submodules=none`, so a repository
 *     configuring `diff.ignoreSubmodules` (any value other than the git
 *     default) cannot make a new gitlink entry vanish from the diff entirely
 *     and so skip the symlink/gitlink refusal above — see
 *     `test/template/runner-verify.test.ts` (absent in a generated rig) ›
 *     "still refuses a new gitlink even when the gitDir repository sets
 *     diff.ignoreSubmodules=all".
 */
import { execFileSync } from 'node:child_process';
import { withoutGitLocation } from '../git-env.mjs';
import { findSecretValues } from '../lib/secrets.mjs';
import { isRulebookPath } from '../unattended-flag.mjs';
import { pathInScope } from './scope.mjs';

const gitEnv = () => ({
  ...withoutGitLocation(process.env),
  GIT_NO_REPLACE_OBJECTS: '1',
});

/**
 * `git diff --raw --no-renames --no-abbrev -z` output, NUL-split rather than
 * parsed from the default tab/newline form. Without `-z`, git C-quotes a
 * path carrying a non-ASCII byte (`core.quotepath`), and a quoted string
 * never matches a plain path comparison — `-z` never quotes, so every check
 * below sees the raw path.
 *
 * With `--no-renames`, each record is exactly two NUL-terminated fields: the
 * `:oldmode newmode oldsha newsha status` line (no score, since a
 * rename/copy status never appears without `-M`/`-C`), then the path.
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
 * separate `typeof` test.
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
 * @param {{ gitDir: string, base: string, head: string, scope: unknown,
 *   tokenValues: string[], maxBlobBytes?: number, maxChangedEntries?: number,
 *   allow?: string[] }} args
 * @returns {Promise<{ ok: true } | { refused: string, reason: string }>}
 */
export async function verifyAttemptDiff({
  gitDir,
  base,
  head,
  scope,
  tokenValues,
  maxBlobBytes = 1024 * 1024,
  maxChangedEntries = 2000,
  allow = [],
}) {
  // Validated before any git call — see
  // `test/template/runner-verify.test.ts` (absent in a generated rig) ›
  // "refuses an invalid maxBlobBytes before ever touching the git directory".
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
  const git = (args) => execFileSync('git', ['-C', gitDir, ...args], { encoding: 'utf8', env });

  let rawDiff;
  try {
    rawDiff = git([
      'diff',
      '--raw',
      '--no-renames',
      '--no-abbrev',
      '-z',
      '--ignore-submodules=none',
      base,
      head,
    ]);
  } catch {
    // Fixed phrase only, per this file's own header: never the git argv or
    // stderr, either of which could carry session-influenced text.
    return { refused: 'diff-out-of-scope', reason: 'could not diff base and head' };
  }
  const entries = rawDiff === '' ? [] : parseRawDiffZ(rawDiff);

  // Refused above the configured bound, accepted at or under it — see
  // `test/template/runner-verify.test.ts` (absent in a generated rig) ›
  // "refuses an attempt whose changed-entry count exceeds maxChangedEntries,
  // and accepts it at or under the bound".
  if (entries.length > maxChangedEntries) {
    return {
      refused: 'too-many-changes',
      reason: 'the attempt changes more entries than the configured bound',
    };
  }

  // RP-685 round 1 — the symlink/gitlink refusal runs first, for every
  // entry, rulebook or not: a rulebook path's exemption below is from
  // `scope` only, never from this check — see `test/template/runner-verify.test.ts`
  // (absent in a generated rig), the "RP-685 round 1 — verifyAttemptDiff: a
  // symlink or gitlink at an allow-listed rulebook path" describe block.
  for (const entry of entries) {
    if (entry.newMode === '120000' || entry.newMode === '160000') {
      return { refused: 'diff-out-of-scope', reason: 'a new symlink or gitlink is never in scope' };
    }
  }

  // RP-685: a rulebook path is checked against `allow` INSTEAD of `scope`,
  // never in addition to it — see `test/template/runner-verify.test.ts`
  // (absent in a generated rig), the "the per-item rulebook allow list"
  // describe block. A non-rulebook path is unaffected and falls through to
  // the scope check below exactly as before.
  const allowList = Array.isArray(allow) ? allow : [];
  for (const entry of entries) {
    if (isRulebookPath(entry.path)) {
      if (!allowList.includes(entry.path)) {
        return {
          refused: 'rulebook-outside-allow',
          reason: "a changed rulebook path is not on the item's allow list",
        };
      }
      if (entry.status === 'D' || entry.newMode === '000000') {
        return { refused: 'rulebook-deleted', reason: 'an allow-listed rulebook path was deleted' };
      }
      if (entry.newMode !== '100644') {
        return {
          refused: 'rulebook-unexpected-mode',
          reason: 'an allow-listed rulebook path was pushed with an unexpected file mode',
        };
      }
    }
  }

  // Scope is checked for every entry before the secret sweep below runs on
  // any of them — see `test/template/runner-verify.test.ts` (absent in a
  // generated rig) › "refuses a path outside the item scope without echoing
  // the path name": an out-of-scope path named after a secret is refused
  // `diff-out-of-scope`, not `secret-in-diff`, so the refusal never has to
  // weigh which check "wins" on the same path.
  for (const entry of entries) {
    if (isRulebookPath(entry.path)) continue;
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
    // `entry.newSha`'s characters — see
    // `test/template/runner-verify.test.ts` (absent in a generated rig) ›
    // "refuses a blob carrying a credential shape even when its abbreviated
    // diff id is all zeros, not only when the blob is truly absent" and ›
    // "refuses a blob past maxBlobBytes even when its abbreviated diff id is
    // all zeros, not only when the blob is truly absent".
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
      // `maxBuffer` — a blob this sweep cannot read, for any other reason (a
      // corrupted loose object), must be refused, never silently skipped.
      blob = execFileSync('git', ['-C', gitDir, 'cat-file', '-p', entry.newSha], {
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
