// The queue seam — everything ABOVE it.
//
// Selection, blocker resolution, the tier ration, the sort and the stop
// conditions are domain-free: they are the same whether the queue lives in
// PLAN.md, in an issue tracker or in a spreadsheet. This file holds all of it and
// touches nothing outside itself — no I/O, no clock, no network — so it is
// exhaustively testable and identical for every adapter.
//
// Below the seam sits one adapter per tracker (`plan-md.mjs`,
// `github-issues.mjs`, …), whose only job is to map that tracker's records onto
// the neutral Ticket shape below and to perform the six write operations.
//
// A Ticket:
//   {
//     id, title, url,
//     state:     'open' | 'in-progress' | 'closed',
//     labels:    string[],                       // informational — see the note below
//     tier:      'normal' | 'elevated',
//     lifecycle: 'keep-core' | 're-scope' | 'obsolete' | null,   // AR-144, from labels
//     parked:    boolean,                        // scheduling, orthogonal to lifecycle
//     blockedBy: [{ id, resolved }],             // FROM LINKS — see invariant 1
//     blocks:    string[],                       // ids this one unblocks
//     priority:  number,                         // lower is more urgent
//     createdAt: ISO string | null,
//     triage:    boolean,                        // a proposal — never selectable
//     trigger:   'auto' | 'human' | null,        // null means unconditional
//     body:      string | null,                  // the item's text — see below
//     assignee:  null | string | string[],       // RP-221 — human ownership authority
//     raw:       string | undefined,             // adapter-private; not read here
//   }
//
// 🔴 **Why `body` is on the neutral shape, decided rather than drifted into.**
// Two hygiene checks need the item's text: a body that claims a blocker the
// links do not carry, and a document link that is broken on its face. The
// alternative was to implement them inside each adapter — the same invariant in
// three places, which `.claude/rules/invariants.md` says will disagree, with the
// copy nobody is looking at being the wrong one. Here they are one function,
// testable on fixtures, and the adapters stay thin.
//
// The item that asked for these called one of them "body vs labels". It is
// **body vs links**, deliberately: invariant 1 in this same file says a label is
// never decisive, so a check that compared the body against labels would be
// asking the one source the rest of the module refuses to trust. Recorded here
// rather than silently substituted.
//
// **`null` is a real answer and it is not `''`.** `plan-md` is a flat list with
// no per-item body; it must say "I cannot answer" rather than "checked, found
// nothing", because the second one silently converts a blind spot into a pass.
// Every check below therefore returns `null` — no finding — when `body` is not
// a non-empty string.
//
// `raw` is the adapter's own record of the line or record it parsed. It is
// deliberately NOT read by this file: it exists for the adapter's writes.
//
// **"Labels are informational, never decisive" is a statement about
// DEPENDENCIES** (invariant 1 below): a `blocked`/`ready` label is a snapshot of
// a fact the links carry authoritatively. It is not a ban on reading labels at
// all — `tier`, `trigger`, `triage`, `owner`, and (AR-144) `lifecycle` and
// `parked` are facts that exist ONLY as a marker, so the marker is the source
// and the adapter maps it onto a named field. The rule is: a label is never
// read in place of a source that says the same thing better.

// RP-341: the stop-class each run-level stop below carries. `core.mjs` stays
// pure — `stop-class.mjs` imports only `../lib/authority.mjs` and is itself
// read-only here.
import { RUN_STOP_CLASS } from './stop-class.mjs';

/**
 * The operations every adapter provides. A second tracker is an adapter, not a
 * rewrite — and this list is what "an adapter" means, mechanically.
 */
export const ADAPTER_CONTRACT = [
  'listEligible',
  // One item by id, WITHOUT the closed filter `listEligible` applies: the close
  // point has to see an item somebody already closed (AR-135). Each adapter
  // owns how — the decision is not made above the seam.
  'find',
  'resolveBlockers',
  'claim',
  'removeLabel',
  'close',
  'comment',
  'escalate',
  'proposeTriage',
  // The proposals on file, as `{ id, body }`, so hygiene can read each one's
  // `asOf` and cited paths back (AR-116). Reads only — never a selection input.
  'listProposals',
];

/**
 * Why an item was passed over, as a closed vocabulary.
 *
 * The reason strings below are written for a human and change freely; a counter
 * that grouped them by re-parsing that prose would break the first time a word
 * did. `SPACING` is the one cause no filter produces — it belongs to the tier
 * ration in `selectNext`, which is why it lives here rather than in `selectionOf`.
 */
export const SKIP_CAUSES = Object.freeze([
  'closed',
  'in-progress',
  'triage',
  'escalated',
  'blocked',
  'trigger-auto',
  'trigger-human',
  'spacing',
  'owner',
  // AR-144: the lifecycle vocabulary. `re-scope` and `deferred` (the `parked`
  // label) hold takeable work back until a human acts; `obsolete` is out of play
  // until a human closes it with the evidence — see `lifecycleOf` below.
  // 🔴 The cause for the `parked` LABEL is `deferred`, not `parked`: this module
  // already uses "parked" for the out-of-play pile (`partitionSkipped`), and a
  // parked-labelled item is the opposite — held, takeable, waiting on an un-park.
  // One word for two states is how a stop line gets read backwards.
  're-scope',
  'deferred',
  'obsolete',
  // RP-221: the tracker's own assignee is human ownership authority. An item
  // assigned to someone other than the current actor — or assigned at all
  // while the current actor is unknown — is held, never taken; see
  // `assigneeMismatchOf` below.
  'assigned',
  // RP-273: a `scope: { labels }` option that an item does not carry every one
  // of. Deliberately NOT in `HOLDING_CAUSES` — an out-of-scope item is not this
  // run's to do at all, not takeable work waiting on a human, so a scope with no
  // eligible item ends the run as `queue-empty`, never `nothing-selectable`.
  'out-of-scope',
]);

/**
 * The causes that hold a takeable item back — and the reason the stop conditions
 * cannot treat "something was skipped" as one thing.
 *
 * Each of these clears without the QUEUE being refilled: a normal item lands, a
 * blocker closes, another session finishes, a human declares the window. Two of
 * them do need something written, and the distinction cost three rewrites of the
 * stop line to get right — a `trigger-auto` item stays held until the
 * declaration is recorded in the run state, and a `trigger-human` item is freed
 * only by a human editing the item's own marker. They are separate tags for
 * that reason: one tag standing for two remedies makes every sentence about it
 * wrong for one of them. The
 * three causes NOT in this list — `closed`, `triage`, `escalated` — are items
 * out of play, waiting on a human. On a tracker-backed adapter they accumulate:
 * an escalated issue stays open and merely gains a label, and a proposal the
 * loop files stays open too. Counting those as "the queue is full, wait"
 * would make `queue-empty` unreachable from the first stop that escalated or
 * proposed anything — so a drained queue would report "wait and interleave" and
 * the owner would never be told to refill. That is the same refill-versus-wait
 * inversion this split exists to remove, pointing the other way.
 *
 * Under `plan-md` only `triage` is reachable of the three, and it matters that it
 * is: `parsePlan` reads the marker out of the bullet text, which is exactly the
 * case of a proposal that ended up under the wrong heading. `escalated` and
 * `closed` cannot appear there at all — a flat list carries no per-item workflow
 * state, so `parsePlan` always hands back `state: 'open'`. Its inline markers are
 * selection metadata, not evidence that an escalation was filed somewhere safe.
 * `plan-md`'s own `escalate` says so: it writes nothing, returns `ok: false`, and
 * hands back the instruction to move the item to the Operator queue in the same
 * edit — because if that move is not made, the next run picks the item straight
 * back up.
 */
