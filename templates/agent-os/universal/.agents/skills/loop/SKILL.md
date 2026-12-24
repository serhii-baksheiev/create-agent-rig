---
name: loop
description: The unattended work driver. Picks the next queue item through the queue adapter, runs it under the autonomy rules, journals at checkpoints, and ends the session on a stated stop condition — never inventing work. Use at the start of every autonomous run and between tasks.
allowed-tools: Read, Grep, Glob, Write, Edit, Bash, Task
argument-hint: [max-tasks]
---

You drive an unattended session. `.claude/rules/autonomy.md` sets the behaviour
boundaries; the **queue** holds the work; the journal is `journal/YYYY-MM.md`,
one file per month, newest-on-top; `PLAN.md` holds state and standing
decisions. This skill is the driver in between: what gets picked,
what keeps the loop going, what stops it, and where the report goes.

Per-task procedure: (worktree if another session may run) → `check-premises` on the
item → failing test first (`test-writer`) → implement (`implementation-agent`) → **`check-premises` again, on your own prose**
→ `pr-ship` → merge on the named criterion → verify the deployed surface if one
changed.

In a headless session (`claude -p`, `codex exec`) the session ends when you end
a turn. Wait for CI and other long-running checks with a bounded foreground
command — a poll loop with its own deadline — never by ending the turn and
expecting to be woken.

## 0. The queue is behind an adapter

Selection never reads a tracker directly. It goes through
`.claude/scripts/queue/index.mjs`, which resolves the adapter named in
`.claude/queue.json`:

```bash
node .claude/scripts/queue/index.mjs next      # the item to take, and why the rest were skipped
node .claude/scripts/queue/index.mjs next --json
node .claude/scripts/queue/index.mjs hygiene   # stale labels, link anomalies, overtaken proposals
```

`hygiene` also reports `stale-in-progress`: an in-progress item whose tracker
`updated` timestamp exceeds `options.staleInProgressDays` (default 3 days) in
`.claude/queue.json`. Advisory only — no automatic takeover, no automatic
reassignment, no heartbeat, no background daemon; a human or controller
decides through the tracker. Pinned in `test/template/queue-stale-in-progress.test.ts`
(absent in a generated rig)
› "flags an in-progress item whose updatedAt is older than the default 3-day threshold".
An `escalated` item is not reported — it is left in progress on purpose while it
waits on a human, and the stop line already names it — and an item without a
timestamp (every `plan-md` item) cannot be judged. Pinned in
`test/template/queue-stale-in-progress.test.ts` (absent in a generated rig)
› "is null for an escalated in-progress item — it is left in progress on purpose"
and › "is null when updatedAt is missing or unparseable — cannot judge, not a crash".

- **`plan-md`** (default) — the Agent queue in `PLAN.md`. The only adapter that
  works in a freshly generated project. Its limit is real and stated in the
  adapter: a flat list carries **no dependency links**, so the blocker filter is
  absent rather than satisfied.
- **`github-issues`** — the upgrade once the project has a remote. Per-item state,
  a comment thread, and dependencies written as `Blocked by #7` in the body.
- **`jira`** — for a team that already lives there. Native issue links, so the
  dependency needs no convention. Credentials come from the environment
  (`JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`) and never from a file in the
  repo; the project or the JQL goes in `.claude/queue.json`.

A config may declare several boards (`boards: { <name>: options }` plus a
default `board`); the active one is chosen per checkout, not by editing the
composed file:

```bash
node .claude/scripts/queue/index.mjs board        # the active board and the declared ones
node .claude/scripts/queue/index.mjs board <board-id>  # switch this checkout: writes .claude/queue.board
```

The selector is per-checkout runtime state, the same class as
`.claude/queue.state.json`: it needs its own `.gitignore` line, which a generated
project ships and an `init`-installed rig adds by hand. An undeclared name is
refused, never read as "no board" (see `test/template/queue-board.test.ts` ›
"refuses a board nobody declared instead of falling back" — in the generator,
absent in a generated rig). It is a rulebook path for `guard-rulebook`:
`.claude/queue.board` is refused even when an item allow-list names it,
and the `board` command itself refuses a switch while the checkout is unattended. This
does not prevent an arbitrary direct shell write to the selector — edit-tool
hooks cannot see one. `.claude/queue.state.json` stays per config, not per board:
the tier the last close recorded rations the next selection whichever board it
lands on. This is repository-risk state, not tracker metadata: switching from
one independent queue to another must not turn a previous mechanism close into
permission for a second one in the same checkout. Pinned in the generator's
`test/template/queue-board.test.ts` (absent in a generated rig) › "keeps
completed-tier spacing repository-global when the active board switches".

Adding a fourth is an adapter, not a rewrite: `core.mjs` holds every selection
decision and each adapter only maps its tracker's records onto the neutral shape.

🔴 **If the queue cannot be read, stop the run and say so.** Never fall back to
memory, to a stale copy, or to "what I remember was next". A remembered queue is
how a loop works items that no longer exist, and it is exactly the rot the
state-vs-queue split exists to prevent.

### Returning a runner-owned item to this loop

A runner-owned item does not acquire a 1.x claim. With the runner layer
installed, use its native control command from the main checkout:

```bash
RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/runner/runner.mjs hand-back <item>
```

It requires an existing, unreleased attempt record, the recorded branch in its
own linked worktree, a dead registered check-run process and its owned clean
survivor receipt — `runner-handback-native.test.ts` (absent in a generated
rig) › "refuses unsafe native ownership evidence and preserves the owned
label, attempt record, and any foreign flag". A foreign flag or unverifiable
ownership stops hand-back — same file, same test.

The command uses the configured queue adapter without changing task status:
journal the stop, prove cleanup, comment the branch and observed head,
durably write `<git-common-dir>/rig-runner/handed-back/<item>.json` as
`{branch, headSha}`, remove only `runner-owned`, then release the attempt
record — `runner-handback-native.test.ts` (absent in a generated rig) ›
"hands back an owned PLAN attempt only after writing its exact branch/head
receipt, then removes the runner label and releases its record". The receipt
write itself is fsynced before rename and its directory only after the
receipt is visible — `runner-receipt-durability.test.ts` (absent in a
generated rig) › "fsyncs the receipt before rename and fsyncs its POSIX
directory only after the receipt is visible". The adapter removes only the
`runner-owned` marker and never transitions the task —
`runner-adapter-remove-label.test.ts` (absent in a generated rig) › "GitHub
deletes the exact encoded runner-owned issue label", › "PLAN removes only
the selected trailing runner-owned marker", › "PLAN refuses labels other
than the exact runner-owned marker without changing bytes", and › "Jira
removes only runner-owned, preserving every other label and never
transitions the issue". The existing worktree and progress stay in place. An
absent or released record is a refusal, not permission to reconstruct an
attempt from a branch name — `runner-handback-native.test.ts` (absent in a
generated rig) › "refuses an item whose attempt record was already released
without entering the ordinary runner loop".

A completed attempt keeps its record and stays out of both selectors until
hand-back: the native dispatch loop does not reselect it —
`runner-round2-recovery.test.ts` (absent in a generated rig) › "keeps a
journaled completed item awaiting owner hand-back while dispatching the next
eligible item once" — and the ordinary 1.x `SELECT` refuses any item still
labelled `runner-owned` — `queue-lifecycle.test.ts` (absent in a generated
rig) › "selectionOf rejects an item labelled runner-owned, like parked or
later". Hand-back itself requires the exact origin branch
head — `runner-handback-native.test.ts` (absent in a generated rig) ›
"refuses a native hand-back when its owned local head was not pushed to
origin" and › "refuses a native hand-back when origin has a different head
for the owned branch".

After successful hand-back, ordinary SELECT and claim admission still require
their original checkout and run binding — `runner-resume-admission.test.ts`
(absent in a generated rig) › "admits a tracked native SELECT in the same
checkout after an exact hand-back receipt" and › "refuses a native SELECT
when the declared run belongs to another checkout". `duplicate-work`
excludes only the receipted branch at that exact remote head; a moved branch or
another branch for the same item remains a duplicate — same file › "excludes
only the receipt branch at its recorded remote head from duplicate-work" and
› "keeps a receipted branch as duplicate-work after its remote head moves".
Do not rename the branch, switch
checkouts to evade admission, or create a replacement claim to make a refusal
disappear.

## 1. Preflight — once, before the first task

**The launch intent is two words, and both are the operator's.** `--unattended`
says nobody is watching; `--decision-authority <owner|delegated>` says who
answers the decisions the rules route to a human. They are independent, and an
absent authority is the owner (`docs/decisions/decision-authority.md`). Pass the
intent to preflight exactly as it was given:

```bash
node .claude/scripts/preflight.mjs --unattended --decision-authority <owner|delegated>   # the intent as given
```

A malformed authority word refuses before any report — pinned in the
generator's `test/template/preflight-authority.test.ts` (absent in a generated
rig) › "a missing value after --decision-authority refuses: exit 1, no report
on stdout, both words on stderr".

Scripted checks cover the kill switch, inherited `RIG_RUN_DIR`, an unattended
flag an earlier run left on disk for this checkout, the versioned
revalidation detection contract, queue readability through its configured adapter,
default-branch freshness, and the last deploy result,
and the script **prints the ones it did not check, every time**. Paste the block into the journal: a checklist that
leaves no record cannot tell you it was skipped. Each item carries its id from
the posture contract, `.claude/scripts/lib/posture.mjs`, and the verdict is
that module's.

Verdicts: **STOP** → do not start, deal with the cause. **CAUTION** → start,
knowing which ground is soft. **GO** → every item preflight names passed. The
items it cannot check are named as `unknown`, so while any remain a clean
scripted run reads CAUTION — see the generator's
`test/template/preflight-posture.test.ts` (absent in a generated rig) ›
"names every condition it does not check by id and only as unknown, so a clean scripted run cautions rather than reporting GO".

The queue probe reads one adapter listing without selecting or claiming an item.
A readable empty queue passes this probe; a configuration, adapter, or queue-read
failure produces **STOP**. See the generator's `test/template/preflight-queue.test.ts`
(absent in a generated rig) › "reads exactly one adapter listing without selecting, claiming, or writing queue and run files",
› "passes a readable empty queue without changing the other preflight verdict or queue state",
and › "stops when %s cannot be read".

**An `unknown` never becomes a `pass`.** A probe that could not run tells you
nothing.

**First-ever run: attended and short** — one normal item, owner watching. Go
unattended only after the escalation path and the post-deploy verdict have each
been seen working at least once.

### Declare the run directory here, before the first selection

🔴 **This is not optional, and it is not only about the trace.** The run's
**stop conditions** live in that directory too (§3) — the escalation streak, the
deploy verdict, the budget flag. With `RIG_RUN_DIR` unset the escalation count
is recorded nowhere, silently, so an undeclared run is not a run with a missing
journal: it is a run whose main brake is off and which looks exactly like a
healthy one (`docs/decisions/run-directory.md`).

