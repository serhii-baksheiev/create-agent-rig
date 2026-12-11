# RP-561 — passive OpenCode compatibility assessment

**Decision status:** research only; this is not an adoption, implementation, or
runtime-compatibility decision. Evidence was collected on 2026-12-11 using
local static reads and public upstream documentation/source pages only. No
OpenCode binary, provider, model, session, dependency installation, or active
harness probe was used.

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
| Rig projection              | Local static read at `b3e619d6`: `templates/agent-os/universal/.claude/` has six agent definitions and nine skills; `.codex/` has six agents and hooks; `.agents/skills/` has nine skills. `find` found **zero** OpenCode paths within `templates/agent-os/universal/`; repository RP-615 experiments are outside that shipped payload scope.                                                                                | No shipped OpenCode projection exists.                                                                                             |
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
for a combined **35–70 engineer-day** planning envelope. These are engineering
assumptions grounded in the current six-role, hook, projection and three-OS
surfaces; they are not runtime-proven estimates, a delivery commitment, or an
adoption forecast.

Under stable upstream APIs, ordinary supported-release drift is estimated at
**1–3 engineer-days per release** for contract review, projection drift and
three-OS rechecks. A changed hook model, new guard semantics, or any other
scope-changing upstream behavior is a separate work package, not covered by
that range. Annual maintenance, provider/model cost, and per-user cost remain
**UNKNOWN** because no evidence measures them.

**Recommendation:** retain no native OpenCode support now. Publish, if desired,
only the accurate `AGENTS.md` guidance-only position. Reconsider VS-6 only
under a separate owner-authorized slice that first pins an exact OpenCode V2
release and a released Probity version (or explicitly accepts no Probity), then
defines static adapter/doctor/projection contracts before any bounded runtime
experiment. The required runtime proof remains outside RP-561's passive scope.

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
