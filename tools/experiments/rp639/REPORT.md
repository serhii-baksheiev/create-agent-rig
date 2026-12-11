# RP-639 — dependency reuse research

## Problem and boundary

The reported SMB outcome is a decision-quality signal, not measured evidence of a
specific cost or cause: custom table work was later replaced by an existing
solution. This report therefore does not quantify incident cost or infer that a
package category is safe. It asks how a consumer project can make reuse visible
before it starts bespoke work.

This is not a proposal to change Rig, install a package, or weaken its published
CLI constraint. Rig's dependency rule is specific to the published CLI
([memory boundary](../../../docs/decisions/memory-rig-boundary.md#L69-L81)); a
consumer needs its own decision and cannot inherit either that prohibition or a
permission from it. A new consumer dependency is Tier 2 and needs a proposal and
human decision ([autonomy](../../../.claude/rules/autonomy.md#L20-L30)).

The useful transferable principle is the existing Adopt → Wrap → Extend → Build
ladder: build only after an existing solution cannot meet a documented
requirement ([ADR-RP-400](../../../docs/decisions/adopt-wrap-extend-build.md#L9-L23)).

## Alternatives

| Option                       | Benefits                                                                                                                | Limits / decision                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No change                    | No new process or false assurance.                                                                                      | Reuse remains dependent on individual memory; retain only if the team accepts that risk.                                                                      |
| Rule-only reminder           | Low cost; can prompt the ladder in planning or PR templates.                                                            | Not proof that installed or proposed packages are suitable; easily skipped and cannot resolve license, security, compatibility, or support evidence.          |
| Configurable consumer policy | Lets a repository state its approval owners, evidence fields, and exceptions without prescribing a global package list. | It is configuration and may be security-sensitive; define ownership and review before automation.                                                             |
| Deterministic enforcement    | Can require a decision record or manifest/lockfile evidence for a declared dependency change.                           | Cannot determine general package safety or product fit from a name/category; avoid blocking bespoke code merely because an approval workflow is inconvenient. |
| New Rig-native subsystem     | Centralizes workflow.                                                                                                   | Not justified by the evidence: it expands scope before a consumer policy and its failure modes are understood. Reject for now.                                |

## Minimal recommendation

Start with a consumer-owned, human-reviewed decision record for work that would
otherwise add a UI component or dependency. It should record:

1. The user-facing requirement and constraints (including accessibility,
   performance, supported platforms, and maintenance owner).
2. Installed capabilities examined first, then externally proposed candidates.
3. The Adopt/Wrap/Extend/Build outcome and why earlier rungs do not satisfy the
   requirement.
4. For any new dependency: exact package/version source, license review,
   registry/provenance evidence, known security review result, compatibility
   and bundle/runtime impact, rollback/removal plan, and the approving owner.
5. For bespoke code: the unmet requirement, boundary, acceptance scenarios, and
   a follow-up date to reconsider reuse when the constraint changes.

This is a proposal trigger, not installation authority. Only after the owner
approves Tier 2 work should the consumer modify its manifest and lockfile. The
manifest and lockfile are evidence of the selected artifact, not proof of its
safety or fitness.

## Trust boundaries

| Component                     | Positive responsibility                                                                     | Explicit non-authority / negative case                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Product owner                 | Accepts trade-offs and authorizes Tier 2 dependency changes.                                | Does not delegate package safety to an agent or a category label.                                  |
| Team/agent                    | Finds installed options, documents comparable evidence, and implements the approved choice. | Must not add a dependency or custom substitute solely to bypass approval.                          |
| Registry and package metadata | Identifies the requested artifact/version.                                                  | Does not establish provenance, support, security, license suitability, or compatibility by itself. |
| Lockfile                      | Pins the resolved dependency graph for the consumer's build.                                | Does not make an unreviewed artifact approved or safe.                                             |
| Deterministic check           | Verifies declared required fields and exact manifest/lockfile changes.                      | Cannot decide UX quality, maintenance fitness, or general package safety.                          |

## Table-component scenario

| Scenario                                                                                                                         | Expected decision                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An installed design-system table supports required sorting, keyboard access, virtualization, and the product's styling boundary. | Adopt it; add focused integration tests for the consumer's data and accessibility behavior.                                                                   |
| An installed table is adequate except for a small product-specific adapter.                                                      | Wrap or extend it behind a consumer-owned adapter; test the adapter contract and retain an upstream upgrade/removal path.                                     |
| A proposed table package appears popular but has no reviewed license/provenance/compatibility evidence.                          | Do not install. Escalate the Tier 2 proposal; popularity or category is insufficient.                                                                         |
| The available table libraries cannot meet a documented required interaction or platform constraint.                              | Build the smallest bespoke component after the constraint and alternatives are reviewed; do not claim “no library exists” without recording the search scope. |
| A developer wants a custom table only because the dependency approval path is slower.                                            | Reject the rationale; process avoidance is not an architectural requirement.                                                                                  |

## Migration and backwards compatibility

For a future replacement of bespoke UI with an adopted component, preserve the
consumer-facing contract first: inventory inputs, output events, keyboard and
screen-reader behavior, persisted preferences, visual states, telemetry, and
error/loading/empty states. Put the adapter at that boundary, run old and new
implementations behind a reversible consumer-controlled switch only when there
is a concrete rollout need, and remove the old path after measured acceptance.
Do not silently change public props, saved data formats, or accessibility
semantics as part of the dependency swap.

Compatibility tests should cover callers at the boundary, migration of saved
state where it exists, keyboard navigation, screen-reader labeling, empty/error
states, server/client rendering constraints, and rollback to the previous
implementation. A lockfile diff alone is not migration evidence.

## Test and review scenarios

- A planning/PR record omits installed alternatives: review holds it for the
  missing comparison, rather than inventing a candidate.
- A new dependency has an approval but lacks one required evidence field:
  deterministic validation may flag the incomplete record; a human decides the
  substantive risk.
- A package upgrade changes transitive resolution: review the manifest and
  lockfile delta, compatibility tests, and rollback plan.
- A bespoke component is proposed after a rejected candidate: retain the
  rejection evidence and name the unmet constraint.
- A component is already installed and adequate: do not add a duplicate
  dependency or rewrite it without a documented requirement.

## Follow-up slices (not authorized implementation)

1. With a selected consumer repository and owner, inventory its installed UI
   libraries and define the decision-record template against real constraints.
2. Trial the record on one non-critical table/component decision; evaluate
   whether reviewers can complete it without speculative fields.
3. If repeated omissions are observed, propose the smallest deterministic
   validation for presence/shape only, plus tests for both allowed and refused
   records. Keep safety and fitness judgments human-reviewed.
4. Only after the trial, decide whether a configurable policy or a Rig-facing
   integration is justified; any such change remains separately scoped Tier 2
   work.
