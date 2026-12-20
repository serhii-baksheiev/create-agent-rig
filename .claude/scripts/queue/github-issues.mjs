// Queue adapter: issues in the project's own repository, via the `gh` CLI.
//
// The upgrade from `plan-md` once a project has a remote: issues carry per-item
// state, a comment thread, labels and — crucially — a dependency that can be
// written down and then READ FRESH, which is what invariant 1 needs.
//
// How a dependency is expressed here: a line in the issue body naming the blocker.
//
//     Blocked by #7
//     Depends on #9
//
// That is a **link, not a label**: the line names the blocker, and the blocker's
// own current state decides whether this item is takeable. A `blocked` label would
// be a snapshot that nothing updates when the blocker lands; this cannot go stale,
// because it is re-resolved from the blockers themselves on every selection.
import { execFileSync } from 'node:child_process';
import { duplicateOf, fingerprintOf, lifecycleOf, ownerOfLabels, validateProposal } from './core.mjs';
import { withAsOf } from './as-of.mjs';
import { admitClaim } from '../lib/claim-admission.mjs';
import { recordEscalation, recordItemClosed, recordTakeUp } from '../run-state.mjs';
import { recordClaimTransition } from '../lib/claim-records.mjs';
import { GH_CHILD_TIMEOUT_MS } from '../lib/gh.mjs';

export const name = 'github-issues';
export const claimedState = 'in-progress';

const RUNNER_OWNED_LABEL = 'runner-owned';
const GITHUB_ISSUE_ID = /^[1-9]\d*$/;

const runnerLabelRemovalOf = (ticket, label) => {
  const id = String(ticket?.id ?? '');
  return GITHUB_ISSUE_ID.test(id) && label === RUNNER_OWNED_LABEL ? id : null;
};

/**
 * A dependency line, and everything after the keyword on it.
 *
 * Two defects fixed here at once. It used to anchor `$` right after the number,
 * so `Blocked by #7, waiting on design` matched nothing and the dependent read as
 * unblocked — a silent miss, not a safe failure. And `\s*:?\s*` put two unbounded
 * quantifiers side by side, which backtracks quadratically: a 64k issue body that
 * matched the keyword but never reached a `#` cost ~13s, and the queue is re-read
 * on every task, so anyone able to open an issue could tax every selection.
 */
const BLOCKED_BY = /^[ \t]*(?:blocked by|depends on|blocker)[ \t:]*(.*)$/gim;
const ISSUE_REF = /#(\d+)/g;
const PRIORITY = /^(?:priority[:-]|p)(\d+)$/i;

const labelNames = (issue) =>
  (issue?.labels ?? []).map((label) => (typeof label === 'string' ? label : (label?.name ?? '')));

/**
 * RP-221 round 2 — an `assignees` entry PRESENT but with no readable `login`
 * (a partially-deleted or app-installed assignee entry can carry this shape)
 * is never dropped the way an ABSENT entry is: dropping it folded "assigned,
 * but unreadable" onto the exact same list an issue with NO assignees
 * produces. `UNREADABLE_ASSIGNEE` is a control character no real GitHub
 * login ever contains, so it can never equal a resolved actor's login and
 * always reads as a mismatch (`invariants.md`: present-but-unreadable is the
 * refusal case, not the fail-open one).
 */
const UNREADABLE_ASSIGNEE = '\u0000rp221-unreadable-github-assignee';

/** The assignee logins GitHub carries on an issue, as `assignees: [{ login }]`. */
const assigneeLogins = (issue) =>
  (issue?.assignees ?? []).map((assignee) => {
    const login = typeof assignee === 'string' ? assignee : assignee?.login;
    return typeof login === 'string' && login !== '' ? login : UNREADABLE_ASSIGNEE;
  });

/** The blocker ids this issue's body links to — several per line is fine. */
export const blockerIdsOf = (issue) => {
  const ids = [];
  for (const line of String(issue?.body ?? '').matchAll(BLOCKED_BY)) {
    for (const ref of String(line[1] ?? '').matchAll(ISSUE_REF)) ids.push(ref[1]);
  }
  return [...new Set(ids)];
};

