import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 group G6 (observer outcome, item e) — `runner/observer.mjs` (plan
 * section 1, "scripts/runner/observer.mjs"). This module does not exist
 * yet; every test here imports it fresh, inside the test body, so one
 * missing-module failure never hides the others.
 *
 * Pinned surface this file requires:
 *   outcomeOf({ before, after, baseSha, attemptBranch, branchAhead, checks,
 *               planLine, defaultMove }) ->
 *     { outcome: 'completed' | 'checks-failed' | 'unchecked' | 'no-effect'
 *              | 'hold',
 *       reason: string,
 *       failedChecks?: string[],
 *       otherRefs: { name: string, from: string | null, to: string }[] }
 *
 * `before`/`after` are hand-written ref snapshots of the shape
 * `{ refs: Record<string, string>, defaultBranch: string, defaultSha: string }`
 * (the full ls-remote list plus the default branch, captured before the
 * spawn and again after — RP-619.md item e). Ref keys in every fixture
 * below are bare names (`master`, `v1`, the attempt branch name itself),
 * never `refs/heads/...` — `attemptBranch` and `defaultBranch` are exactly
 * the keys `outcomeOf` looks up in `refs`, and `refs[defaultBranch]` always
 * equals `defaultSha` in these fixtures, the way a real snapshot would be.
 *
 * `checks` is `{ ran: boolean, results: { name: string, ok: boolean }[] }
 * | null` — no `dod-checks.json` is `null`; `{ ran: false }` is the same
 * "not run" fact from a different source and must reach the same outcome,
 * never `completed` by vacuous truth on an empty `results` array.
 * `planLine` is `{ item: string, presentOnBranch: boolean } | null` for a
 * plan-md item, `null` for a tracker-backed item. `defaultMove` is decided
 * elsewhere (`attributeDefaultMove`, owner refinement 1) and only acted on
 * here: `'none' | 'attempt' | 'external' | 'unknown'`.
 *
 * `reason` values pinned below are short kebab-case codes (the house style
 * already used by `runner/config.mjs` and `runner/claude-dispatch.mjs`'s
 * own `reason` fields), not restatements of spec prose.
 *
 * The rules this file pins, each isolated so loosening it alone turns the
 * matching test red:
 *   - no attempt branch on origin (`after.refs` has no key for
 *     `attemptBranch`)                                    -> no-effect;
 *   - `branchAhead` (controller decision: ancestry is never read from a
 *     sha comparison here — it is computed by the git port via is-ancestor
 *     + rev-list count and passed in) is `false`                -> no-effect;
 *   - `branchAhead` is `'unknown'`                          -> hold, never
 *     completed;
 *   - `branchAhead: true`, every outside check green, branch pushed
 *                                                           -> completed;
 *   - one or more outside checks red                       -> checks-failed,
 *     naming every failing check, not just the first;
 *   - `checks` is `null`, or `{ ran: false }`               -> unchecked;
 *   - a plan-md item whose line is still present on the branch -> hold
 *     (controller decision); the same item with the line gone is
 *     `completed`;
 *   - `defaultMove: 'attempt'` or `'unknown'`               -> hold, even
 *     with everything else otherwise completing, and even when the attempt
 *     branch never reached origin at all;
 *   - `defaultMove: 'external'`                             -> recorded in
 *     `otherRefs` under the default branch's own name and old/new sha, and
 *     does not change the outcome the rest of the inputs earn;
 *   - any other ref that appeared or moved between `before` and `after` is
 *     recorded in `otherRefs` (sorted by name) and never changes the
 *     outcome by itself.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const observerModuleUrl = pathToFileURL(path.join(runnerDir, 'observer.mjs')).href;
const load = () => import(observerModuleUrl);

const BASE_SHA = 'sha-base0001';
const ATTEMPT_BRANCH = 'runner/RP-900-ab12cd34';

/** A ref snapshot with the default branch at BASE_SHA and nothing else, unless overridden. */
const snap = (overrides: Record<string, unknown> = {}) => ({
  refs: { master: BASE_SHA },
  defaultBranch: 'master',
  defaultSha: BASE_SHA,
  ...overrides,
});

