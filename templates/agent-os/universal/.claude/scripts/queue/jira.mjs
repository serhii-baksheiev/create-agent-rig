// Queue adapter: Jira issues, via the REST API.
// All upstream test pointers in this script name the generator suite, absent in a generated rig.
//
// The second adapter exists to prove the seam holds: everything about *selection*
// lives in `core.mjs` and is imported, not re-derived. An adapter that answers
// "is this takeable?" for itself is a second answer to the same question, and the
// two will disagree the first time one of them is edited.
//
// Credentials come from the environment and nowhere else:
//
//     JIRA_BASE_URL   https://your-site.atlassian.net
//     JIRA_EMAIL      the account the token belongs to
//     JIRA_API_TOKEN  an API token, never a password
//
// There is deliberately no default, no fallback and no example value: a
// placeholder that looks like a credential is a credential someone will commit.
// Configure the project in `.claude/queue.json`:
//
//     { "adapter": "jira", "options": { "project": "ABC" } }
//     { "adapter": "jira", "options": { "jql": "project = ABC AND ..." } }
//     { "adapter": "jira", "options": { "project": "ABC", "owner": "my-repo" } }
//
// `owner` names this checkout for the `owner-<name>` label (AR-132): an item
// marked for another repository is held, and a checkout that declares no
// owner holds every marked item, since it cannot confirm a match.
import { duplicateOf, fingerprintOf, validateProposal, ownerOfLabels, lifecycleOf } from './core.mjs';
import { withAsOf } from './as-of.mjs';
import { admitClaim } from '../lib/claim-admission.mjs';
import { recordEscalation, recordItemClosed, recordTakeUp } from '../run-state.mjs';
import { recordClaimTransition } from '../lib/claim-records.mjs';

export const name = 'jira';
export const claimedState = 'in-progress';

const RUNNER_OWNED_LABEL = 'runner-owned';
const JIRA_ISSUE_ID = /^[A-Z][A-Z0-9_]{1,9}-\d+$/;

const runnerLabelRemovalOf = (ticket, label) => {
  const id = String(ticket?.id ?? '');
  return JIRA_ISSUE_ID.test(id) && label === RUNNER_OWNED_LABEL ? id : null;
};

/** Jira's own default priority ladder. An unrecognised name sorts last, never first. */
const PRIORITY = { highest: 1, high: 2, medium: 3, low: 4, lowest: 5 };

/**
 * The link types that express a dependency. "relates to" and "duplicates" are
 * neither, and treating them as blockers would stall the queue on commentary.
 */
// Exported for RP-279's `spec-kit-jira.mjs`, which reuses the same two
// patterns to confirm the project's own "Blocks" link type before trusting it
// to carry a projected dependency (`invariants.md`: one mechanism, one
// implementation — the selection reader and the importer's writer must agree
// on what counts as a blocking link).
export const BLOCKED_BY = /^(is blocked by|blocked by)$/i;
export const BLOCKS = /^blocks$/i;

const statusCategory = (fields) => String(fields?.status?.statusCategory?.key ?? '').toLowerCase();

/**
 * RP-221 round 2 — an assignee object PRESENT but with no readable
 * `accountId` (a deactivated account past GDPR anonymisation still leaves
 * the field present) is never folded onto the same `null` an ABSENT
 * assignee produces. `null` means "unassigned"; this sentinel means
 * "assigned, but to someone this adapter cannot identify" — a control
 * character no real `accountId` ever contains, so it can never equal a
 * resolved actor's id and always reads as a mismatch (`invariants.md`: a
 * field present in a shape the guard does not accept is the refusal case,
 * not the fail-open one).
 */
const UNREADABLE_ASSIGNEE = '\u0000rp221-unreadable-jira-assignee';

/** `fields.assignee` → the opaque accountId, the sentinel, or `null`. */
const assigneeIdOf = (assignee) => {
  if (!assignee) return null;
  return typeof assignee.accountId === 'string' && assignee.accountId !== ''
    ? assignee.accountId
    : UNREADABLE_ASSIGNEE;
};

/**
 * The stringified comment ids a `fields.comment` carries — `[]` when
 * `comments` is absent or not an array. Shared by `toTicket` and
 * `inlineCommentaryIsComplete` so the two never disagree about the same ids.
 */
const commentaryIdsOf = (comment) =>
  Array.isArray(comment?.comments)
    ? comment.comments
        .map((entry) => entry?.id)
        .filter((id) => id !== undefined && id !== null)
        .map(String)
    : [];

/**
 * Whether a `fields.comment` is trustworthy enough to report as a COMPLETE
 * commentary set. An ABSENT field is vacuously complete — there is nothing to
 * doubt. A PRESENT field is complete only when `total` is a non-negative safe
 * integer, `comments` is an array, every id is unique, and the id count equals
 * `total`; anything else (a missing, non-numeric or fractional `total`, a
 * non-array `comments`) is reported incomplete rather than silently falling
 * back to `comments.length` the way the count below still does. One rule, one
 * implementation: `toTicket`'s `commentary.complete` and
 * `inlineCommentaryIsComplete` (which decides whether hydration is needed at
 * all) both call this, so they cannot drift apart (`invariants.md`: one
 * mechanism, one implementation). Pinned in
 * `test/template/queue-jira.test.ts` (absent in a generated rig) ›
 * "reports complete: false for a present comment field whose $name" and ›
 * "keeps the empty, complete commentary set when the issue carries no comment
 * field at all".
 */
const commentaryIsComplete = (comment) => {
  if (!comment) return true;
  if (!Number.isSafeInteger(comment.total) || comment.total < 0 || !Array.isArray(comment.comments)) {
    return false;
  }
  const ids = commentaryIdsOf(comment);
  return ids.length === comment.total && new Set(ids).size === ids.length;
};

/** Jira timestamps use +0000 rather than Z; normalise so string compare sorts right. */
const toIso = (created) => {
  if (!created) return null;
  const parsed = new Date(created);
  return Number.isNaN(parsed.getTime()) ? String(created) : parsed.toISOString();
};

/**
 * Flatten an Atlassian-document description down to its text.
 *
 * Only the fingerprint line needs to be findable, so a recursive text harvest is
 * enough — and it tolerates a plain-string description from an older API shape.
 */
export const descriptionTextOf = (issue) => {
  // Depth-capped: the document is written by whoever filed the issue, and an
  // unbounded walk overflows the stack at ~10k levels — which would stop the loop
  // filing or deduplicating any proposal at all.
  const walk = (node, depth) => {
    if (depth > 64) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map((child) => walk(child, depth + 1)).join('\n');
    if (node && typeof node === 'object') {
      return [node.text ?? '', walk(node.content ?? [], depth + 1)].filter(Boolean).join('\n');
    }
    return '';
  };
  return walk(issue?.fields?.description ?? '', 0);
};