/**
 * Map one issue onto the neutral Ticket shape.
 *
 * `states` maps a blocker id to its state, as read in the same pass. A blocker
 * whose state is not in the map counts as UNRESOLVED: "I could not look" must
 * never resolve to "it is fine".
 */
export const toTicket = (issue, states = {}) => {
  const labels = labelNames(issue);
  const priorityLabel = labels.map((label) => PRIORITY.exec(label)).find(Boolean);
  const comments = Array.isArray(issue.comments) ? issue.comments : [];
  const assignees = assigneeLogins(issue);

  return {
    id: String(issue.number),
    title: issue.title,
    url: issue.url ?? null,
    state:
      String(issue.state ?? '').toUpperCase() === 'CLOSED'
        ? 'closed'
        : labels.includes('in-progress')
          ? 'in-progress'
          : 'open',
    labels,
    tier: labels.includes('human-review') ? 'elevated' : 'normal',
    blockedBy: blockerIdsOf(issue).map((id) => ({
      id,
      resolved: String(states[id] ?? '').toUpperCase() === 'CLOSED',
    })),
    blocks: [],
    priority: priorityLabel ? Number(priorityLabel[1]) : 999,
    createdAt: issue.createdAt ?? null,
    // Compatibility evidence only; `.rig/claims/` fingerprints decide drift.
    updatedAt: issue.updatedAt ?? null,
    // The body travels on the neutral shape so the hygiene checks live in one
    // place (core.mjs) instead of once per adapter. This adapter also parses it
    // internally for blocker links — the two readings are independent on
    // purpose: that is exactly the disagreement `body-claims-unlinked-blocker`
    // exists to surface.
    body: typeof issue.body === 'string' ? issue.body : null,
    commentary: {
      count: comments.length,
      ids: comments
        .map((comment) => comment?.id)
        .filter((id) => id !== undefined && id !== null)
        .map(String),
      // GitHub CLI expands `comments` to `comments(first: 100)` but exposes no
      // total or pageInfo beside the resulting array. Fewer than 100 proves the
      // first page was also the last; exactly 100 cannot prove there is no 101st
      // comment and must fail closed rather than fingerprint a partial thread.
      complete: Array.isArray(issue.comments) && comments.length < 100,
    },
    triage: labels.includes('triage'),
    trigger: labels.includes('trigger-auto')
      ? 'auto'
      : labels.includes('trigger-human')
        ? 'human'
        : null,
    // The repository this item belongs to (AR-132): `owner-<name>`, or null.
    owner: ownerOfLabels(labels),
    // The lifecycle and the scheduling flag (AR-144), read above the seam.
    ...lifecycleOf(labels),
    // RP-221: GitHub allows several assignees; `null` when there are none, so
    // an empty `assignees: []` reads as unassigned rather than as a mismatch
    // nothing can ever satisfy.
    assignee: assignees.length > 0 ? assignees : null,
  };
};

/**
 * blocker id → the ids it blocks. Feeds the sort rule that puts an item which
 * unblocks others first: unblocking the queue is what keeps the loop fed.
 */
export const blocksIndex = (issues) => {
  const index = {};
  for (const issue of issues) {
    for (const blockerId of blockerIdsOf(issue)) {
      (index[blockerId] ??= []).push(String(issue.number));
    }
  }
  return index;
};

/**
 * RP-255: every `gh` child this adapter spawns is bounded below this project's
 * own 15 s vitest testTimeout. Measured on hosted windows-e2e (2026-09-24,
 * master run 36007012256), a healthy cold `gh` start runs ~5-7 s steady; the
 * same runner stalled past 15 s in 4 of 11 `currentActor` runs. 10 s sits
 * comfortably above a healthy start and strictly below the case budget, so a
 * hung `gh` fails the child closed instead of taking the whole vitest case
 * (and, unattended, the whole selection) down with it. `GH_CHILD_TIMEOUT_MS`
 * itself is shared — RP-531 — not declared here.
 */

