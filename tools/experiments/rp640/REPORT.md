# RP-640 — architecture and maintainability controls research

Status: research draft only. This report proposes no implementation, rule change,
dependency, release assignment, or new governance subsystem.

## Premises checked

| Claim                                                                                                                 | Evidence                                                             | Result                                                                                           |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The normal code reviewer can block declared boundary violations.                                                      | `templates/agent-os/universal/.claude/agents/code-reviewer.md:12-16` | Holds.                                                                                           |
| Naming, duplication, missed simplifications, and performance smells are advisory today.                               | `templates/agent-os/universal/.claude/agents/code-reviewer.md:46-49` | Holds.                                                                                           |
| The generator has no universal application architecture contract.                                                     | `.claude/rules/invariants.md:232-240`                                | Holds.                                                                                           |
| Root lint is TypeScript ESLint plus Prettier, without an import-boundary or duplicate-code rule in its configuration. | `eslint.config.mjs:1-30`                                             | Holds for this root configuration; it does not establish what a generated consumer project uses. |

The reported SMB incident, its causal attribution, and its cost are not verified
by this repository. They remain motivation, not a measured finding.

## What is already enforced

The model review floor is a code reviewer for ordinary code changes; path routing
is only a floor and independent triggers may add reviewers
(`.claude/rules/workflow.md:100-145`). The reviewer already blocks a violation
of a boundary the repository declares, but it cannot invent that boundary.
It intentionally keeps maintainability concerns advisory
(`templates/agent-os/universal/.claude/agents/code-reviewer.md:12-16`, `46-49`).

Lint/typecheck are useful DoD inputs, but the current root ESLint configuration
does not define dependency directions or duplicate-domain-logic policy
(`eslint.config.mjs:7-30`). Existing tests and review therefore can prove the
behaviour they cover without proving a feature's ownership model.

The repository's Node/TypeScript-specific guidance is concrete about strict
typing, schemas at external-input boundaries, dependency admission, tests, and
typed cross-layer errors (`.claude/rules/node-ts.md:1-39`). It is useful stack
guidance, but it does not declare a feature/module dependency direction or an
owner for a feature's types, constants, or configuration. It therefore cannot
by itself make the proposed Angular-style boundary objective.

The formal RP-640 R1 code review of the supplied task and
`3ab6d7b6e119a313be2ba7fb08755ec459cd9980` found two precise item-coverage
omissions: this section had not assessed stack-specific guidance and actual
review evidence, and the pilot had not evaluated discovery,
SOLID/KISS/DRY/YAGNI, reuse, and cohesion
(`.claude/runs/20261211-rp640-architecture-controls/code-review-r1.md:1-35`).
The concurrent prose review found no blockers or advisories
(`.claude/runs/20261211-rp640-architecture-controls/prose-review-r1.md:1-3`).
Those reports establish that the review process caught omissions against the
research item's stated scope; they do not establish an architecture-boundary
violation, a missing review control as the SMB cause, or SMB remediation cost.
These review references are local, ignored run artifacts. A copy of this report
without the run directory or its recovery archive does not carry those reports.

## Alternatives

1. Extend the existing `code-reviewer` checklist with a short, evidence-based
   architecture pass whenever a project has declared boundaries. This reuses the
   existing model-review floor and report format. It is the recommended first
   step.
2. Route a separate architecture reviewer for designated, architecture-heavy
   changes. This may improve focus, but risks
   duplicate/conflicting findings unless it has a narrow, project-specific input
   contract. It is not justified before option 1 produces evidence of a gap.
3. Add static import-boundary or duplication tooling. This can make a small,
   stable rule cheap to check, but only after a project names a boundary that
   tooling can express and supplies positive/negative fixtures. A generic tool
   cannot decide cohesion or ownership.

RP-400 requires the same sequence for any specialized capability: adopt, then
wrap, then extend, and build only for a documented unmet requirement
(`docs/decisions/adopt-wrap-extend-build.md:13-30`). Thus a future proposal
should first evaluate existing lint/import and duplicate-detection tools against
the chosen project's actual boundary, rather than create a Rig-native analyzer.

## Recommended minimum pilot

Choose one real project and one narrow feature boundary. Author a project-owned
architecture contract that names:

- the feature's public entry points and allowed dependency direction;
- ownership of its domain types, constants, and configuration;
- one objective, reviewable failure mode; and
- one explicitly non-objective preference left advisory.

