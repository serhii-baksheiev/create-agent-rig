# RP-619 design note v6 (§13 delta only): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v6, 434 lines. Scope is §13 only (lines 372-427), which takes precedence over §12. Line numbers below refer to v6.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- Earlier report: my v5 report (SHIP).

**Probes.** No repository file was changed, no `claude` ran, and no container was started (the Docker daemon is not running). No image was pulled.

- One git probe ran in a single `mktemp -d`, removed by exact path.
- Read-only: `docker --version` and `docker exec --help`.

**Verdict: SHIP.**

- §13 reopens nothing I closed in v1 to v5 and adds no security blocker.
- Two places deserve a tightening: a reconcile-time import failure now wedges the runner, and one sentence about the token overstates its reach. Both are advisories below.

## Does §13 reopen a closed item?

| Earlier closure                                    | §13 change                                                                                                                                                                                                                                                 | Result                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v4 B1, hardlinked mirror packs in session mounts   | §13.4 lines 418-422: `git init` plus `git fetch --no-tags file://<mirror> refs/rig/base/<token>` (or `built/<token>` for P3), and the §12.1 link-count assertion stays                                                                                     | **Still closed.** Probe, git 2.47.1: an init plus fetch of one explicit `refs/rig/base/tok1` from a gc'd mirror succeeded under `protocol.allow=never` with only `file` allowed. `HEAD` equals the base. The commit reachable only from `refs/quarantine/t1/head` is **absent**. The clone has 0 refs. The mirror has 0 objects with more than one link, and 0 inodes are shared. |
| v2 and v3, P2b and import rules                    | §13.1 lines 383-384: `bundleBeforeRelease` uses a §1.4-proven `--network none` container with `clone/` read-only, and the §2.4 import (`O_NOFOLLOW\|O_NONBLOCK`, verify, a single ref, prerequisite equal to the recorded base, `fsckObjects`)             | **Still closed.** This also covers v5 advisory A1 (recovery P2b gets the same proof and import rules).                                                                                                                                                                                                                                                                            |
| v5 advisories A2 and A3, Docker context and labels | §13.2 lines 399-403: `rig.state` and `rig.attempt` labels on every container, proxy and network; the context recorded and passed on every call; removal only when the record is proven dead; a failed or unparsable listing or an absent Docker means stop | **Adopted.** A second runner on the same state can no longer kill a live session (line 402).                                                                                                                                                                                                                                                                                      |
| v5 advisory A4, the init-probe kill                | §13.4 line 426: the in-container PID is captured, the process group killed, and the process list must be exactly the entrypoint plus `ps`                                                                                                                  | **Adopted.**                                                                                                                                                                                                                                                                                                                                                                      |
| v5 advisory A5, the token env-file                 | §13.4 lines 423-425: `docker exec --env-file` only, from the never-mounted `<state>/<token>/secret/`, deleted after the exec, with a CLI support check                                                                                                     | **Adopted.** The installed CLI here (Docker 20.10.20) lists `--env-file` under `docker exec --help`.                                                                                                                                                                                                                                                                              |

## Blockers

None.

## Advisories

- **A1. A reconcile-time import failure wedges the runner (line 388).** "The proof or the import fails → the record is kept, the runner stops." For the **import** half, that lets a hostile session block the runner permanently:
  - It can leave a clone whose bundle fails the import, for example an fsck-failing object, a size-bound overrun, or a planted `.git/config` that changes what P2b's `git` emits.
  - Every later start re-runs `bundleBeforeRelease` on the same record, fails, and stops again.
  - The normal path maps the same failure to `bundle-invalid` (retained, continue; §2.4).

  It is fail-closed and leaks nothing, so this is an advisory. The fix: keep **stop** for a failed _proof_, but map a failed _import_ to `retained-with-bundle`/`bundle-invalid`, archiving the raw bundle as hostile input, so the run can continue.

- **A2. Records the sweep cannot find (line 401).** Removal applies when "its attempt record is proven dead". Say what happens to an object carrying this `rig.state` label whose `rig.attempt` matches **no** record. The fail-closed reading is: stop and list it.
- **A3. "Out of every other process in the container" overstates it (line 423).**
  - The token is in the environment of the `claude` exec and therefore of all its children, including the session's Bash and the hooks.
  - Any process of the same uid in the container can read `/proc/<pid>/environ`.
  - That is accepted, because the token is the session's own credential. But the sentence should say "out of processes that are not part of the `claude` exec tree, and out of `docker inspect` of the container".
- **A4. Clean up after a crash and on release (lines 387, 424).**
  - A crash between the exec and its return leaves the env-file in `secret/`. `bundleBeforeRelease` or the sweep should delete stale `secret/` files.
  - "Removes `clone/`" should use a recursive delete that does not follow symlinks; Node's `fs.rm` does not follow them. A container that wrote that tree is confirmed gone at that point.

```json
{
  "gate": "security-scanner",
  "verdict": "SHIP",
  "blockers": [],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 388,
      "note": "A reconcile-time import failure keeps the record and stops, so a hostile session (fsck-failing object, size overrun, planted .git/config steering P2b) can wedge every later start. Keep stop for a failed proof; map a failed import to retained-with-bundle / bundle-invalid with the raw bundle archived as hostile input, as the normal path does."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 401,
      "note": "Define the sweep for an object with this rig.state label whose rig.attempt matches no record: stop and list, the fail-closed choice."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 423,
      "note": "The token is in the whole claude exec tree (session Bash, hooks) and readable via /proc/<pid>/environ by same-uid processes; reword 'out of every other process' to 'out of non-claude-exec processes and out of docker inspect'."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 424,
      "note": "Delete stale secret/ env-files in bundleBeforeRelease or the sweep after a crash; remove clone/ with a non-following recursive delete."
    }
  ],
  "evidence": [
    "Read v6 §13 (lines 372-427) only, against the v1-v5 closures.",
    "git 2.47.1 probe (one mktemp -d, removed by exact path): git init + fetch --no-tags file://<mirror> refs/rig/base/tok1 under protocol.allow=never with file allowed; HEAD == base; the commit reachable only from refs/quarantine/t1/head is absent; the clone has 0 refs; 0 mirror objects with links > 1; 0 shared inodes.",
    "Docker CLI 20.10.20: `docker exec --help` lists --env-file. The daemon is not running: no container started, no image pulled; no real claude session; no repository file changed."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