/**
 * Run `gh` and return its raw output.
 *
 * The write commands — `issue edit|close|comment|create` — have **no `--json`
 * flag**; they print plain text (an issue URL, or `✓ Closed issue #12`). Parsing
 * that as JSON threw *after* the mutation had already been applied, which was the
 * worst possible shape of failure: `escalate()` posted its diagnosis and then died
 * before adding the label that keeps the item out of the next selection, so the
 * loop re-picked the stuck task — the exact thing this adapter documents as
 * prevented. So JSON parsing now happens only where JSON is actually produced.
 *
 * Bounded by `GH_CHILD_TIMEOUT_MS` (RP-255): a killed-on-timeout child is
 * rethrown as an error naming `gh`, its arguments and the bound, rather than
 * node's bare "Command failed" — every caller that already turns a thrown
 * error into a fail-closed result (`currentActor`) keeps doing so; every
 * other caller still throws, exactly as it did before this child could time
 * out at all. Only `error.code === 'ETIMEDOUT'` is a genuine timeout — an
 * oversized response (`ENOBUFS`, over `execFileSync`'s default 1 MiB
 * `maxBuffer`) or the child dying on its own external signal also sets
 * `error.signal`, and both are rethrown unchanged rather than reported as a
 * timeout (code-reviewer B1, PR #321).
 *
 * This bound also covers the mutating calls — `issue edit --add-label`,
 * `issue close`, `issue comment`, `issue create` — not only the reads. A
 * mutating call killed at the bound may already have applied its write
 * before the child died, so a thrown timeout from one of those call sites is
 * an ambiguous outcome for the caller: it cannot tell "nothing happened" from
 * "the write landed and the confirmation was lost" (see `claim()`'s and
 * `close()`'s own docs for how each caller currently handles that).
 */
const ghText = (args) => {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GH_CHILD_TIMEOUT_MS,
    });
  } catch (error) {
    if (error?.code === 'ETIMEDOUT') {
      throw new Error(
        `gh ${args.join(' ')} did not complete within ${GH_CHILD_TIMEOUT_MS}ms and was killed`,
        { cause: error },
      );
    }
    throw error;
  }
};

const ghJson = (args) => JSON.parse(ghText(args));

const FIELDS = 'number,title,body,state,labels,url,createdAt,updatedAt,comments,assignees';

/**
 * A `--state` (or triage) window that came back exactly at its cap: older
 * items may have been left unread, and a window this shape cannot tell the
 * difference from a repository that happens to have exactly `limit` items.
 * See queue-github-pagination.test.ts (absent in a generated rig) ›
 * "a --state %s window that comes back exactly at the limit is announced on
 * stderr" and › "a triage window that comes back exactly at the cap (100) is
 * announced on stderr".
 */
const announceCap = (label, limit) => {
  process.stderr.write(
    `github-issues: ${label} window capped at ${limit} issues — older ${label} items may be missing; raise limit\n`,
  );
};

// --- the adapter contract ------------------------------------------------------

/**
 * Every open issue, mapped and cross-linked.
 *
 * Deliberately queries fresh on every call and never caches: the queue changes as
 * the loop itself closes items and unblocks their dependents.
 *
 * Open and closed issues are read as two separate `--state` windows rather
 * than one shared `--state all` window: a shared window lets closed history
 * push an older open issue out of it, which used to be silent. See
 * queue-github-pagination.test.ts (absent in a generated rig) › "keeps an
 * older OPEN issue even when 100 CLOSED issues would fill a shared window".
 */
const listWindows = (limit) => {
  const openIssues = ghJson(['issue', 'list', '--state', 'open', '--limit', String(limit), '--json', FIELDS]);
  if (openIssues.length === limit) announceCap('open', limit);
  const closedIssues = ghJson([
    'issue',
    'list',
    '--state',
    'closed',
    '--limit',
    String(limit),
    '--json',
    FIELDS,
  ]);
  if (closedIssues.length === limit) announceCap('closed', limit);
  return { openIssues, raw: [...openIssues, ...closedIssues] };
};

