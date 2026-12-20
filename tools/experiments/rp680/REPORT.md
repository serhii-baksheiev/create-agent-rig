# RP-680 — OpenCode headless probe: does a project plugin guard a runner session

**Status:** measurement only. Nothing here ships into a generated rig, and
nothing here is a compatibility claim beyond the exact version and host below.

## What was measured, and on what

| Item     | Value                                                                |
| -------- | -------------------------------------------------------------------- |
| OpenCode | `opencode v2.5.1` (Homebrew), plugin runtime Bun 1.4.4               |
| Host     | macOS 27.2, Apple silicon                                            |
| Mode     | `opencode run --standalone --format json`, with and without `--auto` |
| Model    | `opencode/deepseek-v4.1-flash-free`                                  |
| Fixture  | a scratch git repository with one committed file and one plugin      |
| Date     | 2026-12-20                                                           |

The plugins the probes loaded are in `plugins/`; what they wrote and the
reduced session streams are in `raw/`. Paths are redacted to `<scratch>` and
`<home>`, long tool descriptions are dropped, and outputs are cut to 200
characters. Nothing else was edited.

RP-538 and RP-615 reported that OpenCode runs no rig hook. Those probes
measured the Claude Code and Codex hook wiring, which OpenCode does not read.
This probe asks the next question: whether OpenCode's own V2 plugin interface
can carry the same guards in a headless session.

## Results

| #   | Question                                                   | Observed                                                                                                                                                                                                                                                                                  | Evidence                                                    |
| --- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Does a project plugin load headless, at default trust?     | Yes. A directory under `.opencode/plugins/` with `index.ts` or `index.js` loaded with no prompt and no flag. `setup` ran before the first tool call.                                                                                                                                      | `raw/probe2-*.plugin.log` line 1, `raw/probe3-*` line 1     |
| 2   | Does it see a tool call before the tool runs?              | Yes, for `shell`, `read`, `edit`, `write`, `subagent` and `execute`: `execute.before` fired with `tool`, `input`, `id`, `agent`, `sessionID`.                                                                                                                                             | `raw/probe2-*.plugin.log`, `raw/probe5-*.plugin.log`        |
| 3   | Does throwing stop the call, and does the model learn why? | Yes. The call appears in the stream with `state.status: "error"` and the thrown message; the target file was not created; the model repeated the refusal text.                                                                                                                            | `raw/probe2-*.stream.jsonl` line 5                          |
| 4   | Can the hook decide by running a child process?            | Yes. A `node` child given the call on stdin exited 2 with a message on stderr; the hook threw that message and the call was refused.                                                                                                                                                      | `raw/probe3-*.plugin.log`, `raw/probe3-*.stream.jsonl`      |
| 5   | Is the tool-call id the same on both sides?                | Yes. `tool_use.part.id` in the stream equals `event.id` in the hook, for every call in probes 3 and 5.                                                                                                                                                                                    | `raw/probe3-*`, `raw/probe5-*`                              |
| 6   | Do a subagent's tool calls reach the hook?                 | Yes, with the subagent's own `agent` and `sessionID`. They do **not** appear in the parent's stream: the stream carried four calls, the hook saw five.                                                                                                                                    | `raw/probe5-*`                                              |
| 7   | Is there an init event naming MCP servers?                 | No. The stream has `step_start`, `text`, `tool_use` and `step_finish` only. `ctx.mcp.list()` inside `setup` returned the configured servers (none here), and `opencode mcp list` printed "No MCP servers configured".                                                                     | `raw/probe4-*.plugin.log`                                   |
| 8   | What tools does the session have?                          | Thirty names, from `ctx.tool.list()`, including `shell`, `edit`, `write`, `patch`, `create`, `delete`, `move`, `rename`, `subagent`, `webfetch`, `websearch` and three MCP readers. The model also called a tool named `execute` that is not in that list: it takes JavaScript in `code`. | `raw/probe4-*.plugin.log`, `raw/probe5-*.plugin.log` line 3 |
| 9   | What does `--auto` change?                                 | Nothing for these calls. The default `build` agent allows every action except reading `.env` files, so `shell` ran unprompted without `--auto`.                                                                                                                                           | `raw/probe3-*` (no `--auto`), `opencode debug agents`       |
| 10  | Where is usage?                                            | On every `step_finish`: `tokens.input`, `tokens.output`, `tokens.reasoning`, `tokens.cache.read`, `tokens.cache.write`, and `cost`.                                                                                                                                                       | `raw/probe2-*.stream.jsonl`                                 |
| 11  | Can global state be relocated?                             | `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` moved the config, data, state and cache paths `opencode debug paths` prints. `opencode auth list` still showed the stored credential with the data path moved.                                                  | command output, not retained                                |

## What follows for a dispatcher

1. **The guards can be the existing scripts.** A plugin that hands each call
   to `guard-bash`, `block-no-verify`, `guard-secret-file` and
   `guard-rulebook` in a child process needs no second guard implementation.
2. **Loading is not proof, so the plugin has to attest.** Result 1 says the
   plugin loads when it is present and readable. A dispatcher still has to
   know that it loaded in _this_ session. Results 1 and 5 make that checkable:
   the plugin writes one record at `setup` and one per call it judged, and the
   dispatcher compares them with the stream.
3. **The comparison runs one way.** Result 6: every call in the stream must
   have a hook record; a hook record with no stream entry is a subagent call
   and is expected.
4. **Unknown tools are refused, not passed.** Result 8: `execute` runs model
   code that can reach other tools, and whether those inner calls reach the
   hook was not measured. A closed list of understood tools, with everything
   else refused, does not depend on the answer.
5. **`--standalone` is required.** Without it the session attaches to the
   operator's background service, whose process, environment and loaded
   plugins are not the dispatcher's. Not measured against a running service;
   stated as the reason the probe never used one.

## Not measured

- Linux and Windows.
- Whether calls made from inside `execute` reach `execute.before`.
- The input shape of `patch`, `create`, `delete`, `move` and `rename`: the
  model did not call them when asked and used `write`, `edit` and `execute`.
- A plugin whose `setup` throws, and a session started while the operator's
  background service is running.
- Any provider other than the one free model, including a local server.
- Stop behaviour: whether an interrupted session ends its child processes.
  RP-615 measured that for 2.4.4 on Windows and found survivors.
