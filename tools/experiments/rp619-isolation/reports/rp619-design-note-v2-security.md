# RP-619 design note v2 (whole-process isolation and the runner-owned push): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v2, 241 lines. Line numbers below refer to v2.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- My v1 report: `reports/rp619-design-note-security.md`.

**Docs.** The code.claude.com pages were fetched with `curl` as `.md`, as in v1, plus `authentication.md` for this round.

**Probes.** No repository file was changed, and no `claude` session ran.

- Two git probes ran this round, each in its own `mktemp -d` under the session scratchpad, with `GIT_CONFIG_GLOBAL=/dev/null`. Each directory was removed by its exact path.
- Read-only checks: the runtimes present on this host and the Lima instance's `mounts:` key.

**Verdict: HOLD.**

- v2 closes all twelve v1 blockers at the design level.
- Two new gaps remain, and both sit on the same requirement: what proves the isolation each time, and what credential is placed inside it.

## v1 blockers: closed or not

| v1 id                                                                                    | Status                         | Where v2 closes it                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rp619-note\|outbound-data\|dod-checks-run-session-code-unsandboxed`                     | **Closed** (design)            | Lines 52 and 120: the checks run inside the isolation, with no network. This depends on the isolation actually being in force at each launch; see N2.        |
| `rp619-note\|injection-surface\|dod-list-via-planted-replace-ref`                        | **Closed**                     | Line 120 reads the list in the mirror with replace objects off, and line 102 sets `GIT_NO_REPLACE_OBJECTS=1` on every runner git call.                       |
| `rp619-note\|injection-surface\|runner-git-in-session-writable-shared-repo`              | **Closed** (design)            | Lines 58, 98, 100 and 108: an own clone made from the mirror, and the runner never runs git in it. The existing call sites still have to move (advisory A6). |
| `rp619-note\|injection-surface\|originUrl-source-unpinned`                               | **Closed**                     | Line 92: `runner.json` `originUrl`, compared byte-for-byte. Line 106: explicit URL.                                                                          |
| `rp619-note\|unbacked-protection-claim\|canary-probes-without-positive-control`          | **Closed for acceptance**      | Line 181: an outside positive control plus an inside failure signature. The per-launch proof is new blocker N2.                                              |
| `rp619-note\|unbacked-protection-claim\|canary-stderr-load-check-vacuous`                | **Closed**                     | Line 78: settings are now defence in depth, not the boundary, and line 79 passes them as inline JSON.                                                        |
| `rp619-note\|unbacked-protection-claim\|canary-misses-write-egress-mcp-and-real-session` | **Closed**                     | Lines 81 and 182-192: `system/init` `mcp_servers`, writes to the mirror and state directory, egress, connectors, hook, `.mcp.json`.                          |
| `rp619-note\|leaky-failure-mode\|canary-gh-auth-token-prints-real-token`                 | **Closed**                     | Line 187 checks the exit code only. Line 178: markers are synthetic and placed on the host only.                                                             |
| `rp619-note\|outbound-data\|claude-ai-connectors-not-disabled`                           | **Closed** as defence in depth | Lines 80-81. The credential itself is new blocker N1.                                                                                                        |
| `rp619-note\|outbound-data\|push-publishes-unverified-intermediate-commits`              | **Closed**                     | Line 119: one runner-built `commit-tree`, with intermediate commits never published.                                                                         |
| `rp619-note\|unbacked-protection-claim\|b1-shared-linked-worktree`                       | **Closed**                     | Lines 73-76: an own clone under the user's home; group exposure, sudoers kill and the separate login stated. The remaining I-2 gaps are advisory A7.         |
| `rp619-note\|unbacked-protection-claim\|vendor-not-a-security-boundary-omitted`          | **Closed**                     | Lines 36 and 45; option A is demoted at line 78.                                                                                                             |

v1 advisories are closed too:

- create-only push: lines 121-125, matching my clean probe;
- diff modes: line 112, `--raw -z --no-renames`;
- global config pin: line 101;
- inline settings: line 79.

## New blockers

### N1. The Claude credential placed inside the isolation is unconstrained, and a full claude.ai login carries the operator's connectors (lines 59, 67, 76, 239)

v2 calls the token "the session's own credential", in scope (lines 59 and 67). It leaves its type open (line 239), and I-2 asks for "a separate Claude login" (line 76). The type matters:

- authentication › "Generate a long-lived token": a `claude setup-token` token _"can't establish Remote Control sessions or fetch claude.ai connectors."_
- mcp › "Use MCP servers from Claude.ai" and env-vars › `ENABLE_CLAUDEAI_MCP_SERVERS`: connectors are fetched by default for logged-in users. An ordinary `/login` credential (item 7 of authentication › "Authentication precedence") therefore carries them. Line 80's `disableClaudeAiConnectors` is a client setting.

**Scenario:**

1. The runner reads the operator's own keychain login and injects it into the container (lines 67 and 239 permit "an OAuth token file"), or the I-2 user runs `/login` on the operator's subscription account.
2. The token is readable by the session's Bash inside the isolation.
3. That account carries an Atlassian connector, which is the operator's Jira authority.
4. Egress is open to the Claude API endpoint (line 60), and nothing in v2 shows that the connector surface is unreachable with that token once the client setting is bypassed.
5. The requirement "Jira credentials unavailable" then rests on a client-side switch the session's code does not have to honour.

**Why this is distinct from v1's connector blocker.** v2 applies exactly the four connector fixes v1 asked for. But v2 newly places the credential itself where session code can read it, so a client-side switch no longer bounds it. Line 239 discloses the question as open. The docs already let the type be constrained now, rather than at acceptance.

**Smallest fix:**

- Constrain the credential in the design. Only a `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, which is documented not to fetch connectors, may enter the isolation; or an API key from a Console organization with no connectors, if the owner prefers it. Never copy the operator's keychain login or `.credentials.json`.
- Under I-2, the dedicated user signs in only with such a token, not with `/login`.
- Acceptance proves `system/init.mcp_servers` is empty **with `disableClaudeAiConnectors` removed**.
- The DoD-check phase gets no Claude credential at all.

