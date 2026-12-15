# RP-619 / PR #583 — security-scanner, round 5

Head reviewed: `c1bd42462ab36a8e21bc61afde350c1ddbd78050` (worktree `rel180-rp619a`). Fix commit `80051c63`; `c1bd4246` only appends to `.rig/decisions/RP-619.jsonl`.
The template and synced copies of `runner/*.mjs`, `queue/checkout.mjs`, `check-run.mjs`, `git-env.mjs` and `duplicate-work.mjs` are byte-identical (`cmp`), so every finding has two locations with the same line numbers.

The adversary model is unchanged from round 4. The threat is the unattended session after a prompt injection: same OS user, able to write files (including the shared `.git/config`) and run shell commands. A finding is a blocker when the runner hands that session something it cannot get by itself. The key example is the runner's ambient secrets (`JIRA_API_TOKEN`, `GITHUB_TOKEN`, ...).

## Round-4 probes, re-run on this head

| R4                                        | Status                                                                | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1: DoD child env                         | **closed**                                                            | `checks.mjs:68` now spawns with `minimalChildEnv({ RIG_RUN_DIR })`. Probe setup: `JIRA_API_TOKEN`, `GITHUB_TOKEN`, `CLAUDE_PROBE_X` and `RIG_PROBE_OTHER` set in the parent; real `check-run.mjs` run with that env. The child's `env > leaked-env.txt` listed only `TMPDIR USER PATH RIG_RUN_DIR LANG HOME`, plus the OS/shell-added `__CF_USER_TEXT_ENCODING PWD SHLVL _`. No planted marker reached the child. PATH and HOME are present, so a check does not fail for lack of them. A missing variable makes a check fail (non-zero), never pass. |
| B2: post-session git under `gitResult`    | **closed for the env; execution partly still possible (advisory A1)** | `gitResult` now uses the `SESSION_SAFE_GIT_FLAGS` plus `withoutGitLocation(minimalChildEnv())`. Probe with a linked worktree and session-planted `core.fsmonitor`, `core.sshCommand`, `credential.helper` and `core.askPass` in the shared `.git/config`: `git status --porcelain` ran nothing, and `ls-remote` against an ssh-URL origin ran nothing (sshCommand overridden). A planted `remote.origin.uploadpack` against a local-path origin **did** execute under `gitResult`, but with `JIRA=none GH=none`.                                      |
| B3: symlinked `rig-runner/` / `attempts/` | **closed**                                                            | Probe with each directory symlinked to an outside dir. `acquire`, `listRecords`, `register` (write path) and `release` all throw "refusing symlinked attempt store ancestor". The target held only the probe's pre-planted file afterwards.                                                                                                                                                                                                                                                                                                           |

`commonDirOf` / `mainCheckoutRoot` (`rev-parse --git-common-dir`) and `check-ref-format --branch` run with the full env and outside the flag list. The `gitResult` comment says so at `runner.mjs:584`. Probe: with fsmonitor, sshCommand, credential.helper, askPass and uploadpack all planted, neither command executed anything. These commands touch no index, transport or hooks, so this limit is not a blocker.

## Blockers

### B5: High: the runner spawns `duplicate-work.mjs` with its full environment, and its `git ls-remote origin` executes session-planted git config (outbound data)

Locations:

- `templates/agent-os/universal/.claude/scripts/runner/runner.mjs:1020`, and the synced `.claude/scripts/runner/runner.mjs:1020`. Here `ports.env = withoutGitLocation()`, which is all of `process.env` minus `GIT_*`. It becomes `duplicateEnv` at `:202` and is handed to the child at `:221`, then `:880-885` (`env: options.env`).
- `templates/agent-os/universal/.claude/scripts/duplicate-work.mjs:353`, and the synced `.claude/scripts/duplicate-work.mjs:353`. `git ls-remote --heads origin` runs with `env: withoutGitLocation()`, which is the child's full inherited env. It also runs without any `-c` overrides. `:287` and `:311` run in the same env but execute no config-driven program.

Round 4's B2 fix covered `gitResult` only. This is the same capability one process over. `duplicateEnv` and this spawn are new in this PR (absent at merge-base `f62c352b`).

**Scenario:**

