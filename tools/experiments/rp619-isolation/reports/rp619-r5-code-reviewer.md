# RP-619 / PR #583: code-reviewer, round 5

Head reviewed: `c1bd42462ab36a8e21bc61afde350c1ddbd78050` in worktree `rel180-rp619a`. The previous reviewed head was `31e44095`. The fix commit is `80051c63`; `c1bd4246` adds one decision line only.
Item: RP-619 body (`.claude/runs/20261210-owner-resume-rp619/item.md`) and comments (`.claude/runs/20261212-rp619-handback-04e44f8a/current-item-comments-b5d90fbd.md`, including c25565 and c25706). I also read the fix spec `specs/RP-619-r4-fixes.md` and the R4 code report.
The dogfood copies (`.claude/scripts/runner/*.mjs`, `.claude/scripts/queue/checkout.mjs`) are byte-identical to the template copies (`cmp`). Each code blocker below is listed at both paths.

## Tests run

`npx vitest run --project template` over `runner-*`, `layers-split`, `queue-lifecycle`, `evidence-pointers`, `dogfood` and `command-contract`: **41 files, 504 passed, 0 skipped** (darwin).

## R4 blockers: mutation proof (revert one hunk in a scratch copy, run the new test)

All probes ran in one `mktemp -d` scratch copy (`git archive HEAD`), which was deleted by exact path afterwards. After each mutation the template scripts were restored and diffed identical.

| R4                 | Mutation (R4 behaviour restored)                             | New test result                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1 observer        | `planLine !== null && presentOnBranch === true` only         | `runner-observer` › "for a plan-md item, a plan that could not be read (or whose line is unknown) is hold, not completed": **red**; `runner-cli` › "RP-619 r4 C1 (runner level) — …": **red** |
| C1 runner          | unreadable plan → `null`                                     | `runner-cli` C1 runner-level test: **red**                                                                                                                                                    |
| C1 configured path | `${pushedHead}:${planRelative}` → `${pushedHead}:PLAN.md`    | **every `runner-*` test green (36 files, 299)**; see blocker 2                                                                                                                                |
| C2                 | drop the identical-receipt early return                      | `runner-receipt-security` › "RP-619 r4 C2 — accepts a resumed write of the SAME receipt, and still refuses a different one": **red**                                                          |
| C3                 | `stop: !retainedTerminal`                                    | `runner-reconcile` › "RP-619 r4 C3 — …": **red**                                                                                                                                              |
| C4                 | R4 deny-list body                                            | `runner-stop-class` › "one row per malformed shape — none of them is clean-unknown/continue": **red**                                                                                         |
| C5                 | R4 `exceedsCeiling`                                          | both C5 tests: **red**                                                                                                                                                                        |
| C5 ordering        | stream-partial check moved after the budget-unknown fallback | decision-9 regression guard: **red** (exactly that test)                                                                                                                                      |
| C6                 | reader checks `(dir, dir)` instead of `(dirname(dir), dir)`  | `runner-receipt-security` › "RP-619 r4 C6 (pin, not new behaviour) — …": **red**                                                                                                              |

**Independent oracles.**

- Every new test asserts literal expected values: `hold`, `null`, `stop: true`, `usage-unknown`, `ceiling-unverified`, a refusal, or exact file bytes. None derives its expectation from the production function.
- The C2/C6 tests read real files. The C3 test uses the real `attempts.mjs`.

**Composed C2 resume, probed.** I called the exported `handBack` with the real `writeHandedBackReceipt` and a `removeLabel` that throws once.

- Run 1 throws. The receipt exists and the record is kept.
- Run 2 returns `{ok:true}` and the record is released.
- Trigger A of R4 blocker 2 is closed.

**What is resolved:**

- C1: the unreadable half is fixed.
- C2: trigger A is fixed.
- C4, C5 and C6 are fixed.
- C7: both claims carry whole-name pointers in `command-contract.md:2522-2535` and in all four `SKILL.md` copies (`:129-142`). `evidence-pointers` is green.

**Still open:**

- C3 (blocker 1);
- C1 configured path, untested (blocker 2);
- C2 trigger B (blocker 3);
- carried acceptance (blocker 5).

