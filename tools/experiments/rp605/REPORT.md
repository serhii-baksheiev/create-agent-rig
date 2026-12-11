# RP-605 — native feature audit

Date: 2026-12-11  
Scope: primary-document research plus one controller-run, delegated current-harness API
lifecycle fixture. No vendor CLI or Claude probe, hook/plugin installation,
trust decision, configuration read, provider-selection test, rulebook/governance
change, or dependency change was made.

## Status and classification rule

The evidence collection authorized for this report is **complete**: it includes
documentation evidence, F1's bounded current-harness transport result, and a
read-only deduplication map. It is not ticket finalization or implementation
authority. It does not authorize a retirement, tracker write, release, or
change to a protective gate.

- **LIVE_VERIFIED** requires an observable requested behavior from a permitted
  fixture on its named surface. One current-harness API transport row meets that
  bar; no CLI behavior is thereby verified.
- **DOCUMENTED** means the linked primary vendor document, retrieved on the
  date above, describes a capability or limit. Its current web documentation is
  not a version-pinned proof for the installed CLI.
- **NOT_AVAILABLE** means this audit has no primary-source evidence for the
  _requested contract_. It does not say that an upstream feature is absent. A
  negative `--help` result is not non-existence evidence.

The installed-version observation is deliberately narrow: `claude --version`
reported **2.1.341** and `codex --version` **0.175.0**. No effective settings,
account, entitlement, trust, or provider state was inspected. Where a document
states a minimum version, that comparison is not a runtime proof that the
feature is configured, available to this account, or behaves as documented.
The fixture used two current-harness agent turns (initial worker turn and
follow-up after interrupt). Its backend API version was not exposed; local
Codex CLI `0.175.0` cannot stand in for that API version.

## Evidence ledger

