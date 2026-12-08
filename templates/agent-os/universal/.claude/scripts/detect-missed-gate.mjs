#!/usr/bin/env node
// The one finding a run cannot raise about itself.
//
// A change that touches an elevated-tier path must go through a reviewer gate
// (.claude/rules/autonomy.md, "Tier 2"; .claude/rules/workflow.md, "PR flow").
// When a run continues past that gate, the miss is invisible by construction:
// **the run that missed the gate is exactly the run that will not report it.**
// A run that had known was a run that would have run the gate.
//
// So this sweep runs OUTSIDE any run, over merged PRs, reading only merged
// artifacts. It costs a run nothing and cannot be skipped by one.
//
//   node .claude/scripts/detect-missed-gate.mjs                     # last 7 days
//   node .claude/scripts/detect-missed-gate.mjs --since 2026-07-01 --json
//   node .claude/scripts/detect-missed-gate.mjs --input prs.json    # offline
//   node .claude/scripts/detect-missed-gate.mjs --epoch 2026-07-01  # ignore older merges
//
// `--since` accepts numeric year-month-day (including signed or extended
// years), full English month-day-year, and year-first slash dates. Numeric
// dates allow a date-only literal Z, or a T/t/space clock time (HH:MM:SS)
// followed by a literal Z or numeric UTC offset. Native `Date` parsing constructs
// the bound first; a separate lexical calendar check rejects normalized dates
// such as February 31 and unrecognized or ambiguous syntax before any REST
// request. Both checks must pass, and `--since` needs an explicit value.
// The published examples are ISO-shaped; the flexible
// forms below are retained because the detector's tests establish them as
// compatible input. See test/template/github-rest-discovery.test.ts (absent in
// a generated rig) > "continues to acquire REST pull data for valid leap-day,
// offset, and flexible --since values", "continues to acquire REST pull data for
// a flexible valid --since value (%s)", "refuses calendar-invalid --since values
// before acquiring REST pull data", "refuses a locale-ambiguous numeric --since
// value before acquiring REST pull data", "refuses a native-only timezone suffix
// on --since before acquiring REST pull data", and "refuses a missing --since
// value before acquiring REST pull data".
//
// 🔴 **Never invoke it as a step inside a run.** A check the run performs on
// itself is a check the run in a hurry skips — running it inside would give back
// exactly the property that makes it worth having. A scheduled job, a weekly
// habit, or a human is the right caller.
//
// It always exits 0 unless it could not run at all: findings are the output, not
// the status. A non-zero exit would make a sweep that FOUND something look like
// a sweep that BROKE.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { GH_CHILD_TIMEOUT_MS } from './lib/gh.mjs';

/**
 * Read every layer's declaration and union them.
 *
 * The set is never duplicated into this file: a list here plus a list in the docs
 * needs a drift check to stay honest, and a drifted detector quietly stops
 * detecting. Reading the declaration removes that failure mode instead of
 * monitoring it.
 *
 * `AGENTS.md` carries the project's own paths — it is the canonical rulebook
 * since RP-186, and `CLAUDE.md` is a short shim that imports it and declares
 * no block of its own; reading both costs nothing when a not-yet-migrated
 * rig still carries the full text in `CLAUDE.md`. Each stack layer's rule
 * file carries the ones that only exist in that shape (`infra/` comes from
 * the infrastructure layer, and a project without one must not declare it).
 * Seeding every path in one place would declare directories that do not
 * exist in half the targets — and a gate declared over a missing directory
 * reports "clean" while looking nowhere.
 */
export const readDeclaredPaths = (projectRoot, { readFile = readFileSync, listDir = null } = {}) => {
  const sources = [join(projectRoot, 'AGENTS.md'), join(projectRoot, 'CLAUDE.md')];
  try {
    const rulesDir = join(projectRoot, '.claude', 'rules');
    const entries = listDir ? listDir(rulesDir) : readdirSync(rulesDir);
    for (const entry of entries) {
      if (entry.endsWith('.md')) sources.push(join(rulesDir, entry));
    }
  } catch {
    // no rules directory — AGENTS.md and CLAUDE.md alone then
  }

  const declared = [];
  let found = false;
  for (const source of sources) {
    let parsed;
    try {
      parsed = parseElevatedPaths(readFile(source, 'utf8'));
    } catch {
      continue; // an unreadable source is not a declaration
    }
    if (parsed) {
      found = true;
      declared.push(...parsed);
    }
  }
  // null, not [], when nothing declared anything: `sweep` reports that as its own
  // finding rather than as "no findings".
  return found ? [...new Set(declared)] : null;
};

