# ADR-RP-553 — Prospective recovery from a post-claim governance HOLD

⚠ **This record is not synced.** It is authored here and stays here, like
`adopt-wrap-extend-build.md` beside it. No shipped rulebook file cites it.
**Edit it in place.**

Status: accepted for implementation 2026-11-29 (RP-553, owner direction).

The library is `templates/agent-os/universal/.claude/scripts/lib/recovery-admission.mjs`,
which ships with the opt-in workflow layer. The operational entrypoint that
composes a real runtime for it is RP-599 and is **not** part of this record.
Until RP-599 merges, no supported command recovers a real stopped item.

Every test named below lives in `test/template/`.

## The problem

OSDU SMB-58 and Rig's own RP-598 both had a successful claim whose mandatory
pre-claim duplicate-work check had not run before the claim. An independent
reviewer then set a HOLD.

The rulebook offered no supported way forward:

- It had no release, reclaim or new attempt after a successful claim.
- Reverting the tracker to To Do creates `workflowClaim` drift.
- Converting the HOLD with an owner note is a waiver, and waivers are not
  permitted.

## Four cases, four exits

| Case | What it is | Exit |
| --- | --- | --- |
| (a) rejected or failed claim | the claim never succeeded | existing cleanup; nothing here applies |
| (b) successful claim, missed pre-claim requirement | the case this record is for | prospective WORK-only admission, below |
| (c) stale or contended claim | revalidation answers CHANGED, CONFLICT or UNVERIFIABLE | only an exactly authorized CHANGED scope is admissible; everything else stops |
| (d) legitimate new attempt | new work on an item nobody holds | ordinary SELECT and claim |

Case (c) is pinned by:

- `recovery-work-admission.test.ts` › "grants work-only admission for an exact authorized CHANGED scope with current matching ownership and resolved dependencies";
- › "refuses scope binding when an already CHANGED ticket drifts again after owner proof".

## Decision

Recovery is a **new, prospective event**, never a repair of the old one. The
original SELECT, claim, STOP and HOLD records stay byte-unchanged. A new
attempt is admitted for **WORK only**: it may correct the old finding on a new
branch. Nothing is inherited from the stopped attempt: no old review, no CI
result, no grant and no acceptance. The receipt and the admission event record
`integration: 'HOLD'`, but nothing reads that field yet; merging the new branch
is the ordinary PR flow's decision.

### The admission sequence

1. **Bind the stopped run.** `inspectRecoverySource` binds the stopped run by
   its raw journal digests, its terminal `run-end`, and the head the run was
   observed at.
2. **Read the owner's directive.** `inspectRecoveryDirective` reads a typed
   owner directive from the native transcript of Codex or Claude Code. The
   directive is bound to the hash of the exact request.
3. **Reserve and run a cold review.** `reserveRecoveryScopeReview` reserves a
   cold `check-premises` review within the cumulative recovery budget, then
   the review runs.
4. **Admit.** `admitRecovery` re-verifies source, directive, cold review,
   budget, current ownership, dependencies, revalidation and CI. It then runs
   a fresh duplicate-work check and requires its durable receipt. It writes
   one receipt row to `.rig/recoveries/<ticket>.jsonl`, committed alone above
   the attempt head. It records the admission in a same-host registry under
   the Git common directory (`gate-rounds.mjs` › `registerRecoveryAdmission`),
   where no commit and no run journal can reach it, and arms the WORK flag.
5. **Enforce the budget on later rounds.** `gate-rounds.mjs` decides from that
   registry which run owns a branch's recovery budget, and counts that run's
   later gate rounds against it from the round counter, within the limits
   below. The committed receipt stays a tripwire.

The full positive path is pinned by
`recovery-work-admission.test.ts` › "grants one synthetic work-only transition only after source, directive, cold review, shared budget, duplicate, transport, and physical run bindings agree".

## What it guarantees, and where that is tested

**The stopped run's history is immutable, and a forgery of it is refused.**
- `recovery-work-admission.test.ts` › "pilot: synthetic SMB-58 pattern — a successful claim whose pre-claim duplicate check was missed is admitted for WORK only, with history immutable and integration still recorded as HOLD";
- › "pilot: a pre-claim duplicate-work receipt backfilled into the stopped run's history is refused";
- `recovery-source.test.ts` › "refuses a requested events digest that differs from the raw native journal bytes".