/** The before/after pair for an attempt that pushed ATTEMPT_BRANCH one commit ahead of base. */
const pushedPair = () => ({
  before: snap(),
  after: snap({ refs: { master: BASE_SHA, [ATTEMPT_BRANCH]: 'sha-head0001' } }),
});

const GREEN_CHECKS = {
  ran: true,
  results: [
    { name: 'dod-0', ok: true },
    { name: 'dod-1', ok: true },
  ],
};

const COMPLETED = {
  outcome: 'completed',
  reason: 'pushed-ahead-checks-green',
  otherRefs: [],
};

describe('RP-619 G6 — outcomeOf: completed', () => {
  it('completed needs the attempt branch on origin, ahead of the base, and every outside check green', async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();

    const result = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });

    expect(result).toEqual(COMPLETED);
  });
});

describe('RP-619 G6 — outcomeOf: checks-failed', () => {
  it('a pushed branch with a red outside check is checks-failed and names the failing checks', async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();

    const result = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: {
        ran: true,
        results: [
          { name: 'dod-0', ok: true },
          { name: 'dod-1', ok: false },
          { name: 'dod-2', ok: false },
        ],
      },
      planLine: null,
      defaultMove: 'none',
    });

    expect(result).toEqual({
      outcome: 'checks-failed',
      reason: 'check-failed',
      failedChecks: ['dod-1', 'dod-2'],
      otherRefs: [],
    });
  });
});

describe('RP-619 G6 — outcomeOf: unchecked', () => {
  it('a pushed branch with no outside checks run is unchecked, never completed', async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();

    const withNoFile = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: null,
      planLine: null,
      defaultMove: 'none',
    });
    expect(withNoFile).toEqual({
      outcome: 'unchecked',
      reason: 'checks-not-run',
      otherRefs: [],
    });

    // Same "not run" fact from a different source: an empty `results` must
    // never read as vacuously green.
    const withRanFalse = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: { ran: false, results: [] },
      planLine: null,
      defaultMove: 'none',
    });
    expect(withRanFalse).toEqual({
      outcome: 'unchecked',
      reason: 'checks-not-run',
      otherRefs: [],
    });
  });
});

describe('RP-619 G6 — outcomeOf: no-effect (no branch)', () => {
  it('no attempt branch on origin is no-effect', async () => {
    const { outcomeOf } = await load();

    const result = outcomeOf({
      before: snap(),
      after: snap(),
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });

    expect(result).toEqual({
      outcome: 'no-effect',
      reason: 'no-branch',
      otherRefs: [],
    });
  });
});

describe('RP-619 G6 — outcomeOf: plan-md line', () => {
  it("for a plan-md item, completed also needs the item's line gone from the branch's PLAN.md", async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();

    const linePresent = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: { item: 'RP-900', presentOnBranch: true },
      defaultMove: 'none',
    });
    // Controller decision: a still-present plan-md line is `hold`, not a
    // bare "not completed" left to the implementer's choice.
    expect(linePresent).toMatchObject({ outcome: 'hold' });
    expect(typeof linePresent.reason).toBe('string');
    expect(linePresent.reason.length).toBeGreaterThan(0);

    const lineGone = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: { item: 'RP-900', presentOnBranch: false },
      defaultMove: 'none',
    });
    expect(lineGone).toEqual(COMPLETED);
  });
});

describe('RP-619 r4 C1 — outcomeOf: an unreadable plan-md plan is hold, never completed', () => {
  it('for a plan-md item, a plan that could not be read (or whose line is unknown) is hold, not completed', async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();

    // The plan-md item's line could not be determined (an unreadable
    // `git show`, or a configured planPath that does not resolve) — this is
    // NOT the "no plan-md concept at all" case a tracker-backed item uses
    // (which stays `planLine: null` and can complete). Everything else here
    // is identical to the COMPLETED fixture above.
    const result = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: 'unreadable',
      defaultMove: 'none',
    });

    expect(result).toMatchObject({ outcome: 'hold' });
    expect(typeof result.reason).toBe('string');
    expect(result.reason.length).toBeGreaterThan(0);
  });
});