export const listEligible = ({ limit = 100, issues = null } = {}) => {
  let raw;
  let openIssues = null;
  if (issues) {
    raw = issues;
  } else {
    ({ openIssues, raw } = listWindows(limit));
  }
  const states = Object.fromEntries(raw.map((issue) => [String(issue.number), issue.state]));
  const blocks = blocksIndex(raw);
  const eligible =
    openIssues ?? raw.filter((issue) => String(issue.state ?? '').toUpperCase() !== 'CLOSED');
  return eligible.map((issue) => {
    const ticket = toTicket(issue, states);
    return { ...ticket, blocks: blocks[ticket.id] ?? [] };
  });
};

/**
 * RP-221 — this run's own tracker identity: the caller's GitHub login.
 * Never throws — a missing `gh` auth, a network failure, anything `gh api
 * user` cannot answer resolves to `null`, and the caller (`selectionOf`,
 * `claim`) already reads `null` as "fail closed on an assigned item", never
 * as "assume unassigned".
 */
export const currentActor = async () => {
  try {
    const login = String(ghText(['api', 'user', '--jq', '.login'])).trim();
    return login !== '' ? { id: login } : null;
  } catch {
    return null;
  }
};

export const resolveBlockers = (ticket) => (ticket.blockedBy ?? []).filter((b) => !b.resolved);

/** `To Do → In Progress` before the first file is edited, not when the PR opens. */
/**
 * Re-record the item's marker after a write of this adapter's own (AR-140) —
 * the same rule and the same limit as `jira.mjs` › rebaseline: only writes
 * made through this adapter re-baseline, and a read-back that fails is
 * announced, never thrown.
 */
const rebaseline = (ticket) => {
  const runDir = process.env.RIG_RUN_DIR;
  if (!runDir) return;
  try {
    const after = ghJson(['issue', 'view', ticket.id, '--json', 'updatedAt']);
    recordTakeUp(runDir, { id: ticket.id, updatedAt: after?.updatedAt ?? null });
  } catch (error) {
    process.stderr.write(
      `#${ticket.id}: the write landed, but its marker was NOT re-recorded in ${runDir} — ` +
        `${error.message}\n`,
    );
  }
};

/**
 * RP-220 — verified, stale-safe claim.
 *
 * The same contract as `jira.mjs`'s `claim`: every path returns once the
 * write has landed — claim() throws before its write (a failed pre-read)
 * or when the write itself fails outright, never merely because verification
 * could not confirm the outcome, because a thrown write is retried by the
 * caller and lands twice. `reason` is `claim-stale` (refused before
 * mutating — the issue is closed, already labelled in progress, moved since
 * selection, reassigned to another actor since selection, or assigned while
 * this run's own login could not be resolved — RP-221 round 2 tells the last
 * two apart in `detail`, never by repeating a login),
 * `claim-contended` (mutated, but the read-back could not attribute the label
 * to this call) or `claim-unverifiable` (no selection snapshot, refused with
 * no request; a request failed; the events page came back full enough that
 * truncation cannot be ruled out; or the pre-claim admission refuses — see
 * lib/claim-admission.mjs). The two assignee-gate details are pinned
 * in `test/template/queue-assignee.test.ts` (absent in a generated rig) ›
 * every case under "github-issues claim() refusal detail tells a genuine
 * mismatch apart from an unresolved actor (RP-221 round 2)".
 *
 * 🔴 Stated limit, measured live (throwaway issue #306, 2026-09-24): re-adding
 * a label GitHub already considers present writes NO `labeled` event. Two
 * controllers acting under the SAME GitHub account inside the same
 * pre-read→write window are therefore indistinguishable here — whichever one
 * adds the label first writes the one event, and the other's own `gh issue
 * edit` finds it already present and writes nothing, so the read-back below
 * cannot tell which of the two calls actually happened first. Distinct
 * accounts ARE separated, because the sole surviving event's `actor.login`
 * either matches the caller's own login or it does not. Pinned in the
 * generator's `test/template/queue-claim-verified.test.ts` (absent in a
 * generated rig) › "refuses as claim-contended when the only in-progress
 * labelled event after the snapshot is by another login" and › "states, in
 * its own header, the same-account limit this fake just exercised".
 */
