# Round 4 prose review — PR #583 (RP-619 runner loop)

Head reviewed: `31e4409560b348c52c45f57e01e46635bc19e994` (worktree
`.claude/worktrees/rel180-rp619a`). Base: `origin/master` (`f62c352b`).

Scope followed: every agent-instructing document and header/comment claim the
diff `origin/master...HEAD` adds or changes — canonical `AGENTS.md` (template
and root), the loop `SKILL.md` (template + all three synced copies),
`docs/command-contract.md`'s runner rows, `layers.json`, the runner modules'
headers under `templates/agent-os/universal/.claude/scripts/runner/`, the
queue-adapter `removeLabel`/receipt code those docs describe, and the CLI
`--help` text for `--layer runner`.

## Verification performed

- Confirmed the "nine files" claim (`docs/command-contract.md`,
  `layers-split.test.ts` › "ships `runner` as exactly its own nine files,
  overlapping neither other layer") against `layers.json`'s actual `runner`
  array (8 scripts + `.claude/runner.json` = 9), none of which appear under
  `process` or `workflow` in the same file.
- Resolved every quoted test-name pointer added/changed in
  `docs/command-contract.md`'s "The runner layer" bullet (`runner-install.test.ts`,
  `runner-cli.test.ts`, `runner-checks.test.ts` × 3) against the actual
  `it(...)` titles — all present verbatim.
- Read `writeHandedBackReceipt`/`handedBackReceiptPathOf`/`readHandedBackReceipt`
  in `queue/checkout.mjs`: the on-disk path is exactly
  `<git-common-dir>/rig-runner/handed-back/<item>.json` with shape
  `{branch, headSha}`, matching both `SKILL.md` and `command-contract.md`.
- Read `handBack`/`handBackNativeAttempt`/`nativeHandBackProof` in `runner.mjs`
  end to end: step order (journal → prove-no-live-effect → comment → write
  receipt → remove label → release) matches the header's
  "receipt-before-label-removal" claim and the prose's ordering; the proof
  function's checks (dead `checkRunPid`, clean survivor receipt, worktree
  realpath under the same `commonDir` and not the main checkout, branch/head
  match, remote head match, terminal-state gate, unattended-flag ownership)
  match "requires … a dead registered check-run process and its owned clean
  survivor receipt … A foreign flag or unverifiable ownership stops
  hand-back."
- Read `removeLabel` in `plan-md.mjs`, `github-issues.mjs` and `jira.mjs`: all
  three refuse any label other than the literal `runner-owned` string,
  matching "refuses other labels" in `docs/command-contract.md`.
