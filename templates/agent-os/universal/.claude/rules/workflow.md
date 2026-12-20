# Workflow — TDD, branches, PR policy, Definition of Done

## TDD is the default motion

Red → Green → Refactor, in that order, every time:

1. **Red** — write the test that describes the behavior; run it; watch it fail.
   Use the `test-writer` agent for this step: it writes the failing test and is
   scoped so it cannot "helpfully" write the implementation too.
2. **Green** — the minimum implementation that makes the test pass. Use the
   `implementation-agent` for this step: it starts from the failing test and
   never edits a test to reach green.
3. **Refactor** — clean up with the tests staying green.

No implementation before its failing test exists. A bug fix starts with a test
that reproduces the bug.

## Tests are load-bearing

- Never delete, skip, or weaken a test to make a run green.
- A flaky test is a defect to investigate, **not** a thing to re-run until it
  passes (see stop rules in `autonomy.md`).
- Fast checks run pre-commit; the full suite runs in CI. `block-no-verify`
  rejects the text it recognises as a bypass or drift, but it cannot prove what
  arbitrary shell text executes or that a local hook ran. The dependable PR
  boundary is whole-tree CI that covers every local pre-commit check **and**
  owner-configured required statuses. The correspondence is pinned in the
  generator's `test/template/precommit-ci-correspondence.test.ts` (absent in a
  generated rig) › "covers the current four hook checks in the named,
  unconditional ci job", › "fails closed when pre-commit gains an executed
  check without an explicit counterpart", › "reports a pre-commit check whose
  counterpart is removed from ci", and › "refuses a ci unit-test step allowed
  to continue after an error". Its shell-text limit is pinned separately in
  the generator's `test/template/no-verify-drift-scope.test.ts` (absent in a
  generated rig) › "still allows every spelling in LIMIT_CLASSES, by design,
  today". Neither test inspects remote branch protection or rulesets.

## Branches and commits

- **One task, one branch.** Every unit of work gets its own short-lived branch
  off the default branch. **Never commit work to the default branch** — it
  stays releasable at all times. This isolation of a unit of work is the rule;
  it holds even before there is a remote (local branches are enough).
- Commits are small and single-purpose; the message says *why*, not just *what*.

## Review-context isolation

