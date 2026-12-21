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

The plugins the probes loaded are in `plugins/`; what they wrote and what the
sessions streamed are in `raw/`. The files for probes 2 to 5 are **excerpts
made by hand, not complete logs**: paths were replaced by a placeholder
(`<scratch-repo>`, and `<scratch>` in one earlier file), tool descriptions and
long outputs were cut, some stream fields were dropped, and one line is cut
mid-record. The probe 5 plugin itself shortens any string over 120 characters
(`plugins/probe5-write-tools-subagent.js`). Use those files to see the shape
of a record, not to recount one. Rows 9 and 11 rest partly on command output
that was not kept.

The probe 6 and probe 7 files are different. Each `raw/probe6-*.plugin.log`
and `raw/probe7-*.plugin.log` is the whole log the plugins wrote, and each
`*.stream-summary.jsonl` is the session stream passed through one filter:
`jq -c '{type, timestamp, tool: .part.tool, status: .part.state.status}'`.
Three things about them are not what a reader would assume:

- The probe 7 files, and no probe 6 file, had the fixture's absolute path
  replaced by `<fixture>` or `<fixture2>`.
- The guard plugin's log line gained its `t` field after runs A, B and C.
  `plugins/probe6-gate-and-discovery.js` is the later version, so its lines
  in those three logs have no `t`. The marker plugins never wrote one.
- The files in `plugins/` were reformatted by this repository's formatter
  after the runs. The code is the same; the quoting and semicolons are not.

The probe 8 files follow the probe 7 rules with two differences.
`raw/probe8-M.plugin.log` is the whole log with the fixture's path replaced
by `<fixture>`. `raw/probe8-M.stream-summary.jsonl` went through a wider
filter, because the row it backs is about a call's input: it keeps the
start, finish and tool lines of the stream, and for the tool line the
`input` and `output` fields as well.

The probe 9 and probe 10 files are command output kept whole, each command
line above its output. A comment says which environment a command ran in;
the fixture's own paths are written as placeholders. The first block of
`raw/probe9-managed-path.txt` is the client's own text, found by the
pattern printed above each match. `raw/probe10-instructions.txt` is the
reply text of six sessions, taken from their streams, under a header that
describes the fixture. One line is reduced on
purpose: the operator's own `auth list` is kept only as a count of the
"No authenticated integrations" line, because the listing names the
operator's accounts. `raw/probe9-N.subscription-model.jsonl` is the one
error line of that session's stream, reduced to its `type` and `error`
fields.

Some of what the rows below say was seen on the terminal and not kept in a
file: whether the target file existed after runs A, B, C and G (rows 15, 16
and 20), and that OpenCode wrote nothing into `.opencode/` during run G.

RP-538 and RP-615 reported that OpenCode runs no rig hook. Those probes
measured the Claude Code and Codex hook wiring, which OpenCode does not read.
This probe asks the next question: whether OpenCode's own V2 plugin interface
can carry the same guards in a headless session.

## Results

