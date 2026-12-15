# RP-619 / PR #583 — security-scanner, round 4

Head reviewed: `31e4409560b348c52c45f57e01e46635bc19e994` (worktree `rel180-rp619a`), base `origin/master` `f62c352b`.
Template and synced copies of the runner files, `queue/checkout.mjs`, `check-run.mjs`, `run-journal.mjs` and `git-env.mjs` are byte-identical (`cmp`), so every finding below has two locations.

**Adversary model used throughout.** The threat is the unattended session after a prompt injection from tracker text: same OS user, able to write files and run shell commands. A finding is a **blocker** when the runner either

- gives that session something it cannot already get by itself, or
- breaks a trust boundary the PR itself established for a directory.

A forgery that only re-does something the session can already do is an **advisory**, and the specific ground is stated each time.

## R3 findings — re-verified

| R3 class                                                         | Fix                              | Status     | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------- | -------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| hand-back accepted an unpushed / divergent local head            | b5d90fbd, `runner.mjs:725-726`   | **closed** | Exact single-line `ls-remote --refs origin refs/heads/<branch>` equality; multiple matches are refused. Verified by reading the code and by the fix's own tests (`runner-handback-native.test.ts` › "refuses a native hand-back when its owned local head was not pushed to origin", › "…origin has a different head…", › "…origin cannot be read"). Not probed end to end. An origin URL rewritten in the shared `.git/config` would satisfy the proof, but the session gains nothing from that: it can already delete or move its own branch. |
| symlinked `rig-runner/handed-back` (write)                       | b5d90fbd, `checkout.mjs:189-207` | **closed** | Independent probe: a symlinked `handed-back` and a symlinked `rig-runner` both throw "refusing symlinked hand-back receipt directory". The targets contained only the probe's own planted files.                                                                                                                                                                                                                                                                                                                                                |
| symlinked receipt ancestor (read)                                | b5d90fbd, `checkout.mjs:236-237` | **closed** | Same probe: `readHandedBackReceipt → null` through both symlink shapes, with a valid receipt planted at each target.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| lifecycle advisory (completed attempt released before hand-back) | 410a43b1                         | **closed** | Completed records are kept in `reconcileTerminal`, `reconcileRunner` and `heldItems`. `nativeHandBackProof` admits them only after the origin-head proof.                                                                                                                                                                                                                                                                                                                                                                                       |

`vitest run` on runner-handback-native, runner-receipt-security, runner-resume-admission, runner-exec and runner-checks passed: 5 files, 63/63.

## Sweep results

- **argv injection into `claude -p`:** clean. The tracker text goes into a 0600 prompt file and reaches the child on stdin (`claude-dispatch.mjs:324`). It never appears in argv. The prompt file must be a regular, non-symlinked file inside the attempt directory, and is capped at 64 KiB. `allowedTools` refuses entries starting with `-` (`config.mjs:114`).
- **Permission mode / bypass:** clean. Only `acceptEdits` and `auto` are accepted, checked twice (`config.mjs:19,79`, `claude-dispatch.mjs:59`). No bypass flag is ever emitted.
- **MCP / connector exposure:** clean.
  - The child runs with `--strict-mcp-config` and an empty MCP config.
  - `inspectInit` marks the session untrusted for an unnamed or unlisted server entry, or a missing `mcp_servers`.
  - Any event before init other than a hook lifecycle event fails the init check.
  - An oversized or invalid line refuses the stream and kills the child.
  - Exit code 0 requires a trusted init.
