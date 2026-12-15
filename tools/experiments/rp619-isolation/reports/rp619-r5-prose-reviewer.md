# Round 5 prose review — PR #583 (RP-619 runner loop)

Head reviewed: `c1bd42462ab36a8e21bc61afde350c1ddbd78050` (worktree
`.claude/worktrees/rel180-rp619a`). Diff scope: `31e44095` (round-4 head)
`..c1bd4246` (round-5 head), i.e. commits `80051c63` (the round-4 fix) and
`c1bd4246` (the authorization-record commit).

## What was verified

**1. The seven round-4 blockers.** Six are closed cleanly. One sentence from
the paragraph round 4's blockers covered was rewritten for every other claim
in it except two — see the two new blocker groups below, which are residual
instances of the exact defect round 4 already held on, not a new area of
the document.

- `templates/agent-os/universal/.claude/skills/loop/SKILL.md:119` (and its
  three synced copies) — the hand-back paragraph is rewritten with per-claim
  `<test file> › "<test name>"` pointers in place of the two bare filenames,
  **except for two sentences — see the new blockers below.**
- `docs/command-contract.md:2495-2535` — rewritten the same way, with the
  same two residual gaps carried into its parallel sentences.
- `templates/agent-os/universal/AGENTS.md:164` and root `AGENTS.md:164` —
  now reads "Pinned in the generator's `runner-install.test.ts` › \"protects
  runner.json through the existing exported rulebook-path mechanism\"
  (absent in a generated rig)." Closed.

**2. Every new quoted-name pointer resolves to an existing `it(...)`
title.** Extracted all 14 distinct `‹file› › "‹name›"` pairs added across
`docs/command-contract.md`, the loop `SKILL.md`, and both `AGENTS.md` copies
and grepped each quoted title against the named test file: all 14 resolve
verbatim. The renamed title — `queue-lifecycle.test.ts`'s `"selectionOf
rejects an item labelled runner-owned, like parked or later"` (the
`(RP-618 refusal 1)` suffix was dropped) — was updated identically in both
`SKILL.md`'s and `command-contract.md`'s pointer text, so no dead reference
resulted. Independently confirmed by running `test/template/evidence-pointers.test.ts`
and `test/template/dogfood.test.ts` together against this head: 2 files, 67
tests combined, all passing.

Beyond resolution, each cited pointer was also checked for _fit_ — whether
the named test actually proves the sentence it is attached to, not merely
that the title string exists. This is what surfaced the two findings below:
in both cases the words resolve, but the quoted test proves something
narrower than, or different from, the sentence it is cited for.

**3. Every header/comment claim added or changed by commit `80051c63` in the
named runner modules** (`runner.mjs`, `claude-dispatch.mjs`, `checks.mjs`,
`attempts.mjs`, `observer.mjs`, `stop-class.mjs`, `checkout.mjs`), checked
against the function it sits above and, where the claim is about something
implemented elsewhere, against that implementation directly (never against
memory of it):