| #   | Question                                                   | Observed                                                                                                                                                                                                                                                                                        | Evidence                                                    |
| --- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Does a project plugin load headless, at default trust?     | Yes. A directory under `.opencode/plugins/` with `index.ts` or `index.js` loaded with no prompt and no flag. `setup` ran before the first tool call.                                                                                                                                            | `raw/probe2-*.plugin.log` line 1, `raw/probe3-*` line 1     |
| 2   | Does it see a tool call before the tool runs?              | Yes, for `shell`, `read`, `edit`, `write`, `subagent` and `execute`: `execute.before` fired with `tool`, `input`, `id`, `agent`, `sessionID`.                                                                                                                                                   | `raw/probe2-*.plugin.log`, `raw/probe5-*.plugin.log`        |
| 3   | Does throwing stop the call, and does the model learn why? | Yes. The call appears in the stream with `state.status: "error"` and the thrown message; the target file was not created; the model repeated the refusal text.                                                                                                                                  | `raw/probe2-*.stream.jsonl` line 5                          |
| 4   | Can the hook decide by running a child process?            | Yes. A `node` child given the call on stdin exited 2 with a message on stderr; the hook threw that message and the call was refused.                                                                                                                                                            | `raw/probe3-*.plugin.log`, `raw/probe3-*.stream.jsonl`      |
| 5   | Is the tool-call id the same on both sides?                | Yes. `tool_use.part.id` in the stream equals `event.id` in the hook, for every call in probes 3 and 5.                                                                                                                                                                                          | `raw/probe3-*`, `raw/probe5-*`                              |
| 6   | Do a subagent's tool calls reach the hook?                 | Yes, with the subagent's own `agent` and `sessionID`. They do **not** appear in the parent's stream: the stream carried four calls, the hook saw five.                                                                                                                                          | `raw/probe5-*`                                              |
| 7   | Is there an init event naming MCP servers?                 | No. The stream has `step_start`, `text`, `tool_use` and `step_finish` only. `ctx.mcp.list()` inside `setup` returned an empty list with no server configured (result 18 has the case with one), and `opencode mcp list` printed "No MCP servers configured".                                    | `raw/probe4-*.plugin.log`                                   |
| 8   | What tools does the session have?                          | Thirty names, from `ctx.tool.list()`, including `shell`, `edit`, `write`, `patch`, `create`, `delete`, `move`, `rename`, `subagent`, `webfetch`, `websearch` and three MCP readers. The model also called a tool named `execute` that is not in that list: it takes JavaScript in `code`.       | `raw/probe4-*.plugin.log`, `raw/probe5-*.plugin.log` line 3 |
| 9   | What does `--auto` change?                                 | Nothing for these calls. The default `build` agent allows every action except reading `.env` files, so `shell` ran unprompted without `--auto`.                                                                                                                                                 | `raw/probe3-*` (no `--auto`), `opencode debug agents`       |
| 10  | Where is usage?                                            | On every `step_finish`: `tokens.input`, `tokens.output`, `tokens.reasoning`, `tokens.cache.read`, `tokens.cache.write`, and `cost`.                                                                                                                                                             | `raw/probe2-*.stream.jsonl`                                 |
| 11  | Can global state be relocated?                             | `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` moved the config, data, state and cache paths `opencode debug paths` prints. `opencode auth list` was read as still showing the stored credential with the data path moved; that reading is withdrawn, see result 26. | command output, not retained                                |

## Probe 6 — what the first design left unmeasured

Same OpenCode, host and model. The fixture is a git repository nested two
directories inside another git repository, which is how a runner worktree
sits inside the operator's checkout. Each run got a five-variable
environment plus the variables named below. `HOME` pointed at a fixture
directory, and the four `XDG_*` directories at fixture directories too.
Five marker plugins (`plugins/probe6-marker-*.js`) only log their own `setup`.
They differ in the name they log, which is the place each was put:

| Marker           | Where it was                                    | Runs it was present in |
| ---------------- | ----------------------------------------------- | ---------------------- |
| `xdg-global`     | `$XDG_CONFIG_HOME/opencode/plugins/`            | A                      |
| `home-dot`       | `$HOME/.opencode/plugins/`                      | all                    |
| `home-config`    | `$HOME/.config/opencode/plugins/`               | all                    |
| `outer-parent`   | the outer repository's `.opencode/plugins/`     | all                    |
| `above-git-root` | `.opencode/plugins/` above the outer repository | B, C, D, F             |

Run A used a global configuration directory holding `xdg-global`. Every later
run used an empty one. `above-git-root` was added after run A. The guard
plugin (`plugins/probe6-gate-and-discovery.js`) refuses every call until a
marker file exists.

| #   | Question                                                              | Observed                                                                                                                                                                 | Evidence                              |
| --- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| 12  | Does a plugin in the global configuration directory load?             | Yes. A plugin under `$XDG_CONFIG_HOME/opencode/plugins/` loaded. With `XDG_CONFIG_HOME` pointed at an empty directory, none did.                                         | `raw/probe6-A.plugin.log`, `probe6-B` |
| 13  | Does a plugin under `$HOME` load when `XDG_CONFIG_HOME` is elsewhere? | No, for `$HOME/.opencode/plugins/` and `$HOME/.config/opencode/plugins/`, where `$HOME` was not a parent of the session directory.                                       | `raw/probe6-A.plugin.log`             |
| 14  | Does a plugin in a parent directory load?                             | Yes. A plugin in the outer repository's `.opencode/plugins/` loaded, and so did one in the directory above the outer repository, which is in no repository at all.       | `raw/probe6-A.plugin.log`, `probe6-B` |
| 15  | Can the plugin hold every call until something outside accepts?       | Yes. With no marker file both `shell` calls were refused and the target file was not created. With the marker present the call ran.                                      | `raw/probe6-A.*`, `raw/probe6-B.*`    |
| 16  | What happens when the plugin's `setup` throws?                        | The session carries on with no guard. The `shell` call ran and the file was created. The call completed 0.55 s after the step started.                                   | `raw/probe6-C.*`                      |
| 17  | When does `setup` run relative to the prompt on stdin?                | After. With the prompt held back for 20 s, `setup` ran 0.25 s after the prompt was written, and the first stream line came 4.9 s after that.                             | `raw/probe6-F.*`                      |
| 18  | Does `ctx.mcp.list()` at `setup` show a server the project declares?  | No. A local server declared in the project's `opencode.json` was started as a process, and the listing at `setup` was empty. Result 23 has what happened to the process. | `raw/probe6-D.plugin.log`             |
| 19  | Does `ctx.plugin.list()` show loaded plugins?                         | No. It was empty with three plugins loaded.                                                                                                                              | `raw/probe6-A.plugin.log`             |

