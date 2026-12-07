# RP-604 desk check A — runner/orchestrator candidates

| candidate         | repo                       | D1   | D2   | D3   | D4   | D5   | D6   |
| ----------------- | -------------------------- | ---- | ---- | ---- | ---- | ---- | ---- |
| claude-squad      | smtg-ai/claude-squad       | pass | pass | FAIL | –    | –    | –    |
| claw-orchestrator | Enderfga/claw-orchestrator | pass | pass | pass | pass | pass | FAIL |
| ralphex           | umputun/ralphex            | FAIL | –    | –    | –    | –    | –    |
| Archon            | coleam00/Archon            | pass | pass | pass | pass | pass | FAIL |

First disqualifiers:

- **claude-squad** → **D3**. `resolveWorktreePaths` always appends a fresh timestamp to the worktree path on every call (even for an existing branch); no operator-chosen fixed path exists. `session/git/worktree.go#L48-L70` @ 070eb938.
- **claw-orchestrator** → **D6**. Quick Start requires `clawo serve &` (a long-running local server/dashboard with its own access token) before any session/solve command runs; it also keeps its own run ledger and verification verdicts. `README.md#L85-L99` @ 155da200.
- **ralphex** → **D1**. Native executors are only Claude Code and codex; OpenCode runs only via an unofficial, unbundled wrapper (`scripts/opencode/opencode-as-claude.sh`) that disguises OpenCode's output as Claude's own stream-json protocol rather than running it as a separate client. `README.md#L11-L17,#L1151,#L1206-L1208` @ 68d26f59.
- **Archon** → **D6**. Ships its own persistent tracker: "Governance built in... stored in your own database" plus its own intake/build/merge queues (`archon-intake`, `archon-build-queue`, `archon-merge-queue`) deciding readiness/merge independently — a second authority over claims/verdicts. `README.md#L36-L38,#L97-L101` @ ae80bc45. (Passes D1-D5: separate official CLIs with own subscriptions; `until_bash` external-check completion; `worktree.enabled: false` runs in the fixed live checkout; SIGTERM→bounded grace→SIGKILL with a distinct Windows job-object path; native Windows installer + Windows-specific process termination.)

Identification note: both "claw-orchestrator" and "ralphex" collide with unrelated same-named repos (e.g. Jerrycyborg/claw-orchestrator; SmolNero/ralphex, 8 stars, inactive since March). Canonical picks above were chosen on star count, activity, and fit to "coding-agent orchestrator" / "ralph loop" runner.