const MAX_EVENTS_PAGE = 100;

/**
 * Read back after `--add-label`. Never throws: every failure resolves to
 * `claim-unverifiable` in the caller, because the write has already landed.
 */
const verifyGithubClaim = (ticket, snapshotMs) => {
  const after = ghJson(['issue', 'view', ticket.id, '--json', 'labels']);
  if (!labelNames(after).includes('in-progress')) {
    return {
      ok: false,
      reason: 'claim-contended',
      detail: 'the in-progress label is not present immediately after the edit',
    };
  }
  const login = String(ghText(['api', 'user', '--jq', '.login'])).trim();
  const events = ghJson(['api', `repos/{owner}/{repo}/issues/${ticket.id}/events?per_page=${MAX_EVENTS_PAGE}`]);
  const list = Array.isArray(events) ? events : [];
  if (list.length === MAX_EVENTS_PAGE) {
    return {
      ok: false,
      reason: 'claim-unverifiable',
      detail: `the events page came back full (${MAX_EVENTS_PAGE}) — it may be truncated`,
    };
  }
  const labelEvents = list.filter(
    (event) =>
      event?.event === 'labeled' &&
      String(event?.label?.name) === 'in-progress' &&
      new Date(event?.created_at).getTime() > snapshotMs,
  );
  if (labelEvents.length === 1 && String(labelEvents[0]?.actor?.login) === login) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: 'claim-contended',
    detail:
      `${labelEvents.length} in-progress labelled event(s) after selection ` +
      `(expected exactly one, by ${login})`,
  };
};

/**
 * The mutation and everything after the assignee gate — factored out so
 * `claim` below can stay a PLAIN function and return a plain object
 * synchronously on the no-assignee path (no `async`, no Promise wrapper),
 * exactly as it did before RP-221 round 2. `content-blind-revalidation.test.ts`
 * (absent in a generated rig) calls `github.claim(ticket, …)` and reads the
 * result with a synchronous `expect(...).toMatchObject(...)` — never
 * awaited — on a ticket that carries no assignees; that test is the reason
 * this stays a plain function rather than `async`, which would always return
 * a Promise regardless of whether an `await` was ever reached inside it.
 */
const mutateAndVerifyGithubClaim = (ticket, snapshotMs, projectRoot) => {
  // The mutation itself — never retried, exactly as every other write here.
  ghText(['issue', 'edit', ticket.id, '--add-label', 'in-progress']);

  // Past this point nothing throws: the label has already landed, and a
  // rejection here would be retried by the caller onto an item already
  // labelled.
  let verified;
  try {
    verified = verifyGithubClaim(ticket, snapshotMs);
  } catch (error) {
    return { ok: false, claimed: false, reason: 'claim-unverifiable', detail: error.message };
  }
  if (!verified.ok) {
    // Not rolled back: another controller may hold the item now.
    return { ok: false, claimed: false, reason: verified.reason, detail: verified.detail };
  }

  let workflowClaimRecorded = false;
  try {
    workflowClaimRecorded =
      recordClaimTransition({ projectRoot, ticket, claimedState }) !== null;
  } catch (error) {
    process.stderr.write(
      `#${ticket.id}: the workflow claim landed, but its durable acknowledgement was NOT recorded — ` +
        `${error.message}\n`,
    );
  }
  rebaseline(ticket);
  return { ok: true, claimed: true, workflowClaimRecorded };
};