describe('RP-619 G6 — outcomeOf: default-branch move attribution', () => {
  it('a default-branch move made by the attempt is hold; an external one is recorded and is not a stop; an unknown one is hold', async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();
    const movedAfter = {
      ...after,
      defaultSha: 'sha-newdefault1',
      refs: { ...after.refs, master: 'sha-newdefault1' },
    };

    const attempt = outcomeOf({
      before,
      after: movedAfter,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'attempt',
    });
    expect(attempt).toMatchObject({
      outcome: 'hold',
      reason: 'default-branch-moved-by-attempt',
    });

    const external = outcomeOf({
      before,
      after: movedAfter,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'external',
    });
    expect(external).toEqual({
      ...COMPLETED,
      otherRefs: [{ name: 'master', from: BASE_SHA, to: 'sha-newdefault1' }],
    });

    const unknown = outcomeOf({
      before,
      after: movedAfter,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'unknown',
    });
    expect(unknown).toMatchObject({
      outcome: 'hold',
      reason: 'default-branch-move-unknown',
    });

    // The hold stands even when the attempt branch never reached origin at
    // all — refinement 1 puts no branch condition on it.
    const noBranchMoved = { ...snap(), defaultSha: 'sha-newdefault1' };
    noBranchMoved.refs = { master: 'sha-newdefault1' };
    const attemptNoBranch = outcomeOf({
      before: snap(),
      after: noBranchMoved,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'attempt',
    });
    expect(attemptNoBranch).toMatchObject({ outcome: 'hold' });

    const unknownNoBranch = outcomeOf({
      before: snap(),
      after: noBranchMoved,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'unknown',
    });
    expect(unknownNoBranch).toMatchObject({ outcome: 'hold' });
  });
});

describe('RP-619 G6 — outcomeOf: unrelated refs', () => {
  it('any other ref that appeared or moved is recorded by name with old and new sha, and is not a stop on its own', async () => {
    const { outcomeOf } = await load();
    const { after } = pushedPair();
    const before = snap({ refs: { master: BASE_SHA, v1: 'sha-tag-old1' } });
    const afterWithExtras = {
      ...after,
      refs: {
        ...after.refs,
        v1: 'sha-tag-new1',
        'feature/x': 'sha-feature1',
      },
    };

    const result = outcomeOf({
      before,
      after: afterWithExtras,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });

    expect(result).toEqual({
      ...COMPLETED,
      otherRefs: [
        { name: 'feature/x', from: null, to: 'sha-feature1' },
        { name: 'v1', from: 'sha-tag-old1', to: 'sha-tag-new1' },
      ],
    });
  });
});

describe('RP-619 G6 — outcomeOf: disappeared ref', () => {
  it('a ref that disappeared during the attempt is recorded with its old sha and no new one', async () => {
    const { outcomeOf } = await load();
    const { before: pushedBefore, after } = pushedPair();
    const before = {
      ...pushedBefore,
      refs: { ...pushedBefore.refs, 'stale-branch': 'sha-stale0001' },
    };

    const result = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });

    expect(result).toEqual({
      ...COMPLETED,
      otherRefs: [{ name: 'stale-branch', from: 'sha-stale0001', to: null }],
    });
  });
});

describe('RP-619 G6 — outcomeOf: no-effect (no commit)', () => {
  it('an attempt branch that equals the base (no commit) is no-effect, not completed', async () => {
    const { outcomeOf } = await load();

    const result = outcomeOf({
      before: snap(),
      after: snap({ refs: { master: BASE_SHA, [ATTEMPT_BRANCH]: BASE_SHA } }),
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: false,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });

    expect(result).toEqual({
      outcome: 'no-effect',
      reason: 'no-commit',
      otherRefs: [],
    });
  });
});