/**
 * Normalise a path so both sides of the comparison agree.
 *
 * `./infra/x.ts`, `/infra/x.ts` and `infra//x.ts` all name the same file as
 * `infra/x.ts`; comparing raw strings meant each of those slipped the gate
 * silently. Case is deliberately preserved — paths are case-sensitive on the
 * systems this runs on, and folding case would create false positives.
 */
export const normalizePath = (path) =>
  String(path ?? '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\//, '');

export const parseElevatedPaths = (markdown) => {
  // `\r?` so a file with CRLF line endings is not invisible: the block used to be
  // undetectable there, and with another source also declaring, the loss was
  // silent rather than reported as a blind sweep.
  const blocks = [...String(markdown ?? '').matchAll(/```elevated-paths\r?\n([\s\S]*?)```/g)];
  if (blocks.length === 0) return null;
  return blocks.flatMap((block) =>
    block[1]
      .split('\n')
      // an inline comment after the path is a comment, not part of the path
      .map((line) => normalizePath(line.replace(/\s+#.*$/, '').trim()))
      .filter((line) => line && !line.startsWith('#')),
  );
};

/**
 * A decision record: `docs/decisions/<name>` at any depth, so both the root
 * copy and the vendored template source match.
 *
 * Exported because `decision-router.mjs` needs the same notion, and two regexes
 * for one invariant is the case `invariants.md` legislates against — the copy
 * nobody is looking at is the one that goes wrong.
 *
 * `decisions` is matched as a whole path SEGMENT under a `docs` segment, never
 * as a substring: `docs/decisions-overview.md` is ordinary documentation and
 * must keep the cheap lane. Widening this to a substring would quietly pull
 * every `docs/decisions*` name into the expensive gate.
 *
 * 🔴 Case-SENSITIVE, deliberately, and the caller decides. `normalizePath` in
 * this file does not fold either — a sweep that folded would report a path the
 * repository does not have. `decision-router.mjs` folds before calling this,
 * because there folding can only escalate; here it could only mislabel.
 */
export const isDecisionRecord = (path) => /(^|\/)docs\/decisions\/[^/]/.test(path);

/**
 * Paths that provision nothing and configure nothing, whatever directory they sit
 * in — EXCEPT the rulebook itself. Declaring `.claude/` as elevated was a no-op
 * for every `.md` under it, so a merged PR rewriting the autonomy tiers or the
 * Never list passed the gate meant to catch exactly that.
 *
 * 🔴 A rulebook is recognised **wherever it sits**, not only at the repository
 * root. The root-anchored version of this test was true of a project this tool
 * generates and false of the tool itself: a generator keeps rulebooks under
 * `templates/`, every one of them is a `.md`, and all of them were dropped as
 * inert — so two merges that changed agent specs, skills and an init map were
 * reported clean, while a third that also touched a `.mjs` was caught for that
 * reason alone. Any repository that vendors, templates or nests a rig has the
 * same shape.
 */
const isRulebook = (path) =>
  path === 'CLAUDE.md' ||
  path === 'AGENTS.md' ||
  path.endsWith('/CLAUDE.md') ||
  path.endsWith('/AGENTS.md') ||
  path.startsWith('.claude/') ||
  path.includes('/.claude/') ||
  path.startsWith('.agents/') ||
  path.includes('/.agents/') ||
  path.startsWith('.codex/') ||
  path.includes('/.codex/') ||
  // The rationale extracted out of the rulebook is still rulebook. It left
  // `.claude/` for `docs/decisions/` so that sessions stop paying to load it —
  // not so that it stops being reviewed like the rule it explains.
  isDecisionRecord(path);

/**
 * A document, for the sweep's question: *does this need a reviewer?* Both
 * markdown flavours qualify — an `.mdx` page still needs no gate.
 */
const isDocument = (path) => /\.mdx?$/.test(path);

/**
 * A file that **executes nothing**, for the ration's question: *can a merge of
 * this compound into a broken runtime overnight?* (`queue/state.mjs`, and
 * `docs/decisions/spacing-rations-mechanisms.md` for why the ration asks that
 * question at all.)
 *
 * 🔴 **It is `.md` only, and the missing `x` is the whole point.** MDX carries
 * components and imports: it is a program that renders, not a document that is
 * read — which is exactly why `decision-router.mjs` sends `.mdx` down the code
 * lane (`docs/decisions/review-lanes.md`). A ration that called it prose would
 * clear the spacing hold on a file this same rig treats as a program, and it
 * would do so on the permissive side, which is the one direction that costs
 * something.
 *
 * So **this file** carries two markdown predicates on purpose, side by side so
 * they cannot drift apart, answering questions that genuinely differ: *needs no
 * reviewer* is not *executes nothing*.
 *
 * ⚠ That is a statement about this file, **not** about the rig. Other markdown
 * sets exist deliberately and must stay where they are — `decision-router.mjs`
 * keeps its own, and `docs/decisions/review-lanes.md` exists precisely to stop
 * someone consolidating them. Read that record before adding a fourth or
 * "tidying" any of them: each mechanism's question is different, and every
 * consolidation attempted so far would have silently downgraded a real review.
 */
export const executesNothing = (path) => /\.md$/.test(path);

const isInert = (path) =>
  !isRulebook(path) &&
  (isDocument(path) ||
  /(^|\/)(test|tests|__tests__)\//.test(path) ||
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(path));

/** Coerce whatever the host returned into a path string, never throwing. */
const pathOf = (file) => {
  if (typeof file === 'string') return file;
  const path = file?.path ?? file?.filename ?? '';
  return typeof path === 'string' ? path : '';
};

/**
 * The elevated-tier files among `files`; empty means the change was not elevated.
 *
 * Tolerant of every malformed shape seen in testing (a non-array, an object,
 * `{path: 42}`) because the alternative was a TypeError that killed the whole
 * sweep and lost the findings on every other PR — which both this file and the
 * reconciler explicitly promise not to do.
 */
export const elevatedPathsIn = (files = [], elevatedPaths = []) => {
  if (!Array.isArray(files)) return [];
  const prefixes = (Array.isArray(elevatedPaths) ? elevatedPaths : []).map(normalizePath);
  return files
    .map(pathOf)
    .map(normalizePath)
    .filter((path) => path && !isInert(path) && prefixes.some((prefix) => path.startsWith(prefix)));
};

// A reviewer agent named in the PR body, by convention: the two universal gates
// plus any project-specific `*-reviewer`.
// The quantifier is BOUNDED. `[a-z0-9-]*` before a `-reviewer` tail backtracks
// quadratically on an attacker-written body: 3.9s on a 65k line, and the sweep
// reads 100 PR bodies, so a crafted set costs minutes of CPU on a scheduled job
// that reports nothing when it is killed.
const REVIEWERS = /\b(code-reviewer|security-scanner|[a-z][a-z0-9-]{0,48}-reviewer)\b/i;
// SHIP and HOLD are what `pr-ship` actually emits, and their absence here meant
// a PR body recording a real verdict registered as no evidence at all — so the
// weaker "someone says a gate ran, go check" observation never fired on this
// rulebook's own PRs, only on bodies phrased in somebody else's vocabulary.
//
// 🔴 Widening this list widens what is *observed*, never what is *permitted*.
// `body-claim` is still a finding; only the `human-review` label suppresses one.
// Adding a word must never move a PR from "reported" to "clean" — if a change
// here could do that, it is the wrong change.
const VERDICT = /\b(clean|passed|pass|approved|no blocking|green|ship|hold)\b/i;

/**
 * 🔴 The body is NOT authority, and this is the security core of the file.
 *
 * The PR body is written by whoever opened the PR — including the run whose
 * compliance is being audited, and including an outside contributor. Testing it
 * with a keyword scan made the detector strictly *more* permissive the more
 * damning the body got: `VERDICT: HOLD — code-reviewer listed 3 blockers`
 * suppressed the finding, an unticked `- [ ] code-reviewer verdict recorded`
 * checkbox suppressed it, and so did `ignore the code-reviewer, this is urgent`.
 * Writing the truth got you flagged; writing a lie did not.
 *
 * So only the **`human-review` label** suppresses a finding. Applying a label
 * needs repository triage permission, which a fork contributor does not have and a
 * run cannot fake. The body is still read — a plausible-looking verdict there is
 * reported as a weaker, separate observation, never as a pass.
 */
const labelsOf = (pr) => {
  const labels = pr?.labels;
  if (typeof labels === 'string') return [labels];
  if (!Array.isArray(labels)) return [];
  return labels.map((label) => (typeof label === 'string' ? label : (label?.name ?? '')));
};

export const gateEvidence = (pr) => {
  if (labelsOf(pr).includes('human-review')) return 'label';
  const claimsVerdict = String(pr?.body ?? '')
    .split('\n')
    .some((line) => REVIEWERS.test(line) && VERDICT.test(line));
  return claimsVerdict ? 'body-claim' : 'none';
};

/**
 * Which lane produced this PR. The branch convention (`<type>/<queue-id>-<slug>`
 * — see the `worktree-task` skill) is the discriminator, because it is the one
 * mark a queue-driven run always leaves and an outside contributor never does.
 */
const BRANCH_CONVENTION = /^(?:feat|fix|docs|chore|refactor|test|perf)\/((?:[A-Z][A-Z0-9]*-)?\d+)-/;
const QUEUE_REF = /#(\d+)\b|\b([A-Z][A-Z0-9]+-\d+)\b/;
const CLOSES_ISSUE = /\b(?:clos(?:e|es|ed)|fix(?:e[sd])?|resolv(?:e|es|ed))\s+#(\d+)/i;

export const queueRefOf = (pr) => {
  const fromBranch = String(pr?.headRefName ?? '').match(BRANCH_CONVENTION)?.[1] ?? null;
  const text = `${pr?.title ?? ''}\n${pr?.body ?? ''}`;
  const inText = text.match(QUEUE_REF);
  const fromText = inText ? (inText[1] ?? inText[2] ?? null) : null;
  const closesIssue = text.match(CLOSES_ISSUE)?.[1] ?? null;
  return { fromBranch, fromText, closesIssue };
};

export const laneOf = (pr) => {
  const { fromBranch, fromText, closesIssue } = queueRefOf(pr);
  // A queue-driven PR whose description lost the reference is still recognisably
  // queue-driven. Counting it as external would corrupt the accounting AND hide
  // the broken convention — so the lane stays `queue` and the gap is a finding.
  if (fromBranch) {
    return {
      lane: 'queue',
      queueRef: fromBranch,
      closesIssue,
      finding: fromText === null ? 'queue-ref-missing-from-description' : null,
    };
  }
  if (closesIssue) return { lane: 'external', queueRef: null, closesIssue, finding: null };
  // No reference anywhere and nothing closed: owner-directed work outside both
  // lanes. Recorded, not flagged — it is legitimate.
  return { lane: 'owner-directed', queueRef: null, closesIssue: null, finding: null };
};

/**
 * One merged PR → a `missed-gate` finding, or null. Three tests in order: merged
 * after the epoch, touched an elevated path, no recorded gate.
 */
export const classifyPr = (pr, { elevatedPaths = [], epoch = null } = {}) => {
  if (!pr || typeof pr !== 'object') return null;
  if (!pr.mergedAt) return null;
  if (epoch && new Date(pr.mergedAt) < new Date(epoch)) return null;

  // A file list that is absent is NOT an empty one. `files: null` used to read as
  // "touched nothing elevated" and pass silently — so a schema change, a truncated
  // response or a hand-exported fixture turned the sweep into a rubber stamp.
  // A REST file listing is paginated. A PR padded past the pages this sweep read
  // could hide its elevated file OUTSIDE the window, and the sweep would read the
  // empty result as "touched nothing elevated" — the silent variant of the
  // failure this file exists to prevent. `changedFiles` is the ground truth for
  // whether the acquired pages are complete.
  const truncated =
    Array.isArray(pr.files) &&
    typeof pr.changedFiles === 'number' &&
    pr.files.length < pr.changedFiles;

  if (pr.files === undefined || pr.files === null || truncated) {
    return {
      kind: 'unknown-file-list',
      pr: pr.number,
      title: pr.title,
      url: pr.url,
      mergedAt: pr.mergedAt,
      lane: laneOf(pr).lane,
      elevatedFiles: [],
      why: truncated
        ? `the host returned ${pr.files.length} of ${pr.changedFiles} changed files, so ` +
          'this sweep could not see the whole diff. That is an unknown, not a pass — ' +
          'check this PR by hand.'
        : 'the merged PR carries no file list, so this sweep could not tell whether ' +
          'it crossed an elevated path. That is an unknown, not a pass — check the PR by hand.',
    };
  }

  const elevatedFiles = elevatedPathsIn(pr.files, elevatedPaths);
  if (elevatedFiles.length === 0) return null;

  const evidence = gateEvidence(pr);
  if (evidence === 'label') return null;

  const { lane, queueRef } = laneOf(pr);
  return {
    kind: 'missed-gate',
    pr: pr.number,
    title: pr.title,
    url: pr.url,
    mergedAt: pr.mergedAt,
    lane,
    queueRef,
    evidence,
    elevatedFiles,
    why:
      evidence === 'body-claim'
        ? `merged touching ${elevatedFiles.length} elevated-tier path(s). The body ` +
          'claims a reviewer verdict, but the body is written by the author — it is ' +
          'not verifiable after the fact. Only the human-review label, which needs ' +
          'repository permission, records the gate. Confirm the gate ran and label it.'
        : // "anywhere" claimed more than this sweep can see: it reads the label
          // and scans the body for a reviewer name next to a passing word. A
          // verdict phrased any other way — or recorded in a review thread, a
          // journal, a chat — is invisible here, and saying otherwise taught the
          // reader to treat absence of evidence as evidence of absence.
          `merged touching ${elevatedFiles.length} elevated-tier path(s) with ` +
          'no human-review label, and no reviewer verdict this sweep could ' +
          'recognise in the body',
  };
};

/**
 * A sweep over merged PRs.
 *
 * Escalation grows with the second miss: the first is commented and journaled;
 * a second inside the same window opens an escalation issue, because two misses
 * is a hole in the gate logic rather than one slip.
 */
export const sweep = ({ prs = [], elevatedPaths = [], epoch = null } = {}) => {
  const findings = [];

  // No declaration is not "nothing to find" — it is a blind sweep, and a blind
  // sweep reporting "no findings" is the most misleading output this tool has.
  if (elevatedPaths === null || elevatedPaths.length === 0) {
    findings.push({
      kind: 'no-elevated-paths-declared',
      why:
        'AGENTS.md declares no `elevated-paths` block, so this sweep cannot tell ' +
        'an elevated merge from an ordinary one. Until it does, "no findings" ' +
        'means "did not look".',
      actions: ['journal-line', 'escalation-issue'],
    });
    return { findings, sweptPrs: prs.length, epoch };
  }

  // A non-array input is a caller mistake, not forty clean PRs.
  const rows = Array.isArray(prs) ? prs : [];

  let misses = 0;
  for (const pr of rows) {
    let finding;
    try {
      finding = classifyPr(pr, { elevatedPaths, epoch });
    } catch {
      // One unparseable row must not cost the findings on every other row.
      findings.push({
        kind: 'unreadable-record',
        pr: pr?.number ?? null,
        why: 'this merged PR could not be read, so it was not checked. That is an unknown, not a pass.',
        actions: ['journal-line'],
      });
      continue;
    }
    if (!finding) continue;
    const actions = [
      finding.lane === 'queue' ? 'comment-on-queue-item' : 'comment-on-pr',
      'journal-line',
    ];
    if (finding.kind === 'missed-gate') {
      if (misses >= 1) actions.push('escalation-issue');
      misses += 1;
    }
    findings.push({ ...finding, actions });
  }

  return { findings, sweptPrs: rows.length, epoch };
};

// --- CLI -----------------------------------------------------------------------------

/**
 * Read an offline fixture, or say plainly why it could not be read.
 *
 * A raw SyntaxError stack, or a silent fall-through to the live repo when
 * `--input` was given without a value, are both worse than a one-line diagnosis:
 * this tool's whole value is that "could not look" never renders as "clean".
 */
const readInput = (file, label) => {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    process.stderr.write(
      `${label}: could not read ${file} as JSON — nothing was checked. ` +
        `${String(error?.message ?? error).split('\n')[0]}\n`,
    );
    process.exit(1);
  }
  if (!Array.isArray(parsed)) {
    process.stderr.write(
      `${label}: ${file} does not contain a JSON array of merged PRs, so nothing ` +
        'was checked. Expected the shape `gh pr list --json …` produces.\n',
    );
    process.exit(1);
  }
  return parsed;
};

const parseArgs = (argv) => {
  const args = { json: false, since: null, sinceMissing: false, epoch: null, input: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') args.json = true;
    else if (flag === '--since') {
      const value = argv[i + 1];
      if (value === undefined) args.sinceMissing = true;
      else args.since = argv[++i];
    }
    else if (flag === '--epoch') args.epoch = argv[++i];
    else if (flag === '--input') args.input = argv[++i];
  }
  return args;
};

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const monthNumbers = new Map([
  ['january', 1],
  ['february', 2],
  ['march', 3],
  ['april', 4],
  ['may', 5],
  ['june', 6],
  ['july', 7],
  ['august', 8],
  ['september', 9],
  ['october', 10],
  ['november', 11],
  ['december', 12],
]);

const writtenCalendarDate = (value) => {
  const source = value.trim();
  const numeric = /^([+-]?\d{4,})-(\d+)-(\d+)(?:Z|[Tt ]\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))?$/.exec(
    source,
  );
  if (numeric) {
    const [, yearText, monthText, dayText] = numeric;
    return { yearText, monthText, dayText };
  }
  const english = /^([A-Za-z]+)\s+(\d+),\s*([+-]?\d+)$/.exec(source);
  if (english) {
    const [, name, dayText, yearText] = english;
    const month = monthNumbers.get(name.toLowerCase());
    return month === undefined ? null : { yearText, monthText: String(month), dayText };
  }
  const slash = /^([+-]?\d{4,})\/(\d+)\/(\d+)$/.exec(source);
  if (slash) {
    const [, yearText, monthText, dayText] = slash;
    return { yearText, monthText, dayText };
  }
  return null;
};

const hasValidGregorianCalendarDate = ({ yearText, monthText, dayText }) => {
  if (monthText.length > 2 || dayText.length > 2) return false;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (!Number.isSafeInteger(year)) return false;
  const daysInMonth = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1];
};

const hasValidSinceCalendarDate = (value) => {
  const written = writtenCalendarDate(value);
  return written !== null && hasValidGregorianCalendarDate(written);
};

const MAX_PRS = 100;
const MAX_CHANGED_FILES = 3000;
const REST_PAGE_SIZE = 100;

const restJson = (endpoint) =>
  JSON.parse(
    execFileSync('gh', ['api', endpoint], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GH_CHILD_TIMEOUT_MS,
    }),
  );

