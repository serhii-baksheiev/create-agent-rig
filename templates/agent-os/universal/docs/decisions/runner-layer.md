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
generated rig) › "ships `runner` as exactly its own twelve files,
overlapping neither other layer".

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

## Decision 2 — the preview trust model (RP-619)

Owner decisions c25903 and c25904 supersede the earlier container design.
The preview starts a fresh native Claude Code session in an attempt worktree on
macOS. The session pushes its own attempt branch. The runner then observes
origin and evaluates the pushed result from outside the session.

The observer requires the expected branch head at origin and applies the
configured item scope, fixed refusals, credential sweep and outside checks to
that exact head. Its journal records a terminal result independently from the
session's report. A held attempt preserves its local evidence for hand-back or
recovery instead of resuming the provider session.

This is a preview for drift and accident. It runs with the operator's
privileges, is not a sandbox, and does not claim to prevent a deliberate
credential read or network access. It is a native process without a container
boundary, PR creation or gate execution. The shipped local checks document and exercise the individual
dispatch, observer, scope and recovery contracts. A real macOS Claude attempt,
its remote branch, outside checks and terminal journal are required release
acceptance evidence.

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

## Threat model and limits (RP-619, owner decision c25903)

The owner's threat model for this preview (comment c25903), verbatim:

> In scope: drift and accident. A session that reports success without
> effect; a change outside the item's scope; a credential written into the
> diff; a session-made change to what the runner later runs or reads; a
> session that does not stop; operator account connectors loaded into an
> unattended session.
>
> Out of scope, stated as a limit: a session that deliberately reads the
> operator's credentials or reaches the network. The runner runs with the
> operator's privileges and is not a sandbox. Items for the runner are
> chosen by the operator (`runner-owned`); items from an untrusted source are not supported.

The runner states the same limits to a reader who never opens this file:
printed once at CLI start, and exported as `RUNNER_LIMITS_LINE`
(`.claude/scripts/runner/runner.mjs`) so every document that quotes it
quotes the one constant rather than a hand-copied string —
`test/template/runner-limits.test.ts` › "the ADR, the template AGENTS.md
runner section, and docs/command-contract.md's runner-layer entry all
carry RUNNER_LIMITS_LINE verbatim" (absent in a generated rig):

> rig runner: not a sandbox — sessions run with the operator's privileges and can reach what the operator's user can reach; use it only for runner-owned items the operator chose, never for items from an untrusted source.

Two limits bound what the observer can prove:

- a diff-based scope/secret check can only **detect** a violation already
  present in the branch, never **prevent** one landing there — by the time
  any such check runs, the attempt branch is already on origin (RP-619
  design note v2's own push ordering: push happens before an outside check
  can run against the pushed commit);
- a check over the `base..head` diff never sees a credential that was
  added and then removed again between those two points — only a check of
  every intermediate commit, or a sweep of the working tree at each one,
  would.

## Decision 3 — ownership never crosses into the ordinary queue silently

An item carrying the `runner-owned` label (design note v2, comment c25502,
item c) is rejected by the ordinary 1.x selector —
`test/template/queue-lifecycle.test.ts` (absent in a generated rig) ›
"selectionOf rejects an item labelled runner-owned, like parked or
later".

## Decision 4 — completion is judged from outside the session (RP-619)

Whether an attempt produced anything real is judged from origin refs and this
project's own checks, never from anything the session reports about its run.
This is implemented as local observer behaviour. It is not evidence that a
real provider attempt has completed successfully.

## Decision 5 — each subscription stays in its own client, and scope is deliberately narrow (RP-403)

The runner's v0 scope is narrow on purpose:

- one client per subscription — a Claude model only through Claude Code;
- preview: Claude Code on macOS only (RP-612 design note v2, comment
  c25502, item g);
- no Codex runner, no OpenCode runner, no Windows runner, no PR/gate
  automation, no multi-host.

## Decision 6 — the runner owns none of the gate vocabulary (RP-604)

The runner launches, observes and stops sessions. It does not decide verdicts,
coverage or freshness, which remain with the existing governance contracts.
The preview therefore does not open a PR or run a gate.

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
- Local contract tests do not substitute for the remote evidence required for
  a real provider attempt.
- Decision 7's stop conditions are decided policy, not a mechanism.