export const HOLDING_CAUSES = Object.freeze([
  'blocked',
  'in-progress',
  'spacing',
  'trigger-auto',
  'trigger-human',
  // Another repository's item (AR-132). It clears the way `trigger-human`
  // does — a human moves the item or re-marks it — never by this checkout
  // doing anything, and never by refilling the queue.
  'owner',
  // AR-144: both are real, takeable work waiting on one human act — a rewrite
  // that removes `re-scope`, or an un-park. `obsolete` is deliberately NOT
  // here: it waits on a human CLOSE, so it is out of play, and reporting it as
  // "held" would tell the owner to wait for something that only they can do.
  're-scope',
  'deferred',
  // RP-221: an item assigned to someone other than the current actor (or
  // assigned while the actor is unknown) is real, takeable work waiting on a
  // human — the tracker's assignee is the ownership authority, and only a
  // human reassigning or unassigning it frees it. Never cleared by waiting or
  // by refilling the queue.
  'assigned',
]);

/**
 * The repository an item belongs to, read out of its labels: `owner-<name>`,
 * one word for one fact on every tracker. `null` when there is none — and
 * absence means unconditional, exactly as it does for the trigger markers.
 * A bare `owner-` names nobody and is read as no marker.
 *
 * Why (AR-132): AR-129 and AR-130 were Rig Platform items sitting in this
 * repository's project. Both were selected as normal spacers and both escalated
 * PREMISE FALSE at the first premise check, consecutively — a run-level stop,
 * spent on work that was never this checkout's to do.
 */
export const ownerOfLabels = (labels) => {
  for (const label of Array.isArray(labels) ? labels : []) {
    if (typeof label === 'string' && label.startsWith('owner-') && label.length > 6) {
      return label.slice(6);
    }
  }
  return null;
};

/**
 * The lifecycle vocabulary (AR-144), closed and ordered from least to most
 * restrictive. It says what the ITEM is, never when it runs:
 *
 * - `keep-core` — the problem and the responsibility are valid for the current
 *   project and the item is executable as written. A statement, not a condition.
 * - `re-scope` — the problem is valid but the item is NOT executable literally:
 *   a path, mechanism, boundary or acceptance criterion drifted. A short-lived
 *   quarantine: a human re-reads the code, rewrites the item, removes the label.
 *   The loop surfaces it (hygiene) and never invents the new scope itself.
 * - `obsolete` — the responsibility is gone or fully superseded. A human verdict:
 *   the loop never applies it and never closes an item because it believes
 *   another mechanism supersedes it. Closing as obsolete needs a comment naming
 *   the evidence or the replacement.
 *
 * `parked` is a separate axis — SCHEDULING, not lifecycle: valid work
 * deliberately not active now. `keep-core + parked` is the normal shape of a
 * deferred item and means "still needed, not now"; the hold is the `parked`.
 *
 * 🔴 None of these is inferred. Not from age, not from a key range, not from old
 * terminology, not from `parked`, not from a migration marker such as
 * `legacy-backlog` — which is retired, and which hygiene reports on any open item
 * still carrying it. A label that looks like "old" is no evidence that the work
 * is unnecessary — the owner's migration audit on AR-144 closed nothing as obsolete.
 */
export const LIFECYCLE_LABELS = Object.freeze(['keep-core', 're-scope', 'obsolete']);

/**
 * The deferral vocabulary (RP-273): `parked`, `frozen` and `later` all read as
 * the same scheduling hold — valid work deliberately not active now, cause
 * `deferred` — and none of the three is inferred from anything else. `frozen`
 * and `later` were added after a queue pilot selected an item carrying both,
 * neither of which the lifecycle vocabulary recognised at the time, so
 * neither held it.
 */
export const DEFERRAL_LABELS = Object.freeze(['parked', 'frozen', 'later']);

/**
 * Read the lifecycle and the scheduling flag out of a label list — one
 * function for every tracker adapter, so the semantics live above the seam.
 *
 * Several lifecycle labels on one item is a contradiction hygiene reports
 * (`contradictory-lifecycle-labels`); selection meanwhile takes the MOST
 * restrictive reading, because the permissive one is how an item marked
 * `obsolete` by one hand and `keep-core` by another gets worked.
 */
export const lifecycleOf = (labels) => {
  const list = Array.isArray(labels) ? labels : [];
  let lifecycle = null;
  for (const label of LIFECYCLE_LABELS) if (list.includes(label)) lifecycle = label;
  return { lifecycle, parked: DEFERRAL_LABELS.some((label) => list.includes(label)) };
};

/** The lifecycle labels an item carries, for the contradiction check. */
const lifecycleLabelsOn = (labels) => {
  const list = Array.isArray(labels) ? labels : [];
  return LIFECYCLE_LABELS.filter((label) => list.includes(label));
};

/**
 * Why an owned item is not this checkout's, or null when it is (or claims no
 * owner). One predicate for selection and for hygiene, so the two cannot
 * disagree about the same item. A checkout that declares no owner cannot
 * confirm a match, and "could not look" is never "it is fine".
 */
const ownerMismatchOf = (ticket, owner) => {
  if (!ticket.owner) return null;
  if (owner === null || owner === undefined || owner === '') {
    return (
      `owned by ${ticket.owner}, and this checkout declares no owner ` +
      '(options.owner in .claude/queue.json) — a match cannot be confirmed'
    );
  }
  if (ticket.owner === owner) return null;
  return `owned by ${ticket.owner}, and this checkout is ${owner}`;
};

/**
 * `ticket.assignee` as a list of opaque ids/logins, never fewer than the
 * source data carries and never more. `null`/`undefined` and `''` are
 * unassigned; a single string (jira's `accountId`) becomes a one-element
 * list; an array (github's several assignees) is filtered to its non-empty
 * strings, so `[]` — the tracker's own spelling of "nobody" — reads as
 * unassigned rather than as a mismatch nothing can ever satisfy.
 */
const normalizedAssignees = (assignee) => {
  if (Array.isArray(assignee)) return assignee.filter((one) => typeof one === 'string' && one !== '');
  return typeof assignee === 'string' && assignee !== '' ? [assignee] : [];
};

/**
 * RP-221 — the tracker's assignee is human ownership authority, not a hint.
 * `null` when the item is unassigned (regardless of whether the current actor
 * is known) or assigned to the current actor; a message otherwise.
 *
 * **Fails closed on an unknown actor**, exactly as `ownerMismatchOf` does for
 * `owner`: an assigned item with `currentActor: null` cannot be confirmed as
 * "assigned to me", and "could not look" must never resolve to "it is fine".
 * The message never repeats the current actor's own id — only the tracker's
 * assignee(s), which is what a human reading the stop line needs to act on.
 */
const assigneeMismatchOf = (ticket, currentActor) => {
  const assignees = normalizedAssignees(ticket.assignee);
  if (assignees.length === 0) return null;
  const actorId = currentActor && typeof currentActor.id === 'string' ? currentActor.id : null;
  if (actorId !== null && assignees.includes(actorId)) return null;
  return actorId === null
    ? `assigned to ${assignees.join(', ')}, and this run could not confirm the current actor — a match cannot be confirmed`
    : `assigned to ${assignees.join(', ')}, and this run is a different actor`;
};

/**
 * Validate an adapter-neutral `scope: { labels: string[] }` option (RP-273).
 *
 * `null`/`undefined` means unscoped — read exactly as the key being absent.
 * Anything else must be `{ labels: [...] }`, a non-empty array of non-blank
 * strings without control characters. A malformed declared scope throws,
 * naming `scope`, rather than silently running unscoped. This validates the
 * value; it does not detect unknown option keys.
 */