- Read `classify()` in `duplicate-work.mjs`: a receipt only excludes a ref
  that equals `handedBackReceipt.branch` **and** whose current remote head
  equals `handedBackReceipt.headSha`; every other ref (including the same
  branch at a moved head) still matches as a duplicate — matches "excludes
  only the receipted branch at that exact remote head; a moved branch …
  remains a duplicate," and the corresponding `runner-resume-admission.test.ts`
  titles ("excludes only the receipt branch at its recorded remote head from
  duplicate-work", "keeps a receipted branch as duplicate-work after its
  remote head moves", "admits a tracked native SELECT in the same checkout
  after an exact hand-back receipt", "refuses a native SELECT when the
  declared run belongs to another checkout") exist verbatim.
- Checked the macOS/win32 claim specifically named in the brief:
  `runner.mjs:182-184` refuses only `platform === 'win32'`. The only prose
  claim about this is the new CLI `--help` text in `packages/cli/src/index.ts`
  ("a Claude Code macOS preview; win32 is refused"), pinned by
  `packages/cli/test/cli-report.test.ts` › "top-level --help describes the
  runner limits and does not advertise the deferred hand-back CLI" — that
  test explicitly asserts `not.toMatch(/macOS-only/i)` alongside
  `toMatch(/win32|Windows/i)`. The claim is deliberately narrow and
  demonstrably accurate; no finding.
- Confirmed `RULEBOOK_PREFIXES` in `unattended-flag.mjs` gained
  `.claude/runner.json`, and `runner-install.test.ts` › "protects runner.json
  through the existing exported rulebook-path mechanism" exercises it.
- Read the primary design-decision source the brief's "c25565" points at, in
  `.claude/runs/20261212-rp619-handback-04e44f8a/current-item-comments.md`.
  Comment 25565 records code-reviewer finding that an earlier (now-deleted)
  loop-SKILL resume instruction contradicted RP-554's claim admission, and
  states the requirement: an explicit, tested exclusion of a handed-back
  item's own attempt branch from `duplicate-work`, plus proof that another
  branch for the same item is still refused. Comment 25567 records the
  resolution actually implemented: "`handBack` writes a local receipt
  `<commonDir>/rig-runner/handed-back/<item>.json` = `{branch, headSha}`
  before removing the label. `duplicate-work` excludes only that exact ref at
  that exact sha. Tested: the item can be re-taken; the same branch moved
  past the sha is refused; someone else's branch is refused." This matches
  `classify()`'s actual logic and the `runner-resume-admission.test.ts` titles
  above exactly — the current `SKILL.md`/`command-contract.md` text reflects
  the decision as recorded, not a stale or invented one.

## Blocking findings

**Rule violated (all instances below): `.claude/rules/invariants.md`, "State
the limits" — checklist item 5.** Each location makes concrete
normative/refusal assertions about a mechanism ("requires an existing attempt
record…", "A foreign flag or unverifiable ownership stops hand-back",
"`duplicate-work` excludes only the receipted branch at that exact remote
head…", "remains a protected rulebook path whenever an unattended session is
armed") in a pure documentation file with no adjacent implementation the
reader could self-verify against — and either backs the whole paragraph with
bare test **file names** (never the required `<test file> › "<test name>"`
form) or carries no pointer at all. A reader cannot grep one string to find
which test proves which clause. The established convention in these same two
documents uses the quoted-name form 84 times (`templates/agent-os/universal/.claude/skills/loop/SKILL.md`,
measured by `grep -c '› "'`) and 114 times (`docs/command-contract.md`, same
measurement) — these are deviations from that convention, not the norm.

(Scope note: the runner script modules' own file headers — e.g.
`runner.mjs`'s "SIGINT stops the owned check-run" / "receipt-before-label-removal
ownership boundary" and `claude-dispatch.mjs`'s "spawns the Claude child only
after validating its small CLI surface" — make similar-sounding claims with
bare or no test-name pointers, but each sits directly above the function that
implements it in the same file (the SIGINT handler, `handBack`'s step order,
`runExec`'s arg-shape check are all readable a few lines below the comment
that describes them). A reader can self-verify those without the pointer
resolving to anything; that is not true of a documentation file like
`SKILL.md` or `AGENTS.md`, which is the only artifact describing a mechanism
implemented in a different file entirely. Flagged below only where that
self-verification is not available.)

1. `templates/agent-os/universal/.claude/skills/loop/SKILL.md:119` — "Pinned
   in the generator's `runner-handback-native.test.ts` and
   `runner-resume-admission.test.ts` (both absent in a generated rig)." backs
   the whole "Returning a runner-owned item to this loop" hand-back paragraph
   (lines ~95-119) with two bare filenames, no quoted test name.
2. `.claude/skills/loop/SKILL.md:119` — identical text (synced copy read by
   Claude Code sessions in a generated rig).
3. `.agents/skills/loop/SKILL.md:119` — identical text (synced copy read by
   Codex sessions in a generated rig).
4. `templates/agent-os/universal/.agents/skills/loop/SKILL.md:119` —
   identical text (the template's own Codex-facing copy).
5. `docs/command-contract.md:2511-2514` — "Tests: `runner-handback-native.test.ts`,
   `runner-adapter-remove-label.test.ts`, `runner-resume-admission.test.ts`,
   `runner-receipt-security.test.ts` and `runner-receipt-durability.test.ts`
   under `test/template/` (generator evidence, absent in a generated rig)."
   backs the "Experimental runner hand-back" paragraph's refusal/behavior
   claims the same way, with five bare filenames.
6. `templates/agent-os/universal/AGENTS.md:164` — "but remains a protected
   rulebook path whenever an unattended session is armed" carries **no**
   pointer at all (not even a bare filename), describing the
   `unattended-flag.mjs`/`guard-rulebook.mjs` mechanism implemented
   elsewhere. The underlying fact is true (`runner-install.test.ts` ›
   "protects runner.json through the existing exported rulebook-path
   mechanism" covers it), but nothing in this sentence points there.
7. `AGENTS.md:164` (root, canonical copy) — identical text and the same gap.

Remedy per `invariants.md`: either each specific assertion gets its own
`<test file> › "<quoted test name>"` pointer (the tests exist and were
confirmed above — e.g. `runner-resume-admission.test.ts` › "excludes only the
receipt branch at its recorded remote head from duplicate-work" backs the
duplicate-work sentence, and `runner-install.test.ts` › "protects runner.json
through the existing exported rulebook-path mechanism" backs the `AGENTS.md`
sentence), or a filename-only summary stays **in addition to**, never
**instead of**, per-claim quoted pointers.

## Advisory

- `templates/agent-os/universal/AGENTS.md:160` (and identically `AGENTS.md:160`
  root) — the new `## The opt-in runner layer` heading was inserted directly
  above the pre-existing "**A queue claim is advisory, not a lock.**" and
  "Revalidation and claim-records carry their own freeze…" paragraphs, which
  describe the **workflow layer's** queue-claim and revalidation/claim-records
  semantics (true for every workflow install, runner or not) and previously
  sat directly under "## The opt-in workflow layer (experimental)". They now
  read as scoped to the runner heading, and "this layer" in "this layer reads
  and writes it" is ambiguous between the two. A reader who installed
  `--layer workflow` only, and skips a section titled "runner" as not
  applying to them, could miss that the claim-advisory and
  revalidation-freeze rules already applied to their install. Not filed as a
  blocker: the property holds under either reading (the runner layer implies
  workflow, so nothing is factually wrong), and no two rules actually
  contradict — this is a heading-placement ambiguity, not an incorrect claim.

## Verdict rationale

Seven instances of one confirmed item-5 class (bare or absent test-evidence
pointers for normative/refusal claims in pure documentation files); no
item-1/2/3/4 findings confirmed (dead references all resolved; "nine files"
claim matches `layers.json`; the c25565/c25567 design history matches the
implemented mechanism; the macOS/win32 claim is accurate and tested; the one
heading-placement ambiguity found does not rise to a contradiction — see
advisory). HOLD.

```json
{
  "gate": "prose-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/skills/loop/SKILL.md",
      "line": 119,
      "id": "templates/agent-os/universal/.claude/skills/loop/SKILL.md|item-5|hand-back paragraph backed only by bare test filenames",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "The hand-back paragraph (lines ~95-119) makes several refusal/behavior claims and is backed only by 'Pinned in the generator's `runner-handback-native.test.ts` and `runner-resume-admission.test.ts` (both absent in a generated rig)' — bare filenames, not the `<test file> › \"<test name>\"` form used 84 times elsewhere in this same file (measured: grep -c '› \"')."
    },
    {
      "file": ".claude/skills/loop/SKILL.md",
      "line": 119,
      "id": ".claude/skills/loop/SKILL.md|item-5|hand-back paragraph backed only by bare test filenames",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Synced copy of the same paragraph and the same bare-filename-only pointer; read directly by Claude Code sessions in a generated rig."
    },
    {
      "file": ".agents/skills/loop/SKILL.md",
      "line": 119,
      "id": ".agents/skills/loop/SKILL.md|item-5|hand-back paragraph backed only by bare test filenames",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Synced copy of the same paragraph and the same bare-filename-only pointer; read directly by Codex sessions in a generated rig."
    },
    {
      "file": "templates/agent-os/universal/.agents/skills/loop/SKILL.md",
      "line": 119,
      "id": "templates/agent-os/universal/.agents/skills/loop/SKILL.md|item-5|hand-back paragraph backed only by bare test filenames",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "The template's own Codex-facing copy of the same paragraph and the same bare-filename-only pointer."
    },
    {
      "file": "docs/command-contract.md",
      "line": 2511,
      "id": "docs/command-contract.md|item-5|hand-back paragraph backed only by bare test filenames",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "The 'Experimental runner hand-back' paragraph's refusal/behavior claims (proof requirements, receipt scope, duplicate-work exclusion) are backed only by 'Tests: `runner-handback-native.test.ts`, `runner-adapter-remove-label.test.ts`, `runner-resume-admission.test.ts`, `runner-receipt-security.test.ts` and `runner-receipt-durability.test.ts` under `test/template/`' — five bare filenames, not the quoted-test-name form used 114 times elsewhere in this same document (measured: grep -c '› \"')."
    },
    {
      "file": "templates/agent-os/universal/AGENTS.md",
      "line": 164,
      "id": "templates/agent-os/universal/AGENTS.md|item-5|protected-rulebook-path claim has no pointer",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "'but remains a protected rulebook path whenever an unattended session is armed' is a refusal-class claim about unattended-flag.mjs/guard-rulebook.mjs with no pointer at all. The fact is true (runner-install.test.ts › \"protects runner.json through the existing exported rulebook-path mechanism\"), but this sentence does not point there."
    },
    {
      "file": "AGENTS.md",
      "line": 164,
      "id": "AGENTS.md|item-5|protected-rulebook-path claim has no pointer",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Root canonical copy of the same unpointed claim."
    }
  ],
  "advisories": [
    "templates/agent-os/universal/AGENTS.md:160 and root AGENTS.md:160 — the new '## The opt-in runner layer' heading sits directly above pre-existing workflow-layer-wide text ('A queue claim is advisory, not a lock', the revalidation/claim-records freeze paragraph), making 'this layer' ambiguous between the runner and workflow layers for a reader who installed workflow without runner. Not a blocker: the property holds under either reading."
  ],
  "evidence": [
    "Confirmed layers.json's runner array is exactly the 9 paths layers-split.test.ts \"ships `runner` as exactly its own nine files, overlapping neither other layer\" expects, none shared with process/workflow",
    "Read handBack/handBackNativeAttempt/nativeHandBackProof in templates/agent-os/universal/.claude/scripts/runner/runner.mjs end to end against every SKILL.md/command-contract.md hand-back claim",
    "Read writeHandedBackReceipt/readHandedBackReceipt/handedBackReceiptPathOf in queue/checkout.mjs: receipt path and shape match the docs exactly",
    "Read removeLabel in plan-md.mjs, github-issues.mjs, jira.mjs: all three refuse any label but 'runner-owned'",
    "Read classify() in duplicate-work.mjs: receipt exclusion requires branch AND remote head match; confirmed against runner-resume-admission.test.ts's four relevant it() titles",
    "Confirmed runner.mjs:182-184 refuses only win32; packages/cli/src/index.ts's new --help text and packages/cli/test/cli-report.test.ts's \"top-level --help describes the runner limits and does not advertise the deferred hand-back CLI\" (asserting not.toMatch(/macOS-only/i)) show the claim is deliberately accurate",
    "Resolved every quoted test-name pointer touched in docs/command-contract.md's \"The runner layer\" bullet against actual it() titles in runner-install.test.ts, runner-cli.test.ts, runner-checks.test.ts",
    "Read Jira comments 25565 and 25567 in .claude/runs/20261212-rp619-handback-04e44f8a/current-item-comments.md: 25565 states the RP-554 contradiction and requirement, 25567 records the implemented resolution ('duplicate-work excludes only that exact ref at that exact sha') matching classify() and the SKILL.md/command-contract.md text",
    "Confirmed RULEBOOK_PREFIXES in unattended-flag.mjs gained '.claude/runner.json', matching AGENTS.md's new section and runner-install.test.ts's protection test",
    "Measured quoted-test-name-pointer density with grep -c '› \"': 84 in templates/agent-os/universal/.claude/skills/loop/SKILL.md, 114 in docs/command-contract.md",
    "Read runner.mjs's SIGINT handler (process.once('SIGINT', interrupt) calling ports.child.interrupt) and claude-dispatch.mjs's runExec arg-validation gate directly beneath their respective header comments, confirming those header claims are self-verifiable in the same file and are not flagged"
  ],
  "headSha": "31e4409560b348c52c45f57e01e46635bc19e994"
}
```