The machine trace (§7) is the other half, and its first call site is
**selection**, which runs before every task. Declared later, it misses
everything that already happened — so this goes in preflight or not at all:

```bash
export RIG_RUN_DIR="$PWD/.claude/runs/$(date +%Y%m%d-%H%M%S)"   # one per run
mkdir -p "$RIG_RUN_DIR"
```

Then record the run's decision authority in that directory, so every later
step reads it from a file rather than from this session's memory:

```bash
RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/run-state.mjs authority <owner|delegated>   # the word preflight was given
```

It refuses a missing word and writes nothing — the generator's
`test/template/run-state-authority.test.ts` (absent in a generated rig) ›
"refuses with no word at all, and writes nothing".

Then record which external-provider versions this run works with, once:

```bash
RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/run-state.mjs providers
```

It journals Probity's selected, declared and installed versions as read, and
a second call in the same run records nothing new — the generator's
`test/template/run-state-authority.test.ts` (absent in a generated rig) ›
"a second call in the same run records nothing new and exits 0".

🔴 **The session must be started from the checkout whose run directory it
declares.** The controller and the loop's own `RIG_RUN_DIR`/unattended flag
have to live in the SAME checkout — a controller-session pilot run measured
what happens otherwise: started from a different checkout, `record-dispatch` (§7) finds
no flag scoped to ITS OWN root, and every dispatch for the whole run goes
unrecorded, silently. It is not entirely silent any more: when another
checkout's flag is armed in the SAME home, `record-dispatch` prints one
bounded `record-dispatch:` stderr line naming the root it checked — never a
tool-call refusal, never the other checkout's run directory — see
dispatch-journal.test.ts (absent in a generated rig) › "prints exactly one
bounded stderr notice naming the checked root, and writes nothing, when the
armed flag belongs to a DIFFERENT checkout". This notice is a same-home
diagnostic, not a cross-machine one: a flag armed in a DIFFERENT home — a WSL
checkout's flag, unseen by a Windows controller sharing no home directory
with it — stays silent, same as no flag at all. The requirement itself is
pinned separately, in the same file › "SKILL.md §1 states the session must
start from the checkout whose run directory it declares, or dispatch
evidence is lost".

⚠ **That export reaches the commands THIS shell runs and nothing else.** A
`PreToolUse` hook is spawned by the harness with the harness's own environment,
never with a variable the session exported — pinned in the generator's
`test/template/guard-rulebook.test.ts` (absent in a generated rig) › "only a
flag arms it — an exported RIG_UNATTENDED=1 with no flag changes nothing" —
and in some harnesses the export does not even survive to the next Bash call.

🔴 **So re-export it in every call that needs it.** `RIG_RUN_DIR` is how the run
directory reaches the commands that read it from the environment — and two of
the commands this skill invokes read it from somewhere else instead.
`unattended-flag.mjs` does not read the variable; it takes the directory as
`--run-dir`, which is why the call below passes it explicitly.
`revalidation-report.mjs` does not read it either; it takes `--runs <dir>`.
For every other command this skill invokes the variable is the whole of it, and
passing the flag is not a fallback but an unrecognised argument — after which a
command writes into a run directory nobody declared, or refuses for want of one
while the caller believes it was told. Modules this skill *imports* rather than
invokes are a third case again: `run-journal.mjs` and `queue/state.mjs` are
handed a `runDir` by their caller, which is why §9 lists it among the details
that must be copied rather than re-derived.

`--run-dir` is taken by `unattended-flag.mjs`, and by no other script under
`.claude/scripts/`. That is measured over the whole tree rather than against a
list, in both directions, by the generator's
`test/template/correspondence.test.ts` (absent in a generated rig) › "names
exactly the commands that take --run-dir, and only those" — so a script anywhere
in that tree that gains the flag without this sentence gaining its name goes
red.

What a hook CAN see is a file, so the unattended signal is one:

```bash
# at claim time, from the paths the item names, repo-relative: an entry
# ending in / covers its whole subtree, any other entry matches that one
# exact file; the guard refuses every other rulebook edit while it is on
node .claude/scripts/unattended-flag.mjs on --root "$PWD" --item <item-id> --run-dir "$RIG_RUN_DIR" --allow <path> [<path>…]

# 🔴 THEN READ IT BACK, and stop the run if it is not armed. Not optional.
node .claude/scripts/unattended-flag.mjs verify --root "$PWD" --item <item-id>
```

