/**
 * The environment a child `git` should run with — one implementation, imported.
 * All upstream test pointers in this script name the generator suite, absent in a generated rig.
 *
 * 🔴 **Why this is not inlined at each call site.** A process started under a
 * git hook inherits `GIT_DIR` and `GIT_INDEX_FILE`, and any child then answers
 * confidently about a repository its caller is not in — `rev-parse` comparing
 * another repo's refs, `fetch` writing into it. This repository has the scar:
 * NOTES.md's `GIT_DIR` incident, 19 junk commits across two branches.
 *
 * ⚠ **Both forms occur, and assuming either one is how this gets skipped.**
 * Measured on git 2.47.1: a hook in the main checkout exports
 * `GIT_INDEX_FILE=.git/index` — relative, so a child that changes directory
 * resolves it against the wrong root. A hook in a **linked worktree** exports
 * an absolute `GIT_DIR=/…/.git/worktrees/<name>`, which redirects the child
 * **whatever its `cwd` is**. So "my child runs in the same directory" is not a
 * reason to skip sanitising, and the worktree case — the one the queue seam
 * exists for — is precisely the absolute one.
 *
 * 🔴 **The list is explicit, and a `GIT_*` prefix sweep is the wrong shape.**
 * Only repository *location* is stripped. `GIT_SSH_COMMAND`, `GIT_ASKPASS` and
 * `GIT_TERMINAL_PROMPT` are the caller's environment and none of our business,
 * and `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_COUNT` are how containers and CI inject
 * `safe.directory` for a checkout owned by another uid — sweep those away and
 * git exits 128 on *dubious ownership*, which a caller that falls back quietly
 * turns straight back into the bug it was guarding against.
 *
 * ⚠ **Limit, stated because it bounds what this buys you:** sanitising here
 * protects only the spawns that call it. A call site that forgets is
 * unprotected and nothing in this module can detect that —
 * `test/template/git-env.test.ts` sweeps for exactly that, and a new git spawn
 * belongs on its list the day it is written.
 */

export const GIT_LOCATION_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]);

export const withoutGitLocation = (env = process.env) => {
  const sanitised = { ...env };
  for (const key of GIT_LOCATION_VARS) delete sanitised[key];
  return sanitised;
};

// The one timeout every `git` child `duplicate-work.mjs` and
// `queue/checkout.mjs` spawn is given — the same shape `lib/gh.mjs`'s
// `GH_CHILD_TIMEOUT_MS` already bounds a `gh` child with (RP-531), applied to
// `git` (RP-684). Placed here rather than a new `lib/` sibling of `gh.mjs`:
// both call sites already import this module (`withoutGitLocation`, above),
// and this module ships in the `process` layer — present whenever the
// `workflow` layer that `duplicate-work.mjs`/`checkout.mjs` ship in is
// installed — so no new file needs adding to `layers.json`'s workflow set,
// which `test/template/layers-split.test.ts` (absent in a generated rig) ›
// "the workflow layer is exactly the named set RP-180 decided on" pins as a
// closed list a new file would fall outside of.
//
// All upstream test pointers in this script name the generator suite, absent
// in a generated rig: `test/template/duplicate-work-git-child-bound.test.ts`
// (absent in a generated rig) › "currentBranch: a hung "git rev-parse
// --abbrev-ref HEAD" still exits within the bound, not this test's own kill
// (no-origin fixture stays clean — same expectation duplicate-work.test.ts
// already pins for "no origin remote at all")" pins the hang/timeout
// behaviour this unblocks. The same file's "git-env.mjs:
// GIT_CHILD_TIMEOUT_MS default and override validation (review round 1,
// item 1)" describe block pins the default and the override validation
// directly: › "defaults to 10_000 when RIG_GIT_CHILD_TIMEOUT_MS is unset"
// and › "honours a valid strict-positive-integer override (250)" — every
// other shape (`0`, empty, negative, non-numeric, a leading space) falls
// back to the default too, pinned by the same describe block's ›
// "falls back to the 10_000 default for an invalid override …" cases.
const STRICT_POSITIVE_INTEGER = /^[1-9]\d*$/;

const gitTimeoutOverride = process.env.RIG_GIT_CHILD_TIMEOUT_MS;

export const GIT_CHILD_TIMEOUT_MS =
  typeof gitTimeoutOverride === 'string' && STRICT_POSITIVE_INTEGER.test(gitTimeoutOverride)
    ? Number(gitTimeoutOverride)
    : 10_000;

/**
 * Did a bounded `git`/`gh` child time out, rather than merely exit non-zero
 * or fail to spawn? One shared check rather than a copy at each of the five
 * call sites this round touches (`duplicate-work.mjs`'s three, plus
 * `queue/checkout.mjs`'s `mainCheckoutRoot`, `commonDirOf` and the receipt's
 * `check-ref-format` call) — the two node shapes a timed-out `execFileSync`/
 * `spawnSync` call is reported with: a synchronous timeout carries
 * `error.code === 'ETIMEDOUT'`; a child explicitly killed on the configured
 * timeout signal (the async `child_process.execFile` shape, `killed: true`
 * with a `signal` set) is read the same way. Neither an ordinary non-zero
 * exit (`error.status` a number, `error.signal` `null`) nor a spawn error
 * (`error.code === 'ENOENT'`, no `signal`) matches either branch — see
 * `test/template/duplicate-work-git-child-bound.test.ts` (absent in a
 * generated rig) › "receipt check: names "check-ref-format" and the
 * configured bound, never the checkout directory", which exercises this
 * through `readHandedBackReceipt`'s own distinct-exit-vs-timeout branch.
 */
export const isGitChildTimeout = (error) =>
  Boolean(error) &&
  (error.code === 'ETIMEDOUT' || (error.killed === true && typeof error.signal === 'string'));
