# RP-619: credential threat model for the runner session (measurements and design options)

Head read: `47e1b0565dfca1f080751872af22314f8d3c93be` (worktree `rel180-rp619a`). No repository file was changed. No real `claude` session ran.

**Host:**

- macOS 27.2.1, uid 501 (admin group).
- Claude Code 2.1.346.
- Node: `~/.local/bin/node` v22.23.2 (hardened runtime), nvm v24.18.0, Homebrew node@22 v22.22.1.

**Probe hygiene:**

- One `mktemp -d` (`/var/folders/h2/.../tmp.CNWU0IwNJR`), deleted by exact path and confirmed gone.
- Every session-simulating probe (§1, §2, the `sandbox-exec` runs and the cross-uid read) ran under `env -i` with only the runner allowlist (`PATH HOME TMPDIR LANG USER`). The read-only Q4 checks and the string extraction from the Claude binary ran in the normal shell.
- The string extraction wrote `claude --help` and binary-string listings to the session scratchpad, outside the repository.
- Every observer printed booleans, byte counts, marker counts or exit codes, never `ps -E`, `env` or file contents.
- The review worktree had two pre-existing uncommitted test edits (`test/template/duplicate-work.test.ts`, `runner-cli.test.ts`). They are not from this task, and the committed head is what was read.

## 1. Can a minimal-env, same-uid process reach the credentials directly? Yes, all of them

Setup: real HOME, `env -i` with the 5 allowlisted vars only. The probe saw env keys `HOME LANG PATH PWD SHLVL TMPDIR USER _`.

| Target                                                     | Result                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<operator Jira env file>`                                 | readable=true, <n> bytes, 1 `JIRA_API_TOKEN=` line                                                                                                                                                                                                                                     |
| `<second operator Jira env file>` (a second Jira env file) | readable=true, <n> bytes, 1 `JIRA_API_TOKEN` line                                                                                                                                                                                                                                      |
| `<gh hosts file>`                                          | readable=true, <n> bytes, 0 `oauth_token` lines, so gh keeps its token in the keychain                                                                                                                                                                                                 |
| `gh auth token` (20 s timeout)                             | **exit 0**, stdout non-empty (not printed), no prompt, no timeout                                                                                                                                                                                                                      |
| `gh auth status --hostname github.com`                     | exit 0                                                                                                                                                                                                                                                                                 |
| git push credential                                        | origin is SSH (`git@github.com`). the operator SSH private keys exist and are readable. `SSH_AUTH_SOCK` is absent from the env but discoverable through `launchctl getenv`. Unmeasured: whether the keys are passphrase-protected, which key pushes, and whether the agent holds keys. |

**Plainly:** moving the tokens out of the ancestors' process environment does **not** close B1 on its own. The session reads the Jira token from either env file and gets the gh token from the keychain through `gh auth token`, with no ancestor involved. The push credential is SSH-based rather than a repo-scoped token, and the session holds push access by design.

## 2. `node --env-file` and `delete process.env.X` against `ps -E -ww`

**Harness.** A parent node process got three markers through its real exec env (`REALKEEP/REALDEL/REALOVR`) and three through `--env-file` (`FILEKEEP/FILEDEL/FILEOVR`).

1. A minimal-env observer counted markers in `ps -E -ww -o command= -p <pid>`, before and after the parent ran `delete` on one of each kind and overwrote another.
2. The parent then spawned two children: one with `{...process.env}` (the shape of `flagEnv`, `runner.mjs:915-917`) and one with the minimal env.

The same result came from all three node builds:

| Observed process                      | REALKEEP | REALDEL | REALOVR | FILEKEEP | FILEDEL | FILEOVR |
| ------------------------------------- | -------- | ------- | ------- | -------- | ------- | ------- |
| parent, before mutation               | 1        | 1       | 1       | **0**    | 0       | 0       |
| parent, after `delete`/overwrite      | 1        | **1**   | **1**   | 0        | 0       | 0       |
| child spawned with `{...process.env}` | 1        | 0       | 0       | **1**    | 0       | 0       |
| child spawned with the minimal env    | 0        | 0       | 0       | 0        | 0       | 0       |

The in-process check confirmed that `process.env.FILEKEEP` held the value and that `delete` removed the key in-process.

**What the table shows:**

- `--env-file` values never appear in that process's `ps -E`, which shows only the exec-time env block.
- `delete` or overwrite of a real exec-env var does **not** remove it from `ps -E`.
- Any child spawned with a spread of `process.env` carries the file-loaded values in its **own** exec env, where `ps -E` shows them.

So `--env-file` (or an in-process file read) helps only if **every** child that lives while a session is alive gets an explicit minimal env. Today check-run (`:949`) and, through it, claude-dispatch do not.

## 3. What Claude Code itself can enforce for `claude -p`

**Evidence tiers.** Every row below is cited to one of four sources:

- **[H]** `claude --help`, 2.1.346.
- **[D]** `sdk-tools.d.ts` in the installed package.
- **[S]** a settings or message string embedded in the installed native binary, 2.1.346. These are product text, but not a docs page.
- **[P]** a fragment of the embedded macOS SBPL profile. These are implementation hints from a string table, and the full profile cannot be reconstructed from them.

The binary names `https://code.claude.com/docs/en/sandboxing.md` as the sandboxing reference. That page was not fetched.