## Sweep of 80051c63

- **`minimalChildEnv`: one mechanism.**
  - It is defined once, at `claude-dispatch.mjs:336-351`.
  - `checks.mjs:3/68` and `runner.mjs:38/610` import it.
  - `runExec` uses it.
  - No other copy of the allowlist exists in `runner/` or `queue/`.
  - The `claude-dispatch.mjs` CLI entry is guarded (`:459`), so importing it from `checks.mjs` has no side effect.
- **`receiptDirectoriesAreSafe`: one mechanism.**
  - It is exported from `checkout.mjs:193`.
  - `attempts.mjs` imports it. Its fail-closed wrapper is a caller policy, not a second check.
- **`exceedsCeiling` ordering is correct for every digest `usageOf` can produce.**
  - `result` always has `outputIsLowerBound:false`; `stream-partial` always has `true` and never has a cost.
  - So a stream-partial digest returns `ceiling-unverified` before the budget-unknown fallback, and a `result` without a cost under a budget returns `usage-unknown`.
  - The mutation row above proves the order is pinned.
- **`stopClassOf` allow-list.** The accepted `status` values `found`/`unknown` match exactly what `check-run.mjs:1594` emits, and they match `hasCompleteCleanSurvivorReceipt`. The clean path is not regressed.
- **Title rename in `queue-lifecycle.test.ts:100`.**
  - Every citation (`command-contract.md:2530-2531` and all four `SKILL.md:137-138`) matches the new title.
  - No citation of the old "(RP-618 refusal 1)" title remains.
  - `evidence-pointers` is green.
- **`skipUnless` in `runner-cli.test.ts`.**
  - These are not conversions. The diff removes no lines from that file.
  - Three new tests (two for S2, one for C1) use `skipUnless(ctx, onlyOnPosix().ok, reason)` with a stated reason, which is the AR-107 helper.
  - None of them skipped on darwin.
- **`gitResult` and HTTPS.** Decided as blocker 4, below.

## Blockers

**1. C3 is half closed: a terminal record recovered at startup still cancels the stop when a completed record is retained.** (checklist item 6; item 3)

- Locations: `runner.mjs:521-548` and `:570`, both copies.
- `recoveredInterrupted` is set only in the dead-PID branch (`:556`).
- The terminal-record branch has a different path:
  - it projects a pending terminal (`:532-544`);
  - `reconcileTerminal` journals and releases the record (`:547`);
  - it then `continue`s without setting any flag.
- **Probe** with the real `attempts.mjs` plus one retained, journaled `completed` record. In each case below the record is released, and the item still carries `runner-owned`. With no retained record, every case gives `{stop:true}`:
  - an `interrupted` record with `trackerProjection:'pending'` gives `{stop:false}`;
  - an unreleased terminal `interrupted`, `checks-failed` or `no-effect` record gives `{stop:false}`.
- **Reachable without a kill.** `runAttempt`'s interrupted path calls `projectTerminal` (`:274-287`), which records `pending` before the tracker comment. A failed comment returns `stop:true` and leaves exactly that record.
- The next start with any retained completed record, which is now the steady state, releases it. The item is not in `heldItems` (`:1126-1134`), and `runLoop` can dispatch it again in the same run.
- **Contradicts:**
  - c25565, "Interrupted attempts: no automatic retry … Reconcile writes interrupted and HOLD";
  - the fix spec's C3, "any recovered interrupted attempt stops the runner, whatever the retained completed records";
  - `runner-cli-reconcile.test.ts` › "reconciles a persisted terminal, then stops before queue selection, journals it once, releases it, and never spawns Claude".
- The new C3 test builds only the dead-PID shape.

**2. C1: reading the configured plan path is untested.** (checklist item 2)

- Locations: `runner.mjs:946-953`, both copies.
- R4 blocker 1 named the configured `planPath` as half of the defect, and the fix implements it. Reverting only the path back to the hardcoded `PLAN.md` leaves all 299 `runner-*` tests green.
- With that mutation, a rig whose configured plan is not `PLAN.md` but which also has a `PLAN.md` without the item's line gets `presentOnBranch:false`, which means `completed`, while the configured plan still lists the item. That is the R4 fail-open.
- No test pins a non-default `planPath` at the runner level.

