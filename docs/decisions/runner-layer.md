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
generated rig) › "ships `runner` as exactly its own files,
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
boundary. The shipped local checks document and exercise the individual
dispatch, observer, scope and recovery contracts. A real macOS Claude attempt,
its remote branch, outside checks and terminal journal are required release
acceptance evidence.

## Decision 2 amendment (RP-685) — a per-item rulebook allow-list

The owner accepted this amendment as proposed, 2026-12-20 ("Правку
принимаю"):

> Amendment (RP-685): a per-item rulebook allow-list.
> In scope, added: a runner session that edits a rulebook file its item does
> not name; a session that changes the list it runs under; a list from one
> attempt reaching another attempt; a rulebook file changed by a route the
> edit guard does not see, found in the pushed diff.
> The list is `items[<key>].allow` in the main checkout's `.claude/runner.json`.
> It is written by the operator, or by an attended session acting for the
> operator; it is never read from the tracker, the item's text, or the
> attempt worktree. Each entry is one exact file under `.claude/rules/`,
> `.claude/skills/` or `.claude/agents/`, or `AGENTS.md` or `CLAUDE.md`. An
> item with no list may edit no rulebook file. There is no configuration-wide
> list.
> Out of scope, stated as limits: a list may not name a guard, the hook
> wiring, any script, `runner.json`, the queue configuration or selector, the
> integrity manifest, the exemption file, or any `.codex/`, `.agents/` or
> `.opencode/` path; a task that needs one stays with an attended session.
> The check over the pushed diff detects a rulebook change outside the list
> and holds the attempt; it does not prevent the change reaching the branch,
> and it does not undo it. What an allowed file says after the edit is not
> judged by the runner: that is the reviewer gate's, and the change still
> needs `human-review`. A person with write access to the main checkout's
> `runner.json` is the operator for this purpose.
> The limits line is unchanged.

Two things the amendment does not say, both in force:

- A change to a rulebook path in the main checkout during a run holds the
  current attempt as `runner-scripts-changed` and stops the run. The
  comparison is a content digest taken once at start; it does not tell an
  operator's edit or a pull from a session's — `runner-cli.test.ts` (absent
  in a generated rig) › "holds runner-scripts-changed when the session edits
  the main checkout's .claude/rules/workflow.md". When the same attempt
  also left the credential in its own records, the reason stays
  `credential-in-attempt-records` with `runnerScriptsChanged: true` added
  rather than replaced — `runner-attempt-records-order.test.ts` (absent in
  a generated rig) › "a credential hit still runs the scripts check, and a
  mismatch is recorded beside the credential reason rather than replacing
  it".
- A skill or agent spec on a list is read by other sessions, so allowing it
  allows a change to what they do.

The mechanism is `config.mjs`, `runner.mjs` and `verify.mjs` under
`.claude/scripts/runner/`, and `guard-rulebook.mjs`; their headers carry the
limits and the tests.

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
- preview: Claude Code on macOS and Linux x64; every other system is refused
  by name — `test/template/runner-selection.test.ts` (absent in a generated
  rig) › "refuses %s %s before any attempt can start, naming what is supported";
- no Codex runner, no OpenCode runner, no Windows runner, no multi-host.

Decision 8 below decides an OpenCode executor, now shipped; the list above
still holds for the rest (Codex, Windows, multi-host).

## Decision 6 — the runner owns none of the gate vocabulary (RP-604)

The runner launches, observes and stops sessions. It does not decide verdicts,
coverage or freshness, which remain with the existing governance contracts.

**RP-620, first slice.** `runner/reviewer-dispatch.mjs` runs one reviewer role
as its own Claude process and records its answer. The token comes from
`gate.claudeTokenFile` (owner decision, 2026-12-26) —
`test/template/runner-reviewer-dispatch.test.ts` (absent in a generated rig) ›
"gives the Claude executor no gate token".

**RP-620, gate round.** `runner/gate-round.mjs` runs one round over an
attempt's branch with the scripts `pr-ship` uses. It launches only the
reviewers the path router names. A branch that changes the hooks, settings,
scripts or agent files a reviewer would load gets no round — `test/template/runner-gate-round.test.ts` (absent in a generated
rig) › "holds as gate-config-changed before any rig script starts".

With `gate.enabled`, off by default, the runner starts that round after an
attempt that completed, in the attempt's worktree. The result goes into the
attempt record and the journal. A HOLD from a reviewer starts one more session
of the same attempt, with the findings as its task, and then the next round —
`test/template/runner-gate-wiring.test.ts` (absent in a generated rig) ›
"HOLD then SHIP runs exactly one fix session, counts two rounds for the branch, and ends with gate.result ship, terminal completed".
The last allowed round starts none — `test/template/runner-gate-loop.test.ts`
(absent in a generated rig) ›
"rounds on H0, H1, H2; fixes H0->H1 and H1->H2; the third hold (3 of 3) ends it with the second fix's result".
After a SHIP the runner opens a pull request for the reviewed commit, or takes
the one already open there, and merges nothing —
`test/template/runner-open-pr.test.ts` (absent in a generated rig) ›
"no gh call across a reused PR, a created PR, an ambiguous PR, or a failed lookup ever carries one of those arguments".
It then waits for `gate.requiredChecks` on that commit, at most
`gate.checkWaitS` seconds, and stops unless every one succeeded —
`test/template/runner-await-checks.test.ts` (absent in a generated rig) ›
"a check that is %s is never green, and the wait ends on time". With no required
check named it waits for none. A commit status that is not a check run is not
seen, so a name that only has one ends as `timeout`.
An item from `PLAN.md` never gets past revalidation, because its line is gone
from the finished branch — `test/template/runner-gate-wiring.test.ts` (absent
in a generated rig) ›
"a PLAN.md item holds with a named reason before any reviewer starts".

If the runner dies during that round, its next start closes the round as
`gate-interrupted` and stops once. While the runner or the reviewer process of
that round may still run, or the record does not say, every start stops and
leaves that record as it is —
`test/template/runner-reconcile-gate.test.ts` (absent in a generated rig) ›
"a round of a runner that still lives, %s, is left alone". `hand-back` is
refused until the round is closed —
`test/template/runner-gate-wiring.test.ts` (absent in a generated rig) ›
"hand-back refuses while gate.running is true, naming the gate round, and changes nothing".

Two limits. The reviewer process on record is its `check-run` wrapper, so a
reviewer that outlives a killed wrapper is not seen —
`test/template/runner-reconcile-gate.test.ts` (absent in a generated rig) ›
"a dead reviewer (%s) records gate-interrupted once and is retained as an ordinary completed record".
A record that says `starting` is never closed by itself: the runner died
before it knew the process — the same file ›
"a reviewerPid of 'starting' stops, writing and journalling nothing". The
operator checks that no reviewer runs, then deletes `gate` from the attempt
record.

## Decision 7 — stop conditions for the runner itself (RP-403)

- No runner for a client whose headless protections cannot be proven.
- After two weeks of real work without lower consumption or fewer silent
  stops, return to native harness loops.
- No token-savings claim.

## Decision 8 — an OpenCode executor under the same contract (RP-680)

Owner decision RP-535 c26163 brings the runner to OpenCode in 1.9.0. This
section is the design that decision is built to. The plugin, its decision
module, the dispatcher and the `harness`/`opencodeModel` configuration keys
are on disk, so `harness: "opencode"` starts a session under this contract.

**What was measured first.** Decision 7 allows no runner for a client whose
headless protections cannot be proven, and RP-538 and RP-615 found that
OpenCode runs none of the rig's hooks. That finding is about the Claude Code
and Codex hook wiring, which OpenCode does not read. Probes of OpenCode
2.5.1 on macOS (generator evidence, absent in a generated rig:
`tools/experiments/rp680/REPORT.md`) found what the design below is built
from. The result numbers in this section are that report's.

- A project plugin loads in a headless session with no prompt, sees each
  tool call before it runs, refuses it by throwing, and can decide by
  running a child process (results 1 to 4).
- A plugin can refuse every call until a file appears that something
  outside the session writes (result 15).
- OpenCode also loads plugins from each parent directory of the session
  directory that the probes tried, and from its global configuration
  directory (results 12 and 14), and starts a server the project's configuration declares (result
  18). What the plugin can list about its own session showed neither
  (results 18 and 19).
