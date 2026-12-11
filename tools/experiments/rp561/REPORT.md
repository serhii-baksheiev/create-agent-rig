# RP-561 — passive OpenCode compatibility assessment

**Decision status:** research only. This is neither an adoption, implementation,
nor runtime-compatibility decision. The report was corrected on 2026-12-11 from
local static reads at `fafb093606cfdfa5c78ca0d63240cfa044a790aa` and current
upstream primary documentation accessed that day. No OpenCode executable,
provider, model, account, session, dependency installation, or active harness
probe was used.

## User need

**Documented owner product goal, not observed external demand:** the owner made
OpenCode support a stated goal in RP-561 comment 25455, and recorded that
RP-603 needs this item's third-projection research. That comment's initial
executor-only shape was subsequently superseded: RP-561 comment 25546 sets a full third harness as the later,
unassigned target, while retaining an executor-under-runner stage planned for
1.10.0. Full support is explicitly not a condition of 1.8.0, 1.9.0, or 1.10.0.

There is no observed external user, customer, cohort, usage rate, or demand
measurement in the evidence reviewed here. The concrete technical need behind
the owner goal is instead protective parity: RP-538 and RP-615 found that
OpenCode does not run Rig hooks, so a future supported path must separately
cover guard/refusal behavior, including shell as well as edit actions. This is
not evidence that a native integration is ready or approved.

Those assurances include rules, guarded file/shell actions, reusable skills,
role-separated review, doctor evidence, usage records, and cross-platform
installation. Guidance alone is useful, but it must not be labelled equivalent
to native Rig support: the existing Rig payload explicitly projects only Claude
Code and Codex.

