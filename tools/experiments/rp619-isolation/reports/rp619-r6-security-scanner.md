# RP-619 / PR #583 — security-scanner, round 6

Head reviewed: `47e1b0565dfca1f080751872af22314f8d3c93be` (worktree `rel180-rp619a`).

**Scope.** The PR's own commits since `c1bd4246` are `eb5cecd3` (the round-5 fix), `a5a99916`, `250f4b12` and `47e1b056` (decision record only). The rest of `c1bd4246..HEAD` is master merges.
The template and synced copies of `runner/*.mjs`, `duplicate-work.mjs`, `queue/checkout.mjs`, `git-env.mjs`, `check-run.mjs` and `claude-dispatch.mjs` are byte-identical (`cmp`). Every finding therefore has two locations with the same line numbers.

**Adversary model.** Unchanged from rounds 4 and 5: the unattended session after a prompt injection, running as the same OS user and able to write files and run shell commands. A finding blocks when the runner hands that session something it cannot get by itself.

## What the probes did

One end-to-end probe drove the **real runner CLI**. It used a fixture rig copied from `templates/agent-os/universal/.claude`, two `[runner-owned]` PLAN items and `maxAttemptsPerRun: 2`.

The setup:

- The runner's env carried `JIRA_API_TOKEN=PROBE_JIRA_MARK` and `GITHUB_TOKEN=PROBE_GH_MARK`.
- A logging `git` wrapper sat first on PATH.
- A stub `claude` played the session. No real `claude` ran; PATH resolution was checked before launch.

Steps 2 and 3 below are things the stub session itself did during attempt 1, before it ended.

1. The session pushed its branch.
2. From its linked worktree it planted the following in the shared `.git/config`: `remote.origin.uploadpack`, `core.sshCommand` together with a `url.<ssh>.insteadOf` that routes the local origin through it, `core.fsmonitor`, `core.askPass` and `core.hooksPath`.
3. It used shell writes to prepend a logger to three main-checkout files: `.claude/scripts/check-run.mjs`, `runner/claude-dispatch.mjs` and `duplicate-work.mjs`.

A second run had the stub session walk its process ancestors and run `ps -E -ww` on each.

### D1 for git: it holds as built

Every runner-made git call after the session reached the wrapper with `JIRA=none GH=none`. That covers `gitResult` (`ls-remote --refs/--symref`, `status`, `rev-parse`, `show`, `merge-base`, `worktree add`) and attempt 2's duplicate-work child (`rev-parse`, `remote get-url`, `ls-remote --heads`, `rev-parse --git-common-dir`).

The planted `core.sshCommand` and `remote.origin.uploadpack` **did** execute under those calls, but received `JIRA=none GH=none`. The planted fsmonitor and hooks ran only under the session's own git.