export const validateScope = (scope) => {
  if (scope === null || scope === undefined) return null;
  const malformed = () =>
    new Error(
      `options.scope must be null/undefined (unscoped) or { labels: string[] } with at ` +
        `least one non-blank label without control characters — got ${JSON.stringify(scope)}. Selection refuses ` +
        'rather than running unscoped on a scope it cannot read.',
    );
  if (typeof scope !== 'object' || Array.isArray(scope)) throw malformed();
  const labels = scope.labels;
  if (!Array.isArray(labels) || labels.length === 0) throw malformed();
  if (
    !labels.every(
      (label) =>
        typeof label === 'string' && label.trim().length > 0 && !/\p{Cc}/u.test(label),
    )
  ) {
    throw malformed();
  }
  return { labels };
};

/**
 * Is this item takeable, and if not, why not?
 *
 * The filters run in order and every rejection carries a reason: an unexplained
 * skip is indistinguishable from a bug in the filter. Each reason also carries a
 * `cause` tag, so the stop line can say what is holding the queue back without
 * reading the prose back.
 */
export const selectionOf = (
  ticket,
  { triggersFired = null, owner = null, currentActor = null, scope = null } = {},
) => {
  const reasons = [];
  const causes = [];
  const labels = ticket.labels ?? [];

  // Filter order is the order these are pushed in; a cause repeats at most once,
  // because two trigger reasons are still one thing holding the item back.
  const reject = (cause, why) => {
    reasons.push(why);
    if (!causes.includes(cause)) causes.push(cause);
  };

  // RP-273: a scope an item does not carry every listed label for is out of
  // play, not merely held — see `SKIP_CAUSES`'s note on `out-of-scope`. `scope`
  // is expected already-validated here (`selectNext` validates once, up front);
  // `selectionOf`'s own direct callers (tests) pass it well-formed.
  if (scope && Array.isArray(scope.labels) && scope.labels.length > 0) {
    const missing = scope.labels.filter((label) => !labels.includes(label));
    if (missing.length > 0) {
      reject(
        'out-of-scope',
        `out of scope: missing ${missing.join(', ')} (scope.labels: ${scope.labels.join(', ')})`,
      );
    }
  }

  if (ticket.state === 'closed') reject('closed', 'already closed');
  if (ticket.state === 'in-progress') {
    reject('in-progress', 'already in progress — another session may be on it');
  }

  // Belt and braces, and deliberately so. A triage item is a proposal the loop
  // itself wrote; excluding it only by the ABSENCE of a ready marker would mean
  // one careless hand adding that marker closes the loop's feedback path into its
  // own input — the exact circuit the firewall exists to break.
  if (ticket.triage || labels.includes('triage')) {
    reject('triage', 'a triage proposal: promotion to work is a human act');
  }

  if (labels.includes('escalated')) {
    reject('escalated', 'escalated — it is waiting on a human, not on another attempt');
  }

  // RP-618 refusal 1 (design note v2, item c): the opt-in label
  // `runner-owned` is rejected directly, like `parked` or `later` — read
  // straight off the label, never through `lifecycleOf`/`DEFERRAL_LABELS`,
  // because `runnerEligible` (`runner/runner.mjs`) reads the SAME label the
  // other way, and folding it into the deferral vocabulary would couple a
  // human-schedule concept to an automated-ownership one. The bare topic
  // label `runner` alone never reaches this branch.
  if (labels.includes('runner-owned')) {
    reject('runner-owned', 'runner-owned — the runner is working this item; the 1.x loop does not take it');
  }

  // 🔴 INVARIANT 1: blockers resolve from LINKS, never from labels.
  //
  // A `ready`/`blocked` label is a hand-maintained snapshot; the links are the
  // dependency. This matters most in continuous mode, because the loop is what
  // closes the blockers — and nothing updates a dependent's label when its
  // blocker lands. A label-driven loop stalls on work it just unblocked itself,
  // and takes work whose blocker is still open. Both directions have been seen.
  const open = (ticket.blockedBy ?? []).filter((blocker) => !blocker.resolved);
  if (open.length > 0) {
    reject('blocked', `blocked by ${open.map((b) => b.id).join(', ')} (from links, not labels)`);
  }

  // No trigger label means unconditional, not missing data. Work that is
  // genuinely conditional says so.
  // ⚠ **The markers are resolved by the adapter, `auto` first**, so an item
  // carrying BOTH reaches here as `auto` and one recorded declaration takes it.
  // Nothing refuses that combination and no hygiene check reports it — so this
  // branch describes the item as the adapter classified it, and claims nothing
  // about what the item's author wrote. "Never self-taken" would be exactly
  // that claim, and it would be false for the item most likely to carry both:
  // one an owner tightened from auto-gated to human-gated without deleting the
  // old marker, where the silent resolution goes to the LESS restrictive gate.
  // Another repository's item is held, not taken (AR-132). The marker is the
  // adapter's `owner` field; a checkout names itself in `options.owner`.
  const foreign = ownerMismatchOf(ticket, owner);
  if (foreign) reject('owner', `${foreign} — moving or re-marking it is a human act`);

  // RP-221: the tracker's assignee is human ownership authority, read the same
  // way for every adapter. Unassigned is eligible regardless of whether the
  // current actor is known; assigned to the current actor is eligible;
  // assigned to anyone else — or assigned at all while the actor is unknown —
  // is held, never taken.
  const assigned = assigneeMismatchOf(ticket, currentActor);
  if (assigned) {
    reject(
      'assigned',
      `${assigned} — the tracker's assignee decides human ownership; a human ` +
        'reassigns or unassigns it to free it for this run',
    );
  }

  // AR-144: the lifecycle vocabulary, read from the adapter's `lifecycle` and
  // `parked` fields (`lifecycleOf`). `keep-core` never rejects — it is a
  // statement that the item is executable, not a condition on taking it.
  if (ticket.lifecycle === 're-scope') {
    reject(
      're-scope',
      're-scope: the problem is valid but the item is not executable as written — ' +
        'a human rewrites it against the current code and removes the label; the ' +
        'loop never invents the new scope',
    );
  }
  if (ticket.parked === true) {
    const deferral = DEFERRAL_LABELS.find((label) => labels.includes(label)) ?? 'parked';
    reject(
      'deferred',
      deferral === 'parked'
        ? 'parked (deferred): valid work deliberately not active now — a human un-parks it'
        : `${deferral} (deferred): valid work deliberately not active now — this run does not take it`,
    );
  }
  if (ticket.lifecycle === 'obsolete') {
    reject(
      'obsolete',
      'obsolete: a human verdict — a human closes it, with a comment naming the ' +
        'evidence or the replacement; the loop neither takes it nor closes it',
    );
  }

  if (ticket.trigger === 'human') {
    reject(
      'trigger-human',
      'trigger-human: a window, a demand or a "pass" is a human declaration — ' +
        'handed over explicitly, never taken on this marker alone',
    );
  }
  if (ticket.trigger === 'auto') {
    const fired = triggersFired?.[ticket.id];
    if (fired !== true) {
      reject(
        'trigger-auto',
        fired === undefined
          ? 'trigger-auto with no verification of the trigger this run — ' +
            'unverified is not fired'
          : 'trigger-auto and the trigger has not fired',
      );
    }
  }

  return { eligible: reasons.length === 0, reasons, causes };
};

/**
 * The queue-hygiene finding for this item, or null.
 *
 * Reported, never silently corrected: a loop that quietly rewrites the queue's
 * own metadata removes the evidence that the metadata is unreliable.
 */