**3. C2 trigger B is unresolved: a second runner cycle on a handed-back item can never be handed back.** (checklist item 6)

- Locations: `checkout.mjs:220-224`, both copies.
- **Probe** with the real `handBack`, after a successful hand-back of `RP-7`: re-acquire `RP-7` on a new branch and head, then call `handBack`. It throws "hand-back receipt already exists for RP-7", and the record stays.
- Nothing removes receipts, and nothing in `runner/` checks a receipt before selecting.
- After c25706, a completed record leaves the store only through hand-back, and `runner-owned` keeps the item out of 1.x SELECT. Such an item is therefore stuck in both selectors with no documented recovery.
- R4 blocker 2 named this trigger. The fix spec narrowed C2 to "a different one is refused". No recorded decision, doc or test states that limit or a recovery path. `command-contract.md:2508-2551` and `SKILL.md` are silent.
- I report the mismatch and do not decide which is intended.

**4. `gitResult` now drops every credential helper, so the runner cannot start against a helper-authenticated HTTPS origin, and this is undocumented.** (checklist item 4)

- Locations: `runner.mjs:587-596` and `:610`, both copies.
- `-c credential.helper=` resets the whole helper list. That drops the user's global and system helpers too (on macOS, Apple git's default `osxkeychain`), not only a session-written one, which is all S2 asked for.
- **Probe:** local HTTP origin that answers 401, `HOME` with a global helper, and `minimalChildEnv()`.
  - Without the flags, the helper is called and authenticates (`repository … not found` after auth).
  - With `SESSION_SAFE_GIT_FLAGS`: `fatal: could not read Username … Device not configured`, and the helper is not called.
  - On a TTY, git prompts on `/dev/tty` instead, and `execFileSync` has no timeout.
- **Consequences:**
  - `runCliAttempt` throws "could not resolve the attempt base branch" (`:832-838`) before any dispatch.
  - `originSnapshot` and the hand-back origin proof (`:619`, `:760-761`) fail.
  - It fails closed, but the runner is unusable for that origin.
  - At `31e44095` this worked. `gitResult` had the full env and no reset, and the session's own push still authenticates through the global helper, because its env keeps `HOME`.
- **No supported-origin statement found.** None of these limits the runner to SSH, public or local origins:
  - the item body and comments;
  - `command-contract.md` (runner sections);
  - the loop `SKILL.md`;
  - `README.md`;
  - `AGENTS.md`.
- The `SESSION_SAFE_GIT_FLAGS` comment does not name the consequence, and no test pins it.
- **SSH:** `ls-remote origin` over SSH worked here with the minimal env. That evidence covers this machine only: its ssh config supplies the agent or keychain, while the minimal env drops `SSH_AUTH_SOCK`. That limit is pre-existing for the session's push, so I do not count it as a regression of this commit.

**5. (Carried R3/R4) The real-small-item acceptance is not established.** (checklist item 6)

- The item's acceptance requires "a real item reaches a pushed branch with green outside checks".
- The only real attempt (RP-537) ended no-effect/no-branch (c-checkpoint in the comments).
- The R5 decision line authorises a round only. The fix spec tracks C8 separately, and no run-dir event or decision closes it.

## Evidence