- `claude-dispatch.mjs`'s `MINIMAL_CHILD_ENV_ALLOWLIST`/`minimalChildEnv`
  header ("the one allowlist a session-authored child ever inherits… never
  `{...process.env}`, which would hand a DoD check or the Claude dispatch
  itself every ambient secret") — traced the real production path:
  `runner.mjs`'s `child.run('check-run', …)` (lines ~876-905) spawns
  `check-run.mjs`, itself invoking `claude-dispatch.mjs exec …` as its own
  child; that outer spawn's env (`flagEnv`, built from
  `withoutGitLocation()`, i.e. the full ambient env minus only the eight
  `GIT_*` location vars) reaches the trusted wrapper processes
  (`check-run.mjs`, the `claude-dispatch.mjs exec` command process) — but
  the actual session-authored child the header is about is the `claude` CLI
  process itself, spawned from inside `runExec` with an explicitly built
  `env: minimalChildEnv({ RIG_RUN_DIR: attemptDir })` (confirmed at
  `claude-dispatch.mjs`'s `runExec`), which Node's `spawn` never backfills
  from the parent's own env once an explicit `env` is given. So the claim
  holds for its literal subject (the `claude` child), and the full-env
  wrapper processes around it are not what it describes. Separately,
  `runner.mjs:202-221,265` builds `duplicateEnv = { ...(ports.env ??
process.env) }` for `duplicate-work.mjs` and the adapter's `comment` call —
  neither is "a DoD check" or "the Claude dispatch itself", so this is
  outside the header's stated scope, not a counter-example to it.
- `runner.mjs`'s `NO_SESSION_HOOKS_DIR`/`SESSION_SAFE_GIT_FLAGS` comments —
  the limit clause names two outside invocations
  (`commonDirOf`, the `check-ref-format` call in `readHandedBackReceipt`),
  both confirmed outside the `SESSION_SAFE_GIT_FLAGS` list. This review did
  not establish whether every other unlisted git call elsewhere in
  `checkout.mjs` needs the same hardening or not, and does not assert
  either way; the comment's own claim is scoped to naming those two, which
  are accurate.
- `checks.mjs:68`'s `runOutsideChecks` and `claude-dispatch.mjs`'s own
  `runExec` both now pass `minimalChildEnv(...)`, matching the header.
- `stop-class.mjs`'s "ALLOW-list, not a deny-list" comment — confirmed
  against the rewritten `stopClassOf` body and against
  `test/template/runner-stop-class.test.ts`'s added six-row
  malformed-shape describe block, which exercises exactly what the comment
  describes; all 51 added lines passed.
- `claude-dispatch.mjs`'s `exceedsCeiling`/`KNOWN_USAGE_SOURCES` comments and
  the "controller decision 9" ordering comment on `outputIsLowerBound` —
  confirmed against `usageOf` (the `stream-partial` return literal carries
  no `numTurns` key, matching "never carries `numTurns` at all by
  construction") and against `runner-dispatch.test.ts`'s regression-guard
  test for the stream-partial-under-a-set-budget ordering, which the code
  matches exactly.
- `attempts.mjs`'s `assertAttemptDirectoriesAreSafe` comment and its
  fail-closed contrast with `receiptDirectoriesAreSafe`'s read-path caller —
  every exported store function calls it (directly, or transitively via
  `readRecord`/`writeRecordSync`); `checkout.mjs`'s `readHandedBackReceipt`
  does return `null` (a safe negative) on the same unsafe-ancestor
  condition, so the fail-closed/fail-open contrast holds.
- `observer.mjs`'s `outcomeOf` comment ("`planLine` is `null` only for a
  tracker-backed item") — traced the control flow: every earlier branch
  that would fire on an absent pushed head already returns before this
  check, so `planLine`'s `null` case reaching this line can only be the
  non-`plan-md`-adapter case, matching the comment.
- `checkout.mjs`'s two new comments (`receiptDirectoriesAreSafe`'s export
  comment, and the resumed-write acceptance comment) both match their
  consumers and are pinned by `runner-receipt-security.test.ts`'s added
  `"RP-619 r4 C2 — accepts a resumed write of the SAME receipt, and still
refuses a different one"`.
- `runner.mjs`'s `reconcileRunner`/`recoveredInterrupted` comment (RP-619 r4
  C3) and the `planLine` computation's inline comment both match the
  rewritten bodies directly beneath them.

Ran the full set of runner test files plus `queue-lifecycle.test.ts` (37
files, 322 tests): all 322 test assertions passed. Vitest's own global
teardown then reported, verbatim: "RP-271: 1 unattended flag(s) leaked into
a real home during this run: `<home>/.claude/__PROJECT_NAME__-4fbdc92d4a53858f-loop-UNATTENDED`
… A test armed the unattended flag … and did not clear it on every path."
This says a test executed during this review's own run left the flag
behind; which test is not identified here. The named file was not present
on disk when checked afterward (removed by some later step, not by this
review — nothing was deleted or re-run). This is a test-harness hygiene
matter for the controller, not a defect in anything this round's diff
claims in prose, and is recorded here rather than silently omitted.

## Blocking findings

**Rule violated (both groups below): `.claude/rules/invariants.md`, "State
the limits" — checklist item 5.** Two sentences from the paragraph round 4's
blockers already covered were rewritten with pointers for most of their
claims, but each has a clause the cited pointer does not prove.

### A. The SELECT/checkout/run-binding clause carries no matching pointer

