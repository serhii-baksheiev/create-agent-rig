# Round 6 prose review — PR #583 (RP-619 runner loop)

Head reviewed: `47e1b0565dfca1f080751872af22314f8d3c93be` (worktree
`.claude/worktrees/rel180-rp619a`). Scope: the three RP-619 fix commits since
the round-5 head `c1bd4246` — `eb5cecd3` (env/recovery/hand-back), `a5a99916`
(duplicate-work git-failure + win32 skips), `250f4b12` (attempt base +
decision-records layer read) — plus the `47e1b056` decision-record-only
commit. The other commits in `c1bd4246..47e1b056` are unrelated PRs merged
into this branch from `origin/master` (RP-544, RP-601, RP-546, RP-651,
RP-656, RP-657); confirmed via `git show --stat` on each of the four RP-619
commits that none of them touch files outside the RP-619 surface, so they are
out of this round's scope.

## Both round-5 blockers are closed

**A. The SELECT/checkout/run-binding sentence.** All four `SKILL.md` copies
(`.claude/skills/loop/SKILL.md:147-148`,
`.agents/skills/loop/SKILL.md:147-148`,
`templates/agent-os/universal/.claude/skills/loop/SKILL.md:147-148`,
`templates/agent-os/universal/.agents/skills/loop/SKILL.md:147-148`) and
`docs/command-contract.md:2538` now read "their original checkout and run
binding" — the `tracked-baseline` term round 5 found unproven in a receipted
context was dropped, not just re-pointed — and cite
`runner-resume-admission.test.ts` › "admits a tracked native SELECT in the
same checkout after an exact hand-back receipt" (line 504) and › "refuses a
native SELECT when the declared run belongs to another checkout" (line 565).
Both titles resolve verbatim; grepped and confirmed identical text in all
five locations.

**B. The removeLabel sentence.** All five locations now cite all four
`runner-adapter-remove-label.test.ts` titles — "Jira removes only
runner-owned, preserving every other label and never transitions the issue"
(line 35), "GitHub deletes the exact encoded runner-owned issue label" (line
185), "PLAN removes only the selected trailing runner-owned marker" (line
229), "PLAN refuses labels other than the exact runner-owned marker without
changing bytes" (line 306). All four titles resolve verbatim. Opened the
GitHub and PLAN bodies: GitHub's test captures the `gh` call and asserts the
DELETE hits exactly `issues/619/labels/runner-owned` with no other call;
PLAN's two cited tests assert the written file keeps every other label
byte-for-byte and refuses a label other than the exact marker without
changing the file — both genuinely back "removes only... / refuses other
labels", matching the Jira fit-check round 5 already did.

## New findings

### 1. The duplicate-work git-failure comment overstates what treating an unresolvable receipt as `null` does — checklist item 1

`.claude/scripts/duplicate-work.mjs:537-540` (and its synced copy
`templates/agent-os/universal/.claude/scripts/duplicate-work.mjs:537-540`,
confirmed byte-identical by `diff`) reads:

> A receipt can only SUPPRESS a match (see `classify` below), so treating an
> unresolvable common dir as "no receipt" (`null`) never hides duplicate
> work — it only means this one extra signal is absent, same as if the item
> had never been handed back at all.

This is false in exactly the case the receipt mechanism exists for: the
item's own branch, handed back, whose remote head has since moved — the case
`.claude/skills/loop/SKILL.md:152-155` separately and correctly documents as
"a moved branch... remains a duplicate." Traced `classify` at
`.claude/scripts/duplicate-work.mjs:241-246`:

```
const receiptMatches =
  handedBackReceipt !== null &&
  ref === handedBackReceipt.branch &&
  branches.heads?.[ref] === handedBackReceipt.headSha;
if (receiptMatches) continue;
if (ref === ownBranch && handedBackReceipt?.branch !== ref) continue;
```

With the real (but stale) receipt, `ref === handedBackReceipt.branch` is
true and the head comparison is false, so `receiptMatches` is false (no
`continue`); the own-branch line's second clause
(`handedBackReceipt?.branch !== ref`) is also false (branch names match), so
that `continue` does not fire either — the ref falls through to
`matchesTicket` and is reported as a match. With `handedBackReceipt = null`
(the exact fallback `a5a99916` added on a `commonDirOf` failure), the
own-branch clause becomes `handedBackReceipt?.branch !== ref` → `undefined
!== ref` → true, so the `continue` fires unconditionally for the own
branch — suppressing exactly the match the resolved receipt would have
raised.