- Diffed `31e44095..c1bd4246`.
- Probes ran in one `mktemp -d` scratch copy under the session scratchpad, deleted by exact path.
- No worktree edits, commits or pushes.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 570,
      "id": "template-runner.mjs|reconcile|retained terminal cancels recovery stop",
      "rule": "checklist item 6 — contradicts the item (c25565 no automatic retry; spec C3); checklist item 3",
      "note": "recoveredInterrupted is set only in the dead-PID branch; a terminal record (e.g. interrupted with trackerProjection pending, left by projectTerminal when the tracker comment fails) is projected, journaled and released at :521-548 without it, so beside any retained completed record reconcileRunner returns stop:false (probe) and the still runner-owned item is not in heldItems and can be re-dispatched in the same run; contradicts runner-cli-reconcile › 'reconciles a persisted terminal, then stops before queue selection…'; new C3 test only builds the dead-PID shape"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 570,
      "id": "runner.mjs|reconcile|retained terminal cancels recovery stop",
      "rule": "checklist item 6 — contradicts the item (c25565 no automatic retry; spec C3); checklist item 3",
      "note": "dogfood copy of the same half-closed recovery stop"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 946,
      "id": "template-runner.mjs|test-integrity|configured planPath unpinned",
      "rule": "checklist item 2 — test integrity (implementation without a test that demonstrates it)",
      "note": "mutating `${pushedHead}:${planRelative}` back to the hardcoded `${pushedHead}:PLAN.md` leaves all 36 runner-* files (299 tests) green; with a configured non-PLAN.md plan plus a PLAN.md lacking the line, that mutation yields completed while the configured plan still lists the item"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 946,
      "id": "runner.mjs|test-integrity|configured planPath unpinned",
      "rule": "checklist item 2 — test integrity (implementation without a test that demonstrates it)",
      "note": "dogfood copy of the same untested configured-plan-path read"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/queue/checkout.mjs",
      "line": 224,
      "id": "template-checkout.mjs|handback|receipt exists blocks retry",
      "rule": "checklist item 6 — contradicts the item (c25706 hand-back is the only exit for a completed record)",
      "note": "trigger A fixed (composed handBack probe resumes); trigger B open: after one hand-back, a second runner cycle on the same item gets 'hand-back receipt already exists' forever (probe), record retained, runner-owned blocks 1.x SELECT; nothing removes receipts and no decision, doc or test states this limit or a recovery; the fix spec narrowed C2 and the reviewer does not decide which is intended"
    },
    {
      "file": ".claude/scripts/queue/checkout.mjs",
      "line": 224,
      "id": "checkout.mjs|handback|receipt exists blocks retry",
      "rule": "checklist item 6 — contradicts the item (c25706 hand-back is the only exit for a completed record)",
      "note": "dogfood copy of the same second-cycle refusal"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 593,
      "id": "template-runner.mjs|contract-drift|credential.helper reset breaks HTTPS origin",
      "rule": "checklist item 4 — contract drift",
      "note": "-c credential.helper= drops global/system helpers too (not only session-written ones); probe: an auth-requiring origin with a global helper authenticates without the flags and fails 'could not read Username' with them; runCliAttempt throws 'could not resolve the attempt base branch' before dispatch, and the hand-back origin proof fails; worked at 31e44095; no item/doc statement limits supported origins, and no comment or test states the limit"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 593,
      "id": "runner.mjs|contract-drift|credential.helper reset breaks HTTPS origin",
      "rule": "checklist item 4 — contract drift",
      "note": "dogfood copy of the same undocumented origin-transport restriction"
    },
    {
      "id": "RP-619|acceptance|real-small-item-unestablished",
      "rule": "checklist item 6 — contradicts the item",
      "note": "carried from R3/R4: no real small item has reached a pushed branch with green outside checks (RP-537 ended no-effect); the R5 decision line authorises a round only and the fix spec tracks C8 separately"
    }
  ],
  "advisories": [],
  "evidence": [
    "diffed 31e44095..c1bd4246; template and dogfood runner/checkout copies byte-identical",
    "item RP-619 body and comments (c25565, c25706) read from local run-dir copies; fix spec and R4 code report read",
    "runner-*, layers-split, queue-lifecycle, evidence-pointers, dogfood, command-contract: 41 files, 504 passed, 0 skipped",
    "per-blocker revert mutations in one mktemp -d scratch copy: C1 obs/runner, C2, C3, C4, C5, C5-ordering, C6 all red; configured-planPath revert all green",
    "probes: reconcileRunner with retained completed plus a terminal or pending-projection record; composed handBack resume and second cycle; credential-helper reset against a local 401 origin; ssh ls-remote with minimal env (this machine only)",
    "scratch dir deleted by exact path; no worktree edits"
  ],
  "headSha": "c1bd42462ab36a8e21bc61afde350c1ddbd78050"
}
```
