# RP-619 design note v3 (Docker container per phase, runner push): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v3, 250 lines. Line numbers below refer to v3.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- Earlier reports: my v1 and v2 reports in the same folder.

**Probes.** No repository file was changed, no `claude` ran, and no container was started.

- The Docker daemon is not running on this host: `docker info` returns no server. So there was no `docker run` probe, and no image pull.
- Read-only host checks:
  - `host.docker.internal` resolution on the host: absent from `/etc/hosts`, and `dscacheutil` returns nothing;
  - `docker network create --help` and `docker run --help`;
  - `secrets.mjs` patterns.

**Verdict: HOLD, with two blockers.**

- The container boundary, the mirror-only git, the bundle import rules and the per-phase `docker inspect` close what v2 held.
- What remains:
  - the network half of the per-launch proof can pass while egress is open;
  - the note claims a credential verification that no step performs.

## v2 blockers: closed or not

| v2 id                                                                     | Status                                                             | Evidence in v3                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rp619-note-v2\|outbound-data\|claude-credential-type-unconstrained`      | **Closed in substance; one claim not backed**                      | Line 66 restricts the token to a `claude setup-token` token. authentication › "Generate a long-lived token" documents that such a token "can't … fetch claude.ai connectors". Line 59 passes it only to P2, and the P2 proxy allows only `api.anthropic.com`. But line 66 also says the §1.4 preflight checks `mcp_servers` with the disable setting removed. §1.4 has no such step; see B1. |
| `rp619-note-v2\|unbacked-protection-claim\|no-per-launch-isolation-proof` | **Closed for mounts, env, processes and writes; open for network** | Lines 72-86 cover each phase: a runner-run `docker inspect` exact match, a runner-authored probe inside, the same probe outside as a control, and `isolation-unproven` on any mismatch. The network probes can still pass vacuously; see B2.                                                                                                                                                 |

## Blockers

### B1. The credential "guarantee" points at a check that no step performs (line 66; §1.4 lines 72-86; line 250)

Line 66: _"The guarantee is that the preflight (§1.4) asserts `system/init.mcp_servers` is empty with the connector-disable setting removed, which proves the token carries no connectors."_

§1.4 never launches `claude`: its probe is runner-authored and model-free (line 75). The only `system/init` check (line 86) reads the **real** session, which runs **with** the disable setting (line 67), so it cannot tell a setup-token from a full login token. Line 250 lists this same property as unproven.

Why it matters:

- The runner does not inspect the token (line 66). An operator who pastes a `/login` access token into `isolation.claudeTokenFile` gets a session whose credential carries connectors, and the operator's account has an Atlassian (Jira) connector.
- The stated mechanism would not notice. Line 25's "enforced by mechanism and tested, not declared" is not met for this sentence.

**Smallest fix**, one of:

- add a §1.4 step for P2: a runner-launched `claude -p` in the proven P2 container with `--settings` that omit the connector-disable keys, `--tools ""` and `--max-turns 1`. The runner reads only `system/init`, requires `mcp_servers` to be empty, then kills it;
- or delete the "guarantee" sentence and rest the property on the documented token type plus the `api.anthropic.com`-only egress, saying so.

### B2. The network half of the isolation proof can pass while egress is open (lines 58-59, 64, 79, 83; §10 line 247)

- **The routing mechanism is unspecified.** Line 64 says the phase containers "have no default route except the proxy" on "a user-defined network". A plain user-defined bridge network has NAT egress to the internet and the host. Only `docker network create --internal` ("Restrict external access to the network", per the CLI help) removes it, with the proxy attached to both that network and an external one. v3 does not say `--internal`, so P1 and P2 can have direct egress, and the proxy is just an env-var suggestion the session can ignore (`curl --noproxy '*'`).
- **The probes do not discriminate.**
  - "A TCP connect to a denied host" (line 79) does not say _direct_ versus _through the proxy_. A connect through the proxy is denied even when direct egress is open, so that probe passes with the hole present.
  - For `host.docker.internal`, the outside positive control required by line 83 ("denied hosts reachable") cannot succeed: the name does not resolve on this macOS host, as measured. Either the proof always fails, or an implementer drops that control and the inside "fail" becomes vacuous.
  - No port is named. A connect to a closed port fails whether or not the host is reachable.
- **DNS is not probed.** Docker's embedded resolver may forward external names, which is an exfiltration channel. §10 line 247 already lists DNS and IP-literal bypass as unproven, but §1.4 has no probe that would show it.

**Smallest fix:**

- Specify `--internal` for the phase network and a dual-homed proxy, and include the network's `Internal: true` and the proxy container's own spec in the `docker inspect` comparison.
- Make the probes discriminating:
  - a _direct_ IP-literal TCP connect to a runner-run listener outside, using the same listener for the outside control;
  - a connect to the Docker gateway and to `host.docker.internal` on the port of a runner-started host listener, whose outside control connects to that listener on `127.0.0.1`;
  - an external-name DNS lookup that must fail inside, with the outside control resolving it;
  - a proxy CONNECT to a non-allowed name that must be refused.

## Advisories, by focus area

**§1.3/§1.4, the proxy and the probe set**

- **A1. Inspect more fields.** Line 74 does not include `PidMode`, `IpcMode`, `UTSMode`, `Devices`, `VolumesFrom`, `SecurityOpt` (an `unconfined` seccomp or AppArmor setting), `Tmpfs` and the env _names_. Compare the whole `HostConfig` against an allowlist and refuse any unknown non-default field.
- **A2. Prove the container that runs the phase.** The phase must run by `docker exec` in the very container that §1.4 inspected and probed. If a second container is started instead, the proof is of a different object.
- **A3. Keep the token out of probe output.** The probe's `env` check (line 77) should print variable **names** only, so the token never reaches runner logs.
- **A4. The proxy is reachable by the session.** It needs no admin port, no mounts and a CONNECT-host allowlist. TLS passthrough cannot see the Host header, so domain fronting through the CDN in front of `api.anthropic.com` is a residual, as is the Messages API's own server-side tools. What can leave through it is clone content and the setup-token.

**§2.2, origin-facing calls with global config and `SSH_AUTH_SOCK`**

- **A5. Extend the one-time audit (line 215).** It covers the checkout's `.git` only. Origin-facing calls now honour `~/.gitconfig` (mode 0644, writable by pre-v3 same-uid sessions), `$XDG_CONFIG_HOME/git/config`, the system gitconfig and `~/.ssh/config`. They also run with the SSH agent. A planted `core.sshCommand`, `url.*.insteadOf` or `ProxyCommand` would run on every push. Extend the audit to those files.
- **A6. The runner-start `get-url` read (line 101)** is a git call in the main checkout. Keep it read-only, as `remote get-url` is, after that audit.

**§2.3, `docker exec` bundling before teardown**

- **A7. Wording, survivors and a cleaner alternative.**
  - "Inside the stopped session's container" (line 106) is not possible: `docker exec` needs a running container. Say what "stopped" means.
  - Survivors the session left running in that container can rewrite the clone while `git bundle create` runs. That is not a security break, since the bundle is fully re-validated on import, but it makes the result nondeterministic.
  - Cleaner: tear P2 down, then bundle in a fresh, proven, `--network none` container that mounts `clone/` read-only and `out/` read-write. The clone's planted git config then runs only there.
  - Use `open(O_NOFOLLOW)` plus `fstat` for the copy, not `lstat` followed by `open`.
- **A8. Give P2 and P3 separate `out/` directories (lines 59-60).** The host should read only the copied bundle and the P3 exit codes.
- **A9. The check-clone contradiction.** Line 104 lists "clone for P3" as a host mirror-local call, while §9 line 240 says the check clone is made inside P3, and P3 mounts no mirror. Either mount the mirror read-only into P3 and clone there, or clone with `--no-checkout` on the host.

**§5, retained held bundles**

- **A10. Retained bundles are hostile input.** That is especially true for `bundle-invalid`, `secret-in-diff` and `diff-out-of-scope`.
  - "The owner applies the archived bundle by hand" (line 165) must say: inspect and apply it only inside a fresh container, never by fetching or checking it out in the operator checkout and running tooling on the host.
  - Bound the archive's size and keep it mode 0700.
  - A `secret-in-diff` bundle may contain the P2 setup-token. On that outcome, rotate the token.
- **A11. Known-value token sweep.** `secrets.mjs` matches `sk-ant-…` in plain text only (`secrets.mjs:353`). The runner knows the exact token it placed in P2, so check every added blob, and the runner-built commit, for that value and its trivial encodings (base64, hex, reversed). This keeps the token out of an encoded push.

**§6, the flag written into the container**

- **A12. The in-container flag is session-writable.** The flag sits in the session's own tmpfs HOME as the session's uid, so the session can delete or rewrite it and disarm guard-rulebook inside the container.
  - Say that it is a drift guard there, and that the enforcement is the host-side scope and rulebook gate at §2.5.
  - Nothing on the host should read state back from the container's HOME.
  - The stream-json output after `system/init` is also session-influenceable: a same-uid process can write to `/proc/<claude>/fd/1`. Use it for stop classes and usage, never as evidence for a gate.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 66,
      "id": "rp619-note-v3|unbacked-protection-claim|token-guarantee-check-not-performed",
      "rule": "unbacked protection claim",
      "note": "Line 66 says the §1.4 preflight asserts mcp_servers empty with the connector-disable setting removed, 'which proves the token carries no connectors'. §1.4 is model-free and never launches claude; line 86 reads only the real session, which runs with the disable setting (line 67); line 250 lists it unproven. The runner does not inspect the token, so a pasted /login token would go unnoticed. Fix: add a runner-launched init-only claude -p step without the disable keys, or delete the sentence."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 64,
      "id": "rp619-note-v3|unbacked-protection-claim|network-proof-can-pass-with-open-egress",
      "rule": "unbacked protection claim",
      "note": "A plain user-defined network has NAT egress; only --internal removes it, and v3 does not say --internal. 'TCP connect to a denied host' (line 79) does not say direct or via proxy. host.docker.internal does not resolve on the macOS host (measured), so line 83's outside control cannot succeed, and no port is named. No DNS probe exists despite line 247. Fix: --internal plus a dual-homed proxy in inspect; direct IP-literal, gateway and host-listener probes with matching outside controls; a failing DNS lookup."
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 74,
      "note": "Compare the full HostConfig (PidMode, IpcMode, UTSMode, Devices, VolumesFrom, SecurityOpt, Tmpfs, env names) against an allowlist; run the phase by docker exec in the very container proven; the env probe prints names only; the proxy itself gets inspected with no admin port or mounts; domain fronting and the API's server-side tools remain egress residuals for clone content and the token."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 215,
      "note": "Origin-facing calls now honour ~/.gitconfig (0644, writable by pre-v3 same-uid sessions), XDG git config, system gitconfig and ~/.ssh/config, and run with the SSH agent; extend the one-time audit to them (core.sshCommand, url.insteadOf, ProxyCommand)."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 106,
      "note": "docker exec cannot enter a stopped container; say what 'stopped' means. Survivors can race git bundle create. Prefer bundling in a fresh, proven, --network none container with clone/ read-only. Copy with open(O_NOFOLLOW) and fstat. Use separate out/ dirs for P2 and P3. Resolve line 104 versus 240 on where the check clone is made."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 165,
      "note": "Retained bundles are hostile input: apply or inspect only in a fresh container, never by checkout and host tooling in the operator checkout; bound and 0700 the archive; rotate the setup-token on secret-in-diff. Add a known-value sweep for the exact P2 token and its base64/hex/reversed forms (secrets.mjs:353 matches plain sk-ant- only)."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 179,
      "note": "The in-container flag sits in the session's own tmpfs HOME and is session-writable: a drift guard only. State that the §2.5 host gate is the enforcement; read nothing back from the container HOME; treat stream-json after system/init as session-influenceable, never as gate evidence."
    }
  ],
  "evidence": [
    "Read v3 (250 lines). v2 N1 is closed in substance (line 66 setup-token only; line 59 P2-only env; api.anthropic.com-only egress), with B1 on the claimed check. v2 N2 is closed for mounts, env, processes and writes (lines 72-86), with B2 on network.",
    "Host, read-only: the Docker daemon is not running (docker info has no server), so there was no container probe and no pull. host.docker.internal is absent from /etc/hosts and dscacheutil returns nothing. docker network create --help lists '--internal  Restrict external access to the network'.",
    "secrets.mjs:353 anthropic-key pattern /\\bsk-ant-[A-Za-z0-9\\-_]{16,}/ matches plain tokens only.",
    "No repository file changed; no real claude session; no mktemp needed this round."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