Empirically confirmed by importing `classify` directly and calling it with
identical `branches`/`ownBranch` and only the receipt varied:

```
with real (stale) receipt, verdict = duplicate-work [{"source":"branch","ref":"runner/RP-619-owned","field":"ref"}]
with null (unresolvable) receipt, verdict = clean []
```

So a `commonDirOf` failure on the receipted branch's own checkout silently
turns a `duplicate-work` verdict into `clean` — the opposite of "never hides
duplicate work." The new regression test added in the same commit
(`test/template/duplicate-work.test.ts` › "exit 3, verdict unverifiable…")
does not exercise this path: its stub fails _every_ git call, so
`branches.status` is also `unavailable` and the overall verdict is
`unverifiable` regardless of the receipt fix, never reaching the
`ownBranch`/`receiptMatches` interaction above.

- `.claude/scripts/duplicate-work.mjs:537-540`
- `templates/agent-os/universal/.claude/scripts/duplicate-work.mjs:537-540`

### 2. `decision-records.test.ts`'s new docblock contradicts the function it introduces, and misdescribes its own fixture — checklist item 4

`test/template/decision-records.test.ts:12-21` states (as the rationale for
a new describe block): "`layersDecisionEntries` below currently reads only
`process` and `workflow`" and the test "proves that bug directly against the
real, **unmodified** `layersDecisionEntries`" via "a temporary copy" of
`layers.json` (describe title at line 24: "...(red, no helper change yet)").
Both halves of that claim are stale at this head:

- The same commit (`250f4b12`) that adds this docblock also rewrites
  `layersDecisionEntries` itself
  (`test/template/decision-records.test.ts:118-124`) to read
  `Object.values(manifest).flat()` — every layer, not just two — matching
  the adjacent comment at line 108: "Reading the union of EVERY list the
  manifest has... is deliberate." The function is not "unmodified" and does
  not "currently read only process and workflow."
- "a temporary copy of the real `layers.json`" is also inaccurate: the test
  (lines 25-35) reads `layersJsonPath` (the tracked file itself, not a copy),
  writes the patched manifest to that same path, and restores the original
  bytes to that same path in `finally` — it mutates the tracked file in
  place and puts it back, never a copy.

A reader taking the docblock literally would believe an already-fixed bug is
still open, and would believe the test operates on a disposable copy rather
than briefly rewriting the real `layers.json` on disk (confirmed harmless
only because the `finally` always restores it and `git status` is clean
after the suite runs — see Evidence).

- `test/template/decision-records.test.ts:12-21` (and the describe title at
  line 24) vs. the function it describes at
  `test/template/decision-records.test.ts:118-124` and the adjacent comment
  at line 108, in the same file and same commit.

### 3. The one-hand-back-per-item refusal and its manual recovery (decision D2) are never written into the rulebook prose that documents this exact contract — checklist item 4

`.claude/scripts/queue/checkout.mjs:224-228` (comment) and the error it
throws (`...for a different branch/head; remove it once you have confirmed
the earlier branch is resolved`) are a real, tested refusal: added in the
same commit, `test/template/runner-receipt-security.test.ts` ›
"RP-619 r5 K4(a) — refuses a second hand-back for a different branch, naming
the existing receipt path" and ›
"RP-619 r5 K4(b) — after the existing receipt is removed, the hand-back for
a new branch succeeds" pin exactly this behaviour and its recovery.

But the hand-back contract's own prose — the one place this round _did_ add
and correct several other test-backed sentences describing this exact
command — never mentions it. Grepped all five hand-back-paragraph locations
for "receipt already exists", "manual recovery", "D2", "K4", "re-keyed" and
"c25792": all empty. Read `docs/command-contract.md:2492-2558` in full (the
entire "Experimental runner hand-back" section, not just a keyword grep): it
walks every other refusal path with a cited test (invalid arguments, released
record, unsafe ownership, unpushed head, moved origin head, receipt schema)
and the one successful-write path, but says nothing about a second hand-back
for a different branch ever being refused at all. A reader relying on this
section to know hand-back's full refusal surface — which is exactly what the
section otherwise promises, one refusal per paragraph — has no way to learn
that this refusal exists or how to recover from it; the limit is real,
tested, and was simply never written down.