Use the contract to do a short discovery pass before the review: identify the
feature's callers, direct imports, entry point, domain rule, and named owners.
That inventory is observable, but it is not itself a universal architecture
test; its purpose is to make the selected boundary reviewable.

The requested quality dimensions should be recorded separately rather than
turned into principle-name blockers:

| Dimension | What is observable in the pilot | Existing control and gap | Minimal measurement and exit |
| --- | --- | --- |
| SOLID | A declared dependency direction, entry point, or ownership rule is crossed. | Declared-boundary violations can block; no universal SOLID rule exists. | Record whether the reviewer found a cited contract violation; otherwise leave broader design quality advisory. |
| KISS | An unnecessary indirection may be identified in the changed feature. | Missed simplifications are advisory. | Record it only as advisory; exit after it is classified, with no new blocker. |
| DRY | Two locations own the named domain rule, rather than merely sharing similar text. | Duplication is advisory; no duplicate-domain-logic rule is configured. | Record ownership duplication separately from textual duplication; only the declared two-owner case may be objective. |
| YAGNI | A changed abstraction has no stated feature need. | No explicit YAGNI control was found in the examined reviewer or stack guidance. | Compare it with the supplied feature contract and record any concern as advisory; exit without inferring a general prohibition. |
| Reuse | An existing project utility or dependency is applicable to the named feature need. | Dependency reuse is RP-639's subject, not a second ownership for this report. | Refer a reuse decision to RP-639; this pilot records only whether the feature's ownership rule was duplicated. |
| Cohesion | The contract can name a feature responsibility and its direct collaborators. | Static graph rules do not establish cohesion, and no universal cohesion rule exists. | Record a concern as advisory unless it manifests as a declared boundary or ownership violation. |

Run the existing reviewer with that contract as input. Block only an objectively
stated violation: an import crossing a declared direction, a second owner for a
named domain rule, or a bypass of the feature entry point. Keep file names,
folder depth, naming taste, and a refactor that is not needed for the changed
feature advisory. Bound the pass to the changed feature and its direct imports;
one reviewer round is the starting budget. Record only observed reviewer rounds
and checks, not estimated token or money cost. The pilot exits after that round
has recorded the discovery inventory, each dimension's objective/advisory
classification, and either a source-bound finding or an explicit "none found";
it does not promote an advisory principle into a mandatory mechanism.

## Illustrative fixtures, not executed proof

For an Angular-style feature `orders`, a positive organization could be:

```
orders/
  orders.routes.ts          # feature entry and routing
  application/place-order.ts
  domain/order-policy.ts    # one owner of order rules/types
  infrastructure/orders-api.ts
  ui/orders-page.component.ts
```

The illustrative negative is `ui/orders-page.component.ts` importing
`infrastructure/orders-api.ts` directly when the project contract says UI uses
`application/` only. That is an objective blocker only after the contract
exists; the folder layout itself is not a universal template.

An illustrative duplicated-domain-logic negative is a price/eligibility rule
reimplemented in both a checkout page and an API adapter, with independent
constants and tests. The objective finding is not two similar lines: it is two
owners for the named rule. A valid counterexample is duplicated presentation
formatting that has no shared domain meaning.

## Legacy adoption and migration

Baseline existing debt before enforcement. The first pilot should review only
new or touched dependencies, grandfather untouched violations, and create
separate, owner-prioritized migration slices for existing debt. It must not turn
an unrelated feature change into a repository-wide refactor. Each migration
slice needs its own acceptance case and normal review path.

## Limits and follow-ups

- Architecture claims must be project-specific. The Rig's own invariant guidance
  warns that a borrowed pure-core rule is worse than a visibly absent one
  (`.claude/rules/invariants.md:232-240`).
- Static rules can detect declared graph constraints; they do not establish
  cohesion, SOLID compliance, or whether two similar implementations encode one
  domain rule.
- This report does not establish that SMB's issue resulted from a missing review
  control, nor quantify remediation cost.
- Coordinate any adoption decision with RP-639: it addresses dependency reuse;
  this report addresses the criterion for architecture/maintainability findings.
- If the pilot reveals a repeatable, objective rule, create a separately scoped
  follow-up with existing alternatives considered, positive and negative tests,
  baseline policy, false-positive cost, and a bounded reviewer-round budget.