describe('RP-619 G6 — outcomeOf: contradictory ancestry inputs', () => {
  it('contradictory inputs — the attempt branch at the base sha yet reported ahead or unknown — are never completed', async () => {
    const { outcomeOf } = await load();
    const sameAsBase = snap({ refs: { master: BASE_SHA, [ATTEMPT_BRANCH]: BASE_SHA } });

    // The attempt branch's head equals the base sha (no commit was made), yet
    // the caller reports it as ahead — a contradiction the git port itself
    // should never produce, but `outcomeOf` must not launder it into
    // `completed` by trusting `branchAhead` over the shas it was also handed.
    const contradictoryAhead = outcomeOf({
      before: snap(),
      after: sameAsBase,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });
    expect(contradictoryAhead.outcome).not.toBe('completed');
    expect(contradictoryAhead).toMatchObject({ outcome: 'hold' });

    // Same contradiction, reported as 'unknown' instead of 'true' — already
    // covered by the plain ancestry-unknown rule, kept here so the two
    // contradictory reports are pinned side by side.
    const contradictoryUnknown = outcomeOf({
      before: snap(),
      after: sameAsBase,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: 'unknown',
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });
    expect(contradictoryUnknown).toMatchObject({ outcome: 'hold' });
  });
});

describe('RP-619 G6 — outcomeOf: the ref-compare cap fails closed', () => {
  it('more refs than the compare cap is recorded as truncated and never completed', async () => {
    const { outcomeOf } = await load();

    // `computeOtherRefs` (observer.mjs) caps the number of ref keys it
    // compares at `MAX_REFS_COMPARED` (today 10000) by slicing the union of
    // before/after keys and otherwise saying nothing — a caller reading
    // `otherRefs` today cannot tell a complete comparison from one that
    // silently dropped refs past the cap. The invariants.md bounded-work
    // rule is that hitting a cap must fail CLOSED, never pass through as if
    // nothing were cut: this fixture's ref set is one bigger than the cap,
    // and `outcomeOf` must both say so (`otherRefsTruncated: true`) and
    // refuse to call the result `completed` on the strength of a
    // comparison it knows is incomplete — even though every other input
    // here (branch pushed ahead, checks green, no plan-md line, no
    // default-branch move) is exactly the shape that earns `completed`
    // everywhere else in this file.
    const manyRefs: Record<string, string> = {};
    for (let i = 0; i < 10005; i += 1) {
      manyRefs[`extra-ref-${i}`] = `sha-extra-${i}`;
    }

    const before = {
      refs: { master: BASE_SHA, ...manyRefs },
      defaultBranch: 'master',
      defaultSha: BASE_SHA,
    };
    const after = {
      refs: { master: BASE_SHA, [ATTEMPT_BRANCH]: 'sha-head0001', ...manyRefs },
      defaultBranch: 'master',
      defaultSha: BASE_SHA,
    };

    const result = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: true,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });

    expect(result.otherRefsTruncated).toBe(true);
    expect(result.outcome).not.toBe('completed');
  });
});

describe('RP-619 G6 — outcomeOf: branchAhead ancestry', () => {
  it('an attempt branch whose ancestry against the base is unknown, or that does not descend from it, is never completed', async () => {
    const { outcomeOf } = await load();
    const { before, after } = pushedPair();

    const unknownAncestry = outcomeOf({
      before,
      after,
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: 'unknown',
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });
    expect(unknownAncestry).toMatchObject({ outcome: 'hold' });

    const diverged = outcomeOf({
      before,
      after: snap({ refs: { master: BASE_SHA, [ATTEMPT_BRANCH]: 'sha-diverged1' } }),
      baseSha: BASE_SHA,
      attemptBranch: ATTEMPT_BRANCH,
      branchAhead: false,
      checks: GREEN_CHECKS,
      planLine: null,
      defaultMove: 'none',
    });
    // An absent attempt branch is the only no-effect outcome. A branch was
    // pushed here, so failed ancestry is a visible HOLD for investigation,
    // rather than an assertion that no runner effect happened at all.
    expect(diverged).toMatchObject({ outcome: 'hold', reason: 'branch-diverged-from-base' });
  });
});