- A plugin whose `setup` throws does not stop the session, and the prompt
  cannot be held back until the plugin has loaded (results 16 and 17).
- OpenCode prints the list of what a session in a given directory and
  environment will read, before any session starts (results 22 and 23).
- In a runner worktree, which sits inside the operator's checkout, one copy
  of the plugin loads, and it is the checkout's copy (results 20 and 21).
- A `shell` call names its working directory in a field of its input, the
  command runs there and not in the session directory, and the plugin sees
  that field before the call runs (result 25).
- With the four OpenCode directories relocated and an empty home directory
  outside the checkout, a session has none of the operator's stored logins
  and is offered only the models that need none (result 26).
- Which instruction files a session reads depends on where its home
  directory is. In a fixture, a home directory above the checkout gave the
  session every instruction file from the worktree up to it; one outside
  the checkout that held `.claude/CLAUDE.md` gave it that file; an empty
  one outside the checkout gave it only the worktree's (result 28). The
  operator's real home directory was not tried.
- Inside the plugin host, `process.execPath` is the `opencode` binary
  itself, not a `node` interpreter: a guard script started with it exits 1
  printing OpenCode's own usage text, and the same script started with the
  bare command `node`, resolved on PATH, exits 0 with its own answer
  (result 31). An asynchronous `execute.before` callback that awaits before
  rejecting still refuses the call it rejects, without letting it run, and
  the session's next call still runs normally afterward (result 32).