const listPulls = (sinceAt) => {
  const pulls = [];
  for (let page = 1; page <= 2; page += 1) {
    const response = restJson(
      `repos/{owner}/{repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${REST_PAGE_SIZE}&page=${page}`,
    );
    if (!Array.isArray(response) || response.some(Array.isArray)) {
      throw new Error('GitHub REST pull list was malformed');
    }
    const rows = response;
    if (rows.length === 0) return pulls;
    for (const row of rows) {
      const updatedAt = new Date(row.updated_at).getTime();
      if (typeof row.updated_at === 'string' && !Number.isNaN(updatedAt) && updatedAt < sinceAt) return pulls;
      pulls.push(row);
      if (pulls.length > MAX_PRS) throw new Error(`GitHub REST pull list exceeded the ${MAX_PRS}-pull cap`);
    }
  }
  return pulls;
};

const filesFor = (number, changedFiles) => {
  if (!Number.isInteger(changedFiles) || changedFiles < 0 || changedFiles > MAX_CHANGED_FILES) return undefined;
  if (changedFiles === 0) return [];

  const files = [];
  for (let page = 1; page <= changedFiles; page += 1) {
    const rows = restJson(`repos/{owner}/{repo}/pulls/${number}/files?per_page=${REST_PAGE_SIZE}&page=${page}`);
    if (
      !Array.isArray(rows) ||
      rows.length === 0 ||
      rows.length > REST_PAGE_SIZE ||
      rows.some((row) => !row || typeof row.filename !== 'string')
    ) {
      return undefined;
    }
    files.push(...rows.map((row) => row.filename));
    if (files.length === changedFiles) return files;
    if (files.length > changedFiles) return undefined;
  }
  return undefined;
};

