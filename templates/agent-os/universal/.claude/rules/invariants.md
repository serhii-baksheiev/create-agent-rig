# Invariants — the pattern this project enforces with

Most of the rules in `.claude/rules/` are prose: they work because they are read.
A handful are different — they are the ones where being followed *most of the
time* is not good enough, because the violation is cheap to write, hard to see in
review, and expensive to undo.

Those get the pattern below. It is the reusable part of this whole layer, and the
`new-invariant` skill walks you through applying it.

## The pattern: three parts, and all three are required

1. **A stated invariant** — one sentence, in a rule file, in the form "X never
   happens in Y". Written where a reader looking for it would look.
2. **A mechanical check that blocks the violation** — a `PreToolUse` hook in
   `.claude/hooks/`, wired in `.claude/settings.json`, that refuses the edit.
3. **A test for the check** — proving it blocks the violation *and* allows the
   compliant form.

**Two of the three is decoration.**

- A rule with no check is a wish. It will be followed until the day it is
  inconvenient, and that day will not be noticed.
- A check with no test is a guess. A guard that has quietly stopped matching is
  worse than no guard, because everyone believes they are covered.
- A check with no stated rule is a booby trap. Someone will hit it, not
  understand it, and route around it — reasonably, because nothing told them why.

## What makes an invariant hookable

A hook sees **one edit at a time**, as text, before it lands. So the invariant has
to be decidable from that much:

| Good fit | Poor fit |
| --- | --- |
| "no clock, randomness or I/O in this directory" | "this function is too complex" |
| "this layer never imports that layer" | "the naming is inconsistent" |
| "this flag is never passed to that command" | "this needs a migration plan" |
| "secrets never appear in a config file" | "the abstraction is wrong here" |

The test is mechanical: could you decide it by reading the diff fragment alone,
in milliseconds, with no network and no whole-repo scan? If not, it is a review
concern (`code-reviewer`), a lint rule, or a type — **not everything worth
insisting on belongs in a hook**, and stuffing judgement into one produces a guard
that fires on honest work.

**One invariant per hook.** Two invariants in one file is how a guard becomes
unreadable, then unmaintained, then untrusted.

## What the enforcement actually is — stated exactly

A `PreToolUse` hook is a **best-effort text scan of one edit fragment before it
lands**. Two consequences, both worth knowing before you rely on it:

- An `Edit` shows the hook its *new text*, not the resulting file. A violation
  assembled across two edits, or already present in a file being edited
  elsewhere, is not seen.
- A determined evasion — an obfuscated string, a generated file, a shell
  redirect — slips it. The guard targets **drift**, not an adversary.

That is enough, because it stops the normal path cold and the layers behind it
(`code-reviewer`, the test suite, CI) catch the rest. But a rulebook that sells
enforcement has to describe its enforcement precisely, or the first surprise
costs it all its credibility.

**Fail closed on a match, fail open on an error.** If the hook itself throws, or
is handed a payload it cannot even tell apart from noise, it must allow the edit.
A crashed guard that blocks everything gets deleted within the hour.

**An explicitly required integration is an availability exception.** The
Probity relay denies an eligible edit when a selected `required: true` control
cannot start or complete within its execution bounds. It preserves a successful
empty upstream answer as allow. See `test/template/probity-gate.test.ts` (generator
evidence, absent in a generated rig) › "blocks when a selected required Probity
launcher emits an asynchronous spawn error", › "blocks a selected required
Probity launcher timeout without relaying its partial answer and kills it", and
› "keeps a completed empty response from a selected required Probity launcher
as an upstream allow". Optional availability handling and unreadable-declaration
handling are pinned separately in that file's "probity-gate: selected Probity
availability" describe block.

**A second, fail-closed availability exception: the OpenCode `rig-guard`
plugin.** It refuses a tool call when a guard it runs cannot be
started, times out, exits with any code other than 0 or 2, or prints a
decision it cannot read — taken for the same reason Probity's exception is
taken: the record of a judged call is what the attempt is trusted on, so an
unavailable guard has to read as a refusal, never as silence that an
unattended attempt would count as allow. A guard that never reads its own
stdin — the write fails, asynchronously, as an `error` event rather than a
synchronous throw — refuses the same way, and that failure never reaches the
host process as an uncaught exception, including one arriving after the
call's own promise has already settled. See
`test/template/runner-opencode-guard-interpreter.test.ts` (absent in a
generated rig) › "refuses the call as a spawn failure when PATH holds no
node binary" for the cannot-be-started case.
`test/template/runner-opencode-guard-verdict.test.ts` (absent in a generated
rig) › "refuses any exit code other than 0 or 2", › "refuses a guard that
never exits, once its own bounded timeout elapses, and leaves no child
behind", › "refuses a printed ask decision — there is nobody to ask in a
headless session", and › "refuses stdout the plugin cannot read, even on
exit 0";
`test/template/runner-opencode-guard-wiring.test.ts` (absent in a generated
rig) › "refuses, with no uncaughtException in this process, a guard that
exits immediately without ever reading stdin" and › "refuses, with no
uncaughtException in this process, after the timeout kills a guard that
never read stdin"; and
`test/template/runner-opencode-guard-attestation.test.ts` (absent in a
generated rig) › "refuses the call when its own call record cannot be
written, even though every guard allowed it".