The session that wrote the code is measurably worse at reviewing it: it
carries its own reasoning in context and will not challenge its own decisions
the way a cold reader does. That is *why* `code-reviewer` is a separate
subagent with a fresh context. **The `pr-ship` skill, which fans reviewers
out automatically, ships only with the opt-in workflow layer** (`init
--layer workflow`; `AGENTS.md`'s "The opt-in workflow layer" section) —
without it, the session itself dispatches `code-reviewer` (and
`security-scanner`/`prose-reviewer` when their triggers fire) directly,
before opening or merging a PR. Either way, this isolation is load-bearing,
not ceremony — do not "optimise" it away by reviewing in the authoring
session.

A reviewer whose definition pins its model is never dispatched with a call-site
`model`: which model reads a change is the routing policy's decision, not the
dispatching session's, and `guard-subagent-model` refuses the override
(`docs/decisions/subagent-routing.md`).

## Review findings

A blocking finding — from `code-reviewer`, `security-scanner`,
`prose-reviewer`, or a review a repository rule names — is **resolved with
evidence, not argued away**. It closes one of two ways: the change is fixed
and the reviewer reads the fixed head, or the finding's premise is shown
false with something the reviewer can re-check — a `file:line`, a test name,
a command and its output. A reply that disagrees with neither is not a
resolution, and neither is softening the flagged sentence or dropping the
reviewer from the fan-out. This holds with or without the opt-in workflow
layer, whoever drives the fan-out.

Report **all instances of each confirmed blocker class across the diff in one
round**, with a location and evidence for each instance. For example, if two
changed guards promise the same unimplemented refusal, name both locations;
do not hold the second instance back for the next round. Keep advisory style
preferences separate from blockers. This is a reporting obligation, never a
restriction on discovering new correctness or security defects in later rounds.

A reviewer may give each blocker an optional nonblank string `id`, using a
path, violated rule and quoted line or equivalent stable description. Reuse it
when reporting the same finding after a line move; use distinct ids for distinct
instances. It belongs inside the blocker, not at verdict level. Legacy reports
without ids remain valid; see `test/template/verdict.test.ts` (absent in a
generated rig) › "preserves a supplied string id, including the existing
numeric-looking string form". Do not invent ids in historical reports or infer
that an absent report means a finding was fixed.

## PR flow

This applies **once the project has a remote and CI checks** — a freshly
generated project has neither, and until it does the branch discipline above is
the whole of it. A generated rig ships no CI workflow by default; its owner
must add whole-tree CI for every local pre-commit check and configure the
statuses required for merge. The generator's
`test/template/precommit-ci-correspondence.test.ts` (absent in a generated rig)
› "generates a default rig without CI workflows" proves only that absence, not
any remote enforcement. When CI and required statuses exist, a human-review
change (see `autonomy.md`) travels one path to merge, in this order:

1. **Local checks** — the full suite, lint, typecheck, all green locally first.
   A red check is information, never something to retry until green (`autonomy.md`).
2. **Reviewer fan-out**, by what the change touches — and *how much* fan-out is
   decided first, in ascending order of cost:

   | lane | what reaches it | the floor it sets |
   | --- | --- | --- |
   | `deterministic` | every changed file is a derived artifact git reports as modified or removed, none of them under a declared elevated path | the checks alone; no reviewer |
   | `fast-path` | documentation outside the rulebook, and derived files under those same two rules | `prose-reviewer` |
   | `model` | everything else, including anything unclassifiable | `code-reviewer`, **always** |

   **`.claude/scripts/decision-router.mjs` ships with the opt-in workflow
   layer** (`init --layer workflow`; `AGENTS.md`'s "The opt-in workflow layer"
   section). Without it, this table is still the rule — it is just applied by
   a human or the session rather than by the script, and the safe default on
   any doubt is `model`, exactly as the script's own refusal-to-decide reads
   below.

   `.claude/scripts/decision-router.mjs` decides this from the **committed**
   diff's paths — an uncommitted edit is not routed — and **risk flags escalate
   ahead of all three**: a file under a declared elevated path, a dependency
   manifest, a path naming auth or secrets or sessions, a deleted test —
   including the deletion half of a rename. Any one of them means `model`,
   however cheap the change otherwise looked. A rulebook document is code here,
   so it never reaches the prose lane; `.md`/`.mdx` files and test paths that
   provision nothing are inert, so a README inside an elevated directory does
   not escalate on that ground alone. **Rulebook paths are exempt from that
   carve-out** — `CLAUDE.md`, `AGENTS.md`, anything under `.claude/`, and the
   decision records under `docs/decisions/`, which are extracted rationale and reviewed
   like the rules they explain. The inert set is otherwise those two extensions
   and test paths exactly — **not** the router's own notion of prose, which is
   `.md`/`.txt`. Neither set contains the other, and reconciling them breaks a
   gate in either direction: `docs/decisions/review-lanes.md`. The router
   **refuses** rather than routing when it cannot decide, and a refusal is read
   as `model`, never as a reason to skip the gate.

   🔴 **The cheap lanes give something up, and the rule says what.** Dropping
   `code-reviewer` drops two of its checks that are not about code — contract
   drift, and "contradicts the item it claims to implement". So every lane
   passes the queue item's text to whatever cold reader it launches. The
   `deterministic` lane launches none, which rests on the file being generator
   output that a check regenerates — so an added, copied, renamed or
   status-less entry is refused it, and a test snapshot is not a derived
   artifact at all: it *is* the behaviour claim.

   The lane is a **floor, not a ceiling**. It reads paths, while the triggers
   below read what the code *does*, and a path cannot say that a module parses
   untrusted input. **These triggers are lane-independent and may only add** — a
   documentation-only diff still reaches `security-scanner` when it trips one:
   - `security-scanner` when it touches auth, secrets/configuration, input
     parsing, file handling, or outbound calls;
   - `prose-reviewer` when it touches the documents that instruct agents — a
     rule file, a skill, an agent spec, a decision record under
     `docs/decisions/`, `CLAUDE.md`, `AGENTS.md`, the README. In this layer the prose *is*
     the implementation, and it fails the same way code does: silently, in the
     direction of false confidence;
   - any additional review a repository rule explicitly names for the touched
     surface.

   **Where a security review's threat model comes from:** the threat model comes from the item, or the design note it cites — never from `security-scanner`'s own guess. Put the item's text in the brief, and the cited note's "Threat model" section with it when the item cites one. See `.claude/agents/security-scanner.md`, "Threat model", for what a finding inside or outside that model means and what stays a blocker regardless of it.

   **The `pr-ship` skill ships only with the opt-in workflow layer**
   (`init --layer workflow`) and, where installed, drives this fan-out and
   returns a SHIP / HOLD verdict with named blockers. **Without the layer,
   the session itself drives the same fan-out** — dispatch each reviewer the
   table and the triggers above name, read every verdict, and resolve every
   blocking finding the same way `pr-ship` would; nothing about the review
   floor changes with or without the skill. Blocking findings are resolved
   as "Review findings" above says, either way.

   **A verdict is a block, not a sentence.** Every gate ends its report with one
   fenced `json` block of the shape `.claude/scripts/lib/verdict.mjs` defines
   (Core — `verdict.mjs` and its two dependencies ship unconditionally,
   `docs/decisions/workflow-layer-split.md` explains why), and `node
   .claude/scripts/verdict.mjs check` runs on each answer **before** anything
   is decided from it — `pr-ship` runs it when the layer is installed; the
   session runs the same command by hand otherwise. A report that does not
   parse — no
   block, a word no gate returns, a blocker naming no rule, a stop naming no
   blocker — is `incomplete`: the reviewer did not answer, which is neither a
   pass nor a stop. Reading it as a pass is the failure the check exists to
   prevent. What the check cannot decide for a gate the shared vocabulary does
   not name is stated as that module's first limit; the gate reads such a word
   against the reviewer's own spec.
3. **Merge — on an explicit, non-lazy criterion.** Do not trust a watcher
   command that can exit before the checks have even registered. Confirm that
   the **required** check completed successfully **for this commit** — a list
   that is merely "not failing yet" is not a pass. The concrete command is the
   repository's documented check command when it names one; otherwise query
   the hosting service's check runs by the exact head SHA.

**Post-merge tail:** update `PLAN.md` (close the task, record any follow-up in
a queue). When the repository's own documentation declares a runtime or other
operational surface, run the health check it documents. Merge is not the finish
line; the queue and every declared operational check must reflect reality.

## PR policy

- One concern per PR. If the description needs the word "also", split it.
- The PR description states: intent, what changed, how it was verified, and any
  autonomy-tier judgment calls made (see `autonomy.md`).
- CI must be green before merge. A red check is fixed or the PR is closed —
  never merged around.

## Definition of Done

A change is done when **all** of these hold:

- [ ] A test written first demonstrates the new behavior (and failed before the change)
- [ ] The full test suite is green — nothing skipped, nothing weakened
- [ ] Lint and typecheck are clean
- [ ] Repository-specific invariants and declared boundaries remain satisfied
- [ ] No secrets, credentials, or personal data in code, config, or fixtures
- [ ] Docs touched by the change (README, rules) are updated
- [ ] The autonomy tier of the change was checked and honored (`autonomy.md`)