### N2. The per-launch isolation proof is unspecified as a runner step (lines 19, 158, 181, 201-202)

The owner's rule is "restrictions cannot be proven → no launch" (line 19). v2 has the hold reason `isolation-unproven` (line 158) and the acceptance case N2 that produces it (line 202). But it never defines the preflight as a runner step:

- "Preflight" appears only inside §4 acceptance (line 181). §1b, §2 and §3 never make it a step that runs before every session and every check phase.
- v1's canary-frequency decision (D-C) has disappeared from §6.
- Line 181 does not say who runs the inside probes, and line 182's probes are model-driven.
- Line 201's per-launch refusal covers only "runtime absent, image hash differs".
- The "as specified" set (line 181) names the mounts and the network policy only.

What a per-launch check would have to catch:

- Mounts come from runtime and VM configuration the operator can change between runs.
- On macOS, a container runs inside a VM whose own mounts the container's mount list does not show. Lima templates can share the home directory into the VM. The Lima instance on this host is `mounts: []`, but that is one instance and unverified as a default.
- Docker Desktop offers host services: `host.docker.internal`, and an SSH-agent socket when mounted.

None of these is in the set v2 names.

**Smallest fix:**

- Before each session, and before each check phase, the runner (not the model) inspects the runtime: an exact mount set of {clone rw, bundle output rw}, no runtime socket, the network policy, the user, a separate PID namespace and the image digest. For a VM, add the VM-level mount list.
- The runner then runs a fixed, runner-authored probe inside: a read of each host marker path fails, a connection to a non-allowed host and to the host gateway fails, and no host process is visible. Each probe has the same command run outside as a positive control.
- Any mismatch is `isolation-unproven`, and there is no launch.

## Advisories

- **A1. The note's own git flags break §2.2, §2.3 and §2.6.** Probe, git 2.47.1, with exactly line 103's `-c` set:
  - `git clone mirror.git …` fails with `fatal: transport 'file' not allowed`, including via `file://`;
  - `git -C mirror.git fetch <bundle> HEAD:refs/quarantine/t1/head` fails the same way;
  - `git bundle verify` succeeds.

  This fails closed, but the obvious fix, a global `protocol.file.allow=always`, should instead be scoped to the runner-owned local paths only.