export const claim = (
  ticket,
  {
    projectRoot = process.cwd(),
    // RP-221 round 2: an OMITTED option (the key absent, so this destructures
    // to `undefined`) resolves this run's own login through the same
    // `currentActor()` selection already calls — the documented take-up
    // shape, `adapter.claim(ticket, { projectRoot })`, must not be read as
    // "actor unknown" merely because the caller did not repeat a resolution
    // selection already made. An EXPLICIT `currentActor: null` stays "known
    // unknown" and still fails closed below on an assigned item.
    currentActor: currentActorOption,
  } = {},
) => {
  if (!ticket?.updatedAt) {
    return { ok: false, claimed: false, reason: 'claim-unverifiable', detail: 'no selection snapshot' };
  }
  const snapshotMs = new Date(ticket.updatedAt).getTime();

  // Pre-read: a failing read throws as any read does today — nothing has
  // been written yet.
  const pre = ghJson(['issue', 'view', ticket.id, '--json', 'state,labels,updatedAt']);
  let actor = currentActorOption;
  // RP-221: a human reassignment between selection and claim wins, without a
  // mutating request — the same gate as `jira.mjs`'s `claim`. Unassigned or
  // assigned to the current actor proceeds; assigned to anyone else, or
  // assigned at all while the actor is unknown, refuses fail closed.
  //
  // A SECOND read, deliberately kept apart from the pre-read above, rather
  // than folded into its `--json state,labels,updatedAt` list: that literal
  // field string is what `test/template/queue-claim-verified.test.ts`'s own
  // same-account-race fake (absent in a generated rig) uses to recognise
  // "this is the pre-read" and hand back the pre-write labels — widening the
  // string would silently stop that fake from recognising the call it exists
  // to intercept, which is a race-detection regression a passing assertion on
  // `assignees` alone would never surface.
  const preAssignees = assigneeLogins(ghJson(['issue', 'view', ticket.id, '--json', 'assignees']));

  const claimAuthority = (issue, assignees) => {
    const alreadyClosed = String(issue?.state ?? '').toUpperCase() === 'CLOSED';
    const alreadyInProgress = labelNames(issue).includes('in-progress');
    if (alreadyClosed || alreadyInProgress) {
      return {
        ok: false,
        claimed: false,
        reason: 'claim-stale',
        detail: alreadyClosed
          ? 'the issue is already closed'
          : 'the issue is already labelled in-progress',
      };
    }
    if (new Date(issue?.updatedAt).getTime() !== snapshotMs) {
      return {
        ok: false,
        claimed: false,
        reason: 'claim-stale',
        detail: `updatedAt moved from ${ticket.updatedAt} (selection) to ${issue?.updatedAt} before the claim`,
      };
    }
    if (assignees.length > 0 && actor === undefined) return null;
    if (assignees.length > 0 && (!actor || !assignees.includes(actor.id))) {
      return {
        ok: false,
        claimed: false,
        reason: 'claim-stale',
        // RP-221 round 2: two distinct causes, told apart without repeating
        // a login. A KNOWN actor that does not match is a genuine
        // reassignment; no actor at all is this run failing to confirm
        // anything — not the same claim.
        detail: actor
          ? 'assigned to another actor since selection'
          : "this run's tracker identity could not be resolved, and the item is assigned — a match cannot be confirmed",
      };
    }
    return { ok: true };
  };

  const resolveAuthority = (issue, assignees) => {
    const authority = claimAuthority(issue, assignees);
    if (authority !== null) return authority;
    return currentActor().then((resolved) => {
      actor = resolved ?? null;
      return claimAuthority(issue, assignees);
    });
  };

  const finish = (initialAuthority) => {
    if (!initialAuthority.ok) return initialAuthority;
    const admission = admitClaim({ ticket, projectRoot, env: process.env });
    if (!admission.ok) return admission;
    const final = ghJson(['issue', 'view', ticket.id, '--json', 'state,labels,updatedAt']);
    const finalAssignees = assigneeLogins(ghJson(['issue', 'view', ticket.id, '--json', 'assignees']));
    const finalAuthority = resolveAuthority(final, finalAssignees);
    const mutate = (authority) =>
      authority.ok ? mutateAndVerifyGithubClaim(ticket, snapshotMs, projectRoot) : authority;
    return finalAuthority instanceof Promise ? finalAuthority.then(mutate) : mutate(finalAuthority);
  };

  const initialAuthority = resolveAuthority(pre, preAssignees);
  return initialAuthority instanceof Promise ? initialAuthority.then(finish) : finish(initialAuthority);
};

