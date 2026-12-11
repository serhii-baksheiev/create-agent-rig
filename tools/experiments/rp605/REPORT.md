# RP-605 — native feature audit

Date: 2026-12-11  
Scope: research only. No runtime, hook, rulebook, configuration, dependency, or
governance mechanism was changed. This report is an input to separately scoped
follow-ups; it does not authorize any retirement.

## Method and limits

- Read current ticket RP-605 through the Jira adapter on 2026-12-11. It is an
  open, planned, `agent-queue`, `owner-rig`, research item with no dependency,
  assignee, or comments.
- Read-only local evidence: `codex --version` / `codex --help`, `codex agents
--help`, `codex features --help`, `claude --version`, `claude --help`,
  `claude agents --help`, `claude auto-mode --help`, and `claude plugins --help`.
  These established local command surfaces only; help is documentation, not a
  proof of a configured or successful runtime feature.
- Reused the bounded, read-only RP-570 observation report for Codex CLI identity
  and its explicit distinction between CLI surface, SDK dependency, and live
  provider execution. No account state, native memory export, raw transcript,
  settings value, auth material, or paid model probe was read.
- Claude Code was not started. The existing quota constraint prevents a live
  Claude check, so Claude rows are `DOCUMENTED` or `NOT_AVAILABLE`, never
  `LIVE_VERIFIED`.