1. `templates/agent-os/universal/.claude/skills/loop/SKILL.md:144` — "After
   successful hand-back, ordinary SELECT and claim admission still require
   their original checkout, run and tracked-baseline binding." carries no
   pointer at all.
2. `.claude/skills/loop/SKILL.md:144` — identical gap, synced copy.
3. `.agents/skills/loop/SKILL.md:144` — identical gap, synced copy.
4. `templates/agent-os/universal/.agents/skills/loop/SKILL.md:144` —
   identical gap, the template's own Codex-facing copy.
5. `docs/command-contract.md:2538` — the parallel sentence, "it does not
   relax SELECT, tracked-baseline, checkout or run binding", is backed only
   by two `runner-resume-admission.test.ts` titles about `duplicate-work`'s
   own exclusion logic. Those prove the `duplicate-work` half of the
   sentence; they say nothing about SELECT, checkout or baseline binding.

   Opened `runner-resume-admission.test.ts` at both candidate titles to
   check fit, not just resolution: `"admits a tracked native SELECT in the
same checkout after an exact hand-back receipt"` (line 504) calls
   `admitClaim(...)` directly and expects `{ ok: true }`; `"refuses a native
SELECT when the declared run belongs to another checkout"` (line 565)
   calls the same `admitClaim(...)` with a foreign run directory and
   expects `{ ok: false, reason: 'claim-unverifiable', admission:
'checkout-unverifiable' }`. Both genuinely exercise claim admission
   (not duplicate-work), so they back the "checkout" and "run" binding
   parts of the sentence. Checked further: the sentence's third term,
   "tracked-baseline binding", maps to `claim-baseline-unverifiable` in
   `lib/claim-admission.mjs`; neither of these two tests exercises that
   path, and the only test that does (`claim-admission.test.ts`'s existing
   `claim-baseline-unverifiable` coverage) is generic claim-admission
   behaviour with no hand-back receipt involved at all — it cannot prove
   that a receipt does not also relax the baseline check specifically. So
   the remedy below closes two of the sentence's three terms; the third
   has no cited-or-found test proving it in combination with a hand-back
   receipt.

   Remedy: add `test/template/runner-resume-admission.test.ts` ›
   "admits a tracked native SELECT in the same checkout after an exact
   hand-back receipt" and › "refuses a native SELECT when the declared run
   belongs to another checkout" to all five locations (these cover
   "checkout" and "run"); either find or write the "tracked-baseline"
   proof in the same receipted context, or narrow the sentence to the two
   terms that are actually proven there.

### B. The removeLabel sentence is backed only by its Jira instance

6. `templates/agent-os/universal/.claude/skills/loop/SKILL.md:121` (and its
   three synced copies, same text) — "The adapter removes only the
   `runner-owned` marker and never transitions the task" is framed as a
   property of the adapter contract (not of one adapter), and is backed only
   by `runner-adapter-remove-label.test.ts` › "Jira removes only
   runner-owned, preserving every other label and never transitions the
   issue". The same file also has `"GitHub deletes the exact encoded
runner-owned issue label"`, `"PLAN removes only the selected trailing
runner-owned marker"` and `"PLAN refuses labels other than the exact
runner-owned marker without changing bytes"` — none of the latter three
   is cited, so the general, cross-adapter claim this sentence makes is
   proven for exactly one of the three adapters it covers.
7. `.claude/skills/loop/SKILL.md:121` — identical gap, synced copy.
8. `.agents/skills/loop/SKILL.md:121` — identical gap, synced copy.
9. `templates/agent-os/universal/.agents/skills/loop/SKILL.md:121` —
   identical gap, the template's own Codex-facing copy.
10. `docs/command-contract.md:2517` — "The adapter contract's `removeLabel`
    operation supports this exact ownership marker and refuses other
    labels; it does not close or claim the task" has the identical
    single-adapter citation gap.

Remedy: cite the GitHub and PLAN titles alongside the existing Jira one
in all five locations, or narrow the sentence to name the adapter the
cited test actually covers.

## Verdict rationale