🔴 **The second command is the one that makes the first one's failure
visible, and skipping it inverts the whole mechanism.** `on` refuses an allow
entry that *widens* the rulebook — and the refusal leaves **no flag on disk**
(pinned in the generator's `test/template/unattended-flag.test.ts`, absent in a
generated rig, › "does not change `on`: a widening --allow still exits 1 and
still writes no flag"), while `guard-rulebook` reads an absent flag as an
attended session and refuses nothing. So a run that armed with a widening entry and did not check is the
**least** constrained run this project can produce: every rule, hook, skill and
settings path editable, with nothing downstream saying so. The failure is loud
for one line at claim time and silent for the rest of the session.

`verify` exits non-zero when no usable flag is armed for this item — absent,
unreadable, or naming a different item — and its message says the run is
unguarded rather than merely that a file is missing. **A non-zero exit here ends
the run**; it does not get retried with a wider allow-list. The natural way to
hit this is not exotic: an item touching the queue adapter invites `--allow
.claude/scripts/`, and that entry is refused outright. Pinned in the
generator's `test/template/unattended-flag.test.ts` (absent in a generated rig)
› "refuses when no flag is armed, naming the item and the unguarded rulebook"
and › "refuses when the armed flag names a different item, naming both".

⚠ **What this does not close.** `verify` is mechanical where it runs; that it
runs is this sentence. It removes the silence, not the possibility that a run
ignores an exit status — and the hook-enforced version is not available, because
`guard-rulebook` cannot tell "attended" from "unattended but unarmed": absence of
a flag is all it sees.

`guard-rulebook` reads it (`.claude/rules/autonomy.md`, "Never"): with the flag
on, a Write/Edit/MultiEdit/NotebookEdit/`apply_patch` under the generated
rulebook is refused unless an `allow` entry covers its path — a directory
entry (trailing slash) covers itself and its subtree, a file entry matches
only that exact path. 🔴 **Which paths that covers is
`RULEBOOK_PREFIXES` in `.claude/scripts/unattended-flag.mjs`** — read it before
composing an allow-list, rather than working from a summary here. A summary is a
second copy, and the one that used to sit in this sentence had gone stale against
the set it described. One fact the set cannot carry, so it is stated: the board
selector is the one always-refused
exception and cannot be admitted by an allow-list. With no flag the guard does nothing. An
item that needs a rulebook path names it here — a decision made at claim
time, never a default — and the stop step below turns the flag off. Pinned in
the generator's `test/template/guard-rulebook.test.ts` — absent in a generated
rig — › "blocks a hook-config edit with an empty allow-list, naming path, item and the rule".

⚠ **The export outlives the run's own calls.** Everything the session spawns
inherits it — and a test suite that spawns the queue CLI would write fixture
records into this run's trace. So preflight refuses to start on a
`RIG_RUN_DIR` already exported. The generator's own test harness
also scrubs the variable before any test file loads — its `test/setup-env.ts`,
pinned by its `test/template/rig-run-dir-scrub.test.ts` (absent in a generated
rig) › "holds with the variable exported around the whole vitest process" — and **neither file ships
into a generated rig**: here, nothing scrubs it, and a rig's own test setup is
the place to do the same.

🔴 **One directory per run, never shared and never reused — and the journal
cannot enforce this for you.** A collision or an already-ended directory is
refused loudly; two runs whose records merely do not collide are merged into one
seamless trace with nothing able to say so. A fresh directory per run is the
only thing that prevents it, and it is yours to do — the exact boundary is in
`docs/decisions/run-directory.md`.

## 2. Selection — filters in order, then the sort

The queue is queried **fresh before every task**, never from a cached list: the
loop itself closes items and unblocks their dependents, so a list read at the
start of the run is wrong by the second task. Re-resolve after every close.

The filters, in order, are implemented in `.claude/scripts/queue/core.mjs` — read
them there rather than re-deriving them here. Two of them are load-bearing enough
to restate:

🔴 **Blockers resolve from links, never from labels.** A `ready`/`blocked` label is
a hand-maintained snapshot; the links are the dependency. Nothing updates a
dependent's label when its blocker lands — and in continuous mode the loop is what
landed it. A label-driven loop stalls on work it just unblocked itself, and takes
work whose blocker is still open. Both directions happen. Stale labels are
**reported as queue hygiene, never silently corrected**: quietly fixing the
metadata destroys the evidence that the metadata is unreliable.

🔴 **A missing trigger marker means unconditional, not missing data.** Work that is
genuinely conditional says so. A `trigger-human` item — a "security pass", a
"window", "user demand" without a named metric — is **never taken on that marker
alone**; the human hands it over explicitly. A `trigger-auto` item needs its
trigger verified *this run*: unverified is not fired, and rationalising a
trigger into firing builds for scale that does not exist.

⚠ **An item carrying BOTH markers is taken as `trigger-auto`.** Every adapter
resolves `auto` first, nothing refuses the combination, and no hygiene check
reports it — so one recorded declaration takes an item whose author also marked
it human-gated. The reachable path is an owner tightening an auto-gated item and
not deleting the old marker, and the silent resolution goes to the **less**
restrictive gate. Until that is fixed, treat a double-marked item as
human-gated by hand.

🔴 **An item marked for another repository is held, never taken.** A label
`owner-<name>` names the repository an item belongs to; the checkout names
itself in `options.owner` of `.claude/queue.json`, and a mismatch — or an
owned item in a checkout that declares no owner — is the holding cause `owner`,
reported by `hygiene` as `owner-mismatch`. It clears the way `trigger-human`
does: a human moves the item or re-marks it. An unmarked item is unconditional.
Two items of another product once entered this queue as normal spacers and
escalated `PREMISE FALSE` back to back — a run-level stop spent on work that
was never this checkout's. Pinned in the generator's
`test/template/queue-owner.test.ts` — absent in a generated rig — › "holds an
item whose owner is another repository, with the cause named".

🔴 **The tracker's own assignee is human ownership authority, not a hint.**
Unassigned is takeable regardless of whether this run knows its
own identity; assigned to this run's own tracker identity is takeable;
assigned to anyone else — or assigned at all while this run could not confirm
its own identity — is the holding cause `assigned`, freed only by a human
reassigning or unassigning it in the tracker. Never cleared by waiting, and
never by refilling the queue. The same gate runs again at claim time (§9):
an item reassigned to someone else between selection and claim() refuses as
`claim-stale`, before any mutating request. Pinned in the generator's
`test/template/queue-assignee.test.ts` — absent in a generated rig — ›
"holds an item assigned to another actor, naming the cause and the
tracker's assignee".

🔴 **An item's lifecycle is a label a human wrote, and the loop infers none of
it**. `lifecycleOf` in `core.mjs` reads three lifecycle labels and three
scheduling labels so every adapter means the same thing:

- `keep-core` — the problem and the responsibility are valid and the item is
  executable as written. A statement about the item, never a condition on taking
  it: a bare `keep-core` item is selected like an unmarked one.
- `re-scope` — the problem is valid but the item is **not executable
  literally**: a path, a mechanism, a boundary or an acceptance criterion has
  drifted. It is the holding cause `re-scope`, reported by `hygiene` as
  `re-scope-pending` until it clears — and it clears **only** by a human
  re-reading the code, rewriting the item and removing the label. It is a
  short-lived quarantine, not a backlog category, and never a synonym for
  obsolete, low priority or parked. The loop surfaces it and never rewrites it:
  a re-aimed item is work the agent authored (§8).
- `obsolete` — the responsibility is gone or fully superseded by a proven
  mechanism. A **human verdict, terminal**: the loop never applies it and never
  closes an item because it believes another mechanism supersedes it. Closing as
  obsolete needs external evidence and a comment naming the replacement or the
  reason — so an obsolete item is out of play (the cause `obsolete`), not held,
  and the stop line says so.
- `parked` — valid work deliberately not active now. The **scheduling** axis,
  orthogonal to the three above: `keep-core + parked` is the ordinary shape of a
  deferred item and means "still needed, not now". It is the holding cause
  **`deferred`**, freed by a human un-parking it. The cause is not spelled
  `parked` on purpose: §3 already uses that word for the **out-of-play pile** —
  items waiting on a human that no session will take — and a parked-labelled
  item is the opposite, held and takeable. So the stop line reads "held by
  deferred" for the label, and "are parked" for the pile; `obsolete` lands in
  the pile, the `parked` label never does.

The rule under these labels: **nothing infers `obsolete`** — not age, not a key
range, old terminology, `parked`, absence from a roadmap, or a migration marker.
`legacy-backlog` is that marker, retired: `hygiene` reports an open item still
carrying it (`stale-legacy-backlog-label`), and two lifecycle labels on one item
(`contradictory-lifecycle-labels`) — selection meanwhile reads the most
restrictive one. Reported, never corrected: which label is wrong is the human's
call. Pinned in the generator's `test/template/queue-lifecycle.test.ts` — absent
in a generated rig — › "holds a re-scope item and says a human rewrites it" and
› "refuses an obsolete item and says a human closes it with a comment naming the
evidence".

🔴 **`frozen` and `later` join the deferral vocabulary** — `lifecycleOf`
reads either exactly like `parked`: cause `deferred`, no lifecycle inferred.
Pinned in the
generator's `test/template/queue-scope.test.ts` — absent in a generated rig —
› "reads frozen and later as parked, without setting a lifecycle".

**A tracker-backed `scope` option narrows selection to a release or a
lane** — `"scope": {"labels": [...]}` in `.claude/queue.json`'s `options`, or
the same key on a `boards.<name>` entry. A configured scope refuses plan-md because
PLAN.md items have no release labels. A board's `"scope": null` overrides a
shared `options.scope` and selects without a scope. An item missing any one of the listed
labels is out of play as `out-of-scope`, never held: a scope with no eligible
item ends the run as `queue-empty`, never `nothing-selectable`. A malformed
scope refuses selection outright rather than running unscoped. Pinned in the
generator's `test/template/queue-scope.test.ts` — absent in a generated rig —
› "rejects a more attractive off-scope candidate and selects the in-scope one
instead", › "ends a queue where only off-scope items are eligible as
queue-empty, never nothing-selectable", › "a configured scope refuses plan-md
instead of treating its label-less items as out-of-scope", › "a board scope:null
overrides an options.scope and leaves plan-md unscoped", and › "a malformed
`options.scope` exits non-zero, selects nothing, and names scope on stderr".

**For a `trigger-auto` item, record the declaration** — it has to outlive the
turn it was made in, or the next selection holds the item back again:

```bash
node .claude/scripts/run-state.mjs trigger <item-id>
```

🔴 **This does nothing for a `trigger-human` item, and the command will not tell
you so.** Selection refuses that kind outright — it never consults the record —
so the only thing that makes one takeable is a human changing the item's own
marker. Recording a "declaration" against it succeeds, prints, and leaves the
item exactly as unselectable as before.

⚠ **It is keyed by the item's id — and under `plan-md` that id is the item's
POSITION in the list.** So a declaration made for the third bullet transfers to
whatever occupies the third slot after someone edits `PLAN.md`, for the rest of
the run. Re-check the item the declaration names before acting on it, or use an
adapter whose ids are stable (`github-issues`, `jira`). There is no un-fire
word: a new run starts with a clean state, which is the same remedy the budget
stop relies on.

**The elevated tier is rationed by spacing, not by counting** — a per-run count is
meaningless when the run has no end. Never two elevated items back to back **when
the first one touched a mechanism** (next paragraph): land a normal item on a
healthy runtime in between. One unreviewed permissions or schema change is
recoverable; a chain of them compounding overnight is not.

**Only a change that EXECUTES spaces the next item.** The close records
`normal` | `elevated-prose` | `elevated-mechanism`, computed from the diff's
paths (`queue/state.mjs`): an elevated change whose elevated paths are all
documents is `elevated-prose` and clears the ration, because a document cannot
compound into a broken runtime overnight. Prose keeps its tier everywhere it is
*reviewed* — model lane, cold readers, `human-review`, the gate sweep — and loses
it only here. A tier outside that vocabulary **holds**, never releases
(`docs/decisions/spacing-rations-mechanisms.md`).

**The tier marker is a pre-filter, not the authority.** If an item passed as normal
and the work turns out to touch an elevated path (`AGENTS.md` →
`elevated-paths`), run the gate anyway, record the verdict on the PR, and treat it
as this run's elevated item for spacing.

**Selection is the first point of the one revalidation chain.** On the first
successful SELECT, `next` creates a versioned content-blind baseline at
`.rig/claims/<item-id>.json` and reports `BASELINE_CREATED`. Add that record to
the task's branch: a later SELECT, BEFORE_PR or BEFORE_CLOSE refuses an
untracked record, and a resumed checkpoint with no record is `UNVERIFIABLE`.
Commit `.rig/evidence/<item-id>.jsonl` to the same branch whenever the task
attached artifact evidence (`evidence-attach.mjs`), in a commit of its own that
changes nothing outside `.rig/evidence/` — not code, not `.rig/claims/`, not
`.rig/decisions/`. Any other commit on top makes the evidence stale
(`docs/decisions/artifact-evidence.md`, "Current-head staleness").
When the item's acceptance names browser evidence, capture it with the
Playwright MCP integration (`playwright-mcp`, attended sessions only) and
attach each file — `--kind browser-trace` for a trace:

```sh
node .claude/scripts/evidence-attach.mjs attach --ticket <item-id> \
  --kind browser-screenshot --producer playwright-mcp \
  --subject-kind page --subject-id <url> \
  --authority-class automated --file <screenshot-path>
```

The attachment is evidence for the reviewers, not a verdict: a required
screenshot that is missing holds the PR the way any unmet acceptance line
does, in review.
When the item's acceptance names BMAD TEA output (`bmad-tea`; BMAD's own
installer owns TEA, Rig only reads its installation state), attach the files
TEA's workflows wrote — the trace workflow's gate decision as `tea-trace`
(`gate_decision_output` in TEA 1.27.2's
`src/workflows/testarch/bmad-testarch-trace/workflow.yaml`), an NFR assessment
as `tea-nfr-assessment`. The version is the `tea` entry's `version` in
`_bmad/_config/manifest.yaml`:

```sh
node .claude/scripts/evidence-attach.mjs attach --ticket <item-id> \
  --kind tea-trace --producer bmad-tea --producer-version <tea-version> \
  --subject-kind story --subject-id <story-key> \
  --authority-class automated --file <test-artifacts>/gate-decision.json \
  --advisory-decision <gate-word>
```

TEA's gate word goes to `--advisory-decision` lowercased (`PASS`, `CONCERNS`,
`FAIL`); `WAIVED` has no advisory word, so a waived decision is attached
without one. Either way it is advisory data, never a verdict
(`docs/decisions/artifact-evidence.md`).
The `scope` fingerprint set is authoritative at SELECT and BEFORE_PR and
includes workflow state normalised to the state that checkpoint expects;
`commentary` is observed there but becomes hold-authoritative only at
BEFORE_CLOSE. Neither set stores title, description or comment bodies.
For Jira and GitHub issues, the adapter's successful `claim` writes its
observable `in-progress` transition into that same record as `workflowClaim`.
Only that durable acknowledgement makes the claimed state expected at a resumed
SELECT, BEFORE_PR or BEFORE_CLOSE; the same tracker state reached without it is
external drift and HOLDs. PLAN.md remains `open` because it has no observable
claim transition. The checkpoint-aware edge is pinned in the generator's
`test/template/content-blind-revalidation.test.ts` (absent in a generated rig)
› "keeps a resumed SELECT current after the Jira adapter records its own claim
transition", › "GitHub claim records the durable transition that makes
in-progress CURRENT", › "holds claim:scope at resumed SELECT for the same transition
made outside the adapter", › "accepts an in-progress transition performed by
the Jira adapter claim operation", and › "holds claim:scope when an external
actor moves the item to the expected claimed state".
The durable/evidence boundary and rollback rule are recorded in
`docs/decisions/content-blind-revalidation.md`.

`takeUps` and `updatedAt` remain in run state and in the event's `task` field as
evidence/compatibility state. They do not decide `CURRENT`, `CHANGED`,
`CONFLICT` or `UNVERIFIABLE`, do not decide whether a first baseline may be
created, and never appear as a drift source. The event may still name
`baseline: this-run | previous-run | null` so older evidence remains readable.
First sight versus resume comes only from the SELECT events in the current and
bounded sibling run journals. If those journals cannot prove first sight, a
missing claim is `UNVERIFIABLE`; an `updatedAt` marker can neither create nor
withhold the claim. Hitting the sibling entry/read cap makes that proof
incomplete and therefore fails closed; "not found in the bounded subset" never
means "never selected".

On `CHANGED`, `CONFLICT` or `UNVERIFIABLE`, **re-read before acting**, then
record what the re-read concluded:

```bash
node .claude/scripts/revalidate.mjs outcome --point SELECT --ticket <item-id> --action-changed <true | false> --note '<what changed, or why it changes nothing>'
```

It appends one typed `revalidation-outcome` record whose `detectionId` names the
stable detection it resolves (and retains the legacy `answers` sequence), so
the report can pair the two across harness runs without guessing. The
note is stored verbatim from argv, so keep it in single quotes: inside double
quotes the shell expands a backtick or a `$` before the command sees it.
Nothing forces this record — a `revalidation` event with no matching outcome is
counted as `unresolved`, which is the honest word for a re-read the run skipped.