/**
 * One issue by number, closed included — `gh issue view` sees every state,
 * where `listEligible` drops CLOSED for selection's sake — with the link view
 * `listEligible` builds from the same two windows (`blocks` from the
 * cross-index, each blocker's resolution from its state), so a SELECT baseline
 * and a later read of an unedited item agree (RP-449). When the windows
 * cannot be read, this throws rather than answering the single-issue view
 * with a silently empty `blocks: []` — "I could not check" repainted as
 * "nothing blocks this" is exactly the fail-open shape `invariants.md`
 * forbids; the caller (`revalidate.mjs`'s `readAdapter`) turns the throw into
 * `UNVERIFIABLE`. The offline `issues` seam is honoured.
 */
export const find = (id, { limit = 100, issues = null } = {}) => {
  const raw = issues
    ? (issues.find((issue) => String(issue.number) === String(id)) ?? null)
    : ghJson(['issue', 'view', String(id), '--json', FIELDS]);
  if (!raw) return null;
  let all;
  try {
    all = issues ?? listWindows(limit).raw;
  } catch (error) {
    throw new Error(`github-issues: find(${id}) could not read the list windows to cross-index blocks`, {
      cause: error,
    });
  }
  const states = Object.fromEntries(all.map((issue) => [String(issue.number), issue.state]));
  const ticket = toTicket(raw, states);
  return { ...ticket, blocks: blocksIndex(all)[ticket.id] ?? [] };
};

export const close = async (ticket, { prUrl = null, env = process.env } = {}) => {
  const note = prUrl ? `Landed in ${prUrl}.` : 'Closed by the run.';
  try {
    ghText(['issue', 'close', ticket.id]);
  } catch (error) {
    return { ok: false, transitioned: false, reason: 'close-transition-rejected', detail: error.message };
  }
  // Read back, never inferred: `gh issue close` exits 0 on an issue that was
  // already closed, or that a workflow reopened a moment later (AR-135). The
  // claim label goes only once the read-back says CLOSED — a close that did
  // not land leaves the item claimed, exactly as it was found.
  let after;
  try {
    after = ghJson(['issue', 'view', ticket.id, '--json', 'state']);
  } catch (error) {
    return { ok: false, transitioned: false, reason: 'close-readback-failed', detail: error.message };
  }
  const transitioned = String(after?.state ?? '').toUpperCase() === 'CLOSED';
  if (!transitioned) return { ok: false, transitioned: false, reason: 'close-not-confirmed' };
  await recordItemClosed(env?.RIG_RUN_DIR, { ticket: ticket.id });
  try {
    ghText(['issue', 'comment', ticket.id, '--body', note]);
  } catch (error) {
    return { ok: false, transitioned: true, reason: 'close-comment-failed', detail: error.message };
  }
  try {
    ghText(['issue', 'edit', ticket.id, '--remove-label', 'in-progress']);
  } catch (error) {
    return { ok: false, transitioned: true, reason: 'close-cleanup-failed', detail: error.message };
  }
  rebaseline(ticket);
  return { ok: true, transitioned: true };
};

export const comment = (ticket, body) => {
  ghText(['issue', 'comment', ticket.id, '--body', body]);
  rebaseline(ticket);
  return { ok: true };
};

export const removeLabel = (ticket, label) => {
  const id = runnerLabelRemovalOf(ticket, label);
  if (!id) return { ok: false, reason: 'remove-label-refused' };
  ghText(['api', '--method', 'DELETE', `repos/{owner}/{repo}/issues/${id}/labels/${encodeURIComponent(RUNNER_OWNED_LABEL)}`]);
  return { ok: true };
};

/**
 * Escalate: the diagnosis goes on the item, and the item is labelled so the next
 * selection cannot pick it up again. It stays OPEN and stays claimed — moving it
 * back to a selectable state is how one stuck task gets worked three times.
 */
export const escalate = async (ticket, diagnosis, { env = process.env } = {}) => {
  ghText(['issue', 'comment', ticket.id, '--body', diagnosis]);
  ghText(['issue', 'edit', ticket.id, '--add-label', 'escalated']);
  rebaseline(ticket);
  // Counted through the one recorder, never a counter of this adapter's own —
  // "twice in a row" has to mean the same thing on every tracker.
  await recordEscalation(env.RIG_RUN_DIR, { ticket: ticket.id });
  return { ok: true };
};