**What the runner passes today** (`claude-dispatch.mjs:63-91`):

- `-p --output-format stream-json --verbose --max-turns N --permission-mode <acceptEdits|auto>`
- `[--allowedTools …]`
- `--setting-sources project,local --strict-mcp-config --mcp-config <empty> [--max-budget-usd]`
- spawned with `minimalChildEnv` (`:374-378`)

There is no `--settings`, no `--disallowedTools` and no sandbox configuration. Project settings come from the session-writable worktree.

| Capability                                    | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Source                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Turn the sandbox on                           | Settings only. No CLI flag exists. "To sandbox sessions, set sandbox.enabled to true in settings."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [S]; [H] lists no `--sandbox` |
| How a `-p` run gets it                        | `--settings <file-or-json>`, "Settings file or JSON string to load more settings from". `--restricted` text: "managed settings and --settings still apply". `--setting-sources` takes only `user, project, local`. `--permission-mode` does not configure the sandbox.                                                                                                                                                                                                                                                                                                                                                                                                    | [H]                           |
| Project settings cannot loosen it             | Partial. "When managed settings or a --settings file set allowUnsandboxedCommands: false, or managed settings set network.allowManagedDomainsOnly: true, values from project settings (.claude/settings.json and .claude/settings.local.json) are ignored." That sentence is the tail of one key's description, and which key it describes is not known. Also "[sandbox] filesystem grants restricted to trusted settings tiers … (grants from repository settings are still ignored)", and "[sandbox] excludedCommands restricted to trusted settings tiers". Whether a worktree `sandbox.enabled: false` overrides `--settings`: **not found**. Option A depends on it. | [S]                           |
| Close the model's escape hatch                | The Bash tool has `dangerouslyDisableSandbox?: boolean`. "Set this to true to dangerously override sandbox mode and run commands without sandboxing." Closed by `allowUnsandboxedCommands: false` (above) and by `failIfUnavailable`: "Sandbox is required (sandbox.failIfUnavailable) … Running it outside the sandbox (dangerouslyDisableSandbox) is not allowed either." Also "Refusing to start without a working sandbox (see sandbox.failIfUnavailable)."                                                                                                                                                                                                           | [D], [S]                      |
| Deny filesystem reads of given paths          | Yes for sandboxed **commands**: `sandbox.filesystem.denyRead`, plus `allowRead`, described as "Paths to re-allow reading within denyRead regions. Takes precedence over denyRead". The built-in credential list covers "SSH, AWS, Google Cloud, Azure, Okta, Vault, Terraform, GnuPG and Claude Code's sign-in tokens", default "standard". It names **neither gh nor any Jira env file**, so both need explicit `denyRead`.                                                                                                                                                                                                                                              | [S]                           |
| Deny reads by the file tools (Read/Edit)      | `permissions.blockReadsOutsideWorkingDirectories`: "Reads outside the working directories are blocked". `permissions.blockWritesOutsideWorkingDirectories` likewise for writes. A string also names "a Read rule or a sandbox read-deny setting" as two separate things. Whether `sandbox.filesystem.denyRead` itself covers the Read tool: **not found**.                                                                                                                                                                                                                                                                                                                | [S]                           |
| Deny `ps` / process inspection                | **Not found** as a setting. [P] contains `(allow process-info* (target same-sandbox))`. The string `(sysctl-name-prefix "kern.procargs")` also exists in the binary, but it sits among unrelated strings, so its rule context is unknown. The `sandbox-exec` measurement below is the evidence: a process-info restriction of that shape does not stop the read. Unmeasured against a real Claude sandbox.                                                                                                                                                                                                                                                                | [P]                           |
| Restrict network                              | `network.allowedDomains` ("Each entry must be reachable via `network.allowedDomains`"), `network.deniedDomains`, `network.strictAllowlist`. Whether SSH push to github.com works through the sandbox proxy: **unmeasured**.                                                                                                                                                                                                                                                                                                                                                                                                                                               | [S]                           |
| Keychain (`gh auth token`) inside the sandbox | Keychain access is a Mach IPC call, not a file read. An `allowMachLookup` key exists, which suggests mach-lookup is restricted by default. Whether `security`/gh can reach the keychain from a sandboxed command: **not found; unmeasured**.                                                                                                                                                                                                                                                                                                                                                                                                                              | [S] key name only             |
| A bad settings file                           | "Settings files that fail validation are silently ignored in this mode" (`-p`). A malformed `--settings` file would therefore start an **unsandboxed** session. Whether the stream-json init event reports sandbox status: **not found**.                                                                                                                                                                                                                                                                                                                                                                                                                                 | [H]                           |

