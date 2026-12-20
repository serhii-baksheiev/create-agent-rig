---
name: pr-ship
description: The pre-merge gate. MUST run before a PR is opened or merged — runs the full check suite, fans out the reviewer gates, walks the DoD, and returns a SHIP / HOLD verdict with named blockers.
allowed-tools: Read, Grep, Glob, Bash, Task
argument-hint: [branch-or-pr]
---

You are the last gate before a change ships. You verify and report; you do not
fix — a HOLD goes back to the author (usually the main session) with named
blockers.

## Steps

0. **Precheck the budget before you spend on it.** Run it on the branch **under
   review** — if the PR is not checked out, do that first (step 2's warning covers
   why); on a detached checkout the command refuses rather than counting under
   `HEAD`:

   ```sh
   node .claude/scripts/queue/index.mjs gate-round --check --branch "$(git rev-parse --abbrev-ref HEAD)"
   ```

   **Read the exit code, not just its sign.**

   - **0** — proceed to step 1. This `--check` is read-only availability,
     not permission to launch reviewers and not a consumed round. The atomic
     admission immediately before fan-out below is still required. See
     `test/template/gate-round-evidence.test.ts` (absent in a generated rig) ›
     "keeps --check read-only so another run can reserve the final available slot".
   - **2** — the rounds are spent. Return `HOLD` with one blocker whose `rule`
     is *gate rounds exhausted*, quoting the round count in its `note`. Do not
     run the fan-out. Under a delegated run authority this is the loop's
     `gate-round-cap` stop: when it records an `extra-gate-round` authorization
     (loop §6.0), commit `.rig/decisions/<item-id>.jsonl` alone, push, and run
     step 0 again with `--check --ticket <item-id> --authorized`, passing the run's
     own directory on that same command line
     (`RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/queue/index.mjs gate-round …`):
     the round is refused unless the calling run's journalled authority is
     delegated (`docs/decisions/decision-authority.md`, "Extra gate rounds are
     bounded"). That buys one round for the authorized head; any other exit 2
     from it — budget spent, no committed authorization for this head, or no
     delegated run — is a stop that belongs to the owner.
   - **1** — the command itself failed. It prints one of two different closing lines, and which one it printed decides what "nothing was counted" means here:
     - **"This is NOT an exhausted cap (that is exit 2). Fix the cause and run step 0 again: a bad config, a bad cap, a detached checkout, a dirty tree or an unpushed HEAD is refused before any round is counted, so retrying costs nothing."** — unreadable config, unreadable counter, detached checkout, or **the checkout cannot ship**: a dirty working tree, a branch with no upstream, or commits the upstream has not seen. Nothing was counted. This is **not** an exhausted cap: fix the cause — commit and push — and run step 0 again. Treating it as exhaustion escalates a healthy item. A rig with no remote can never pass this step — by design: the PR flow, and this gate with it, begins when the project has a remote (`workflow.md`, "PR flow"). The refusal exists because two rounds were once counted ahead of a commit pre-commit then refused, so the counter and the fan-out's verdicts named a head that never shipped — pinned in the generator's `test/template/gate-rounds.test.ts` — absent in a generated rig — › "refuses to count a round on a dirty tree, and counts nothing".
     - **"This is NOT an exhausted cap (that is exit 2). Gate-round state or a receipt may have persisted. Inspect the counter and receipt before deciding whether to retry."** — printed once the command has reached the point of creating, releasing, reconciling, or consuming a reservation and the failure surfaces at or after that point, so a write to the counter, receipt, or reservation may already have landed. Inspect the counter and receipt before deciding whether to retry, exactly as the message says — pinned in the generator's `test/template/gate-rounds.test.ts` (absent in a generated rig) › "a reservation-consume that finds two fan-outs persists the rounds, then fails saying state may have persisted".

   The cap is **3 by default**, and no shipped `.claude/queue.json` carries the key
   — the default lives in `core.mjs` as `DEFAULT_MAX_GATE_ROUNDS`. A project that
   wants a different cap sets `options.maxGateRounds` there, which in a rig whose
   `queue.json` is composed means changing what composes it, not editing the file.
   Rounds are counted per branch in `.claude/gate-rounds.json`, so the count outlives
   the session that spent them.

   **A non-empty fan-out needs a writable `RIG_RUN_DIR`, including attended
   invocations.** An exit-0 precheck never authorizes an unrecorded launch.
   Missing durable evidence after launch is a HOLD, not a successful gate.
   See `test/template/gate-round-evidence.test.ts` (absent in a generated rig)
   › "refuses a post-launch call when no run directory is declared".

   ⚠ **Nothing forces this call.** No hook launches the gate, so step 0 holds
   because it is written here — the same standing as every other step. What it
   removes is the honest failure mode, a run that keeps re-reviewing because no
   check ever went red; it does not stop a session that skips it.

1. **Duplicate work, before anything else.** For a ticketed branch (an id from
   a stable tracker key), run
   `node .claude/scripts/duplicate-work.mjs --ticket <item-id>` and read its exit
   code. **Anything but 0 is a `HOLD`**, with one blocker naming
   `rule: duplicate-work` — do not open or continue the PR; re-read the item and
   the other branch/PR first. An **owner-directed branch has no ticket id** —
   skip the check for it, and say so in the PR body rather than guessing one.
   Pinned in `test/template/duplicate-work.test.ts` (absent in a generated rig)
   › "exit 2, source pr — an open PR from another branch carries the id in its title".

   **The diff first — and the branch's own premises next.** Establish what is actually shipping: fetch, then diff
   against the **remote** default branch (`origin/<default>`), not a local
   copy that may be behind — diagnosing from stale local code produces
   confidently-wrong reviews. Everything below is scoped to this diff.

   Then, on the fetched ref, ask whether the branch is still the branch the run
   took up. **Two paths, and you state which one — the command infers neither.**
   A branch that is a queue item's take-up:

   ```sh
   node .claude/scripts/revalidate.mjs --point BEFORE_PR --ticket <item-id> --base origin/<default>
   ```

   Owner-directed work or a hotfix that has **no item** — the case step 4 below
   already tells you to declare to the reviewers:

   ```sh
   node .claude/scripts/revalidate.mjs --point BEFORE_PR --owner-directed --base origin/<default>
   ```

   🔴 **The second path is not a lighter checkpoint, and it is never a skip.**
   It runs the same `main:<path>` comparison and holds on the same exit 2; what
   it drops is the claim comparison, because work with no item has no claim to
   compare. It resolves no queue config, so it reaches no tracker and needs no
   credentials. Passing both flags, or neither, is exit 1.

   **Four refusals** — exit 1, nothing journalled — keep it from being the way
   around a claim or revalidation failure. It is refused when this run carries
   an **unresolved revalidation hold** (what the ticketed path writes when it
   holds or answers `UNVERIFIABLE`), when this run **declares a take-up**, when
   the branch **touches a tracked `.rig/claims/*.json`** in any direction —
   added, modified, removed or renamed — and at `BEFORE_CLOSE`. So re-running a
   held ticketed call in this mode does not get past it: resolve the hold with
   `outcome` instead.

   ⚠ **What those refusals do not cover**, because a governance mode is trusted
   exactly as far as it is described:

   - **With no `RIG_RUN_DIR` there is no run state to read**, so the hold and
     take-up refusals cannot fire — and nothing is journalled. The command says
     so on stdout and in `evidence.runState`; it is not evidence that neither
     exists. An attended gate run is exactly this shape, so read that line.
   - The claim refusal reads the **branch diff**, so a claim record already on
     the default branch, or written and not committed, is not seen.
   - **`--base` is the sole authority for the verdict here**, the claim
     comparison that would otherwise survive a wrong base being absent. Pass
     the fetched `origin/<default>`, not a local copy and not `HEAD`.
   - Nothing can prove an item does not exist. The rest is your word, recorded
     as such, with `ticket: null` and no invented id.

   Pinned in the generator's `test/template/owner-directed-revalidation.test.ts`
   (absent in a generated rig) › "refuses when this run carries an unresolved
   revalidation hold", › "refuses when the declared run already carries a
   take-up", › "refuses when the branch RENAMES a claim record — the case
   --diff-filter=AM could not see" and › "says out loud that an undeclared run
   checked neither the hold nor the take-up".

   **Exit 2 here is a HOLD with the same shape as the ticketed one**, and the
   same two-step remedy: re-read the default branch on each named path, then
   record what the re-read concluded — `node .claude/scripts/revalidate.mjs
   outcome --point BEFORE_PR --owner-directed --action-changed <true | false>
   --note '…'` — and come back through step 0. The owner-directed detection
   carries no ticket, so `--owner-directed` is how the outcome addresses it;
   the ticketed `--ticket <item-id>` form below cannot match it and is refused.

   The ticketed path runs the existing revalidation chain against the tracked, versioned
   `.rig/claims/<item-id>.json`: the content-blind `scope` fingerprint set is
   authoritative here, while `takeUps` / `updatedAt` remain evidence only. It
   also names what the default branch changed since this branch forked on paths
   the branch touches or a `check-premises` record cited (`main:<path>`). It
   journals one `revalidation` event at `point: BEFORE_PR`; **exit code 2 is a HOLD**, with one blocker per named source: re-read the item, or the default
   branch on that path, record what the re-read concluded —
   `node .claude/scripts/revalidate.mjs outcome --point BEFORE_PR --ticket <item-id> --action-changed <true | false> --note '…'`
   — and come back through step 0. **That `--ticket` form is this path's, not
   both paths'** — the owner-directed detection carries no ticket for it to
   name, and its own `--owner-directed` outcome is written out above. A hold
   with no outcome, in either mode, is counted by the report as a re-read the
   run skipped.

   **A repeated hold whose detection carries the same id and sources as one
   you already answered with a typed `actionChanged: false` outcome does not
   get silently reused as evidence for the new detection.** Record its own
   `--action-changed false` outcome, citing the earlier outcome —
   `node .claude/scripts/revalidate.mjs outcome --point BEFORE_PR --ticket
   <item-id> --action-changed false --note 'same id/sources as <earlier
   note>; re-confirmed, no re-read needed'` — and continue this same gate run
   from step 2. A repeated detection needs its own typed outcome; restarting
   the non-consuming step-0 precheck does not resolve that detection.
   Any NEW id or a NEW source set is still a fresh HOLD with a full re-read;
   the shortcut is only in what an already-matched repeat's own outcome has
   to redo, never in whether it gets recorded at all. This is frozen
   mechanism, not new prose: `typedResolutionOf` (`lib/revalidation-evidence.mjs`)
   only matches an outcome to a detection whose own `at` is no later than
   that outcome's `resolvedAt`, so an earlier outcome never reaches forward to
   a later re-entry's detection event, even one carrying the identical id.
   Pinned in the generator's `test/template/revalidation-evidence.test.ts` (absent in a generated rig) › "typedResolutionOf does not resolve a later repeat of the same detection id — each repeat needs its own outcome (resolvedAt >= detectionAt)".

   A missing, untracked, unreadable or
   unsupported claim is `UNVERIFIABLE`, exits 2, and stops automatic progress;
   so is a tracker whose adapter the command cannot READ, which means the
   question was never put rather than that the claim record is unreadable.
   Neither is ever read as a pass. Exit 1 is the command refusing (unknown
   point, neither mode or both, a base that is not a revision, or a queue config
   that does not resolve — plus, on the owner-directed path, the four refusals
   above): fix the call or the config — the message says which. Its limits are its own header's; the
   cited-path set is a labelled assumption, not a recorded fact. Pinned in the
   generator's `test/template/revalidate.test.ts` (absent in a generated rig) ›
   "continues when only updatedAt moved and still reports the marker evidence"
   and `test/template/content-blind-revalidation.test.ts` › "refuses a deleted
   tracked claim in a fresh run without take-up markers".

2. **Route the diff before you spend on it.** This gate always ran its most
   expensive path, so a typo fix in a README bought the same fan-out as a
   rewrite of the storage layer. The dispatcher decides which lane the change
   earns, in ascending order of cost:

   ```
   `deterministic` → `fast-path` → `model`
   ```

   ```sh
   node .claude/scripts/decision-router.mjs --base origin/<default> --json
   ```

   **Pass the same base step 1 resolved.** The default is `origin/HEAD`, a ref
   `git clone` sets and `git init` + `git remote add` does not — and a base that
   is merely *different* rather than missing does not fail at all: the router
   routes a narrower file set than the one this gate reviews, and the narrower
   set is the one that can lose a risk flag.

   ⚠ **It routes the committed diff, `<base>...<head>` — never the working
   tree.** An uncommitted edit is invisible to it, including reviewer fixes you
   have applied but not committed, so commit before routing. If this gate was
   invoked on a PR that is not checked out, check it out first.

   `decision-router` reads the changed paths and returns the lane plus the
   reviewers that lane requires. **Risk flags escalate ahead of all three** — a
   file under a declared elevated path, a dependency manifest or a path naming
   auth, secrets, tokens, sessions or permissions, a deleted test (including the
   deletion half of a rename) — and any one of them lands the change in `model`
   however cheap it otherwise looked. The elevated-path flag has one carve-out,
   inherited from the gate sweep rather than invented here: `.md`/`.mdx` files
   and test paths that provision nothing are **inert**, so `infra/README.md`
   does not escalate while `infra/stack.ts` does. Note the mechanism is those
   two extensions and test paths — **not** this router's own notion of prose,
   which is `.md`/`.txt`. Neither set contains the other, and both differences
   are deliberate: aligning the sweep to the router takes `requirements.txt` in
   an elevated directory out of escalation, and aligning the router to the
   sweep puts executable `.mdx` back on the prose lane. A rulebook file is
   never inert.

   🔴 **The lane is on stdout; the exit code says only that the router ran.**
   Never chain it on `&&`, and never read `0` as "cheap" — that misreading turns
   this gate into a rubber stamp. **Exit 1 is not a lane**: it means nothing was
   routed — an unreadable diff, an empty file list, a project declaring no
   elevated path, an unrecognised flag, a base or head that is not a revision,
   or a run directory that is not there. Treat it as `model` and fix the cause;
   it is never a reason to skip the gate.

   🔴 **One rule covers every outcome: read STDOUT.** If a lane printed, that is
   the answer; if stdout is empty, treat the change as `model`. Do **not** key
   on the `run journal:` prefix — both journal failures wear it and they end
   differently. A trace that can no longer accept records ends the *trace*, not
   the routing, so the lane still prints and the exit stays 0 (start the next
   run in a new run directory). A run directory that was never there exits 1
   with nothing routed.

   What each lane buys:

   - `deterministic` — every changed file is a derived artifact, git says it was
     `modified` or `removed`, and **none of them sits under a declared elevated
     path**. The lane's floor is empty; step 4's triggers still apply on top.
   - `fast-path` — documentation outside the rulebook, plus any derived file
     travelling with it under those same two rules. `prose-reviewer` is the
     floor.
   - `model` — everything else, and `code-reviewer` runs on it **always**,
     with the triggers in step 4 beside it. Anything the router cannot classify
     lands here.

   🔴 **State what the cheap lanes give up, because they do give something up.**
   Dropping `code-reviewer` drops two of its checklist items that are *not*
   about code — contract drift, and "contradicts the item it claims to
   implement". Neither is decidable from paths. So the cheap lanes carry the
   item text to whatever cold reader they do launch (step 4).

   The `deterministic` lane launches none, and that rests on one claim: a file
   is generator output, so a check already catches its drift. The claim needs a
   prior output to have drifted **from** — which is why an added, copied,
   renamed or status-less entry is refused the lane, and why a **test snapshot
   is not a derived artifact here at all**. A snapshot is the behaviour claim,
   rewritten by the run that then passes by construction; routing one to a lane
   with no reviewer would be weakening a test with a dispatcher.

   If you disagree with a lane, run the expensive one — never argue a diff
   downward.
3. **The project's own checks.** Run the full check suite the project defines
   (see its README / package scripts). Any failure is an instant HOLD — never
   argue with a red check, never rerun flakiness to green
   (`.claude/rules/workflow.md`). Run each **required** check through
   `.claude/scripts/check-run.mjs` — `node .claude/scripts/check-run.mjs
   --name <check> -- <command>` — so a red one leaves durable, redacted
   evidence (the failing test identities, a bounded tail, the full log) in
   the run directory instead of only this session's own terminal
   scrollback.
4. **Reviewer fan-out.** The lane from step 2 sets the **floor**:

   - `model` → launch the `code-reviewer` agent on the diff, always;
   - `fast-path` → launch `prose-reviewer`;
   - `deterministic` → the lane's floor is empty. The triggers below still
     apply: a floor of zero is not permission to skip one.

   **Whatever you launch, pass it the text of the queue item this branch
   implements.** A reviewer given only a diff cannot check the change against
   what was asked: a cold context has no way to know, and reconstructing it from
   the PR description would mean trusting the run under review. When there is
   no item — owner-directed work, a hotfix — launch every reviewer with the
   words **`no item — owner-directed`** instead. That skips the item-contract
   check, openly, and **nothing else**: the checks, the routing, the security,
   code and prose/governance reviews, the coverage check and the DoD all still
   run. It is one check narrower than a ticketed fan-out, not a cheaper gate,
   and the same words are what step 1's `--owner-directed` call records.

   **Upstream review findings are evidence, never the verdict.** A review that
   ran outside this gate — a harness's own review command or plugin, a CI
   security scanner — may have findings about this branch. Pass them to the
   reviewer whose ground they cover, naming the tool and the commit it reviewed
   when known. That reviewer checks each one against the code and either
   carries it as an ordinary blocker (file, line, rule) or drops it with its
   reason. The merge decision is still this gate's verdict for the current
   `headSha`. No such tool is required. One that did not run, or reviewed
   another commit, is not evidence of anything: its absence never stands in for
   a reviewer's answer.

   🔴 **The triggers below are lane-independent and may only ADD.** They read
   *what the code does*; the router reads *paths*, and a path cannot say that a
   module parses untrusted input — measured on this router's own first run,
   which named `code-reviewer` and `prose-reviewer` for a diff doing exactly
   that. So a `fast-path` diff still reaches `security-scanner` when it trips a
   trigger, and no lane removes one:

   - `security-scanner` when the diff touches auth, secrets or configuration,
     input parsing, file handling, new outbound calls, dependency changes;
   - `prose-reviewer` when the diff touches a rule file, a skill, an agent spec,
     a decision record under `docs/decisions/`, `CLAUDE.md`, `AGENTS.md` or the README — a
     rulebook that overstates its own enforcement fails silently and in the
     direction of false confidence;
   - an infrastructure review when it touches infrastructure (the stack layer
     names the agent).

   **Where a security review's threat model comes from:** the threat model comes from the item, or the design note it cites — never from `security-scanner`'s own guess. Put the item's text in the brief, and the cited note's "Threat model" section with it when the item cites one. See `.claude/agents/security-scanner.md`, "Threat model", for what a finding inside or outside that model means and what stays a blocker regardless of it.

   **Before launching a non-empty reviewer set, atomically reserve capacity:**

   ```sh
   RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/queue/index.mjs gate-round --reserve --branch "$(git rev-parse --abbrev-ref HEAD)"
   ```

   For a delegated round add `--ticket <item-id> --authorized`. Require exit 0
   and export the returned token as `RIG_GATE_RESERVATION` before launching
   reviewers (`export RIG_GATE_RESERVATION='<token>'`).
   A reservation holds capacity without spending it. It belongs to this exact
   branch, head and canonical run directory; a bare repeat does not grant the
   same attempt again. See `test/template/gate-round-evidence.test.ts` (absent
   in a generated rig) › "reserves an unspent slot with an opaque token without regranting it to a shared run"
   and › "admits only one simultaneous final-slot reservation across declared runs".
   A refusal naming held reservations is not proof those rounds were spent:
   reconcile the pending attempts rather than issuing extra authorization to
   route around them. Never release another controller's attempt.

   On continuation, inspect that attempt and resume its existing reviewers;
   do not launch them again. Use `--reserve --reservation "$RIG_GATE_RESERVATION"`
   only to inspect an admission that has not launched. If launch was abandoned
   before any reviewer started, explicitly `--release --reservation <token>`.
   After any launch or failed journal write, retain the reservation and HOLD
   until the actual work is reconciled; missing evidence cannot prove that
   nobody started. Historical tokenless fan-outs use explicit `--reconcile`
   in their original run. For ambiguous numeric-only history, retain HOLD without
   changing the count; see `test/template/gate-round-evidence.test.ts` ›
   "refuses ambiguous numeric-only legacy reconciliation without recounting its tokenless fan-out".
   See `test/template/gate-round-evidence.test.ts` (absent in a generated rig)
   › "refuses to release a reservation once its token-bound fan-out was launched"
   and › "reconciles every tokenless historic fan-out at one head exactly once without creating a new admission".

   With a fresh admission, run the selected reviewers as subagents in parallel
   (see `.claude/rules/workflow.md`, "Review-context isolation").

   🔴 **Record the set you launched, as you launch it.** The router journals the
   set it *routed*; the triggers above may only add, so what you actually
   launched is a different list and this is the only place that knows it.
   **Record the fan-out even when the launched set is empty.** A partial launch
   records the actual subset and retains its accounting obligation.

   ```sh
   node --input-type=module -e '
     const runDir = process.env.RIG_RUN_DIR;
     const reviewers = process.argv.slice(2);
     const reservation = process.env.RIG_GATE_RESERVATION;
     if (!runDir) {
       if (reviewers.length > 0) throw new Error("launched reviewers require a durable run journal");
       process.exit(0);
     }
     if (reviewers.length > 0 && !reservation) throw new Error("launched reviewers require their admission token");
     const journal = await import("./.claude/scripts/run-journal.mjs");
     console.log(journal.recordDecision({
         runDir,
         gate:      "reviewer-fan-out",
         verdict:   "launched",
         // `argv[1]` is the first argument after the script — `argv[0]` is the
         // node binary itself, and reading it here would record that path as
         // the commit and shift every reviewer along by one.
         headSha:   process.argv[1],
         reviewers: reviewers,              // every reviewer you just started
         why: reservation ? `gate-round reservation: ${reservation}` : null,
         now:       new Date().toISOString(),
     }));
   ' "$(git rev-parse HEAD)" <reviewer> <reviewer> …
   ```

   Substitute the reviewers you actually started — the point of the record is
   that it is not derivable from the lane, so a list copied from this example
   records somebody else's fan-out. **One argument each**, unquoted — a single
   quoted string arrives as one reviewer whose name is both of theirs joined by
   a space, and `recordDecision` accepts it: it checks for a list of strings and
   nothing about what a name is.

   **After recording a non-empty fan-out, consume its reservation:**

   ```sh
   RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/queue/index.mjs gate-round --branch "$(git rev-parse --abbrev-ref HEAD)" --reservation "$RIG_GATE_RESERVATION"
   ```

   Retain the delegated `--ticket <item-id> --authorized` arguments when applicable.
   Require exit 0 before proceeding. This counts one matching fan-out record once, even
   if a fast reviewer already answered; replaying the same consumed token does
   not buy a new launch. Empty sets spend no round and need no reservation.
   Any missing journal, token or matching durable evidence is a HOLD. Never
   catch trace exhaustion and proceed as though the fan-out was recorded.
   See `test/template/gate-round-evidence.test.ts` (absent in a generated rig)
   › "refuses a post-launch call without the durable fan-out bound to its reservation"
   and › "acknowledges a replayed consumed reservation token without recounting its fan-out"
   and `test/template/delegated-rounds.test.ts` (absent in a generated rig)
   › "counts a reserved delegated fan-out after a reviewer verdict makes a new admission ineligible".

   **Launched is not answered, and the difference is the point.** The records
   below are written per verdict that *parsed* — so a reviewer whose report came
   back `incomplete` produced no record at all, and without this one nothing
   afterwards can tell "that reviewer was never launched" from "it was launched
   and did not answer". Those need opposite responses, and the round that has to
   tell them apart is the one reading this trace after a compaction.

   🔴 **Check each reviewer's answer before you believe it.** Every gate spec
   ends in one fenced `json` block; save what each subagent returned and run

   ```sh
   node .claude/scripts/verdict.mjs check <report> <the reviewer you launched>
   ```

   on it **before** you decide anything from it. 🔴 **Name the reviewer.** You
   launched two or three of them and the check reads the report's LAST block, so
   without the name a report carrying `code-reviewer`'s `HOLD` followed by
   anything else answers about the anything else — a stop you never see. With
   the name, a block claiming another gate is refused.

   Exit 0 prints the parsed
   verdict — including for a `HOLD`, because a reviewer that *found* something
   is not a reviewer that broke. Exit 1 means the report does not end in a
   verdict this gate can act on: no block or one that is not JSON, a word no
   gate returns, a blocker naming no rule, or the case this check exists for —
   a `HOLD` with an empty `blockers` list, and its mirror, a `SHIP` carrying
   one. Where the shared vocabulary names the gate it also refuses a word that
   belongs to a different one; for a gate it does not name — a reviewer this
   project or its stack added — that one check is not made
   (`.claude/scripts/lib/verdict.mjs`, limit 1), so read such a report's word
   against the reviewer's own spec yourself.

   Such a report is **`incomplete`**: the reviewer did not answer. Read it as
   neither a pass nor a stop — relaunch that one reviewer with the shape, or
   record `incomplete` as a blocker of your own. Never read "no blockers
   parsed" as "no blockers found".

   **Then journal each verdict that parsed**, so the round's blockers outlive
   the session that read them — a gate round is counted and finite, and an
   escalation written after a compaction otherwise carries the round count and
   nothing about what was found:

   ```sh
   node --input-type=module -e '
     const runDir = process.env.RIG_RUN_DIR;
     const reviewers = process.argv.slice(2);
     const reservation = process.env.RIG_GATE_RESERVATION;
     if (!runDir) {
       if (reviewers.length > 0) throw new Error("launched reviewers require a durable run journal");
       process.exit(0);
     }
     if (reviewers.length > 0 && !reservation) throw new Error("launched reviewers require their admission token");
     // `check` prints nothing when it refuses, and a refused report is not a
     // verdict to record — parse only what it actually printed.
     if (!process.argv[1]) process.exit(0);
     const journal = await import("./.claude/scripts/run-journal.mjs");
     const v = JSON.parse(process.argv[1]);            // the block `check` printed
     try {
       console.log(journal.recordDecision({
         runDir,
         gate:     v.gate,
         verdict:  v.verdict,
         blockers: v.blockers,
         headSha:  v.headSha,       // absent when the gate named no commit
         now:      new Date().toISOString(),
       }));
     } catch (error) {
       // The split `queue/index.mjs` makes, for the reason `run-journal.mjs`
       // gives: a trace that can accept no more records is over, and the GATE
       // is not. Anything else is this call mis-declared, and stops it.
       if (!journal.isTraceExhausted?.(error)) throw error;
       process.stderr.write(`run journal: ${error.message}\n  the verdict above was NOT recorded.\n`);
     }
   ' "$(node .claude/scripts/verdict.mjs check <report> <reviewer>)"
   ```

   🔴 **The guard and the `catch` are the contract, not decoration** — an
   exhausted trace must cost this round its record and nothing else. A round is
   counted and capped, so a crash here spends one on a journal that was never
   the thing under review.

   **Display finding changes when both reports are available.** Choose the
   explicit journal sequence numbers for an earlier and later verdict from the
   same reviewer, then run:

   ```sh
   node .claude/scripts/verdict.mjs findings <before-seq> <after-seq>
   ```

   The read-only comparison reports the selected sequence, role and head for
   each side, plus `resolved` (reported only before), `unresolved` (reported on
   both sides) and `new` (reported only after). Optional blocker ids match the
   same finding despite a changed line or note; without ids the complete
   file/line/rule/note tuple must match, with absent locations kept absent. See
   `test/template/review-findings.test.ts` (absent in a generated rig) ›
   "classifies mixed stable-id and legacy findings from the requested records without writing the journal".
   A missing report is not an empty blocker list: leave the comparison
   unavailable rather than inventing a prior round. Do not rewrite journalled
   verdicts or create a finding ledger. `resolved` describes absence in the
   selected later report, not proof of a fix, acceptance or merge eligibility.
   Review all new correctness and security findings, and still require the
   actual verdicts, coverage, round budget and checks below.
5. 🔴 **Coverage — check your own fan-out before you believe it.** You recorded
   what the route asked for, what you launched and what came back; this is the
   step that compares them, and it is the only one that does — nothing else in
   this gate would notice a reviewer that never answered:

   ```sh
   node .claude/scripts/verdict.mjs coverage "$(git rev-parse HEAD)"
   ```

   For a **declared run**, exit 0 is coverage. **Exit 1 is a `HOLD`.** A
   reason-only unreadable-round failure always prints the evidence boundary;
   remedies appear only when recovery is unambiguous. Reviewer lists cover the
   four comparable cases — never launched (launch it),
   launched and silent (go and read why), answered without naming a commit, or
   answered for another commit (the head moved under the round). Record either
   kind as a blocker of yours, in the same list as a failing check.

   Two limits, stated because a step that looks mechanical is trusted like one.
   It reads **this run's journal**, so with unset `RIG_RUN_DIR` the check is
   skipped; exit 0 is then an honest nothing, not coverage. And it cannot see a
   round that never reached this skill at all: a session that skips `pr-ship`
   skips its coverage check with it (`docs/decisions/gate-coverage.md`).
6. **DoD walk.** Check the Definition of Done list in
   `.claude/rules/workflow.md` item by item — test-first evidence, nothing
   skipped or weakened, boundaries respected, docs updated, autonomy tier
   honored. When the item's acceptance names browser evidence, check that the
   item's `.rig/evidence/<item-id>.jsonl` carries it — a `browser-screenshot`
   or `browser-trace` from `playwright-mcp`, attached with
   `evidence-attach.mjs` — and pass the item text to `code-reviewer` as usual:
   a missing one is an unmet acceptance line, never a Playwright verdict.
7. **Named checks only.** The merge criterion is the project's *named* required
   checks, all green. "Some checks passed" is not a criterion; an unnamed
   green wall hides a red brick. Two traps here, both observed in the wild:
   status watchers can exit while checks are **still unregistered** — poll the
   head SHA's check runs and require each expected check *by name*; and a
   result list containing only a scanner (no build, no tests) is **not** done,
   it is a check set that has not arrived yet.

## Verdict

- `SHIP` — checks green, no blocking findings, DoD holds. Say so explicitly; a
  clean gate is a real result.
- `HOLD` — name every blocker: the failing check by name, the reviewer finding
  with its file:line, or the DoD item that does not hold. Blocking findings are
  resolved, not argued with. After a reviewer-fix for a prose HOLD, run `check-premises` on the
  fix's own prose delta before returning to **step 0**. Search the whole branch
  diff for sibling copies of the same claim and correct every stale sibling
  copy before the gate runs again from **step 0**. That precheck spends no
  round. Reserve capacity before the next actual fan-out, then consume its
  recorded evidence as step 4 requires; restarting a procedure alone is never
  evidence that reviewers ran.

Your own answer is a verdict like any other, so it ends the same way: prose for
the author, then **exactly one** fenced `json` block, and nothing after it.

```json
{
  "gate": "pr-ship",
  "verdict": "HOLD",
  "blockers": [
    { "rule": "required check `ci`", "note": "red on the head commit: 3 tests failed" },
    {
      "file": "packages/core/src/note.ts",
      "line": 42,
      "rule": "code-reviewer — checklist item 2",
      "note": "the failing case was deleted rather than fixed"
    }
  ],
  "advisories": [],
  "evidence": ["lane: model", "reviewers: code-reviewer, prose-reviewer"],
  "headSha": "9c1f0a7d4b3e2c5a8f6d0b9e7c4a1f2d3e5b6c70"
}
```

- `verdict` is `SHIP` or `HOLD` — this gate has no third answer.
- A failing check and a DoD line have no location, so `file` and `line` are
  omitted there; every blocker names the `rule` it came from either way.
- A `HOLD` with an empty `blockers` list, and a `SHIP` carrying one, are both
  answers this gate may not give. **Run the same command on your own block
  before you return it** — `node .claude/scripts/verdict.mjs check <your-block>
  pr-ship` — and fix what it refuses. Nothing downstream re-checks the gate's
  own answer, so this call is the only thing between a malformed verdict and
  whoever acts on it.
- **`headSha` is the commit you gated** — `git rev-parse HEAD`, the same one
  step 5 asked coverage about. It is what stops this verdict being read later
  as an answer about a commit that has since moved.

## Boundaries

- You never merge, push, or edit files — you gate. The merge itself stays with
  whoever holds that authority under `.claude/rules/autonomy.md`.
- One verdict per run. No "SHIP if you feel the tests are probably fine".