- **A2. Bundle import needs an exact refspec and object checks (§2.3, line 108; N5 at line 205).**
  - Probe: a session-made bundle carried `HEAD`, `refs/heads/main2`, `refs/tags/evil` and `refs/replace/<sha>`. A naive `refs/*:refs/*` import created all three non-HEAD refs in the mirror.
  - Specify the import: `git bundle list-heads` must be exactly one expected ref, and the bundle's prerequisite must equal the base.
  - Fetch with that single explicit refspec into `refs/quarantine/<token>/head`, with `--no-tags` and `-c fetch.fsckObjects=true`.
  - Bound the bundle size.
  - Copy the bundle into a runner-only directory, reading it with no symlink following (`lstat`, `O_NOFOLLOW`), and verify and import the copy. The output path is session-writable, so a symlink there to a host file would otherwise be read, and kept as the "artifact" (line 166).
  - Tear down every process in the isolation before reading it.
- **A3. The check-phase checkout.** "A fresh clone of the runner-built commit" (line 120) does not say where it is checked out. Make the checkout happen inside the isolation, or clone with `--no-checkout` on the host. Otherwise the host's git writes a session-authored tree to the host, which is git's path-validation surface.
- **A4. Dependencies under "no egress except the Claude API" (lines 52, 60).** The dependency install inside the isolation needs a registry. State where `node_modules` comes from for the session and for the check phase. Mount no host package store or cache read-write: a store poisoned from inside and later linked by the operator's host `pnpm` would run on the host. A session-changed lockfile has to fail closed or install inside.
- **A5. The registry and the Claude API are egress hosts.** Both can carry data out of the isolation, and the Messages API offers server-side tools that fetch URLs. With no runner credential inside, what can leave is clone content and the session's own token. State that as the residual.
- **A6. Existing call sites must move with "the runner never runs git in a session-writable repository" (line 98).** These read the session's worktree today:
  - `checks.mjs:18,23,28` (`status`, `rev-parse`, `show`);
  - `attribution.mjs:34` (`reflog` of the worktree);
  - the observer's pushed-head read.

  Each needs a named replacement from the bundle or the mirror. Also audit the operator checkout's `.git/config`, `hooks/`, `info/` and `refs/replace` once before the first v2 run: pre-v2 sessions had write access to them.

- **A7. I-2 residuals.**
  - No mechanism is named for "egress to the Claude API only" or "no network for checks" under a second uid on macOS.
  - Cross-uid `ps -E`/`KERN_PROCARGS2` is unmeasured (threat model §4).
  - v1's "the runner holds no credential in its exec env" rule is no longer stated. Keep it under both shapes.