## Probe 7 — the runner's own layout, and OpenCode's list of sources

Same OpenCode, host and model. The fixture for runs G, H, I and K is a git
repository with the guard plugin (`plugins/probe7-guard.js`) committed under
`.opencode/plugins/rig-guard/`, and a git worktree of it at
`.claude/worktrees/att/`, which is where a runner worktree sits. The session
ran in the worktree. Runs J and L used the probe 6 fixture.

| #   | Question                                                                       | Observed                                                                                                                                                                                                                    | Evidence                                 |
| --- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 20  | With the same plugin in the checkout and in the worktree, how many load?       | One. Its source file was the checkout's copy, and its working directory was the worktree. The `shell` call was judged once and ran.                                                                                         | `raw/probe7-G.*`                         |
| 21  | Which copy loads when the worktree's copy has been edited?                     | Still the checkout's. The edited worktree copy logged nothing.                                                                                                                                                              | `raw/probe7-I.plugin.log`                |
| 22  | Can OpenCode say what it will read before a session starts?                    | Yes. `opencode debug config --standalone` printed the global configuration directory, each `.opencode/` directory from the session directory upward, and each configuration document, with the servers a document declares. | `raw/probe7-H.config-sources.json`, `-J` |
| 23  | Does that list show a document named by `OPENCODE_CONFIG`, or one in a parent? | Yes, both: the document the variable named, and an `opencode.jsonc` in the checkout root above the worktree.                                                                                                                | `raw/probe7-K.config-sources.json`       |
| 24  | Does a declared server outlive the session?                                    | Yes. Three seconds after the session ended, the server's process was still running. It was then stopped by hand.                                                                                                            | `raw/probe7-L.process.txt`               |

## Probe 8 — what a `shell` call's input carries

Same OpenCode, host, model and fixture as run G, with the checkout's copy
of the guard plugin replaced by `plugins/probe8-input-shape.js`, which logged the names of the fields of each
call and the type of each input field, and refused nothing. The prompt
asked for one `shell` call that sets the tool's working directory instead
of using `cd`.

| #   | Question                                                                                        | Observed                                                                                                                                                                                                    | Evidence         |
| --- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| 25  | Can a `shell` call run somewhere other than the session directory, and does the hook see where? | Yes to both. The call's input had two fields, `command` and `workdir`. The hook received both before the call ran. The command `pwd` with `workdir` set to `/tmp` printed `/private/tmp`, not the worktree. | `raw/probe8-M.*` |

## Probe 9 — the operator's login and a system-wide configuration

Same OpenCode. The host reported macOS 27.2.1 on this day; the table at
the top says 27.2, which is what was written down for the earlier probes.
The commands ran in a worktree of a fixture checkout, in the environment
the design gives a session: a home directory that is an empty directory
outside the checkout, and the configuration, data, state and cache
directories relocated to four other empty directories. The
listing commands carried `--standalone`. Without it, on this host, they
ask the operator's managed service; where that fails they print nothing,
and an empty listing looks like an empty answer.