/** Map one Jira issue onto the neutral Ticket shape. */
export const toTicket = (issue) => {
  const fields = issue?.fields ?? {};
  const labels = fields.labels ?? [];
  const links = fields.issuelinks ?? [];
  const category = statusCategory(fields);
  const comments = Array.isArray(fields.comment?.comments) ? fields.comment.comments : [];
  const commentaryIds = commentaryIdsOf(fields.comment);
  const commentaryCount = Number.isInteger(fields.comment?.total)
    ? fields.comment.total
    : comments.length;

  // 🔴 INVARIANT 1: the dependency is the LINK, and the blocker's own status
  // decides. A `blocked` label is a snapshot nobody updates when the blocker
  // lands; this is re-read from the blocker every time selection runs. A blocker
  // whose status is not readable counts as unresolved — "could not look" is never
  // "it is fine".
  const blockedBy = links
    .filter((link) => BLOCKED_BY.test(String(link?.type?.inward ?? '')) && link?.inwardIssue)
    .map((link) => ({
      id: link.inwardIssue.key,
      resolved: statusCategory(link.inwardIssue.fields) === 'done',
    }));

  const blocks = links
    .filter((link) => BLOCKS.test(String(link?.type?.outward ?? '')) && link?.outwardIssue)
    .map((link) => link.outwardIssue.key);

  return {
    id: issue.key,
    title: fields.summary ?? '',
    url: issue.self ?? null,
    state: category === 'done' ? 'closed' : category === 'indeterminate' ? 'in-progress' : 'open',
    labels,
    // The marker is `elevated`, the same word the plan-md adapter reads out of an
    // `[elevated]` line — one name for one fact, so `core.mjs` rations the same
    // way whichever tracker the item came from. It is deliberately NOT
    // `human-review`: on a Jira board that is a workflow label meaning "a human
    // is looking at it", which is a different claim entirely, and reading it as
    // the tier rations the queue on a signal that means something else.
    tier: labels.includes('elevated') ? 'elevated' : 'normal',
    blockedBy,
    blocks,
    // English names first; a localised board ("Höchste", "Mittel") falls back
    // to the numeric priority id. Neither → 999.
    priority:
      PRIORITY[String(fields.priority?.name ?? '').toLowerCase()] ??
      (Number.isFinite(Number(fields.priority?.id)) && Number(fields.priority?.id) > 0
        ? Number(fields.priority?.id)
        : 999),
    createdAt: toIso(fields.created),
    // Compatibility evidence only: Jira's last-modified field is retained in
    // `takeUps`, but content-blind claim fingerprints decide drift.
    updatedAt: toIso(fields.updated),
    // Flattened from the document description — the same text this adapter
    // already reads internally, now visible to the shared hygiene checks.
    body: descriptionTextOf(issue) || null,
    commentary: {
      count: commentaryCount,
      ids: commentaryIds,
      // Jira may return only the first page while still declaring the total,
      // or the inline field itself may be malformed (a missing, non-numeric
      // or fractional `total`, a non-array `comments`). Either way a partial
      // or untrustworthy set cannot truthfully fingerprint commentary; the
      // shared claim resolver turns this explicit false into UNVERIFIABLE.
      // `commentaryIsComplete` is the one predicate both this mapper and
      // `inlineCommentaryIsComplete` (below, deciding whether to hydrate)
      // read, so neither can trust a shape the other already refused.
      complete: commentaryIsComplete(fields.comment),
    },
    triage: labels.includes('triage'),
    trigger: labels.includes('trigger-auto')
      ? 'auto'
      : labels.includes('trigger-human')
        ? 'human'
        : null,
    // The repository this item belongs to (AR-132): `owner-<name>`, or null.
    owner: ownerOfLabels(labels),
    // The lifecycle and the scheduling flag (AR-144): `lifecycleOf` above the seam
    // owns the semantics; this adapter only hands it the labels.
    ...lifecycleOf(labels),
    // RP-221: the opaque `accountId` only — never `displayName` or
    // `emailAddress`, neither of which belongs on a shape this loop logs,
    // journals or prints. `null` when the issue carries no assignee at all;
    // an assignee object present but unreadable maps to `UNREADABLE_ASSIGNEE`
    // (round 2), never to `null` — see `assigneeIdOf` above.
    assignee: assigneeIdOf(fields.assignee),
  };
};

/**
 * The lanes selection never takes, named once so the query and the post-filter
 * below cannot drift apart (`invariants.md`: one mechanism, one implementation).
 *
 * - `triage` is the loop's own filed proposals. Excluding them only by the
 *   absence of a ready marker means one careless hand adding that marker closes
 *   the loop's feedback path into its own input.
 * - `operator-queue` is the owner's lane. An item sitting there is work a HUMAN
 *   has taken, so the loop picking one up is two sessions on one task.
 */
export const EXCLUDED_LABELS = ['triage', 'operator-queue'];

/**
 * The selection query.
 *
 * Both lanes are excluded here by label, in the adapter's own filter rather than
 * in an `options.jql` a reinstall would drop.
 *
 * ⚠ JQL gotcha that makes the parenthesised form necessary: `labels != x` does
 * **not** match issues whose labels field is empty. Without `OR labels IS EMPTY`
 * this query would silently skip every unlabelled item — which is most of them.
 * Both exclusions therefore live INSIDE that one group; a second, unguarded
 * exclusion anywhere in the query reintroduces the hole while still reading right.
 *
 * ⚠ And the group stays FLAT — `labels != a AND labels != b OR labels IS EMPTY`,
 * not `labels NOT IN (a, b) OR …`. Both forms are valid JQL and both were run
 * against a live Jira, returning identical result sets — so this is a
 * readability choice with no behaviour attached, and switching back would be
 * behaviour-neutral. Flat wins because the `NOT IN` form's nested parentheses
 * hide the `IS EMPTY` guard from any reader — human or test — that matches
 * innermost groups. `AND` binds tighter than `OR` in JQL, so the flat form means
 * `(a AND b) OR empty`, which is the intent.
 */
/**
 * A Jira project key: one uppercase letter, then up to nine of [A-Z0-9_].
 * Exported so the refusal below can name the rule it applied (AR-51).
 */
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;

/**
 * The one place `options.project` and `options.jql` from `.claude/queue.json`
 * reach the query. Both used to be interpolated raw (AR-51): a committed
 * `queue.json` — a file a pull request can edit — could make this adapter read
 * another board, or anything the JQL grammar allows. A project key is now
 * validated against PROJECT_KEY, and an explicit `jql` must begin with
 * `project = <KEY>` — the same key when `options.project` is also given — so
 * an override has to NAME this board. ⚠ Naming is not confinement: a query
 * that leads with `project = AR` may still say `OR project = X` after it, and
 * the credential's own scope is what bounds that. The residual is accepted
 * because `.claude/queue.json` is part of the rulebook (`guard-rulebook`) and
 * a declared elevated path, so a change widening it reaches the model lane.
 */
/** The project key a config names — options.project, or the key options.jql leads with. */
export const projectKeyOf = ({ project = null, jql = null } = {}) => {
  buildJql({ project, jql }); // the same refusals, once
  if (project) return String(project);
  return /^\s*project\s*=\s*([A-Z][A-Z0-9_]{1,9})\b/.exec(String(jql))[1];
};

export const buildJql = ({ project = null, jql = null } = {}) => {
  if (project !== null && project !== undefined && !PROJECT_KEY.test(String(project))) {
    throw new Error(
      `options.project ${JSON.stringify(project)} is not a Jira project key — it must match ` +
        `${PROJECT_KEY.source}. It is interpolated into JQL, so anything else is refused, not quoted.`,
    );
  }
  if (jql) {
    const lead = /^\s*project\s*=\s*([A-Z][A-Z0-9_]{1,9})\b/.exec(String(jql));
    if (!lead) {
      throw new Error(
        'options.jql must begin with `project = <KEY>` (a key matching ' +
          `${PROJECT_KEY.source}) — a query that does not name its project can read any board.`,
      );
    }
    if (project && lead[1] !== project) {
      throw new Error(
        `options.jql names project ${lead[1]} while options.project is ${project} — an override ` +
          'may narrow the query, never point it at another board.',
      );
    }
    return jql;
  }
  if (!project) {
    throw new Error(
      'the jira adapter needs either options.project or options.jql in ' +
        '.claude/queue.json. It will not guess a project: reading the wrong queue ' +
        'is worse than refusing to start.',
    );
  }
  const excluded = EXCLUDED_LABELS.map((label) => `labels != "${label}"`).join(' AND ');
  return (
    `project = ${project} AND statusCategory != Done ` +
    `AND (${excluded} OR labels IS EMPTY) ` +
    'ORDER BY priority DESC, created ASC'
  );
};