Under a declared run directory, every selection logs one versioned
`revalidation` detection — the same shape BEFORE_PR and BEFORE_CLOSE write.
**No-change is always recorded**, one line per selection and no sampling: the
rule is explicit so the report's `opportunities` is a count and not an estimate.
The `jira` and `github-issues` adapters still re-record take-ups after their own
writes for compatibility and attribution evidence; that state is never the
fingerprint baseline. The
four-week view is `node .claude/scripts/revalidation-report.mjs --since <date>`,
over this rig's `.claude/runs/` (or a `--runs <dir>`). The behaviour is pinned in the
generator's `test/template/content-blind-revalidation.test.ts` (absent in a generated rig) › "creates a
versioned content-blind claim and returns BASELINE_CREATED" and › "defers an
added comment through SELECT and BEFORE_PR, then holds at BEFORE_CLOSE", plus
`test/template/revalidation-evidence.test.ts` (absent in a generated rig) › "the journaled events of SELECT,
BEFORE_PR and BEFORE_CLOSE share exactly the common keys and value types".

**Then, before the Red step: `check-premises`.** The item was written by someone
who was not reading the code at the time, and everything downstream — the failing
test, the implementation, the reviewer comparing diff to item — inherits its
claims rather than checking them. On `PREMISE FALSE` the item is escalated (§6),
not repaired in place: a run that silently re-aims its own task has authored work
for itself, which is the one thing this loop does not do (§8). A claim
`check-premises` cannot settle by reading — a claimed defect or a historical
finding that needs reproducing on the current default branch, not just re-reading — goes to
`failure-diagnostician` in claim mode instead, never to an unnamed built-in
subagent.

🔴 **And again at the other end, before `pr-ship`: `check-premises` on the prose the
task itself wrote** — the rulebook prose the diff touches (the skill defines that set,
and it is the one `workflow.md` already uses for the `prose-reviewer` trigger), plus
the PR description once one exists. The verdict is `UNMEASURED`, with two exits:
delete the sentence, or make it a pointer to the test that proves it. Run it before
the gate: a reviewer reaches the same sentence only after loading the whole diff, and
that is a round spent on what an edit would have fixed.

`PREMISE FALSE` stays with the first pass. At the second one the claims are your own
and the remedy is an edit, so nothing escalates.

**Both passes end in a block, and you check it before you act on it** — the skill
returns one fenced `json` verdict like every other gate, and this loop is its caller:

```sh
node .claude/scripts/verdict.mjs check <report> check-premises
```

**`<report>` is a file you write, not one the harness leaves behind.** The
subagent's answer arrives as text in the conversation; its transcript on disk is
a JSONL file whose last fenced block does not parse, so pointing the check at it
exits 1 whatever the reviewer said. Save the whole answer to a file under the run
directory — `$RIG_RUN_DIR/check-premises.md`, one file per gate so two answers
never overwrite each other — and pass that path (`-` reads stdin instead). The
same holds for every `<report>` in this skill, as `pr-ship` already does for its
reviewers. Pinned in the generator's `test/template/loop-report-file.test.ts`
— absent in a generated rig — › "states that the report is a file the session
writes from the subagent answer, before the first check".

Exit 1 means it did not answer: a stop verdict naming no premise, or no block at all.
That is `incomplete` — neither "the premises hold" nor a reason to escalate — so run
the pass again rather than reading the silence as a pass.

**Then journal the block that parsed**, exactly as `pr-ship` journals a reviewer's —
the paths a premise check names are what `revalidate.mjs` reads at BEFORE_PR as the
task's cited paths, and a verdict held only in context cites nothing after a
compaction:

```sh
node --input-type=module -e '
  const runDir = process.env.RIG_RUN_DIR;
  if (!runDir) process.exit(0);          // an undeclared run has no trace to write
  if (!process.argv[1]) process.exit(0); // `check` printed nothing: nothing to record
  const journal = await import("./.claude/scripts/run-journal.mjs");
  const v = JSON.parse(process.argv[1]);
  try {
    console.log(journal.recordDecision({
      runDir,
      gate:     "check-premises",
      verdict:  v.verdict,
      blockers: v.blockers,
      headSha:  v.headSha,
      now:      new Date().toISOString(),
    }));
  } catch (error) {
    // The same split pr-ship makes: an exhausted trace is over, the task is not.
    if (!journal.isTraceExhausted?.(error)) throw error;
    process.stderr.write(`run journal: ${error.message}\n  the premise verdict above was NOT recorded.\n`);
  }
' "$(node .claude/scripts/verdict.mjs check <report> check-premises)"
```

## 3. What keeps the loop running, and what stops it

Per-task stops (three strikes, attempt budget, invariant conflict, a blocking
reviewer verdict, an exhausted gate-round cap, a false premise in the item itself)
**do not end the run**: escalate that item (§6) and take the next one. §6.0
first asks the run's authority whether a stop may be decided instead.

The run-level conditions are in `stopConditionOf` in `core.mjs`, checked in
severity order: **queue unreadable** · **runtime regression** · **kill switch** ·
**revalidation hold** · **two escalations in a row** · **budget** · **nothing
selectable** · **queue empty**.

🔴 **Their inputs come from a file, not from your memory — and that is why they
fire at all.** `escalations` and `lastDeployVerdict` live in
`<RIG_RUN_DIR>/state.json`, written by `run-state.mjs`. A stop condition held in
a session's memory is absent exactly when it is needed, because compaction is
what a long run does (`docs/decisions/stop-conditions-in-a-file.md`).

**One of the three writes itself; two you write.** The escalation count needs
nothing from you beyond using the documented calls — but it has two writers, and
both have to be the documented one:

- it **rises** through every adapter's `escalate()` (§6), which is why
  escalating by hand-labelling the item counts nothing;
- it **resets** through the close step's `recordCompletedTier`, and **only when
  you pass it `runDir`** (§9 has the command; it is one of that call's
  load-bearing arguments, not an optional extra). Omit it and the count is
  monotonic: two escalations an hour apart end the run however many tasks
  landed in between.

The other two are yours, after the checks that produce them:

```bash
# the post-deploy check answers in a block like every other gate, and the word
# below is retyped out of it — so check the block before you trust the word
node .claude/scripts/verdict.mjs check <report> post-deploy-verify

# after the post-deploy check (`.claude/rules/autonomy.md`, "Post-deploy
# verification") — REGRESSION stops the next selection, HEALTHY clears it
node .claude/scripts/run-state.mjs deploy REGRESSION

# when the declared budget (§4) cannot fit another task
node .claude/scripts/run-state.mjs budget exhausted
```

Both **refuse** a word outside their vocabulary and refuse to run with no
`RIG_RUN_DIR`, rather than writing something the stop conditions cannot match: a
file that looks recorded and stops nothing is worse than no file.

**Only the deploy verdict can be taken back**, and the asymmetry is deliberate:
`HEALTHY` names a real later event — the revert landed — while un-exhausting a
budget would name only a decision taken by the run that declared the stop
(`docs/decisions/stop-conditions-in-a-file.md`). A new run gets a clean state;
that is the way back from both.

Selection itself — `node .claude/scripts/queue/index.mjs next`, §0 — is what
*reads* these and stops on them. It is still the command you run to get work.

⚠ **The kill switch is not among them.** It stays mechanical in `guard-bash`
and scripted in preflight; `next` does not check for the flag, so **keep
checking it between tasks** — the brake block later in this section says how.

Four of them deserve their reasons repeated:

- **Runtime regression** → deploy the revert first, diagnose second, start no new
  work on top. A regression compounds into everything built above it.
- **Two escalations in a row** → stop. If two consecutive tasks hit walls, the
  third likely will too: the wall is systemic, not task-local. This is the main
  guard against grinding a broken assumption for hours.
- **Queue empty after the filters** → **stop; do not invent work.** No refactoring
  sprees, no polish, no pre-emptive optimisation. An empty filtered queue is a
  legitimate, successful end of session; refilling it is the owner's job.
  **Expect this to be the most common ending** — the queue is finite and the loop
  drains it. That is the system working. When only out-of-scope items remain,
  change the declared scope to select them; they do not wait for a human unblock.
  The stop line also names the **parked**
  pile if there is one, by cause and count: items out of play, waiting on a
  human. They are reported next to the verdict, never swept into it. 🔴 Under
  `plan-md` an escalation leaves no mark on the queue at all — `escalate`
  returns `ok: false` with the instruction to move the item to the Operator
  queue **in the same edit**, and skipping that move means the next run takes
  the stuck item straight back.
- **Nothing selectable** → also a clean stop, and **not the same finding**.
  Takeable work is still there and every piece of it is **held back by a
  condition that clears when something else happens, not by refilling the
  queue**: the elevated spacing (a normal or prose-only item lands), a blocker (its item
  closes), in-progress (the other session finishes), a trigger (a human
  declares it — and for a `trigger-auto` item that declaration is **written**,
  §2, so this is the one hold that needs a command rather than only time), an
  owner (§2: the item is another repository's, and a human moves it or
  re-marks it — neither time nor interleaving frees it), and an assignee
  (§2: the tracker's own assignee is someone else, or unknown, and a human
  reassigns or unassigns it — neither time nor interleaving frees it either).
  The stop line names how many and by which, because the two endings ask the owner
  for opposite things: an empty queue wants refilling, a held one wants
  interleaving, time, or — for a trigger, an owner or an assignee — a human
  act the line names. 🔴 **A parked cause outranks a holding one on the
  same item** — an escalated item is left claimed on purpose, so it arrives
  carrying `in-progress` too. **Neither ending is an invitation to refill the
  queue or invent work.** Why the two are split, and how the parked pile grows
  per adapter: `docs/decisions/two-empty-endings.md`.

🔴 **The kill switch is a real file, not an intention:**

```bash
touch ~/.claude/__PROJECT_NAME__-loop-STOP     # brake on
rm    ~/.claude/__PROJECT_NAME__-loop-STOP     # brake off
```

While it exists, `guard-bash.mjs` **denies the merge at the tool layer**, so
nothing lands even if this file is never read. Everything else stays allowed on
purpose: finish the current task, push the branch, open the PR, write the journal,
stop. Losing in-flight work is not what stopping cleanly means. Check for the flag
between tasks rather than waiting to be denied.

## 4. Budget — a rate, not a task count

There is no "max N tasks" ceiling by default; the bound is **cost per run or per
rolling day**, declared at the start. Meter it **before** picking the next task,
not after. If the remaining allowance cannot plausibly fit the next task's size,
stop now rather than starting something that will be abandoned half-done.

The journal's `cost` block carries only what the session **observes**: reviewer
subagents run, CI runs consumed (re-runs included — the cheapest signal that a task
fought its tests), deploys triggered.

⚠ **There is deliberately no token or currency column.** The harness does not
reliably expose per-subagent accounting to the agent, and a plausible number in a
cost column **will be believed** — by the next reader, and by the next run
reasoning about its own budget. A field the loop cannot observe stays **visibly
empty, never estimated.**