export const hygieneOf = (ticket, { owner = null } = {}) => {
  const labels = ticket.labels ?? [];
  const open = (ticket.blockedBy ?? []).filter((blocker) => !blocker.resolved);

  const foreign = ownerMismatchOf(ticket, owner);
  if (foreign) {
    return {
      kind: 'owner-mismatch',
      id: ticket.id,
      why: `${foreign} — it sits in this queue but is not this repository's to do`,
    };
  }

  // AR-144: the retired migration marker, and the lifecycle contradictions.
  // Reported, never corrected: which label is the wrong one is a human call.
  if (labels.includes('legacy-backlog') && ticket.state !== 'closed') {
    return {
      kind: 'stale-legacy-backlog-label',
      id: ticket.id,
      why:
        'still carries legacy-backlog, which is retired — it says nothing about ' +
        'whether the work is needed. Re-mark it keep-core, re-scope or obsolete ' +
        '(and parked if deferred); the loop infers none of those from it',
    };
  }
  const lifecycles = lifecycleLabelsOn(labels);
  if (lifecycles.length > 1) {
    return {
      kind: 'contradictory-lifecycle-labels',
      id: ticket.id,
      why:
        `carries ${lifecycles.join(' and ')} at once, and an item has one lifecycle — ` +
        `selection reads the most restrictive (${lifecycleOf(labels).lifecycle}); ` +
        'a human removes the wrong one',
    };
  }
  if (ticket.lifecycle === 're-scope' && ticket.state !== 'closed') {
    return {
      kind: 're-scope-pending',
      id: ticket.id,
      why:
        'marked re-scope: the problem is valid but the item is not executable as ' +
        'written. It waits on a human rewrite against the current code — a ' +
        'quarantine, not a backlog category, so it is reported until the label ' +
        'comes off',
    };
  }

  if (labels.includes('blocked') && open.length === 0) {
    return {
      kind: 'stale-blocked-label',
      id: ticket.id,
      why:
        (ticket.blockedBy ?? []).length === 0
          ? 'labelled blocked with no blocker links at all — a data bug, not a dependency'
          : 'labelled blocked, but every blocker it links to is resolved',
    };
  }
  if (labels.includes('ready') && open.length > 0) {
    return {
      kind: 'stale-ready-label',
      id: ticket.id,
      why: `labelled ready while ${open.map((b) => b.id).join(', ')} still blocks it`,
    };
  }

  const links = ticket.blockedBy ?? [];
  const body = typeof ticket.body === 'string' ? ticket.body : '';

  // Everything below needs the item's text. `null`/'' means the adapter has none
  // (plan-md), which is "cannot answer" and never a pass — see the shape note at
  // the top of this file.
  if (body.trim() === '') return null;

  if (
    SPLIT_IN_BODY.test(body) &&
    links.length >= 2 &&
    open.length === 0 &&
    ticket.state !== 'closed'
  ) {
    return {
      kind: 'split-parent-left-open',
      id: ticket.id,
      why:
        'its body says it was split up, every part it links to is resolved, and it ' +
        'is still open — either it wants closing, or the work it kept is written ' +
        'down nowhere',
      // 🔴 Limit, and the reason this reads the body at all: "every dependency
      // resolved and still open" describes EVERY healthy multi-dependency item
      // from the moment its last blocker lands — including one the queue is about
      // to hand out, and one the loop is working right now. A check that fires on
      // those gets muted, and a muted check reports nothing about anything. The
      // body is the only place the neutral shape carries the word "split", so an
      // adapter without one (plan-md) cannot raise this finding at all.
    };
  }

  if (BLOCKER_IN_BODY.test(body) && links.length === 0) {
    return {
      kind: 'body-claims-unlinked-blocker',
      id: ticket.id,
      why:
        'a dependency line in the body names a blocker the item carries no link ' +
        'for, so selection sees it as unblocked. Either the link is missing or the ' +
        'adapter failed to parse it — worse than a stale label, because this one ' +
        'takes work whose blocker may still be open',
    };
  }

  const broken = brokenLinkIn(body);
  if (broken) {
    return {
      kind: 'broken-document-link',
      id: ticket.id,
      why:
        `the body links to a document with no destination (${broken}) — the item ` +
        'points at context nobody can reach',
      // 🔴 Limit: this core is pure, so it cannot fetch or stat anything. It
      // catches a link that is broken ON ITS FACE — empty, or a placeholder.
      // A link that is well-formed and dead is invisible here, by design.
    };
  }

  const removed = removedDependencyIn(body, ticket);
  if (removed) {
    return {
      kind: 'link-contradicted-by-body',
      id: ticket.id,
      why:
        `body line ${removed.line} declares "The Blocks link ${removed.source} -> ` +
        `${removed.target} is removed", but that dependency is still carried in ` +
        `${removed.direction}. Reconcile the declaration and link before relying on either`,
    };
  }

  return null;
};

/**
 * The default staleness window, in days, for `staleInProgressOf` below. The
 * override key is `options.staleInProgressDays` in `.claude/queue.json` — the
 * same per-queue-tunable convention `DEFAULT_MAX_GATE_ROUNDS` /
 * `options.maxGateRounds` already sets.
 */
export const DEFAULT_STALE_IN_PROGRESS_DAYS = 3;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * RP-223 — an in-progress item whose tracker `updated` timestamp is older
 * than the threshold: advisory hygiene only. No automatic takeover, no
 * automatic reassignment, no heartbeat, no background daemon — a human or
 * controller decides through the tracker, and this function never mutates
 * anything.
 *
 * Pure and `now`-injected (`.claude/rules/node-ts.md`); `now` is an ISO
 * string or an epoch-ms number, and the CLI supplies `Date.now()` at the
 * edge only.
 *
 * `null` when: the item is not `in-progress`; it carries the `escalated`
 * label (left in progress on purpose while it waits on a human — it already
 * has its own signal); or `ticket.updatedAt` is absent or unparseable. The
 * last case is the normal state of the `plan-md` adapter, which carries no
 * per-item timestamp at all — "cannot judge" is the honest answer there,
 * never "assume fresh" and never a crash.
 */
export const staleInProgressOf = (ticket, { now, days } = {}) => {
  if (ticket?.state !== 'in-progress') return null;
  if ((ticket.labels ?? []).includes('escalated')) return null;

  const updatedAt = ticket.updatedAt;
  if (typeof updatedAt !== 'string') return null;
  const updatedMs = Date.parse(updatedAt);
  if (Number.isNaN(updatedMs)) return null;

  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  if (Number.isNaN(nowMs)) return null;

  const threshold =
    typeof days === 'number' && Number.isFinite(days) && days > 0
      ? days
      : DEFAULT_STALE_IN_PROGRESS_DAYS;

  const ageDays = (nowMs - updatedMs) / MS_PER_DAY;
  if (ageDays <= threshold) return null;

  return {
    kind: 'stale-in-progress',
    id: ticket.id,
    why:
      `last updated ${updatedAt}, ${ageDays.toFixed(1)} days ago — over the ` +
      `${threshold} days stale-in-progress threshold. Reassigning it, or ` +
      'moving it back, is a human or controller decision made in the ' +
      'tracker — never automatic.',
  };
};

/**
 * A dependency **line**, matching the convention `github-issues.mjs` parses.
 *
 * Anchoring to the line start is what makes it honest rather than merely narrow.
 * Unanchored, it fired on "this WAS blocked by #7 last week, and #7 landed" and
 * on "nothing is blocked by this item" — then printed a finding asserting a live
 * blocker the body had just denied. A check that reports the opposite of what the
 * text says is worse than no check.
 *
 * Linear: the bounded classes on either side of each boundary are disjoint, so
 * there is no ambiguous split to backtrack over.
 */