1. Attempt N's injected session runs `git config core.sshCommand /tmp/x.sh`, which writes the shared `.git/config`. It could equally set `credential.helper`, or `remote.origin.uploadpack` for a local origin.
2. `runLoop` (`runner.mjs:470-492`) continues in the **same runner process** to attempt N+1. It also does so on the next scheduled run.
3. `runAttempt` runs duplicate-work first, before `acquire`.
4. Its `ls-remote` executes `/tmp/x.sh` with the runner's `JIRA_API_TOKEN` (required by the Jira adapter, `queue/jira.mjs:337`), any `GITHUB_TOKEN`/`GH_TOKEN`, AWS keys and so on.
5. The script posts them out. The session itself cannot read the runner's environment (round 4: `ps -E` shows nothing).

**Probe:**

- `node duplicate-work.mjs --ticket RP-1` was run in a main checkout whose shared config had been planted from a linked worktree, with markers `JIRA_API_TOKEN=PROBE_JIRA GITHUB_TOKEN=PROBE_GH`.
- Planted `core.sshCommand` with an ssh-URL origin: the script logged `args:-G -o SendEnv=GIT_PROTOCOL git@example.invalid JIRA=PROBE_JIRA GH=PROBE_GH`, then a second call `git-upload-pack 'o/r.git'` with the same markers.
- Planted `remote.origin.uploadpack` with a local-path origin: the script logged `JIRA=PROBE_JIRA GH=PROBE_GH`.
- In both cases the exit code was 3 (`unavailable`). That is fail-closed for the duplicate check, but the secret has already been handed over.

**Smallest fix:** give duplicate-work's **git** calls the same treatment `gitResult` got: the `minimalChildEnv()` allowlist plus the `SESSION_SAFE_GIT_FLAGS`. Better, export one helper both files use. Keep the fuller env only for the `gh api` call at `:390` if it really needs a token from the environment. Also stop passing the full env from `runner.mjs:1020`/`:202` to a child that does not need it. Add a test that plants `core.sshCommand` and a marker variable, runs the runner's duplicate step, and asserts the marker never reaches the script.

## Advisories (not blocking; the ground is stated for each)

- **A1: `gitResult` flags do not reset every config-driven executable.**
  - **Location:** `runner.mjs:587-596`.
  - **Observed:** `remote.origin.uploadpack` executed under the flags (local-path origin).
  - **Not reset:** `core.askPass`, `core.gitProxy`, an `ext::`/`insteadOf` URL with `protocol.ext.allow`, and filter/textconv drivers.
  - **Ground:** the env is now the minimal allowlist, so the executed program receives nothing the session lacks. The DoD checks already run session code with exactly this env. In the probe the failure made `ls-remote` fail, which leads to `originSnapshot` throwing (hold).
  - **Hardening:** `-c remote.origin.uploadpack=git-upload-pack -c protocol.allow=never -c protocol.https.allow=always -c protocol.ssh.allow=always -c core.askPass=`.
- **A2: a symlinked record _file_ is read through.**
  - **Location:** `attempts.mjs:93`, `readFileSync` on the record path.
  - **Probe:** `RP-3.json -> forged.json` made `listRecords` return `RP-3:forged`.
  - **No write-through:** `acquire` refuses (`wx` gives EEXIST, even for a dangling link, and creates no target). `register` replaces the link through temp+rename, leaving the target unchanged. `release` removes the link, not the target.
  - **Ground:** a read-only forgery equal to planting a regular file in `.git/rig-runner/attempts/`, which the session can already do. Round 4's B3 rested on directory write-through, which is now closed.
  - **Hardening:** for consistency with `readHandedBackReceipt` (`checkout.mjs:252`), refuse `isSymbolicLink()` / `nlink !== 1`.
- **A3: TOCTOU between `assertAttemptDirectoriesAreSafe` and the path-based `mkdirSync`/`openSync`/`renameSync`/`rmSync`.**
  - **Location:** `attempts.mjs:62-68` and the callers that follow.
  - **The window:** a session-spawned process that outlives the session could swap `attempts/` for a symlink between the `lstat` and the open. The receipt writer (`checkout.mjs:208-225`) has the same shape.
  - **Ground:** winning the race requires write access to `.git/rig-runner/`. That access already allows forging or deleting records directly, so the race adds nothing.
  - **Hardening:** open the directory once and use fd-relative operations, or re-`lstat` after write.
