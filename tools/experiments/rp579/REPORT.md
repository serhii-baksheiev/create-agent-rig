# RP-579 — Native continuation and context-control capability report

**Classification:** passive, installed-interface research only. No Codex or
provider session was started, resumed, forked, compacted, queued, or probed.
This report does not alter the post-1.8.0 release scope and is not a production
implementation proposal.

## Premises and evidence boundary

The item asks for classification, not an active pilot
([item.md](../../../.claude/runs/20261210-rp579-capabilities/item.md#L9-L16)).
RP-568 limits the investigation to native short-lived sessions, handoff,
context reset, and cache questions; a paired pilot is explicitly outside this
task ([sources.md](../../../.claude/runs/20261210-rp579-capabilities/sources.md#L5-L12)).
RP-224 continuation notes retain durable pointers and bounded conclusions; they
are not native conversation continuation or a Memory dependency
([sources.md](../../../.claude/runs/20261210-rp579-capabilities/sources.md#L16-L20)).

The checked PATH executable reported `codex-cli 0.175.0`. Its `--help` output
was read on 2026-12-10. Help is interface evidence only: it establishes that
the installed CLI advertises an operation, not that a session can authenticate,
start, accept an identifier, retain particular context, or complete it.

`tools/dogfood/package.json` declares `@openai/codex-sdk` `0.161.0`
([package.json](../../dogfood/package.json#L5-L8)). This is distinct from the
PATH CLI version. After the prescribed offline frozen install, the direct
manifest at `tools/dogfood/node_modules/@openai/codex-sdk/package.json` is
present and identifies itself as version `0.161.0`. This establishes the
installed workspace package identity only. The SDK-selected binary and this
execution host's actual selected binary remain **not observable** from this
evidence.

## Capability and limitation matrix

| Question                   | Passive result                                                                        | Interface evidence                                                                                                                                                                                                                                                                                                              | What is deliberately not claimed                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh task/session         | **ELIGIBLE (interface)**                                                              | `codex --help` accepts an optional prompt when no subcommand is supplied; `codex exec --help` accepts an initial prompt.                                                                                                                                                                                                        | That a particular prompt starts successfully, what project files/instructions it loads, its model/provider, cache behavior, cost, or output bound.                                                              |
| Resume a named session     | **ELIGIBLE (interface)**                                                              | `codex resume --help` and `codex exec resume --help` accept a session ID; the latter describes resuming a previous session and sending a prompt.                                                                                                                                                                                | Runtime acceptance of an ID, account/local-store availability, or the exact conversation/context retained.                                                                                                      |
| Fork a named session       | **ELIGIBLE (interface)**                                                              | `codex fork --help` and `codex exec fork --help` accept a session ID; `exec fork` describes creating a new session from it.                                                                                                                                                                                                     | Runtime acceptance, forked context completeness, isolation, or persistence.                                                                                                                                     |
| Native compaction control  | **ELIGIBLE (generated app-server protocol interface); negative standalone CLI check** | `codex app-server generate-ts --help` advertises local binding generation. Bindings generated by this exact PATH CLI expose `thread/compact/start` with a `threadId`, and a `thread/compacted` notification. Separately, `codex compact --help` returned the top-level command help, whose command list has no `compact` entry. | That a protocol client can connect, authenticate, or get a successful compaction; what context is retained; or that an interactive `/compact` surface exists. No active surface or app-server request was used. |
| Batching independent tasks | **UNKNOWN; no batch interface observed**                                              | The top-level and `agents` help expose session/agent navigation, not a task batch operation. `codex queue --help` queues one message to one existing `--thread`.                                                                                                                                                                | That native batching is unsupported overall, that queueing runs work, or that it provides task isolation/parallelism.                                                                                           |

**Matrix result counts:** eligible interface operations: 4;
positive runtime operations observed: 0; unknown questions: 1; useful negative
terminal-interface observations: 1. The negative compaction cell narrows only
the tested top-level CLI surface; it does not turn the unknown into zero.

## Bounded, permitted future recipes

These are later-run recipes, not commands run for this report. Each needs a
separate owner-authorized execution and an explicit bounded task/handoff. Do
not use a recipe as proof of a capability until its result is captured by that
future run.

| Need          | Bounded recipe                                                                                                                                                                                                                                                                 | Guardrail and interpretation                                                                                                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh handoff | Start a new CLI or `codex exec` task with a concise task statement and durable-pointer handoff.                                                                                                                                                                                | Treat it as **fresh startup**, not native continuation. Record exactly what the new run visibly received; project-instruction loading and cache behavior are unknown here.                                                                                                                                                 |
| Resume        | Use the documented `codex resume <SESSION_ID> <PROMPT>` or `codex exec resume <SESSION_ID> <PROMPT>` shape with an explicit ID and bounded follow-up.                                                                                                                          | First verify acceptance and visible history in that run. Only then describe it as native continuation; the current report makes no full-conversation retention claim.                                                                                                                                                      |
| Fork          | Use the documented `codex fork <SESSION_ID> <PROMPT>` or `codex exec fork <SESSION_ID> <PROMPT>` shape for a clearly divergent, bounded follow-up.                                                                                                                             | Check the child/session boundary and visible inherited context before relying on it. Do not infer equivalence with resume.                                                                                                                                                                                                 |
| Compaction    | Do not invoke a guessed top-level `compact` CLI command. A later owner-authorized app-server client may issue the generated `thread/compact/start` protocol method for one explicit thread, or a future interactive surface may be tested only if it documents its own action. | The protocol type is interface evidence, not runtime acceptance. This report has no evidence for an interactive `/compact` command and uses no vendor documentation to supply one. Until a bounded active test succeeds, use a fresh session plus durable handoff and call that state-only startup, not native compaction. |
| Batching      | Keep tasks independently bounded and run them sequentially only under a later owner authorization; hand off durable pointers between them.                                                                                                                                     | `queue` is an existing-thread message interface, not evidence of batch task execution. Do not introduce a shim, scheduler, or orchestration framework from this result.                                                                                                                                                    |

## Continuity distinction

Native `resume` and `fork` are advertised conversation/session operations. The
help text alone does not show their exact retained context. RP-224-style
continuation evidence is instead a durable, bounded state handoff for unfinished
workflow stops. It can support **state-only startup** of a fresh task, but it
does not demonstrate or substitute for full-conversation native continuation.

## Limitations and next evidence

- The installed CLI's actual runtime acceptance, provider/model choice,
  authentication, session store, selected SDK binary, execution host, output
  size, context retention, and cache behavior were not observed.
- The installed workspace SDK manifest identifies version `0.161.0`, but this
  research did not invoke the SDK or inspect its source. It therefore does
  not establish an SDK-selected binary, provider, or execution host.
- Analysis overhead, token savings, cost savings, and performance effects are
  **UNKNOWN**. RP-568's historical measurements are explicitly not a quota
  share or proof of autonomous activity
  ([sources.md](../../../.claude/runs/20261210-rp579-capabilities/sources.md#L5-L8)).
- No current execution or savings claim is made for future RP-582, RP-583,
  RP-585, or RP-586 work.

## Source manifest

| Source                                                                                                                                                                                                     | Role                                                                                            | SHA-256 / observed version                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `.claude/runs/20261210-rp579-capabilities/item.md`                                                                                                                                                         | RP-579 scope and boundary                                                                       | `5cc5cb0126399a908c80938f59ccfae94b6f90ae2cd9671ee8a89dc29c0a55b1`                      |
| `.claude/runs/20261210-rp579-capabilities/sources.md`                                                                                                                                                      | RP-568 comment 25283 and RP-224 context                                                         | `d8ba287b9ca2f31dc77bcf6e1f21480e6360cf3840a230a6d4ac11343df72b3b`                      |
| `tools/dogfood/package.json`                                                                                                                                                                               | declared workspace SDK version                                                                  | `288c4c1622b527c10546fce99666934bf526c4b132ca9e10684f1a10014209a2`; `0.161.0`           |
| `tools/dogfood/node_modules/@openai/codex-sdk/package.json`                                                                                                                                                | installed workspace SDK identity after offline frozen install                                   | `07c20f0c1067f58afe5322fbb3014007e1ad0f3ce512c4b43b6e386d2d9088cb`; `0.161.0`           |
| `/Users/eru/.local/bin/codex`                                                                                                                                                                              | PATH CLI interface inspected                                                                    | `2df5872e22d0da48d1a4bcc4791ce30ae7e00f9b9214b2dd261ba6d9baae590b`; `codex-cli 0.175.0` |
| `codex --help`, `codex exec --help`, `codex exec resume --help`, `codex resume --help`, `codex fork --help`, `codex exec fork --help`, `codex queue --help`, `codex agents --help`, `codex compact --help` | passive CLI interface reads on 2026-12-10                                                       | command output; not a runtime probe                                                     |
| `/private/tmp/rp579-protocol.g7FsvF/ClientRequest.ts`                                                                                                                                                      | binding generated locally by the inspected `codex-cli 0.175.0`; includes `thread/compact/start` | `88d6afce16fa27d5b6823599a1d09fae8de35a7489b760ad092b0cc9304ca2fd`                      |
| `/private/tmp/rp579-protocol.g7FsvF/ServerNotification.ts`                                                                                                                                                 | binding generated locally by the inspected `codex-cli 0.175.0`; includes `thread/compacted`     | `9a287c93b6c4a5be09623c936ead8a36fa0cb787256172517befc6cd735f6a68`                      |
| `/private/tmp/rp579-protocol.g7FsvF/v2/ThreadCompactStartParams.ts`                                                                                                                                        | generated compact request parameter type                                                        | `cc4e0caf37ed09f92fc8882a5e1cc280ec928313d307431cb85fcaa530f93071`                      |

Repository head read: `b3e619d642e0c52c7b8445b1f3455274fcebc3bd`.
