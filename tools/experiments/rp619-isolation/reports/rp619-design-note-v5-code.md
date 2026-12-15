# RP-619 design note v5 (§12 amendments): code-reviewer, round 5

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v5 (375 lines). §12 starts at line 298 and takes precedence over §1-§11. Line numbers below as `v5:N`. §12.x item numbers follow the note.

**Code:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies). Read for this round:

- `runner.mjs`:
  - the no-receipt hold, 360-365;
  - the interrupted and ownership retention branch, 390-430;
  - `reconcileRunner`, 540-592;
  - `planBindingMatches`, 740-754;
- `attempts.mjs` `reconcile`, 321-350, and `reconcileTerminal`, 265-286;
- `stop-class.mjs`.

**Evidence limits:** these are unchanged. The owner comments were not read, and Docker, git and GitHub behaviour is reasoned from the documented commands, not run.

## 1. The v4 blockers, by id

| v4 id                                                                                               | Status                                                  | Basis                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note-v4\|item6\|always-P2b bypassed on crash recovery and unsafe on the stop class`         | **Refuted (narrowed)**                                  | Closed: §12.2 bundles a record with no terminal after a crash, and skips P2b when the P2 container cannot be removed. Still open: every record that already **has** a terminal, the stop class and SIGINT among them, still bypasses P2b (V5-1). The new container sweep also removes live attempts (V5-2). |
| `design-note-v4\|item6\|found-reaped misstated as stopping the runner`                              | **Closed for `found-reaped`; same class, new instance** | §12.3 now maps `found-reaped` to "hold the item, continue". The new `no-report` row repeats the "as today" misstatement (V5-3).                                                                                                                                                                             |
| `design-note-v4\|item6\|plan-md scope key claimed to match planBindingMatches, which is positional` | **Closed**                                              | §12.4 keys the scope by positional id and exact line text, withdraws the claim that a scope survives a line move, and fails closed to `no-scope`. One residual detail is advisory A1.                                                                                                                       |

## 2. Blocking findings

### V5-1. §12.2 bundles only records **without** a terminal. The stop class and SIGINT both leave a terminal, so their commits are still never bundled (checklist item 6: D-H; "never orphaned", v5:176)

§12.2 step 2 (v5:315-317) runs P2b only "for a record with no terminal". The two paths §12.2 hands to that step do not produce such a record.

**The stop class (step 3, v5:318).** "The record keeps its terminal … the next start handles it through step 1."

- Step 1 only removes containers.
- At the next start, `reconcileRunner` takes the record's terminal branch: it is neither `completed` nor `retained-with-bundle`, so it goes to `clearRecordedUnattended` and then `reconcileTerminal`. That releases every terminal that is not retained (`runner.mjs:540-570`; `attempts.mjs:284-285`). No P2b runs.

**SIGINT (step 4, v5:319).** "P2b is deferred to the next start's reconcile (steps 1–2)." In `runAttempt`, an interrupt always writes a terminal (`{ outcome: 'interrupted' }`):

- With a clean survivor receipt (`cleanInterruptedReceipt`, `runner.mjs:392-394`), the same run clears the flag, projects the terminal and calls `reconcileTerminal`, which **releases the record before the runner exits**. The next start has nothing to bundle.
- Without a clean receipt, `retainTerminal` keeps a record that has a terminal, so step 2 does not apply. It is then released through the terminal branch as above.

In both cases the commits in `<state>/<token>/clone` are orphaned, and the `runner-owned` item is dispatched again. The note needs to say which records with a terminal step 2 also covers. It also needs to say that a pending P2b keeps the record from being released during the run.

### V5-2. §12.2 step 1 force-removes **every** `rig.attempt=*` container, including a live attempt that another runner owns (checklist item 6: design v2 b, acceptance 3)

Step 1 (v5:312-314) runs `docker rm -f` on every labelled container at runner start, **before** the records are reconciled.

Design v2 b requires two runners on one clone to be safe: "exactly one creates the file (acceptance 3)". Today a second runner's start leaves a live attempt alone. `attempts.reconcile` returns `hold` while the registered check-run is alive (`attempts.mjs:343-344`), and `reconcileRunner` then returns `stop: true` (`runner.mjs:572-573`) without touching anything.

Under step 1, the second runner kills the first runner's P2 session. The first runner's later cleanup and P2b then act on a container that is already gone. The label is not scoped to this checkout or state directory either, so a runner in another clone on the same machine has its sessions killed as well. Two clones on one machine are a declared limit, not a licence to kill.

Removal must be limited to containers whose attempt record is proven dead: a dead `checkRunPid`, scoped by a label that names this state directory.

### V5-3. The §12.3 `no-report` row says "stop the runner, as today". `stop-class.mjs` makes it a hold that continues, and a missing check-result is a different hold (checklist item 6: design v2 f stop classes)

- `stop-class.mjs:31-32` returns `{ class: 'no-report', action: 'hold-item' }`. In `runAttempt`'s stop expression (`runner.mjs:424-430`), a hold whose reason equals its class, with a non-`stop-runner` action, does **not** stop. So `no-report` continues today. Design v2 f describes it as "recorded as no-report", pinned by › "a normal exit with no report is no-report and is journaled, not silently clean".
- §12.3 also defines "a missing or unreadable check-result for P2 is `no-report`" (v5:333). Today a missing result (`checkResult === null`) never reaches `no-report` in the CLI. It becomes `detached-liveness-unknown`, a hold that stops the runner (`runner.mjs:360-365`), and every later start then stops at `runner.mjs:542`.

Making `no-report` stop the runner may be the right choice, but it is a change, not "as today". The table should say so, or match the code.

## 3. Advisories

- **A1. The plan-md key needs both numbers.** `planBindingMatches` compares raw text **and** `line`, the file line index (`runner.mjs:753`), not only the positional id. A blank line or heading above the item changes `line` but not `id`. §12.4's pair (positional id, line text) therefore differs from the pair `planBindingMatches` checks. Key it by all three values, or do not call it "the same pair". Also, `planBindingMatches` takes a `record` with `baseSha`, which an unclaimed item does not have, so it cannot itself "do the lookup" at selection time.
- **A2. How `<built>` reaches `check/`.** A `git clone --no-local` of the mirror fetches only advertised refs. §12.1 keeps quarantine refs unreachable, so say through which ref `<built>` reaches `check/`.
- **A3. Container-wide token.** A token supplied through `--env-file` on `docker create` reaches every process in the P2 container, including the probe script and `pnpm install`, not only the `claude` exec (v4:78). Specify `docker exec --env-file`, or accept the container-wide scope.
- **A4. Reconcile now needs Docker.** §12.2 makes runner start depend on Docker, a proof and P2b. State the outcome when Docker is absent at reconcile time: stop, with the record kept.

## Verdict

HOLD.

- Of the v4 ids, one is closed (V4-3), one is closed for its original instance with a new instance of the same class (V4-2), and one is refuted in its narrowed form (V4-1).
- §12 introduces three blockers:
  - V5-1: records that carry a terminal (stop class, SIGINT) still bypass P2b, and a clean interrupt releases the record during the run;
  - V5-2: the start-time sweep force-removes live containers owned by another runner;
  - V5-3: the `no-report` row is misstated as "as today".

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 315,
      "id": "design-note-v5|item6|P2b at reconcile covers only terminal-less records; stop-class and SIGINT records carry terminals",
      "rule": "checklist item 6 — contradicts the item it claims to implement (D-H 'never orphaned')",
      "note": "step 2 bundles only a record with no terminal; the stop class (step 3) keeps a terminal, which the next start's terminal branch releases (runner.mjs:540-570; attempts.mjs:284-285) with no P2b; SIGINT always writes an interrupted terminal: with a clean receipt the same run projects it and reconcileTerminal releases the record before exit (runner.mjs:392-394), and without one retainTerminal keeps a terminal record that step 2 skips; commits in <state>/<token>/clone are orphaned and the item is re-dispatched"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 312,
      "id": "design-note-v5|item6|start-time sweep force-removes live containers of another runner",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 b, acceptance 3: two runners on one clone)",
      "note": "step 1 runs docker rm -f on every rig.attempt=* container before record reconciliation; today a second runner leaves a live attempt alone (attempts.reconcile returns hold while checkRunPid is alive, attempts.mjs:343-344; reconcileRunner stops, runner.mjs:572-573); the label is not scoped to this checkout or state directory, so another clone's live sessions are killed too; limit removal to containers whose record is proven dead, scoped by a label naming this state directory"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 331,
      "id": "design-note-v5|item6|no-report row misstated as stopping the runner as today",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 f stop classes)",
      "note": "stop-class.mjs:31-32 returns no-report with action hold-item, and runAttempt's stop expression (runner.mjs:424-430) continues on it; a missing check-result (checkResult null) is not no-report in the CLI but detached-liveness-unknown, which stops (runner.mjs:360-365) and holds every later start (runner.mjs:542); 'stop the runner, as today' is a change, not today's behaviour"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 337,
      "note": "planBindingMatches compares raw and the file line index (runner.mjs:753), not only the positional id, and takes a record with baseSha that an unclaimed item lacks; key by all three values or do not call it 'the same pair'"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 302,
      "note": "git clone --no-local fetches only advertised refs and quarantine refs stay unreachable; say through which ref <built> reaches check/"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 347,
      "note": "--env-file on docker create puts the token in every process of the P2 container, not only the claude exec (v4:78); use docker exec --env-file or accept the container-wide scope"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 310,
      "note": "reconcile now needs Docker, a proof and P2b at runner start; state the outcome when Docker is absent then (stop, record kept)"
    }
  ],
  "evidence": [
    "design note v5 read: §12 (v5:298-375) in full, earlier sections as in round 4",
    "code at 47e1b056 (template copies): runner.mjs 360-365/390-430/540-592/740-754, attempts.mjs 265-286/321-350, stop-class.mjs 13-32",
    "owner comments NOT read: owner decisions taken as the note restates them",
    "Docker/git/GitHub behaviour reasoned from the documented commands, not run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