const BLOCKER_IN_BODY = /^[-*\t ]{0,4}(?:blocked by|depends on|blocker)[ \t:]{0,8}[#A-Za-z0-9]/im;

// See test/template/queue.test.ts (absent in a generated rig) ›
// "reports its carried outgoing Blocks link that its own body says was removed".
const REMOVAL_ID = '(?:[A-Z][A-Z0-9_]{0,31}-[0-9]{1,16}|#[0-9]{1,16})';
const REMOVED_DEPENDENCY = new RegExp(
  `^[ \\t]{0,4}(?:[-*][ \\t]{1,4})?The[ \\t]{1,8}Blocks[ \\t]{1,8}link[ \\t]{1,8}` +
    `(${REMOVAL_ID})[ \\t]{1,8}->[ \\t]{1,8}(${REMOVAL_ID})[ \\t]{1,8}is[ \\t]{1,8}removed` +
    '(?=[ \\t]{0,8}(?:$|[.;(]))',
  'i',
);
const dependencyId = (value) => String(value).replace(/^#/, '').toUpperCase();
const removedDependencyIn = (body, ticket) => {
  const ownId = dependencyId(ticket.id);
  const outgoingIds = new Set((ticket.blocks ?? []).map(dependencyId));
  const incomingIds = new Set((ticket.blockedBy ?? []).map((link) => dependencyId(link.id)));
  const lines = body.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = REMOVED_DEPENDENCY.exec(lines[index]);
    if (!match) continue;
    const [, source, target] = match;
    const outgoing =
      dependencyId(source) === ownId &&
      outgoingIds.has(dependencyId(target));
    const incoming =
      dependencyId(target) === ownId &&
      incomingIds.has(dependencyId(source));
    if (outgoing || incoming)
      return { source, target, line: index + 1, direction: outgoing ? 'blocks' : 'blockedBy' };
  }
  return null;
};

/** The item saying, in its own words, that it was broken into other items. */
const SPLIT_IN_BODY = /\b(?:split into|split up into|broken into|broken up into|superseded by|subtasks?:)/i;

/**
 * A markdown link, destination captured for a plain-string test afterwards.
 *
 * 🔴 The destination is ONE bounded quantifier on purpose. The obvious regex —
 * `\(\s*(?:TODO|TBD)?\s*\)` — puts two unbounded quantifiers around an optional
 * group, which is `\s*\s*`: a whitespace run with no closing paren is re-split at
 * every position. Measured on this module at 1.7s for 32k spaces and ~7s at the
 * 64k body cap, in a function the loop runs for every item in the queue. That is
 * the same defect, in the same shape, that `github-issues.mjs` records fixing —
 * written out here because remembering it once evidently was not enough.
 */
const LINK = /\[[^\]]{0,120}\]\(([^)]{0,40})\)/;
const PLACEHOLDER = /^(?:TODO|TBD|link|url)$/i;

/** Control bytes stripped: this string is printed to a terminal. */
const printable = (text) => text.replace(/[^\x20-\x7E]/g, '').slice(0, 40);

const brokenLinkIn = (body) => {
  const match = LINK.exec(body);
  if (!match) return null;
  const destination = String(match[1] ?? '').trim();
  if (destination !== '' && !PLACEHOLDER.test(destination)) return null;
  return printable(match[0]);
};

/**
 * The sort among survivors.
 *
 * Unblocking the queue comes first: it keeps the loop fed, which is the whole
 * point of running one. Then the tracker's priority, then creation order — the
 * last tiebreak exists so selection is deterministic rather than incidental.
 */
export const sortCandidates = (tickets) =>
  [...tickets].sort((a, b) => {
    const unblocks = (t) => ((t.blocks ?? []).length > 0 ? 0 : 1);
    if (unblocks(a) !== unblocks(b)) return unblocks(a) - unblocks(b);
    if ((a.priority ?? 999) !== (b.priority ?? 999)) return (a.priority ?? 999) - (b.priority ?? 999);
    return String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''));
  });

/**
 * The tiers a close can record that leave the next elevated item selectable.
 *
 * `normal` is the obvious one. `elevated-prose` is the narrowing: an elevated
 * change every one of whose elevated paths is a document (`state.mjs` decides
 * this from the diff, never from the item's marker). It is still elevated for
 * review — model lane, cold readers, the `human-review` label, the gate sweep —
 * and it does not space the next item, because the ration buys protection from
 * *unreviewed changes compounding overnight* and a document does not run.
 */
const CLEARS_SPACING = new Set(['normal', 'elevated-prose']);

/**
 * Does the last recorded tier leave the elevated ration open?
 *
 * 🔴 **Unknown means the RESTRICTIVE reading, never the permissive one.** Absent
 * is not unknown: `null`/`undefined` is the honest statement that nothing has
 * closed yet — what a fresh checkout with no state file says — and refusing it
 * would make a clone unable to take its first item. Everything else outside the
 * vocabulary holds: the legacy `'elevated'` an older state file still carries, a
 * word in the wrong case, a value that is not a string at all. An `===`
 * comparison against `'elevated-mechanism'` would read every one of those as
 * "nothing elevated closed" and hand out the next elevated item — un-rationing
 * the queue silently, which is the exact failure this seam exists to end.
 *
 * The CLI refuses an out-of-vocabulary tier before selection ever runs
 * (`index.mjs`), so this is the second of two layers rather than the only one —
 * and it is the layer that holds when `selectNext` is called directly.
 */
const clearsSpacing = (lastCompletedTier) =>
  lastCompletedTier === null ||
  lastCompletedTier === undefined ||
  CLEARS_SPACING.has(lastCompletedTier);

/**
 * How many times one branch may enter the review gate before the item stops.
 *
 * 🔴 **Why a cap exists.** Every other stop in `autonomy.md` has something red
 * behind it — a failing check, a conflicting rule, a false premise. A gate that
 * keeps finding fixable prose has nothing red at all, so three strikes never fires
 * and the run has no reason to stop re-entering it. That is not hypothetical: the
 * repository this rulebook was extracted from journalled multi-round gates on single
 * items with the whole suite green throughout, and its `budget` stop arriving "later
 * than it should have".
 *
 * Three is the cap: the second round verifies the first round's fixes, and the
 * third lets a round-2 fix be read once more before the item needs a human. A
 * project that wants a different cap sets `options.maxGateRounds` instead of
 * changing this default.
 */
export const DEFAULT_MAX_GATE_ROUNDS = 3;

/**
 * Is this round allowed, and if not, what stops?
 *
 * Pure, and separate from the counter on disk, because the rule and the storage
 * fail differently: a wrong count is a bug in one file, a wrong rule is a bug in
 * every caller. `gate-rounds.mjs` owns the count; this owns the verdict.
 *
 * `rounds` is the number of rounds **including the one about to run**, so a cap of
 * 2 allows rounds 1 and 2 and refuses 3.
 *
 * The refusal is `documented-stall`, and what its diagnosis can contain is narrower
 * than the name suggests: the previous rounds' blockers are not persisted anywhere, so
 * what survives a compaction is the round count. The `loop` skill states the gap; do
 * not write this as if the blockers were available.
 *
 * It is deliberately NOT in `SKIP_CAUSES`: those are reasons an item was passed over
 * during selection, and this is a reason a task ends. One vocabulary holding both
 * would make every sentence about either one wrong.
 */
export const gateRoundVerdict = (rounds, max = DEFAULT_MAX_GATE_ROUNDS) => {
  // A cap under 1 refuses the FIRST round, which turns the gate off rather than
  // bounding it — the opposite of what this is for. Fail loudly on the
  // configuration rather than quietly on every PR.
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(
      `maxGateRounds must be an integer of at least 1, got ${JSON.stringify(max)}. ` +
        'A cap below 1 would refuse the first gate round, which disables the gate ' +
        'instead of bounding it.',
    );
  }
  const exceeded = rounds > max;
  return { rounds, max, exceeded, stop: exceeded ? 'documented-stall' : null };
};

/**
 * Pick the next item, or explain why nothing was taken.
 *
 * The elevated tier is rationed by **spacing, not counting**: a per-run count is
 * meaningless when the run has no end. Never two mechanism-touching elevated
 * items back to back — one unreviewed schema or permissions change is
 * recoverable; a chain of them compounding overnight is not.
 */