Nothing is claimed for any other version or host. The design holds an
attempt on one rather than running it, with the one exception the next
paragraph names.

**One rule under all of it: only what was measured passes.** A tool or an
input field no probe saw in a call is refused. A client version other than
the measured one holds the attempt, and so does a host that is not macOS on
Apple silicon; the macOS version is not pinned, which is the one place the
rule is stretched past what was measured, because a patch update of the
operating system would otherwise stop every attempt. A source of
configuration holds the attempt unless it is one of the three directories
named below. Where the rule cannot be applied because nothing shows whether
a thing is there, the limits at the end say so by name.

**Shape.**

- One plugin, shipped with the runner layer, hands each tool call to the
  rig's existing guard scripts in a child process. There is no second guard
  implementation: the plugin only translates OpenCode's call into the input
  those scripts already read, under the tool name Claude Code would give
  it. For `shell`, `write` and `edit`, the guards it runs are the ones the
  checkout's `.claude/settings.json` wires for that name, with the arguments
  that file gives them. The wiring names each guard under the project
  directory; the plugin runs the checkout's copy of that file, not the
  worktree's. A guard child gets
  `PATH`, `TMPDIR`, `LANG`, `USER`, the session's `HOME`, and
  `CLAUDE_PROJECT_DIR` set to the worktree, which is where the guards read
  their project directory from, and no other variable. Its working
  directory is the worktree.
- The plugin accepts a call only with the input fields it was measured
  with, and refuses a call that carries any other. For `shell` those are
  `command` and `workdir` (result 25). A `workdir` reaches the guards as a
  leading `cd` to that directory, joined to the command with `&&`, in the
  command they read, which is how the same command reaches them under
  Claude Code, so a guard that tracks the working directory through the
  command text judges where the command will run. The directory is made
  absolute against the worktree and written in single quotes; a `workdir`
  that holds a single quote or a line break is refused. A `shell` call that asks to run in the background is refused by the
  same rule: that field was never measured.
- A guard passes a call only when it exits 0 and prints either nothing or a
  decision that allows the call. The rig's guards refuse in two ways, by
  exit 2 and by a decision printed with exit 0, and both are refusals here.
  Anything else refuses the call too: a printed decision that asks, or one
  the plugin cannot read, a spawn error, a timeout, a missing interpreter,
  any other exit. There is nobody to ask in a headless session. This is the required-integration exception
  to fail-open that `.claude/rules/invariants.md` names for Probity, taken
  for the same reason: the record of a judged call is what the attempt is
  trusted on. That rule says its exception changes no other guard's error
  handling, so the change that ships the plugin amends the rule to name
  this second case. A guard that exits 0 and prints nothing after an error
  of its own is still a pass, as it is under Claude Code.
- The plugin understands a closed list of tools, the ones a probe saw
  called (result 2). `read` passes. `shell` goes to the shell guards.
  `write` and `edit` go to the edit guards, with the file path made
  absolute against the worktree. `subagent` passes because a subagent's own
  calls reach the same hook; the guard `.claude/settings.json` wires for
  Claude Code's subagent tool is not run, which the last paragraph of this
  decision states. Every tool not named in this bullet is
  refused. That includes `glob`, `grep`, `list` and `skill`, which no probe
  saw called, so a session searches and lists through `shell`; the web
  tools; the three MCP readers and any tool of a declared server; the file
  tools whose input shape was not measured; and the code-execution tool,
  whose inner calls were not measured.
