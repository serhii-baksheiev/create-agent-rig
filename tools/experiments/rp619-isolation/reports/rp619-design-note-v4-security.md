# RP-619 design note v4 (one proven container per phase, runner push): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v4, 301 lines. Line numbers below refer to v4.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- Earlier reports: my v1 to v3 reports in the same folder.

**Probes.** No repository file was changed, no `claude` ran, and no container was started (the Docker daemon is not running on this host). No image was pulled. Two git probes ran, each in its own `mktemp -d`, with `GIT_CONFIG_GLOBAL=/dev/null`, each removed by exact path.

**Verdict: HOLD, with one new blocker.**

- Both v3 blockers are closed.
- No channel gives the session the runner's GitHub, Jira or SSH credentials.
- But v4's clones are local-path clones of the runner mirror. Those **hardlink the mirror's pack files**, and v4 mounts them read-write into P2 and P3. Session code can therefore write the bytes the host gates read (B1).

## v3 blockers: closed or not

| v3 id                                                                               | Status     | Evidence in v4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rp619-note-v3\|unbacked-protection-claim\|token-guarantee-check-not-performed`     | **Closed** | Closure rests on the setup-token constraint (line 78; authentication › "Generate a long-lived token": such a token "can't … fetch claude.ai connectors") plus `api.anthropic.com`-only egress (line 64). That is the alternative fix v3 offered. Lines 79-81 add an init-only probe without the disable settings; a non-empty `mcp_servers` means `isolation-unproven`. It is a tripwire, not the proof; see A1.                                                                                        |
| `rp619-note-v3\|unbacked-protection-claim\|network-proof-can-pass-with-open-egress` | **Closed** | Line 63-64: `--internal` phase networks. Line 75: a dual-homed, inspected proxy. Line 91: `docker network inspect` with `Internal: true` and exactly the two attachments. Line 96: direct IP-literal, gateway and host-listener probes, with outside controls. Line 97: a DNS probe with an outside control. Line 98: denied and allowed checks through the proxy. Line 250, N2b: a non-internal network as a negative case, which gives the direct-egress probe a real positive control at acceptance. |

## Blockers

### B1. Local clones hardlink the mirror's packs into session-writable mounts, so the session can write the bytes the host gates read (lines 63-66, 105, 112, 124-131, 212)

v4 creates `p1/`, `clone/` and `check/` as "a mirror clone" (lines 63-66; line 212: `git clone` from the mirror) and mounts them read-write into P1, P2 and P3. git(1) `clone --local` is the default for a local path: it hardlinks `objects/` files on the same filesystem, and all of these sit under `<state>`.

**Probe, git 2.47.1, on this host's filesystem:**

1. Built a bare mirror, ran `git gc`, then made a local-path clone. All four pack files (`.pack`, `.idx`, `.rev`, `.bitmap`) had the **same inode** in the mirror and the clone, with `links=2`.
2. Wrote through the **clone's** path, as P2 or P3 session code could: `chmod u+w` and one flipped byte.
3. Back in the mirror, `git show <base>:.claude/hooks/dod-checks.json` failed with `packed object … is corrupt`, and the mirror's `git fsck` exited 4.

**Consequences:**

- The mirror is not runner-owned in the sense lines 105 and 112 rely on: "runner-owned", "never runs git in a directory the session wrote". The host's mirror-local git parses pack and idx bytes the session edited, with no fsck on that path.
- A session that rewrites pack and idx consistently can do worse than corrupt. Git does not re-hash objects read from a pack, so a crafted substitution can change what the mirror returns:
  - **The DoD list.** `show <base>:…dod-checks.json` (line 130) can return a list of the session's choosing, which P3 then runs, so P3 can be made green.
  - **The scope gate.** A tampered base tree can make `git diff --raw <base> <head>` (line 126) hide an out-of-scope path. The built commit uses the genuine `head^{tree}` from the newly fetched bundle pack, so the hidden change is pushed.
  - Both effects persist into every later attempt.
- I did not build that controlled substitution. Writing through a Docker Desktop bind mount reaches the same host inode, but I did not run that here.
- What still holds: origin re-hashes received objects, so pushed objects stay content-addressed. No runner credential is exposed.

**Smallest fix:**

- Make every clone that lands in a mounted directory a non-sharing clone: `git clone --no-local` (or a `file://` URL), or `--no-hardlinks`.
- Assert link count 1 on the mirror's object files before the gates read them.
- A test: a write through the clone path must leave the mirror's `show` and `fsck` unchanged.
- This also closes the cross-attempt read of held objects (A10).