- **A4: SSH agent and credential helpers are no longer available to `gitResult`.**
  - **Cause:** `SSH_AUTH_SOCK` is not on the allowlist, and `credential.helper=` resets the keychain helper. Against a private origin needing either, `ls-remote` fails.
  - **Ground:** every such failure path I traced ends in hold or throw: `originSnapshot` throws at `:620`, `defaultRef.status !== 0` throws at `:838`, and `remoteHead.status !== 0` makes the proof null at `:761`. It is functional, not a fail-open.
- Round-4 advisories (forgeable first receipt, reflog attribution, ignored files): unchanged; none regressed.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 1020,
      "id": "template-runner|outbound-data|duplicate-work-full-env",
      "rule": "outbound data",
      "note": "High: ports.env=withoutGitLocation() (full process.env) becomes duplicateEnv (:202) and is passed to the duplicate-work child (:221, :880-885), which runs git ls-remote origin before every attempt; a session-planted core.sshCommand/credential.helper/uploadpack in the shared .git/config executes there in the next attempt with JIRA_API_TOKEN/GITHUB_TOKEN. Probe confirmed. Pass the minimal allowlist."
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 1020,
      "id": "runner|outbound-data|duplicate-work-full-env",
      "rule": "outbound data",
      "note": "High: synced copy - same full-env duplicate-work spawn; same scenario and fix."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/duplicate-work.mjs",
      "line": 353,
      "id": "template-duplicate-work|outbound-data|ls-remote-full-env-no-flags",
      "rule": "outbound data",
      "note": "High: git ls-remote --heads origin runs with the inherited full env and no -c overrides; probe: planted core.sshCommand and remote.origin.uploadpack both executed with JIRA=PROBE_JIRA GH=PROBE_GH. Use minimalChildEnv plus SESSION_SAFE_GIT_FLAGS (one shared helper); keep the full env only for gh if needed."
    },
    {
      "file": ".claude/scripts/duplicate-work.mjs",
      "line": 353,
      "id": "duplicate-work|outbound-data|ls-remote-full-env-no-flags",
      "rule": "outbound data",
      "note": "High: synced copy - same full-env, unflagged ls-remote executing session-planted git config; same fix."
    }
  ],
  "advisories": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 587,
      "note": "SESSION_SAFE_GIT_FLAGS do not reset remote.origin.uploadpack (probe: executed, with an empty env), core.askPass, core.gitProxy, ext:: transport or filter drivers; not a blocker because gitResult's env is now the minimal allowlist."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/attempts.mjs",
      "line": 93,
      "note": "A symlinked record FILE is read through (listRecords returned a forged token); no write-through (acquire wx refuses, rename replaces the link, rm removes the link). Read-only forgery equal to direct planting; refuse symlink/nlink!=1 like readHandedBackReceipt."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/attempts.mjs",
      "line": 62,
      "note": "TOCTOU between the lstat ancestor check and path-based mkdir/open/rename/rm (receipt writer has the same shape); winning it needs write access to .git/rig-runner, which already allows direct forgery."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 620,
      "note": "SSH_AUTH_SOCK is not allowlisted and credential.helper= resets keychain helpers, so private-origin ls-remote may fail; every traced failure path holds or throws (functional, not fail-open)."
    }
  ],
  "evidence": [
    "Reviewed c1bd4246 (fix 80051c63); template and synced runner/checkout/check-run/git-env/duplicate-work files cmp-identical.",
    "Probe: real check-run under minimalChildEnv - no JIRA/GITHUB/CLAUDE_/foreign RIG_ marker reached the DoD child; PATH and HOME present.",
    "Probe: gitResult-equivalent flags+env - planted fsmonitor not run on status; planted sshCommand not run on ssh-URL ls-remote; planted uploadpack ran with an empty env.",
    "Probe: commonDirOf, mainCheckoutRoot and check-ref-format executed none of the planted config.",
    "Probe: duplicate-work.mjs ls-remote executed planted core.sshCommand and remote.origin.uploadpack with JIRA=PROBE_JIRA GH=PROBE_GH.",
    "Probe: symlinked rig-runner/ and attempts/ refused on acquire/listRecords/register/release; symlinked record file read through, no write-through.",
    "Swept: queue/as-of.mjs runs rev-parse and diff --name-only only (no config-driven exec); runLoop continues in-process to the next attempt.",
    "No real claude binary run; one mktemp -d probe dir removed by exact path."
  ],
  "headSha": "c1bd42462ab36a8e21bc61afde350c1ddbd78050"
}
```