- The plugin attests. It writes one record when it loads and one per call,
  into the attempt directory, with two exceptions, neither of which writes a
  call record: a call refused before acceptance, because there is nowhere to
  attest to yet — the attempt directory the record would name is not yet a
  trusted one; and a call refused because the load record itself could not
  be written. The load record carries the plugin file's digest and the
  directory and process it runs in. A call record carries the call's id,
  tool and session, what the guards answered, and, when the plugin refused
  without running a guard, which of its rules did. Neither carries a tool's
  input.
- The plugin refuses every call until the dispatcher has accepted its load
  record and written an acceptance file into the attempt directory. This and
  the point above both describe a runner attempt that is under way, with
  `RIG_OPENCODE_ATTEMPT_DIR` set by the dispatcher. With that variable
  unset the plugin is inert outside a runner attempt, for example in an
  operator's own OpenCode session in the checkout. Inert, it registers no
  hook, judges no call, and writes nothing; that session is not refused by
  this plugin and not protected by it either. Limit: an operator's session
  started from a shell that exports the variable is judged, and refused —
  `test/template/runner-opencode-guard-plugin-shell.test.ts` (absent in a
  generated rig) › "registers execute.before even when
  RIG_OPENCODE_ATTEMPT_DIR names a directory that does not exist, and every
  call is then refused". A session whose plugin did not
  load, inside a real runner attempt, is the dispatcher's own acceptance
  gate's job to stop, not this plugin's.
- The dispatcher starts a fresh `opencode run --standalone --format json`
  session in the attempt worktree. Its environment is exactly this, and
  nothing ambient: `TMPDIR`, `LANG` and `USER` as the Claude dispatcher's
  minimal environment has them; `PATH` without its relative, empty and
  missing entries and those that resolve into the worktree, and an attempt
  with no entry left holds as `opencode-path-empty` —
  `test/template/runner-opencode-exec.test.ts` (absent in a generated rig) ›
  "holds before any opencode start when no entry is left"; `HOME`, set to an empty
  directory the attempt owns, outside the checkout; `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`, set to four more
  empty directories the attempt owns; `RIG_RUN_DIR`, the attempt directory,
  as the Claude dispatcher sets it, and `RIG_OPENCODE_ATTEMPT_DIR`, the same
  directory for the plugin; and `GIT_CONFIG_GLOBAL`, naming a file
  the attempt owns that holds two keys and nothing else, `user.name` and
  `user.email`. The dispatcher reads those two values before the start, for
  the checkout, in its own environment, and holds the attempt if either is
  empty. An empty home directory takes git's identity with it, and a file
  of that shape gave it back (result 29). The operator's own global git
  configuration is not named: it was not measured, and a session could
  write to it. `HOME`, the four directories and `GIT_CONFIG_GLOBAL` are
  where this environment differs from the Claude dispatcher's, apart from
  the token that one passes when it is configured with one; results 26
  and 28 were measured with `HOME` and the four directories set this way.
- **Before the start**, the dispatcher holds the attempt unless all of this
  is true. What a session loads is settled here, because nothing the
  session reports about itself showed it.
  - `opencode --version --standalone`, run with the session's environment
    without either of those two variables (result 36), exits 0 and prints
    the version the report measured, and the host is macOS on Apple silicon.
    A newer OpenCode gets in by a new probe and a change to this list, never
    by an upgrade on the operator's machine.
  - `opencode auth list --standalone` and `opencode models --standalone`,
    run the same way, each exit 0. The first, with
    colour codes removed, prints the line "No authenticated integrations".
    The second prints at least one model, and the provider part of every
    name it prints, the text before the first `/`, is exactly `opencode`
    (result 26). Any other answer holds the attempt, an empty one
    included: without `--standalone` these commands can fail and print
    nothing, which is not an answer. With a key file, the amendment below
    states the two expected answers.
  - None of the seven system-wide paths the report found in the client
    exists (result 27): the client's own directory under
    `/Library/Application Support/`, `/etc/opencode`, its managed-preferences
    file at the machine-wide and the per-account place, and the three the
    Claude Code module inside it names. The per-account directory is the
    name of the account the runner runs as, taken from the system's account
    record and not from `USER`. The check is existence only. When the
    client reads each of them was not measured, so the presence of any one
    holds the attempt; on a machine where Claude Code itself is managed by
    an administrator, that is every attempt.
  - The checkout's `.opencode/` tree holds exactly the files the runner
    layer ships there, and nothing else: no second plugin, no custom tool,
    no agent definition, no configuration file. Where the rig has an
    install manifest, each file also has the hash the manifest records. A
    manifest the worktree has and the checkout does not holds the attempt.
    See (absent in a generated rig)
    `test/template/runner-opencode-exec.test.ts` › "the checkout manifest
    deleted, with the worktree still holding its own copy, holds
    opencode-checkout-tree-mismatch before any opencode call".
  - The worktree's `.opencode/` tree, its `.claude/settings.json`, and the
    guard scripts that file wires with the modules they import, are
    byte-for-byte what the checkout has. So are the two files the Probity
    guard reads in the worktree, `.rig/integrations.json` and the launcher
    under `node_modules`; a launcher the worktree does not have yet is no
    mismatch. See (absent in a generated rig)
    `test/template/runner-opencode-exec.test.ts` › "a fresh worktree without node_modules still runs when the checkout has the launcher".
  - OpenCode's own list of what it will read, asked for in the worktree
    the same way, names three directories and nothing
    else: the attempt-owned configuration directory, the checkout's
    `.opencode/` and the worktree's `.opencode/`. Any configuration
    document in the list holds the attempt, wherever it is and under either
    file name, and so does any other directory. No MCP server is allowed at
    all, which is what the Claude dispatcher's server list does when it is
    left at its empty default.
  - The session's environment holds the names listed above and no other,
    so none whose name begins `OPENCODE_` is among them; the amendment
    below adds one.
