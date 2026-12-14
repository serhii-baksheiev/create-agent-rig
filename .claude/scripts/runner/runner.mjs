/**
 * The runner's own selection restriction and hand-back (RP-618 — design note
 * v2 c25502, item c). Rationale and scope for the runner layer as a whole: docs/decisions/runner-layer.md
 * All upstream test pointers in this script name the generator suite, absent in a generated rig.
 *
 * The runner never calls `next`, `claim` or `continuation` — it lists items
 * through `adapter.listEligible` plus the pure core selection, restricted to
 * the opt-in label below (PR 3, RP-619, wires the listing; this module only
 * states the restriction and hand-back).
 */
import { release } from './attempts.mjs';

/** Nothing carries this today (design note v2, item c) — it is opt-in. */
export const RUNNER_OWNED_LABEL = 'runner-owned';

/** Is this ticket the runner's to work? The bare topic label `runner` is not. */
export const runnerEligible = (ticket) => (ticket?.labels ?? []).includes(RUNNER_OWNED_LABEL);

/**
 * Each step safe if the process is killed right after it (design note v2,
 * item c, "Hand-back"). `handBack` calls `ports.afterStep(step)` once each
 * step's own effect has landed — the kill seam
 * `test/template/runner-handback.test.ts` drives through it.
 */
export const HANDBACK_STEPS = Object.freeze([
  'journal',
  'prove-no-live-effect',
  'remove-label',
  'delete-record',
]);

/**
 * Hand back an attempt: journal the stop, prove nothing is still running,
 * remove the opt-in label, delete the attempt record. The tracker comment
 * (branch + head sha) is posted right after the live-effect proof and before
 * either of the two irreversible steps — a kill after `remove-label` or
 * `delete-record` would otherwise leave an item neither selector takes, with
 * no branch pointer anywhere but that comment.
 *
 * The record is deleted here directly, by `commonDir`/`item` — never through
 * a port — so a hand-back that only THINKS it cleared the record cannot pass
 * a plain-`fs` check of the real path.
 */
export const handBack = async (ctx, ports) => {
  const { commonDir, item, branch, token } = ctx;

  await ports.journal({ kind: 'attempt-stopped', data: { reason: 'hand-back', item, branch, token } });
  await ports.afterStep(HANDBACK_STEPS[0]);

  const liveEffect = await ports.proveNoLiveEffect();
  await ports.afterStep(HANDBACK_STEPS[1]);
  // The third conjunct requires a non-empty sha STRING, not merely "is not
  // null" — `undefined` (a `git rev-parse` failure mapped to `undefined`, or
  // a field-name slip) must stop hand-back exactly as `null` already does
  // (RP-618 controller decision D6; see
  // `test/template/runner-handback.test.ts` (absent in a generated rig) ›
  // "a branchHead of undefined stops hand-back exactly like null: label and
  // record untouched, nothing posted").
  const safe =
    liveEffect.checkRunPidDead === true &&
    liveEffect.flagCleared === true &&
    typeof liveEffect.branchHead === 'string' &&
    liveEffect.branchHead.length > 0;
  if (!safe) return { ok: false, reason: 'live-effect' };

  // Awaited before either irreversible step below runs — a rejection here
  // propagates (this function's own returned promise rejects) rather than
  // being swallowed into an `ok: true` with the comment unlanded (RP-618
  // controller decision D7; see `test/template/runner-handback.test.ts`
  // (absent in a generated rig) › "handBack awaits ports.postComment:
  // removeLabel has not run while postComment is still pending").
  await ports.postComment(branch, liveEffect.branchHead);

  await ports.removeLabel();
  await ports.afterStep(HANDBACK_STEPS[2]);

  release({ commonDir, item });
  await ports.afterStep(HANDBACK_STEPS[3]);

  return { ok: true };
};