Two confirmed item-5 instance groups, ten locations total, both residual
within the same paragraph round 4 already held on — not a new area of the
document, but a gap in how completely the fix covered what round 4 asked
for. Every other round-4 blocker is closed; every new quoted-name pointer
resolves; the renamed test title was carried through consistently; every
other header/comment claim checked against the named runner modules matches
its implementation and tests, including the env-allowlist claim once traced
through the real production spawn chain. HOLD.

```json
{
  "gate": "prose-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/skills/loop/SKILL.md",
      "line": 144,
      "id": "templates/agent-os/universal/.claude/skills/loop/SKILL.md|item-5|SELECT/checkout/run-binding sentence has no pointer",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "\"ordinary SELECT and claim admission still require their original checkout, run and tracked-baseline binding\" has no pointer. runner-resume-admission.test.ts's \"admits a tracked native SELECT in the same checkout after an exact hand-back receipt\" and \"refuses a native SELECT when the declared run belongs to another checkout\" (both opened and confirmed to call admitClaim directly) back the checkout/run parts; no test found proves the tracked-baseline part in combination with a hand-back receipt."
    },
    {
      "file": ".claude/skills/loop/SKILL.md",
      "line": 144,
      "id": ".claude/skills/loop/SKILL.md|item-5|SELECT/checkout/run-binding sentence has no pointer",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Synced copy of the same unpointed sentence."
    },
    {
      "file": ".agents/skills/loop/SKILL.md",
      "line": 144,
      "id": ".agents/skills/loop/SKILL.md|item-5|SELECT/checkout/run-binding sentence has no pointer",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Synced copy of the same unpointed sentence."
    },
    {
      "file": "templates/agent-os/universal/.agents/skills/loop/SKILL.md",
      "line": 144,
      "id": "templates/agent-os/universal/.agents/skills/loop/SKILL.md|item-5|SELECT/checkout/run-binding sentence has no pointer",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "The template's own Codex-facing copy of the same unpointed sentence."
    },
    {
      "file": "docs/command-contract.md",
      "line": 2538,
      "id": "docs/command-contract.md|item-5|SELECT/checkout/run-binding half of sentence backed only by duplicate-work titles",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "\"it does not relax SELECT, tracked-baseline, checkout or run binding\" is backed only by the two duplicate-work-exclusion titles from runner-resume-admission.test.ts, which prove the duplicate-work half of the sentence. The same file's › \"admits a tracked native SELECT in the same checkout after an exact hand-back receipt\" and › \"refuses a native SELECT when the declared run belongs to another checkout\" back the checkout/run half and are not cited; no test found backs the tracked-baseline term in a receipted context."
    },
    {
      "file": "templates/agent-os/universal/.claude/skills/loop/SKILL.md",
      "line": 121,
      "id": "templates/agent-os/universal/.claude/skills/loop/SKILL.md|item-5|removeLabel sentence backed only by its Jira instance",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "\"The adapter removes only the runner-owned marker and never transitions the task\" is a cross-adapter claim backed only by runner-adapter-remove-label.test.ts's Jira-specific title. The same file's GitHub and PLAN titles (\"GitHub deletes the exact encoded runner-owned issue label\", \"PLAN removes only the selected trailing runner-owned marker\", \"PLAN refuses labels other than the exact runner-owned marker without changing bytes\") are not cited."
    },
    {
      "file": ".claude/skills/loop/SKILL.md",
      "line": 121,
      "id": ".claude/skills/loop/SKILL.md|item-5|removeLabel sentence backed only by its Jira instance",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Synced copy of the same single-adapter citation gap."
    },
    {
      "file": ".agents/skills/loop/SKILL.md",
      "line": 121,
      "id": ".agents/skills/loop/SKILL.md|item-5|removeLabel sentence backed only by its Jira instance",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "Synced copy of the same single-adapter citation gap."
    },
    {
      "file": "templates/agent-os/universal/.agents/skills/loop/SKILL.md",
      "line": 121,
      "id": "templates/agent-os/universal/.agents/skills/loop/SKILL.md|item-5|removeLabel sentence backed only by its Jira instance",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "The template's own Codex-facing copy of the same single-adapter citation gap."
    },
    {
      "file": "docs/command-contract.md",
      "line": 2517,
      "id": "docs/command-contract.md|item-5|removeLabel sentence backed only by its Jira instance",
      "rule": "invariants.md \"State the limits\" — checklist item 5",
      "note": "\"The adapter contract's removeLabel operation supports this exact ownership marker and refuses other labels; it does not close or claim the task\" is backed only by the Jira-specific title in runner-adapter-remove-label.test.ts; the file's GitHub and PLAN titles proving the same property for the other two adapters are not cited."
    }
  ],
  "advisories": [],
  "evidence": [
    "Confirmed all seven round-4 blocker locations now carry quoted <test file> › \"<test name>\" pointers, except the two residual sentences filed above",
    "Extracted all 14 distinct quoted-name pointers added across docs/command-contract.md, the loop SKILL.md template, and both AGENTS.md copies; grepped each against its named test file and confirmed an exact it(...) title match",
    "Confirmed the renamed title (queue-lifecycle.test.ts, dropped '(RP-618 refusal 1)') was updated identically in both SKILL.md and command-contract.md's pointer text",
    "Ran test/template/evidence-pointers.test.ts and test/template/dogfood.test.ts together against this head: 2 files, 67 tests, all passing",
    "Opened runner-resume-admission.test.ts at the two SELECT-admission tests (lines 504, 565) and confirmed each calls admitClaim directly and asserts a checkout/run-scoped outcome, not duplicate-work; separately confirmed neither, nor any test found, exercises claim-baseline-unverifiable in combination with a hand-back receipt",
    "Listed every it( title in runner-adapter-remove-label.test.ts and confirmed the GitHub and PLAN titles proving the same removeLabel property for those adapters are not cited alongside the Jira title the prose uses",
    "Traced the real production spawn chain for the env-allowlist claim: runner.mjs's child.run('check-run', ...) (~876-905) builds flagEnv from withoutGitLocation() (full ambient env minus GIT_* vars) for the trusted check-run.mjs/claude-dispatch.mjs-exec wrapper processes, but claude-dispatch.mjs's runExec spawns the actual `claude` child with an explicitly built env: minimalChildEnv(...), which Node's spawn does not backfill from the parent env once given explicitly — confirming the header's claim holds for its stated subject (the session-authored `claude` child)",
    "Confirmed runner.mjs's duplicateEnv (lines 202-221, 265) uses the full ambient env for duplicate-work.mjs and the adapter comment call, both outside the env-allowlist header's stated scope (neither is 'a DoD check' or 'the Claude dispatch itself')",
    "Confirmed checks.mjs:68 and claude-dispatch.mjs's runExec both use minimalChildEnv, matching the header",
    "Read stop-class.mjs's allow-list comment against the rewritten stopClassOf body and against runner-stop-class.test.ts's added six-row malformed-shape test",
    "Read claude-dispatch.mjs's usageOf: the stream-partial return literal carries no numTurns key, matching the comment's 'never carries numTurns at all by construction' claim",
    "Read runner-dispatch.test.ts's regression-guard test for the stream-partial-under-a-set-budget ordering, matching the 'controller decision 9' comment; this review did not independently verify the Jira c25567 comment text itself, only that the code and the test agree",
    "Traced observer.mjs's outcomeOf control flow: every earlier branch handling an absent pushed head already returns before the planLine check, so planLine's null case reaching that line can only be the non-plan-md-adapter case, matching the comment",
    "Confirmed attempts.mjs's assertAttemptDirectoriesAreSafe is called (directly or transitively) by every exported store read/write function, and that checkout.mjs's readHandedBackReceipt returns null (not a throw) on the same unsafe-ancestor condition, matching the fail-closed/fail-open contrast the comment draws",
    "Confirmed checkout.mjs's resumed-write comment against writeHandedBackReceipt's code (calls readHandedBackReceipt, not a second check) and against runner-receipt-security.test.ts's added 'RP-619 r4 C2' test",
    "Ran the 37 runner-*.test.ts plus queue-lifecycle.test.ts files: 322/322 test assertions passing; the vitest teardown separately reported (verbatim quoted in this report) that a test run during this review's own suite run left an unattended-flag artifact in the real home; the named file was gone when checked, not removed by this review"
  ],
  "headSha": "c1bd42462ab36a8e21bc61afde350c1ddbd78050"
}
```
