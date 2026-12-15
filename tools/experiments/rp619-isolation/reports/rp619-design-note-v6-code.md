# RP-619 design note v6 (§13 amendments): code-reviewer, round 6

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v6 (434 lines). §13 (v6:372-427) takes precedence over §12. Line numbers below as `v6:N`.

**Code:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies). Read for this round:

- `runner.mjs`:
  - header 1-17;
  - `handBack` release, 121;
  - check-run registration, 323-336;
  - SIGINT handling, 349-370;
- `attempts.mjs`:
  - `reconcileTerminal` release, 284-285;
  - `release`, 297-300;
  - `reconcile`, 321-350;
- `stop-class.mjs`.

**Evidence limits:**

- The owner comments, including c25502 item f, are read only from the local copy used in round 1.
- Nothing was run.

## 1. The v5 blockers, by id

| v5 id                                                                                                                      | Status                 | Basis                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note-v5\|item6\|P2b at reconcile covers only terminal-less records; stop-class and SIGINT records carry terminals` | **Closed**             | §13.1 puts `bundleBeforeRelease` on the release path, so a record with a terminal is bundled before release. On SIGINT the record is no longer projected and released in the same run (v6:395). Naming detail: advisory A1.            |
| `design-note-v5\|item6\|start-time sweep force-removes live containers of another runner`                                  | **Refuted (narrowed)** | The sweep is now scoped by `rig.state`, and removal requires `attempts.reconcile` to prove the record dead (v6:399-403). That proof covers only the P2 check-run's pid, so a live attempt in a later phase still reads as dead (V6-2). |
| `design-note-v5\|item6\|no-report row misstated as stopping the runner as today`                                           | **Closed**             | v6:407-411: `no-report` holds the item and continues (`stop-class.mjs:31-32`). A missing check-result is `detached-liveness-unknown` and stops (`runner.mjs:360-365`).                                                                 |

## 2. Blocking findings

### V6-1. On SIGINT the P2 model session keeps running in its container until the next start (checklist item 6: design v2 f; decision 9)

- **What is agreed.** Design v2 f says: "A runner interrupt is an immediate kill with no report (RP-614), so the attempt is recorded as interrupted and HOLD." `runner.mjs:10` states the current contract: "SIGINT stops the owned check-run". It is pinned by `test/template/runner-interrupt.test.ts`. Today check-run kills its process group, which includes `claude-dispatch` and `claude`, so the session dies with the interrupt.
- **What v6 does.**
  - Under §1.3, check-run wraps a `docker exec`. Killing that client does not end the `claude` process inside the container.
  - v6:395 says: on SIGINT the run "writes the `interrupted` terminal and exits".
  - v6:427 accepts the result as a "stated residual": "An orphaned P2 and its proxy keep running until the next start's sweep … bounded by `--max-turns` and `--max-budget-usd`."
- **What follows.** After an operator stop, the model session keeps making API calls, editing `clone/` and spending budget for an unbounded time: until the operator happens to start the runner again. Nothing consumes its stream, so decision 9's "the runner compares usage with the ceiling after each attempt" cannot be applied to it.
- **What is needed.** The residual is honest for a crash (`kill -9`), but not for SIGINT. On SIGINT, `docker kill` of the attempt's containers is not "work after an operator stop"; it is the agreed immediate kill. Bundling can still be deferred.

### V6-2. The "proven dead" rule sees only the P2 check-run pid, so a live attempt in P2b, P3 or the push reads as dead (checklist item 6: design v2 b, acceptance 3; §13.2's own title)

- **The rule.** v6:401 removes an object "only if its attempt record is **proven dead** by … `attempts.reconcile`, where the check-run pid is dead". v6:402 concludes: "A second runner on the same state therefore never kills the first one's session."
- **The gap.** `attempts.reconcile` checks only `record.registration.checkRunPid` (`attempts.mjs:343-350`). `runAttempt` registers exactly one pid: that of the P2 check-run (`runner.mjs:323-336`). After P2 ends, that pid is dead while the attempt is still live: the runner goes on to P2b, import, verify, build, P3 checks and push, and none of those writes a terminal until the observer runs.
- **What a second runner then does.** If it starts on the same `<state>` during those phases, its sweep sees the P2 pid dead, removes the first runner's live P2b or P3 container and proxy, and treats the record as dead. The `interrupted` reconcile path at `runner.mjs:572-589` then runs `bundleBeforeRelease` on it, while the first runner can still push.
- **What is old and what is new.** The record-level race (reconciling a record mid-checks) already exists in today's code. §13.2 extends it to destroying containers and claims the opposite.
- **What is needed.** Liveness must cover the whole attempt: a runner-level lock on `<state>`, the runner's own pid in the record, or a registration per phase.

## 3. Advisories

- **A1. The release calls in the code.** v6:378 names "reconcileTerminal, reconcileRunner's terminal branch, and the in-run interrupt projection" as release points. The actual `release` calls are `reconcileTerminal` (`attempts.mjs:285`) and `handBack` (`runner.mjs:121`). `reconcileTerminal` is a store module; inject `bundleBeforeRelease` as a port rather than importing Docker into it. On hand-back, remove the session's `clone/`, which holds hostile content (§5), once its bundle is archived.
- **A2. Record that P2b has run.** Without a marker, a later release point runs P2b again on a `clone/` that still exists (v6:381).
- **A3. Labelled objects with no record.** A container can carry this `rig.state` label but have no record in this common dir: a crash between `release` and `rm`, or a `<state>` shared across checkouts. v6:401 never removes it, so it either leaks or stops every start. State which, and whether `<state>` is per checkout.
- **A4. A crash before registration.** A crash before `register`, for example during P1, leaves a record with no registration. `attempts.reconcile` returns `hold` forever (`attempts.mjs:335-340`), so that attempt's containers are never removed and every start stops. State the operator recovery.
- **A5. The token file after a crash.** The token env-file in `<state>/<token>/secret/` survives a crash (v6:424). Have the sweep delete it.
- **A6. The session clone has no branch.** `git init` plus `fetch refs/rig/base/<token>` (v6:419) creates no branch, but the prompt says "You are already working in the owned current branch <branch>" (`claude-dispatch.mjs:138`). State which branch the runner creates in the clone.

## Verdict

HOLD.

- V5-1 and V5-3 are closed. V5-2 is refuted in its narrowed form.
- §13 introduces two blockers:
  - V6-1: SIGINT leaves the model session running, against design v2 f's immediate kill and decision 9;
  - V6-2: the "proven dead" rule sees only the P2 check-run pid, so the sweep can destroy a live attempt's later phases.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 395,
      "id": "design-note-v6|item6|SIGINT leaves the P2 model session running until the next start",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 f 'a runner interrupt is an immediate kill', decision 9)",
      "note": "today SIGINT stops the owned check-run and its process group, including claude (runner.mjs:10; runner-interrupt.test.ts); under v6 check-run wraps docker exec, whose kill does not end the in-container claude, and v6:395/v6:427 exit and leave the orphaned P2 and proxy running as a 'stated residual'; after an operator stop the session keeps spending budget and editing clone/ until a later start, with no stream consumer for the decision-9 usage check; docker kill on SIGINT is the agreed kill, not work"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 401,
      "id": "design-note-v6|item6|proven-dead rule sees only the P2 check-run pid; later phases of a live attempt read as dead",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 b / acceptance 3; §13.2 'never touches live attempts')",
      "note": "attempts.reconcile checks only registration.checkRunPid (attempts.mjs:343-350), and runAttempt registers only the P2 check-run pid (runner.mjs:323-336); during P2b, import, P3 and push that pid is dead while the attempt is live, so a second runner's sweep removes the live P2b/P3 container and proxy and the interrupted reconcile path (runner.mjs:572-589) runs bundleBeforeRelease while the first runner may still push; the record-level race exists today, §13.2 extends it to container removal and claims the opposite; needs a state-level runner lock, the runner pid in the record, or a registration per phase"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 378,
      "note": "the actual release calls are reconcileTerminal (attempts.mjs:285) and handBack (runner.mjs:121); inject bundleBeforeRelease into the store module as a port; remove clone/ on hand-back once its bundle is archived"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 381,
      "note": "record that P2b has run, or a later release point re-runs it on a clone/ that still exists"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 400,
      "note": "a labelled object with no record in this common dir (crash between release and rm, or a shared <state>) is never removed; say whether it leaks or stops every start, and whether <state> is per checkout"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 401,
      "note": "a crash before register leaves a record that attempts.reconcile holds forever (attempts.mjs:335-340); its containers are never removed and every start stops; state the operator recovery"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 424,
      "note": "the token env-file survives a crash; have the sweep delete <state>/<token>/secret/"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 419,
      "note": "git init plus fetch of refs/rig/base/<token> creates no branch, while the prompt names an owned current branch (claude-dispatch.mjs:138); state which branch the clone gets"
    }
  ],
  "evidence": [
    "design note v6 read: §13 (v6:372-427) in full; §12 and earlier as in round 5",
    "code at 47e1b056 (template copies): runner.mjs 1-17/121/323-336/349-370/572-589, attempts.mjs 284-300/321-350, stop-class.mjs 31-32, claude-dispatch.mjs 138",
    "design v2 f read from the local RP-612 c25502 copy; owner comments otherwise NOT read",
    "Docker behaviour reasoned from the documented commands, not run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