**Where the budget lives, and what is honest about it.** The **decision** is
recorded, not the arithmetic:

```bash
node .claude/scripts/run-state.mjs budget exhausted
```

That sets the flag `stopConditionOf` reads, so the next selection stops with
`queue: budget` — and it survives a compaction, which is the whole reason it is
a file. **Nothing computes it for you**: the counters above are the ones the
session observes, and judging that the remaining allowance cannot fit another
task stays yours. There is deliberately no field holding a spend figure, for the
same reason the journal has no currency column — a number the run cannot
observe, written where a stop condition reads, is a fiction with authority.

## 5. Every task carries an outcome state

The stop conditions say why the loop stopped. None of them says whether what it
produced is trustworthy, and those are different questions — a run can stop for a
perfectly good reason having produced something nobody should build on.

| State | Means |
| --- | --- |
| `clean-pass` | every stage produced its artifact from its **documented inputs**; checks green; the deployed surface healthy where one changed |
| `documented-stall` | it stopped at a real wall, and the diagnosis names **which stage needed what, and which upstream stage should have supplied it** |
| `incomplete` | it stopped and the record does not explain where or why |

🔴 **What `documented-stall` requires is the STAGE and the wall, not a full
inventory of findings** — and this had to be settled, because the two readings
disagreed the first time a stop arrived without an inventory. An exhausted
gate-round cap names its stage (the gate) and its wall (the branch's rounds are
spent — the count, not a verdict on whether the fixes were converging, which the
counter never measured), while the individual blockers behind it are not persisted anywhere until
per-round verdicts exist. That is a `documented-stall`: the record locates the wall
and the next reader knows where to look.

`incomplete` is for a record that cannot say **where** it stopped — not for one that
can say where but not everything about it. Widening `incomplete` to cover a thin
diagnosis would make it the common case, and it is meant to be the rare one: it is
the only failing state, and a state that fires on honest stops stops being read.

🔴 **`documented-stall` is a success, and reading it as a failure is how this stops
working.** A stall that names its under-supply is the most useful thing an
unattended run produces: it converts a vague gap into a located, fixable defect.
`incomplete` is the only failing state — and it fails on the **record**, not the
outcome. A task that shipped nothing but explained exactly where it hit the wall
did better work than one that shipped something nobody can retrace.

### 5.1 The no-hand-feeding rule

> **When a stage asks for context an earlier stage should have supplied, do not
> answer it with new facts.** Record what it needed and which stage should have
> carried it, then either continue from the documented inputs plus a **labelled
> assumption**, or stop. **The stall is the finding.**

An unattended run is structurally biased the other way: a later stage asks for
something nobody supplied, the driver answers from its own head because it happens
to know, and the line keeps moving. The output looks clean and is fiction —
assembled from context no documented input contains and no reader can retrace.

Two corollaries, because they are the ones rationalised away mid-run:

- **A stage that finishes without producing its named artifact is an under-supply
  finding, not a retry.** Never rerun it until the output looks clean — that is
  re-running CI until it goes green, one level up.
- **"I already know this" is the signal, not the exemption.** The question is not
  whether the fact is true; it is whether the pipeline supplied it. A true fact
  injected by hand still leaves the next run starving in the same place.

⚠ **Known limit, documented rather than trusted:** both halves rely on the run
reporting on itself, and hand-feeding is ordinary helpful completion rather than a
deliberate act a model catches itself performing. A stated rule still shifts
behaviour and costs nothing per run — but it is precisely why the one status that
mechanises fully (`missed`, `.claude/rules/autonomy.md`) needs no self-report.

## 6. Escalation — two channels, by scope

### 6.0 First, resolve the stop against the run's authority

A per-item stop is one of a closed set, and which way it goes depends on the
authority this run recorded in §1. Name the stop by its id:

| the stop | id |
| --- | --- |
| three consecutive red runs of one check | `three-strikes` |
| the item's attempt budget is spent | `attempt-budget` |
| a reviewer returned a blocking verdict | `blocking-verdict` |
| the gate-round cap is exhausted | `gate-round-cap` |
| the check-premises skill returned `PREMISE FALSE` on the item | `premise-false` |
| a change that is Tier 2 only because it reaches a declared elevated path is ready to merge — it is none of the Tier-2 change kinds and crosses none of the non-delegable boundaries in `.claude/scripts/lib/authority.mjs`, gates SHIP, required checks green on its head | `elevated-path-scope` |
| the work needs a Tier-2 change kind nobody planned (`autonomy.md`, "Surprise scope") | `surprise-scope` |
| two rules collide (`autonomy.md`, "Invariant conflict") | `invariant-conflict` |
| an owner or external dependency this session cannot resolve | `external-blocker` |

then ask what this run may do about it:

```bash
RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/delegated-decision.mjs resolve --stop <id> --json
```

It answers exactly one of three words, from `.claude/scripts/queue/stop-class.mjs`
and the authority contract — the generator's
`test/template/delegated-decision.test.ts` (absent in a generated rig) ›
"delegated-decision.mjs resolve — turns a per-item stop into one of three
resolutions":

- `decide-and-continue` — the run may make this decision itself. Record it
  first, then carry on with the same item (for `gate-round-cap` the decision is
  `extra-gate-round`, recorded with `--head "$(git rev-parse HEAD)"`; `record`
  refuses once the owner's `options.maxDelegatedRounds` in `.claude/queue.json`,
  default 1, is spent on this branch, and the stop then escalates):

  ```bash
  RIG_RUN_DIR="$RIG_RUN_DIR" node .claude/scripts/delegated-decision.mjs record \
    --ticket <id> --decision <the decision resolve named> --summary "<what was decided, and why>" \
    [--evidence "<the finding or command it rests on>"] [--release <label>] [--post]
  ```

  `--post` belongs only on a queue whose adapter has a comment thread, and a
  posted comment moves the item's commentary, so the close's BEFORE_CLOSE
  check will hold on it (§9 says how to record that outcome). Commit
  `.rig/decisions/<ticket>.jsonl` with the item's branch, as `.rig/claims/`
  is, or a resume on another machine has nothing to read.

  If `record` exits non-zero, read `delegated-decision.mjs list --ticket <id>`
  before deciding anything: a decision listed there was made and only
  the tracker comment failed; one that is not listed was not made, and the
  stop escalates instead.

  For `elevated-path-scope` the decision is `elevated-change-acceptance`. Record
  it on the item's branch once the gated head is committed — the record names
  the branch and head it was made on — and only then commit the record file.
  The merge head is then that record commit, not the gated head: its required
  checks must be green on it like any head's, while reviewer coverage is read
  for the gated head the record names (`verdict.mjs coverage <that head>`),
  because no reviewer ran on the record commit. Any other commit after the
  record voids it: gate that head and record again before merging. After
  recording it, comment on the PR naming the recorded decision as a delegated
  acceptance, note in the run's journal entry that the gate sweep will report
  this merge, then merge. The run does **not** apply
  the `human-review` label, the only thing that suppresses a gate-sweep
  finding (`autonomy.md`, the gate sweep). The sweep will report the merge,
  and that report is correct — no human read the diff — with the record and
  the comment as its explanation. Under owner
  authority the same stop escalates, which here means leaving the merge to the
  owner; that escalation counts toward §3's "two in a row" like any other, so
  two such items in a row end an owner-authority run, both waiting on the
  owner.

  A decide-and-continue is not an escalation: the item is not marked, and no
  escalation is counted toward §3's "two in a row".
- `escalate-item` — the steps below, unchanged: the item is parked and the run
  takes the next one.
- `stop-run` — the run-scoped channel at the end of this section.

The decisions a delegated run may never make are not restated here; they are
the non-delegable list in `.claude/scripts/lib/authority.mjs`, and `resolve`
never answers `decide-and-continue` for one of them.

**Task-scoped — the item is the home, and the loop continues.** Three strikes, the
attempt budget, an invariant conflict, a blocking reviewer verdict, an **exhausted
gate-round cap**, or a `PREMISE FALSE` verdict from `check-premises` **on the queue
item** — and any other stop §6.0 resolves to `escalate-item`. The cap and the false premise are
a `documented-stall` (§5) and their diagnoses differ, so take the one that matches the
stop: a false premise writes what the item claimed, what the code says, and the
citation; an exhausted cap writes the round count and what the last gate reported.
Both then follow the same three steps:

1. Comment the diagnosis on the queue item, in the shape
   `.claude/rules/autonomy.md` ("Escalation format") sets — **cite it rather
   than working from this list**, which is a reminder and is short by two of
   its clauses: what was *observed* (verbatim errors, not summaries), and the
   single question whose answer unblocks the work. So: what fails, what was tried, the
   current hypothesis, and links to the PR and the failing run where they exist
   — a premise stop has neither, and its citation stands in for both.
   **For a red check or an unexplained failure, the current hypothesis is the
   diagnostician's parsed verdict**: dispatch `failure-diagnostician` with the
   verbatim failure, save its answer to a file under the run directory, and
   check it —

   ```sh
   node .claude/scripts/verdict.mjs check <report> failure-diagnostician
   ```

   — then carry the parsed verdict (word, `classification`, blockers,
   evidence) as the hypothesis instead of writing the diagnosis from scratch,
   with the verbatim failure output still in the comment beside it, covering
   the "observed" clause the list above already names. A `PREMISE FALSE` or
   exhausted-cap stop keeps the diagnosis the paragraph above already
   describes (what the item claimed, or the round count).
   **Name the outcome
   state in the same comment** — `incomplete` if the diagnosis cannot say **where** it
   stopped (§5: a thin diagnosis that still locates the wall is a `documented-stall`).
   Writing `incomplete` on your own task is uncomfortable and
   is the point: the run that produced it is the only witness.
2. Publish a continuation note for this stop (§6a), so a second controller can
   resume or revalidate the item from durable, shared evidence — this
   session's own run journal and Memory are not available to it:

   ```sh
   node .claude/scripts/continuation.mjs --ticket <id> --stop escalation \
     --diagnosis "<what was tried, what failed>" \
     --remaining "<what is left>" --post
   ```

3. Mark it `escalated` and leave it claimed — **not** back to a selectable state,
   or the next query picks it up and works it twice.
4. Journal it. 5. **Take the next item.** One stuck task does not end a run; two
   in a row does (§3).

🔴 **The gate-round cap is the stop a run will not reach on its own.** Every other
stop here has a red thing behind it; a gate that keeps finding fixable prose is all
green, so three strikes never fires and the run has no reason to stop re-entering it.
Follow `pr-ship`'s non-consuming precheck and reserved fan-out procedure.
See `test/template/gate-round-evidence.test.ts` (absent in a generated rig)
› "keeps --check read-only so another run can reserve the final available slot",
› "reserves an unspent slot with an opaque token without regranting it to a shared run"
and › "consumes one recorded non-empty fan-out once when a resumed invocation sees the same evidence again".

