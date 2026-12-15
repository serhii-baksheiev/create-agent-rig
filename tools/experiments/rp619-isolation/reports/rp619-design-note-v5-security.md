# RP-619 design note v5 (§12 amendments): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v5, 375 lines. §12 (lines 298-370) takes precedence over the earlier sections. Line numbers below refer to v5.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- Earlier reports: my v1 to v4 reports in the same folder.

**Probes.** No repository file was changed, no `claude` ran, and no container was started (the Docker daemon is not running). No image was pulled.

- One git probe ran in a single `mktemp -d`, removed by exact path.
- Read-only: the installed `@anthropic-ai/claude-code@2.1.346` package layout.

**Verdict: SHIP.** v4 B1 is closed, and measured closed. §12 introduces no new blocker. The crash-recovery path and the init-probe kill each have wording to tighten (advisories below), but neither opens a credential or push-integrity channel.

## v4 blocker: closed or not

| v4 id                                                                                | Status               | Evidence                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rp619-note-v4\|injection-surface\|local-clone-hardlinks-mirror-into-session-mounts` | **Closed, measured** | §12.1 (lines 302-306): every mounted clone uses `git clone --no-local file://<state>/mirror.git`, with a link-count-1 assertion on `mirror.git/objects` and a write-through test. §12.5 (line 362): `check/` uses `--no-local --no-checkout`, with the checkout inside P3. Probe results below. |

Probe, git 2.47.1, run with the note's mirror-local environment and with `protocol.allow=never` plus `protocol.file.allow=always`:

1. A bare mirror after `git gc`, holding an extra object reachable only from `refs/quarantine/t1/head`.
2. Both clones succeeded: `--no-local file://` for the session clone, and `--no-local --no-checkout file://` for the check clone, which had 0 worktree files.
3. Shared inodes: none. The mirror's pack inodes and the clone's pack inodes differ, and `find mirror.git/objects -links +1` returns 0.
4. The quarantined blob is absent from both clones.
5. After flipping a byte in every pack file **through the clone's path**:
   - the mirror's `git show <base>:.claude/hooks/dod-checks.json` still returns `["pnpm test"]`;
   - the mirror's `git fsck` exits 0;
   - the mirror's pack bytes are unchanged (sha1 of the concatenated packs compared before and after).

## Blockers

None.

## Advisories

**§12.2, crash recovery and P2b on a leftover clone**

- **A1. Recovery P2b gets the same proof and import rules as a normal run (lines 315-317).**
  - Recovery P2b must be the same fresh, §1.4-proven, `--network none`, `clone/`-read-only container.
  - Its bundle must go through the same §2.3/§2.4 path: `O_NOFOLLOW|O_NONBLOCK` copy, `bundle verify`, a single ref, prerequisite equal to the record's base, `--no-tags`, `fetch.fsckObjects`.
  - If the proof fails during reconcile, the record should be kept unterminated and the runner should stop, not release it. As written, "runs P2b" does not say any of this, and the clone was session-written up to the crash.
- **A2. Pin the Docker context, and treat a failed listing as a stop (line 312).**
  - `docker` lists only the current context's containers. After a crash, a different `DOCKER_CONTEXT` or default context would list "no containers" while the old P2 still runs and mounts `clone/`. That breaks line 314's "never bundles a tree that a live container still mounts".
  - Record the context (or endpoint) in the attempt record, and pass it explicitly on every `docker` call. A failed or unparsable listing must count as `stop`, never as "none".
- **A3. Label and remove everything an attempt creates (line 312).** The proxy container and the `rig-<token>-*` networks should carry the attempt label and be removed in step 1. Between a crash and the next start, the old P2 session and its proxy keep running unsupervised. It is still isolated and bounded by `--max-budget-usd` and `--max-turns`, but it should not outlive the next start.

**§12.5, the init-probe kill**

- **A4. "No `claude` process" is the wrong check (line 346).** The image installs `@anthropic-ai/claude-code@2.1.346`, whose package `bin` on this host is `bin/claude.exe`, a native Mach-O executable. A name match on `claude` can miss it, and the probe's hooks (the base's `SessionStart` hooks load from the clone) can leave children under other names.
  - Start the probe so that its in-container PID is known, for example `sh -c 'echo $$; exec claude …'`, and kill that process group.
  - Then require the container's process list to be exactly the `sleep infinity` entrypoint, plus the `ps` exec itself, before the session starts.
- **A5. Keep the env file out of every mount (line 347).** The token's `--env-file` must sit in `<state>` **outside** every mounted subtree (`clone/`, `out-p2/`, `p1/`, `check/`, `store/`) and be deleted after the exec. Check also that the installed Docker CLI supports `docker exec --env-file`.

**§12.1 and §12.5, clone refs**

- **A6. Keep refs out of later clones.** `--no-local` copies everything reachable from `refs/heads` and `refs/tags`. Keep quarantine refs and the runner-built commit's ref outside `refs/heads` and `refs/tags`. For the check clone, fetch the exact built SHA, for example with `--single-branch` on a dedicated ref, or `init` plus `fetch <sha>`. Otherwise held or built content of other attempts flows into later clones again.

```json
{
  "gate": "security-scanner",
  "verdict": "SHIP",
  "blockers": [],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 315,
      "note": "Crash-recovery P2b on a leftover (session-written) clone must use the same §1.4-proven, --network none, read-only container and the same import rules (O_NOFOLLOW|O_NONBLOCK, verify, single ref, prerequisite == recorded base, fsckObjects). A failed proof during reconcile should keep the record and stop, not release it."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 312,
      "note": "docker lists only the current context: record the context in the attempt record and pass it on every call; a failed or unparsable listing is stop, never 'none'. Label and remove the proxy container and the rig-<token>-* networks too; an orphaned P2 and proxy run unsupervised until the next start."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 346,
      "note": "The npm package's bin is claude.exe (native), so a name match on 'claude' can miss it, and hooks can leave other children. Capture the probe's in-container PID, kill its process group, and require the process list to be only the sleep entrypoint plus the ps exec before the session starts."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 347,
      "note": "Keep the token env-file in <state> outside every mounted subtree, delete it after the exec, and confirm the Docker CLI supports `docker exec --env-file`."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 302,
      "note": "--no-local clones carry everything reachable from refs/heads and refs/tags: keep quarantine and built-commit refs outside them, and fetch the exact built SHA for check/, or held and built content of other attempts flows into later clones."
    }
  ],
  "evidence": [
    "Read v5 §12 (lines 298-370) against the v4 blocker.",
    "git 2.47.1 probe (one mktemp -d, removed by exact path): mirror after gc plus a refs/quarantine object; `clone --no-local file://` and `--no-local --no-checkout file://` both succeed under protocol.allow=never + file allowed; no shared inodes, 0 mirror objects with links > 1; the quarantined blob is absent from both clones; flipping bytes in every clone pack left the mirror's show of base:dod-checks.json intact, fsck exit 0, pack bytes unchanged.",
    "Installed @anthropic-ai/claude-code 2.1.346 package.json bin = bin/claude.exe (Mach-O arm64 on this host).",
    "The Docker daemon is not running: no container started, no image pulled; no real claude session; no repository file changed."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