OpenCode's current documentation gives a concrete low-friction path for the
first part: it loads a repository `AGENTS.md`, scoped from workspace to project
root, and documents it as persistent project guidance. It also falls back to
`CLAUDE.md` where an `AGENTS.md` is absent. [Instructions](https://opencode.ai/docs/instructions)

## Evidence and version boundary

| Item                        | Observed, pinned evidence                                                                                                                                                                                                                                                                                                                                                                                                    | Assessment consequence                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Rig projection              | Local static read at `fafb093606cfdfa5c78ca0d63240cfa044a790aa`: `templates/agent-os/universal/.claude/` has six agent definitions and nine skills; `.codex/` has six agents and hooks; `.agents/skills/` has nine skills. `find` found **zero** OpenCode paths within `templates/agent-os/universal/`; repository RP-615 experiments are outside that shipped payload scope.                                                | No shipped OpenCode projection exists.                                                                                             |
| Rig integration declaration | `.rig/integrations.json` declares selected `@nizos/probity` **1.10.1** for `claude-code` and `codex` only. The earlier observation found no installed `node_modules/@nizos/probity/package.json`; the current static read finds packaged metadata at that path with version **1.10.1** and no OpenCode reference in the packaged metadata or files. No runtime proof was collected.                                          | A project declaration is not installed-metadata proof and does not include OpenCode.                                               |
| OpenCode                    | Current public docs read 2026-12-11 describe **V2** and say V1 plugins do not run in V2; the docs do not provide an exact CLI release in the evidence used here.                                                                                                                                                                                                                                                             | Pin an exact `@opencode/cli` release before any later design or probe; version-specific behavior is otherwise unknown.             |
| Probity                     | npm's public package page listed stable **1.10.1** (and canary releases) when read. The current local static read of packaged **1.10.1** metadata and files found no OpenCode reference. Upstream Probity PR [#65](https://github.com/nizos/probity/pull/65) is still **open**, proposes an OpenCode vendor, and its own text says it was pinned to a fork/branch until merged and released. No runtime proof was collected. | Do not treat the open PR or a canary as upstream released support; the packaged static read does not establish runtime capability. |

The upstream sources are intentionally version-sensitive: OpenCode V2 changed
the plugin API and server/client contracts, while retaining many file-based
definitions. [V1 migration guide](https://opencode.ai/docs/migrate-v1)

## Parity assessment

`Available` below means documented by upstream or present locally; it does not
mean proven equivalent. `Unknown` remains unknown because the passive boundary
forbids an execution probe.

| Rig concern                   | Current evidence                                                                                                                                                                                                                                                                                               | Passive result                                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rulebook                      | OpenCode directly loads `AGENTS.md`; it combines discovered instruction files and documents the ordering.                                                                                                                                                                                                      | **Documented-only available.** Root rules can reach OpenCode, subject to its own discovery/configuration/version behavior. No proof that every Rig instruction, update, compaction, or nested-worktree behavior is equivalent.                                                                                                  |
| Guards / hooks                | Rig has Claude settings and Codex hook projections, but no OpenCode payload. OpenCode V2 plugins can register tool/session hooks; permissions are an ordered allow/ask/deny policy. [Plugin migration](https://opencode.ai/docs/build/plugins/migrate-v1), [permissions](https://opencode.ai/docs/permissions) | **Gap.** A native V2 plugin/adapter would have to translate each guard's event, refusal semantics, timeout, environment/root resolution, and hook ordering. It cannot be inferred from the existing Claude/Codex hook files.                                                                                                    |
| Skills                        | OpenCode's current [Skills documentation](https://opencode.ai/docs/skills/) documents project-compatibility discovery from both `.claude/skills` and `.agents/skills`, as well as `.opencode/skills` and configured sources.                                                                                   | **Documented compatibility discovery.** The existing Rig skill directories are discoverable on the documented path; a separate OpenCode projection is not required for that discovery. Skill descriptions, IDs, precedence, agent permission enforcement, and full Rig workflow parity remain unproven without a runtime probe. |
| Roles                         | OpenCode supports custom primary/subagents and per-agent permissions; it includes `explore` and `general` read/research roles. [Agents](https://opencode.ai/docs/agents/)                                                                                                                                      | **Partial documented capability, no Rig role mapping.** The six Rig roles would need purpose, model-routing, permission, and dispatch-recording mappings. A role name alone would not preserve the review gate.                                                                                                                 |
| Doctor / ownership            | Rig doctor audits `.claude/hooks/`, `.husky/`, manifest ownership and neighbouring tests, and expressly says wiring is unchecked. No OpenCode path is in that scope.                                                                                                                                           | **Gap.** An OpenCode adapter/plugin would need a new ownership/doctor contract and tests; current doctor cannot certify it.                                                                                                                                                                                                     |
| Usage / run authority         | Current Codex/Claude wiring invokes `record-session-usage` and `record-dispatch` with a harness argument. No OpenCode wiring or record was found.                                                                                                                                                              | **Gap.** Session/usage/cost and authority lifecycle evidence are unsupported; no economics can be claimed.                                                                                                                                                                                                                      |
| Permissions                   | OpenCode V2 documents ordered rules for `read`, `edit`, `shell`, `subagent`, skills, web, MCP and plugin tools; its defaults and matching model are OpenCode-specific.                                                                                                                                         | **Capability exists, semantic parity unknown.** A least-privilege mapping must be designed and exercised per exact release; it is not a substitute for Rig guards by assertion.                                                                                                                                                 |
| Plugins / integration surface | OpenCode plugins can add hooks, tools, agents, commands and integrations, and exact versions can be pinned. [Plugins](https://opencode.ai/docs/plugins)                                                                                                                                                        | **Candidate mechanism only.** Its automatic package loading/updating behavior increases the maintenance and supply-chain surface unless explicitly pinned and governed.                                                                                                                                                         |
| Platforms                     | OpenCode documents terminal, desktop and web forms and a native-binary npm installation path; Rig's existing hook adapters contain platform-specific shell/PowerShell behavior. [OpenCode intro](https://opencode.ai/docs/)                                                                                    | **Unknown.** No macOS/Linux/Windows OpenCode adapter compatibility was exercised. Cross-platform support cannot be declared from documentation.                                                                                                                                                                                 |

## Full-harness acceptance matrix

`DOCUMENTED` means only that the cited primary documentation describes an
interface. `RUNTIME UNVERIFIED` means it was not exercised in this passive
assessment; it is not a negative runtime result or a compatibility claim.

| Required concern            | DOCUMENTED / measured evidence                                                                                                                                                                                               | RUNTIME UNVERIFIED or UNKNOWN                                                                                                                                                                    | Consequence for full support                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Rulebook/session start      | [Instructions](https://opencode.ai/docs/instructions) documents root `AGENTS.md` discovery and `CLAUDE.md` fallback only where `AGENTS.md` is absent (accessed 2026-12-11).                                                  | Exact `inject-rules` equivalence across worktrees, compaction, updates, and disabled project config.                                                                                             | Native discovery is helpful but does not establish equivalent session-start control.                       |
| Before-tool event           | The V2 [plugin migration guide](https://opencode.ai/docs/build/plugins/migrate-v1) documents `ctx.tool.hook("execute.before", ...)` (accessed 2026-12-11).                                                                   | Coverage for every tool, headless `run`, Windows, subagents, and batches.                                                                                                                        | First later feasibility probe must observe each protected action and its actual non-execution.             |
| Before-tool payload         | That guide's example reads `event.tool` and `event.input`; these are the only payload fields this review can document.                                                                                                       | Complete payload schema, shell dialect/process metadata, and origin metadata.                                                                                                                    | Do not design a guard adapter from undocumented fields.                                                    |
| Refusal and reason to model | The guide's example throws an `Error` from `execute.before`.                                                                                                                                                                 | Whether throwing blocks every tool; the channel and exact reason delivered to the model; retry behavior.                                                                                         | **UNKNOWN:** a model-visible refusal is not established until an exact-version runtime test records it.    |
| Protective guards           | The pinned Rig payload has shared guard scripts and existing Claude/Codex projections.                                                                                                                                       | Hook ordering, shell-write coverage, timeout/failure semantics, and bypass resistance in OpenCode.                                                                                               | A future adapter must call the same scripts, never implement a second guard engine.                        |
| Permissions                 | [Permissions](https://opencode.ai/docs/permissions/) documents ordered `allow`/`ask`/`deny`, including `shell`, `edit`, and `subagent`; configured denies remain enforced for non-interactive clients (accessed 2026-12-11). | Exact pattern semantics against each Rig protected action.                                                                                                                                       | Defense in depth only; permissions are not a substitute for shared guards.                                 |
| Owner's V1-era `task` term  | The current V2 sources call the child-agent action `subagent`; no `task` action was established by the current sources read here.                                                                                            | Whether a pinned target release accepts `task`, aliases it, or has compatible semantics.                                                                                                         | **UNKNOWN:** do not silently translate it in a future implementation.                                      |
| Stop gate                   | Rig currently wires `gate-stop-dod` at Stop in both supported projections.                                                                                                                                                   | **UNKNOWN:** a documented OpenCode session-end veto/stop hook that enforces an equivalent DoD gate for a controller not run by the runner.                                                       | Blocking full-harness feasibility gap. The runner-observed executor stage is not an equivalent.            |
| Roles and models            | [Agents](https://opencode.ai/docs/agents/) documents project agents, `mode: subagent`, and a per-agent `model`; an unconfigured subagent inherits its parent model (accessed 2026-12-11).                                    | RP-603 mapping and provider/model availability.                                                                                                                                                  | The existing six roles need a generated mapping from the Claude-shaped source.                             |
| Independent review          | The same source says subagents run in fresh child-session context and can have a configured model.                                                                                                                           | **UNKNOWN:** a Rig-compatible dispatch that requires fresh-context reviewer isolation, pinned model, dispatch/usage records, and no author self-review.                                          | Documented primitives are insufficient to claim the review gate.                                           |
| Skills                      | Current OpenCode skills documentation describes discovery from `.claude/skills` and `.agents/skills`.                                                                                                                        | IDs, precedence, permission enforcement, and full workflow parity.                                                                                                                               | Reuse native discovery where it suffices; do not copy shared canonical skills to manufacture a third copy. |
| Unattended/rulebook         | Rig has checkout-scoped `unattended-flag` and `guard-rulebook`; both are wired in existing harnesses.                                                                                                                        | **UNKNOWN:** a native OpenCode unattended signal and pre-edit binding with the same checkout allow-list semantics. Docs only say non-interactive clients decide `ask`, which is not equivalence. | Required full-harness control and blocking test surface.                                                   |
| Doctor, usage, claims       | Rig doctor, ownership, usage, and dispatch mechanisms are locally measurable.                                                                                                                                                | **UNKNOWN:** an OpenCode lifecycle sufficient for their evidence contracts.                                                                                                                      | Existing doctor cannot certify an OpenCode adapter without a new contract.                                 |
| Headless CLI                | [CLI docs](https://opencode.ai/docs/cli/) document `opencode run` for scripts and CI (accessed 2026-12-11).                                                                                                                  | `--format json`, `serve`, exact exit/stream contract, and headless guard behavior; the current CLI page does not document them.                                                                  | Pin a release and capture its official reference or `--help` before using those claims.                    |
| Probity                     | Local integration declaration selects Probity 1.10.1 only for Claude Code and Codex.                                                                                                                                         | Released OpenCode vendor capability.                                                                                                                                                             | Do not bridge/impersonate Claude accounts; accept absence only under later owner direction.                |
| Platforms                   | Existing Rig adapters contain Unix/Windows wiring.                                                                                                                                                                           | macOS, Linux, and Windows OpenCode behavior. No absence of a documented bypass is proof of absence.                                                                                              | Three-OS runtime evidence is required later.                                                               |

## Probity availability

The distinction is material:

- **Local declaration and packaged metadata:** Probity 1.10.1 is selected only
  for `claude-code` and `codex`. The earlier observation found the package
  absent; the current static read of `node_modules/@nizos/probity/package.json`
  finds version 1.10.1. No OpenCode reference was found in its packaged metadata
  or files, which is not runtime proof of vendor capability.
- **Released public material:** the public npm page identifies 1.10.1 as the
  stable tag at observation time. It does not establish OpenCode support.
- **Upstream source state:** Probity PR #65 is open and advertises an OpenCode
  vendor/adapter. An open PR is prospective source evidence, not release
  support or runtime proof.

Therefore the passive evidence does not establish Probity runtime support for
OpenCode. This is not a claim that it cannot exist in a later release; it is a
boundary on what this assessment may assert.

## Alternatives

| Alternative                               | Value                                                                                                         | Boundary / cost                                                                                                                                                                                                                                                               | Current recommendation                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md` rulebook only                 | Gives OpenCode users repository guidance without a new native adapter.                                        | Does not supply Rig guards, doctor certification, usage/dispatch evidence, role routing, or Probity enforcement. Instruction precedence and local configuration remain OpenCode concerns.                                                                                     | **Document as guidance-only**, never as full Rig compatibility.                                                             |
| Kernel-dispatched OpenCode candidate VS-6 | A plausible future place to centralize guard/authority semantics and reduce duplicate harness-specific logic. | Requires a version-pinned OpenCode V2 adapter/plugin, an event/permission mapping, projection/install/doctor/usage contract, cross-platform tests, and a released Probity decision. The present repository contains no VS-6 implementation evidence in this assessment scope. | **Keep as a candidate only.** Do not construct or select it from this research item.                                        |
| No OpenCode support                       | Preserves the current two-harness contract and avoids an untested security/maintenance claim.                 | Users receive no native OpenCode integration beyond independently following repository guidance.                                                                                                                                                                              | **Current native-support position.** Retain until a separately authorized, version-pinned compatibility slice has evidence. |

## Planning envelope, maintenance surface and bounded recommendation

The acceptance matrix is the governing full-support map; this planning section
does not replace its explicit UNKNOWNs with an estimate.

### Measured current inventory

At the pinned local revision, `find` measured **6** Claude agent definitions,
**9** Claude skills, **11** direct hook-entry modules (**15** hook `.mjs` files
including libraries), **6** Codex agent projections, **9** `.agents` skill
projections, and **15** existing hook/unattended/dispatch-oriented test files
(out of **196** `*.test.ts` files). There is no `.opencode/` payload path.
These are present-file counts, not a claim about runtime parity.

### Conditional future file and test inventory

No layout is approved. The bands below are planning assumptions, not false
precision: they assume a pinned V2 release, shared existing guard scripts,
native reuse of discoverable skills where sufficient, and no new orchestrator
or PromptEngine.

| Conditional increment                   | Files | Test files | Logical cases before OS expansion                                                                                                                                      |
| --------------------------------------- | ----: | ---------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.10 executor under runner              |  6–12 |       5–10 | session/instruction setup; two executor roles; edit and shell refusal; runner-observed outcome; CLI contract; projection/pack checks                                   |
| Later full harness beyond executor      | 14–26 |      12–22 | six roles; controller/dispatch; reviewer isolation/model pin; stop gate; unattended/rulebook; usage/doctor; every protected guard category; lifecycle/refusal contract |
| Combined possible third-harness surface | 20–38 |      17–32 | Union of the preceding rows, with shared cases counted once                                                                                                            |

The estimates distinguish test _files_ from logical cases. A selected logical
case requires **three OS executions** (macOS, Linux, Windows), therefore `N`
cases require `3N` executions; neither number is inferred from another. The
full-harness test budget must cover event/payload/refusal delivery; each
protected action; shell and edit coverage; subagent/batch behavior; stop
allow/block; session-start rules; reviewer fresh context/model pin; unattended
rulebook control; usage/doctor evidence; and Windows. Several cannot be
specified honestly until the exact-version feasibility gaps close.

The maintenance obligations would include upstream V2 API changes; plugin
lifecycle and version pinning; guard/refusal semantics; a third projection;
role and permission mappings; doctor and usage contracts; platform behavior;
and Probity vendor release tracking.

**Low-confidence engineering planning estimate — not a measured cost or an
implementation approval.** The ranges assume one experienced engineer, a
pinned OpenCode V2 release, a settled Probity decision, reuse of existing guard
scripts rather than a second implementation, and macOS/Linux/Windows coverage.
They exclude waiting on upstream APIs or releases, provider/model spend, and
runtime-probe remediation.

| Work package for full parity                 |      Planning range | Why it is included                                                                                                                                          |
| -------------------------------------------- | ------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Projection, contract and generator/docs work |  7–12 engineer-days | A third generated projection, six-role/permission mapping, install and ownership/doctor contracts, and the sync/pack documentation that keeps them coupled. |
| Safety, roles and lifecycle work             | 12–25 engineer-days | Equivalent guard/refusal paths, role routing, stop/authority/usage and unattended behavior; the existing hook files do not prove those OpenCode semantics.  |
| Tests, CI and platform evidence              |  6–13 engineer-days | Blocking tests plus macOS/Linux/Windows coverage for the projection and protective paths.                                                                   |

An executor-under-runner slice is **10–20 engineer-days**: repository guidance,
the two executor roles, and the required protective paths observed from outside
the runner. Full third-harness parity is an **additional 25–50 engineer-days**,
for a combined **35–70 engineer-day** planning envelope. These are
**LOW-confidence engineering assumptions** grounded in the measured six-role,
hook, projection and three-OS surfaces; they are not runtime-proven estimates,
a delivery commitment, a lower-cost claim, or an adoption forecast.

Under stable upstream APIs, ordinary supported-release drift is estimated at
**1–3 engineer-days per release** for contract review, projection drift and
three-OS rechecks. A changed hook model, new guard semantics, or any other
scope-changing upstream behavior is a separate work package, not covered by
that range. Annual maintenance, provider/model cost, and per-user cost remain
**UNKNOWN** because no evidence measures them.

**Recommendation:** retain no native OpenCode support now. The 1.10 executor
remains the owner-directed, runner-observed future stage, contingent on RP-610;
it must not be promoted to full support. The later full third harness remains
unassigned. Reconsider implementation only under a separate owner-authorized
slice that pins an exact OpenCode V2 release and a released Probity version (or
explicitly accepts no Probity), then resolves the acceptance-matrix UNKNOWNs
before any bounded runtime experiment. Do not bridge Claude accounts into
OpenCode, impersonate Probity, introduce a second guard implementation, or
invent a new orchestrator/PromptEngine.

## Evidence gaps left deliberately open

- Exact OpenCode CLI/package version and release notes were not installed or
  queried through a local runtime.
- No OpenCode hook, permission, skill, agent, usage, doctor, or platform path
  was executed; all parity beyond the documented interface is unknown.
- The current packaged Probity 1.10.1 static read found no OpenCode reference
  in metadata or files; it is not runtime proof. The open upstream PR is not
  adequate substitute evidence.
- The historical admission-run Jira capture referenced by the handoff is not
  present in this worktree. The current item and owner comments 25455, 25477,
  and 25546 were read again during the 2026-12-11 recovery; those reads support
  the product-goal and sequencing statements above. They establish neither
  external demand nor runtime compatibility.