⚠ **What the cap does not carry, stated because the gap decides what you can write in
the escalation:** the counter holds totals, admission and consumption receipts;
reviewer findings remain in run journals. The count is **per branch, in the main
checkout, across runs**, while a verdict is journalled into **this run's**
directory. `decisions.jsonl` holds this run's supplied fan-out records and parsed answers,
not every review on the branch. Earlier findings remain in the directories those
runs declared and may be unavailable here.

Write the diagnosis from what you can actually read — the round count, plus this run's
records where there are any — and say which of the rounds that leaves unaccounted for
rather than reconstructing them from memory. `pr-ship` is told to journal each verdict
that parsed, and like every gate here that is a step in a skill rather than a
mechanism: a round whose session skipped it left no record either.

🔴 **Escalate through the adapter, never by hand-labelling the item.** Every
adapter's `escalate()` counts the escalation into the run state as it marks the
item, which is what makes "two in a row" a condition the next selection can
check rather than one you have to remember across a compaction. Adding the
label yourself marks the item and counts nothing — and the run then grinds past
the wall this rule exists to stop it at. (`plan-md` still returns `ok: false`,
because a flat list has no per-item state to mark; the count is recorded all the
same, and moving the item to the Operator queue is still yours.)

**Run-scoped — the run itself is broken, and it ends.** A runtime regression, two
escalations in a row, a systemic wall, a queue-data anomaly: open an escalation
issue with the diagnosis and links, notify the owner if the harness can, and write
the journal entry. In continuous mode the notification matters more than it does
in a bounded run — nobody is watching, so a silent stop is indistinguishable from
a run still working.

## 6a. Continuation notes — durable evidence for a second controller

Exactly four workflow-level stops get a **continuation note**, composed (and,
with `--post`, published) through `.claude/scripts/continuation.mjs`: an
**escalation** (§6), an owner/external **blocker**, an intentional **pause**
or handoff, and a session **terminated** while a claimed item remains
unfinished. The note is durable, shared evidence — the tracker item, the PR,
the branch, the claim — so a second controller or machine can resume or
revalidate the item without depending on this session's own run journal or
Memory, neither of which the next controller can read:

```sh
node .claude/scripts/continuation.mjs --ticket <id> \
  --stop escalation|blocker|pause|terminated \
  [--pr <n>] [--diagnosis "<text>"] [--remaining "<text>"] [--post]
```

It is deliberately **not** invoked on every ordinary Claude Stop, a subagent
stop, or a review round — those are technical checkpoints internal to this
session, not one of the four workflow-level stops above, and running it on
each one would turn a rare, durable note into routine noise nobody reads.

When a required check was run through `.claude/scripts/check-run.mjs` (§3 of
`pr-ship`) and its latest record for a name is a failure, the composed note
automatically carries a `failed-check: <name> exit <code>; tests: <id1>,
<id2>…` line — the failing test identity, not just this session's memory of
it. A check that never exited on its own reads differently in that same
position: `timed out` when `--timeout` killed it, or `killed by <SIGNAL>`
when a signal ended it without a timeout.

A session that resumes a claimed item — after a compaction, on another
machine, or from a continuation note — reads the decisions earlier runs
already made for it before doing anything else, with
`node .claude/scripts/delegated-decision.mjs list --ticket <id> --json` on
that item's branch. A recorded decision is applied as already made, never
re-asked; no record means the decision is still open, and it goes through
§6.0 again under this run's own authority. Nothing here invents a decision
an earlier run did not record — the generator's
`test/template/delegated-decision.test.ts` (absent in a generated rig) ›
"a FRESH run directory (a different controller session) still reads the made
decision".

A session resuming from a continuation note checks out the note's `branch:`
line by its own name — `git checkout <branch>` (no `-b`, no rename). When
exactly one remote carries that branch, git creates a local branch of the
same name tracking it; do this even when the branch does not exist locally
yet, and do not track it under a new local name. This is not a style preference:
`duplicate-work.mjs`'s own-work exclusion is exact-string, so only checking
out the branch under its own name lets it recognise the resumed branch (and
its open PR) as this session's own work rather than reporting it as a
duplicate — see that script's own Limits for why a rename or a differently
named tracking branch does not qualify.

Each of the other three kinds has its own concrete moment, separate from the
summary above.

Run it with `--stop blocker` at the moment a queue item stops on an owner or
external dependency this session cannot resolve itself — the hold §3 calls a
blocker on the "nothing selectable" ending. Comment what is blocking the item
first, then publish the note — `node .claude/scripts/continuation.mjs
--ticket <id> --stop blocker --diagnosis "<what is blocked>" --remaining
"<what unblocks it>" --post` — so the block itself is durable evidence, not
only this session's memory of it.

Run it with `--stop pause` immediately before ending a session that
deliberately pauses or hands off mid-item to another controller — an
owner-requested pause or a planned handoff, never a routine stop condition
from §3. `node .claude/scripts/continuation.mjs --ticket <id> --stop pause
--remaining "<what is left>" --post` is the last thing that session does for
the item before it ends.

Run it with `--stop terminated` immediately before ending a session that
still holds a claimed, unfinished item — the compaction/staleness stop
`autonomy.md` describes, or any other end that leaves an item claimed with no
pause or blocker note already covering it. `node .claude/scripts/continuation.mjs
--ticket <id> --stop terminated --diagnosis "<what was tried>" --remaining
"<what is left>" --post` runs before that session's last line.

## 7. The journal, and closing the loop

Write a checkpoint entry **every few completed items and at every stop**, not only
at the end: a run that dies unexpectedly must not take its history with it. The
entry goes at the TOP of `journal/YYYY-MM.md` — this month's file, newest-on-top
— and the field list is in `journal/README.md` next to it.

**Behind that entry there is a machine trace, and it is a different artifact.**
`.claude/scripts/run-journal.mjs` writes gate verdicts to `decisions.jsonl` and
everything else to `events.jsonl`, both append-only, inside the run directory
declared in §1. Five things about it are worth knowing before relying on it:

- **The run declares the directory; nothing invents one.** With `RIG_RUN_DIR`
  unset, every call site stays silent — the *trace* is opt-in, and a run that
  never declared one has no journal rather than a journal in a guessed place.
  🔴 **The stop conditions in the same directory are not opt-in** (§1): an
  undeclared run also stops counting escalations, and that half is silent too.
  Read "opt-in" as describing this file, never the declaration.
- **It answers *what the run decided and on what basis*, never *was that
  right*.** It replaces neither the month file above nor `PLAN.md`; it is the
  evidence a reader checks those against. It is also **oldest-first**, where the
  month file is newest-on-top — reading one as the other is how a reader
  concludes a run did nothing.
- **A record after the run-end marker is refused, and a broken sequence is
  refused on both write and read.** The order is asserted rather than described,
  so a stale record cannot read as the current one — which is the whole failure a
  journal exists to prevent.
- ⚠ **The trace can stop before the run does, and the two failures part ways
  here.** After a durable claim exists, a journal that can no longer accept
  records — a sequence already broken, a file that will not parse, a run already
  marked ended — is a lost trace, **not** by itself a reason to withhold work the
  queue can still hand out: the selection prints, stderr carries a `run journal:`
  line, and the claim still decides drift. Before the first claim, the boundary
  is stricter: an unreadable current or bounded sibling journal means SELECT
  cannot prove first sight, so an absent claim is `UNVERIFIABLE` and exits 2.
  The refusals are the ones where nothing has happened yet and a second fixes
  it, and there are **four**: the declaration is empty, its directory does not
  exist, the path is not a directory, or the journal module is missing. Each
  exits 1 with nothing on stdout.
- 🔴 A `run journal:` line on stderr is **not** the queue failing. That one is
  `queue: queue-unreadable` on stdout (§0) and it ends the run; this one does
  not.

**The marker is written by the stop, and the stop is a step in this skill.** A
journal whose end nobody writes leaves every run reading as still-running, which
is exactly the ambiguity the marker exists to remove.

🔴 **At a stop — never at a checkpoint — and after the proposals below, not
before them.** The marker closes the journal to further records, so a run that
writes it mid-way keeps working while every later record is refused: a trace
truncated quietly, which is worse than one that stops loudly. It is the last
thing the run does, in document order and in wall-clock order both:

```bash
node --input-type=module -e '
  const { endRun } = await import("./.claude/scripts/run-journal.mjs");
  console.log(endRun({
    runDir: process.env.RIG_RUN_DIR,
    stop:   "<the stop condition from §3: queue-empty | budget | kill-switch | …>",
    now:    new Date().toISOString(),
  }));
'
```

If no run directory was declared, there is nothing to close and this step is
skipped — say so in the journal entry rather than leaving the reader to guess
which of the two happened.

**And turn the unattended flag off** — it outlives the run otherwise, and the
next attended session would find its rulebook edits refused in the name of an
item nobody is working:

```bash
node .claude/scripts/unattended-flag.mjs off --root "$PWD"
```

If that command reports a legacy machine-wide flag, it deliberately leaves a
foreign pre-upgrade authorization in place and the checkout stays fail-closed.
Inspect the exact reported record and confirm that no pre-upgrade run still uses
it, then remove only that record with
`node .claude/scripts/unattended-flag.mjs off --legacy --path <reported-path>`.
Run scoped `off --root "$PWD"` again to surface the next record, and repeat the
inspection one at a time; do not record the flag as off until the scoped command
succeeds.

At every **stop** — not at a checkpoint — turn the run's findings into **at most
three** improvement proposals. **The cap is the mechanism, not a budget:** an
unbounded improvement list is another diary, and three forces a choice. Each names
four things, and a proposal missing any of them is not ready to file:

1. the finding it came from, cited as the journal line it appears on;
2. the part to change — a skill, an agent spec, a hook, a rule file, `AGENTS.md`,
   `CLAUDE.md`, the CI workflow;
3. the change, concretely enough to diff;
4. how the next run would prove it worked — the observation that would differ.

Filing is the adapter's `proposeTriage`, reached through the one root-safe entry
point `.claude/scripts/queue/propose.mjs` — never a relative `import()` typed by
hand, which breaks the moment the session is standing in a subdirectory
(`ERR_MODULE_NOT_FOUND` from the import, then an `ENOENT` from a cwd-relative
`PLAN.md` that is not there). The CLI (`index.mjs`) still deliberately does
**not** expose this — it never writes to the QUEUE (`next`, `list`, `hygiene`
only), so that no accidental invocation can change what the next run is
handed. `propose.mjs` resolves its config from its own location, exactly as
`index.mjs` does, so the proposal lands in the project's real PLAN.md (or
tracker) and the active board's own options travel with it rather than being
typed by hand. Write the proposal to a file under the run directory, then run
the script:

