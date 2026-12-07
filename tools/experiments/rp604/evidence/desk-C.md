# RP-604 desk check C — runner/orchestrator candidates

| Candidate                                      | D1   | D2   | D3   | D4   | D5   | D6   |
| ---------------------------------------------- | ---- | ---- | ---- | ---- | ---- | ---- |
| Rove (Sma1lboy/rove)                           | pass | pass | pass | pass | pass | FAIL |
| no_human (no-human-ai/no_human)                | FAIL | –    | –    | –    | –    | –    |
| Claude Code scheduled tasks + `/loop` (native) | FAIL | –    | –    | –    | –    | –    |
| Codex multi-agent V3 (native, codex-cli)       | FAIL | –    | –    | –    | –    | –    |

First disqualifier per candidate:

- **Rove** — D6: the basic case needs a persistent background daemon ("Daemon: owns your session list, worktrees, and issue store. Starts automatically...", `docs/CONCEPTS-PROCESSES.md:21-22`, Sma1lboy/rove@ff5290a0) plus a separate PTY-host process; every CLI verb is a thin client issuing `daemon.request(...)` RPCs. (D1-D5 all pass: separate `claude`/`codex`/`opencode` CLI spawns; completion gated on externally-observed PR `checkState`, not agent self-report; `rove open <dir>` runs a task in-place at an operator-named existing checkout with no worktree created; bounded SIGTERM-then-SIGKILL shutdown; documented native Windows support.)
- **no_human** — D1: `SUPPORTED_BACKENDS = ("claude", "codex", "local")` — no OpenCode backend exists anywhere in source or docs. Evidence: `src/no_human/agent/backend.py:277` (no-human-ai/no_human@cdcbd0af).
- **Claude Code scheduled tasks + `/loop`** — D1: native, single-vendor by definition; `/loop` only re-runs prompts inside a Claude Code session. Evidence: code.claude.com/docs/en/scheduled-tasks.
- **Codex multi-agent** — D1: native, single-vendor by definition; a "Subagent" is "a delegated agent that Codex starts" — no Claude Code/OpenCode spawn. Evidence: learn.chatgpt.com/docs/agent-configuration/subagents. Note: "V3" _is_ real in source — `MultiAgentVersion::V3` enum variant, codex-rs/protocol/src/protocol.rs:3541-3546 (openai/codex@c464db61) — but D1 fails identically for V2 and V3.

Full evidence, facts (licence/language/release/activity/supply-chain) and permalinks: `desk-C.json`.