export const selectNext = (
  tickets,
  {
    lastCompletedTier = null,
    triggersFired = null,
    owner = null,
    currentActor = null,
    scope = null,
  } = {},
) => {
  // Validated once, up front, so a malformed scope throws even against an
  // empty ticket list rather than surfacing only once something is offered.
  const validatedScope = validateScope(scope);
  const skipped = [];
  const candidates = [];

  for (const ticket of tickets) {
    const selection = selectionOf(ticket, { triggersFired, owner, currentActor, scope: validatedScope });
    if (!selection.eligible) {
      skipped.push({
        id: ticket.id,
        reason: selection.reasons.join('; '),
        causes: selection.causes,
        deferral:
          selection.causes.includes('deferred')
            ? DEFERRAL_LABELS.find((label) => (ticket.labels ?? []).includes(label)) ?? 'parked'
            : null,
      });
      continue;
    }
    if (ticket.tier === 'elevated' && !clearsSpacing(lastCompletedTier)) {
      skipped.push({
        id: ticket.id,
        reason:
          `elevated, and the last completed change (${JSON.stringify(lastCompletedTier)}) ` +
          'did not clear the ration — never two back to back. Land a normal item, or ' +
          'an elevated change that is only prose, on a healthy runtime first.',
        causes: ['spacing'],
      });
      continue;
    }
    candidates.push(ticket);
  }

  const [ticket = null] = sortCandidates(candidates);
  return { ticket, skipped, candidates: candidates.length };
};

/**
 * Revalidation at SELECT — is the item the run is about to take the item the
 * last take-up saw? This is compatibility EVIDENCE only: claim fingerprints
 * are the sole authority for scope and commentary drift.
 *
 * The snapshot is the ticket's `updatedAt` marker as recorded at the previous
 * take-up in THIS run (`run-state.mjs` › recordTakeUp). One string compare on
 * the tracker's last-modified field, no second network call — the unchanged
 * case costs nothing. That the field moves on every edit, comment and status
 * change is the tracker's contract, assumed here and not checked.
 *
 * 🔴 **`changed` is three-valued, and `null` is the honest one.** An adapter
 * with no marker (`plan-md`) cannot say "unchanged"; it can only say it did not
 * look. Collapsing that into `false` would report a blind spot as a pass, which
 * is the one thing an evidence log must never do. `true` is reserved for a
 * marker that moved: a first sight (no snapshot yet) is `false` with the baseline
 * recorded, not a change.
 *
 * It deliberately returns no `source` and no `action`. Adding either would
 * restore the marker as a second decision engine beside `.rig/claims/`.
 */
export const takeUpEvidenceOf = ({ ticket, snapshot = null }) => {
  const to = typeof ticket?.updatedAt === 'string' ? ticket.updatedAt : null;
  const from = typeof snapshot === 'string' ? snapshot : null;
  return { changed: to === null ? null : from !== null && from !== to, task: { from, to } };
};

/**
 * Split the skipped records into the ones holding takeable work back and the
 * ones that are simply out of play.
 *
 * 🔴 **A parked cause outranks a holding one, per record** — and this precedence
 * is the whole mechanism, not a detail. An escalated item is left CLAIMED on
 * purpose (`escalate` labels it and nothing more), so on a tracker-backed
 * adapter it arrives carrying `['in-progress', 'escalated']`. Let the holding
 * cause win and every escalated item reads as "another session will finish it" —
 * an item no session is on, which only a human clears — and `queue-empty` is
 * unreachable from the first escalation onward. That is the exact defect this
 * split exists to remove, one label over.
 *
 * The rule generalises past that case: a parked cause says the item does not
 * come back into play without a human, and that outlasts any condition which
 * would clear on its own.
 *
 * A record with no cause this module recognises counts as **held**: it is the
 * reading that stops rather than the one that declares the queue drained, and an
 * unclassified skip is exactly where a wrong declaration would come from.
 *
 * Bounded by construction: one forward pass, no recursion, and every array it
 * builds is bounded by the input it walks.
 */
const partitionSkipped = (skipped) => {
  const held = [];
  const parked = [];
  for (const skip of skipped) {
    const causes = Array.isArray(skip?.causes) ? skip.causes : [];
    const parking = causes.find(
      (cause) => SKIP_CAUSES.includes(cause) && !HOLDING_CAUSES.includes(cause),
    );
    if (parking) {
      parked.push(parking);
      continue;
    }
    held.push(causes.find((cause) => HOLDING_CAUSES.includes(cause)) ?? 'an unnamed filter');
  }
  return { held, parked };
};

/**
 * "3 X, 1 Y" — a list of causes counted, as a partition.
 *
 * Each item counts ONCE, under the one cause it was classified by, so the parts
 * foot to the total beside them. Counting it under every cause it carries would
 * read as a breakdown and silently sum past that number.
 *
 * Bounded by construction: one forward pass, and a tally whose key set is the
 * closed vocabulary plus one bucket for a record that carries no tag at all.
 */
const breakdownOf = (causes, label = (count, tag) => `${count} ${tag}`) => {
  const tally = new Map();
  for (const cause of causes) tally.set(cause, (tally.get(cause) ?? 0) + 1);
  return [...tally.entries()]
    .sort(([tagA, countA], [tagB, countB]) => countB - countA || tagA.localeCompare(tagB))
    .map(([tag, count]) => label(count, tag))
    .join(', ');
};

const heldBreakdown = (held) => breakdownOf(held, (count, tag) => `${count} held by ${tag}`);

/**
 * The parked pile, named rather than left to grow unseen.
 *
 * Reported beside the held count and never summed with it: they ask the owner
 * for different things, and one number covering both would ask for neither.
 *
 * It names the causes the pile actually carries rather than the vocabulary it
 * could have carried. A fixed list would announce `closed` — which no adapter
 * can present, since every one of them drops closed items before selection —
 * while staying silent about which of the reachable ones this pile is made of.
 *
 * It also stops at what it can see. How the pile GROWS differs per adapter (see
 * `HOLDING_CAUSES` above), so a line claiming one mechanism would be false on
 * another, and the stop line is not where that belongs.
 */
const parkedNote = (parked) => {
  const nonScope = parked.filter((cause) => cause !== 'out-of-scope');
  return nonScope.length === 0
    ? ''
    : ` A further ${nonScope.length} item(s) are parked — ${breakdownOf(nonScope)}. ` +
      'Those are not work this run can take and they wait on a human, never on ' +
      'time' +
      (nonScope.includes('obsolete')
        ? '; an obsolete item waits on a human close with a comment naming the ' +
          'evidence or the replacement, which the loop never writes'
        : '') +
      '.';
};

const scopeNote = (parked) => {
  const excluded = parked.filter((cause) => cause === 'out-of-scope').length;
  return excluded === 0
    ? ''
    : ` ${excluded} item(s) fall outside the configured scope; change the scope to select ` +
      'work from another release or board.';
};

/**
 * The trigger remedies, composed from the tags actually present.
 *
 * 🔴 **Why this is a function and not a sentence.** The two trigger kinds hold an
 * item back through different mechanisms and are freed by different acts: an
 * `auto` item waits for a declaration to be RECORDED, a `human` item is never
 * self-taken at all and only a human editing the item's own marker frees it.
 * When one cause tag stood for both, every fixed sentence keyed off it was
 * wrong for one kind — the clause was rewritten three times, each revision
 * repairing one sub-case and leaving the other, until the tags were split. So
 * the remedy now follows the pile: unreachable unless the tag that earns it is
 * in it, which makes a one-sided line structurally unavailable rather than
 * merely discouraged.
 *
 * The cost of getting this wrong is not a confusing sentence. Told to record a
 * declaration for a `human` item, an operator runs a command that reports
 * success, changes nothing, and — under an adapter whose ids are list positions
 * — leaves a live record that arms whatever occupies that slot next.
 */