- `.claude/skills/loop/SKILL.md` (hand-back section, lines 95-156)
- `.agents/skills/loop/SKILL.md` (same section)
- `templates/agent-os/universal/.claude/skills/loop/SKILL.md` (same section)
- `templates/agent-os/universal/.agents/skills/loop/SKILL.md` (same section)
- `docs/command-contract.md:2492-2558` ("Experimental runner hand-back")

### 4. The win32 skip reason misattributes its own mechanism in the two files that never reach it — checklist item 1

`a5a99916` adds an identical local `onlyOnPosix()` helper to five test
files, whose reason string claims the skip exists because "`runner.mjs`'s
own configuration gate rejects it before dispatch [win32]" (confirmed the
real gate: `runner.mjs:181-186`, `main()`'s `platform === 'win32'` check) and
that "these two tests drive a real runner session end-to-end." Checked what
each file's tests actually invoke, and how many call sites share the reason:

- `runner-cli-reconcile.test.ts` (2 call sites, matching "two"),
  `runner-handback-native.test.ts` (5 call sites), and
  `runner-round2-recovery.test.ts` (1 call site) all `execFile`/`spawn`
  `'.claude/scripts/runner/runner.mjs'` directly — the mechanism claim fits
  these three; only the literal count "two" is off in the latter two, which
  on its own is not reported as a finding here.
- `test/template/runner-exec.test.ts` (20 call sites) never invokes
  `runner.mjs` at all — it drives `claude-dispatch.mjs`, a sibling CLI with
  no platform gate of its own (confirmed: no `win32`/`platform` check exists
  anywhere in `.claude/scripts/runner/claude-dispatch.mjs`), directly via
  `execFile`. It is not "a real runner session end-to-end"; it is one
  dispatcher subprocess with a stubbed `claude` child, and the stated count
  is also off by a factor of ten.
- `test/template/runner-receipt-durability.test.ts` (1 call site) never
  spawns anything — it imports `.claude/scripts/queue/checkout.mjs` and
  calls `writeHandedBackReceipt` directly with hand-instrumented fake `io`.
  The only win32-specific behaviour in scope,
  `.claude/scripts/queue/checkout.mjs:244` (`if (platform !== 'win32')`),
  _runs_ on win32 (it only skips the POSIX directory fsync) rather than
  being refused by `runner.mjs`'s gate — the opposite of what the reason
  claims is happening here.

- `test/template/runner-exec.test.ts:45-47`
- `test/template/runner-receipt-durability.test.ts:14-16`

## Checked and confirmed accurate (no finding)

- `.claude/scripts/runner/runner.mjs`'s `SESSION_SAFE_GIT_FLAGS`/`gitResult`
  comment (D1, Jira c25792): the "Limit:" paragraph naming `checkout.mjs`'s
  `commonDirOf` and its `check-ref-format` call as outside the list is
  unchanged verbatim from the text round 5 already checked and accepted;
  `checkout.mjs:337`'s own unrelated `checkoutIsShippable` git call is a
  third, pre-existing gap the comment never claimed to cover. The new claim
  that a removed `-c credential.helper=`/`-c core.sshCommand=ssh` override
  lets a _global_ credential helper work again (K1(b)) is consistent with
  `gitResult`'s unchanged `env: withoutGitLocation(minimalChildEnv())` (line
  639), which still carries `HOME`/`PATH` — enough for a typical global
  credential helper to resolve its config and binary.
- `runAttempt`'s new `commentEnv`/`duplicateWorkChildEnv` comment
  (`runner.mjs:201-214`): `runner-comment-env.test.ts` exists (not a dead
  pointer), and the production `child` port (`runner.mjs:918-925`) passes
  `options.env` straight through to `runChild`/`spawn` unmerged with
  `process.env`, matching the claim that the duplicate-work child gets
  exactly `duplicateWorkChildEnv` and nothing more.