- `.opencode/` joins the protected rulebook paths, so an unattended session
  may not edit it.
- **At the start**, the dispatcher reads the load record. It expects
  exactly one. It accepts one whose source is the checkout's plugin file,
  whose digest is that file's, and whose working directory is the
  worktree, and then writes the acceptance file. If the first line of the
  session stream arrives and no accepted record is there, or none arrives
  within a bounded wait, the dispatcher ends the session. In 30 starts the
  record was there before the first line each time, by 0.68 s at the least
  (result 45).
- `session-digest.json` lists as `beforeStartChecks` the checks that ran and
  passed before the start of that attempt. Its `init` field is a fixed
  value; those checks are what backs it —
  `test/template/runner-opencode-exec.test.ts` (absent in a generated rig) ›
  "RP-680 — session-digest.json names the before-start checks that ran, matching the exec call log".
- `maxBudgetUsd` is refused together with `harness: "opencode"`. The
  measured session reported a cost of 0 (probe 16's digest), so a cost
  ceiling would never stop one; `maxTurns` is the ceiling that applies —
  `test/template/runner-opencode-config.test.ts` (absent in a generated rig) ›
  "a maxBudgetUsd alongside the opencode harness is refused, though the value itself is valid".
- **After the session**, the dispatcher compares the stream with the
  records. The comparison runs one way: a record with no stream entry is a
  subagent call (result 6). It also compares the checkout's `.opencode/`
  tree, its `.claude/settings.json` and the guard files, with the modules
  they import, with what they were before the start, the way the runner already compares its own scripts
  after a session: `test/template/runner-cli.test.ts` (absent in a
  generated rig) › "holds runner-scripts-changed and spawns no DoD check
  when the session edits the main checkout's check-run.mjs". It compares the
  worktree's side again as well:
  `test/template/runner-opencode-exec.test.ts` (absent in a generated rig) ›
  "a session that %s in its own worktree holds".
- **The attempt's outcome is `hold`** in each of these cases, whatever the
  session pushed and whether or not it called a tool: a check before the
  start failed; no load record was accepted, or more than one was written;
  the dispatcher ended the session; a tool call in the stream has no
  record; a call record names a tool outside the closed list; the plugin,
  the wiring or a guard file changed during the session. The item's
  "hold on a missing init" is the load record. Its "hold on unexpected
  servers" is the list of what OpenCode will read. Its "hold on unexpected
  tools" is the last case: OpenCode ships tools the plugin does not
  understand (result 8), so a call to one is refused when it is made and
  holds the attempt afterwards.
- The executor model is one of the `opencode` provider's models, the ones
  OpenCode offers with no login and no configuration. A provider that
  needs a configuration entry or a credential, a local model for one, is
  not part of this decision: the check above holds an attempt that is
  offered one, and each gets in by its own probe and a change to this
  record. The amendment below is one such change. Decision 5 still stands: a Claude model
  runs only through Claude Code. The rule is about the model, so the
  configuration refuses the model by name, on any provider: an executor
  model whose provider is Anthropic, or whose model name contains `claude`
  in any letter case, is not a valid configuration. A provider that serves
  a Claude model under a name without that word is not recognised; that is
  a limit of a check by name.
- No ambient credential reaches a session: its environment is the list
  above. The one provider credential a session can be given is the key file
  of the amendment below.
- Otherwise everything after the session is unchanged: the observer, the
  scope and credential check over the pushed diff and the outside checks
  do not know which client ran. The terminal record of a dispatcher hold
  does: its reason is `opencode-hold`.

**Threat model.** Decision 2's model and its limits line stand, unchanged.
Decision 2 puts operator account connectors loaded into an unattended
session in scope. With no key file configured that case is closed before the
start: a session with a stored login in effect is held, so there is no login
for OpenCode to fetch configuration for. With the amendment's key file, the
session runs with an environment credential instead, and the case is closed
by the config-sources check: it holds the attempt when `debug config` lists a
source outside the session's own configuration directory, with the key
present exactly as without one — the before-start calls that answer from the
configured account, and the spawned run, carry the key; see
`test/template/runner-opencode-session.test.ts` (absent in a generated rig) ›
"the three identity-bearing before-start exec calls and the spawned run
carry OPENCODE_API_KEY when opencodeKey is configured; --version never
does". The rest is specific to this client.

- In scope: a session that runs with the plugin or the guards it runs
  missing or different from what the operator's checkout has when the
  attempt starts; a second plugin, a custom tool, a configuration file or a
  declared server, in the worktree, in a parent directory or in the
  operator's global OpenCode configuration; a tool the plugin does not
  understand; a guard that did not run being counted as one that passed.
- Out of scope, stated as limits:
  - A session that deliberately defeats the plugin from inside its own
    process. The plugin runs in the OpenCode process and is not a boundary
    against it.
  - A session whose plugin did not load, between its first stream line and
    the moment the dispatcher ends it. The probe saw a call complete 0.55 s
    after the step started (result 16). In that window no guard runs, a
    command the guards would refuse can run, and the hold that follows
    undoes nothing. The checks before the start make a missing plugin
    unlikely; they do not make this window zero. Two starts that might
    close it were not measured, and the report names them.
  - Child processes a session leaves behind when the dispatcher ends it.
  - A system-wide configuration kept anywhere other than the seven paths
    the report found. The check before the start looks at those seven and
    nothing else, and the search that found them is a set of patterns over
    the client's strings, not a reading of how it finds configuration.
  - An install manifest deleted from the checkout that the attempt's commit
    does not hold either. The plugin is then compared with the worktree's
    copy, not with an install hash. See (absent in a generated rig)
    `test/template/runner-opencode-exec.test.ts` › "no manifest and the
    .opencode/ tree exactly matching the shipped file list starts the attempt".
  - Skill directories. Which ones a session finds was not measured. A
    skill call is refused, so a skill's text is not loaded by one; whether
    the names and descriptions of the skills the client finds reach the
    session's prompt without a call was not measured either.
  - What git no longer gets from the operator's global configuration. The
    session's git has the two identity keys and nothing else of it: no
    included file, no global ignore file, no global hooks directory, no
    credential helper or URL rewrite or signing setting that file sets. A
    file only a global ignore kept out of a commit is a candidate for one,
    and a hook the operator runs on every commit does not run; the search
    over the pushed diff is what is left. An identity the operator's
    configuration gives only to some repositories is the one read for the
    checkout before the start.
  - A push. Only a push to a local repository was measured (result 29).
    Whether a push that needs a key or a stored credential still finds it
    from a session whose home directory is empty was not; if it does not,
    the push fails and the attempt ends as one that did not push.
  - The macOS version, which the rule above leaves unpinned.
  - The calls judged between a guard file being replaced during the session
    and the session's end. The comparison after the session holds the
    attempt; it does not undo what a replaced guard let through.
  - An attempt on a machine where the operator's home directory holds an
    `.opencode/` directory above the checkout. It is a parent directory, so
    the list is expected to name it and every attempt to hold. Not measured.
  - A credential the operator keeps somewhere a session can still read
    with the operator's privileges, a keychain entry for one. Relocating
    the directories takes the login out of what OpenCode uses (result 26);
    it does not remove the operator's files, as the preview does not
    remove the operator's keychain entry.
  - A session attached to the operator's background OpenCode service,
    which `--standalone` is meant to prevent and which was not measured
    against a running service.
  - Guard child-process behaviour under the host's runtime beyond what
    results 31 and 32 measured: which bare `node` a session's PATH resolves
    to, and whether the host's own runtime awaits an asynchronous refusal
    the same way every time, in a case other than the one probed.
- The attestation proves the plugin loaded and what the guards answered for
  the calls the stream shows. It does not prove what a guard would have
  said about a call the stream does not show.

**How this meets Decision 7.** Decision 7 allows no runner for a client
whose headless protections cannot be proven. They are proven here for one
version of the client, and a check before the start holds any
other version and any host that is not macOS on Apple silicon. Not proven
is every entry of the out-of-scope list above. That list, and not a
summary of it, is what the release states and what the owner is asked to
accept. The executor therefore ships as experimental, and not as a second
supported client. Whether experimental is enough for Decision 7 is
the owner's to confirm when the release candidate is accepted; this record
does not amend Decision 7.

**What this decision does not do.** It applies no routing rule to a
subagent the session starts: the guard that refuses a model override under
Claude Code has no counterpart here. It does not make OpenCode a third
harness. There is no OpenCode projection of the rules, skills, agents, stop
gate or usage hooks, and `doctor` does not certify an OpenCode session. The
executor exists only under the runner, for operator-chosen items.

## Decision 8 amendment (RP-683) — a key file for the OpenCode Go provider

The owner accepted the mechanism on the item, 2026-12-21: a key in a file,
its value given to the session child and the three identity-bearing
before-start checks — never the `--version` probe — detailed with its own
pointer below. It admits one credentialed provider, `opencode-go`; a local
model is still not part of Decision 8.

- `opencodeKeyFile` in `.claude/runner.json` is an absolute path, valid only
  with `harness: "opencode"`, and provider `opencode-go` is valid only with
  it — `test/template/runner-opencode-config.test.ts` (absent in a generated
  rig) › "refuses a relative, empty, or non-string opencodeKeyFile" and ›
  "opencode-go/<model> is refused as invalid-opencode-model with no opencodeKeyFile configured".
- The dispatcher reads the file under the `claudeTokenFile` rules before any
  `opencode` call —
  `test/template/runner-opencode-key-exec.test.ts` (absent in a generated rig) ›
  "a group-readable key file holds opencode-key-file-invalid, and the fake opencode binary is never invoked at all".
- The value is `OPENCODE_API_KEY`, the one name added to Decision 8's list,
  in the environment of `auth list`, `models`, `debug config` and the
  session itself — never the before-start `--version` probe, which needs no
  identity — `test/template/runner-opencode-session.test.ts` (absent in a
  generated rig) › "the three identity-bearing before-start exec calls and
  the spawned run carry OPENCODE_API_KEY when opencodeKey is configured;
  --version never does".
- With a key, `opencode auth list --standalone` must print two rows, `OpenCode
  Go` and `OpenCode`, each `OPENCODE_API_KEY` and `environment` (result 40) —
  `test/template/runner-opencode-before-start.test.ts` (absent in a generated rig) ›
  "the exact measured two-line answer (colour codes stripped) passes with { hasKey: true }" —
  and every model's provider must be `opencode` or `opencode-go` (result 41) —
  same file › "every model under opencode or opencode-go passes with { hasKey: true }".
- The value in the session's output holds the attempt, literal and per
  line — `test/template/runner-opencode-key-exec.test.ts` (absent in a
  generated rig) › "a fake opencode run that echoes OPENCODE_API_KEY into
  its own stdout holds, and no attempt-dir file carries the value". The
  pushed diff is swept for the literal value and its base64, hex and
  reversed forms —
  `test/template/runner-opencode-key-diff.test.ts` (absent in a generated rig) ›
  "a pushed file carrying the configured OpenCode key holds secret-in-diff, through the real runner CLI".
  A value written to a file inside the attempt directory, never committed or
  pushed, is searched once the session child has ended, before any hold
  reason the session's own exit otherwise carries, in the same four forms —
  `test/template/runner-attempt-records-order.test.ts` (absent in a
  generated rig) › "a hit from the sweep is the reported hold reason", ›
  "an unreadable sweep is the reported hold reason", › "a bound sweep is
  the reported hold reason", and › "control: a clean sweep leaves the
  hold reason as detached-liveness-unknown". Limit: when the runner
  cannot confirm the check-run child itself has ended, the session may
  still be writing, so a write made after that point is never searched. A
  throw while waiting for the child, or from registering it, still runs
  the search exactly once before the same error is rethrown — same file ›
  "a wait() rejection is preceded by exactly one sweep call, and
  runAttempt rejects with the same error" and › "an attempts.register() rejection after the check-run child spawns is preceded by exactly one sweep call, and runAttempt rejects with the same error", and through the real runner
  CLI, `test/template/runner-opencode-key-attempt-records.test.ts` (absent
  in a generated rig) › "a malformed line the session appended to its own
  journal ends the runner nonzero with the leaked file removed". A hit
  holds `credential-in-attempt-records` —
  `test/template/runner-opencode-key-attempt-records.test.ts` (absent in a
  generated rig) › "a fake opencode run that writes the configured key into
  a file under $RIG_RUN_DIR holds, never completes" and ›
  "a fake opencode run that leaks the key and then exits 1 holds
  credential-in-attempt-records, never opencode-hold, and the file is gone";
  the base64/hex/reversed forms hold it too — same file ›
  "a file holding only the base64 form of the key holds credential-in-attempt-records"
  (and its hex/reversed siblings); the same reason covers a leaked Claude
  token under harness `claude` —
  `test/template/runner-claude-key-attempt-records.test.ts` (absent in a
  generated rig) › "a fake claude binary that leaks the token into
  $RIG_RUN_DIR and exits 1 holds credential-in-attempt-records, never
  session-init-missing, and the file is gone". A hit found in the same
  detached-liveness branch that cannot confirm the check-run child ended
  adds `detachedLiveness: 'unknown'` to whichever of these reasons it
  carries, instead of the plain `detached-liveness-unknown` reason —
  `test/template/runner-attempt-records-order.test.ts` (absent in a
  generated rig) › "a hit from the sweep is the reported hold reason". An
  entry that cannot be
  listed, stat'ed or read holds `attempt-records-unreadable`, nothing
  removed —
  `test/template/runner-opencode-key-attempt-records.test.ts` (absent in a
  generated rig) › "an unrelated record file made unreadable (mode 000)
  holds attempt-records-unreadable, never completed, and nothing is
  removed". Crossing the per-file-byte
  bound or the entry-count bound (every file and directory counts) holds
  `attempt-records-bound`, nothing removed — same file ›
  "a single file over the size bound, holding no key, holds
  attempt-records-bound and is never deleted" and ›
  "crossing the entry-count bound with many empty directories holds
  attempt-records-bound". A `verifyScripts` mismatch found alongside
  either of those last two reasons keeps the reason as
  `runner-scripts-changed` and adds `attemptRecords: 'unreadable' |
  'bound'` naming which one the sweep found —
  `test/template/runner-attempt-records-order.test.ts` (absent in a
  generated rig) › "pinning: an unreadable attempt directory leaves the
  scripts-changed hold in place, naming the records outcome it found" and
  › "pinning: an over-bound attempt directory leaves the scripts-changed
  hold in place, naming the records outcome it found". A `verifyScripts`
  mismatch found alongside a credential hit keeps
  `credential-in-attempt-records` and adds `runnerScriptsChanged: true`
  instead of replacing it, ending the attempt the same retain-only way a
  plain `runner-scripts-changed` hold does — same file › "a credential hit
  still runs the scripts check, and a mismatch is recorded beside the
  credential reason rather than replacing it". A symlinked entry is excluded, never followed — `test/template/runner-opencode-key-attempt-records.test.ts` (absent in a generated rig) › "a symlink in the attempt directory pointing outside it, at a
  file holding the key, is not followed, never deleted, and does not hold
  the attempt". `opencodeKeyFile` is re-read immediately before the
  pushed-diff sweep above (not this one), so a rotation mid-session is still
  caught there —
  `test/template/runner-opencode-key-rotation.test.ts` (absent in a
  generated rig) › "a pushed file carrying ONLY the value the credential
  file was rotated to mid-session is also found as secret-in-diff". Kept
  limit: a value the credential file held only between the runner's first
  read and that later re-read, and gone again before the re-read runs, is
  never a member of either sweep — nothing re-reads the file more than
  twice per attempt.
- The session holds the key. Decision 2's limit covers it like the operator's
  other credentials: a session that sends it elsewhere on purpose is out of
  scope.
- The prompt of an OpenCode session names the tools of Decision 8's list
  (results 43 and 44) —
  `test/template/runner-opencode-runner.test.ts` (absent in a generated rig) ›
  "contains every OPENCODE_CLOSED_TOOLS name".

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
