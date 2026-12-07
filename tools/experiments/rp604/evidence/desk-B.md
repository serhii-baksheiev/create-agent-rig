# RP-604 Desk Check B — runner/orchestrator candidates

| Candidate       | repo                    | D1       | D2   | D3   | D4   | D5       | D6       |
| --------------- | ----------------------- | -------- | ---- | ---- | ---- | -------- | -------- |
| kandev          | kdlbs/kandev            | pass     | pass | pass | pass | pass     | **FAIL** |
| acp-bridge (#1) | allvegetable/acp-bridge | **FAIL** | –    | –    | –    | –        | –        |
| acp-bridge (#2) | xiwan/acp-bridge        | ?        | pass | pass | pass | **FAIL** | –        |
| NEEDLE          | jedarden/NEEDLE         | pass     | pass | pass | pass | **FAIL** | –        |
| Orbi            | orbi-build/orbi         | **FAIL** | –    | –    | –    | –        | –        |

`?` = inconclusive (not a fail; evaluation continued). `–` = not evaluated (stopped earlier).

**kandev** — first disqualifier **D6**: requires a continuously running backend server for basic operation (`docs/public/cli.md#L8`, `docs/run-as-a-service.md#L3`) and owns its own persistent kanban/workflow task state (`README.md#L49`, `docs/public/operations.md#L843`) — a second authority alongside the project's tracker.

**acp-bridge (allvegetable/acp-bridge, the npm-canonical "acp-bridge")** — first disqualifier **D1**: `src/daemon.ts#L258-L275,L411-L416,L1084` hard-requires `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` before starting Claude/Codex sessions — no subscription/OAuth path exists in the code.

**acp-bridge (xiwan/acp-bridge, similarly-named competitor)** — first disqualifier **D5**: `install.sh` has no Windows branch (POSIX-only), repo has zero Windows/WSL mentions anywhere.

**NEEDLE (jedarden/NEEDLE, GitHub mirror of canonical Forgejo git.ardenone.com/jedarden/NEEDLE)** — first disqualifier **D5**: `install.sh#L191-L194` only recognizes Linux/Darwin; `tmux` and `bash -c` are hard prerequisites; no Windows/WSL support anywhere.

**Orbi (orbi-build/orbi)** — first disqualifier **D1**: drives only the single `pi` CLI; Codex/ChatGPT subscription and OpenCode are consumed as Pi's own model _providers_ (`docs/providers.mdx#L439-L479`, `docs/opencode.mdx#L6-L18`), never as the separate `codex`/`opencode` CLIs.

Name ambiguity on "acp-bridge" (3+ repos share the literal name) is recorded in full, with searches tried, in `desk-B.json`.