export const requireCredentials = (env = process.env) => {
  const missing = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'].filter((key) => !env[key]);
  if (missing.length > 0) {
    throw new Error(
      `the jira adapter needs ${missing.join(', ')} in the environment. ` +
        'Set them in your shell or your secret manager — never in a file in this repo.',
    );
  }
  const baseUrl = String(env.JIRA_BASE_URL).replace(/\/$/, '');
  // Basic auth carries the token in a trivially reversible header, so the
  // transport is part of the credential handling: a mis-set or tampered
  // JIRA_BASE_URL over http would put it on the wire in clear.
  if (!/^https:\/\//i.test(baseUrl)) {
    throw new Error(
      `JIRA_BASE_URL must use https (got ${baseUrl.split(':')[0]}://…). Basic auth ` +
        'sends the API token on every request; over http it is readable in transit.',
    );
  }
  return { baseUrl, email: env.JIRA_EMAIL, token: env.JIRA_API_TOKEN };
};

/** Statuses worth one more try: rate-limited, or a gateway that will be back. */
const TRANSIENT = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const DEFAULT_TIMEOUT_MS = 20_000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readTextWithinByteLimit = async (response, byteLimit, method, route, responseByteBudget = null) => {
  const reader = response.body?.getReader?.();
  if (!reader) {
    throw new Error(`jira ${method} ${route} has no readable response body for its byte budget`);
  }

  const chunks = [];
  let bytes = 0;
  let cancelled = false;
  const cancel = (reason) => {
    cancelled = true;
    try {
      void reader.cancel(reason).catch(() => {});
    } catch {
      // The stream has already terminated.
    }
  };
  // Each chunk is charged to the shared budget as it is read, so no way this
  // read ends (overflow, stream error, success) leaves read bytes uncharged.
  // Pinned in test/template/jira-commentary-hydration.test.ts (absent in a generated rig) ›
  // "charges the bytes read before a mid-stream error to the shared byte
  // budget, so later truncated tickets send no request once it is spent".
  const overflow = (message) => {
    cancel();
    throw new Error(message);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (responseByteBudget) responseByteBudget.remaining -= value.byteLength;
      const remainingBytes = byteLimit - bytes;
      if (value.byteLength > remainingBytes) {
        overflow(`jira ${method} ${route} exceeded its response byte budget`);
      }
      if (value.byteLength === remainingBytes) {
        overflow(`jira ${method} ${route} reached its response byte budget`);
      }
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      bytes += chunk.byteLength;
    }
  } catch (error) {
    if (!cancelled) {
      try {
        await reader.cancel(error);
      } catch {
        // The response already ended or was cancelled above.
      }
    }
    throw error;
  }
  return { text: Buffer.concat(chunks, bytes).toString('utf8'), bytes };
};

// Commentary contributes to the claim fingerprint, so an incomplete inline
// window must be replaced with Jira's authoritative comment feed before the
// existing pure mapper sees it. Pinned in
// test/template/jira-commentary-hydration.test.ts (absent in a generated rig) ›
// "hydrates every comment before mapping a listed Jira issue while preserving
// authoritative completeness".
const COMMENT_PAGE_SIZE = 20;
const MAX_COMMENT_RECORDS = 1000;
const MAX_COMMENT_PAGES = 50;
const MAX_COMMENT_BYTES = 1024 * 1024;
const COMMENT_HYDRATION_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

/**
 * The wait before the next attempt: `Retry-After` in seconds when the server
 * names one, otherwise 500 ms doubling per attempt. Bounded by the attempt cap.
 */
const MAX_RETRY_AFTER_MS = 60_000;
const retryDelayMs = (response, attempt) => {
  // Seconds form only; the HTTP-date form is not parsed and falls to backoff
  // (› "falls back to the backoff when Retry-After is an HTTP-date, which it
  // does not parse"). Capped, because a header is input like any other:
  // `Retry-After: 86400` must not sleep the loop for a day (› "caps Retry-After
  // so a hostile header cannot sleep the loop for a day").
  const header = Number(response?.headers?.get?.('Retry-After'));
  if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, MAX_RETRY_AFTER_MS);
  return 500 * 2 ** (attempt - 1);
};

/**
 * One HTTP call to Jira, with the three things AR-54 added to it:
 *
 * - a timeout (`timeoutMs`, default 20 s) through an AbortController — a stalled
 *   connection used to block selection forever, and a loop that cannot read its
 *   queue must stop, not hang;
 * - safe reads retry 429/502/503/504 at most `MAX_ATTEMPTS`, honouring
 *   `Retry-After`; mutating calls do not retry an ambiguous response, because
 *   Jira may have applied the write before a proxy returned the error. The
 *   search endpoint opts in explicitly: it is a POST at the transport layer and
 *   a read at the operation layer;
 * - `retry.sleep` injectable, so a test measures the delay it would have waited
 *   instead of waiting it.
 *
 * Pinned in the generator's `test/template/queue-jira.test.ts` (absent in a
 * generated rig) › "hands fetch an AbortSignal", › "rejects naming the timeout
 * and the route when fetch never resolves", › "retries a semantically read-only
 * search POST after a 429", › "keeps bounded retry for a safe issue GET", ›
 * "does not retry %s", › "sleeps for the Retry-After the 429 carried, in
 * milliseconds", › "gives up after four consecutive 503s, naming the status and
 * the attempts" and › "does not retry a 401 — a bad credential is not transient".
 */