- `reconcileRunner`'s `acted`/`retainedTerminal` comment
  (`runner.mjs:514-523`): traced the loop body directly — `retainedTerminal`
  is set only on the two named cases (`found-reaped`,
  `completed && terminalJournaled`), and `acted` is set in both of the
  remaining branches the comment names, matching the claim.
- `.claude/scripts/queue/checkout.mjs:224-228`'s new error message (D2) names
  the receipt file and gives a concrete recovery step, matching the adjacent
  comment's claim exactly — the behaviour itself is correct; see finding 3
  for the separate documentation gap.
- `.claude/scripts/runner/runner.mjs:857-888`'s `originSnapshot`-based
  attempt-base comment: `originSnapshot` (`runner.mjs:647-655`) is in fact
  the same function the observer snapshot and the two origin-ref checks use
  (`runner.mjs:971,973,1032`), it issues a live `git ls-remote` on every call
  (matching "read origin's refs fresh"), and the fail-closed claim holds —
  the pre-existing `gitResult(['rev-parse','HEAD'], root)` local-HEAD
  fallback was removed, not just gated.
- Ran `test/template/duplicate-work.test.ts`, `decision-records.test.ts`,
  `evidence-pointers.test.ts`, `dogfood.test.ts` together: 4 files, 144
  tests, all passing at this head; `git status --short` is clean both before
  and after running them.

## Verdict rationale

Both round-5 blockers are cleanly closed. Four new findings in this round's
own diff: one security/correctness overstatement in `duplicate-work.mjs`'s
git-failure comment (empirically demonstrated to invert the claimed
guarantee in the moved-own-branch case), a docblock in
`decision-records.test.ts` that contradicts the function and fixture it
introduces in the same commit, a real and tested refusal (decision D2) never
written into either rulebook document that otherwise documents this exact
command's full refusal surface, and the win32 skip reason's stated mechanism
being wrong in the two files that never reach `runner.mjs` at all. HOLD.