/**
 * A proposal, forced into triage.
 *
 * 🔴 INVARIANT 2: the agent never creates its own work. `triage` is excluded from
 * selection twice over (by the label filter and by `selectionOf`), and the item
 * never gets a ready marker — so the only route from proposal to work runs through
 * a human. Without that, a scheduler plus an improvement loop is a closed circuit.
 */
export const triageItemFor = (proposal) => {
  validateProposal(proposal);
  const fingerprint = fingerprintOf(proposal);
  return {
    title: `proposal: ${proposal.change}`,
    body: [
      `- **finding** — ${proposal.finding}`,
      `- **part to change** — ${proposal.part}`,
      `- **proposed change** — ${proposal.change}`,
      `- **how the next run proves it** — ${proposal.proof}`,
      ...(proposal.measured ? [`- **measured** — ${proposal.measured}`, `- **inferred** — ${proposal.inferred}`] : []),
      '',
      `fingerprint: ${fingerprint}`,
      ...(proposal.asOf ? [`asOf: ${proposal.asOf}`] : []),
      '',
      'The loop proposes; the owner patches. Self-applying a change to its own',
      'rulebook is how an unattended run drifts irreversibly — and it collides with',
      'the rule that the agent authors no work for itself.',
    ].join('\n'),
    labels: ['triage'],
    selectable: false,
    fingerprint,
  };
};

/**
 * File the proposal — or increment the one already there.
 *
 * Under a scheduler against a finite queue the most common stops are the two that
 * hand out nothing — "queue empty" and "nothing selectable";
 * twenty such stops must produce one proposal with a count of twenty.
 */
/**
 * The proposals on file, as `{ id, body }` — every `triage`-labelled issue.
 * A window that comes back exactly at its cap is announced on stderr, same
 * as `listEligible`'s.
 */
export const listProposals = ({ existing = null, limit = 100 } = {}) => {
  let raw = existing;
  if (!raw) {
    raw = ghJson([
      'issue',
      'list',
      '--label',
      'triage',
      '--state',
      'all',
      '--limit',
      String(limit),
      '--json',
      FIELDS,
    ]);
    if (raw.length === limit) announceCap('triage', limit);
  }
  return raw.map((issue) => ({ id: String(issue.number), body: issue.body }));
};

export const proposeTriage = (rawProposal, { existing = null } = {}) => {
  const proposal = withAsOf(rawProposal);
  const item = triageItemFor(proposal);
  const duplicate = duplicateOf(item, listProposals({ existing }));

  if (duplicate) {
    ghText([
      'issue',
      'comment',
      duplicate.id,
      '--body',
      `Seen again this session (fingerprint \`${item.fingerprint}\`). Incrementing rather than filing a duplicate.`,
    ]);
    return { ok: true, incremented: String(duplicate.number), item };
  }

  const url = ghText(['issue', 'create', '--title', item.title, '--body', item.body, '--label', 'triage']);
  // The proposal's own baseline (AR-138), as in jira.mjs: `gh issue create`
  // prints the new issue's URL, whose last segment is its number; the marker
  // is read back with `gh issue view`. No run directory → nothing recorded.
  // Best-effort for the same reason as there: the issue exists by now, and a
  // throw would make the caller file it again.
  const id = /\/(\d+)\s*$/.exec(String(url ?? ''))?.[1] ?? null;
  if (id && process.env.RIG_RUN_DIR) {
    try {
      const after = ghJson(['issue', 'view', id, '--json', 'updatedAt']);
      recordTakeUp(process.env.RIG_RUN_DIR, { id, updatedAt: after?.updatedAt ?? null });
    } catch (error) {
      process.stderr.write(
        `proposeTriage: #${id} is filed, but its baseline was NOT recorded in ` +
          `${process.env.RIG_RUN_DIR} — ${error.message}\n`,
      );
    }
  }
  return { ok: true, filed: item.title, id, item };
};