// Exported for RP-279's `spec-kit-jira.mjs`, which needs the same timeout,
// retry and credential handling for its preflight reads and its issue/link
// writes — a second copy of this transport would drift from this one the
// first time either is edited (`invariants.md`: one mechanism, one
// implementation).
export const request = async (
  route,
  {
    method = 'GET',
    body = null,
    env = process.env,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retry = {},
    retryTransient = method === 'GET',
    deadlineAt = null,
    maxResponseBytes = null,
    responseByteBudget = null,
  } = {},
) => {
  const { baseUrl, email, token } = requireCredentials(env);
  const sleep = retry.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    const remainingMs = deadlineAt === null ? timeoutMs : deadlineAt - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      throw new Error(`jira ${method} ${route} timed out before its total operation budget elapsed`);
    }
    const requestTimeoutMs = Math.min(timeoutMs, remainingMs);
    const remainingBytes = responseByteBudget?.remaining ?? maxResponseBytes;
    const byteLimit =
      maxResponseBytes === null && remainingBytes === null
        ? null
        : Math.min(maxResponseBytes ?? Infinity, remainingBytes ?? Infinity);
    if (byteLimit !== null && (!Number.isFinite(byteLimit) || byteLimit <= 0)) {
      throw new Error(`jira ${method} ${route} exceeded its response byte budget before the request`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    let response;
    let payload = null;
    try {
      response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      // The body is read INSIDE the timed region: headers can arrive and the
      // body then stall, which is the same hung connection with a 200 on it
      // (› "keeps the timeout armed while the body is read").
      if (response.ok && response.status !== 204) {
        const contentLength = response.headers?.get?.('Content-Length') ?? null;
        const declaredBytes = contentLength === null ? null : Number(contentLength);
        if (
          byteLimit !== null &&
          declaredBytes !== null &&
          (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0 || declaredBytes > byteLimit)
        ) {
          throw new Error(`jira ${method} ${route} exceeded its response byte budget`);
        }
        if (byteLimit === null) {
          payload = await response.json();
        } else {
          const { text } = await readTextWithinByteLimit(
            response,
            byteLimit,
            method,
            route,
            responseByteBudget,
          );
          payload = JSON.parse(text);
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        throw new Error(`jira ${method} ${route} timed out after ${requestTimeoutMs} ms`, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) return payload;
    const retryable = retryTransient && TRANSIENT.has(response.status);
    if (retryable && attempt < MAX_ATTEMPTS) {
      const delay = retryDelayMs(response, attempt);
      const remaining = deadlineAt === null ? delay : deadlineAt - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0) {
        throw new Error(`jira ${method} ${route} timed out before its total operation budget elapsed`);
      }
      await sleep(Math.min(delay, remaining));
      continue;
    }
    // The status alone; never echo the response body, which can carry the token
    // back in an error envelope.
    const attempts = retryable ? ` after ${attempt} attempts` : '';
    throw new Error(`jira ${method} ${route} failed: ${response.status} ${response.statusText}${attempts}`);
  }
};

// `description` is requested because the triage dedupe matches the fingerprint
// inside it. Without it the dedupe silently never matched, so every "queue empty"
// stop filed a fresh issue instead of incrementing the one already there.
//
// A LIST, not a comma-joined string: the replacement endpoint takes its arguments
// in a JSON body, where `fields` is an array. Measured, because the failure mode
// decides how hard this is to notice: sending the joined form the retired query
// parameter wanted answers `400 Invalid request payload`, not a 200 with empty
// fields. It fails loudly, so a wrong value here cannot sit undetected.
const FIELDS = [
  'summary',
  'status',
  'labels',
  'priority',
  'created',
  'updated',
  'issuelinks',
  'description',
  'comment',
  // RP-221: the tracker's own assignee, read as the opaque accountId only.
  'assignee',
];

// --- the adapter contract ------------------------------------------------------

/**
 * An empty search result is ambiguous: it can mean there is no ready work, or
 * that Jira authenticated the account but did not let it browse this project.
 * Resolve that ambiguity only for a genuinely empty live search. The project
 * key comes through the same validation as the search query. Pinned in
 * test/template/queue-jira-visibility.test.ts (absent in a generated rig) ›
 * "fails closed before treating an empty search as an empty queue when Jira %s"
 * and "accepts a genuinely empty queue after the configured project is confirmed visible".
 */
const assertProjectVisible = async ({ project, jql, env, deadlineAt = null }) => {
  const projectKey = projectKeyOf({ project, jql });
  const permission = await request(
    `/rest/api/3/mypermissions?projectKey=${encodeURIComponent(projectKey)}&permissions=BROWSE_PROJECTS`,
    { env, deadlineAt },
  );
  if (permission?.permissions?.BROWSE_PROJECTS?.havePermission !== true) {
    throw new Error(
      `configured Jira project ${projectKey} is not visible: ` +
        'Jira did not confirm BROWSE_PROJECTS permission',
    );
  }
};

const inlineCommentaryIsComplete = (issue) => commentaryIsComplete(issue?.fields?.comment);

const commentIdOf = (comment, ticketId) => {
  const id = comment?.id;
  if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
    throw new Error(`jira comment metadata for ${ticketId} has a record without an id`);
  }
  return String(id);
};

/**
 * Replace a truncated search-field comment window with the authoritative,
 * bounded comment feed. Pinned in
 * test/template/jira-commentary-hydration.test.ts (absent in a generated rig) ›
 * "hydrates every comment before mapping a listed Jira issue while preserving
 * authoritative completeness". This deliberately returns raw issue data;
 * `toTicket` stays the pure mapper used by offline callers and by `find`.
 */
const hydrateCommentary = async (issue, { env, deadlineAt, budget }) => {
  if (inlineCommentaryIsComplete(issue)) return issue;
  const ticketId = issue?.key;
  if (typeof ticketId !== 'string' || ticketId === '') {
    throw new Error('jira comment hydration cannot read an issue without a key');
  }
  const inlineTotal = issue?.fields?.comment?.total;
  if (Number.isSafeInteger(inlineTotal) && inlineTotal > MAX_COMMENT_RECORDS) {
    throw new Error(`jira comment metadata for ${ticketId} exceeds the ${MAX_COMMENT_RECORDS}-record cap`);
  }

  let total = null;
  let startAt = 0;
  let pages = 0;
  const comments = [];
  const ids = new Set();

  while (true) {
    if (pages >= MAX_COMMENT_PAGES) {
      throw new Error(`jira comment metadata for ${ticketId} exceeded the ${MAX_COMMENT_PAGES}-page cap`);
    }
    if (deadlineAt - Date.now() <= 0) {
      throw new Error(`jira comment hydration for ${ticketId} timed out before its total operation budget elapsed`);
    }
    if (budget.bytes.remaining <= 0) {
      throw new Error(`jira comment metadata for ${ticketId} exceeded the response byte budget`);
    }
    // An earlier issue may have spent the shared records budget; refuse before
    // sending this issue's first request rather than after its round trip.
    if (total === null && budget.records.remaining <= 0) {
      throw new Error(`jira comment metadata for ${ticketId} found the shared record budget already exhausted`);
    }
    const page = await request(
      `/rest/api/3/issue/${encodeURIComponent(ticketId)}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE_SIZE}`,
      {
        env,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        deadlineAt,
        maxResponseBytes: Math.min(MAX_COMMENT_BYTES, budget.bytes.remaining),
        responseByteBudget: budget.bytes,
        // No retry: a failed read only leaves this one ticket incomplete, and
        // retries would spend the selection's shared deadline on it.
        retryTransient: false,
      },
    );
    pages += 1;
    if (
      !Number.isSafeInteger(page?.total) ||
      page.total < 0 ||
      !Number.isSafeInteger(page?.startAt) ||
      page.startAt !== startAt ||
      !Array.isArray(page?.comments)
    ) {
      throw new Error(`jira comment metadata for ${ticketId} is corrupt`);
    }
    if (total === null) {
      total = page.total;
      if (total > MAX_COMMENT_RECORDS || total > budget.records.remaining) {
        throw new Error(`jira comment metadata for ${ticketId} exceeds the bounded record cap`);
      }
      budget.records.remaining -= total;
    } else if (page.total !== total) {
      throw new Error(`jira comment metadata for ${ticketId} total grew or changed during hydration`);
    }
    if (page.comments.length > total - comments.length) {
      throw new Error(`jira comment metadata for ${ticketId} exceeds its declared total`);
    }
    for (const comment of page.comments) {
      const id = commentIdOf(comment, ticketId);
      if (ids.has(id)) {
        throw new Error(`jira comment metadata for ${ticketId} contains duplicate id ${id}`);
      }
      ids.add(id);
      comments.push(comment);
    }
    startAt += page.comments.length;
    // The comment endpoint's pages carry no isLast field, so the declared
    // total is the completion signal. Pinned in
    // test/template/jira-commentary-paging.test.ts (absent in a generated rig) ›
    // "hydrates a truncated comment window from comment pages that carry no
    // isLast field, as Jira Cloud returns them".
    if (page.isLast === true || comments.length === total) {
      if (comments.length !== total) {
        throw new Error(`jira comment metadata for ${ticketId} is incomplete`);
      }
      return {
        ...issue,
        fields: {
          ...(issue.fields ?? {}),
          comment: { total, comments },
        },
      };
    }
    if (page.comments.length === 0 || comments.length >= total) {
      throw new Error(`jira comment metadata for ${ticketId} is incomplete or did not advance`);
    }
  }
};

/**
 * Query fresh every time — the queue changes as the loop closes items and
 * unblocks their dependents, so a list read at the start of a run is wrong by the
 * second task. `issues` is the offline seam the tests use. Since AR-54 `limit`
 * is the PAGE size, not a result cap: `search` walks every page up to its own
 * `hardCap`, which this function leaves at the default (› "returns both pages
 * as one list").
 */
export const listEligible = async ({
  issues = null,
  project = null,
  jql = null,
  limit = 100,
  env = process.env,
} = {}) => {
  // Start this before the search await. A fresh per-comment deadline after a
  // long search would make the whole selection unbounded and lets a fake-clock
  // test advance past the first request before the hydration timer exists.
  const hydrationDeadlineAt = issues ? null : Date.now() + COMMENT_HYDRATION_TIMEOUT_MS;
  // `issues` is the offline seam: the mapping is pure, so every shape it has to
  // handle is testable without a network or a credential.
  const response = issues ? { issues } : await search({ project, jql, limit, env, deadlineAt: hydrationDeadlineAt });
  if (!issues && response.issues.length === 0) {
    await assertProjectVisible({ project, jql, env, deadlineAt: hydrationDeadlineAt });
  }
  const rawIssues =
    issues ??
    (await (async () => {
      const budget = {
        records: { remaining: MAX_COMMENT_RECORDS },
        bytes: { remaining: MAX_COMMENT_BYTES },
      };
      const hydrated = [];
      // Sequential on purpose: the caps above are shared by one selection and
      // must be checked before each outbound comment request.
      for (const issue of response.issues) {
        // One ticket's failed read must not fail the selection: keep the issue
        // as search returned it, whose truncated window maps to incomplete.
        // Pinned in test/template/jira-commentary-hydration.test.ts (absent in a generated rig) ›
        // "leaves only that ticket incomplete when the authoritative comment
        // read is unavailable or incomplete".
        try {
          hydrated.push(await hydrateCommentary(issue, { env, deadlineAt: hydrationDeadlineAt, budget }));
        } catch {
          hydrated.push(issue);
        }
      }
      return hydrated;
    })());
  return (
    rawIssues
      .map(toTicket)
      .filter((ticket) => ticket.state !== 'closed')
      // Deliberately a SECOND enforcement of the same list the query already
      // carries, and only here: `core.mjs` drops `triage` itself, with its own
      // stated reason, but nothing downstream knows about `operator-queue`. This
      // filter is what still holds when the query is bypassed — an `options.jql`
      // override, or a board whose labels were renamed. Both read EXCLUDED_LABELS,
      // so the two can disagree only by someone editing one of them.
      .filter((ticket) => !ticket.labels.some((label) => EXCLUDED_LABELS.includes(label)))
  );
};

/**
 * 🔴 `POST /rest/api/3/search/jql`, never `GET /rest/api/3/search` — the latter
 * was retired by Atlassian and answers `410 Gone`. Measured against a live Jira,
 * with the same credential answering `200` on `/rest/api/3/myself`, so it is the
 * path and not the auth. Both searching call sites (`listEligible` and the
 * `proposeTriage` dedupe) come through here, which is why one fix covers both.
 *
 * Pages through `nextPageToken` until the server sends none, or `hardCap`
 * issues (default 1000) are in hand, or `maxPages` requests (default 100) have
 * been made — each cap is announced on stderr, never
 * silent, because a board whose tail is dropped is exactly the board the loop
 * would otherwise believe it had read. `timeoutMs` and `retry` travel down to
 * every page. Pinned in the generator's `test/template/queue-jira.test.ts`
 * (absent in a generated rig) › "returns both pages as one list", › "sends the
 * token from page 1 in the body of the request for page 2" and › "stops at
 * hardCap and says on stderr that the list was capped".
 */
export const search = async ({
  project = null,
  jql = null,
  limit = 100,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retry = {},
  deadlineAt = null,
  hardCap = 1000,
  maxPages = 100,
  // Opt-in, and defaulted OFF for every existing caller: a repeated page
  // token is ambiguous on its own — a genuinely empty tail can repeat a
  // token exactly like a stalled one can — so `truncated` is left
  // `undefined` on that stop UNLESS a caller says it would rather treat the
  // ambiguity as truncation. `test/template/queue-jira.test.ts` (absent in a
  // generated rig) › "stops paging when a page brings no issues, even if
  // the token repeats" asserts the exact `{ issues: [] }` shape with no
  // `truncated` key at all on that path — predating this field, and
  // `toEqual` treats an `undefined` property as absent, which is what keeps
  // that assertion true with the default here. RP-279's spec-kit importer,
  // about to WRITE from what it reads, opts in explicitly
  // (`spec-kit-jira.mjs`'s own `searchProjected`) because for a write path
  // the ambiguity itself is the reason to refuse.
  reportRepeatedTokenTruncation = false,
} = {}) => {
  const query = buildJql({ project, jql });
  const issues = [];
  // Additive to the `{ issues }` shape every existing caller destructures: a
  // caller that only reads `.issues` is unaffected. `true` when `hardCap` or
  // `maxPages` stopped the walk with more pages available, `false` when the
  // walk read every page through `isLast`. Pinned in the same file › "reports
  // truncated: true when hardCap stops the walk with more pages available,
  // and false when every page is read".
  let truncated;
  let stoppedOnRepeatedToken = false;
  // Bounds beside hardCap, because a cap on issues alone is no bound at all
  // against a server that repeats a token: a token equal to the one just sent
  // ends the walk, and so does `maxPages` (default 100 requests), each with a
  // stderr line. An EMPTY page with a fresh token is NOT a stop — the enhanced
  // search endpoint may return short or empty pages while later pages exist,
  // and stopping there drops a real tail (› "keeps walking past an empty page
  // that carries a fresh token", › "stops paging when a page brings no issues,
  // even if the token repeats", › "caps the number of requests outright, and
  // says so on stderr").
  let nextPageToken = null;
  let pages = 0;
  do {
    pages += 1;
    const page = await request('/rest/api/3/search/jql', {
      method: 'POST',
      retryTransient: true,
      body: {
        jql: query,
        maxResults: limit,
        fields: FIELDS,
        ...(nextPageToken ? { nextPageToken } : {}),
      },
      env,
      timeoutMs,
      retry,
      deadlineAt,
    });
    const received = page?.issues ?? [];
    const room = Math.max(0, hardCap - issues.length);
    // A page — including a FINAL one marked isLast — can carry more issues
    // than the room left under hardCap. Dropping the overflow without
    // flagging it would let a caller believe a short, isLast-terminated read
    // was complete when it was actually capped.
    const overflowedThisPage = received.length > room;
    if (overflowedThisPage) truncated = true;
    issues.push(...received.slice(0, room));
    const sent = nextPageToken;
    nextPageToken = page?.isLast === true ? null : (page?.nextPageToken ?? null);
    if (overflowedThisPage && !nextPageToken) {
      process.stderr.write(
        `jira search: capped at ${hardCap} issues — the final page carried more than fit — ` +
          'raise hardCap or narrow the JQL\n',
      );
    }
    if (nextPageToken && nextPageToken === sent) {
      process.stderr.write(
        `jira search: the server repeated page token ${JSON.stringify(sent)} — ` +
          'stopping the walk; the tail of this board may not have been read\n',
      );
      stoppedOnRepeatedToken = true;
      if (reportRepeatedTokenTruncation) truncated = true;
      break;
    }
    if (nextPageToken && pages >= maxPages) {
      process.stderr.write(
        `jira search: capped at ${maxPages} requests with more pages available — ` +
          'the tail of this board was not read; raise maxPages or narrow the JQL\n',
      );
      truncated = true;
      break;
    }
    if (issues.length >= hardCap && nextPageToken) {
      process.stderr.write(
        `jira search: capped at ${hardCap} issues with more pages available — ` +
          'the tail of this board was not read; raise hardCap or narrow the JQL\n',
      );
      truncated = true;
      break;
    }
  } while (nextPageToken);
  if (!stoppedOnRepeatedToken) truncated = truncated ?? false;
  return { issues, truncated };
};

/**
 * One item by key, mapped raw — closed included. `listEligible` drops closed
 * items because selection must never take one; the close point needs to see
 * exactly that one. Honours the same offline `issues` seam.
 */
export const find = async (id, { issues = null, env = process.env } = {}) => {
  if (issues) {
    return issues.map(toTicket).find((ticket) => String(ticket.id) === String(id)) ?? null;
  }
  // 🔴 By key, never through `search`: `buildJql` carries `statusCategory != Done`
  // for selection's sake, so a search can never return the closed item this
  // point exists to see. A 404 is "the tracker has no such item" — `null`;
  // every other failure is raised as it is.
  try {
    const issue = await request(
      `/rest/api/3/issue/${encodeURIComponent(String(id))}?fields=${FIELDS.join(',')}`,
      { env },
    );
    return issue ? toTicket(issue) : null;
  } catch (error) {
    if (/ 404 /.test(String(error?.message))) return null;
    throw error;
  }
};

/**
 * RP-221 — this run's own tracker identity, as the opaque `accountId` only.
 * Never `displayName` or `emailAddress`: those never leave `/rest/api/3/myself`,
 * so a credential swap cannot leak a human's name into a journal, a claim
 * record or stdout through this path.
 *
 * Never throws — missing credentials, a network failure, a non-2xx response,
 * all resolve to `null`, exactly like `ownerOfLabels` resolving to "no owner"
 * on absence: a checkout that cannot identify itself cannot confirm a match,
 * and the caller (`selectionOf`, `claim`) already reads `null` as "fail closed
 * on an assigned item", never as "assume unassigned".
 */
export const currentActor = async ({ env = process.env } = {}) => {
  try {
    // No `retryTransient: false` override — `/myself` is a GET like any other
    // read, so it gets the adapter's normal transient retry (`request`'s own
    // default, `retryTransient = method === 'GET'`) rather than a bespoke
    // no-retry rule nothing here asked for.
    const me = await request('/rest/api/3/myself', { env });
    const id = me?.accountId;
    return typeof id === 'string' && id !== '' ? { id } : null;
  } catch {
    return null;
  }
};

export const resolveBlockers = (ticket) => (ticket.blockedBy ?? []).filter((b) => !b.resolved);

/**
 * Claim it before the first file is edited, not when the PR opens: an item being
 * worked while it still reads as available is invisible to the human and
 * re-selectable by the very next query.
 */
/**
 * Re-record the item's marker after a write of this adapter's own (AR-140).
 *
 * Every write here moves Jira's `updated`, so it is read back and retained for
 * attribution and compatibility. It does not re-baseline `.rig/claims/` and
 * cannot produce or clear a drift decision.
 *
 * Best-effort, like `proposeTriage`'s baseline: the write has landed by now,
 * and a read-back the tracker refused or a stale run directory is announced on
 * stderr, never thrown — a thrown write is retried and lands twice.
 */
const recordMarker = (ticket, updatedAt, env) => {
  try {
    recordTakeUp(env.RIG_RUN_DIR, { id: ticket.id, updatedAt });
  } catch (error) {
    process.stderr.write(
      `${ticket.id}: the write landed, but its marker was NOT re-recorded in ` +
        `${env.RIG_RUN_DIR} — ${error.message}\n`,
    );
  }
};

/**
 * Best-effort, like `proposeTriage`'s baseline: only writes made through this
 * adapter re-baseline, and only when a run directory is configured to receive
 * the marker — no run directory, no request at all, the same all-or-nothing
 * gate every caller here shares (`comment`, `escalate`, `close`, and the
 * verified `claim` below). A read-back the tracker refused is announced on
 * stderr, never thrown: the write has already landed, and a thrown rebaseline
 * would be retried by the caller onto an item already transitioned.
 */
const rebaseline = async (ticket, env) => {
  if (!env?.RIG_RUN_DIR) return;
  let updatedAt;
  try {
    const after = await request(`/rest/api/3/issue/${ticket.id}?fields=updated`, { env });
    updatedAt = toIso(after?.fields?.updated);
  } catch (error) {
    process.stderr.write(
      `${ticket.id}: the write landed, but its marker was NOT re-recorded in ` +
        `${env?.RIG_RUN_DIR ?? '(no run directory configured)'} — ${error.message}\n`,
    );
    return;
  }
  if (env?.RIG_RUN_DIR) recordMarker(ticket, updatedAt, env);
};

/**
 * RP-220 — verified, stale-safe claim.
 *
 * Assumption, stated because nothing offline can prove it: every claim
 * transition, a looped one included, writes its own changelog history —
 * measured on a live Jira 2026-09-24 (RP-249: the global `21 → In Progress`
 * transition is offered even when the issue is already In Progress, and
 * POSTing it — including that looped case — always appended one changelog
 * history and moved `updated` to that history's `created`); the fake in the
 * tests models it; untested against a live tracker beyond that one
 * measurement. It also assumes read-your-writes consistency: the read-back
 * below lands on a node that has already applied the write it is reading.
 * That pair is what makes the read-back a sound race detector: two claims
 * racing from the same selection snapshot always leave two histories after
 * it, and whichever controller reads back after both writes have landed sees
 * two and refuses — so at most one of them is ever told `claimed: true`.
 * Pinned by `test/template/queue-claim-verified.test.ts` (absent in a
 * generated rig) › "states, in its own header, that every claim transition —
 * a looped one included — writes its own changelog history, and that this is
 * untested against a live tracker", so the assumption cannot silently vanish.
 *
 * claim() throws before its write (a failed pre-read, or no in-progress
 * transition offered) or when the write itself fails outright — every path
 * returns once the write has landed, never merely because verification could not
 * confirm the outcome — exactly as every other mutating call in this adapter,
 * `test/template/queue-jira.test.ts` (absent in a generated rig) › "does not
 * retry %s" pins. `reason` is one of `claim-stale` (refused before
 * mutating — the item is no longer to do, moved since selection, reassigned
 * to another actor since selection, or assigned while this run's own tracker
 * identity could not be resolved — RP-221 round 2 tells the last two apart in
 * `detail`, never by repeating an id),
 * `claim-contended` (mutated, but the read-back could not attribute the sole
 * resulting history to this call) or `claim-unverifiable` (no selection
 * snapshot, refused with no request; or a request failed and the outcome could
 * not be read at all). Pinned in the generator's
 * `test/template/queue-claim-verified.test.ts` (absent in a generated rig) ›
 * every case under "jira claim() is verified and stale-selection safe
 * (RP-220)", including › "the Done criterion: two controllers racing from one
 * unchanged snapshot"; the two assignee-gate details are pinned in
 * `test/template/queue-assignee.test.ts` (absent in a generated rig) › every
 * case under "jira claim() refusal detail tells a genuine mismatch apart from
 * an unresolved actor (RP-221 round 2)".
 */
const CHANGELOG_TAIL = 20;

const instantOf = (iso) => new Date(iso).getTime();

/**
 * Read back after the transition POST and decide whether THIS call was the
 * sole claimant. Never throws: every failure here resolves to
 * `claim-unverifiable` in the caller, because the write has already landed.
 */
const verifyJiraClaim = async (ticket, snapshotMs, env) => {
  const after = await request(`/rest/api/3/issue/${ticket.id}?fields=status,updated`, { env });
  const fields = after?.fields ?? {};
  const category = statusCategory(fields);
  const head = await request(`/rest/api/3/issue/${ticket.id}/changelog?startAt=0&maxResults=1`, {
    env,
  });
  const total = Number(head?.total ?? 0);
  const startAt = Math.max(0, total - CHANGELOG_TAIL);
  const tail = await request(
    `/rest/api/3/issue/${ticket.id}/changelog?startAt=${startAt}&maxResults=${CHANGELOG_TAIL}`,
    { env },
  );
  const histories = Array.isArray(tail?.values) ? tail.values : [];
  const sinceSnapshot = histories.filter((entry) => instantOf(toIso(entry.created)) > snapshotMs);
  const soleStatusChange =
    sinceSnapshot.length === 1 &&
    Array.isArray(sinceSnapshot[0].items) &&
    sinceSnapshot[0].items.some((item) => item.field === 'status');
  if (category === 'indeterminate' && soleStatusChange) return { ok: true };
  return {
    ok: false,
    reason: 'claim-contended',
    detail:
      `${sinceSnapshot.length} change(s) landed since the selection snapshot; ` +
      `status now reads ${fields.status?.name ?? category}`,
  };
};

export const claim = async (
  ticket,
  {
    transitionId = null,
    env = process.env,
    projectRoot = process.cwd(),
    // RP-221 round 2: an OMITTED option (the key absent, so this destructures
    // to `undefined`) resolves this run's own tracker identity through the
    // same `currentActor()` selection already calls — the documented take-up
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
  const snapshotMs = instantOf(ticket.updatedAt);
  let actor = currentActorOption;
  const claimAuthority = async (fields) => {
    const category = statusCategory(fields);
    if (category !== 'new') {
      return {
        ok: false,
        claimed: false,
        reason: 'claim-stale',
        detail: `status is already ${fields.status?.name ?? category} (category ${category})`,
      };
    }
    const updatedAt = toIso(fields.updated);
    if (instantOf(updatedAt) !== snapshotMs) {
      return {
        ok: false,
        claimed: false,
        reason: 'claim-stale',
        detail: `updated moved from ${ticket.updatedAt} (selection) to ${updatedAt} before the claim`,
      };
    }
    const assignee = assigneeIdOf(fields.assignee);
    if (assignee !== null) {
      if (actor === undefined) actor = await currentActor({ env });
      if (!actor || assignee !== actor.id) {
        return {
          ok: false,
          claimed: false,
          reason: 'claim-stale',
          detail: actor
            ? 'assigned to another actor since selection'
            : "this run's tracker identity could not be resolved, and the item is assigned — a match cannot be confirmed",
        };
      }
    }
    return { ok: true };
  };

  // Pre-read: a failing read throws as any read does today — nothing has
  // been written yet. RP-221: `assignee` travels in the same read, so the
  // reassignment gate below costs no extra request.
  const pre = await request(`/rest/api/3/issue/${ticket.id}?fields=status,updated,assignee`, { env });
  const preFields = pre?.fields ?? {};
  const initialAuthority = await claimAuthority(preFields);
  if (!initialAuthority.ok) return initialAuthority;
  // RP-221: a human reassignment between selection and claim wins, without a
  // mutating request. Unassigned is fine; assigned to the current actor is
  // fine; assigned to anyone else — or assigned at all while the actor is
  // unknown — refuses, fail closed, exactly as an unknown owner does above
  // the seam. `assigneeIdOf` maps a present-but-unreadable assignee onto the
  // sentinel above, never onto `null`, so it is never mistaken for
  // unassigned here either.
  if (!transitionId) {
    const available = await request(`/rest/api/3/issue/${ticket.id}/transitions`, { env });
    const target = available.transitions.find(
      (transition) => statusCategory(transition.to ? { status: transition.to } : {}) === 'indeterminate',
    );
    if (!target) {
      throw new Error(
        `no in-progress transition available for ${ticket.id} — the board's workflow ` +
          'differs from the default. Pass options.transitionId.',
      );
    }
    transitionId = target.id;
  }
  const admission = admitClaim({ ticket, projectRoot, env });
  if (!admission.ok) return admission;
  const final = await request(`/rest/api/3/issue/${ticket.id}?fields=status,updated,assignee`, { env });
  const finalAuthority = await claimAuthority(final?.fields ?? {});
  if (!finalAuthority.ok) return finalAuthority;
  // The mutation itself: never retried on an ambiguous response, exactly as
  // every other mutating call in this adapter — a 5xx here may have already
  // applied the transition, and replaying it would apply it twice.
  await request(`/rest/api/3/issue/${ticket.id}/transitions`, {
    method: 'POST',
    body: { transition: { id: transitionId } },
    env,
  });

  // Past this point nothing throws: the write has landed, and a rejection
  // here would be retried by the caller onto an item already transitioned.
  let verified;
  try {
    verified = await verifyJiraClaim(ticket, snapshotMs, env);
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
      `${ticket.id}: the workflow claim landed, but its durable acknowledgement was NOT recorded — ` +
        `${error.message}\n`,
    );
  }
  await rebaseline(ticket, env);
  return { ok: true, claimed: true, workflowClaimRecorded };
};

export const comment = async (ticket, body, { env = process.env } = {}) => {
  await request(`/rest/api/3/issue/${ticket.id}/comment`, {
    method: 'POST',
    body: {
      body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] },
    },
    env,
  });
  await rebaseline(ticket, env);
  return { ok: true };
};

