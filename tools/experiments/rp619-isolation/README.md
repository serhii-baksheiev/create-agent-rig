# RP-619 container-isolation research (design note v8d)

Stopped by owner decision 2026-12-15 (RP-619 c25903, RP-535 c25904). This is
input to RP-667: a runner under operator-provided isolation, deferred, contract
first, adopt before build. It is not shipped and not merged.

- `specs/`: design note v8d, the CI plan, the implementation-slice plans and
  the round-4 and round-5 fix lists.
- `reports/`: the design-note and implementation review reports and the
  threat-model probe. Paths and sizes that described the operator's machine
  are redacted. No credential value was ever recorded.
- The code for slices S1 to S7 and the review fixes is on this branch under
  `templates/agent-os/universal/.claude/scripts/runner/`, with its tests.