## Advisories, by focus area

**§1.3, the init-only probe in the same P2 container**

- **A1. An empty list is weak evidence.** Line 80 rightly treats a non-empty `mcp_servers` as a refusal, but an empty list proves less than it seems:
  - (a) the account may simply have no connectors;
  - (b) the connector-fetch endpoint may itself be outside the proxy allow-list, so it is blocked for every token type.

  N2c (line 251) uses a _fake_ init, so it tests the parser, not the probe. State in the note that the property rests on the setup-token constraint (authentication › "Generate a long-lived token") plus `api.anthropic.com`-only egress, with the probe as a tripwire. Optionally, once at acceptance, run the probe with a connector-carrying login as a real positive control, if the owner accepts that.

- **A2. Kill the probe inside the container.** Killing the host `docker exec` client does not stop the process inside the container. "Kills the probe" (line 80) should kill the in-container process tree and confirm with `ps` via `docker exec` that nothing of it remains before the real session starts. Otherwise a `claude` without the disable settings, holding the token, can outlive its probe next to the session.
- **A3. Keep the token out of host argv.** Pass it as `docker exec -e CLAUDE_CODE_OAUTH_TOKEN` with the value in the docker CLI's own environment, or with `--env-file` on a 0600 file, never as `-e NAME=value`.

**§1.4, the network probe set and its outside controls**

- **A4. Make every probe target and control concrete.**
  - The gateway probe (line 96) names no port, and a closed port fails whether the gateway is reachable or not. Connect to the gateway on the host listener's port.
  - The host-listener control "reachable from the host" over loopback says little about container reachability. Bind the listener where containers _would_ reach it (the Docker Desktop host-gateway path), and rely on N2b as the inside probe's one-time real control.
- **A5. DNS through the proxy.** The direct DNS probe (line 97) cannot see a proxy that resolves a CONNECT target before applying its allow-list. That is a DNS exfiltration path through the dual-homed proxy. Require the proxy to match the allow-list on the requested name before any lookup, and record it as a §11 residual next to domain fronting. What can leave is clone content and the session's own token; no runner credential.
- **A6. Outside controls print no contents.** The host-path controls (line 93) read the real credential files on the host. They must print only booleans or byte counts, never contents, because the probe output is parsed and may be logged.

**§2.3, P2b bundling**

- **A7. Do not hang on a FIFO.** P2b's git runs with the session's planted `.git/config`, inside P2b, so `out-p2/` content is fully session-controlled. A FIFO named `attempt.bundle` makes the host `open(O_NOFOLLOW)` block for ever once P2b is gone, because no writer remains. Open with `O_NOFOLLOW | O_NONBLOCK`, then `fstat` for a regular file.
- **A8. Make P2b's git work on a read-only mount.** Add `-c safe.directory=/clone` and plain-path git invocations in P2b. A read-only clone written by another uid mapping can otherwise make `bundle create` fail. That fails closed (the attempt is held), so it is not a security issue.
- **A9. P2b's `HEAD` read is session-influenced.** The session can make `HEAD == base` and get `no-effect`, which releases the record and discards its work. It is harmless for the push, but say that `no-effect` is the session's own claim.

**§5, retained-with-bundle as hostile input**

- **A10. Held objects leak into every later clone; B1's fix covers this.** Probe, git 2.47.1: an object reachable only from `refs/quarantine/t1/head` in a bare mirror **was present** in a later `git clone <mirror>`. A local-path clone hardlinks the object store, as B1 shows. The object was **absent** with `git clone --no-local`.
  - v4 makes every P1, P2 and P3 clone from the shared mirror (lines 63-66), so a later session and its checks can read every held attempt's objects, including a `secret-in-diff` payload such as the encoded token.
  - The host gates still stop republication. This is a confidentiality gap between attempts, not a runner-credential path.
  - Fix: clone with `--no-local`, or `file://` URLs, or import each bundle into a per-attempt quarantine repository rather than the shared mirror.