- **Env passed to the Claude child:** clean. Only PATH, HOME, TMPDIR, LANG and USER, plus the attempt `RIG_RUN_DIR`, are passed (`claude-dispatch.mjs:314-319`), and `runner-exec.test.ts` pins this. Other children that execute session-controlled code are not covered — see B1 and B2.
- **Path traversal:** clean. `attemptRecordPathOf` validates the id before any worktree, branch or record path is built (`runner.mjs:790`). The label-removal id regexes are fixed.
- **Symlinks on the attempt store:** **not clean** — see B3.
- **Unattended flag arm/clear ownership:** clean. Arming refuses an existing flag and reads it back after writing. Clearing requires the same item and the same real path for the run directory.
- **Outside-check trust source:** `dod-checks.json` is read at `baseSha` through `git show`. The checks require a clean worktree whose HEAD equals the pushed head. What the checks then _execute_ is covered in B1.
- **Fail-open:** every **runner-side error** I traced ends in hold or stop, or rejects out of `runCli` with the flag and record left in place. That covers spawn, git, digest read, journal, projection and checks errors. Artifacts **forged by the session** are a separate question and are discussed in A1.

## Blockers

### B1 — High — outside DoD checks run session-authored code with the runner's full environment (outbound data)

- `templates/agent-os/universal/.claude/scripts/runner/checks.mjs:67`
- `.claude/scripts/runner/checks.mjs:67`

`runOutsideChecks` spawns each DoD command with `env: { ...process.env, RIG_RUN_DIR }`. `runner.mjs:930` passes that through unchanged. The command runs at the session's pushed head, so `npm test` executes the package scripts and tests the session just wrote.

With the Jira adapter, the runner's `process.env` must hold `JIRA_API_TOKEN` and `JIRA_EMAIL` (`queue/jira.mjs:354`). Any ambient `GITHUB_TOKEN`, AWS key, `CLAUDE*` or foreign `RIG_*` passes through as well. Round 1's ambient-secrets blocker was fixed only for the Claude child, and the session cannot read the runner's environment any other way: probe `ps -E -ww` on a same-user process did not show the variables.

**Scenario:** an injected issue body tells the session to add a test that POSTs `process.env` to an outside server. The runner runs `npm test` as an outside check, and the token leaves the machine.

**Probe:** with harmless markers `PROBE_GITHUB_TOKEN`, `CLAUDE_PROBE_X` and `RIG_PROBE_OTHER` set, real `check-run.mjs` and the DoD command `env > leaked-env.txt`, all three markers landed in the worktree. `runner-checks.test.ts:450,467` asserts only `RIG_RUN_DIR`.

**Smallest fix:** build the DoD child env from the dispatch allowlist plus `RIG_RUN_DIR`, exported from one module. Add a test that sets credential-shaped variables and asserts none of them reach the DoD child.

### B2 — High — the runner's git calls after the session execute session-written git config with the runner's full environment (outbound data)

- `templates/agent-os/universal/.claude/scripts/runner/runner.mjs:575`
- `.claude/scripts/runner/runner.mjs:575`

`gitResult` runs with `env: withoutGitLocation()`, which is the whole `process.env` minus `GIT_*`. The checks call `git status --porcelain` in the attempt worktree (`checks.mjs:17`, through `runner.mjs:838`) after the session has exited. A worktree shares `.git/config` with the main checkout, and the session can write that file with an ordinary `git config core.fsmonitor <script>`. Git then executes the script on `status`, with the runner's credentials.

This is the same capability as B1, and it needs no test file. Fixing `checks.mjs:67` alone leaves it open.

**Probe:** in a temp repo with a linked worktree, `git config core.fsmonitor <script>` run inside the worktree wrote to the shared `.git/config`. A `git status --porcelain` run with exactly `withoutGitLocation()` and marker `PROBE_MARK` set wrote `PROBE_MARK=via-withoutGitLocation` from the script (git 2.47.1).

The same config also feeds `core.sshCommand` and `credential.helper` for the post-session `ls-remote` calls (`runner.mjs:584,725`).

**Smallest fix:** run post-session git with the minimal env allowlist (plus `SSH_AUTH_SOCK` if needed) and `-c core.fsmonitor=false`. Add a test with a session-written fsmonitor and a marker variable.

### B3 — Medium — the attempt store follows a symlinked `rig-runner` / `attempts` directory (unvalidated input; R3's symlink class, one directory over)

**Write side:**