```bash
node --input-type=module -e '
  const fs = await import("node:fs/promises");
  await fs.writeFile(
    `${process.env.RIG_RUN_DIR}/proposal.json`,
    JSON.stringify({
      finding: "<the journal line it came from>",
      part:    "<skill | agent | hook | rule | AGENTS.md | CLAUDE.md | workflow>",
      change:  "<concretely enough to diff>",
      proof:   "<the observation that would differ next run>",
      // a pair: what the probe touched, and what is concluded from it. The
      // mechanism accepts a proposal without them; this procedure does not.
      measured: "<the paths the probe actually exercised>",
      inferred: "<the conclusion, citing only surfaces named in measured>",
    }),
  );
'
# Root-anchored so the same command works whether the session is standing
# at the repo root or in a subdirectory. Pinned in the generator's
# test/template/loop-report-file.test.ts (absent in a generated rig) ›
# "files when the documented command line runs, unmodified, from a project
# subdirectory".
node "$(git rev-parse --show-toplevel)/.claude/scripts/queue/propose.mjs" --file "$RIG_RUN_DIR/proposal.json"
```

The result prints as one JSON line on stdout, and — because `RIG_RUN_DIR` is
declared — the same result is also recorded as a `proposal` event in the run
journal, so a failed filing is journalled as a failure instead of silently
going nowhere. Pinned in the generator's `test/template/queue-propose.test.ts`
(absent in a generated rig) › "files a proposal with a multiline finding from
a project subdirectory, into the project-root PLAN.md" and › "journals a
proposal event with ok: true on a successful filing under RIG_RUN_DIR".

A proposal missing any of the four parts is refused rather than filed half-formed.

**A finding can say what it measured and what it inferred, as two paired fields.**
A proposal whose premise was never true had no check at filing, only at take-up
— one such proposal was filed, promoted and claimed before its platform
conclusion was traced to a probe that had touched one hook. So `measured` and `inferred`
are separate, and `validateProposal` refuses an `inferred` that cites a path
`measured` does not, naming both fields and the path; one field without the
other is refused too, and neither files as before. The surface is a cited path
(`citedPathsOf`), so a conclusion that names no path passes this check — it
catches the path-shaped overreach and nothing subtler.

⚠ **The pair is how a proposal opts into the check, and a proposal filed without
it is not checked at all** — `validateProposal` keeps the four-part contract, so
that shape with neither field still files as it always did. That is the
stated limit, not an oversight: making the fields mandatory would refuse every
proposal the three adapters already file, and the loop is the author this rule
is for. So **every proposal this loop files carries both fields** — the snippet
above supplies them, and a stop that cannot say what it measured has nothing
to propose. A reviewer reading a filed proposal without the pair reads a
proposal that skipped this procedure. Pinned in the generator's
`test/template/queue.test.ts` — absent in a generated rig — › "refuses a
proposal whose inference names a surface its measurement did not touch", ›
"files a proposal whose inference stays inside what it measured", › "refuses one
of the two fields without the other" and › "a proposal with neither field files
as today".

**The filed item also records the commit it was measured against** — an `asOf:`
line, HEAD of this checkout unless the call passes its own `asOf` (`null` files
without one). It is there for `hygiene`, which lists the proposals on file and
reports one whose cited paths changed since its `asOf` as
`proposal-possibly-overtaken`, one with no `asOf` as `proposal-asof-missing`, and
one git cannot diff from as `proposal-asof-unanswerable` — never as clean. Two
proposals in a row once escalated `PREMISE FALSE` because the merge that
falsified each landed after it was filed, and selection hands out the oldest
first. The behaviour is pinned in the generator's
`test/template/proposal-asof.test.ts` — absent in a generated rig — ›
"names the overtaken one, the unanswerable one, and stays silent on the current one".

**All three adapters write it themselves** — `jira` and `github-issues` create a
`triage`-labelled issue, `plan-md` appends a bullet to the **Operator queue**, and
each increments an existing proposal carrying the same fingerprint rather than
filing a second. `ok: true` means it is filed: there is no "I noted it in the
summary" version of filing.

`ok: false` is the one case that still needs you, and it is a structural fault
rather than a step in the procedure: `plan-md` returns it when the plan file has
no `## Operator queue` heading, because a proposal then has nowhere to land that
the selection query cannot reach. Add the heading — never the Agent queue.

`jira` still requires `options.project`, and still throws rather than filing
without it — loudly, so nothing is lost — and there is no
second argument left to hand-copy.

🔴 **The loop proposes; the owner patches.** Self-applying a change to its own
rulebook is how an unattended run drifts irreversibly, and it collides head-on
with the rule that the agent authors no work for itself.

🔴 **Proposals land in `triage`, never in the queue the loop selects from.** A
triage item is unselectable twice over — no ready marker, and `triage` is excluded
outright. **Deduplicate by fingerprint:** twenty "queue empty" stops must produce
one proposal with a count of twenty, not twenty proposals. **A stop with nothing
worth proposing files nothing** — zero is a legitimate number, and padding to
three poisons the only channel by which this project learns.

## 8. What the loop does NOT do

| Does not | Why |
| --- | --- |
| **Create its own work items** | The queue is human-filled. Self-authored work drifts scope, and unattended it drifts unwatched |
| **Re-aim an item whose premise turned out false** | Same rule wearing a disguise: an item silently rewritten into "what it should have said" is a work item the agent authored. Escalate it (§6) |
| Take items needing a human decision | It cannot unblock itself; those wait in the Operator queue |
| Take a `trigger-human` item | It would build for scale that does not exist |
| Take two mechanism-touching elevated items back to back | One unreviewed schema/permissions change is recoverable; a chain overnight is not (a prose-only elevated close clears it) |
| Merge past a blocking reviewer verdict | The reviewer gate is what replaced the human merge |
| Trust a `blocked` label over the links | The label is a snapshot; the links are the dependency |
| "Improve" on a queue that hands out nothing | Whether it stopped as empty or as held back, a run with no item is at its end, not at an invitation |
| Start new work on an unhealthy runtime | The regression compounds into everything above it |
| Act on the "Never" tier | A hard stop, enforced by hooks |

## 9. State updates bracket the task, they are not a follow-up

- **Opening:** claim the item **before the first file is edited** — the same turn
  that creates the branch or worktree. Not when the PR opens. An item being worked
  while it still reads as available is invisible to the human and re-selectable by
  the very next query. Before that claim, run
  `node .claude/scripts/duplicate-work.mjs --ticket <item-id>` — but only when the
  queue's item ids are stable tracker keys (`jira`, `github-issues`). Under
  `plan-md` an item's id is a list position, not a key another controller could
  cite back, so the check is not run there — say so rather than running it
  against a position number.

  That controller preclaim command remains required; it does not replace the
  runtime admission in `jira` and `github-issues`. Before either adapter's
  first tracker mutation, that gate requires a declared run in this checkout,
  a live native `SELECT` for this ticket (`BASELINE_CREATED` or `CURRENT`), and
  an armed unattended scope — when one exists — for the same ticket and run.
  It runs native duplicate-work itself and requires a fresh durable clean
  receipt, then rechecks current selection authority, unresolved native
  detections, the unattended scope, and the still-present valid selected
  baseline. Otherwise it fails closed as `claim-unverifiable`.
  Native-check failures retain `admission: "unverifiable"`: a verified
  unavailable native source reports only `native-source-unavailable` and the
  known `branch`/`pr` sources; invocation and protocol failures report
  `native-invocation-failed` or `native-protocol-invalid`. These diagnose a
  refusal only: they do not authorize a claim, whose success still needs the
  fresh durable receipt.
  Pinned in `test/template/claim-admission.test.ts` (absent in a generated
  rig) › "refuses a new Jira claim before its first transition when RIG_RUN_DIR
  is undeclared", › "refuses a Jira claim before its first transition when the
  scoped run has no native SELECT admission", › "refuses a Jira claim when its
  selected run differs from this checkout’s armed unattended run", › "permits
  the first Jira transition only after native duplicate-work evidence is
  persisted for a native SELECT", › "refuses an older Jira ticket after a later
  native SELECT made another ticket current", › "refuses a Jira claim while an
  earlier changed SELECT has no typed resolution", › "refuses a Jira claim when
  native duplicate-work sees an unresolved changed SELECT during its PR read",
  › "refuses a Jira claim when its armed unattended item changes during the
  native duplicate-work read", › "refuses a Jira claim when its selected
  baseline disappears during the native duplicate-work read", › "binds created
  and commentary-tolerant current SELECTs to the original stored baseline
  object", › "refuses a Jira claim when a tracked selected baseline scope
  value changes after SELECT", › "refuses a Jira claim from an enclosing
  checkout when a nested worktree selected the same ticket", and › "refuses
  a Jira claim from an enclosing checkout when caller Git configuration names
  that checkout as the worktree"; GitHub's matching gate is pinned by
  `test/template/queue-claim-verified.test.ts` (absent in a generated rig) ›
  "refuses a GitHub claim without native SELECT admission before adding the
  in-progress label" and › "permits a GitHub claim after a native SELECT
  admission and clean duplicate-work check".
  The closed native diagnoses are pinned in
  `test/template/claim-admission-diagnosis.test.ts` (absent in a generated rig)
  › "reports an allowlisted unavailable PR source after native duplicate-work
  exits 3 without reflecting child stderr" and › "reports sorted branch and PR
  sources when both native duplicate-work sources are unavailable", and in
  `test/template/claim-admission-protocol.test.ts` (absent in a generated rig)
  › "refuses an exit-1 native duplicate-work invocation with a closed diagnostic
  and no tracker write" and › "refuses an exit-3 native response whose stdout
  is truncated JSON as a protocol failure".

  **Any exit other than 0 is not clean.** Only exit 0 clears the claim:
  - exit 2 (another branch or open PR already carries this id) — do not claim;
    re-read the item and the other branch/PR, then either take the item over
    through the tracker, or escalate it through the adapter so selection stops
    offering it. On the escalate path only, also delete the uncommitted SELECT
    baseline `next` wrote for this turn — it named an item you are not
    claiming there; on the take-over path the baseline still names the item
    you are about to claim, so it stays;
  - exit 1 or 3 (usage refusal, or a source could not be checked) — fix the
    cause first; do not claim on an exit the check itself calls not-clean.

  Journal whichever branch fired. Pinned in the generator's
  `test/template/duplicate-work.test.ts` (absent in a generated rig)
  › "exit 2, verdict duplicate-work — another branch on origin carries the id"
  and › "exit 3, verdict unverifiable — gh is missing/failing on a GitHub origin, never reported as clean".

  `claimed: false` is not proof that no remote mutation occurred: an adapter can
  refuse after its write when it cannot read back an acknowledgement. Never
  blindly retry a claim or erase a valid baseline, `workflowClaim`, or versioned
  history on that result. Jira still pre-reads and verifies its transition; GitHub
  does the same only across distinct accounts — under the SAME account, two
  controllers can both read back as verified, a documented limitation rather
  than exclusivity. A `plan-md` claim verifies nothing: it remains a no-op instruction. Pinned in
  `test/template/queue-claim-verified.test.ts` (absent in a generated rig) ›
  "resolves as claim-unverifiable, never rejects, when a read-back request fails
  after the POST" and › "the documented same-account limit: two same-account
  controllers can both come back claimed:true (not a claim of exclusivity)" and
  › "names Jira, scopes GitHub to distinct accounts, and says a plan-md claim
  verifies nothing".

  Remove the SELECT baseline only for a **proven prewrite refusal**: it must be
  this turn's uncommitted baseline and there must be no acknowledgement or other
  indication that a tracker write could have landed. Then select again; a later
  SELECT of the same item in this run is refused rather than re-baselined. If a
  write is uncertain, preserve the record and escalate through §6 instead.
  Pinned in the generator's `test/template/content-blind-revalidation.test.ts`
  (absent in a generated rig) › "refuses to recreate a deleted untracked
  baseline with a %s".

  🔴 **The same reassignment gate runs again at claim time, before any
  mutating request.** Selection already checked the tracker's assignee; a
  human can still reassign the item in the window between selection and
  claim(), and both adapters re-check it there — the Jira adapter folds the
  recheck into the SAME pre-read that already reads status and `updated`,
  while the GitHub adapter reads assignees on a SECOND, deliberately separate
  call. Call `claim()` the way the take-up step above does, with no
  `currentActor` key at all: an OMITTED option resolves this run's own
  tracker identity itself, through the same `currentActor()` function
  selection already called — passing one resolved earlier would just be a
  second resolution of the same fact, which is exactly what leaving the key
  out avoids. An EXPLICIT `currentActor: null` is a different thing
  entirely — "known unknown" — and still refuses fail closed on an assigned
  item. Pinned in `test/template/queue-assignee.test.ts` (absent in a
  generated rig) › "refuses as claim-stale, with zero transition POSTs, when
  the pre-read shows it now assigned to another actor" and › "refuses as
  claim-stale, with zero label-edit calls, when the pre-read shows it now
  assigned to another login", › "resolves the actor via /myself, and does not
  refuse on the assignee alone, for a self-assigned item", and › "says the
  actor could not be resolved — a different detail — when the current actor is
  known unknown (explicit null) and the item is assigned".
