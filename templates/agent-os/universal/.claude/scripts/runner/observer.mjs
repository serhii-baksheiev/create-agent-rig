/**
 * The attempt-branch observer outcome (RP-619 plan section 1, group G6,
 * item e) as a pure decision function. Ancestry (`branchAhead`) and
 * default-branch-move attribution (`defaultMove`) are both decided
 * elsewhere (the git port's is-ancestor/rev-list check, and
 * `attributeDefaultMove`, owner refinement 1) — this module only acts on
 * what it is handed.
 *
 * Pinned by `test/template/runner-observer.test.ts` (absent in a generated
 * rig):
 *   › "completed needs the attempt branch on origin, ahead of the base, and
 *     every outside check green"
 *   › "a pushed branch with a red outside check is checks-failed and names
 *     the failing checks"
 *   › "a pushed branch with no outside checks run is unchecked, never
 *     completed"
 *   › "no attempt branch on origin is no-effect"
 *   › "for a plan-md item, completed also needs the item's line gone from
 *     the branch's PLAN.md"
 *   › "a default-branch move made by the attempt is hold; an external one
 *     is recorded and is not a stop; an unknown one is hold"
 *   › "any other ref that appeared or moved is recorded by name with old
 *     and new sha, and is not a stop on its own"
 *   › "an attempt branch that equals the base (no commit) is no-effect, not
 *     completed"
 *   › "an attempt branch whose ancestry against the base is unknown, or
 *     that does not descend from it, is never completed"
 *   › "a ref that disappeared during the attempt is recorded with its old
 *     sha and no new one"
 *   › "contradictory inputs — the attempt branch at the base sha yet
 *     reported ahead or unknown — are never completed"
 */

/** Caps the ref keys `computeOtherRefs` compares. */
const MAX_REFS_COMPARED = 10000;

/**
 * @param {{ refs: Record<string, string> }} before
 * @param {{ refs: Record<string, string> }} after
 * @param {string} attemptBranch
 * @returns {{ name: string, from: string | null, to: string | null }[]}
 */
function computeOtherRefs(before, after, attemptBranch) {
  const allKeys = [...new Set([...Object.keys(before.refs), ...Object.keys(after.refs)])].filter(
    (key) => key !== attemptBranch,
  );
  const truncated = allKeys.length > MAX_REFS_COMPARED;
  const keys = allKeys.slice(0, MAX_REFS_COMPARED);

  const changed = [];
  for (const key of keys) {
    const from = Object.prototype.hasOwnProperty.call(before.refs, key) ? before.refs[key] : null;
    const to = Object.prototype.hasOwnProperty.call(after.refs, key) ? after.refs[key] : null;
    if (from !== to) {
      changed.push({ name: key, from, to });
    }
  }

  return {
    refs: changed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    truncated,
  };
}

/**
 * @param {{
 *   before: { refs: Record<string, string>, defaultBranch: string, defaultSha: string },
 *   after: { refs: Record<string, string>, defaultBranch: string, defaultSha: string },
 *   baseSha: string,
 *   attemptBranch: string,
 *   branchAhead?: boolean | 'unknown',
 *   checks: { ran: boolean, results: { name: string, ok: boolean }[] } | null,
 *   planLine: { item: string, presentOnBranch: boolean } | null,
 *   defaultMove: 'none' | 'attempt' | 'external' | 'unknown',
 * }} input
 * @returns {{ outcome: 'completed' | 'checks-failed' | 'unchecked' | 'no-effect' | 'hold',
 *   reason: string, failedChecks?: string[],
 *   otherRefs: { name: string, from: string | null, to: string }[] }}
 */
export function outcomeOf({
  before,
  after,
  baseSha,
  attemptBranch,
  branchAhead,
  checks,
  planLine,
  defaultMove,
}) {
  const { refs: otherRefs, truncated: otherRefsTruncated } = computeOtherRefs(before, after, attemptBranch);

  if (otherRefsTruncated) {
    return { outcome: 'hold', reason: 'other-refs-truncated', otherRefs, otherRefsTruncated: true };
  }

  if (defaultMove === 'attempt') {
    return { outcome: 'hold', reason: 'default-branch-moved-by-attempt', otherRefs };
  }
  if (defaultMove === 'unknown') {
    return { outcome: 'hold', reason: 'default-branch-move-unknown', otherRefs };
  }

  const headSha = after.refs[attemptBranch];
  if (headSha === undefined) {
    return { outcome: 'no-effect', reason: 'no-branch', otherRefs };
  }

  const ahead = branchAhead === undefined ? 'unknown' : branchAhead;
  if (ahead === 'unknown') {
    return { outcome: 'hold', reason: 'ancestry-unknown', otherRefs };
  }
  if (ahead === false) {
    if (headSha === baseSha) {
      return { outcome: 'no-effect', reason: 'no-commit', otherRefs };
    }
    return { outcome: 'hold', reason: 'branch-diverged-from-base', otherRefs };
  }

  // `ahead` is `true` here (`'unknown'`/`false` already returned above). A
  // head that still equals the base sha contradicts that, and must never
  // be laundered into `completed` by trusting `branchAhead` over the shas
  // it was also handed.
  if (headSha === baseSha) {
    return { outcome: 'hold', reason: 'ancestry-contradicts-sha', otherRefs };
  }

  if (checks === null || checks.ran === false) {
    return { outcome: 'unchecked', reason: 'checks-not-run', otherRefs };
  }

  const failedChecks = checks.results.filter((result) => !result.ok).map((result) => result.name);
  if (failedChecks.length > 0) {
    return { outcome: 'checks-failed', reason: 'check-failed', failedChecks, otherRefs };
  }

  if (planLine !== null) {
    // `planLine` is `null` only for a tracker-backed item (no plan-md
    // concept at all) — that stays completable. For a plan-md item it is
    // either `{ item, presentOnBranch }` (a line this observer could read)
    // or a non-object sentinel such as `'unreadable'` for a plan that could
    // not be read, or whose line could not be determined. Only a positively
    // confirmed `presentOnBranch: false` may continue toward `completed`;
    // everything else — `presentOnBranch: true` or an unreadable plan — is
    // `hold`, never silently laundered into `completed` (RP-619 r4 C1).
    const presentOnBranch =
      typeof planLine === 'object' && planLine !== null ? planLine.presentOnBranch : undefined;
    if (presentOnBranch !== false) {
      return {
        outcome: 'hold',
        reason: presentOnBranch === true ? 'plan-line-present' : 'plan-line-unreadable',
        otherRefs,
      };
    }
  }

  return { outcome: 'completed', reason: 'pushed-ahead-checks-green', otherRefs };
}