- `templates/agent-os/universal/.claude/scripts/runner/attempts.mjs:127` and `.claude/scripts/runner/attempts.mjs:127` — `acquire`: mkdir at line 127, exclusive `wx` open at line 131.
- The same file at line 98 (`writeRecordSync` temp file and rename) and line 271 (`release` rm) follow the same path.

**Read side:**

- `templates/agent-os/universal/.claude/scripts/runner/attempts.mjs:68` and `.claude/scripts/runner/attempts.mjs:68` — `readRecord`.
- `listRecords` at line 199 reads through the same path.

The R3 fix refuses symlinked `rig-runner` and `rig-runner/handed-back` directories for receipts. The attempt records sit beside them in the same directory and have no `lstat` at all. As a result, a symlinked `rig-runner` now refuses receipts while still trusting records.

The ground for blocking is that inconsistency in a trust boundary this PR set. The attempt record is the higher-authority artifact: it authorizes clearing the flag (`reconcileNativeUnattended`), retention (`heldItems`) and hand-back (`nativeHandBackProof`). Records followed into a session-writable target can be forged; a record created there and then deleted loses ownership, and the item is re-dispatched.

**Probe:** with `<commonDir>/rig-runner/attempts` symlinked to an outside directory, `acquire` returned `ok: true` and wrote `RP-1.json` into the symlink target, and `listRecords` returned `["RP-1"]` read through the link.

**Smallest fix:** apply the same `rig-runner` and `attempts` non-symlink check before every store read, write, list and rm, from the one helper in `checkout.mjs`. Add a test mirroring `runner-receipt-security.test.ts`.

## Advisories (not blocking — the ground is stated for each)

- **A1 — the session can forge the `runner-<token>` survivor receipt and `session-digest.json`.** Locations: `runner.mjs:881`, `:649` and `:708` in both copies.
  - The Claude child holds `RIG_RUN_DIR=attemptDir`, and the basename of that path is the token. Every reader takes the first matching `check-result`.
  - Probe: a forged clean receipt written before the real one, whose `sleep` survivor held stdout, made `.find` choose `clean-unknown/continue` where the real receipt says `stop/stop-runner`.
  - The digest is written only on a normal close. A digest pre-written by the session survives a timeout kill (SIGTERM to dispatch), so a timed-out attempt could proceed to outside checks.
  - **Ground for advisory:** `check-run` itself documents that a process which leaves the group and redirects its output is invisible. The survivor receipt is not claimed to stop a hostile session. A timeout hidden this way also gains nothing over simply exiting.
  - Hardening: hold when more than one `runner-<token>` receipt exists, and keep receipt and digest paths out of what the session is handed.