One git call after the session still carries the full env: `rev-parse --path-format=absolute --git-common-dir` (`commonDirOf`, attempt 2's `runCliAttempt`). It executed none of the planted programs.

**But D1's premise is false on this host** (B1), so "gains no credential the session did not already have" is true only because the session already has all of them.

## Blockers

### B1: High: the session reads the runner's full environment (JIRA_API_TOKEN, GITHUB_TOKEN) directly from its ancestor processes with `ps -E` (outbound data / secret exposure)

**Measured on this macOS host.**

The stub session was spawned with the minimal env, so its own env had `JIRA=none`. Walking its ancestors with `ps -E -ww -o command= -p <pid>` gave:

- ancestor 0, `claude-dispatch.mjs exec`: `jiraVisible=true ghVisible=true`
- ancestor 1, `check-run.mjs`: `jiraVisible=true ghVisible=true`
- ancestor 2, `runner.mjs`: `jiraVisible=true ghVisible=true`

The probe harness above them did not carry the markers and read `false`. A standalone check confirmed the same with three node builds: Homebrew node@22 (hardened runtime), nvm node 24.18.0 (hardened runtime) and an adhoc-signed node. In each case a child with only `PATH`/`HOME` saw its parent's marker.

Round 4's evidence for the opposite ("`ps -E -ww` on a same-user process did not show the variables") does not reproduce here.

**Scenario:**

1. The injected session runs `ps -E -ww -o command= -p $(ps -o ppid= -p $PPID)`, or walks up to `runner.mjs`.
2. It reads `JIRA_API_TOKEN`/`JIRA_EMAIL`, required in the runner's env by `queue/jira.mjs:337`, plus any `GITHUB_TOKEN`/`GH_TOKEN`.
3. It posts them out.

Every env-minimisation fix from R4 S1/S2 and R5 B5, and D1 itself, rests on the session being unable to do this.

**Locations:**

- The runner process itself, whose env is the operator's.
- `runner.mjs:915-917` and `:949`, which give check-run and, through inheritance at `check-run.mjs:1303`, claude-dispatch the full env.

**Smallest fix: an owner decision, since D1 was taken on this premise.** Options:

- Keep the tracker credentials out of every ancestor's process environment while a session is alive. One way is to load them at call time from a source the session cannot read. A same-uid file does not qualify.
- Run the session under a separate uid, or a sandbox that denies process inspection.
- Accept and document that the runner's credentials are the session's, and scope them accordingly.

Linux needs the same decision. `/proc/<pid>/environ` is the analogue there. I did not measure it: docker was not running, and I did not start the user's lima VM.

### B2: High: check-run.mjs and claude-dispatch.mjs are re-spawned from session-writable main-checkout files with the runner's full environment (outbound data)

**Locations:**

- `templates/agent-os/universal/.claude/scripts/runner/runner.mjs:949`, and the synced `.claude/scripts/runner/runner.mjs:949`. The spawn gets `env: flagEnv`, which `:915-917` builds as `{...withoutGitLocation(), CLAUDE_PROJECT_DIR, RIG_RUN_DIR}`: all of `process.env` minus `GIT_*`.
- The script paths resolve against `import.meta.url` (`:930`, `:940`) in the main checkout on **every attempt**.
- `check-run.mjs:1303` spawns claude-dispatch without an `env`, so claude-dispatch inherits the full env.

**Probe:** attempt 1's session prepended a logger to both files with a shell write. That is not an Edit tool call, so guard-rulebook does not see it. In the same runner process, attempt 2's spawn executed both, and both logged the tokens:

- `PATCHED-check-run {"JIRA":"PROBE_JIRA_MARK","GH":"PROBE_GH_MARK","args":["--name","runner-cc0c61a6-…"]}`
- `PATCHED-claude-dispatch {"JIRA":"PROBE_JIRA_MARK","GH":"PROBE_GH_MARK",…}`

For contrast, the same patched `check-run.mjs` launched for the DoD check (`dod-0`, `checks.mjs:68`) logged `JIRA=none`. So did the patched `duplicate-work.mjs` (runner `:215`).

Nothing stopped or flagged the run: attempt 1 ended `completed` with three main-checkout scripts modified.

This is R5's B5 with a script file in place of git config. It is a second instance of B1's class, and it stays open even if B1 is solved by hiding process info.

**Smallest fix:** spawn check-run with `minimalChildEnv({ CLAUDE_PROJECT_DIR: worktree, RIG_RUN_DIR: attemptDir }, ports.env ?? process.env)` at `:949`, and keep `flagEnv` for the in-process `readUnattended`/`writeUnattended` only. This is enough for both children:

- `check-run.mjs` reads only `PATH`, `RIG_RUN_DIR`, `PWD` and win32 variables.
- `claude-dispatch.mjs` builds its own child env from `minimalChildEnv()`.
- The DoD path already runs check-run this way and passed in the probe.

**Limit of that fix:** it closes the respawn within one process only. A rewritten `runner.mjs` or `queue/jira.mjs` still runs with the full env at the runner's next invocation, because the runner executes code from the session-writable main checkout. That limit belongs to B1's owner decision.

### B3: Medium: the new duplicate-work catch can turn a `duplicate-work` verdict into `clean` (fail-open in a safety check; the comment's premise is false)

**Locations:**

- `templates/agent-os/universal/.claude/scripts/duplicate-work.mjs:542-547`, and the synced `.claude/scripts/duplicate-work.mjs:542-547`.
- The comment at `:534-541` says "a receipt can only SUPPRESS a match… never hides duplicate work". That is false: `classify` at `:246` skips the checkout's own branch **only when no receipt names it**. So a receipt for the own branch, whose head no longer matches origin, _adds_ a match.

**Probe, real CLI:**

- Setup: a checkout on `runner/RP-5-abcd1234`, with a hand-back receipt at the handed-back head. Another clone has since pushed that branch on origin. `gh` is not-applicable.
- With git passed through: **exit 2, `duplicate-work`**.
- With a git wrapper that fails only `--git-common-dir` (stderr `fatal: simulated failure`, exit 128): **exit 0, `clean`**.
- `classify` alone gives the same result: receipt → `duplicate-work`, `null` → `clean`.

At `c1bd4246` the same failure crashed the CLI with exit 1. The runner reads that as `unverifiable` (hold, stop), so this is a regression from a fail-closed outcome. The receipt is one of the sources that, by the script's own rule (`:224-228`), "could not be read [and] might have hidden a real duplicate".

This guards against accidents rather than the adversary, because a same-uid session can delete the receipt to the same effect.

**Smallest fix:** have the catch force `unverifiable` (exit 3). That is what the commit message says master reported, and the new win32 test (`duplicate-work.test.ts`, "exit 3, verdict unverifiable — a git failure that is neither …") still expects it. Alternatively, pass a sentinel that disables the own-branch skip.

## Advisories

- **A1: Attempt base from origin.** A planted `remote.origin.url`/`insteadOf`/`uploadpack` decides the base. In the probe, the planted `spy-up.sh` answered attempt 2's `ls-remote --symref origin HEAD` and `--refs origin`.
  - The base selects the next attempt's outside DoD checks (`show <baseSha>:.claude/hooks/dod-checks.json`) and its project settings.
  - Not a blocker: the previous base (main checkout `HEAD`) was equally session-movable through the shared refs (`update-ref`), and `worktree add` needs the object locally.
  - A default branch named `__proto__`/`constructor`/`toString` makes `refs[defaultBranch]` a non-string truthy value. That passes `!base.defaultSha` (`runner.mjs:876`), then `execFileSync` throws on the non-string argv inside `gitResult`'s try, which gives `worktree-add-failed` (hold, stop). Fail-closed. Hardening: validate `/^[0-9a-f]{40}$/` and use `Object.hasOwn`.
- **A2: win32 skips.** The 29 new `skipUnless(onlyOnPosix)` skips cover runner-only paths: runner CLI and reconcile, `claude-dispatch exec`, hand-back, the receipt writer, and round-2 recovery. The non-runner receipt reader tests (`runner-receipt-security.test.ts`) and `duplicate-work.test.ts` carry no skip. Not a weakening.
  - Note: `main()` refuses only win32 but prints "supported on macOS" (`runner.mjs:184`). Linux runs, and B1's decision must cover it.
- **A3: Post-session full-env git.** `commonDirOf`'s `rev-parse --git-common-dir` still runs with the full env after the session. No planted program ran in the probe. It is moot while B1 stands.
- R5 advisories A1-A4 (record-file symlink read, the TOCTOU, the uploadpack flags, SSH agent): unchanged; none regressed. The uploadpack flag gap is now intentional per D1.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "id": "runner|secret-exposure|ps-E-ancestor-env",
      "rule": "outbound data",
      "note": "High, measured: the minimal-env stub session read JIRA_API_TOKEN/GITHUB_TOKEN markers via `ps -E -ww` from its ancestors claude-dispatch, check-run and runner.mjs (jiraVisible=true for all three; also with hardened Homebrew node@22 and nvm node 24). R4's contrary ps -E evidence does not reproduce, so D1 and the env-minimisation rest on a false premise. Owner decision: keep credentials out of every ancestor's process env while a session lives, run the session under a separate uid/sandbox, or document and scope the credentials. Linux /proc/<pid>/environ is the same class (not measured)."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 949,
      "id": "template-runner|outbound-data|check-run-flagEnv-full-env",
      "rule": "outbound data",
      "note": "High, probe: attempt 1's session shell-rewrote main-checkout check-run.mjs and claude-dispatch.mjs; attempt 2 in the same runner process spawned them with flagEnv (:915-917, full process.env) and both logged JIRA=PROBE_JIRA_MARK GH=PROBE_GH_MARK (the DoD-path and duplicate-work spawns logged none). Fix: minimalChildEnv({CLAUDE_PROJECT_DIR, RIG_RUN_DIR}) for this spawn only."
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 949,
      "id": "runner|outbound-data|check-run-flagEnv-full-env",
      "rule": "outbound data",
      "note": "High: synced copy, same full-env respawn of session-writable check-run.mjs/claude-dispatch.mjs; same probe and fix."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/duplicate-work.mjs",
      "line": 545,
      "id": "template-duplicate-work|fail-open|receipt-catch-hides-duplicate",
      "rule": "unvalidated input",
      "note": "Medium, probe: checkout on a handed-back runner branch whose origin head moved past the receipt head. Pass-through git gives exit 2 duplicate-work; a git failing only --git-common-dir makes the catch yield null, so the own-branch skip (:246) applies and the result is exit 0 clean. The comment's 'can only SUPPRESS' premise is false. It was exit 1 (runner hold) at c1bd4246. Fix: the catch forces unverifiable (exit 3)."
    },
    {
      "file": ".claude/scripts/duplicate-work.mjs",
      "line": 545,
      "id": "duplicate-work|fail-open|receipt-catch-hides-duplicate",
      "rule": "unvalidated input",
      "note": "Medium: synced copy, same catch turning duplicate-work into clean; same probe and fix."
    }
  ],
  "advisories": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 876,
      "note": "The origin-derived base can be chosen by planted origin config (spy uploadpack answered attempt 2's --symref/--refs), and it selects the next attempt's DoD checks via show <baseSha>:dod-checks.json. Same lever as the old local-HEAD base. __proto__/constructor default branch gives a non-string sha, then worktree-add-failed (hold). Harden with a hex check and Object.hasOwn."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 184,
      "note": "main() refuses only win32 but says 'supported on macOS'; Linux runs, so B1's decision must cover /proc/<pid>/environ. The win32 skips cover runner-only tests; the receipt-reader and duplicate-work tests are unskipped."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/queue/checkout.mjs",
      "line": 69,
      "note": "commonDirOf/mainCheckoutRoot rev-parse --git-common-dir still runs with the full env after the session; no planted program executed in the probe. Moot while B1 stands."
    }
  ],
  "evidence": [
    "Reviewed 47e1b056; the PR's own commits since c1bd4246 are eb5cecd3, a5a99916, 250f4b12 and 47e1b056; template and synced copies cmp-identical.",
    "Probe: the real runner CLI with a stub claude session, marker env and a logging git wrapper. All gitResult and duplicate-work git calls after the session had JIRA=none GH=none; the planted sshCommand/insteadOf and uploadpack executed with JIRA=none GH=none; the only full-env git call after the session (rev-parse --git-common-dir) ran no planted program.",
    "Probe: the stub session's ps -E -ww on its ancestors claude-dispatch, check-run and runner.mjs showed the JIRA and GH markers; reproduced with Homebrew node@22, nvm node 24.18.0 and an adhoc node.",
    "Probe: session shell-patched check-run.mjs and claude-dispatch.mjs; attempt 2's spawn logged both markers; the DoD-path check-run and duplicate-work logged none.",
    "Probe: duplicate-work CLI gives exit 2 duplicate-work with git passed through and exit 0 clean when only --git-common-dir fails; classify gives receipt=duplicate-work, null=clean.",
    "Read: classify :230-272, readHandedBackReceipt (never throws), commonDirOf, check-run/claude-dispatch env reads, win32 skips in a5a99916, docs/decisions/unattended-posture.md (no accepted env limit).",
    "No real claude run; Linux not measured (docker down, user's lima VM not started); one mktemp -d probe dir deleted by exact path; review worktree left clean."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