| ID  | Primary source, retrieved 2026-12-11                                                                                             | Exact pointer / version boundary                                                                                                                       | What it can establish — and cannot                                                                                                                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | [Claude Advisor](https://code.claude.com/docs/en/advisor)                                                                        | “Enable the advisor”: `/advisor` in non-interactive surfaces requires v2.1.260+; Claude Platform on AWS or Anthropic-managed Google requires v2.1.300+ | Documents `advisorModel`, `/advisor`, and `--advisor`; cannot establish enabled feature flags, allowed model pair, billing consent, or outcome/cost on this installation.                                                                                            |
| C2  | [Claude Code Review](https://code.claude.com/docs/en/code-review) and [Claude Ship](https://code.claude.com/docs/en/claude-ship) | Code Review “How reviews work” / `REVIEW.md`; Ship agents and local `/ship`                                                                            | Documents Code Review, `REVIEW.md`, PR Steward and `/ship`; says settings and GitHub branch rules determine merge and AI may miss findings. It does not define a Rig verdict payload.                                                                                |
| C3  | [Claude settings](https://code.claude.com/docs/en/settings)                                                                      | “Exceptions to managed settings precedence”, `permissions.denyInsteadOfPrompting`, v2.1.319+                                                           | Documents the restrictive setting and scope; cannot establish its effective value here.                                                                                                                                                                              |
| C4  | [Claude scheduled tasks](https://code.claude.com/docs/en/scheduled-tasks)                                                        | intro, “Compare scheduling options”, “Run a prompt repeatedly with /loop”                                                                              | Documents session scope, resume exceptions, and distinct cloud/Desktop/loop surfaces; does not establish a 30-day or unattended guarantee for this checkout.                                                                                                         |
| C5  | [Claude hooks](https://code.claude.com/docs/en/hooks)                                                                            | `PreSkillShellCommand` (v2.1.332+), `Interrupt` (v2.1.335+)                                                                                            | Documents event/failure semantics, including `onFailure: "block"` for the former; does not prove a configured hook executed.                                                                                                                                         |
| C6  | [Claude plugins overview](https://code.claude.com/docs/en/plugins/overview)                                                      | “Use plugins” / “Understand what a plugin is”                                                                                                          | Documents plugin components and marketplace/folder sources. It is not evidence that an arbitrary Git source is trusted or safely installable.                                                                                                                        |
| O1  | [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins)                                                   | lifecycle hooks; installed-server policy                                                                                                               | Documents that non-managed Codex plugin hooks are skipped until reviewed/trusted; does not document the requested `onFailure: block` contract.                                                                                                                       |
| O2  | [Responses multi-agent](https://developers.openai.com/api/docs/guides/responses-multi-agent)                                     | overview (beta/model limits); `max_concurrent_subagents`                                                                                               | Documents hosted Responses API orchestration, not installed Codex CLI worker stop/resume behavior.                                                                                                                                                                   |
| O3  | [Agents API multi-agent](https://developers.openai.com/api/docs/guides/agents-api/multi-agent)                                   | enablement; “Request a model for each subagent”                                                                                                        | Documents create/message/wait/interrupt and that a model named in instructions is not an allowlist; not a Codex per-worker model/effort guarantee.                                                                                                                   |
| O4  | [Codex App Server](https://learn.chatgpt.com/docs/app-server)                                                                    | overview/protocol                                                                                                                                      | Documents app-server transports and integration; not a local lifecycle observation.                                                                                                                                                                                  |
| F1  | Controller receipts `rp605-lifecycle-receipt.json` and `rp605-lifecycle-final-phase.json`                                        | current-harness API fixture, 2026-12-11                                                                                                                | Records same canonical worker running → native interrupt → `interrupted` while phase remained `started` → follow-up → `completed` with matching nonce. It explicitly excludes CLI V3 durability, per-worker model/effort, fresh context, process cleanup, and hooks. |

## Feature matrix

`KEEP` means Rig keeps the existing protective mechanism now. `WRAP` means a
bounded _candidate_ integration is justified for a separately approved
follow-up; it is not adopted by this report. No row is `RETIRE`: verdict,
coverage, review floor, claims/revalidation, exact-head evidence, and HOLD/STOP
remain Rig contracts.

| Requested feature                                                 | Rig overlap                                         | Classification | Evidence / installed-version boundary                                                                                                                                                                  | Decision | Explicit unknown or unavailable reason                                                                                                                         | Follow-up ticket                                       |
| ----------------------------------------------------------------- | --------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Claude Advisor (`advisorModel`, `/advisor`, `--advisor`)          | model selection and advisory-cost decisions         | DOCUMENTED     | C1 directly documents all three interfaces, with separate v2.1.260+ non-interactive `/advisor` and v2.1.300+ AWS/Anthropic-managed Google conditions. Installed 2.1.341 is only a version observation. | KEEP     | No Claude invocation: feature-flag fetch, account/provider availability, inherited-subagent behavior, whole-context cost, and verified outcome are unmeasured. | RP-603 (configuration/model role only)                 |
| Claude Code Review and `REVIEW.md`                                | `code-reviewer`, structured verdict contract        | DOCUMENTED     | C2 documents Code Review’s findings/check-run shape and `REVIEW.md` base-branch use; installed 2.1.341 remains only a version observation.                                                             | KEEP     | No primary evidence maps the native finding/check run or `REVIEW.md` to Rig’s required verdict/coverage fields; no review was run.                             | RP-644 (triage research only)                          |
| Claude `/ship` and `/steward`                                     | `pr-ship`, review/merge stewardship                 | DOCUMENTED     | C2 documents local `/ship`, PR Steward, branch-rule control, and fallibility.                                                                                                                          | KEEP     | Current evidence does not establish installed command availability, repository linkage, approval policy, or a substitute for Rig review gates.                 | RP-644 (triage research only)                          |
| Claude auto mode and `permissions.denyInsteadOfPrompting`         | `guard-bash`, unattended posture                    | DOCUMENTED     | C3 says `true` is honored from user settings or `--settings`, v2.1.319+.                                                                                                                               | KEEP     | Effective setting, command classification, and fail-closed action behavior were not read or exercised; a present key is not a guarantee.                       | RP-547 (spike); RP-548 (conditional, blocked)          |
| Claude scheduled tasks, `/loop`, and background continuation      | `loop` wait/continuation procedure                  | DOCUMENTED     | C4 distinguishes session-scoped tasks, restored-on-resume exceptions, cloud/Desktop, and `/loop`; CLI docs separately describe background-session supervision.                                         | WRAP     | No fixture establishes durability, quota behavior, restart semantics, or the ticket’s claimed 30-day behavior. Native state remains advisory if later wrapped. | RP-568 (coordination/leaves)                           |
| Claude `PreSkillShellCommand`                                     | hook protection around injected shell commands      | DOCUMENTED     | C5 documents v2.1.332+, blocking requirements, and `onFailure: "block"`.                                                                                                                               | KEEP     | No hook was configured or run; C5 itself notes bypass/placement limits. It cannot prove this checkout’s existing guard is redundant.                           | None                                                   |
| Claude `Interrupt`                                                | interruption/accounting                             | DOCUMENTED     | C5 documents v2.1.335+, event inputs, and that output/exit code is ignored except terminal sequencing.                                                                                                 | KEEP     | No observed interrupt or durable recovery/claim semantics; the event is not a Rig HOLD/STOP replacement.                                                       | None                                                   |
| Claude plugins installed from Git                                 | plugin-delivery decision                            | NOT_AVAILABLE  | C6 supports marketplace and supplied-folder sources, but the reviewed primary material did not establish the requested arbitrary-Git install/trust contract.                                           | KEEP     | No source/commit verification, trust behavior, or install was performed; no conclusion about safe Git delivery follows.                                        | None (RP-638/RP-490 do not cover this contract)        |
| Codex hooks with `onFailure: block`                               | Codex projection hooks and fail-closed guards       | NOT_AVAILABLE  | O1 documents hook loading and explicit review/trust gating, but not the requested `onFailure: block` schema/effect.                                                                                    | KEEP     | Exact event/schema/failure behavior on Codex 0.175.0 is not documented in the evidence set and no fixture was run.                                             | None                                                   |
| Codex current-harness lifecycle transport (interrupt → follow-up) | worker delegation and continuation                  | LIVE_VERIFIED  | F1 proves this one API transport sequence on the same canonical worker and matching nonce. O2/O4 remain documentation only.                                                                            | WRAP     | It does **not** prove Codex CLI V3 durability, CLI stop/resume, fresh context, process-tree cleanup, hooks, or any per-worker model/effort behavior.           | RP-568 (continuation); RP-603 (model/effort gap)       |
| Codex per-worker model and effort                                 | worker model/effort policy                          | NOT_AVAILABLE  | O3 permits requesting a subagent model in instructions and explicitly says that does not enforce an allowlist.                                                                                         | KEEP     | No primary evidence here establishes enforced per-worker model **and effort** selection for installed Codex; no configuration or worker was inspected.         | RP-603                                                 |
| Codex OpenTelemetry for subagent lifecycles                       | RP-567 observability                                | NOT_AVAILABLE  | No reviewed primary Codex source specifies an installed exporter, lifecycle event schema, propagation, retention, or failure-isolation contract.                                                       | KEEP     | Telemetry shape and delivery are unknown; tool/API metadata cannot substitute for a trace.                                                                     | RP-645 (triage research only; coordinates with RP-567) |
| Codex custom gateways and model discovery                         | provider selection and external-provider boundaries | DOCUMENTED     | O4 documents app-server connection transports. The local `--oss`/`--local-provider` help observation is only surface availability.                                                                     | WRAP     | No gateway route, discovered model set, credentials, authorization boundary, or policy was read or exercised.                                                  | RP-603 (model/provider role boundary only)             |

## Bounded follow-up definitions and bindings

These four-part definitions distinguish existing work from two controller-filed
triage-only research items. The current Jira records were read only here; no
issue, state, label, release, or assignment was changed by this audit worker.

1. **Codex CLI/effective-model evidence, not API transport repetition.** Finding:
   F1 closes only the current-harness interrupt/follow-up transport question;
   it leaves Codex CLI V3 durability and effective per-worker model/effort
   unknown. Evidence: F1 and the per-worker matrix row. Scope/acceptance: if
   separately authorized, establish exact CLI version, documented configuration
   surface, and observable effective worker model/effort without provider
   routing changes; acceptance requires each unobservable part to remain
   labelled so. Alternatives: retain Rig's fixed role configuration and make no
   native wrapper. **Existing mapping: RP-603** already owns cross-harness role,
   provider, model and effort projection; no new ticket is proposed.
2. **Claude review-to-verdict mapping assessment.** Finding: C2 documents
   review/steward agents but no Rig verdict contract. Evidence: C2 and the
   Code Review/`/ship` rows. Scope/acceptance: after quota recovery, one
   non-production sample with native output mapped against all
   required Rig verdict and blocker fields; acceptance requires every missing
   field to be explicit. Alternatives: retain `code-reviewer`/`pr-ship` without
   a native mapping; no custom parser unless wrapping is shown insufficient.
   **Bound to RP-644:** triage research only; it is neither activated nor
   implementation authority.
3. **Claude continuation adapter assessment.** Finding: C4 has several
   scheduling surfaces with session/restart constraints that differ from Rig.
   Evidence: C4 and the scheduling row. Scope/acceptance: compare one bounded
   continuation scenario against the existing run journal, claims, HOLD/STOP,
   and checkout ownership; acceptance requires no loss of those invariants.
   Alternatives: retain the `loop` skill unchanged; use native scheduling only
   as an operator aid. **Existing mapping: RP-568**, specifically its promoted
   leaves RP-579 (Codex primitives), RP-580 (Claude primitives), and RP-582
   (handoff-safety acceptance); no new ticket is proposed.
4. **Observability evidence inventory.** Finding: no Codex lifecycle telemetry
   schema is evidenced. Evidence: O1–O4 and the OpenTelemetry row. Scope/
   acceptance: version-pinned primary-schema inventory plus one redacted trace
   only if available; acceptance requires event identity,
   delivery/failure isolation, retention, and privacy boundaries. Alternatives:
   retain RP-567’s existing scope and collect no native telemetry; a custom
   collector needs the Adopt/Wrap/Extend/Build alternatives analysis first.
   **Bound to RP-645:** triage research only and coordinated with RP-567; it is
   neither activated nor implementation authority.

## Authoritative deduplication map (read-only)

Read 2026-12-11 from the configured Jira adapter; no issue, state, label,
release, or assignment was changed.

| Existing item | Relation to this audit                                                                      | Outcome                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| RP-547        | Native sandbox/rulebook-protection spike, including Claude/Codex native protective behavior | Keep separate. It is the authoritative evidence path for auto-mode/sandbox claims, not a reason to weaken Rig guards. |
| RP-548        | Conditional strict unattended sandbox posture, blocked by RP-547                            | Keep separate and blocked as recorded; this audit neither activates nor satisfies its live-probe entry gate.          |
| RP-568        | Controller-session economy coordination item with continuation/context leaves               | Existing home for continuation and handoff proposal 3; no duplicate ticket.                                           |
| RP-567        | Native usage/subscription-quota observability coordination item                             | Coordination home for RP-645; it does not itself define lifecycle OpenTelemetry schema evidence.                      |
| RP-603        | Role-to-model configuration across harnesses, including advisor and effort projections      | Existing home for model/advisor/effective-role questions and proposal 1; no duplicate ticket.                         |
| RP-644        | Native Claude review output against the Rig verdict contract                                | New triage-only research item for proposal 2; neither activated nor a gate-retirement decision.                       |
| RP-645        | Codex lifecycle OpenTelemetry evidence inventory                                            | New triage-only research item for proposal 4; coordinates with RP-567 and changes no observability runtime.           |

## Reproducibility and remaining hold

- Admission branch/head: `docs/RP-605-native-feature-audit` /
  `944b3ac0b3d0b4f8e4b2ed8f9002f7cdc615ed35`.
- Previous report commit preserved: `c84a2a42cabda1160892f8a0337c935bd145a2e3`.
- Two current-harness API agent turns were used for F1; no external vendor CLI
  or Claude probe, provider-selection test, hook/plugin trust action, or source
  edit occurred. Claude’s quota constraint remains respected.
- The report is complete at its authorized evidence boundary, with follow-up
  bindings recorded above. Any future research remains separately authorized;
  F1 does not turn documentation rows into live CLI or provider claims.