- **A2 — default-branch attribution can be evaded** (`attribution.mjs:34`). It relies on the worktree HEAD reflog, so pushing a `commit-tree` sha that never touched HEAD, or expiring the reflog, yields `external`. Ground: the session can push to the default branch anyway, and server-side branch protection is the real control.
- **A3 — ignored files are not checked.** `git status --porcelain` (`checks.mjs:17`) does not report ignored files, so planted stubs (for example under `node_modules/.bin`) can steer the DoD checks. This is integrity, not confidentiality, and CI reruns on the pushed head.
- **A4 — the argv digest is computed from a different read of the config.** `effectStarted.argvDigest` uses the runner's in-memory config (`runner.mjs:827`), while dispatch re-reads `runner.json` from disk (`claude-dispatch.mjs:301`).

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/checks.mjs",
      "line": 67,
      "id": "template-checks|outbound-data|dod-child-ambient-secrets",
      "rule": "outbound data",
      "note": "High: outside DoD commands run session-authored scripts/tests at the pushed head with the runner's full process.env (JIRA_API_TOKEN with the Jira adapter, GITHUB_TOKEN, CLAUDE*, foreign RIG_*); an injected session exfiltrates them via a test. Probe confirmed. Use the dispatch env allowlist plus RIG_RUN_DIR; pin with a test."
    },
    {
      "file": ".claude/scripts/runner/checks.mjs",
      "line": 67,
      "id": "checks|outbound-data|dod-child-ambient-secrets",
      "rule": "outbound data",
      "note": "High: synced copy - same full-env DoD spawn of session-authored code; same scenario and fix."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 575,
      "id": "template-runner|outbound-data|post-session-git-config-full-env",
      "rule": "outbound data",
      "note": "High: gitResult runs post-session git (git status at checks.mjs:17; ls-remote at 584/725) with the full runner env; the session-writable shared .git/config core.fsmonitor executes with it. Probe: marker env reached a session-set fsmonitor script. Use the minimal env and -c core.fsmonitor=false."
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 575,
      "id": "runner|outbound-data|post-session-git-config-full-env",
      "rule": "outbound data",
      "note": "High: synced copy - same full-env post-session git executing session-written fsmonitor/sshCommand/credential.helper; same fix."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/attempts.mjs",
      "line": 127,
      "id": "template-attempts|unvalidated-input|symlinked-attempt-store-write",
      "rule": "unvalidated input",
      "note": "Medium: acquire (127/131), writeRecordSync (98) and release (271) follow a symlinked rig-runner or attempts dir; R3's fix guards only handed-back. Probe: acquire wrote RP-1.json into the symlink target. Apply the same non-symlink check."
    },
    {
      "file": ".claude/scripts/runner/attempts.mjs",
      "line": 127,
      "id": "attempts|unvalidated-input|symlinked-attempt-store-write",
      "rule": "unvalidated input",
      "note": "Medium: synced copy - same symlink-following record writes and removal (98, 127/131, 271)."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/attempts.mjs",
      "line": 68,
      "id": "template-attempts|unvalidated-input|symlinked-attempt-store-read",
      "rule": "unvalidated input",
      "note": "Medium: readRecord (68) and listRecords (199) trust records through a symlinked rig-runner or attempts dir; those records authorize flag clearing, retention and hand-back. Probe: listRecords returned RP-1 through the link."
    },
    {
      "file": ".claude/scripts/runner/attempts.mjs",
      "line": 68,
      "id": "attempts|unvalidated-input|symlinked-attempt-store-read",
      "rule": "unvalidated input",
      "note": "Medium: synced copy - same symlink-trusting record reads (68, 199)."
    }
  ],
  "advisories": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 881,
      "note": "The session can forge the first runner-<token> receipt (also lines 649 and 708) and session-digest.json; advisory because check-run documents that evasive processes are invisible. Hold on more than one receipt."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/attribution.mjs",
      "line": 34,
      "note": "Reflog-based default-branch attribution is evadable via a commit-tree push or reflog expiry; rely on server-side protection."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/checks.mjs",
      "line": 17,
      "note": "status --porcelain ignores ignored files; planted stubs can steer the DoD checks."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 827,
      "note": "effectStarted argvDigest uses the in-memory config while dispatch re-reads runner.json."
    }
  ],
  "evidence": [
    "Diff f62c352b...31e44095; template and synced runner/checkout/check-run/run-journal/git-env files cmp-identical.",
    "R3: symlink receipt write/read refused in both shapes by probe; remote-head fix verified by reading plus its own tests; vitest 5 files 63/63 pass.",
    "Probe: real check-run DoD spawn forwarded the PROBE_GITHUB_TOKEN, CLAUDE_PROBE_X and RIG_PROBE_OTHER markers into the worktree.",
    "Probe: a worktree-set core.fsmonitor in the shared .git/config ran on git status under withoutGitLocation() and received the marker env (git 2.47.1).",
    "Probe: acquire and listRecords followed a symlinked rig-runner/attempts directory.",
    "Probe: a forged runner-<token> receipt was picked by .find (clean-unknown vs stop); ps -E did not expose same-user env.",
    "No real claude binary run; probes in mktemp dirs removed by exact path."
  ],
  "headSha": "31e4409560b348c52c45f57e01e46635bc19e994"
}
```