**Discriminating measurement: what process-info restrictions do and do not stop.**

- I used `sandbox-exec` with hand-written profiles. These are approximations, not Claude's profile.
- A sandboxed python3 ctypes reader called `sysctl(CTL_KERN, KERN_PROCARGS2, <out-of-sandbox same-uid parent>)`.
- `/bin/ps` itself could not be used: it is setuid and refused exec under `sandbox-exec` ("Operation not permitted"), and a copied `ps` is killed (exit 137).

| Profile                                                                                 | sysctl rc / errno | real-env marker read |
| --------------------------------------------------------------------------------------- | ----------------- | -------------------- |
| no sandbox                                                                              | 0 / 0             | 1                    |
| `(allow default)`                                                                       | 0 / 0             | 1                    |
| `(deny process-info*)(allow process-info* (target same-sandbox))`, the rule seen in [P] | 0 / 0             | **1**                |
| the previous profile + `(deny sysctl-read (sysctl-name-prefix "kern.procargs"))`        | -1 / EPERM        | 0                    |

So a `process-info*` restriction of the shape seen in [P] does not hide ancestors' env. Only a `kern.procargs` sysctl deny does, and whether Claude's profile has one is unknown. Treat Claude's sandbox as **not** closing B1's `ps -E` path until a real sandboxed `claude -p` run shows otherwise.

In the same harness, a `(deny file-read* (subpath <realpath>))` profile refused `cat` (exit 1), and the unsandboxed control read the marker. The path must be the resolved `/private/var/...` spelling.

## 4. Separate uid: what it would take

**Measured (read-only):**

- `sudo -n true` gave exit 1, so a password is needed and nothing can be set up unattended.
- `dscl`, `sysadminctl` and `su` are present.
- The operator home's mode bits are `drwxr-x---+`. It carries an ACL (`+`) that was not read, so whether another standard user could list it is unmeasured.
- A uid-501 raw `sysctl(KERN_PROCARGS2)` read of another uid's process failed with **EINVAL**: pid 1 (root), syslogd (root) and WindowServer (`_windowserver`). The same call on a uid-501 process succeeded.
- The direction option B needs, a standard user reading uid 501's processes, was not measured: no second standard user exists and none was created. `/bin/ps` is setuid root (`-rws`), so this raw-sysctl result says nothing about `ps -E` across uids. That case is unmeasured too.

**Requirements:**

1. A dedicated standard account (`sysadminctl -addUser`, which needs admin plus sudo).
2. A sudoers rule letting the runner launch **and signal** processes as that user, because check-run's timeout kill cannot signal another uid otherwise.
3. The account's own Claude Code login: per-user keychain OAuth, or an `apiKeyHelper`.
4. The account's own push credential, ideally a repo-scoped deploy key. This is a gain over today.
5. The account's own clone instead of a linked worktree, because a linked worktree shares the operator's `.git`.
6. ACLs on the run and attempt directories so both uids can use them.
7. A separate design for Linux.

**Feasibility:** the runner code can stay zero-dependency (it would spawn `sudo -u`). But setup needs root and per-machine admin steps that an `npx` install cannot perform (AGENTS.md "Repo-specific rules" 3). This is an operator-provisioned mode, not something the tool installs.

## Design options