- Official documentation was consulted 2026-12-11 for Codex plugins/hooks and
  Responses multi-agent. It describes capability and limitations, not this
  machine's effective configuration: [plugin packaging and hooks](https://developers.openai.com/plugins/build/plugins),
  [plugin architecture](https://developers.openai.com/plugins/concepts/plugins),
  and [Responses multi-agent](https://developers.openai.com/api/docs/guides/responses-multi-agent).

`LIVE_VERIFIED` means a feature surface was observed on the installed binary or
the present harness. `DOCUMENTED` means only vendor or CLI documentation was
read. `NOT_AVAILABLE` means the requested feature/guarantee could not be
established within the permitted read-only evidence. It does not mean the
feature does not exist upstream.

## Classification

| Feature                                                               | Class         | Rig overlap                                         | Decision | Evidence and boundary                                                                                                                                                                                                                                                                                                                       | Candidate follow-up definition (do not file from this audit)                                                                                                                     |
| --------------------------------------------------------------------- | ------------- | --------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Advisor (`advisorModel`, `/advisor`, `--advisor`)              | NOT_AVAILABLE | model-selection and advisory-cost decisions         | KEEP     | Claude 2.1.341 help did not expose the named interface; no live invocation was permitted. No lower-cost or outcome claim follows.                                                                                                                                                                                                           | Define a bounded, owner-approved paired evaluation with an isolated quota window, fixed task corpus, outcome rubric, and published cost attribution.                             |
| Claude `/code-review`, `/ship`, `/steward`                            | NOT_AVAILABLE | `code-reviewer`, `pr-ship`, verdict contract        | KEEP     | No local, non-model evidence established these commands or their ability to emit a Rig verdict. A native review output cannot be assumed to satisfy a structured gate.                                                                                                                                                                      | Specify a fixture-only mapping experiment: exact native output, verdict-parser result, and explicit treatment of each Rig blocker.                                               |
| Claude auto mode and `permissions.denyInsteadOfPrompting`             | DOCUMENTED    | `guard-bash`, unattended posture, rulebook guard    | KEEP     | `claude auto-mode --help` establishes an inspection/configuration command, not effective project settings or a denial guarantee. The existing guard layer is independently enforced.                                                                                                                                                        | Verify, in one disposable fixture after quota recovery, whether native denial is fail-closed for the protected command and rulebook cases; compare only observable effects.      |
| Claude background agents, scheduled tasks, and loop continuation      | DOCUMENTED    | `loop` waiting/continuation procedure               | WRAP     | Claude 2.1.341 help exposes `--bg`, `agents`, `attach`, `logs`, and `stop`; it did not establish the ticket's claimed scheduler or 30-day behavior.                                                                                                                                                                                         | Define a non-production continuation adapter whose native task state is advisory; retain queue selection, claims, run journal, HOLD/STOP, and checkout ownership in Rig.         |
| Claude `PreSkillShellCommand`, `Interrupt`, and Git-installed plugins | NOT_AVAILABLE | hooks and plugin-delivery decision                  | KEEP     | Local help confirms plugin management but not those exact event contracts or safe Git installation behavior. No plugin install or hook probe was performed.                                                                                                                                                                                 | First collect version-pinned primary documentation, then design a disposable trust-boundary fixture. Do not change hook delivery before both are reviewed.                       |
| Codex hooks, including a blocking failure policy                      | DOCUMENTED    | Codex projection hooks and fail-closed guards       | KEEP     | The installed 0.175.0 CLI exposes plugins and warns that bypassing hook trust is dangerous. Official plugin documentation says non-managed plugin hooks require user trust and may be skipped until reviewed. It does not prove the requested `onFailure` behavior on this checkout.                                                        | Test the exact hook schema and blocking path in one disposable fixture, including untrusted, trusted, and hook-error cases; preserve Rig safeguards unless all cases are proven. |
| Codex multi-agent lifecycle controls                                  | LIVE_VERIFIED | worker delegation and continuation                  | WRAP     | The present harness exposes spawned-agent, message, follow-up, wait, interrupt, and status controls; the installed CLI exposes `codex agents`. Official Responses documentation describes hosted collaboration and warns that multi-agent is beta. It does not establish a CLI-level durable worker lifecycle or per-worker model contract. | Define a bridge that treats native worker actions as execution transport while retaining Rig worktree ownership, exact-head evidence, review gates, and stop accounting.         |
| Codex subagent OpenTelemetry lifecycle data                           | NOT_AVAILABLE | RP-567 observability work                           | KEEP     | No permitted local help output or bounded RP-570 evidence established an installed lifecycle telemetry exporter or a stable event schema.                                                                                                                                                                                                   | Produce a version-pinned schema inventory from official documentation and a redacted fixture trace before proposing any collector or retention change.                           |
| Codex custom gateways and model discovery                             | DOCUMENTED    | provider selection and external-provider boundaries | WRAP     | `codex --help` exposes `--oss` and `--local-provider`; Claude help exposes a `gateway` command. Neither proves an enabled gateway, discovered model set, credentials, or policy on this machine.                                                                                                                                            | Specify read-only discovery and a provider-identity record; require explicit owner approval before any routing, credential, or gateway configuration change.                     |

## Findings

1. No Rig governance contract is retired. In particular, verdict validation,
   coverage, the review floor, claims/revalidation, and HOLD/STOP remain Rig
   responsibilities regardless of native feature availability.
2. Native execution surfaces are useful candidates for wrapping, but local help
   and vendor docs do not establish effective configuration, trust state,
   failure semantics, quota effects, or a safe substitute for protective gates.
3. The only live conclusion is availability of the current Codex CLI and this
   harness's collaboration controls. That is not evidence for hook behavior,
   telemetry export, gateway configuration, or model discovery.

## Reproducibility ledger

- Branch/head at admission: `docs/RP-605-native-feature-audit` / `944b3ac0b3d0b4f8e4b2ed8f9002f7cdc615ed35`
- Local CLI identities: Codex CLI `0.175.0`; Claude Code `2.1.341`
- Reused evidence: `tools/experiments/rp570/REPORT.md` on its recorded head
  `b3e619d642e0c52c7b8445b1f3455274fcebc3bd`
- No new native model/provider request was made.

## Open questions

- Which exact Codex hook event and failure schema would be required to prove a
  block, and does it remain effective when hooks are untrusted?
- Can Claude's future available version expose the named advisor and review
  interfaces without sacrificing the Rig gate contract?
- What lifecycle telemetry schema, retention boundary, and failure isolation
  would make native data safe input to RP-567?