```json
{
  "gate": "prose-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/scripts/duplicate-work.mjs",
      "line": 538,
      "id": ".claude/scripts/duplicate-work.mjs|item-1|git-failure-null-receipt overstates never-hides-duplicate claim",
      "rule": "checklist item 1 — overstated claim of enforcement",
      "note": "Comment claims treating an unresolvable commonDir as null receipt 'never hides duplicate work'. Traced classify() at duplicate-work.mjs:241-246 and confirmed empirically: with the real stale receipt for the item's own moved branch, classify returns verdict 'duplicate-work'; with a null receipt in the identical scenario, the own-branch exemption fires and classify returns 'clean' — the match is hidden, the opposite of the comment's claim. The new regression test (duplicate-work.test.ts, 'exit 3, verdict unverifiable...') fails every git call so branches.status is also unavailable and never exercises this path."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/duplicate-work.mjs",
      "line": 538,
      "id": "templates/agent-os/universal/.claude/scripts/duplicate-work.mjs|item-1|git-failure-null-receipt overstates never-hides-duplicate claim",
      "rule": "checklist item 1 — overstated claim of enforcement",
      "note": "Synced copy, byte-identical to .claude/scripts/duplicate-work.mjs; same defect."
    },
    {
      "file": "test/template/decision-records.test.ts",
      "line": 16,
      "id": "test/template/decision-records.test.ts|item-4|red-step docblock stale against the fixed function and misdescribes its own fixture",
      "rule": "checklist item 4 — stated limit/claim gone stale",
      "note": "Lines 12-21 (and the describe title at line 24, '...red, no helper change yet') claim layersDecisionEntries 'currently reads only process and workflow', is tested 'unmodified', via 'a temporary copy' of layers.json. The same commit (250f4b12) rewrote layersDecisionEntries at lines 118-124 to read every layer (Object.values(manifest).flat()), matching the comment at line 108 ('Reading the union of EVERY list the manifest has'); and the test (lines 25-35) writes the patched manifest directly to the tracked layersJsonPath and restores it in finally — the real file, not a copy."
    },
    {
      "file": ".claude/skills/loop/SKILL.md",
      "line": 95,
      "id": ".claude/skills/loop/SKILL.md|item-4|one-hand-back-per-item refusal (D2) never written",
      "rule": "checklist item 4 — a limit never written",
      "note": "The hand-back section (95-156) documents every other refusal path with a cited test, but never mentions the tested refusal of a second hand-back for a different branch/head or its manual recovery. checkout.mjs:224-228 implements and comments this; test/template/runner-receipt-security.test.ts's 'RP-619 r5 K4(a) — refuses a second hand-back for a different branch, naming the existing receipt path' and 'RP-619 r5 K4(b) — after the existing receipt is removed, the hand-back for a new branch succeeds' pin it directly, and neither is cited anywhere in this section."
    },
    {
      "file": ".agents/skills/loop/SKILL.md",
      "line": 95,
      "id": ".agents/skills/loop/SKILL.md|item-4|one-hand-back-per-item refusal (D2) never written",
      "rule": "checklist item 4 — a limit never written",
      "note": "Synced copy of the same gap."
    },
    {
      "file": "templates/agent-os/universal/.claude/skills/loop/SKILL.md",
      "line": 95,
      "id": "templates/agent-os/universal/.claude/skills/loop/SKILL.md|item-4|one-hand-back-per-item refusal (D2) never written",
      "rule": "checklist item 4 — a limit never written",
      "note": "Synced copy of the same gap."
    },
    {
      "file": "templates/agent-os/universal/.agents/skills/loop/SKILL.md",
      "line": 95,
      "id": "templates/agent-os/universal/.agents/skills/loop/SKILL.md|item-4|one-hand-back-per-item refusal (D2) never written",
      "rule": "checklist item 4 — a limit never written",
      "note": "Synced copy of the same gap, the template's own Codex-facing copy."
    },
    {
      "file": "docs/command-contract.md",
      "line": 2492,
      "id": "docs/command-contract.md|item-4|one-hand-back-per-item refusal (D2) never written",
      "rule": "checklist item 4 — a limit never written",
      "note": "The 'Experimental runner hand-back' section (2492-2558) cites a test for every other refusal path and the successful-write path, but never mentions the tested refusal of a second hand-back for a different branch/head or its manual recovery (same runner-receipt-security.test.ts titles as the SKILL.md instances)."
    },
    {
      "file": "test/template/runner-exec.test.ts",
      "line": 45,
      "id": "test/template/runner-exec.test.ts|item-1|win32 skip reason misattributes runner.mjs and session-end-to-end",
      "rule": "checklist item 1 — overstated claim of enforcement",
      "note": "Reason claims the skip is because 'runner.mjs's own configuration gate rejects it before dispatch' and that 'these two tests drive a real runner session end-to-end'. This file never invokes runner.mjs at all (confirmed no match for 'runner.mjs' as a subprocess target); it execFiles claude-dispatch.mjs directly, a sibling CLI with no platform gate of its own (confirmed: no 'win32'/'platform' check anywhere in claude-dispatch.mjs). It also uses the reason at 20 call sites, not two."
    },
    {
      "file": "test/template/runner-receipt-durability.test.ts",
      "line": 14,
      "id": "test/template/runner-receipt-durability.test.ts|item-1|win32 skip reason misattributes runner.mjs and session-end-to-end",
      "rule": "checklist item 1 — overstated claim of enforcement",
      "note": "Same reason text claims runner.mjs's gate and 'a real runner session end-to-end'. This file never spawns anything; it imports checkout.mjs and calls writeHandedBackReceipt directly with instrumented fake io. The only platform-specific line in scope, checkout.mjs:244 ('if (platform !== \"win32\")'), RUNS on win32 (it just skips the POSIX directory fsync) rather than being refused by any runner.mjs gate — the opposite of the claim."
    }
  ],
  "advisories": [],
  "evidence": [
    "Confirmed all four SKILL.md copies and command-contract.md:2538 narrow the SELECT/checkout/run-binding sentence to 'checkout and run binding' and cite runner-resume-admission.test.ts's two SELECT-admission titles, which resolve verbatim (lines 504, 565)",
    "Confirmed all five removeLabel-sentence locations cite all four runner-adapter-remove-label.test.ts titles, all resolving verbatim (lines 35, 185, 229, 306); opened the GitHub and PLAN bodies and confirmed they back 'removes only / refuses other labels'",
    "Isolated the RP-619-only commits (eb5cecd3, a5a99916, 250f4b12, 47e1b056) from unrelated merged-in PR history via git show --stat on each",
    "Confirmed .claude/scripts/duplicate-work.mjs and its templates/agent-os/universal copy are byte-identical via diff",
    "Wrote and ran a standalone probe importing classify() directly: real stale receipt on the item's own moved branch -> verdict 'duplicate-work'; null receipt in the identical scenario -> verdict 'clean' (probe file created and deleted inside the scratchpad directory, outside the reviewed worktree)",
    "Read duplicate-work.test.ts's new regression test and confirmed its stub fails every git call (branches.status becomes 'unavailable' too), so it does not exercise the own-branch/receiptMatches interaction the comment claim is wrong about",
    "Read test/template/decision-records.test.ts lines 1-45 and 95-130 (the new docblock/describe block, the fixture's body, and the layersDecisionEntries function plus its own adjacent comment): the first section claims 'currently reads only process and workflow' / 'unmodified' / 'a temporary copy' / 'red, no helper change yet', while the function (118-124) and its adjacent comment (108) read every layer, and the fixture (25-35) writes and restores the tracked layers.json path itself — all in the same commit 250f4b12",
    "Read docs/command-contract.md:2492-2558 (the full 'Experimental runner hand-back' section) and grepped all five hand-back-paragraph locations for 'receipt already exists', 'manual recovery', 'D2', 'K4', 're-keyed', 'c25792': all empty",
    "Found and read test/template/runner-receipt-security.test.ts's two added tests ('RP-619 r5 K4(a)' and 'RP-619 r5 K4(b)') that pin exactly the second-hand-back refusal and its manual recovery, neither cited anywhere in the hand-back prose",
    "grep -c 'skipUnless(ctx, onlyOnPosix' on all five win32-skip files: runner-cli-reconcile.test.ts=2, runner-exec.test.ts=20, runner-handback-native.test.ts=5, runner-receipt-durability.test.ts=1, runner-round2-recovery.test.ts=1",
    "grep for a 'runner.mjs' subprocess invocation (execFile/spawn target) in all five files: present in runner-cli-reconcile.test.ts, runner-handback-native.test.ts, runner-round2-recovery.test.ts; absent in runner-exec.test.ts (drives claude-dispatch.mjs) and runner-receipt-durability.test.ts (drives checkout.mjs directly, no subprocess)",
    "Confirmed runner.mjs:181-186 is the real win32-rejecting gate (main()), that claude-dispatch.mjs has no win32/platform check at all, and that checkout.mjs:244's platform check runs (does not refuse) on win32",
    "Traced originSnapshot (runner.mjs:647-655) usage at the observer snapshot and origin-ref check call sites (runner.mjs:971,973,1032), confirming the attempt-base comment's 'same mechanism'/'fresh' claim (each call issues a live git ls-remote)",
    "Confirmed gitResult's env (runner.mjs:639, unchanged by this round) still passes HOME/PATH via minimalChildEnv(), consistent with the new K1(b) global-credential-helper claim in the SESSION_SAFE_GIT_FLAGS comment, and that checkout.mjs:337 (checkoutIsShippable, pre-existing and unrelated) is a third git call the comment never claimed to cover",
    "Confirmed test/template/runner-comment-env.test.ts exists, and that the production child port (runner.mjs:918-925) passes options.env unmerged to the real spawn call, matching the commentEnv/duplicateWorkChildEnv comment",
    "Traced reconcileRunner's acted/retainedTerminal branches (runner.mjs:514-575) directly against the comment's claim: retainedTerminal set only for found-reaped and completed-and-journaled; acted set in both remaining branches the comment names",
    "Ran test/template/duplicate-work.test.ts, decision-records.test.ts, evidence-pointers.test.ts, dogfood.test.ts together: 4 files, 144 tests, all passing; git status --short clean both before and after this run",
    "git rev-parse HEAD confirms 47e1b0565dfca1f080751872af22314f8d3c93be throughout"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
