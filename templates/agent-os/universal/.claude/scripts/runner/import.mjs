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
 * prerequisite). It accepts only a bundle naming exactly one ref, spelled
 * `HEAD` or under `refs/heads/`, whose one prerequisite is exactly `base`,
 * and lands it at `refs/quarantine/<token>/head` with a plain `git fetch`
 * from the bundle file — never writing any other ref, including a tag or
 * `refs/replace/*`, both of which the header check alone refuses by
 * namespace.
 *
 * `verifyAttempt({ mirror, base, head, scope, allowRulebook, tokenValues })`
 * checks, in order: history shape (two codes this file names itself, since
 * neither the plan nor the design note does — `no-change` for `head ===
 * base`, `history-not-linear` for a merge commit or a base that is not an
 * ancestor); the four hard-refused paths (`.github/`, `.husky/`,
 * `.claude/hooks/dod-checks.json`, `.rig-session-run/`), refused whatever
 * the scope or the rulebook allow-list say; a new symlink or gitlink mode,
 * refused regardless of scope; a rulebook path, legitimised only by a
 * non-widening `allowRulebook` entry (`isWidening`, `unattended-flag.mjs`)
 * that is itself the path's own prefix — with `.claude/queue.board` refused
 * even then, the same carve-out `guard-rulebook.mjs` enforces for a live
 * edit; an ordinary path against `scope` (`pathInScope`, `scope.mjs`); and a
 * blob or path name carrying a `secrets.mjs` credential shape or a swept
 * `tokenValues` entry in its raw, base64, hex or reversed form. A refusal's
 * `reason` is always built from the path or a fixed phrase, never from the
 * blob content or a swept value, so no refusal can echo what it refused.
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
 *   - `git diff --raw` quotes a path carrying a tab, a newline or other
 *     unusual bytes (`core.quotepath`); this parser splits on a literal
 *     tab and does not unquote one;
 *   - the secret sweep is exactly `findSecretValues` (`lib/secrets.mjs`)
 *     plus a literal match on each `tokenValues` entry and its base64, hex
 *     and reversed forms — not every encoding, and not an entropy
 *     analyser; `lib/secrets.mjs`'s own header states what shapes it knows.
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
 * parent, the base — not the session head and not a merge", and › "is
 * stored at refs/rig/built/<token>, matching the returned sha".
 */
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withoutGitLocation } from '../git-env.mjs';
import { findSecretValues } from '../lib/secrets.mjs';
import { canonicalRulebookPath, isWidening } from '../unattended-flag.mjs';
import { minimalChildEnv } from './claude-dispatch.mjs';
import { pathInScope } from './scope.mjs';

/** Paths refused whatever `scope` and `allowRulebook` say. One constant. */
export const HARD_REFUSED_PATHS = Object.freeze([
  '.github/',
  '.husky/',
  '.claude/hooks/dod-checks.json',
  '.rig-session-run/',
]);

const isHardRefusedPath = (rel) =>
  HARD_REFUSED_PATHS.some((entry) => (entry.endsWith('/') ? rel.startsWith(entry) : rel === entry));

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

  const target = `refs/quarantine/${token}/head`;
  const env = gitEnv();
  try {
    execFileSync(
      'git',
      ['-C', mirror, 'fetch', '--no-tags', '--quiet', path.resolve(bundle), `${ref.name}:${target}`],
      { encoding: 'utf8', env },
    );
  } catch (error) {
    return {
      refused: 'bundle-invalid',
      reason: `importing the bundle failed: ${error?.message ?? 'git fetch failed'}`,
    };
  }
  return execFileSync('git', ['-C', mirror, 'rev-parse', target], { encoding: 'utf8', env }).trim();
}

/** One raw `git diff --raw` line, as `{ oldMode, newMode, oldSha, newSha, status, path }`. */
function parseRawDiffLine(line) {
  const tab = line.indexOf('\t');
  const meta = line.slice(0, tab).slice(1).trim().split(/\s+/);
  const [oldMode, newMode, oldSha, newSha, status] = meta;
  const paths = line.slice(tab + 1).split('\t');
  return { oldMode, newMode, oldSha, newSha, status, path: paths[paths.length - 1] };
}

const ZERO_SHA = /^0+$/;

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
 *   allowRulebook: string[], tokenValues: string[] }} args
 * @returns {Promise<{ ok: true } | { refused: string, reason: string }>}
 */
export async function verifyAttempt({ mirror, base, head, scope, allowRulebook, tokenValues }) {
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
    rawDiff = git(['diff', '--raw', '--no-renames', base, head]).trim();
  } catch {
    return { refused: 'history-not-linear', reason: 'could not diff base and head' };
  }
  const entries = rawDiff === '' ? [] : rawDiff.split('\n').map(parseRawDiffLine);

  for (const entry of entries) {
    if (isHardRefusedPath(entry.path)) {
      return { refused: 'hard-refused-path', reason: `${entry.path} is refused regardless of scope` };
    }
  }

  for (const entry of entries) {
    if (entry.newMode === '120000' || entry.newMode === '160000') {
      return {
        refused: 'diff-out-of-scope',
        reason: `${entry.path} is a new symlink or gitlink, never in scope`,
      };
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
        return {
          refused: 'diff-out-of-scope',
          reason: `${canonical} is a rulebook path with no covering allow entry`,
        };
      }
      continue;
    }
    if (!pathInScope(scope, entry.path)) {
      return { refused: 'diff-out-of-scope', reason: `${entry.path} is outside the item scope` };
    }
  }

  const variants = sweepVariants(tokenValues);
  for (const entry of entries) {
    if (variants.some((value) => entry.path.includes(value))) {
      return { refused: 'secret-in-diff', reason: 'a changed path name carries a swept secret value' };
    }
  }

  for (const entry of entries) {
    if (ZERO_SHA.test(entry.newSha)) continue;
    let blob;
    try {
      blob = git(['cat-file', '-p', entry.newSha]);
    } catch {
      continue;
    }
    if (findSecretValues(blob).length > 0) {
      return { refused: 'secret-in-diff', reason: `${entry.path} carries a recognised credential shape` };
    }
    if (variants.some((value) => blob.includes(value))) {
      return { refused: 'secret-in-diff', reason: `${entry.path} carries a swept secret value` };
    }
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