|                                   | (A) harness sandbox + credential hygiene                                                                                                                                                                                                                                                                                                                                                                                                            | (B) separate uid                                                                                                                                                                                                       | (C) stated threat model: trusted items only, session ≡ operator credentials                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **B1 (credential exposure)**      | Partly closed, if all three hold. (1) The runner loads Jira credentials in-process (`--env-file` or a file read) and every child gets the minimal env while a session lives, per §2. (2) `--settings` sets `sandbox.enabled`, `failIfUnavailable`, `allowUnsandboxedCommands:false`, `denyRead` on both Jira env files and `~/.config/gh`, and `blockReadsOutsideWorkingDirectories`. (3) The runner refuses to launch on an invalid settings file. | Expected closed by OS permissions, but unmeasured in the direction that matters. Measured only: uid 501 reading other uids via raw sysctl (EINVAL). Unmeasured: setuid `ps -E` across uids and access to the home ACL. | Not closed. It is **declared**: the session holds the Jira token, the gh token and the SSH push access (all measured reachable in §1), plus anything else in `~`. "Trusted" must cover the item text **and everything the session reads**: repository content, tracker comments, fetched pages. Otherwise C explicitly accepts R6's adversary, the prompt-injected session. Cheap mitigation: scope the credentials (a least-privilege Jira token, a repo-scoped push key). |
| **Residual**                      | Keychain gh token (unmeasured). The SSH key or agent must stay usable for push, so the session can push to every repo that key authorizes. github.com stays an exfiltration channel. The main `.git` must stay writable for commits, so config planting (R5 B5 / D1 class) remains. `kern.procargs` is probably still allowed ([P]); if so, hygiene alone carries B1.                                                                               | Network is unrestricted. The session can push to whatever the deploy key authorizes. World-readable operator files. Its own Claude auth.                                                                               | Everything uid 501 can do, reduced only by credential scoping.                                                                                                                                                                                                                                                                                                                                                                                                              |
| **B2 (rewritten-script respawn)** | Whether sandboxed shell writes outside the working directory are refused: **not found** in the quoted text. `permissions.blockWritesOutsideWorkingDirectories` is quoted for writes; its coverage of Edit versus shell is not stated. Unmeasured with real claude. Still apply R6's minimal-env fix at `:949`.                                                                                                                                      | Closed by ownership if the session has its own clone and no write access to the operator checkout.                                                                                                                     | Credentials moot, but **persistence** stays: a rewritten `check-run.mjs`/`runner.mjs` runs on the operator's later runs. Needs the integrity pair below.                                                                                                                                                                                                                                                                                                                    |
| **Complexity**                    | Medium-high: `--settings` generation and argv/digest/test changes, credential loading, every child spawn audited, and a real sandboxed `claude -p` measurement this task was not allowed to run.                                                                                                                                                                                                                                                    | High: root setup, sudoers, a second login, a clone model change, cross-uid kill, Linux parity.                                                                                                                         | Low: a decision record, runner docs, a start-up statement, credential-scoping guidance, plus two small code changes.                                                                                                                                                                                                                                                                                                                                                        |
| **1.8.0 cost**                    | Several gate rounds plus an unrun measurement. Does not fit 1.8.0.                                                                                                                                                                                                                                                                                                                                                                                  | Out of scope for 1.8.0; operator-provisioned mode later.                                                                                                                                                               | One round.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

**The integrity pair for B2, under any option.** This is a design; none of it is measured.

1. R6's fix: spawn check-run with `minimalChildEnv({ CLAUDE_PROJECT_DIR, RIG_RUN_DIR })` at `runner.mjs:949`. Keep `flagEnv` only for the in-process flag read/write.
2. Hash pin: at runner start, sha256 every module the runner will spawn or import later. That covers `check-run.mjs`, `runner/claude-dispatch.mjs`, `duplicate-work.mjs` and the `runner/` set. Re-hash before every respawn and after every attempt. On any mismatch, hold and stop, naming the files.
3. Optionally, a post-attempt `git status --porcelain -- .claude` on the main checkout, holding when dirty. It catches R6's probe exactly: three shell-patched files, attempt ended `completed`.

**Limits of the pair:**

- It is same-uid detection, not prevention.
- There is a check-to-spawn gap. It matters only if a session process survives its attempt, and survivor reaping is still an open item.
- It cannot catch a rewrite that runs at the **next invocation** (a rewritten `runner.mjs` or `queue/jira.mjs` loads with the full env before any hash is taken), unless start-up compares against a reference the session cannot write. `.claude/.rig-manifest.json` and local refs are session-writable. Under C, state this limit; under B, ownership closes it.

## Recommendation

**Choose (C) for 1.8.0**, together with the integrity pair (minimal env at `:949`, hash pin plus dirty-checkout hold).

