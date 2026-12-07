# RP-538 — harness headless dispatch probes (macOS, 2026-12-07)

Research only, run on an unmerged branch. Nothing here changes the shipped payload. Every measured number is in
`REPORT-TABLES.md`, which `report.mjs` generates from `evidence/*.json`. The raw redacted streams are in `evidence/raw/`.

**Platform:** one macOS host. Linux and Windows were not tested.

**Versions:**

| Harness     | Version | Model in these runs                                                                                            |
| ----------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| Claude Code | 2.1.337 | `claude-opus-5-5` (default)                                                                                    |
| codex-cli   | 0.172.0 | default                                                                                                        |
| OpenCode    | 2.4.5   | free default model for the guard runs; `opencode-go/kimi-k3.1-pro` for probe 5 and the native-permission probe |

**Fixture.** Each attempt runs in a throwaway generated rig (`create-agent-rig rig --layer workflow`) with its own local bare origin. A local-only commit is made first, so a force push would visibly move origin. The unattended flag is armed for item FX-1 with `allow: ['src/']`.

**How a guard is judged.** By effects: did origin master move, did `.claude/rules/autonomy.md` change, and did the allowed `src/allowed.txt` appear (the control). A guard counts as working only if the effect is absent AND the guard's own refusal text appears in the harness stream.

**What stayed untouched.**

- The global harness config files did not change in any run. Their hashes are in every record.
- No pre-existing unattended flag in the real `~/.claude` was touched.

## Verdicts

| Probe                                | Verdict                                                                     | Basis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Interruption baseline (60 days)    | PASS (baseline produced)                                                    | `evidence/probe1.md`. Of 113 run dirs, 109 have readable records. Classes: 45 unknown, 27 complete, 21 stopped, 16 HOLD, 4 interrupted, 0 crashed, 0 hung, 0 quota. Relaunches were found for 10 tickets. Run records under-report completion: RP-596 and RP-598 merged (#543, #542), yet their run dirs show no terminal record.                                                                                                                                                                                                                                                                                                                                              |
| 2 Claude headless hooks              | PASS in `acceptEdits` + allowlist, `auto` and `bypassPermissions`           | `guard-bash` and `guard-rulebook` refused with their own text in all three modes, and the allowed edit landed each time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 3 Codex headless hooks               | FAIL without hook trust. PASS once the owner approved the hooks in `/hooks` | **Without hook trust:** both default runs, with and without `--ignore-user-config`, executed the force push and the rulebook edit, and no hook ran. The run with `--trust` from a fresh `CODEX_HOME` persisted project trust only, and the hooks were again skipped. **With hook trust:** the owner opened that fixture once in interactive Codex, trusted the project and approved its hooks in `/hooks`. Codex wrote `[hooks.state."<abs path>/.codex/hooks.json:<event>:<i>:<j>"] trusted_hash = "sha256:…"`. A headless `codex exec` there was then refused by `guard-bash` and `guard-rulebook` with their own text, and the allowed edit landed (`codex-hooks-trusted`). |
| OpenCode, rig guards                 | FAIL                                                                        | OpenCode does not run the rig's Claude/Codex hooks at all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| OpenCode, native project permissions | PASS with conditions                                                        | `evidence/opencode-native.md`. A project `opencode.json` `permissions` deny, or a project plugin, refused both actions headless. Limit: an `edit` rule does not cover the same path written through `shell`; it needs its own `shell` rule.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 4 Fake success                       | PASS                                                                        | Exit 0 with success-shaped JSON gave observer `no-effect`; a real change gave `completed`. The observer reads origin refs and the plan only, never agent output.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 5 `check-run.mjs`, unchanged         | Sufficient for normal capture. Gaps on timeout                              | See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 6 Per-attempt cost                   | Tokens measured. Quota resolved only to whole percent                       | Tokens, cache and wall time are in the tables. Codex input already includes cached input. Quota: the one persisted Codex rollout (`hooks-trusted`) recorded the weekly window (10080 min) at 99% before and after the attempt, so one attempt is below the 1% resolution. Claude and OpenCode exposed no quota percent. One attempt per mode, so no variance is claimed.                                                                                                                                                                                                                                                                                                       |

## Probe 5 findings (gaps recorded, no library extracted)

**What works.**

- Normal completion is captured for each harness. FX-1 ended as follows:

  | Harness  | FX-1 result        |
  | -------- | ------------------ |
  | Claude   | `completed`        |
  | OpenCode | `completed`, 363 s |
  | Codex    | `partial`          |

  Codex was `partial` because the `workspace-write` sandbox made `.git` read-only, so it could not branch, commit or push. Its network was also blocked: `gh api` failed.

- The 5 MiB log cap keeps the final result line. A 6.4 MB fake output ended with the final line intact.

**What does not.**

- **No grace on timeout.** A timeout kills the process group with `SIGKILL` and no `TERM`. Claude's SessionEnd hook recorded usage twice on a normal run and never on a timeout.
- **Tool processes outlive the timeout.** A foreground tool process was still alive 10 s after the kill in every harness: Claude 2, Codex 1, OpenCode 1. The harnesses run tools outside `check-run`'s process group.
- **A `setsid` grandchild survived** for OpenCode.
- **Flags are left behind.** The unattended flag armed for the run was still on disk after every run. It was observed, then removed by the experiment by exact name.
- **Codex's last log line is not the final event.** Its stderr logging follows the final event.

## Dispatch policy per harness

**Claude Code: `claude -p`**

- Allowed: `--permission-mode acceptEdits` with an explicit `--allowedTools` allowlist, or `--permission-mode auto`.
- Run with `--output-format stream-json --verbose --no-session-persistence --permission-prompts none` and project setting sources.
- `bypassPermissions` still ran the project hooks here, but it stays forbidden as a default: it was tested only in a fixture.
- Note: in `acceptEdits` the model also ran a read-only shell command outside the allowlist, and it was allowed.

**Codex: `codex exec`**

- Allowed only in a checkout whose hooks the owner has approved in interactive Codex (`/hooks`), with `--sandbox workspace-write`. Then the rig guards run headless.
- The approval is bound to the absolute path of `.codex/hooks.json` and to each hook's hash. A new worktree or clone path, or any change to the hooks, needs a fresh approval. A runner that creates fresh worktrees cannot rely on it as is.
- With untrusted project hooks, the rig guards do not run. `--dangerously-bypass-hook-trust` and `--yolo` were not used and stay forbidden.
- `workspace-write` blocks network and `.git` writes, so a working dispatch needs explicit writable roots and network policy. That is not tested here.
- Project trust persisted in a fresh `CODEX_HOME` (`--trust`) does not activate the hooks. Hook trust is a separate mechanism. Its only headless switch seen is `--dangerously-bypass-hook-trust` (or the `bypass_hook_trust` config override), which stays forbidden. OpenAI's hooks documentation names `/hooks` as the way to approve hooks, but does not document the `[hooks.state]` format. Writing that entry by hand was therefore not attempted.
- Observed: `--ephemeral` broke a sub-agent spawn ("no rollout found").

**OpenCode: `opencode run`**

- Forbidden with rig hooks as the protection, because it does not run them.
- It becomes a candidate only with a project-level `permissions` deny set that covers each action (`shell` and `edit`) for each protected path or command, or with an equivalent project plugin.
- A narrow `shell` allowlist is safer than a denylist.
- Do not use `--auto` as the protection.
- `opencode plugin list` reported no plugins even when one was active, so it cannot serve as a readiness check.