- **Closing:** for a `github-issues` item, make the PR body or description and
  its squash title or commit use the non-closing reference `Refs #<id>`. Avoid
  `Closes #<id>` and `Fixes #<id>`: the issue must remain open through
  `BEFORE_CLOSE`, after which the adapter performs the verified close below.
  First ask whether the item is still the item you took up — a
  late comment or a status somebody else moved is not published as `Done`
  underneath it:

  ```bash
  node .claude/scripts/revalidate.mjs --point BEFORE_CLOSE --ticket <item-id> \
    --merge-commit "$(gh pr view <pr> --json mergeCommit -q .mergeCommit.oid)"
  ```

  `--merge-commit` names the exact SHA the tracker's own PR metadata records as
  THIS item's merge commit — one piece of evidence among several that let a
  `targetSha` move which is nothing but that merge read as `CURRENT` instead
  of `claim:scope` drift. Resolve it from the PR just merged, by name, never by
  reading `git log` text, and only after the merge has landed and been
  fetched. Omitting it (the item has not merged yet, or an older loop that
  predates this flag) leaves any target movement holding exactly as it did
  before this flag existed — it is purely additive to that default. Naming the
  SHA is necessary but never sufficient: the exemption also requires the
  target to have advanced by EXACTLY ONE commit — a genuine squash merge; a
  merge commit or any multi-commit range still holds
  (`test/template/revalidate.test.ts` (absent in a generated rig) › "a foreign
  commit plus the real merge in the same range, --merge-commit correctly
  naming the real one") — and it binds to THIS checkout: the named commit's
  tree must equal `HEAD`'s tree here, and `HEAD` must still be the pre-merge
  checkout, not one already fast-forwarded onto the merge
  (`test/template/revalidate.test.ts` (absent in a generated rig) › "a single
  FOREIGN commit named as --merge-commit does not exempt it — reproduces the
  gate-hold attack and proves it now holds" and › "HEAD already at the merge
  commit is vacuous, and still holds (a fast-forwarded checkout must not
  self-satisfy the exemption)"). That binding stops a lazy or mistaken flag,
  not an adversary who controls this run's own checkout — see
  `isOwnMergeAdvance` in `claim-records.mjs` for the exact limit.

  It compares the tracked claim's `scope` and `commentary` fingerprint sets;
  commentary becomes hold-authoritative only here. Marker/take-up movement is
  retained in evidence but cannot decide drift. A missing claim is
  `UNVERIFIABLE` and stops the close. The adapter's expected claimed state is
  part of the same `claim:scope` comparison rather than a second state-drift
  decision. The check journals one `revalidation` event at `point:
  BEFORE_CLOSE` and lists the item's dependants with each
  one's state re-read for the write-back below — pinned in the generator's
  `test/template/revalidate.test.ts` (absent in a generated rig) › "appends
  exactly one BEFORE_CLOSE revalidation event after the BEFORE_PR one, and does
  not end the run", › "runs the BEFORE_CLOSE revalidation before the close call
  and reads a hold as a stop" and › "re-reads each dependant's state, and names
  one the tracker no longer offers". A
  comment added to the item after the claim — your own progress notes posted
  through the adapter's `comment()` included — makes this point hold on
  `claim:commentary` (`test/template/content-blind-revalidation.test.ts`
  (absent in a generated rig) › "holds at BEFORE_CLOSE with claim:commentary after the run’s own comment() write — the adapter does not re-baseline the claim"). A
  hold (exit 2) stops the close: re-read the item, record the outcome with
  `node .claude/scripts/revalidate.mjs outcome --point BEFORE_CLOSE --ticket
  <item-id> --action-changed <true | false> --note '…'`, and close only if the
  re-read leaves the action standing. Then call the
  adapter's `close(ticket, { prUrl, transitionId })` with the merged PR linked,
  immediately after the post-merge verdict — not in a cleanup pass — and read
  its answer: only `transitioned` set to `true` says the close landed, because every adapter reads the item back after
  the transition — `jira` the status category after the POST, `github-issues`
  `gh issue view --json state`, `plan-md` the line being there and then gone
  (the generator's `test/template/close-transitioned.test.ts` (absent in a generated rig) › "GETs the issue
  status after the transition POST and reports transitioned: true when the
  category is done", › "runs `issue view <id> --json state` after `issue close`
  and reports transitioned: true on CLOSED", › "reports transitioned: true once
  the item's line is gone"). A close whose result says `transitioned: false` is
  unconfirmed: report it, and leave the item as the adapter left it — `jira` its
  status, `github-issues` its `in-progress` label, which comes off only after a
  read-back that says CLOSED (› "leaves the in-progress label on an issue whose
  close did not land"). For PLAN.md, a failed confirmation can follow a write;
  see `test/template/close-plan-verified.test.ts` (absent in a generated rig)
  › "returns a typed failed close when its post-write readback is %s" (the `stale` and `throws` cases).
  Reconcile the observed state before another close attempt. A confirmed close
  can return `ok: false`, `transitioned: true` and a typed `reason` when its
  later comment or label cleanup fails; see `test/template/close-transitioned.test.ts`
  (absent in a generated rig) › "reports a confirmed Done transition as a typed partial failure when its later closing comment is rejected"
  and › "reports a confirmed CLOSED state as a typed partial failure when in-progress label cleanup fails".
  The tier below is recorded only for a close that transitioned; a close that did
  not is not the "something landed" the escalation streak resets on. **Record
  the tier in the same step**, because the next selection rations on it:

  ```bash
  node --input-type=module -e '
    const { recordCompletedTier } = await import("./.claude/scripts/queue/state.mjs");
    const { withoutGitLocation } = await import("./.claude/scripts/git-env.mjs");
    const { execFileSync } = await import("node:child_process");
    const merge = "<merge-sha>";
    // The merge commit against its first parent: what the PR actually added.
    const changedFiles = execFileSync(
      "git", ["diff", "--name-only", "-z", `${merge}^1`, merge],
      { encoding: "utf8", env: withoutGitLocation() },
    ).split("\0").filter(Boolean);
    console.log(recordCompletedTier({
      changedFiles,
      projectRoot: process.cwd(),
      runDir: process.env.RIG_RUN_DIR,
    }));
  '
  ```

  Five details in that command are load-bearing — copy it, do not re-derive it:

  - **`runDir`**, or the escalation streak (§3) never resets;
  - **`<merge-sha>^1 <merge-sha>`**, never `origin/<default>...<merge-sha>`;
  - **`-z`, and split on `\0`**, or a quoted path records the wrong tier;
  - **`execFileSync` with an argument array**, never a shell string;
  - **`env: withoutGitLocation()`**, or under a git hook it diffs another repo.

  🔴 One of them — `-z` — fails **silently and permissively**: it records
  `normal` for an elevated change rather than refusing. The wrong diff form
  refuses loudly, and omitting `runDir` fails quietly toward a stop nobody can
  clear. Which fails which way, measured rather than assumed, is in
  `docs/decisions/closing-a-task.md`.

  🔴 **The tier comes from the diff, never from the item's marker.** The marker
  is a pre-filter (§2); `autonomy.md` decides the tier by what the change
  *touches*, and rationing on the marker would mean one written a tier low
  silently buys a second elevated item in a row. A marker that disagrees with
  the paths is queue hygiene to report, not the value to ration on.

  It **refuses** rather than guessing when the file list is empty or missing:
  an absence is not a normal-tier change, and the permissive answer written
  confidently is exactly how this seam went unnoticed in the first place. If it
  refuses, find the file list — do not pass one to make it quiet.
- **Write-back:** with the close, record what it **unblocked** — the items that
  were waiting on this one, by name. It is the journal's `unblocked` field, and
  it is **required, not a step for when it applies**: an absent line and an
  unpaid debt are the same observation from outside, so the empty case has to
  be written to mean anything. Which empty case matters — "nothing was waiting"
  is an answer, "this queue has no dependency links" is the absence of one
  (§0), and a queue that cannot be asked must never be reported as asked.

  🔴 It is a **report, not an edit to those items.** Blocked state is
  re-resolved from the blocker itself on every selection (§2), so nothing is
  stuck waiting to be corrected — and a label fixed by hand is evidence
  destroyed, which §2 forbids by name. What the write-back buys is the thing no
  query can answer: whether anyone **looked**. Where the close changed a fact
  rather than a state — an Operator-queue item it settles — the paragraph
  closing this section applies instead, and that edit lands in the same PR.

Between the opening and the close the item keeps absorbing what happens **as it happens** —
a decision, a deviation, a defect found in passing, a tier discovered mid-work. A
run that dies mid-task leaves its whole trail on the item; a run that batches its
comments to the end leaves nothing.

If the task changed a **fact** in `PLAN.md` — a state row, a standing decision, an
Operator-queue item it unblocked — that edit lands **in the same PR that changed
the fact**, never a docs-only follow-up.