- **A11. Name the remaining host-side touches.**
  - Retained bundles live in `<state>/<token>/` until hand-back, and only `<state>/archive/` is count-bounded (line 199). Bound the per-attempt copies too, or say they are bounded by the number of items.
  - Say where `check/` is checked out (line 66). A host `git clone` with checkout writes a session-authored tree with the host's git. It is inert with the empty global config and no filter drivers, but it is the remaining host touch of session content.
- **A12. Sweep path names as well as blob contents.** The token-value sweep (line 127) covers blob contents. Scope globs allow any filename, so a base64 token can travel as a path name in the runner-built tree. Clone content and the token already have the API egress residual (§11).

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 212,
      "id": "rp619-note-v4|injection-surface|local-clone-hardlinks-mirror-into-session-mounts",
      "rule": "injection surface",
      "note": "p1/, clone/ and check/ are local-path clones of the mirror (lines 63-66, 212), mounted rw into P1-P3. Probe: the clone's .pack, .idx, .rev and .bitmap shared inodes with the mirror (links=2). A byte written via the clone path made the mirror's `git show <base>:.claude/hooks/dod-checks.json` fail as corrupt, and fsck exit 4. Crafted packs could steer the DoD list (line 130) and the base-side diff (line 126); origin still re-hashes pushed objects. Fix: --no-local / file:// / --no-hardlinks for every mounted clone, plus a link-count assertion."
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 80,
      "note": "Empty mcp_servers is weak evidence (no connectors on the account, or the endpoint blocked by the proxy), and N2c tests only a fake init. State that the property rests on setup-token plus API-only egress, with the probe as a tripwire. Kill the probe's in-container process tree (killing docker exec does not) and confirm via ps before the session. Pass the token via the docker CLI env or --env-file, never -e NAME=value."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 96,
      "note": "Give the gateway probe the host-listener port; bind the listener where containers would reach it; N2b is the inside probe's real positive control. The proxy must match its allow-list before DNS resolution (a DNS exfil residual otherwise). Outside credential-path controls print booleans or byte counts only."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 118,
      "note": "out-p2 is fully session-controlled (planted .git/config runs inside P2b): open with O_NOFOLLOW|O_NONBLOCK so a FIFO cannot hang the runner; add safe.directory for the read-only clone; note that no-effect (HEAD == base) is the session's own claim."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 63,
      "note": "Probe: a local-path clone of the mirror contained an object reachable only from refs/quarantine (absent with --no-local). Every later P1/P2/P3 clone can read held attempts' objects, including secret-in-diff payloads. Closed by the B1 fix (--no-local or file://), or quarantine per attempt."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 127,
      "note": "Extend the token-value sweep to path names in the built tree. Bound per-attempt retained bundles, not only the archive. State where check/ is checked out (the last host touch of session content)."
    }
  ],
  "evidence": [
    "Read v4 (301 lines). v3 B1 is closed by setup-token (line 78) plus API-only egress (line 64), with the init probe (lines 79-81) as a tripwire; v3 B2 by lines 63-64, 75, 91, 96-98 and 250.",
    "git 2.47.1 probe (one mktemp -d, removed by exact path): a blob reachable only from refs/quarantine/t1/head in a bare mirror was present after `git clone <mirror>` and absent after `git clone --no-local <mirror>`.",
    "git 2.47.1 probe (second mktemp -d, removed by exact path): after git gc, a local-path clone shared all four pack-file inodes with the mirror (links=2); one byte written via the clone path made the mirror's show of base:dod-checks.json fail as a corrupt packed object, and mirror fsck exit 4.",
    "The Docker daemon is not running: no container started, no image pulled; bind-mount write-through to the shared inode is unmeasured under Docker. No real claude session; no repository file changed."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