- **A8. The D-CI(a) dispatch.** `e2e.yml` has `workflow_dispatch` inputs `release_acceptance`/`release_sha` (`e2e.yml:59,70`). The runner's dispatch must pass none of them. Both workflows set `permissions: contents: read`. An untruncated grep finds no `secrets.` context in either: `e2e.yml` has 0 matches, and `ci.yml`'s only match is the script name `validate-no-secrets.mjs`. So session code running in CI gets little credential exposure; say so.
- **A9. Where the session clone lives on the host (lines 58, 66).** Today's worktree path is inside the operator checkout (`runner.mjs:858`, `.claude/worktrees/`). The operator's own stop gate runs `pnpm lint`, `pnpm typecheck` and `pnpm test:unit` there (`.claude/hooks/dod-checks.json`). Lint ignores `.claude/worktrees/` (`eslint.config.mjs:14-19`), but every host-side scan would have to. Require the clone, the bundle output and the check clone to sit in the runner-only state directory, outside the operator checkout, and never be a host process's working directory.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 67,
      "id": "rp619-note-v2|outbound-data|claude-credential-type-unconstrained",
      "rule": "outbound data",
      "note": "The token inside the isolation is 'the session's own credential', with its type left open (line 239), and I-2 uses 'a separate Claude login' (line 76). A setup-token token cannot fetch claude.ai connectors (authentication › Generate a long-lived token), but an ordinary /login credential carries the account's connectors, including the operator's Atlassian (Jira). Only a client setting gates that, and the token is session-readable with Claude API egress open. v2 newly places this token where session code reads it. Fix: allow only CLAUDE_CODE_OAUTH_TOKEN from setup-token (or a connector-free Console API key), never the keychain login; prove empty mcp_servers with the disable setting removed."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 201,
      "id": "rp619-note-v2|unbacked-protection-claim|no-per-launch-isolation-proof",
      "rule": "unbacked protection claim",
      "note": "The preflight is defined only inside §4 acceptance (line 181), never as a runner step before every session and check phase; D-C frequency is gone; who runs the inside probes is unstated, and line 182's are model-driven; line 201 checks only runtime and image hash. VM-level mounts (Lima on macOS) and host services such as host.docker.internal are not in the 'as specified' set. Fix: per session and per check phase, runner-side runtime inspection plus a runner-authored inside probe with an outside positive control; any mismatch means no launch."
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 103,
      "note": "Probe: with line 103's -c set, cloning the mirror and fetching the bundle fail with `transport 'file' not allowed` (bundle verify passes). This fails closed; allow file only for the runner-owned local paths."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 108,
      "note": "Probe: a session bundle carried HEAD, refs/heads/main2, refs/tags/evil and refs/replace/<sha>, and a naive refs/*:refs/* import created them. Require exactly one listed ref with prerequisite == base; use one explicit refspec into refs/quarantine/<token>/head with --no-tags and fetch.fsckObjects; bound the size; copy without following symlinks after tearing the isolation down."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 120,
      "note": "Say where the check clone is checked out (inside the isolation, or --no-checkout on the host). State the node_modules source under no-egress; mount no host package store read-write; the check phase gets no Claude credential."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 98,
      "note": "Name replacements for checks.mjs:18,23,28, attribution.mjs:34 and the observer, which read the session worktree today; audit the operator checkout's .git config, hooks, info and refs/replace once before the first v2 run."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 75,
      "note": "I-2: no mechanism is named for Claude-API-only egress or no-network checks under a second uid; cross-uid ps -E is unmeasured; keep the rule that the runner's exec env holds no credentials, under both shapes. The Claude API and registry remain egress hosts for clone content and the session token."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 58,
      "note": "Put the session clone, bundle output and check clone in the runner-only state directory, outside the operator checkout (today runner.mjs:858 uses .claude/worktrees/, where the host stop gate runs pnpm lint/typecheck/test:unit), and never use them as a host process's cwd."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 149,
      "note": "D-CI(a): the dispatch must not pass e2e.yml's release_acceptance/release_sha inputs (e2e.yml:59,70); both workflows are contents:read with no secrets. context."
    }
  ],
  "evidence": [
    "Read the v2 note (241 lines); compared each v1 blocker id against v2 lines 36-45, 52-60, 73-81, 92, 98-125 and 178-192; all twelve closed at the design level.",
    "authentication.md (curl), 'Generate a long-lived token': a setup-token token 'can't ... fetch claude.ai connectors'; /login subscription OAuth is precedence item 7.",
    "Two git 2.47.1 probe dirs this round. With the note's -c set: clone from the mirror and the bundle fetch fail with transport 'file' not allowed; bundle verify passes. A session bundle can carry HEAD, a branch, a tag and refs/replace; a naive refs/*:refs/* import created them. Each mktemp dir was removed by exact path.",
    "Host, read-only: limactl and docker installed, podman absent; the existing Lima instance has mounts: []. Both workflows have contents: read; an untruncated grep finds no secrets. context (the one ci.yml hit is validate-no-secrets.mjs). dod-checks.json runs pnpm lint, typecheck and test:unit on the host.",
    "authentication.md 'Authentication precedence': its connector sentence refers to profile/federation sources, so it is not cited for API keys.",
    "No real claude session; no isolation runtime started."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