These two exceptions change no other guard's error handling.

**Refusing to inspect is a third outcome, not a match and not an error** — and it
has two members, which the first version of this rule collapsed into one.

- **A bound was crossed.** The payload is readable and inspecting it safely would
  cost more than the guard is allowed to spend. It blocks, names the limit, and
  tells the caller to split the change and retry — which is advice they can act
  on, because a smaller edit really does fit.
- **The container is unreadable.** The guard can see *what* it was handed and
  cannot read it: an `apply_patch` command that is neither a string nor a list of
  strings, a `tool_input` that is not an object at all. It blocks, names the
  shape it expected, and tells the caller to resend in that shape. It must **not**
  say "split and retry": nothing about splitting changes a container, and a
  remedy the caller cannot act on turns a refusal into a loop.

🔴 **The line between "unreadable" and "not understood" is whether the guard can
detect it**, and getting it backwards costs a credential either way. A field that
is simply ABSENT is the fail-open case — the guard has nothing to judge, exactly
as it has nothing to judge when a `Write` carries no content. A field that is
PRESENT in a shape the guard does not accept is the refusal case: it was handed
something, it could tell that it could not read it, and reporting that is the
one thing it is for. This distinction was written after a guard reported out
loud that it had not looked and returned the value meaning "there was nothing to
look at" — the edit landed, with a credential in it.

**The remedy belongs to the refusal, not to the guard that prints it.** Carry it
as a field beside the reason, decided where the reason is decided. Choosing it
by pattern-matching the reason's wording works until somebody rewords the reason,
and then every copy of the guard silently prints the wrong advice.

**A guard that fails open must do provably bounded work — and this is the rule
that cost the most to learn.**

Fail-open is right: a crashed guard must not make the session unusable. But it
means **every line of work the guard does is a potential total bypass**. Any
exception, any timeout, any stack overflow inside it resolves to *allow* — not
for the rule that broke, for **all** of them.

So the test is not "is it fast enough on realistic input" but **"can any input
make it do unbounded work at all"**. In practice:

- no recursion over input, or an explicit total budget rather than a per-step one;
- no `spread` of an array whose length is unbounded by input — cap it first,
  then spread;
- one forward pass; no rescanning, no loop that re-copies the whole string;
- when a bound is hit, fail **closed** or keep the input intact — never silently
  drop part of it, which is how one past bypass hid whole commands from the
  guard while it reported that it had looked.

And the corollary that follows from all of it: **prefer deleting a rule to adding
one.** Subtraction cannot introduce this class of defect; addition routinely
does.

The three bypasses this rule was paid for — what each one was, and why the
corollary is subtraction rather than more care — are in
`docs/decisions/fail-open-guards.md`.

## State the limits — and test them

Every guard has cases it cannot see. Write them down **in the file**, and then
**test each one**: assert that the limit is documented, and that the command
really does still pass.

This is the part most easily skipped, and skipping it has a specific
consequence. A limits comment is the guard's own claim about how far it can be
trusted; nothing checks prose, so it drifts — either into overstatement (readers
rely on cover that is not there) or into staleness (limits listed that were
fixed long ago, understating the guard). Both have happened here, in the same
file, within one review cycle.

**Require direct evidence for normative, security, refusal, limit and cost
assertions about a mechanism.** This includes promises that a check is required,
an unsafe action is blocked, a path is outside protection, or an operation has a
particular bound or measured cost. The assertion must be generated from what it
describes or be a pointer to the test that proves it — the form is
`see guard-invariant.example.test.mjs › "blocks the violation, and the reason names
what to do instead"` — the test's whole name, so one grep lands on it, in a file the
reader has. An unbacked assertion in one of these classes is a
`prose-reviewer` blocker **by rule** (its checklist item 5), which means the finding
is the absence of backing; nobody has to prove the claim wrong first.