const triggerNote = (held) => {
  const auto = held.includes('trigger-auto');
  const human = held.includes('trigger-human');
  if (!auto && !human) return '';
  return (
    ' A trigger is the exception, and the two kinds are freed differently:' +
    (auto
      ? ' a trigger-auto item waits for the declaration to be RECORDED — ' +
        '`node .claude/scripts/run-state.mjs trigger <item-id>` — so waiting it ' +
        'out waits forever;'
      : '') +
    (human
      ? ' an item held as trigger-human is not freed by recording a declaration ' +
        "— that does nothing here; only a human changing the item's own marker " +
        'frees it;'
      : '') +
    ' both are declarations, not delays.'
  );
};

/**
 * The owner remedy (AR-132), present only when the pile carries the tag: an item
 * another repository owns is freed by a human moving or re-marking it — never by
 * waiting, and never by refilling this queue.
 */
const ownerNote = (held) =>
  held.includes('owner')
    ? ' An item held as owner belongs to another repository (its `owner-<name>` ' +
      "label is not this checkout's `options.owner`): a human moves it to that " +
      "repository's queue or re-marks it; nothing this checkout does frees it."
    : '';

/**
 * The lifecycle remedies (AR-144), each present only when its tag is in the pile.
 * The remedy is determined by the item's own marker — neither time nor
 * interleaving frees it. The loop must not perform a human remedy: rewriting a
 * `re-scope` item authors its own work, and un-parking a parked item is a
 * scheduling decision.
 */
const lifecycleNote = (held, skipped) =>
  (held.includes('re-scope')
    ? ' An item held as re-scope is valid work that is not executable as written: ' +
      'a human rewrites it against the current code and removes the label; the ' +
      'loop never invents the new scope.'
    : '') +
  (held.includes('deferred')
    ? (() => {
        const deferred = skipped
          .filter((skip) =>
            Array.isArray(skip?.causes) &&
            skip.causes.includes('deferred') &&
            !skip.causes.some((cause) => SKIP_CAUSES.includes(cause) && !HOLDING_CAUSES.includes(cause)),
          )
          .map((skip) => skip.deferral ?? 'parked');
        const onlyFrozenOrLater = deferred.length > 0 && deferred.every((label) => label !== 'parked');
        return onlyFrozenOrLater
          ? ` An item held as deferred is valid work deliberately not active now. ${[...new Set(deferred)].join(' and ')} items are deferred for their own item-level reason. Nothing this run does frees it.`
          : ' An item held as deferred is valid work deliberately not active now. A parked ' +
              'item needs human un-parking; frozen and later items are deferred for their own ' +
              'item-level reason. Nothing this run does frees it.';
      })()
    : '');

/**
 * The assignee remedy (RP-221), present only when the pile carries the tag: an
 * item assigned to someone other than the current actor — or assigned at all
 * while the actor is unknown — is freed only by a human reassigning or
 * unassigning it in the tracker; never by waiting, and never by refilling
 * this queue.
 */
const assignedNote = (held) =>
  held.includes('assigned')
    ? " An item held as assigned belongs to someone else per the tracker's own " +
      'assignee field: a human reassigns or unassigns it; nothing this run does ' +
      'frees it.'
    : '';

/**
 * Should the whole run stop? Checked in severity order, because a regression must
 * not be reported as an empty queue.
 *
 * A per-task stop (three strikes, invariant conflict, a blocking reviewer
 * verdict) does NOT end the run — escalate that item and take the next one. Only
 * the conditions here end it.
 */
export const stopConditionOf = ({
  candidates = 0,
  skipped = [],
  lastDeployVerdict = null,
  consecutiveEscalations = 0,
  killSwitch = false,
  revalidationHold = null,
  budgetExhausted = false,
  queueReadable = true,
} = {}) => {
  if (!queueReadable) {
    return {
      kind: 'queue-unreadable',
      success: false,
      stopClass: RUN_STOP_CLASS['queue-unreadable'],
      why:
        'the queue could not be read. Stop and say so — never fall back to memory ' +
        'or to a stale copy for a queue; a remembered queue is how a loop works on ' +
        'items that no longer exist.',
    };
  }
  if (lastDeployVerdict === 'REGRESSION') {
    return {
      kind: 'runtime-regression',
      success: false,
      stopClass: RUN_STOP_CLASS['runtime-regression'],
      why:
        'the deployed surface came back unhealthy. Deploy the revert first, ' +
        'diagnose second, and start no new work on top of it — a regression ' +
        'compounds into everything built above it.',
    };
  }
  if (killSwitch) {
    return {
      kind: 'kill-switch',
      success: true,
      stopClass: RUN_STOP_CLASS['kill-switch'],
      why:
        'the kill switch is set. Stop at the current task boundary: finish it, ' +
        'push the branch, open the PR, write the journal entry, exit. Losing ' +
        'in-flight work is not what stopping cleanly means.',
    };
  }
  if (revalidationHold) {
    return {
      kind: 'revalidation-hold',
      success: false,
      stopClass: RUN_STOP_CLASS['revalidation-hold'],
      why:
        `${revalidationHold.ticket} stopped at ${revalidationHold.checkpoint}: ` +
        `${revalidationHold.result} (${revalidationHold.detectionId}). Resolve that ` +
        'detection before selecting more work in this run.',
    };
  }
  if (consecutiveEscalations >= 2) {
    return {
      kind: 'repeated-escalation',
      success: false,
      stopClass: RUN_STOP_CLASS['repeated-escalation'],
      why:
        'two tasks in a row hit a wall, so the third likely will too — the wall is ' +
        'systemic rather than task-local. This is the main guard against grinding a ' +
        'broken assumption for hours.',
    };
  }
  if (budgetExhausted) {
    return {
      kind: 'budget',
      success: true,
      stopClass: RUN_STOP_CLASS.budget,
      why:
        'the declared budget cannot plausibly fit another task. Stop now rather ' +
        'than starting something that will be abandoned half-done.',
    };
  }
  if (candidates === 0) {
    const { held, parked } = partitionSkipped(skipped);
    if (held.length > 0) {
      return {
        kind: 'nothing-selectable',
        success: true,
        stopClass: null,
        why:
          `${held.length} item(s) are takeable work held back right now — ` +
          `${heldBreakdown(held)}.${parkedNote(parked)}${scopeNote(parked)} This is NOT an empty queue, ` +
          'and the two ask for opposite things: an empty queue wants refilling, ' +
          'whereas this one still holds work. Spacing clears when a normal item ' +
          'lands, a blocker when its item closes, in-progress when the other ' +
          `session finishes.${triggerNote(held) + ownerNote(held) + lifecycleNote(held, skipped) + assignedNote(held)} Otherwise the action is to ` +
          'interleave or to wait, never to refill and never to invent work.',
      };
    }
    if (parked.includes('out-of-scope')) {
      return {
        kind: 'queue-empty',
        success: true,
        stopClass: null,
        why:
          `no item is selectable within the configured scope.${scopeNote(parked)}` +
          `${parkedNote(parked)} This is a legitimate end of session for this scope; ` +
          'do not invent work.',
      };
    }
    return {
      kind: 'queue-empty',
      success: true,
      stopClass: null,
      why:
        'no item survives the filters and nothing is merely held back — the queue ' +
        `is genuinely out of work.${parkedNote(parked)}${scopeNote(parked)} This is a legitimate end of ` +
        'session, not an invitation to refactor: **do not invent work**. Refilling ' +
        "the queue is the owner's job.",
    };
  }
  return null;
};

/**
 * The stable fingerprint of an improvement proposal.
 *
 * Under a scheduler against a finite queue the most common stops are the two that
 * hand out nothing — "queue empty" and "nothing selectable"; twenty such stops
 * must produce ONE proposal with a count of twenty, not twenty proposals. Dedupe
 * by fingerprint, then increment.
 */
