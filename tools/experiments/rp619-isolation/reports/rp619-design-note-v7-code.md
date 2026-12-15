# RP-619 design note v7 (§14 amendments): code-reviewer, round 7

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v7 (468 lines). §14 (v7:431-461) takes precedence over §12 and §13. Line numbers below as `v7:N`.

**Code:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies). Read for this round:

- `runner.mjs`: `handBack` 77-124, the check-run spawn 931-950, `reconcileRunner` 513-592, and `runCli` 1120-1218.
- `attempts.mjs` `reconcile` 321-350.
- Tests: `runner-attempts.test.ts` 78, 114 and 214; `runner-cli-reconcile.test.ts` 955.
- RP-619 c25598 (local copy) and design v2 b (RP-612 c25502, local copy).

**Grep results:**

- `held-runner`, `runner.lock` and any start-time refusal of a second runner: **none** in the code, the contract or the loop skill.
- `reconciliation-hold` appears only as an `endRun` stop reason (`runner.mjs:1159`).

**Evidence limits:** owner comments other than the local copies were not read. Nothing was run.

## 1. The v6 blockers, by id

| v6 id                                                                                                                 | Status                            | Basis                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note-v6\|item6\|SIGINT leaves the P2 model session running until the next start`                              | **Closed**                        | v7:451-453: on SIGINT the runner runs `docker kill` and `docker rm -f` on this attempt's containers and proxy, removes its networks, writes `interrupted` and exits. The orphan residual is withdrawn except for a hard crash. Advisory A1 covers other termination signals. |
| `design-note-v6\|item6\|proven-dead rule sees only the P2 check-run pid; later phases of a live attempt read as dead` | **Closed for concurrent runners** | v7:437-447 gives each checkout its own `<state>` with an `O_EXCL` `runner.lock`, held across every phase. The sweep and `bundleBeforeRelease` run only under the lock, so no live runner shares the state. The new contradictions this creates are V7-1 and V7-2.            |

## 2. Blocking findings

### V7-1. The lock is presented as keeping today's rule, but nothing refuses a second runner today; its effect on the `hand-back` CLI is not stated (checklist item 6: c25532 hand-back CLI; design v2 b)

**v7:439 claims current behaviour that does not exist.** It says "A second runner on the same checkout is refused today too; this keeps that rule." The code at 47e1b056 has no runner-level lock or start refusal:

- `runCli` reconciles only when attempt records exist.
- It ends with `reconciliation-hold` only if a record cannot be reconciled, for example a live registered check-run (`runner.mjs:1140-1162`; `attempts.mjs:343-344`).
- Otherwise the second runner selects and dispatches.
- Concurrency between runners is handled per item. Design v2 b says "Two runners on one clone: exactly one creates the file (acceptance 3)", pinned by `runner-attempts.test.ts:78` › "two concurrent acquirers for the same item: exactly one reports ok:true …".

The lock is a stricter, new rule, which may be the right choice. It has to be recorded as a change, and its relation to acceptance 3 stated.

**The lock reaches the `hand-back` command.** §14.3 (v7:457) makes the store call `bundleBeforeRelease` from `handBack`. v7:441 allows `bundleBeforeRelease` to run "**only while this runner holds the lock**". The `hand-back <item>` command (c25532) is a separate `runner.mjs` process. Under v7 it must either take the lock, and be refused while a runner loop is working on another item, or run `bundleBeforeRelease` without the lock, against v7:441.

Today hand-back runs while a loop is live: the PR's own retention design keeps completed items "awaiting owner hand-back while dispatching the next eligible item" (`runner-round2-recovery.test.ts:476`). The same question applies to `runner.mjs status` (§12.5), and the note answers neither.

### V7-2. "Across runner starts, the lock decides" replaces two agreed start-time holds without recording either amendment (checklist item 6: design v2 b, c25598; pinned tests)

v7:446-447 treats a record that crashed before `register` as `interrupted`. It also lets the lock, not `attempts.reconcile`, decide liveness at start. That retires two holds the item agreed and the tests pin:

- **The registration gap.** Design v2 b: "check-run registers no identity before it spawns, so the runner appends {checkRunPid, startTime} right after. **A gap between the two means HOLD.**" Pinned by `runner-attempts.test.ts:114` › "effect-started with no registration reconciles to HOLD even when the pid reports dead" and `runner-cli-reconcile.test.ts:955` › "holds an unregistered native attempt before selecting an eligible runner-owned item or creating a new terminal".
- **A surviving check-run.** c25598 records the agreed G16 behaviour: "while old check-run is alive, recovery correctly HOLDs without dispatch". It is implemented at `attempts.mjs:343-344`.

The lock's holder pid is the **runner**. Check-run is spawned without `detached` and is never killed when the runner dies (`runner.mjs:931-950`), so it can outlive a hard crash. A reclaimed lock therefore does not show that no process from that attempt is alive.

Under §14.1 the next start removes the labelled containers, which does end the in-container session. It then proceeds while the old host check-run, and its `docker exec` client, may still be alive and writing to the attempt journal.

Changing these holds may be right once the containers are confirmed removed. The note must still:

- record the amendment to design v2 b and to the c25598 behaviour;
- name the pinned tests that change;
- state what happens to a surviving registered check-run, for example: kill it by its recorded pid, or hold until it is dead.

## 3. Advisories

- **A1. Other termination signals.** SIGTERM and SIGHUP (a closed terminal, a launchd stop) are not covered by §14.2 and leave the orphan residual. Handle them like SIGINT, or name them in the residual.
- **A2. Reclaiming a stale lock.** If two starting runners both see a dead holder, both may reclaim. Reclaim must be atomic (`link`/`rename`) and must re-check the nonce. Compare the recorded start time against the live process to guard against pid reuse after a reboot.
- **A3. Removing objects with no record.** v7:442 removes labelled objects with no matching record and records that it did. Write the record before removing, so a crash mid-sweep leaves evidence.
- **A4. The lock's limit under the evidence rule.** The PID-namespace limit "is stated in the code" (v7:440). Under `invariants.md` "State the limits — and test them", it also needs a test pointer.

## Verdict

HOLD.

- V6-1 is closed. V6-2 is closed for concurrent runners.
- §14 introduces two blockers:
  - V7-1: the lock is described as today's rule, which it is not, and its effect on the `hand-back` CLI and `status` is undefined;
  - V7-2: replacing the start-time holds (the registration gap, a surviving check-run) amends design v2 b and c25598, and pinned tests, without saying so.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 439,
      "id": "design-note-v7|item6|runner lock claimed as today's rule; hand-back/status under the lock unspecified",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 b acceptance 3; c25532 hand-back CLI)",
      "note": "no runner-level lock or start refusal exists at 47e1b056: runCli reconciles only when records exist and otherwise dispatches (runner.mjs:1140-1162), and runner concurrency is per item (design v2 b; runner-attempts.test.ts:78); the lock is a new rule, not 'refused today too'; §14.3 has handBack call bundleBeforeRelease, which v7:441 allows only under the runner lock, so the separate hand-back CLI is either refused while a loop runs (today it runs alongside, runner-round2-recovery.test.ts:476) or bypasses the lock; status (§12.5) likewise unstated"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 446,
      "id": "design-note-v7|item6|lock replaces agreed start-time holds (registration gap, surviving check-run) without recording amendments",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 b 'a gap between the two means HOLD'; c25598 G16 hold; pinned tests)",
      "note": "v7:446-447 treats an unregistered record as interrupted and lets the lock decide liveness at start, retiring the holds pinned by runner-attempts.test.ts:114 and runner-cli-reconcile.test.ts:955 and implemented at attempts.mjs:343-344 (c25598: 'while old check-run is alive, recovery correctly HOLDs without dispatch'); the lock pid is the runner's, while check-run is spawned non-detached and survives a hard crash (runner.mjs:931-950), so a reclaimed lock does not prove the attempt's host processes dead; record the amendment, name the changed tests, and state the handling of a surviving registered check-run"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 451,
      "note": "SIGTERM/SIGHUP are not covered by §14.2 and leave the orphan residual; treat them like SIGINT or name them in the residual"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 440,
      "note": "stale-lock reclaim must be atomic (link/rename) and re-check the nonce; compare the recorded start time to guard against pid reuse"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 442,
      "note": "for objects with no matching record, write the record before removing, so a crash mid-sweep leaves evidence"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 440,
      "note": "the PID-namespace limit 'stated in the code' also needs a test pointer (invariants.md, 'State the limits — and test them')"
    }
  ],
  "evidence": [
    "design note v7 read: §14 (v7:431-461) in full; earlier sections as in round 6",
    "code at 47e1b056 (template copies): runner.mjs 77-124/513-592/931-950/1120-1218, attempts.mjs 321-350; tests runner-attempts.test.ts:78/114/214, runner-cli-reconcile.test.ts:955, runner-round2-recovery.test.ts:476",
    "grep for held-runner/runner.lock/start refusal across scripts, command-contract and loop SKILL: none; reconciliation-hold only as an endRun stop reason (runner.mjs:1159)",
    "design v2 b and c25598 from local copies; other owner comments NOT read; nothing run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
