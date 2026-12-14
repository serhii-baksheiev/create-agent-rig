# The runner is a separate, opt-in layer — what is shipped, and what is decided but not yet shipped

The rule lives in `layers.json`'s `runner` array (RP-617). This file records
why the runner is not part of the base install, which parts of it are
already on disk, and which parts are a decision this record cites rather
than a shipped mechanism — the two must not be read as the same thing.

## Context

An earlier position — no production runner, no third runner authority —
came from RP-538 and the 2026-11-24 backlog reconciliation, and is
recorded in RP-604 (comment c25451). The owner's decision in RP-604
(comment c25458) reverses it: build the runner as a thin four-step loop;
the runner stays a separate optional layer, and the base install stays
process-free and dependency-free. A runner now exists, but only as a
separate, experimental, opt-in layer that a rig requests with
`--layer runner`. Requesting it always implies the workflow layer too —
generator evidence (absent in a generated rig): `test/e2e/init.test.ts`
› "installs the runner layer (and the workflow layer it implies) when
given --layer runner". A rig that never asks for `runner` has no runner
file, and the `process` array in `layers.json` is unchanged by this
layer existing — `test/template/layers-split.test.ts` (absent in a
generated rig) › "ships `runner` as exactly its two runner scripts plus
its decision record, overlapping neither other layer".

## Decision 1 — a thin loop over this project's own parts, not an adopted orchestrator

RP-604's desk check (comment c25488) scored candidate orchestrators and
runner shapes across twelve named options in thirteen rows and found none
that passed outright. Two of them — `claw-orchestrator` and `Rove` — were
probed directly rather than scored from documentation alone (comment
c25491). The owner's choice (comment c25493) was a thin loop assembled
from Rig's own existing parts — the queue adapter, the run journal, the
gate/verdict vocabulary — rather than adopting or wrapping either probed
candidate wholesale.

That choice carries a named, accepted gap: `claw-orchestrator`'s
acceptance-contract feature was not exercised in the probe, so this
decision does not claim that feature was evaluated and rejected on its
merits — only that the thin-loop shape was chosen without needing it.

## Decision 2 — the trust model (RP-619): decided, not shipped

The owner approved a trust model for how a runner-driven attempt reaches a
reviewable commit without handing the session push access or operator
credentials (RP-619, comments c25831, c25838, c25888). No part of the list
below has an implementation or a test behind it yet, and a later
implementation is expected to add its own test pointers in place of this
paragraph:

- the session itself runs isolated — one container runtime instance per
  phase of the attempt — with no operator credentials inside it;
- the session never pushes anything itself;
- the runner, not the session, verifies the session's finished bundle
  against scope the operator's own runner configuration names, the
  rulebook allow-list, a set of hard-refused paths, and a secret sweep;
- only after that verification does the runner push its own commit,
  create-only, to a branch under `runner/*`;
- every outside check runs before that push, against the exact commit the
  runner built, never against anything the session reported about itself;
- one runner loop runs per checkout;
- an attempt that is held rather than completed keeps its bundle on disk
  and restarts fresh on the next pass, rather than resuming mid-bundle.

## Decision 2a — already shipped ahead of the trust model: eligibility and hand-back (RP-618)

RP-618 landed the following ahead of, and separate from, the RP-619 trust
model above — they are not part of it, and their being shipped says
nothing about whether Decision 2's list is:

- `runnerEligible` reads a ticket's own `runner-owned` label; the bare
  topic label `runner` is neither rejected by the ordinary 1.x selector
  nor picked up by the runner — `test/template/runner-handback.test.ts`
  (absent in a generated rig) › "runnerEligible is true for runner-owned
  and false for the bare topic label runner";
- `handBack` journals the stop, proves no live effect remains, removes the
  label and deletes the attempt record, in that order, and a kill after
  any step leaves no state where both selectors would accept the same item
  — `test/template/runner-handback.test.ts` (absent in a generated rig) ›
  "RP-618 acceptance 5 — hand-back killed after each step leaves no state
  in which both selectors accept the item";
- the attempt store itself is local-only by declared scope — one machine,
  one clone, sequential — and that limit is both stated and tested:
  `test/template/runner-attempts.test.ts` (absent in a generated rig) ›
  "RP-618 scope — the declared limit" › "states the
  two-clones-on-one-machine limit verbatim, and the behaviour matches: both
  clones win".

## Decision 3 — ownership never crosses into the ordinary queue silently

An item carrying the `runner-owned` label (design note v2, comment c25502,
item c) is rejected by the ordinary 1.x selector —
`test/template/queue-lifecycle.test.ts` (absent in a generated rig) ›
"selectionOf rejects an item labelled runner-owned, like parked or later
(RP-618 refusal 1)".

## Decision 4 — completion is judged from outside the session: decided, not shipped (RP-619)

The decision is that whether an attempt produced anything real will be
judged from origin refs and this project's own checks, never from
anything the session itself reports about its own run. No part of this
has an implementation or a test behind it yet.

## Decision 5 — each subscription stays in its own client, and scope is deliberately narrow: decided, not shipped (RP-403)

The runner's v0 scope is narrow on purpose, and each boundary below is a
decision, not a measured absence or shipped behaviour:

- one client per subscription — a Claude model only through Claude Code;
- preview: Claude Code on macOS only (RP-612 design note v2, comment
  c25502, item g);
- no Codex runner, no OpenCode runner, no Windows runner, no PR/gate
  automation, no multi-host.

No part of this has an implementation or a test behind it yet.

## Decision 6 — the runner owns none of the gate vocabulary: decided, not shipped (RP-604)

The owner decided (RP-604, comment c25451): the runner launches, observes
and stops sessions; it does not decide verdicts, coverage or freshness,
which remain with the existing governance contracts. Applicability comes
from the RP-537 item text. No part of this has an implementation or a
test behind it yet.

## Decision 7 — stop conditions for the runner itself (RP-403)

- No runner for a client whose headless protections cannot be proven.
- After two weeks of real work without lower consumption or fewer silent
  stops, return to native harness loops.
- No token-savings claim.

## What this does not cover, and what it supersedes

This record does not restate the opt-in workflow layer's own mechanics.

It does retire a handful of earlier Mechanics decisions superseded by this
one: a typed command facade, delegated elevated authority, removal of
elevated spacing, and same-account resume (RP-528, RP-529, RP-530,
RP-532, RP-533, RP-551, RP-557), tracked as `superseded-2.0`. The tier
audit, the REGRESSION latch, security and review gates, and Outcome
Evidence still stand.

## Consequences

- Changing which files the `runner` layer installs means editing the
  `runner` array in `layers.json` and
  `test/template/layers-split.test.ts` (absent in a generated rig)
  together, in the same change.
- Each section marked "decided, not shipped" above (Decision 2, Decision
  4, Decision 5, Decision 6) becomes a description of shipped behaviour
  only in the change that adds its own test pointer in place of the
  tracker citation.
- Decision 7's stop conditions are decided policy, not a mechanism.