Descriptive orientation and design rationale need no per-sentence test pointer:
"the CLI reads review reports" introduces a component; "the CLI refuses every
unattributed report" promises a refusal and needs evidence. "We chose one file
to keep the change small" explains a decision; "this halves review cost" needs
a reproducible measurement. A procedural instruction such as "review every
instance" states an obligation, not proof that anything enforces it. Reviewers
must still check descriptive text for false claims, dead references and
contradictions; this distinction does not excuse incorrect prose or weaken
correctness or security review. Keep project-history measurements in the
project's evidence record, with the command, scope and result a reader can
re-check; do not export unsupported historical figures into generated rules.

Why by rule rather than by discovery: it moves the check earlier. `check-premises`
has a second entry point on the run's own prose, and it returns `UNMEASURED` for a
claim with nothing behind it — before the gate, instead of after a cold reader has
read the whole diff.

Two exits from `UNMEASURED`, and rewording is not one of them: **delete the
sentence, or make it a pointer.** Softening the wording leaves an unbacked claim in
a document agents follow literally, which is the failure this whole section is
about. A pointer also cannot quietly drift, because a renamed test makes it a dead
reference — item 2 of the same checklist.

⚠ **This norm has parts 1 and 3 of the pattern above, and not part 2.** No hook
refuses an unbacked sentence; the check is a skill a session is told to run and the
backstop is a reviewer nothing launches. By this file's own standard that makes it a
rule with a reader behind it rather than a mechanism — stated here so the next
reader does not infer cover that is not there.

Two rules that follow from it:

- **Match a rule's precision to the cost of a false positive.** Where a false
  block is cheap — a kill switch is on, the session is already stopped — be
  deliberately coarse and stop trying to out-parse the input. Where a false block
  interrupts ordinary work, stay narrow and specific. Uniform precision
  everywhere is how a guard ends up simultaneously too loose and too annoying.
- **One mechanism, one implementation.** And one spelling of a fact. If two
  files enforce the same invariant, they will disagree — and the one nobody is
  looking at is the one that is wrong. Export it from a single module and import
  it. The same holds for any mechanically expressible fact two artifacts encode
  — a list, a vocabulary, a set of paths, a lane's reviewer floor: prefer one
  source that the others derive from or are generated from. Where a second copy
  has to stay (prose a reader needs), put a correspondence check between the two
  that goes red in both directions — a copy that gains an entry the source
  lacks, and a source that gains one the copy lacks — and put that check in
  before adding prose or a memory note about keeping them aligned. The shape is
  in the generator's `test/template/correspondence.test.ts` (absent in a
  generated rig): the check itself, ›
  "every point the module knows is named by the loop or pr-ship skill, and vice versa"
  and ›
  "the pr-ship fan-out bullets name exactly the floor of each lane, and only known lanes";
  and the proof that it names the offender, one mutation per side, ›
  "reports a point named in prose that no script knows (mutation: BEFORE_MERGE)",
  › "reports a point the module knows that no prose mentions (mutation: extended POINTS)",
  › "reports a reviewer added to a bullet the floor does not include (mutation: prose)"
  and › "reports a floor widened in the mapping that the prose does not carry (mutation: mapping)".
  What such a check costs is written where the check is, in the header of the
  file that carries it.

## The worked example — and it is one project's answer, not a law

`.claude/hooks/block-no-verify.mjs` is this pattern, filled in:

| Part | Where |
| --- | --- |
| the invariant | `.claude/rules/autonomy.md`, "Never" — pre-commit is never bypassed |
| the check | `.claude/hooks/block-no-verify.mjs` |
| the test | the hook's blocking behaviour, under test |

**Every one of them is an example, not a truth.** Take a rule like
`guard-core-purity` — "the domain core is pure". It is a good rule for a
project shaped with a pure domain core; it is not a law of software, and this
rig ships none of its own — a rig that configures agent harnesses makes no
promise about application architecture. Where a project has no pure core — a
thin CRUD service, a CLI, a data pipeline — the right move is not to borrow one
anyway: write the invariant the project actually has, with its own hook and
its own test. An inherited rule nobody chose is worse than an empty rule file:
the empty one is visibly incomplete, the inherited one is invisibly wrong.

The invariants worth your slots are the ones you can finish this sentence about:
*"the last time this went wrong, it cost us ___."* If you cannot finish it, you
are guessing, and a guessed invariant is the one that will fire on honest work.