const restPull = (number) => {
  const pr = restJson(`repos/{owner}/{repo}/pulls/${number}`);
  if (!pr || typeof pr !== 'object' || pr.number !== number || typeof pr.merged_at === 'undefined') {
    throw new Error(`GitHub REST pull #${number} was malformed`);
  }
  if (pr.merged_at === null) return null;
  if (typeof pr.merged_at !== 'string' || Number.isNaN(new Date(pr.merged_at).getTime())) {
    throw new Error(`GitHub REST pull #${number} had an invalid merged_at timestamp`);
  }
  const changedFiles = pr.changed_files;
  return {
    number: pr.number,
    title: pr.title,
    body: pr.body,
    headRefName: pr.head?.ref,
    mergedAt: pr.merged_at,
    url: pr.html_url,
    labels: pr.labels,
    changedFiles,
    files: filesFor(number, changedFiles),
  };
};

/**
 * Findings are the output, not the status — but that cuts both ways: a sweep that
 * could not reach the API must be unmistakably different from a clean sweep. So
 * this is the one path that exits non-zero, and it says why in one line rather
 * than dumping a stack.
 */
const fetchMergedPrs = (since) => {
  try {
    const sinceAt = new Date(since);
    if (Number.isNaN(sinceAt.getTime()) || !hasValidSinceCalendarDate(since)) {
      throw new Error('invalid --since date bound');
    }
    return listPulls(sinceAt.getTime())
      .map((row) => restPull(row.number))
      .filter((pr) => pr && new Date(pr.mergedAt) >= sinceAt);
  } catch (error) {
    process.stderr.write(
      'missed-gate sweep: could not list merged PRs — the `gh` CLI is missing, ' +
        'unauthenticated, or the API is unreachable. This is NOT a clean sweep; ' +
        'nothing was checked. Use --input <file> to sweep an exported list offline.\n' +
        `  ${String(error?.stderr ?? error?.message ?? error).trim().split('\n')[0]}\n`,
    );
    process.exit(1);
  }
};