export const fingerprintOf = ({ finding, part, change }) =>
  [finding, part, change]
    .map((piece) =>
      String(piece ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40),
    )
    .join(':');

/**
 * The already-filed proposal carrying this fingerprint, or null.
 *
 * Pure and shared by every adapter, so the dedupe DECISION is testable without a
 * tracker, a credential or a network call — and so the three adapters cannot drift
 * into three different answers. Candidates are `{ id, body }`.
 */
export const duplicateOf = (item, candidates = []) =>
  (Array.isArray(candidates) ? candidates : []).find((candidate) =>
    String(candidate?.body ?? '').includes(item.fingerprint),
  ) ?? null;

/**
 * The four parts a proposal must name. A proposal missing any of them is not
 * ready to file — and the cap of three elsewhere is the mechanism, not a budget:
 * an unbounded improvement list is another diary, and three forces a choice.
 */
export const validateProposal = (proposal) => {
  const missing = ['finding', 'part', 'change', 'proof'].filter((key) => !proposal?.[key]);
  if (missing.length > 0) {
    throw new Error(
      `a proposal must name all four parts; missing: ${missing.join(', ')}. ` +
        '(finding it came from, part to change, the change itself, and how the next ' +
        'run would prove it worked)',
    );
  }
  checkInferenceAgainstMeasurement(proposal);
  return proposal;
};

/**
 * What a proposal MEASURED and what it INFERRED from that, as two paired
 * optional fields (AR-142).
 *
 * A proposal whose premise was never true had no check at filing, only at
 * take-up: AR-124 was filed, promoted and claimed before anyone found that its
 * platform conclusion rested on a probe that had touched one hook. So the two
 * halves are named separately, and an inference that cites a path the
 * measurement does not cite is refused here, with both fields and the path
 * named — the author has to either measure that surface or stop claiming it.
 *
 * A "surface" is a cited path, read by `citedPathsOf`: a text scan, so a
 * surface named indirectly ("the platform") is invisible to this check — it
 * catches the path-shaped overreach and nothing subtler. Neither field given
 * files as before; one without the other is refused, because a measurement
 * without its inference (or the reverse) is exactly the half-formed shape the
 * pairing exists to make visible.
 */
const checkInferenceAgainstMeasurement = ({ measured, inferred } = {}) => {
  const has = (value) => typeof value === 'string' && value.trim().length > 0;
  if (!has(measured) && !has(inferred)) return;
  if (!has(measured) || !has(inferred)) {
    const present = has(measured) ? 'measured' : 'inferred';
    const absent = has(measured) ? 'inferred' : 'measured';
    throw new Error(
      `a proposal that names what it ${present} must also name what it ${absent}: ` +
        `\`${present}\` is given and \`${absent}\` is not — the two are a pair`,
    );
  }
  const touched = new Set(citedPathsOf(measured));
  const overreach = citedPathsOf(inferred).filter((path) => !touched.has(path));
  if (overreach.length > 0) {
    throw new Error(
      `a proposal's inference names a surface its measurement did not touch: ` +
        `\`inferred\` cites ${overreach.join(', ')}, which \`measured\` does not. ` +
        'Measure that surface, or keep the inference inside what was measured.',
    );
  }
};

/**
 * The commit a proposal was measured against, read back out of its body — or
 * null when the body carries none (AR-116).
 *
 * Seven to forty hex characters, after the literal `asOf: `. An absent marker is
 * `null`, never "HEAD": the hygiene finding for it is "unanswerable", and a
 * default that quietly said "current" is the failure this field exists to name.
 */
const AS_OF_IN_BODY = /(?:^|[\s(`"'])asOf: ([0-9a-f]{7,40})(?![0-9a-z])/;

export const asOfOf = (body) => {
  const text = typeof body === 'string' ? body : '';
  const match = AS_OF_IN_BODY.exec(text.slice(0, 20_000));
  return match ? match[1] : null;
};

/**
 * The repository paths a proposal's text cites, in order of first mention.
 *
 * A path here is a token ending in a source or document extension, with any
 * directory prefix — `queue/core.mjs`, `.claude/rules/workflow.md`,
 * `journal/2026-08.md`. It is a text scan, so a path named indirectly ("the
 * router") is invisible, and a bare word with an extension counts even when it
 * is not a file — the finding it feeds says "possibly", for exactly this reason.
 *
 * Bounded: one pass over at most 20 000 characters, at most 200 matches.
 */
const PATH_IN_TEXT =
  /(?<![\w./-])((?:[\w.-]+\/)*[\w-][\w.-]*\.(?:mjs|cjs|js|ts|tsx|md|mdx|json|ya?ml|sh|txt))(?![\w/])/g;

export const citedPathsOf = (text) => {
  const source = (typeof text === 'string' ? text : '').slice(0, 20_000);
  const seen = new Set();
  let match;
  while (seen.size < 200 && (match = PATH_IN_TEXT.exec(source)) !== null) {
    seen.add(match[1]);
  }
  PATH_IN_TEXT.lastIndex = 0;
  return [...seen];
};

/**
 * Has the code a proposal describes moved since the proposal was written?
 *
 * Pure: `changedSince` is the list of paths git reports changed between `asOf`
 * and `head`, or `null` when git could not answer — an unknown commit, a
 * shallow clone, no checkout at all. The caller runs git; this decides.
 *
 * Why it exists: AR-47 and AR-87 both escalated PREMISE FALSE because the merge
 * that falsified each landed after the proposal was filed, and selection hands
 * out the oldest proposal first. Nothing on the item said which commit the
 * finding described, so nothing could say it had been overtaken.
 *
 * Every answer short of "clean" is a finding. A proposal without `asOf` is
 * reported as unanswerable, never as current; one citing no path cannot be
 * checked by path and says so; a git that could not diff is reported as such.
 * Silence means: filed against HEAD, or every cited path unchanged since.
 */
export const overtakenOf = ({ id, asOf = null, citedPaths = [], head = null, changedSince = null }) => {
  if (!asOf) {
    return {
      kind: 'proposal-asof-missing',
      id,
      why:
        'the proposal does not say which commit it was measured against, so whether ' +
        'the code it describes has moved since cannot be answered — unanswerable, ' +
        'not clean',
    };
  }
  const paths = Array.isArray(citedPaths) ? citedPaths : [];
  if (paths.length === 0) {
    return {
      kind: 'proposal-cites-no-path',
      id,
      why:
        `measured against ${asOf}, but its text names no repository path, so a change ` +
        'that overtook it cannot be seen by path — read it before acting on it',
    };
  }
  const current = typeof head === 'string' && (head.startsWith(asOf) || asOf.startsWith(head));
  if (current) return null;
  if (changedSince === null) {
    return {
      kind: 'proposal-asof-unanswerable',
      id,
      why:
        `git could not list what changed since ${asOf} — an unknown commit, a shallow ` +
        'clone, or no checkout — so whether the proposal was overtaken is unanswered',
    };
  }
  // By suffix on a path boundary, because findings cite the way people write —
  // `queue/core.mjs` for `.claude/scripts/queue/core.mjs` — and an exact match
  // would read that citation as clean, the one direction of miss this exists to
  // prevent. `x/not-core.mjs` is not a match for `core.mjs`.
  const moved = changedSince.filter((changed) =>
    paths.some((cited) => changed === cited || changed.endsWith(`/${cited}`)),
  );
  if (moved.length === 0) return null;
  return {
    kind: 'proposal-possibly-overtaken',
    id,
    why:
      `measured against ${asOf}, and ${moved.join(', ')} changed since — re-read the ` +
      'proposal against the code before taking it; its premise may have rotted',
  };
};