**Receipt history is never truncated.** Every row before the new one must be
the history committed at the attempt head.
- `recovery-work-admission.test.ts` › "[B1] refuses to resume over a working receipt that drops a prior committed row";
- `recovery-transport.test.ts` › "[B2] refuses a second receipt that drops the first committed row even though the file ends with its own new row";
- `recovery-work-admission.test.ts` › "[B3] refuses a future reservation whose committed recovery policy dropped the row its own sourceHead already carried".

**The receipt records the violation and bounds, and carries no host path.**
- › "[E] carries the request violation and bounds on the produced receipt authorization";
- › "[D1] keeps no absolute host path on the produced receipt, and binds authorization.run to only the run id".

**Only a typed human owner record authorizes.**
- `recovery-directive.test.ts` › "refuses a Claude tool-result user record instead of treating it as a typed owner directive";
- › "refuses a Codex assistant record carrying an otherwise valid directive envelope";
- › "refuses a genuine native directive that requests SHIP rather than work-only capability".

**A security HOLD on the mechanism or on the corrective scope prevents admission.**
- `recovery-work-admission.test.ts` › "refuses a cold scope report that retains clear evidence but adds a mechanism security HOLD";
- › "refuses a cold scope report that retains clear evidence but adds a corrective scope security HOLD".

**Current eligibility is re-read, not inherited.**
- › "refuses provider eligibility when the current ticket assignee is another actor";
- › "refuses provider eligibility when the current ticket has an unresolved dependency";
- › "refuses current CI evidence when the CI snapshot head differs from the source head".

**The cumulative budget follows the registry and the round counter, not the
tree or the journal.** While its registry entry and the round counter are
present and unedited, and its reservations read that counter, the admitted run stays under it, and a reservation on a branch its admission names is refused
from any other run directory, compared by real path, and the registry is shared by every linked
worktree; editing, removing or appending to
the committed receipt, a forged second admission event, a new branch name
used by the admitted run, or a registry file that no longer parses does not
release it.
- › "[R4-same-leaf] refuses a run directory elsewhere that shares the admitted run's leaf name";
- › "[R5-damaged-registry] refuses a reservation from another run on the admitted branch when the registry file is damaged, instead of reading it as no admission";
- › "[R4-registry-across-worktrees] refuses an admission from the main checkout over a stopped run already registered from a linked worktree";
- › "refuses a future gate round naming the exhausted cumulative recovery budget, from a real admitted recovery receipt, and leaves the counter untouched";
- › "reserves a future gate round on the attempt branch from a real admitted recovery receipt with budget left";
- › "[A1] refuses a future reservation from the admitted run when a later commit removes the committed recovery receipt from the head tree";
- › "[A2] refuses a future reservation from the admitted run when a later commit drops its branch from the committed budget policy";
- › "[A3] refuses a future reservation from the admitted run when its transport commit is checked out under a new branch name absent from the committed budget policy";
- › "[R3-other-run-removed] refuses a reservation from a different run on the admitted branch once a later commit removes the committed recovery receipt from the head tree";
- › "[R3-other-run-appended] refuses a reservation from a different run on the admitted branch once a later commit appends a decoy row whose own budget excludes that branch";
- › "[R3-forged-admission] refuses a reservation from the admitted run itself when it forges a budget-boosting receipt row and a matching second recovery-admitted event";
- › "[R3-ancestor] refuses a reservation at a sibling commit that carries a byte-identical committed receipt but does not descend from the transport commit";
- › "[R3-shared-branch] refuses the admitted run on a branch that a second registered admission also names";
- › "refuses future native reservation with an edited committed policy receipt hidden from git by skip-worktree";
- › "[D2] reserves from the admitted run when the reservation names it by realpath but admission recorded a symlinked spelling".

**One admission per stopped run on this host.** While the first admission's
registry entry is present and unedited, a second admission of the same
stopped run from another run is refused, including one from a directory
elsewhere with the same run id; registration is create-only and never
overwrites or completes an existing file.
- › "[R3-one-use] refuses a real admission over a stopped source whose identity is already registered under another run";
- › "[R5-same-run-id-elsewhere] refuses an admission over a stopped run registered to the same run id at another real path";
- › "[R5-no-prefix-completion] refuses to register over an existing empty registry file instead of completing it".

**One use per attempt.** An interrupted admission resumes, and a completed one
refuses a replay.
- › "[P1] resumes after runtime.now throws on its first call inside the lock, before the receipt-staged event is recorded", and the same for [P2], [P3] and [P4];
- › "[R1] refuses a replayed admission after completion and a later disarm, without re-arming";
- › "[N1] negative control: an unrelated dirty file alongside a P2-style interrupted receipt still refuses resume, and the receipt stays at one row".