1. Record in a decision record that the preview runs `[runner-owned]` items only when the item text **and** everything the session will read are trusted. Alternatively, record that a prompt-injected session (R6's adversary) is an accepted risk.
2. Record that the session is treated as holding the operator's Jira token, gh token, SSH push access and Claude login. §1 is the evidence: all are reachable without any ancestor. Tell operators to scope them: a least-privilege Jira token and a repo-scoped push key.
3. Record that D1's "gains no credential the session did not already have" is true because the session already has them.

(A) is the follow-up path, gated on the real sandboxed-`claude -p` measurement this task could not run. That measurement must cover `kern.procargs` of an ancestor, `gh auth token`, and SSH push through the sandbox. Consider also moving the push out of the session (the runner pushes after the attempt), which removes the push credential from the session under every option. (B) is worth it only if untrusted items must ever run.

Until the owner records (C), or another option lands, B1 and B2 stand as R6 reported them.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "id": "runner|secret-exposure|ps-E-ancestor-env",
      "rule": "outbound data",
      "note": "Re-measured and widened: beyond ps -E of ancestors, a minimal-env same-uid process reads <operator Jira env file> (<n> bytes) and <second operator Jira env file> (<n> bytes), each with a JIRA_API_TOKEN line, gets the gh token via `gh auth token` (exit 0, keychain-backed, hosts.yml has no oauth_token), and can read all 3 non-.pub ~/.ssh/id_* files (passphrase and agent state unmeasured). Moving credentials out of ancestor env does not close it alone. A process-info* sandbox restriction does not hide ancestor env (KERN_PROCARGS2 read succeeded under it; only a kern.procargs sysctl deny refused it). Needs the owner's decision: recommended (C). Trust must cover the item and everything the session reads, or the injected-session case is accepted. The session is treated as holding the operator credentials, which should be scoped, and this is recorded in a decision record."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 949,
      "id": "template-runner|outbound-data|check-run-flagEnv-full-env",
      "rule": "outbound data",
      "note": "Unchanged at 47e1b056: check-run, and through it claude-dispatch, spawn with flagEnv (:915-917, a {...process.env} spread). Measured: a child spawned with a process.env spread carries even --env-file-loaded values in its own ps -E. Fix: minimalChildEnv({CLAUDE_PROJECT_DIR, RIG_RUN_DIR}) at :949, plus a hash pin re-checked before every respawn, holding on mismatch."
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 949,
      "id": "runner|outbound-data|check-run-flagEnv-full-env",
      "rule": "outbound data",
      "note": "Synced copy (cmp-identical), same full-env respawn of session-writable scripts; same evidence and fix."
    }
  ],
  "advisories": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/claude-dispatch.mjs",
      "line": 79,
      "note": "If option (A) is chosen: the sandbox is settings-only. Project settings come from the session-writable worktree (--setting-sources project,local). It must arrive via --settings with allowUnsandboxedCommands:false and failIfUnavailable, plus explicit denyRead for gh and the Jira env files, which the built-in list omits. `claude -p` silently ignores a settings file that fails validation, so the runner must validate it before launch."
    }
  ],
  "evidence": [
    "Read 47e1b056: claude-dispatch.mjs buildClaudeArgv :54-91 and spawn :374-378; minimalChildEnv allowlist :336; runner.mjs flagEnv :915-917 and spawn :949 (template and synced copy cmp-identical); jira.mjs requireCredentials :336-354; R6 report.",
    "Q1, env -i with 5 vars and real HOME: both Jira env files readable with a JIRA_API_TOKEN line; gh hosts.yml readable with 0 oauth_token lines; `gh auth token` exit 0 with non-empty stdout (not printed); 3/3 non-.pub ~/.ssh/id_* files readable; origin is SSH.",
    "Q2, node v22.23.2, v24.18.0 and Homebrew v22.22.1, identical results: --env-file markers 0 in the parent's ps -E; delete/overwrite of exec-env markers still 1; a {...process.env} child shows the env-file marker 1; a minimal-env child 0.",
    "Q3: claude --help 2.1.346; sdk-tools.d.ts dangerouslyDisableSandbox; settings strings embedded in the installed binary, quoted in the report; SBPL fragment process-info* same-sandbox; a kern.procargs sysctl-prefix string of unknown rule context. sandbox-exec approximation: a process-info* deny does not stop a KERN_PROCARGS2 read of an out-of-sandbox same-uid pid; a kern.procargs sysctl-read deny gives EPERM. No real claude run, so Claude's own sandbox is unmeasured.",
    "Q4: sudo -n exit 1; raw-sysctl KERN_PROCARGS2 from uid 501 gives EINVAL for root and _windowserver pids and succeeds on the same uid. The standard-user to uid-501 direction and setuid ps -E across uids are unmeasured; no user was created.",
    "R6 B3 (duplicate-work catch fail-open) was not re-examined in this task; its absence from the blockers above is not a resolution.",
    "One mktemp -d probe dir, deleted by exact path; no repository file changed; marker values only; no credential, env or config contents printed."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