export const removeLabel = async (ticket, label, { env = process.env } = {}) => {
  const id = runnerLabelRemovalOf(ticket, label);
  if (!id) return { ok: false, reason: 'remove-label-refused' };
  const before = await request(`/rest/api/3/issue/${encodeURIComponent(id)}?fields=labels`, { env });
  const beforeLabels = before?.fields?.labels;
  if (!Array.isArray(beforeLabels)) return { ok: false, reason: 'remove-label-unverifiable' };
  const beforeNames = beforeLabels.map((entry) => (typeof entry === 'string' ? entry : entry?.name));
  if (beforeNames.some((entry) => typeof entry !== 'string')) {
    return { ok: false, reason: 'remove-label-unverifiable' };
  }
  if (!beforeNames.includes(RUNNER_OWNED_LABEL)) {
    return { ok: false, reason: 'remove-label-not-confirmed' };
  }
  await request(`/rest/api/3/issue/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: { update: { labels: [{ remove: RUNNER_OWNED_LABEL }] } },
    env,
  });
  const after = await request(`/rest/api/3/issue/${encodeURIComponent(id)}?fields=labels`, { env });
  const labels = after?.fields?.labels;
  if (!Array.isArray(labels)) return { ok: false, reason: 'remove-label-unverifiable' };
  const names = labels.map((entry) => (typeof entry === 'string' ? entry : entry?.name));
  if (names.some((entry) => typeof entry !== 'string')) return { ok: false, reason: 'remove-label-unverifiable' };
  return names.includes(RUNNER_OWNED_LABEL) ? { ok: false, reason: 'remove-label-not-confirmed' } : { ok: true };
};

/**
 * 🔴 `transitioned` is read back from the tracker, never inferred from the
 * argument. The first version returned `Boolean(transitionId)` — a fact about
 * the call, reported as a fact about the issue — so a transition the workflow
 * rejected, or one that landed in a status outside the `done` category, was
 * published as a close (AR-135).
 */
export const close = async (ticket, { prUrl = null, transitionId = null, env = process.env } = {}) => {
  if (!transitionId) {
    let available;
    try {
      available = await request(`/rest/api/3/issue/${ticket.id}/transitions`, { env });
    } catch (error) {
      return { ok: false, transitioned: false, reason: 'close-transition-discovery-failed', detail: error.message };
    }
    const transitions = available?.transitions;
    if (
      !Array.isArray(transitions) ||
      !transitions.every(
        (transition) =>
          transition &&
          typeof transition.id === 'string' &&
          transition.id !== '' &&
          transition.to &&
          typeof transition.to === 'object',
      )
    ) {
      return { ok: false, transitioned: false, reason: 'close-transition-discovery-malformed' };
    }
    const target = transitions.find(
      (transition) => statusCategory(transition.to ? { status: transition.to } : {}) === 'done',
    );
    if (!target?.id) {
      return { ok: false, transitioned: false, reason: 'close-done-transition-unavailable' };
    }
    transitionId = target.id;
  }

  try {
    await request(`/rest/api/3/issue/${ticket.id}/transitions`, {
      method: 'POST',
      body: { transition: { id: transitionId } },
      env,
    });
  } catch (error) {
    return { ok: false, transitioned: false, reason: 'close-transition-rejected', detail: error.message };
  }

  let after;
  try {
    after = await request(`/rest/api/3/issue/${ticket.id}?fields=status,updated`, { env });
  } catch (error) {
    return { ok: false, transitioned: false, reason: 'close-readback-failed', detail: error.message };
  }
  const fields = after?.fields ?? {};
  // Through the same announce-never-throw path as `rebaseline`: the round
  // that inlined `recordTakeUp` here reintroduced a throw on a stale run
  // directory after the transition had landed.
  if (env?.RIG_RUN_DIR) recordMarker(ticket, toIso(fields.updated), env);
  const transitioned = statusCategory(fields) === 'done';
  if (!transitioned) {
    return {
      ok: false,
      transitioned: false,
      reason: 'close-not-confirmed',
      status: fields.status?.name ?? null,
    };
  }
  await recordItemClosed(env?.RIG_RUN_DIR, { ticket: ticket.id });
  try {
    await comment(ticket, prUrl ? `Landed in ${prUrl}.` : 'Closed by the run.', { env });
  } catch (error) {
    return { ok: false, transitioned: true, reason: 'close-comment-failed', detail: error.message };
  }
  return {
    ok: true,
    transitioned: true,
    status: fields.status?.name ?? null,
  };
};

/**
 * Escalate: the diagnosis goes on the item and the item is labelled so the next
 * selection cannot pick it up. It stays IN PROGRESS on purpose — moving it back to
 * a selectable state is how one stuck task gets worked three times.
 */
export const escalate = async (ticket, diagnosis, { env = process.env } = {}) => {
  await comment(ticket, diagnosis, { env });
  await request(`/rest/api/3/issue/${ticket.id}`, {
    method: 'PUT',
    body: { update: { labels: [{ add: 'escalated' }] } },
    env,
  });
  await rebaseline(ticket, env);
  // Counted through the one recorder, never a counter of this adapter's own —
  // "twice in a row" has to mean the same thing on every tracker.
  await recordEscalation(env.RIG_RUN_DIR, { ticket: ticket.id });
  return { ok: true };
};

/**
 * Jira refuses a summary longer than this, and creates nothing: `400
 * {"errors":{"summary":"Summary can't exceed 255 characters."}}` (RP-121). The
 * summary is therefore a prefix; the full `change` stays in the description,
 * where the fingerprint lives too, so the dedupe does not depend on the cut.
 * The cut never leaves half of a surrogate pair behind. Pinned in
 * `test/template/queue-jira.test.ts` › "bounds the POSTed summary so a
 * 2186-character change still files, keeping the full text in the body".
 */
const MAX_SUMMARY_LENGTH = 255;

// Exported for RP-279's `spec-kit-jira.mjs`, which needs the same 255-byte
// summary cut for a projected task title that `triageItemFor` already applies
// to a proposal, and for `spec-kit-import.mjs`'s GitHub title (RP-441), with
// GitHub's own maximum — one rule, one implementation.
export const boundedSummary = (text, max = MAX_SUMMARY_LENGTH) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/**
 * 🔴 INVARIANT 2: the agent never creates its own work. A proposal is labelled
 * `triage`, which `buildJql` excludes explicitly, and it never receives a ready
 * marker — so the only route from proposal to work runs through a human.
 */
export const triageItemFor = (proposal) => {
  validateProposal(proposal);
  const fingerprint = fingerprintOf(proposal);
  return {
    title: boundedSummary(`proposal: ${proposal.change}`),
    body: [
      `- finding — ${proposal.finding}`,
      `- part to change — ${proposal.part}`,
      `- proposed change — ${proposal.change}`,
      `- how the next run proves it — ${proposal.proof}`,
      ...(proposal.measured ? [`- measured — ${proposal.measured}`, `- inferred — ${proposal.inferred}`] : []),
      '',
      `fingerprint: ${fingerprint}`,
      ...(proposal.asOf ? [`asOf: ${proposal.asOf}`] : []),
      '',
      'The loop proposes; the owner patches. Self-applying a change to its own',
      'rulebook is how an unattended run drifts irreversibly.',
    ].join('\n'),
    labels: ['triage'],
    selectable: false,
    fingerprint,
  };
};

/** File the proposal, or increment the one already carrying this fingerprint. */
/**
 * The proposals on file, as `{ id, body }` — every `triage`-labelled issue, the
 * body being its DESCRIPTION, which is where the fingerprint and `asOf` were
 * written. An earlier dedupe mapped candidates through `toTicket` — which emits
 * no body at all — so the predicate was always false and twenty identical stops
 * filed twenty issues against the tracker.
 */
export const listProposals = async ({
  existing = null,
  project = null,
  jql = null,
  env = process.env,
  retry = {},
} = {}) => {
  if (existing) return existing;
  // Project-qualified, like every query this adapter sends (AR-51): the key is
  // options.project, or the one options.jql leads with — `buildJql` refuses
  // both when they disagree, so the triage query can only read this board.
  const key = projectKeyOf({ project, jql });
  const response = await search({ jql: `project = ${key} AND labels = triage ORDER BY created DESC`, env, retry });
  return response.issues.map((issue) => ({ id: issue.key, body: descriptionTextOf(issue) }));
};

export const proposeTriage = async (
  rawProposal,
  { project = null, jql = null, existing = null, env = process.env, retry = {} } = {},
) => {
  const proposal = withAsOf(rawProposal);
  const item = triageItemFor(proposal);
  const duplicate = duplicateOf(item, await listProposals({ existing, project, jql, env, retry }));

  if (duplicate) {
    await comment(duplicate, `Seen again (fingerprint ${item.fingerprint}). Incrementing.`, { env });
    return { ok: true, incremented: duplicate.id, item };
  }
  if (!project) {
    throw new Error('filing a triage proposal needs options.project');
  }
  const created = await request('/rest/api/3/issue', {
    method: 'POST',
    body: {
      fields: {
        project: { key: project },
        summary: item.title,
        issuetype: { name: 'Task' },
        labels: item.labels,
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: item.body }] }],
        },
      },
    },
    env,
  });
  // The proposal's own baseline (AR-138): its marker as filed, recorded as a
  // take-up in the run that filed it, so the next run that is offered it
  // compares against something. Read back rather than assumed — the marker is
  // the tracker's, and `created` carries only the key. No run directory →
  // nothing recorded, and the proposal is still filed.
  //
  // 🔴 Best-effort, and it says so: the proposal is FILED by now, and a throw
  // here — a read-back the tracker refused, a stale or unwritable run
  // directory in `updateState` — would tell the caller the filing failed when
  // it succeeded, and the natural response (file again) double-files. The same
  // defect `recordEscalation` closes for escalations; announced on stderr,
  // because a baseline silently missing reads as a first sight later.
  const id = created?.key ?? null;
  if (id && env.RIG_RUN_DIR) {
    try {
      const after = await request(`/rest/api/3/issue/${id}?fields=updated`, { env });
      recordTakeUp(env.RIG_RUN_DIR, { id, updatedAt: toIso(after?.fields?.updated) });
    } catch (error) {
      process.stderr.write(
        `proposeTriage: ${id} is filed, but its baseline was NOT recorded in ` +
          `${env.RIG_RUN_DIR} — ${error.message}\n`,
      );
    }
  }
  return { ok: true, filed: item.title, id, item };
};