**Two linked worktrees racing for the last review slot get one slot.**
- `recovery-work-admission.test.ts` › "allows exactly one concurrent linked-worktree pre-launch reservation at the shared final recovery slot".

## The trust model, stated exactly

- **Owner proof is a native transcript record, not authentication.** A
  same-account Jira comment, caller-supplied JSON and local records are not
  owner proof. Nothing here is cryptographic, and nothing defends against a
  hostile controller with full operating-system access.
- **Serialization and the registry are same-host only.** Both live under the
  shared Git common directory. Two hosts, or unpushed work on another machine,
  are not serialized, and a second host can admit the same stopped run again.
- **The registry and the round counter are uncommitted same-host state, and
  nothing guards them against local edits;** the owner accepted this limit.
  The guarantees above hold only while both are present and unedited and
  reservations read that round counter. Three cases are pinned: removing the
  admission's registry entry lets another run reserve on the admitted branch
  (`recovery-work-admission.test.ts` › "[R7-removed-registry-limit] lets another run reserve on the admitted branch once the admission registry entry is removed (owner-accepted trust-model limit)"),
  removing the round counter resets the rounds counted against the budget
  (› "[R8-removed-counter-limit] resets the rounds counted against the recovery budget once the round counter is removed (owner-accepted trust-model limit)"),
  and a reservation that names another round counter starts from zero
  while the default counter stays unchanged
  (› "[R9-relocated-counter-limit] resets the rounds counted against the recovery budget when a reservation reads another round counter (owner-accepted trust-model limit)").
- **A new branch name in a new run is ordinary work.** A run on a branch no
  registered admission names, including a renamed copy of the admitted branch
  reserved from another run, is indistinguishable from unrelated work and
  gets the ordinary cap; the owner accepted this limit
  (`recovery-work-admission.test.ts` › "[R3-limit] allows an ordinary reservation on a brand-new branch that names no registered admission at all (an accepted, documented limit)"
  and › "[R4-renamed-branch-limit] gives a renamed copy of the admitted branch, reserved from another run, the ordinary cap (owner-accepted limit)").
- **The cold review's evidence is written by the session.** The report file
  and its dispatch events are journal entries the session records. The check
  is only as strong as the session copying the reviewer's answer faithfully.
- **The flag the library arms is the runtime's.** What a recovered attempt may
  edit is decided by RP-599's mapping onto `unattended-flag.mjs`, not here.

## Operator playbook

For a stopped item whose claim succeeded and whose original attempt cannot
legitimately continue:

1. **Leave the history alone.** Do not move the ticket back to To Do. Do not
   delete, rewrite or re-run its claim, and do not backfill a missed check.
2. **Classify the case** with the table above. Only case (b), or an exactly
   authorized CHANGED in case (c), goes further.
3. **Write the request.** It names the stopped run, its terminal stop
   sequence and journal digests, the HOLD or `run-end` it answers, the new
   attempt's branch and head, the cumulative budget, and the expected scope
   binding.
4. **Get the owner's directive.** The owner types the directive envelope as a
   plain message in the native session. The envelope is JSON with exactly
   these fields: `schemaVersion` 1, `directiveId`, `ticket`, `authority`
   (`owner` or `delegated`), `requestSha256` and `capability: "work-only"`.
5. **Reserve, then run, the cold review.** Its report must carry the evidence
   lines `recovery-request-sha256:…`, `native-directive-record-sha256:…`,
   `mechanism-security:clear`, `corrective-scope-security:clear` and
   `historical-integration-holds:preserve`.
6. **Admit.** Then do the corrective work on the attempt branch, in the
   admitted run: while its registry entry is present and unedited, a gate round on that
   branch reserved from any other run directory is refused, whatever later
   commits do to the receipt
   (`recovery-work-admission.test.ts` › "refuses future native reservation budget reset through a different run", › "[R3-other-run-removed] refuses a reservation from a different run on the admitted branch once a later commit removes the committed recovery receipt from the head tree" and › "[R4-same-leaf] refuses a run directory elsewhere that shares the admitted run's leaf name").
   Merge needs fresh independent reviews and CI on the current
   source, as for any PR.
7. **If admission was interrupted,** run the identical request again; it
   resumes, including after a crash during registration left only a temp file
   (› "[P3] resumes after runtime.now throws on the admitted-event call, after the transport is already committed and verified" and › "[R5-resume-leftover-temp] resumes an interrupted admission whose registration left only a temp file").
   A different request, a stray dirty file or an extra commit is
   refused. A completed admission refuses a second run.

Steps 3 to 6 need the RP-599 entrypoint. Until it merges, stop at step 2 and
leave the item escalated.