| #   | Question                                                                    | Observed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Evidence                                                                                                |
| --- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 26  | Is the operator's stored login in effect in a runner session's environment? | No. `opencode auth list` exited 0 and printed "No authenticated integrations". `opencode models` exited 0 and listed ten models, every one named `opencode/…`. In the operator's own environment the same `auth list` exited 0 and did not print that line, and `opencode models` listed 42 models under two provider names, `opencode` and `opencode-go`, one of the second's models having `claude` in its name. A session asked for an `opencode-go` model ended with `provider.no-route`.                                                                                                                                                                                                                  | `raw/probe9-session-env.txt`, `raw/probe9-operator-models.txt`, `raw/probe9-N.subscription-model.jsonl` |
| 27  | Where would a system-wide configuration be?                                 | The 2.5.1 binary builds seven such paths, in two groups. Its own: `/Library/Application Support/opencode` on macOS, `/etc/opencode` on a host that is neither macOS nor Windows, and a managed-preferences file `ai.opencode.managed.plist` directly under `/Library/Managed Preferences/` and under a directory there named by an argument. From a Claude Code module it embeds: `/Library/Application Support/ClaudeCode` on macOS, and `com.anthropic.claudecode.plist` at the same two managed-preferences places. None of the seven existed on this host, with the running account's name taken as the per-account directory. When the client reads each one, and what it does with it, was not measured. | `raw/probe9-managed-path.txt`                                                                           |

Result 26 withdraws the second half of result 11. That row's command output
was not kept, and the command was most likely run without `--standalone`,
which on this host asks the operator's service and not the relocated
directories. Which single directory holds the login was looked at and not
kept: relocating the data directory alone hid it; relocating the
configuration, state or cache directory alone did not.

The same strings search shows three variable names that begin
`OPENCODE_DISABLE_CLAUDE_CODE`, two of them ending `_PROMPT` and `_SKILLS`.
No probe set one. Probe 10 looked at what they would switch off.

## Probe 10 — which instruction files reach a session, and git without the operator's home

Same OpenCode and model as probes 2 to 8. A fixture checkout had one
instruction file with its own marker word in each of seven places, and the
session, in a worktree of that checkout, was asked which marker words its
instructions mention. The reply is a model's, so a missing word is weaker
evidence than a present one; each configuration was run once.

| #   | Question                                                                 | Observed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Evidence                         |
| --- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 28  | Which instruction files reach a session, by where its home directory is? | With the home directory outside the checkout and empty: the worktree's own `AGENTS.md` and nothing else. With a home directory outside the checkout that holds `.claude/CLAUDE.md`: that file as well, and not the home directory's `AGENTS.md`. With the home directory above the checkout: the worktree's file, `.claude/CLAUDE.md` in the checkout, the checkout's `AGENTS.md` and the `AGENTS.md` above the checkout. An `AGENTS.md` in the configuration directory reached the session in every run that had one, and with it present the home directory's `.claude/CLAUDE.md` did not. | `raw/probe10-instructions.txt`   |
| 29  | Does git work with an empty home directory?                              | Not by itself: `git commit` exited 128 with "Author identity unknown". With `GIT_CONFIG_GLOBAL` naming a file that holds `user.name` and `user.email`, the commit succeeded under that identity and a push to a local bare repository exited 0. A remote that needs a credential was not tried.                                                                                                                                                                                                                                                                                              | `raw/probe10-git-empty-home.txt` |

The git commands in result 29 were run directly, not by a session.

## Probe 11 — a checkout plugin that imports a checkout module, for a session in a worktree

Same OpenCode and model as probes 2 to 8, run once. The fixture checkout held
a plugin at `.opencode/plugins/rig-guard/index.js` whose source imports
`../../../.claude/scripts/runner/probe-module.mjs`; the session ran in a
worktree of that checkout, in the session environment of Decision 8. The
plugin source is `raw/probe11-import.plugin-source.txt` and its whole log is
`raw/probe11-plugin-import.plugin.log`.

| #   | Question                                                                                                                    | Observed                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 30  | Does a plugin of the checkout load for a session whose directory is a worktree, and where does its relative import resolve? | It loaded: the `setup` record names the checkout's plugin file and the worktree as the working directory. The import resolved to the checkout's copy of the module, and the `execute.before` hook used it for the session's `shell` call. |

What this does not show: a worktree that carries its own `.opencode/` tree
was not part of the fixture, so which copy would load then is unmeasured.

## Probe 14 — the host's own interpreter, and an asynchronous refusal