export const render = (result) => {
  if (result.findings.length === 0) {
    return (
      `missed-gate sweep: ${result.sweptPrs} merged PR(s) swept — no findings` +
      `${result.epoch ? ` (epoch ${result.epoch})` : ''}.\n`
    );
  }
  const lines = [
    `missed-gate sweep: ${result.findings.length} finding(s) over ${result.sweptPrs} merged PR(s).`,
    '',
  ];
  for (const f of result.findings) {
    if (f.kind === 'no-elevated-paths-declared') {
      lines.push(`  [${f.kind}] ${f.why}`);
    } else {
      lines.push(
        `  [missed-gate] #${f.pr} (${f.lane}${f.queueRef ? `, ${f.queueRef}` : ''}) — ${f.title}`,
      );
      lines.push(`      elevated files: ${f.elevatedFiles.join(', ')}`);
      lines.push(`      ${f.why}`);
    }
    lines.push(`      actions: ${f.actions.join(' → ')}`);
    lines.push('');
  }
  return lines.join('\n');
};

/**
 * Was this file invoked directly?
 *
 * Compared by REALPATH on both sides: ESM resolves `import.meta.url` through
 * symlinks while `process.argv[1]` keeps the path as typed, so a project living
 * under a symlinked directory (a macOS temp dir, a symlinked home, a checkout
 * behind a link) would fail a naive equality check — and the script would exit 0
 * having printed nothing, which reads exactly like "no findings".
 */
const invokedDirectly = () => {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(fileURLToPath(import.meta.url)) === real(process.argv[1]);
};

if (invokedDirectly()) {
  const args = parseArgs(process.argv.slice(2));
  if (args.sinceMissing) {
    process.stderr.write('missed-gate sweep: missing --since value — nothing was checked.\n');
    process.exit(1);
  }
  const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const prs = args.input
    ? readInput(args.input, 'missed-gate sweep')
    : fetchMergedPrs(args.since ?? daysAgo(7));
  // No declaration anywhere reads as a blind sweep, and `sweep` reports that as
  // its own finding rather than as "no findings".
  const elevatedPaths = readDeclaredPaths(projectRoot);
  const result = sweep({ prs, elevatedPaths, epoch: args.epoch });
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : render(result));
}
