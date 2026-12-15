# RP-619 / PR #583: code-reviewer, round 4

Head reviewed: `31e4409560b348c52c45f57e01e46635bc19e994` in worktree `rel180-rp619a`. Base: `origin/master` f62c352b.
Item: RP-619 body and comments c25513, c25532, c25547, c25565, c25567, c25692, c25706, read from the local copy at `.claude/runs/20261212-rp619-handback-04e44f8a/current-item-comments-b5d90fbd.md`. Design note v2 (RP-612 c25502/c25503) is not in the run directory, so I read it only through the item body and c25567/c25706.

All dogfood copies (`.claude/scripts/...`) are byte-identical to their template copies (`cmp`). Each code blocker below is listed at both paths.

## R3 blockers: what is resolved

- **Exact origin branch/head proof for hand-back: resolved.**
  - `runner.mjs:725-726` requires `git ls-remote --refs origin refs/heads/<branch>` to equal `<localHEAD>\trefs/heads/<branch>`.
  - This runs before the comment, the receipt and the label removal.
  - Five new real-bare-origin tests in `runner-handback-native.test.ts` pass: no origin, no ref, unpushed head, different head, unreadable origin.
- **Symlinked receipt directories: resolved in code.**
  - `checkout.mjs:189-198` rejects a symlinked `rig-runner` or `handed-back` on write and on read.
  - One reader-side test is missing; see blocker 6.
- **Completed-attempt retention (c25706): implemented.**
  - `attempts.mjs:256` keeps the record for `completed`.
  - `runner.mjs:522-525` and `:1072-1081` hold the item.
  - `runner.mjs:727-735` accepts a journaled completed record in hand-back after every earlier proof, including the origin proof.
  - This widened an existing reconciliation defect into the steady state; see blocker 3.
- **R3 `RP-619|acceptance|real-small-item-unestablished`: still open.**
  - No commit addresses it.
  - No recorded decision moves it after merge: the last two lines of `.rig/decisions/RP-619.jsonl` authorise R4 only, and c25706 keeps the real-item acceptance as a "separate acceptance blocker".
  - The item's "To measure and report" figures (prefix, max-turns and budget observations) are reported in tracker comments, so I do not hold on them.
  - Carried below as blocker 7, under the same id.

## Base install without `--layer runner` (priority 5)

- `layers.json`, `layers-split.test.ts`, `init-layer.test.ts` and `runner-install.test.ts` agree: there are nine runner-only files, including `.claude/runner.json`, and none of them is in process or workflow.
- Without the flag, these shared Core and workflow payload files still change:
  - `unattended-flag.mjs` `RULEBOOK_PREFIXES` (+`.claude/runner.json`);
  - the `guard-rulebook.mjs` header comment;
  - template `AGENTS.md` (the runner-layer section);
  - `duplicate-work.mjs` (receipt exclusion);
  - `queue/checkout.mjs` (receipt read/write);
  - `ADAPTER_CONTRACT` plus `removeLabel` in all three adapters, and the plan-md `[runner-owned]` marker.
- The item itself specifies these: c25532 (adapter `removeLabel` and the contract), c25565 (duplicate-work exclusion), and RP-619 D7 (cited in `init-layer.test.ts`). I report the fact; I am not judging it.

## Tests run

```
npx vitest run --project template test/template/runner-*.test.ts \
  layers-split init-layer scan-exclusions unattended-flag dogfood
```

Result: 41 files, 467 passed.

## Blockers

**1. For a plan-md item, an unreadable branch PLAN gives `completed`.** (checklist item 6 / item 3)