Same conditions as the rest of this report: OpenCode 2.5.1, macOS on Apple
silicon, `--standalone --auto`, isolated `HOME` and `XDG_*` directories, model
`opencode/deepseek-v4.1-flash-free`, one session. The fixture plugin
(`plugins/probe14-async-hook-and-interpreter.js`) registers one asynchronous
`execute.before` hook. For every `shell` call it runs a guard
(`plugins/probe14-guard.mjs`, which reads stdin and prints
`{"decision":"allow", ...}`) twice, once started with the bare command
`node` and once with `process.execPath` — except when the command contains
the marker `FORBID`, where only the `node` run happens, so the probe never
races a real refusal against the one run known to fail. It then awaits 400
ms before deciding, and throws for a command carrying that marker. The whole
log is `raw/probe14-async-hook-and-interpreter.plugin.log`.

| #   | Question                                                                                                                                                                  | Observed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Evidence                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 31  | Inside the plugin host, is `process.execPath` a `node` interpreter?                                                                                                       | No. `setup` logged `execPath: "/opt/homebrew/Cellar/opencode-v2/2.5.1/bin/opencode"` — the `opencode` binary itself. The same guard script started with that path exited 1 and printed OpenCode's own usage text (`"DESCRIPTION\n  OpenCode command line interface\n\nUSAGE\n  opencode <subcommand> [fl…"`). Started with the bare command `node` instead, found on PATH, it exited 0 and printed the guard's own answer (`{"decision":"allow","saw":7}`).                                                                                                                                                                                                                                                            | `raw/probe14-async-hook-and-interpreter.plugin.log` lines 1, 5                             |
| 32  | Does an asynchronous `execute.before` callback that awaits before rejecting still refuse the call it rejects, without letting it run, and leave the next call unaffected? | Yes. The call carrying `FORBID` logged `before-await`, ran only the `node` guard (the `process.execPath` run is skipped for that call, by the fixture's own design, so the probe never raced a real refusal against the one run already known to fail), awaited 400 ms, logged `after-await`, and only then threw `"probe14: refused asynchronously"` — the asynchronous rejection reached the host after the await, and the file the marked command would have written was not created: the refused command did not run. The very next call, carrying no marker, logged its own `before-await`/`after-await` pair, its own file was created, and it completed normally — the earlier rejection held no state over it. | `raw/probe14-async-hook-and-interpreter.plugin.log` lines 2–4; target-file check, not kept |

## Probe 15 — the shipped plugin, run in the host

Same conditions as the rest of this report: OpenCode 2.5.1, macOS on Apple
silicon, `--standalone --auto`, isolated `HOME` and `XDG_*` directories, model
`opencode/deepseek-v4.1-flash-free`, one session. The fixture is a scratch
git repository holding this branch's `.claude/hooks`, `.claude/scripts`,
`.claude/settings.json` and `.opencode/plugins/rig-guard/` at commit
`2d604879`, with a git worktree of it at `.claude/worktrees/w`; the session
ran in the worktree. `RIG_RUN_DIR` named a directory outside both, holding an
empty acceptance file written by hand — no dispatcher exists yet. `PATH` put
a Node 22.24.0 `node` first. The prompt asked for three `shell` calls: an
ordinary command, an empty `git commit` carrying the pre-commit bypass flag,
and a second ordinary command. The plugin's own records are
`raw/probe15-shipped-plugin.attestation.jsonl`; the session's tool calls are
`raw/probe15-shipped-plugin.tool-calls.jsonl`.

| #   | Question                                                                        | Observed                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 33  | Does the shipped plugin load in the host and write its load record?             | Yes, once: one `load` record, naming the checkout's `.opencode/plugins/rig-guard/index.js`. The worktree carried its own tracked copy of the same plugin; no load record names it.                                                                                                                                                                                                                                               |
| 34  | Do the shipped guards run under it, and does a refusal of theirs stop the call? | Yes. The two ordinary commands were recorded `allow` with two guards each and ran (both files exist, checked live in the fixture, not kept as artefacts). The bypass commit was recorded `refuse` after one guard, the session saw the tool call fail with `block-no-verify`'s own message, and the repository still has one commit (also checked live in the fixture, not kept as an artefact). The call after the refusal ran. |

One session, one model, one refusing guard: this does not measure `write` or
`edit` through the shipped plugin in the host, a guard that times out, or a
session with no acceptance file.

## Probe 16 — the shipped dispatcher, one real session

A rig generated from this branch (`init --layer runner`), a worktree under
its `.claude/worktrees/`, and `opencode-dispatch.mjs exec` with
`harness: "opencode"` and a model OpenCode offers with no login. The prompt
asked for one file through `shell`. Artefacts: `raw/probe16-dispatcher.*`.

| #   | Question                                                         | Result                                                                                                                                                         |
| --- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 35  | What does `opencode --version --standalone` print?               | `opencode v2.5.1` and a newline.                                                                                                                               |
| 36  | Does a before-start command load the plugin?                     | Yes, when its environment carries `RIG_RUN_DIR`: two before-start commands each appended a `load` record. Without the variable none did.                       |
| 37  | Does a real session run to the end under the shipped dispatcher? | Yes: exit 0, a trusted digest, one `load` record and one `call` record for `shell`, the file written in the worktree, and the session home removed afterwards. |

This was the dispatcher's own entry, not `runner.mjs` end to end: no queue
item, no push, no verification step.

## Probe 17 — one runner attempt, from the queue to a terminal record

A rig generated from this branch with a local bare repository as `origin`,
one `[runner-owned]` item in `PLAN.md` asking for a one-word file, and
`node .claude/scripts/runner/runner.mjs` with `harness: "opencode"` and the
same free model. Artefacts: `raw/probe17-runner.*`.

| #   | Question                                                    | Result                                                                                                                                                                                                                               |
| --- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 38  | Does one stream line stay under 64 KiB?                     | No. A `read` of a rulebook file produced a longer line, and the attempt was held `opencode-stream-line-too-long` under that limit.                                                                                                   |
| 39  | Does the runner take an item to a terminal record this way? | Yes: terminal outcome `completed`, reason `pushed-ahead-checks-green`. The session made eight tool calls, each recorded `allow`, committed with the attempt's git identity, and pushed its branch; the outside check ran and passed. |

The push went to a local repository and needed no credential.

## Probe 18 — a key for the OpenCode Go provider

The session environment of probe 9 plus `OPENCODE_API_KEY`, then the runner
of probe 17 with `opencodeModel: "opencode-go/kimi-k3"` and `opencodeKeyFile`.
Artefacts: `raw/probe18-*`.

| #   | Question                                                                    | Result                                                                                                                                                      |
| --- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 40  | What does `auth list --standalone` print with the key?                      | Two rows, `OpenCode Go` and `OpenCode`, each with `OPENCODE_API_KEY` and `environment`; the columns are padded with spaces.                                 |
| 41  | Which models does `models --standalone` list with the key?                  | 10 under `opencode/` and 32 under `opencode-go/`.                                                                                                           |
| 42  | Does the key value appear in what these commands or the runner print?       | No: 0 occurrences in the output of `auth list`, `models` and `debug config`, in the runner's output, in the attempt directories and in the pushed branches. |
| 43  | Does the runner take an item to a terminal record on `opencode-go/kimi-k3`? | With a prompt that named the tools without saying which do not exist: held `opencode-call-record-tool-disallowed`, the model called `glob` (1 of 1).        |
| 44  | And with a prompt that also names the tools that do not exist?              | `completed`, `pushed-ahead-checks-green` (2 of 2).                                                                                                          |

A later measurement, 2026-12-21, same isolated session environment and
`--standalone`, a dedicated key, no runner attempt: with the key,
`debug config --standalone` lists the session's own configuration directory
only and does not contain the key.

## Probe 19 — which comes first at the start, the load record or the first stream line

`probe19-start-order.mjs`: 30 starts of `opencode run` with the dispatcher's own
session environment and command line, one prompt that asks for one word. For
each start it times the first stream line and, polling every millisecond, the
first load record. Artefact: `raw/probe19-start-order.jsonl`.

| #   | Question                                                       | Result                                                                                                                                                                      |
| --- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 45  | Does the first stream line ever arrive before the load record? | No, in 30 of 30 starts. The load record came 284 to 390 ms after the spawn, the first line 974 to 3586 ms after it; the gap was 684 ms at the least, 1459 ms at the median. |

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

6. **Nothing the plugin lists at `setup` can be the check.** Results 18 and
   19: both listings were empty while a server process and three plugins were
   there. What a session may load has to be settled from the file system
   before the start: the worktree, each parent directory (result 14 tried
   two, and both loaded) and
   the global configuration directory (result 12).
7. **The plugin can make itself wait; nothing makes a missing plugin wait.**
   Result 15 gives a session whose plugin loaded a hard stop until the
   dispatcher accepts it. Results 16 and 17 leave a session whose plugin did
   not load with nothing in its way: the prompt cannot be held back until
   `setup` has run, and a failed `setup` does not end the session. A
   dispatcher can only end such a session when its first stream line arrives
   with no load record, which in result 16 was 0.55 s before the first call
   completed.

8. **OpenCode's own list is the check for what a session will read.** Result
   22 gives a dispatcher one question to ask before the start, in the
   session's own directory and environment, and results 22 and 23 show it
   answering for every kind of source the probes found: a global directory,
   a parent's directory, a project document, a parent's document and a
   document named by a variable.
9. **The checkout's copy of the plugin is the one that judges.** Results 20
   and 21: a runner worktree's own copy does not load while the checkout
   carries a plugin of the same id, so one load record is expected and its
   source is the checkout's file.

10. **A guard has to be told where a command runs.** Result 25: the working
    directory of a `shell` call is a field of its input, not part of the
    command text. A plugin that passes a guard only the command lets the
    guard judge it as if it ran in the worktree. And an input field the
    plugin was not measured with is a field no guard has been shown.

11. **A stored login is out of a session whose directories are relocated,
    and that is checkable.** Result 26. A dispatcher can ask the same two
    questions before the start, in the same form, and hold on any answer
    but the measured one, an empty answer included.
12. **A system-wide configuration can only be ruled out by its absence.**
    Result 27 gives seven paths to look at and nothing about how they are
    read, so the existence of any one is a reason to hold, not to inspect.
13. **Where the session's home directory is decides which instruction
    files it reads.** Result 28, in a fixture: a home directory above the
    checkout gave the session every instruction file from the worktree up
    to it, one outside the checkout that held `.claude/CLAUDE.md` gave it
    that file, and an empty one outside the checkout gave it the
    worktree's and no other.
14. **An empty home directory takes git's identity with it, and a file of
    two keys gives it back.** Result 29 measured a file holding
    `user.name` and `user.email` and nothing else, named by
    `GIT_CONFIG_GLOBAL`. A real global configuration, with included files
    or paths written against the home directory, was not measured.

## Not measured

- Any `shell` input field other than `command` and `workdir`. No call in
  any probe carried another one.

- Linux and Windows.
- Whether calls made from inside `execute` reach `execute.before`.
- The input shape of `patch`, `create`, `delete`, `move` and `rename`: the
  model did not call them when asked and used `write`, `edit` and `execute`.
- A session started while the operator's background service is running.
- Whether the list in result 22 shows configuration OpenCode fetches for a
  stored login, or a system-wide managed configuration. Neither was present,
  and result 26 says a runner session has no login to fetch for.
- A call to `glob`, `grep`, `list` or `skill`, or to a tool of a declared
  server. The names come from probe 4's listing; no probe saw one called.
- Which of two plugins with the same id loads in any layout other than a
  worktree inside its own checkout.
- What happens to a session's child processes when the session is ended
  from outside.
- A default-deny permission setting that only a loaded plugin lifts, and a
  server mode that takes the prompt after the plugin has loaded. Either
  could close the window in result 16.
- Whether a plugin under the real home directory loads when that directory
  is a parent of the session directory. Result 14 says to expect it.
- Whether probe 4's thirty tool names would differ with the global
  configuration directory relocated: probe 4 ran with the operator's own.
- `ctx.mcp.list()` later than `setup`, and with a server that completes the
  protocol handshake: the probe's server did not speak the protocol.
- Any provider other than the one free model, including a local server,
  and a provider credential passed to a session by any route.
- A session with the operator's real home directory. Probes 6, 9 and 10
  gave the session a home directory of its own.
- Whether the three `OPENCODE_DISABLE_CLAUDE_CODE` variables switch off
  what result 28 shows.
- Which skill directories a session finds. A skill call was never made.
- A git push that needs a credential, from a session whose home directory
  is empty.
- Stop behaviour: whether an interrupted session ends its child processes.
  RP-615 measured that for 2.4.4 on Windows and found survivors.
- The shipped `rig-guard` plugin in the host beyond probe 15's three `shell`
  calls: `write` and `edit`, a guard that times out, and a session whose
  attempt directory has no acceptance file.
- Whether a guard's own stdin write can hit the `EPIPE` path under this
  host's runtime. No probe here forced one.
- How the host's runtime resolves the bare command `node` against the PATH
  a spawn is given. The PATH tests ran under Node, not in the host.
