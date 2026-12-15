# RP-619 design note v7 (§14 delta only): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v7, 468 lines. Scope is §14 only (lines 431-461), which takes precedence over §12 and §13. Line numbers below refer to v7.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- Earlier report: my v6 report (SHIP).

**Probes.** No repository file was changed, no `claude` ran, and no container was started. The Docker daemon is not running, and no image was pulled. No probe was needed: §14 changes host-side lifecycle rules, which are read from the text.

**Verdict: SHIP.** §14 reopens no security finding and adds no security blocker.

- `runner.lock`, the env-files and the record files all live in `<state>` (mode 0700), and no part of `<state>` outside the per-phase subdirectories is mounted into any container. So the session cannot create, delete or forge the lock, and the lock-reclaim logic is not session-reachable.
- Removing record-less objects is restricted to this state's own `rig.state` label, under the lock.
- What remains is one reclaim race between two operator-started runners, and some wording. Both are advisories.

## Does §14 reopen a closed item?

| Earlier finding or advisory                              | §14 change                                                                                                                                                            | Result                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v6 A1, a reconcile-time import failure wedges the runner | Line 459: a failed import maps to `retained-with-bundle`, reason `bundle-invalid`, with the raw bundle archived as hostile input; only a failed isolation proof stops | **Closed.**                                                                                                                                                                                                                                                                     |
| v6 A2, the sweep for objects with no record              | Line 442: they are removed and the removal is recorded                                                                                                                | **Closed**, with A2 below.                                                                                                                                                                                                                                                      |
| v6 A3, token wording                                     | Line 461                                                                                                                                                              | **Closed.**                                                                                                                                                                                                                                                                     |
| v6 A4, stale env-files and a non-following delete        | Lines 444-445                                                                                                                                                         | **Closed.**                                                                                                                                                                                                                                                                     |
| v5 A2 and §13.2, never kill a live session               | Lines 439-441: the lock replaces the per-record liveness check across starts                                                                                          | **Holds when the lock is exclusive.** It can be broken by the reclaim race in A1, an availability issue that needs two operator starts at once.                                                                                                                                 |
| Bundle import rules, isolation proof                     | Lines 446 and 457-458: more release points run the same `bundleBeforeRelease`; `p2b.done` prevents re-runs                                                            | **Unchanged and still closed.**                                                                                                                                                                                                                                                 |
| Push integrity                                           | Line 460: a local session branch `runner/<item>-<token8>` at the base                                                                                                 | **Unaffected.** The import still accepts exactly one ref (`HEAD` or `refs/heads/*`). The runner pushes only its own built commit. The local branch is created on the host **before** the session writes the clone, so it is not a host git call in a session-written directory. |

## Blockers

None.

## Advisories

- **A1. The stale-lock reclaim races (line 440).** If reclaiming means "see ESRCH, unlink, then `O_EXCL` create", two runners starting together after a crash can both see the dead pid:
  - A unlinks and creates its lock.
  - B, acting on its own earlier ESRCH, unlinks **A's fresh lock** and creates its own.
  - Both then run on one state. B's sweep (line 441, "every labelled object belongs to a run that is dead") would remove A's live containers and bundle A's in-flight clone.

  No credential is exposed, and the push gates still hold, but the never-kill-a-live-session property is lost. The fix:
  - reclaim by atomically renaming the stale lock to a unique name, re-reading the renamed file and checking that its pid and nonce are the ones judged dead, then `O_EXCL` creating;
  - and after acquiring, re-read the lock and require your own nonce.
  - Also treat `EPERM` from the liveness check as _alive_, never as reclaimable.

- **A2. Bundle before deleting record-less objects (line 442).** "Removes it too … nothing leaks" holds for credentials and containers. But a record-less container may mount a `<state>/<token>/clone/` that then sits un-bundled on disk as hostile data with no owner. Extend the bundle-before-release rule:
  - before removing a record-less object, run P2b on the clone it mounts;
  - archive the result as hostile input, or record that no clone existed;
  - delete record-less `<state>/<token>/` trees with the same non-following delete;
  - make sure the record is written **before** any container is created, so record-less objects can only come from a bug.
- **A3. Bound what gets archived (line 459).** "The raw bundle archived as hostile input" must respect the §2.3 size bound. An import failure caused by a size overrun should record the failure without copying an over-bound file, or a hostile clone can fill the disk through the archive.
- **A4. `p2b.head` is the session's own claim (line 458).** It is a value P2b printed from a session-written repository. Use it only as metadata, never as evidence that work was imported or as a gate input; the quarantine ref in the mirror is the authority.

```json
{
  "gate": "security-scanner",
  "verdict": "SHIP",
  "blockers": [],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 440,
      "note": "A stale-lock reclaim done as ESRCH, unlink, O_EXCL create lets two concurrent starts both acquire: B unlinks A's fresh lock, and B's sweep then removes A's live containers. Reclaim by atomic rename of the stale file plus a pid/nonce re-check, re-read your own nonce after acquiring, and treat EPERM as alive."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 442,
      "note": "Before removing a record-less object, bundle the clone it mounts (or record that none existed) and delete record-less <state>/<token>/ trees with the non-following delete; write the record before any container is created."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 459,
      "note": "Archiving the raw bundle on bundle-invalid must respect the §2.3 size bound; on a size overrun record the failure without copying, or a hostile clone fills the disk through the archive."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 458,
      "note": "p2b.head is printed by P2b from a session-written repo: metadata only, never evidence or a gate input; the mirror's quarantine ref is the authority."
    }
  ],
  "evidence": [
    "Read v7 §14 (lines 431-461) only, against the v1-v6 closures.",
    "runner.lock, the secret env-files and the records live in <state> (0700), and only per-phase subdirectories are mounted (§1.3, §13.4), so neither the lock nor the reclaim logic is session-reachable.",
    "No probe needed: §14 changes host-side lifecycle only. The Docker daemon is not running: no container started, no image pulled; no real claude session; no repository file changed."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