## The independent-oracle invariant

A test of a security, ownership or governance mechanism must not derive its expected result from the same production mechanism it checks.
Check it against an independent oracle instead: an alternative
implementation of the check, a mutation proof, or externally observable behaviour.

⚠ **The independent-oracle invariant has parts 1 and 3 of the pattern above, and not part 2.** No hook enforces it: "is this expectation derived from the same production
mechanism" is not decidable from a single diff fragment — it takes reading
both the test and the code path it claims to verify, and judging which one
stands in as the oracle. `code-reviewer` is where it is enforced, as a
checklist item, never a hook — see the generator's
`test/template/correspondence.test.ts` (absent in a generated rig) ›
"the rule states the invariant and code-reviewer.md carries a matching checklist item".

Why this earned its own name: a test that asks production's own logic what the
right answer is cannot detect an under-approximation in that logic. Test and
code are the same computation run twice, agreeing by construction — so the
test passes, the reviewer sees a test that genuinely exercises the code, and
CI is green, while the defect the test was written for goes straight through.

The fix that came out of it is the worked example:
`packages/cli/test/uninstall.test.ts` (absent in a generated rig),
whose `expectImports` re-derives the import edges with a deliberately
duplicated regex rather than importing production's own — its comment says
"deliberately a second copy rather than an import of the private constant" —
so the test can never be satisfied merely by production checking its own
work.

Scope: this applies going forward, to tests of security, ownership and
governance mechanisms. The existing suite is not retrofitted wholesale — an
existing test is corrected only where doing so is cheap and the derivation
is demonstrably vacuous.

## About the hooks you were given

Generator-authored rulebook artifacts — rules, hooks, skills, scripts and agent
specs — arrive with their tests **in the generator that produced this project**,
not in this repository. There is one narrow inherited-snapshot exception: such
an artifact may cite the generator's upstream tests, which are absent locally,
only when the pointer says they are absent and `.claude/.rig-manifest.json`
proves the current artifact's hash matches the installed manifest.

**In the generator, part of that is mechanical.** A citation there is a
test-file name followed by `›` and a quoted test name, and the generator's
`test/template/evidence-pointers.test.ts` (absent in a generated rig) resolves
the citations it reads: › "names a test file this repository still has" and ›
"quotes a test name that file still declares" go red when a target is renamed
or a test retitled, and › "says so when the test it names is one a generated
project never receives" goes red when a pointer into the generator's suite
carries no word that the reader does not have it. The wording that satisfies
the last one is `(absent in a generated rig)` beside the pointer, or the
one-line disclosure nine scripts here open with — a phrase naming the generator
is not enough, because it tells the reader where the test lives and nothing
about whether they have it.

⚠ **"the citations it reads" is not all of them**, and the test's own header
states where the edges are: it looks only at the tree that ships into a rig,
and it reads a citation's names from the line the file is named on and the two
after it. A green run means no citation it read has gone dead — not that every
pointer in the generator was verified.

A manifest-backed upgrade remains an inherited, generator-owned artifact even
though the upgrade diff changes its bytes. The exception applies **only while the
manifest hash matches**. A hash mismatch, missing manifest, or no evidence ends
the exception and the local test is yours; an owned guard whose behaviour changed
while its test lives elsewhere is precisely the "quietly stopped matching" case
this rule names.

If a hook matters enough to keep, it is worth ten minutes to copy the shape from
`.claude/skills/new-invariant/guard-invariant.example.test.mjs` and pin the
behaviour you actually rely on.

**For hooks, that ownership boundary is audited, not remembered.** `node .claude/scripts/doctor.mjs`
reads `.claude/.rig-manifest.json` and asks of every hook in `.claude/hooks/` (and
`.husky/`, when it exists) whether the project owns it — the bytes differ from
what the generator installed, or the manifest has no entry — and, if so, whether
`<hook>.test.mjs` sits beside it. A shipped, unchanged hook is not a finding; an
owned hook with no neighbour is; a rig with no manifest gets `unknown` for every
hook that has no test neighbour, never a pass. Exemptions are an explicit list with reasons in
`.claude/doctor-exemptions.json`, and the report ends with what the script did
not check. Pinned in the generator's `test/template/doctor.test.ts` — absent in a
generated rig — › "an owned hook without a test is a FAIL, and the run is STOP".

## Adding one

Use the `new-invariant` skill. It asks what the invariant is (it will not invent
one for you), writes the failing test first, then the hook, then wires it and
states the rule — so all three parts land in the same change and none of them can
be forgotten.