- Locations: `runner.mjs:902` and `:910-912`, both copies.
- The observer reads the hardcoded `<pushedHead>:PLAN.md`. Any `git show` failure becomes `planLine: null`.
- `observer.mjs:136` skips the plan-line gate on `null` and returns `completed`.
- With a configured `options.planPath` (supported by `optionsWithPlanPath`, and honoured by this same file's hand-back `planBindingMatches` at `:676-690`), the gate never runs. The same happens whenever the branch's PLAN is unreadable.
- The item's observer contract says a plan-md item is `completed` only when its line is gone from the branch PLAN.
- No runner test covers a non-default `planPath`.

**2. Hand-back cannot be re-run once a receipt exists.** (checklist item 6; also item 2)

- Locations: `checkout.mjs:207-212` and `runner.mjs:113`, both copies.
- What is already pinned: `writeHandedBackReceipt` never overwrites, by `runner-receipt-security.test.ts` › "never overwrites an existing malformed receipt while writing". Nothing deletes a receipt (grep shows no remover).
- **Trigger A:** a failed or killed `removeLabel` after `writeReceipt` leaves the record retained, `runner-owned` still set, and a receipt in place.
- **Trigger B:** an item handed back once and later re-labelled for a second runner cycle.
- In both cases every later `hand-back` refuses with "hand-back receipt already exists". Probe: writing the identical receipt twice throws, and so does a later-cycle receipt.
- Why this blocks now: after c25706, a completed attempt is kept "until owner-invoked native hand-back removes runner-owned and deletes record". Hand-back is its only exit, and that exit can now be permanently closed.
- The kill-point table in `runner-handback.test.ts` stubs `writeReceipt` as a no-op, so no test re-runs hand-back against the real writer.
- No test or doc gives a recovery path.

**3. Startup recovery does not stop before selection when any terminal record is retained.** (checklist item 6; pre-existing for found-reaped, widened by 410a43b1)

- Locations: `runner.mjs:518-525` and `:564`, both copies.
- `return { stop: !retainedTerminal }` collapses two cases into one flag:
  - "a retained record exists, so selection may continue";
  - "an interrupted attempt was just recovered, so stop".
- The collapse already existed as `!retainedFoundReapedHold`. 410a43b1 extended it to every journaled `completed` record, which is now the steady state after any successful attempt.
- Probe with the real `attempts.mjs`:
  - a single dead-PID record gives `{"stop":true}`;
  - a journaled-completed record plus a dead-PID record gives `{"stop":false}`. The interrupted record is released, its item is still `runner-owned`, and it is not in `heldItems`, so the same run can dispatch it again.
- This contradicts the pinned contracts `runner-reconcile.test.ts` › "records a confirmed-dead owned attempt as interrupted, journals it, and stops without an automatic retry" and `runner-cli-reconcile.test.ts` › "records a confirmed-dead registered check-run as interrupted, clears its owned flag, and stops before a new runner-owned item dispatches".
- c25706 requires these exceptions to be preserved. No test covers the mixed store.

**4. Unknown or incomplete inputs are read as "continue".** (checklist item 3 / item 6; fail-closed)

- **(a) `stopClassOf`.** Locations: `stop-class.mjs:37-50`, both copies.
  - It is a deny-list. Probe: each of the following returns `{"class":"clean-unknown","action":"continue"}`:
    - `{survivors:{}}`;
    - `processGroupEmpty:null`;
    - `outputFileScan:'partial'` or missing;
    - `status:'none'`.
  - The item says only clean-unknown (group empty, scan complete, no holders) continues, and "anything else stops the runner".
  - The same file set already has the correct allow-list: `hasCompleteCleanSurvivorReceipt` (`runner.mjs:190-199`) and `checks.mjs`.
  - It is reachable. The Claude child runs with `RIG_RUN_DIR=attemptDir` (`claude-dispatch.mjs:319`), the session's hooks write that journal by design, and `wait` takes the first `check-result` named `runner-<token>` there (`runner.mjs:881`).
- **(b) `exceedsCeiling`.** Locations: `claude-dispatch.mjs:275-297`, both copies.
  - Probe: each of the following returns `{exceeded:false, reason:null}`, which reads as measured and within the ceiling:
    - a `source:'result'` usage whose `numTurns` is missing, `NaN` or a string, or whose `costUsd` is absent while `maxBudgetUsd` is set;
    - an unrecognised `source`.
  - The item says the runner compares usage with the ceiling and stops itself when it is exceeded. Unverifiable usage should not count as within the ceiling, just as `source:'none'` already does not.

**5. The completed-attempt lifecycle and the origin requirement are missing from the contract.** (checklist item 4)

- Locations: `docs/command-contract.md:2492-2511` and `templates/agent-os/universal/.claude/skills/loop/SKILL.md:104`, with synced copies in `.claude/skills/loop/SKILL.md`, `.agents/skills/loop/SKILL.md` and the template `.agents` copy.
- Since 410a43b1 a successful (`completed`) runner attempt keeps its record and stays out of runner and 1.x selection until the owner runs `hand-back`. Neither document says so.
- The SKILL's list of hand-back requirements omits the exact-origin-head requirement added in b5d90fbd.

**6. The reader's symlinked-`rig-runner` refusal has no test.** (checklist item 2)

- Locations: `checkout.mjs:237`, both copies.
- I grepped every `symlink(` in `runner-*.test.ts`. The `rig-runner` ancestor is linked only in the writer test (`runner-receipt-security.test.ts:112`).
- The reader tests link `handed-back` (`:137`, `:163`; `runner-resume-admission.test.ts:537`) or the receipt file (`runner-resume-admission.test.ts:226`).
- If the reader dropped its `dirname(dir)` ancestor check, every test would still pass. That reader-side ancestor was part of the R3 security class.

**7. (Carried R3) The real-small-item acceptance is not established.** (checklist item 6)

- The item's acceptance requires one real small item to reach a pushed branch with green outside checks.
- The recorded RP-537 attempt ended no-effect/no-branch.
- The PR body calls the real acceptance "a separate required step". c25706 keeps it open.

## Advisories

- **Checked head versus observed head.**
  - `runner.mjs:938` snapshots `pushedHead` for the outside checks; the observer re-snapshots origin at `:898-899`.
  - Nothing binds `completed` to the head that was actually checked.
  - A push to the attempt branch during the checks (only reachable through an escaped survivor or an external push of an object present locally) yields `completed` for an unchecked head.
- **PR wording and missing DoD figures.** The PR body says "a single DoD run", while c25567 decided "keep both runs for now". The DoD-run numbers c25567 promised for the PR are absent.
- **`graceS` config range.** `config.mjs` accepts `graceS: 0`, but check-run rejects `--grace 0`. Every attempt then fails closed as `no-report`; the config should require a positive value.

## Evidence

- Probe scripts ran in a single `mktemp -d` under the session scratchpad, which was deleted by exact path afterwards.
- I made no edits, commits or pushes in the worktree.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 902,
      "id": "template-runner.mjs|observer|plan-md unreadable PLAN skips gate",
      "rule": "checklist item 6 — contradicts the item; checklist item 3 — error handling",
      "note": "hardcoded <head>:PLAN.md; git show failure or configured planPath gives planLine null, so observer returns completed without proving the selected plan-md line is gone"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 902,
      "id": "runner.mjs|observer|plan-md unreadable PLAN skips gate",
      "rule": "checklist item 6 — contradicts the item; checklist item 3 — error handling",
      "note": "dogfood copy of the same fail-open plan-line gate"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/queue/checkout.mjs",
      "line": 210,
      "id": "template-checkout.mjs|handback|receipt exists blocks retry",
      "rule": "checklist item 6 — contradicts the item (c25706 lifecycle); checklist item 2 — kill-point table stubs writeReceipt",
      "note": "no-overwrite is pinned and no receipt is ever removed, so a re-run after a failed/killed removeLabel or a second runner cycle is refused forever; c25706 makes hand-back the only exit for a completed attempt; no tested or documented recovery"
    },
    {
      "file": ".claude/scripts/queue/checkout.mjs",
      "line": 210,
      "id": "checkout.mjs|handback|receipt exists blocks retry",
      "rule": "checklist item 6 — contradicts the item (c25706 lifecycle); checklist item 2 — kill-point table stubs writeReceipt",
      "note": "dogfood copy of the same non-retryable receipt write"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 564,
      "id": "template-runner.mjs|reconcile|retained terminal cancels recovery stop",
      "rule": "checklist item 6 — contradicts the item (pre-existing for found-reaped, widened to every completed attempt by 410a43b1)",
      "note": "stop: !retainedTerminal; probe: completed + dead-PID records gives stop:false, so the recovered interrupted item can be re-dispatched in the same run, contrary to the stop-without-automatic-retry contract"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 564,
      "id": "runner.mjs|reconcile|retained terminal cancels recovery stop",
      "rule": "checklist item 6 — contradicts the item (pre-existing for found-reaped, widened to every completed attempt by 410a43b1)",
      "note": "dogfood copy of the same reconciliation stop defect"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/stop-class.mjs",
      "line": 50,
      "id": "template-stop-class.mjs|fail-closed|incomplete survivors continue",
      "rule": "checklist item 3 — error handling; checklist item 6 — contradicts the item",
      "note": "deny-list: {survivors:{}}, null processGroupEmpty, unknown/missing outputFileScan or status all return clean-unknown/continue; the attempt journal is session-writable and wait takes the first matching check-result; the item says anything else stops the runner"
    },
    {
      "file": ".claude/scripts/runner/stop-class.mjs",
      "line": 50,
      "id": "stop-class.mjs|fail-closed|incomplete survivors continue",
      "rule": "checklist item 3 — error handling; checklist item 6 — contradicts the item",
      "note": "dogfood copy of the same deny-list stop class"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/claude-dispatch.mjs",
      "line": 280,
      "id": "template-claude-dispatch.mjs|fail-closed|unverifiable usage within ceiling",
      "rule": "checklist item 3 — error handling; checklist item 6 — contradicts the item",
      "note": "result usage with missing/NaN/string numTurns, missing costUsd under a set budget, or an unrecognised source returns exceeded:false reason:null, i.e. read as measured and within the ceiling"
    },
    {
      "file": ".claude/scripts/runner/claude-dispatch.mjs",
      "line": 280,
      "id": "claude-dispatch.mjs|fail-closed|unverifiable usage within ceiling",
      "rule": "checklist item 3 — error handling; checklist item 6 — contradicts the item",
      "note": "dogfood copy of the same ceiling check"
    },
    {
      "file": "docs/command-contract.md",
      "line": 2492,
      "id": "command-contract.md|contract-drift|completed retention and origin proof undocumented",
      "rule": "checklist item 4 — contract drift",
      "note": "hand-back contract omits that a completed attempt keeps its record and stays out of both selectors until hand-back, and omits the exact origin head requirement"
    },
    {
      "file": "templates/agent-os/universal/.claude/skills/loop/SKILL.md",
      "line": 104,
      "id": "loop-SKILL.md|contract-drift|completed retention and origin proof undocumented",
      "rule": "checklist item 4 — contract drift",
      "note": "hand-back requirement list omits the origin exact-head proof and the completed-retention lifecycle; synced .claude/ and .agents/ copies carry the same text"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/queue/checkout.mjs",
      "line": 237,
      "id": "template-checkout.mjs|test-integrity|reader rig-runner symlink untested",
      "rule": "checklist item 2 — test integrity",
      "note": "every symlink( in runner-*.test.ts checked: rig-runner ancestor is linked only for the writer; dropping the reader's dirname(dir) check leaves every test green"
    },
    {
      "file": ".claude/scripts/queue/checkout.mjs",
      "line": 237,
      "id": "checkout.mjs|test-integrity|reader rig-runner symlink untested",
      "rule": "checklist item 2 — test integrity",
      "note": "dogfood copy of the same untested reader branch"
    },
    {
      "id": "RP-619|acceptance|real-small-item-unestablished",
      "rule": "checklist item 6 — contradicts the item",
      "note": "carried from R3: the real small item reaching a pushed branch with green outside checks is not established at this head (RP-537 ended no-effect); c25706 keeps it open"
    }
  ],
  "advisories": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 938,
      "note": "outside checks bind one origin snapshot, the observer takes another; completed is not bound to the checked head"
    },
    {
      "note": "PR body says 'a single DoD run' while c25567 decided 'keep both runs for now' and promised DoD-run numbers in the PR"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/config.mjs",
      "note": "graceS 0 is accepted but check-run rejects --grace 0; every attempt then fails closed as no-report"
    }
  ],
  "evidence": [
    "diffed origin/master f62c352b...31e44095; dogfood and template runner/queue copies byte-identical",
    "queue item RP-619 body and comments c25513/25532/25547/25565/25567/25692/25706 read from local run-dir copy; design note v2 c25502 not available locally",
    "R3 code/security/prose reports and R4 decision lines read",
    "runner-* plus layers-split/init-layer/scan-exclusions/unattended-flag/dogfood: 41 files 467 passed",
    "probes: stopClassOf/exceedsCeiling inputs, reconcileRunner mixed store, double receipt write",
    "base install: runner files absent without --layer runner; shared Core/workflow edits traced to c25532/c25565/D7"
  ],
  "headSha": "31e4409560b348c52c45f57e01e46635bc19e994"
}
```
