# Changelog

Notable changes per release. The generated projects are the product, so an entry
says what a **newly scaffolded project** gains or loses — not what moved inside
the generator.

Versions are published to npm as [`create-agent-rig`](https://www.npmjs.com/package/create-agent-rig);
`npx github:serhii-baksheiev/create-agent-rig` keeps working for either path.

Numbering is ordinary semver — **additive is a minor, a fix is a patch** — so
that "I only take minors" remains a usable policy; 0.3.2 shipped additive
content as a patch by the owner's call and stays recorded as one. 0.8.0 is the
second recorded departure; its own entry states the direction and the reason,
and this paragraph deliberately does not restate them — a numbering rule with
two copies of its exceptions is the shape 0.8.0 exists to remove. 1.2.1 is the
third, recorded the same way.

## 1.10.0 (release candidate)

**1.10.0 is being prepared on top of the published 1.9.0; nothing in this
entry has shipped.** The heading keeps the candidate form the release
tooling reads for the version in `package.json`; it does not say the release
is accepted or frozen. Entries are added here as their changes merge.

- **RP-671 — three more decisions stay with the owner under delegated
  authority:** expanding an agent's own authority, changing or bypassing a
  configured limit, and widening a credential or execution boundary
  (`authority.test.ts` › "is false for every non-delegable id under every
  authority, including "delegated"", absent in a generated rig).
- **RP-689 — a stopped OpenCode attempt keeps its token usage** in the
  attempt record (`runner-opencode-runner.test.ts` › "a hold whose dispatcher
  wrote held-session.json carries that usage on the attempt-terminal record",
  absent in a generated rig).
- **RP-689 — the OpenCode guard plugin has its own variable,**
  `RIG_OPENCODE_ATTEMPT_DIR`, set by the runner; `RIG_RUN_DIR` no longer arms
  it (`runner-opencode-guard-plugin-shell.test.ts` › "registers no
  execute.before hook and writes nothing into RIG_RUN_DIR, even when
  RIG_RUN_DIR names a real, writable directory, while RIG_OPENCODE_ATTEMPT_DIR
  is unset", absent in a generated rig).
- **RP-689 — a call the plugin itself refuses records why**
  (`runner-opencode-guard-attestation.test.ts` › "has a row for every refusal
  in planCall", absent in a generated rig).
- **RP-689 — the runner's list of guard files follows re-exports**
  (`runner-opencode-guard-limits.test.ts` › "export {...} from, export * from,
  and export * as ns from are each followed, including a module one of them
  imports", absent in a generated rig) **and dynamic imports** (same file ›
  "a single-quoted, a double-quoted, and a whitespace/line-broken dynamic
  import() are each followed").
- **RP-689 — the runner holds when only the worktree still has the install
  manifest** (`runner-opencode-exec.test.ts` › "the checkout manifest deleted,
  with the worktree still holding its own copy, holds
  opencode-checkout-tree-mismatch before any opencode call", absent in a
  generated rig).
- **RP-620 — the runner records an item's scope when it takes the item up,**
  and `revalidate.mjs --runner-attempt <id>` compares it before a PR
  (`runner-attempt-revalidation.test.ts` › "holds on a changed title, naming
  claim:scope as the ticketed path names it", absent in a generated rig).
- **RP-688 — the gate-round counter retries a lock file the system briefly
  refuses** (`gate-rounds.test.ts` › "retries a single EPERM refusal removing
  the lock at release, and still counts the round", absent in a generated rig).
- **RP-603 — one file names the model of each role,**
  `.claude/subagent-routing.json`, version 2. `init` and `upgrade` put it into
  the Claude Code and Codex agent files (`role-routing-projection.test.ts` ›
  "changes only the harness the role names, and only a file that is there"),
  `doctor` shows and checks it (`role-routing-doctor.test.ts` › "names every
  problem, every unknown model and every differing file"), and the runner takes
  its OpenCode executor from it (`runner-executor-route.test.ts` › "an ordinary
  subagent-routing.json beside runner.json merges its executor route"), all
  absent in a generated rig.
- **RP-603 — the runner holds when OpenCode does not list the configured
  model** (`runner-opencode-exec.test.ts` › "a runner.json model that opencode
  does not list holds the dispatch before opencode run", absent in a generated
  rig).
- **RP-620 — with `gate.enabled`, off by default, the runner reviews a finished
  attempt itself** (`runner-gate-wiring.test.ts` › "a completed attempt with
  gate.enabled:true starts one round for the head the observer verified"),
  fixes a HOLD within the allowed rounds (same file › "HOLD then SHIP runs
  exactly one fix session, counts two rounds for the branch, and ends with
  gate.result ship, terminal completed"), opens the pull request and waits for
  `gate.requiredChecks` (`runner-await-checks.test.ts` › "a check that is %s is
  never green, and the wait ends on time"). It never merges
  (`runner-open-pr.test.ts` › "no gh call across a reused PR, a created PR, an
  ambiguous PR, or a failed lookup ever carries one of those arguments"). All
  absent in a generated rig.
- **RP-694 — the runner refuses to start on a host without `lsof`**
  (`runner-selection.test.ts` › "refuses a host without lsof, naming it, before
  any attempt can start", absent in a generated rig).
- **RP-689 — the OpenCode dispatcher says when it cut a long `PATH`**
  (`runner-opencode-exec.test.ts` › "more than 256 raw PATH entries still
  succeeds, but names on stderr how many were cut", absent in a generated rig)
  **and stops between its checks when told to** (`runner-opencode-before-start.test.ts`
  › "a SIGTERM flipped during a NON-blocking step that itself PASSES still stops
  the next check from running", absent in a generated rig).

## 1.9.0

- **RP-683 — a runner session under `harness: "opencode"` can use an
  OpenCode Go model.** `opencodeKeyFile` in `.claude/runner.json` names a
  key file; with it, `opencodeModel` may be `opencode-go/<model>`
  (`runner-opencode-config.test.ts` › "opencode-go/<model> passes once
  opencodeKeyFile is configured", absent in a generated rig). The prompt of
  an OpenCode session now names the tools it may call. Measured:
  `tools/experiments/rp680/REPORT.md`, probe 18.

- **RP-685 — a runner item can name the exact rulebook documents its
  session may edit.** `items[<key>].allow` in `.claude/runner.json` takes
  one exact Markdown file per entry, under `.claude/rules/`,
  `.claude/skills/` or `.claude/agents/`, or exactly `AGENTS.md`/`CLAUDE.md`
  — never a glob, a directory, or a script
  (`runner-config.test.ts` › "still accepts a plain, lowercase-.md document
  in each allow-eligible family (unchanged by this rule)", absent in a
  generated rig). The prior configuration-wide `allow` key is gone; a
  config that still sets it at the top level is now refused `unknown-key`
  (`runner-config.test.ts` › "refuses allow at the top level now that the
  per-item list replaced it, even as a plain string array", absent in a
  generated rig). An item with no list edits no rulebook file
  (`runner-verify.test.ts` › "refuses any changed rulebook path for an item
  with no allow list at all", absent in a generated rig), and a list past
  64 entries is refused (`runner-config.test.ts` › "refuses an allow list
  one entry past the cap, and accepts one at the cap", absent in a
  generated rig). **Upgrade note:** a `runner.json` carrying a top-level
  `allow` key now fails to load; move each path that still belongs into the
  owning item's own `allow` list, or drop it.
- **RP-685 — `guard-rulebook`'s allow-list entries are exact, not
  prefixes.** A file entry (no trailing slash) now authorizes only that one
  path; it no longer also authorizes a longer path that merely starts with
  it. An entry ending in `/` still covers its whole subtree
  (`guard-rulebook.test.ts` › "allows the exact file the entry names" and ›
  "blocks .claude/rules/a.md.bak, which the entry does not name exactly",
  absent in a generated rig). **Upgrade note:** an existing allow-list entry
  without a trailing slash that relied on matching a longer sibling path
  (for example `.claude/rules/workflow` also covering
  `.claude/rules/workflow2.md`) now covers only the exact path named; add
  the sibling path explicitly, or a trailing slash, if the wider match was
  intended.
- **RP-685 — the runner now watches the whole main-checkout rulebook, not
  only its own scripts.** The digest `runner.mjs` takes once at start and compares
  after each session now covers every `RULEBOOK_PREFIXES` path —
  rules, hooks, skills, agents, `AGENTS.md`, `CLAUDE.md` and
  `.claude/settings.json` — not only `.claude/scripts/**` and
  `.claude/runner.json` as before. A change to any of them in the main
  checkout during the run — the comparison is a content digest and does not
  distinguish who wrote it — holds the attempt `runner-scripts-changed` and
  stops the run
  (`runner-cli.test.ts` › "holds runner-scripts-changed when the session
  edits the main checkout's .claude/rules/workflow.md", absent in a
  generated rig; `runner-rulebook-snapshot.test.ts` › "every imported
  RULEBOOK_PREFIXES entry is covered by exactly one representative test
  path", absent in a generated rig).

- **Windows CI: a second ground for the one rerun.** A Windows job may be
  re-requested once when every failing test is in a file the candidate does
  not change, the same job passed on the default branch, and each failure
  is diagnosed on the item; the two grounds share one rerun per head and
  job. A session procedure with no mechanism behind it
  (`docs/decisions/windows-ci-convergence.md`, "Failures outside the
  change").
- **RP-690 — file identity is compared as 64-bit integers.** The
  replaced-file checks in `lib/item-records.mjs`, `run-state.mjs`,
  `evidence-attach.mjs`, `lib/claim-records.mjs` and `check-run.mjs`
  compared `ino`/`dev` as JavaScript Numbers, so two distinct file ids
  above 2^53 could compare equal. They now read them as BigInt, and
  `assertRepositoryDirectory` is exported from `lib/claim-records.mjs`
  — `test/template/file-identity-bigint.test.ts` and the 64-bit-collapse
  tests in `item-records.test.ts`, `evidence-attach.test.ts` and
  `check-run-graceful.test.ts`.
- **RP-680 — an OpenCode executor for the runner layer, experimental.**
  `harness: "opencode"` in `.claude/runner.json` starts a runner attempt as
  an OpenCode session instead of Claude Code (`runner-opencode-runner.test.ts`
  › "a fake claude binary on a controlled PATH is never invoked when harness
  is opencode", absent in a generated rig). The runner layer ships a project
  plugin for it, `.opencode/plugins/rig-guard`, which refuses a tool call
  outside a closed list (`runner-opencode-guard-tools.test.ts` › "refuses a
  tool name outside the closed list even when it is not a string", absent in
  a generated rig). `maxBudgetUsd` is refused together with
  `harness: "opencode"` (`runner-opencode-config.test.ts` › "a maxBudgetUsd
  alongside the opencode harness is refused, though the value itself is
  valid", absent in a generated rig). `.opencode/` joins the protected
  rulebook paths (`runner-opencode-install.test.ts` › "protects .opencode/
  through the existing exported rulebook-path mechanism", absent in a
  generated rig). Design: `docs/decisions/runner-layer.md`, Decision 8.
- **RP-668 — a Tier-2 design note carries a "Threat model" section, and the
  `security-scanner` brief carries it.** The wording is in
  `.claude/rules/autonomy.md` ("Tier 2") and
  `.claude/agents/security-scanner.md` ("Threat model").
- **RP-684 — the `git` children of `duplicate-work.mjs` are bounded by a
  timeout**, `GIT_CHILD_TIMEOUT_MS` (`duplicate-work-git-child-bound.test.ts`
  › "defaults to 10_000 when RIG_GIT_CHILD_TIMEOUT_MS is unset", absent in a
  generated rig). A timed-out call is named by its subcommand and the bound
  (same file › "originStatus: names \"remote\"/\"get-url\" and the
  configured bound, never the origin URL or the checkout directory").
- **RP-688 — a gate-round counter lock that cannot be reclaimed names which
  check refused** (`gate-rounds.test.ts` › "names the marker branch when a
  stranded reclaim marker refuses, even over an owner that reads live",
  absent in a generated rig).

## 1.8.0

**1.8.0 — "Runner Preview & Stabilization" — is additive on the 1.7 line.**
The additive surface is an opt-in `runner` layer: the plumbing (RP-617), the
attempt store, the two 1.x selector refusals, the hand-back sequence and
`doctor`'s recognition of the new layer (RP-618), and — merged in PR #583
(RP-619, RP-612) — the native runner loop itself, an experimental preview:
one fresh `claude -p` session per operator-chosen `runner-owned` item, on
macOS and Claude Code only. The session pushes its attempt branch; the runner
verifies the pushed diff — the item's operator-authored file scope, a
credential sweep over paths and whole blobs with full object ids, size and
changed-entry bounds, replace objects off (`runner-verify.test.ts` ›
"refuses a change whose path is outside the item scope" and › "refuses a
blob the secret sweep cannot read, whether the cause is sheer size (oversize
blob + swept secret) or outright corruption (unreadable blob, no secret at
all)", absent in a generated rig) — runs the configured outside checks on
the verified head, and records the terminal outcome; with no configured
Definition-of-Done list the attempt is reported `unchecked`, never passed
(`runner-observer.test.ts` › "a pushed branch with no outside checks run is
unchecked, never completed", absent in a generated rig). An operator may set
`claudeTokenFile` to a `claude setup-token` token; its value reaches only
the session child (`runner-exec.test.ts` › "only the claude child receives
the token from claudeTokenFile; an ambient CLAUDE_CODE_OAUTH_TOKEN never
passes", absent in a generated rig). The preview ends at a pushed branch: it
creates no PR and runs no review gate — a recorded boundary of the preview
(`docs/decisions/runner-layer.md`, Decision 6: "The preview therefore does
not open a PR or run a gate"). Its stated limit, printed
at every start: the runner is not a sandbox — sessions run with the
operator's privileges and can reach what the operator's user can reach; use
it only for runner-owned items the operator chose, never for items from an
untrusted source (threat model: `docs/decisions/runner-layer.md`).
Acceptance was recorded on a real item: the runner took RP-673 to pushed
branch `runner/RP-673-e2aca22a` with green outside checks and handed it back
(RP-619 comment 26166). RP-537's boundary decision is merged. The rest of
the release is hardening merged under
the owner's consolidation decision for RP-535 (comment 25517, label
`delegated-review`): `check-run`'s graceful stop (RP-611, RP-616, RP-621),
a bounded `gh` child timeout (RP-531), a higher `duplicate-work` open-PR
bound (RP-607), admission checks before a tracker claim (RP-554), the second
half of the heredoc-masking work (RP-522, previously deferred to 1.7.3 — see
below), a gate-round counter fix (RP-649), a `queue list --json` stdout-flush fix (RP-652) and a recovery path for
an orphaned gate-round counter lock (RP-544). The pre-commit/CI
correspondence limits are stated more exactly in the rulebook (RP-638). A
large share of the merged history behind this release is test-only CI
stabilization (bounded fixtures and failure-only diagnostics for flaky
Windows/macOS timing) and research reports under `tools/experiments/`; neither
changes what a newly scaffolded project receives, so neither is itemized
below. One such developer-facing change is still worth naming: this
repository's own `pnpm test` and `pnpm test:unit` now run through
`scripts/test-launcher.mjs` (PR #595, RP-666) — an isolated, launcher-owned
temporary root per run, cleanup on success, failure and supported interrupts
with the process tree stopped, owner-verified reclaim of stale roots, bounded
failing-run diagnostics, and a free-space preflight that refuses with an
ENOSPC diagnosis before any test starts (`test-launcher.test.ts` › "refuses
with ENOSPC, naming the volume and the measured/required bytes, before
spawning the child" — generator repository only). It ships to no generated
project.

### Added (opt-in `runner` layer)

- **An opt-in `runner` layer the generator can install.** `Layer` is now
  `process | workflow | runner`; it was introduced as plumbing with an empty
  payload (RP-617) and by this release `layers.json` ships the layer's twelve
  files — the runner loop, its dispatcher, configuration, verification and
  decision record; `--layer runner` (and `withRunner` for
  `create`/`init`/`planInit`) implies `workflow`. A manifest with no `layers`
  key reads as the fixed legacy payload (`process`, `workflow` only) and never
  widens to include `runner` on upgrade. `effectiveLayers` keeps the layers a
  rig already had and adds `workflow` whenever `runner` is requested
  (RP-617). A no-flag `init`/`create`, and `init --layer workflow`, install
  the same bytes as before this change.
- **The runner attempt store, two 1.x refusals, and hand-back.** The store is
  `<git-common-dir>/rig-runner/attempts/<item>.json`, located through the
  worktree's common dir so it survives `git worktree remove`
  (`runner-attempts.test.ts` › "acquiring from inside a linked worktree lands
  the record under the MAIN repo, and it survives \`git worktree remove\`").
  `queue/core.mjs` now rejects the label `runner-owned` from 1.x selection
  like `parked`/`later`, and `queue/index.mjs next` refuses an item that has
  an attempt record before the SELECT write
  (`queue-runner-refusal.test.ts` › "skips the item an attempt record names —
  never AR-1, and never its SELECT write"); an invalid item id is refused and
  never joined into a store path (`runner-attempts.test.ts` › "acquire refuses
  a path-traversal item id, and never creates a file outside the store"). A
  rig with no attempt store at all behaves exactly as it did before this
  change. `doctor.mjs` now recognizes `runner` as a known layer. The
  `hand-back <item>` CLI command, deferred from RP-618, shipped with RP-619
  (PR #583), and the queue adapters expose the label removal it needs. **Declared
  limit:** the store does not protect two clones on one machine against each
  other (`runner-attempts.test.ts` › "states the two-clones-on-one-machine
  limit verbatim, and the behaviour matches: both clones win").

### Fixed

- **`check-run --grace <seconds>`: a timeout stops the checked command
  gracefully before killing it, and survivors are reported honestly.** Opt-in,
  only together with `--timeout`: on a timeout, SIGTERM to the process group,
  a wait of at most the grace period, then the existing SIGKILL (on Windows: a
  non-forced `taskkill /T`, then the existing `/T /F`). A timed-out check never
  exits 0, even when the child's own TERM handler exits 0. Without `--grace`
  the default path — record keys, immediate kill, stderr output — is
  unchanged (RP-611). The same survivor report now also runs after a command
  that exits on its own, keyed by `survivors.after: 'exit' | 'timeout'`; no
  `stop` record is written when nothing was stopped, and without `--grace`
  nothing changes on the normal-exit path either (RP-616). Survivors are
  identified by holding this run's capture file as fd 1 or 2 and reaped by
  exact pid only, never pid ≤ 1 and never `check-run` itself
  (`check-run-graceful.test.ts` › "identifies only fd 1 or 2 holders, and
  never pid 1 or itself"). The underlying `lsof` scan now kills its own
  helper with SIGKILL rather than the default SIGTERM at its own timeout, so
  an `lsof` that ignores TERM can no longer hold the scan past its bound
  (RP-621).
- **Every `gh` child process this project's own scripts spawn is bounded by
  one shared timeout**, `GH_CHILD_TIMEOUT_MS` (default 10000 ms, overridable
  only for tests via `RIG_GH_CHILD_TIMEOUT_MS`), across `duplicate-work.mjs`,
  `detect-missed-gate.mjs`, `reconcile-external-prs.mjs`, `preflight.mjs`,
  `queue/github-issues.mjs` and `queue/spec-kit-import.mjs`. A hung `gh` now
  fails each script's existing closed path within that bound instead of
  hanging indefinitely (`gh-child-bound.test.ts` › "duplicate-work.mjs: a hung
  gh fails the pr source closed as \`unavailable\` (exit 3, verdict
  unverifiable) within the bound, not this test's own kill") (RP-531).
- **The credential sweep's NUL handling and staged-path reading were
  reworked** so a credential split by a NUL after an ASCII word prefix is
  detected without widening the intact word-boundary rule, and the staged
  scan reads literal stage-0 index paths (RP-601; pinned in
  `validate-no-secrets.test.ts` › "rejects a NUL-split credential shape after
  an ASCII word prefix without widening an intact boundary" and › "reads a
  literal index path beginning with a stage-like prefix without falling
  through to its clean alias when Git accepts it").
- **Generator repository only: the dogfooded Codex Probity control now uses
  `@openai/codex-sdk` 0.177.4 and records a semantic TDD-denial control
  against it.** This does not change the generated-project payload (RP-655).
- **`duplicate-work`'s open-PR search bound was raised about tenfold**, and
  reaching the bound without a short page reads as `unavailable` rather than
  a silently truncated answer (RP-607; pinned in `duplicate-work.test.ts` ›
  'exit 3, verdict unverifiable — the page bound is reached without a short
  page, so the end of the list is unconfirmed').
- **A Jira or GitHub claim now requires fresh, scoped admission evidence
  before its first tracker mutation**: a live native SELECT, a fresh
  duplicate-work receipt tied to the selected task and checkout, and the
  original selected-baseline Git object. Selection, unresolved detections,
  unattended scope, tracker state and ownership are rechecked after the
  native child runs (RP-554; the refusal protocol is pinned in
  `claim-admission-protocol.test.ts` › "refuses an exit-1 native
  duplicate-work invocation with a closed diagnostic and no tracker write").
- **The heredoc-masking half of RP-522 that the 1.7.2 entry deferred to 1.7.3
  ships in 1.8.0 instead.** `block-no-verify` now masks exactly two
  whole-command heredoc forms (`git commit -F - <<DELIM` and
  `cat [> plainname] <<DELIM`, first line only, with a supported delimiter and
  an exact terminator) so that heredoc _body_ text mentioning `--no-verify`
  no longer trips the guard; any other heredoc spelling, and a real
  `--no-verify`/`-n` flag outside a masked body, still scans and still
  refuses. An oversized command refuses before scanning, with a
  split-and-retry remedy, rather than being scanned. Masking is disabled by
  any ASCII C0 control character other than tab/newline, or ASCII DEL,
  anywhere in the command. Nested shell strings and a heredoc body written to
  a file and executed in a later tool call remain stated, tested limits, not
  silently covered (`no-verify-drift-scope.test.ts` › "still refuses a real
  --no-verify/-n flag that sits outside the heredoc body" and › "masks only
  the two tested first-line spellings; any other spelling scans the heredoc
  whole").
- **A transient `EPERM`/`EBUSY` reading the gate-round counter file no longer
  aborts the caller on the first read.** It is retried for up to 20 attempts
  with 10 ms pauses before failing closed; other errors, exhaustion and
  malformed content still fail closed immediately
  (`gate-rounds.test.ts` › "retries a finite %s refusal and preserves the
  existing count" and › "fails closed after a finite sequence of persistent
  %s refusals") (RP-649).
- **`queue list --json` now waits for its stdout write to finish before the
  process exits**, so a large piped response is delivered whole
  (RP-652; pinned in `queue-json-output.test.ts` › "streams a complete large
  queue document with its public selection shape and source order").
- **A gate-round writer lock left behind by a terminated process can be
  recovered without losing the counter, receipt, reservation or remaining
  cap.** Recovery requires the previous owner's confirmed absence; a live,
  unknown, concurrent or replaced owner still leaves the lock refused
  (`gate-rounds.test.ts` › "recovers a killed writer lock without losing the
  counter, receipt, reservation, or remaining cap" and › "lets two reclaimers
  recover the same dead canonical owner without losing counter state or
  either receipt") (RP-544).

### Changed (rulebook)

- **The pre-commit/CI boundary is stated exactly, not asserted.**
  `AGENTS.md` and `.claude/rules/workflow.md` now say plainly that
  `block-no-verify` is a limited text/drift guard — it cannot prove what
  arbitrary shell text executes or that a local hook ran — and that the
  dependable PR boundary is whole-tree CI covering every local pre-commit
  check plus the owner's configured required statuses; a generated rig ships
  no CI workflow by default, and its owner must add one (RP-638).

### Not in this release

By owner decision, recorded on the tickets named:

- RP-531 part 2, the Stop-check diet — blocked on RP-536, which is still open.
- RP-536, owner-configured required-status / branch-protection binding —
  separate scope, not touched here.
- RP-654, the Doctor false-wired contract decision raised by RP-545 — still
  open.

## 1.7.2

**1.7.2 is the stabilization release the owner directed for the 1.7 line.** It
also carries additive surface — command contract 1.1, the `gate-round`
reservation options (`--check`, `--reserve`, `--reservation`, `--release`,
`--reconcile`), `verdict.mjs findings`, an optional verdict blocker `id`,
`revalidate outcome --detection` and a `cumulativeUsageRepeated` usage field —
and, in the experimental opt-in workflow layer, withdraws the plain
`gate-round --branch` form (see **Changed**), as an owner-directed exception to
the additive-is-a-minor convention, as 1.7.1 did. The `block-no-verify`
precision work planned for it (the second half of RP-522) moves to 1.7.3; the
hook ships as it was in 1.7.1.

### Changed (opt-in workflow layer)

- **`gate-round --branch <b>` no longer counts a round on its own.** A round is
  reserved with `--reserve` before the reviewer fan-out and consumed with
  `--reservation <token>` once the fan-out is recorded; under the cap the
  plain 1.7.1 form, and its delegated `--ticket … --authorized` variant, now
  exit 1 and count nothing. The generated `pr-ship` skill uses the new flow;
  a locally edited copy of it, or a project script that calls the 1.7.1 form,
  must be updated (RP-521).
- **A run-journal lock is reclaimed only when its owner's PID is confirmed
  absent on this host,** no longer on age alone. A lock whose owner is alive or
  cannot be verified stays busy until the owner releases it or it is removed by
  hand. The check assumes every writer shares one host and PID namespace
  (RP-521).

### Fixed

- **A queue close reports success only after the tracker confirms it.** The
  close is journalled once the Done transition is read back, an unconfirmed
  `PLAN.md` close is rejected, and the Jira adapter finds the Done transition
  itself when none is given. An adapter `close()` can now answer `ok: false`
  with `transitioned: true` when the transition landed but a later step did not
  (RP-520).
- **Gate rounds count only recorded reviewer fan-out.** A round reserves
  reviewer capacity for the exact head before launch and is consumed once by
  the fan-out the run recorded (RP-521).
- **Probity skips edits that are provably outside the project, and a required
  control that cannot run denies the edit.** Mixed, uncertain and unreadable
  targets are still audited, and a completed provider decision is preserved.
  How the hook reads `.rig/integrations.json` changed (RP-522, first part).
  It now considers every `probity` entry whose `selected` is `true`, calls a
  harness list valid when it is a non-empty array of known harness ids with
  no repeats, and takes the first case that applies:
  1. no declaration file: allow;
  2. the file cannot be read or parsed, is not a JSON object, or its
     `integrations` is not an array: warn and allow in an attended session,
     block in an unattended one;
  3. a selected entry with `required: true` has an invalid harness list:
     block in every session;
  4. a selected entry with a valid harness list naming this harness has
     `required: true`: block in every session when another selected entry
     with a valid list also names this harness or the launcher is missing;
     otherwise run Probity;
  5. any selected entry has an invalid harness list, or a selected entry with
     a valid list naming this harness has a `required` that is not a boolean:
     warn and allow in an attended session, block in an unattended one;
  6. no selected entry has a valid list naming this harness: allow;
  7. otherwise run Probity; a missing launcher warns and allows in an
     attended session and blocks in an unattended one.

  1.7.1 judged only the first `probity` entry and ignored `required`. It
  allowed when the file was missing, unreadable or unparsable, when that
  entry was absent or not selected, or when its harness list was not an array
  containing this harness; otherwise it ran Probity, and blocked in every
  session when the launcher was missing. A declaration the two procedures
  treat differently changes outcome in either direction: for example, an
  optional entry whose launcher is missing now warns and allows in an
  attended session, and a selected required entry with an empty harness list now
  blocks in every session.

- **Review evidence converges.** Reviewers report every instance of a blocker
  class in one round and may give each blocker a stable id; the evidence rule
  separates normative, security, refusal, limit and cost claims, which need a
  test pointer, from descriptive orientation; and
  `verdict.mjs findings <before-seq> <after-seq>` compares the findings of two
  journalled verdicts from the same reviewer role (RP-523).
- **The gate sweep and duplicate-work discovery run over paginated REST** and
  fail closed on an answer they cannot validate (RP-524). Callers see these
  changes against 1.7.1:
  - `detect-missed-gate` exits 1 when `--since` has no value, where 1.7.1
    swept the default window;
  - it refuses an invalid or ambiguous `--since` date before any request;
  - it exits 1 when more than 100 closed pull requests were updated inside
    the window, where 1.7.1 swept the first 100 merged ones;
  - it reads up to 3000 changed files of each pull request, so one with 101
    to 3000 files is classified, where 1.7.1 reported its file list as
    unknown;
  - `duplicate-work` reports the open pull requests as unverifiable (exit 3)
    when the repository has more than 100 of them, whatever their tickets, so
    the `loop` skill does not claim there; 1.7.1 capped only the matches of a
    ticket search. RP-607 tracks lifting this.
- **Windows credential-path guards normalize trailing dots and spaces and
  inspect existing aliases** of a credential filename's directory (RP-541).
- **Usage reports mark repeated cumulative group attribution** with a
  `cumulativeUsageRepeated` field on each group whose cumulative child repeats
  (RP-542).
- **The generated Probity configuration covers nested worktrees,** with
  dependency directories excluded. Command contract 1.1 adds the `doctor`
  reason `nested-worktree-scope`, which tells an existing rig how to widen its
  scope and keep its config with `setup add probity --adopt` (RP-545).
- **`revalidate outcome --detection <id>`** resolves one selected blocking
  observation in the current run (RP-549).
- **Repeated authorization-history acquisition is bounded:** history facts are
  shared within each fresh authorization computation (RP-566).

### Documented

- **Bounded Windows CI failure convergence** — the one evidence-backed rerun a
  confirmed runner instability allows (RP-526).

### Generator repository

- Measured enforcement boundaries are recorded in `docs/audits/` (RP-525).
- The commit-time and CI credential sweep reads tracked files that contain NUL
  bytes in every UTF-8, UTF-16 and UTF-32 reading it supports (RP-597).
- Development and Probity transitive dependency advisories are remediated; the
  CLI keeps zero runtime dependencies (RP-562).
- Test reliability: native Windows reviewer-round fixtures, the counter-write
  barrier, the stale-lock writer race and the admission barrier diagnostics
  (RP-564, RP-565, RP-598, RP-596).

### Documentation corrections

- **1.7.1 usage-reporting disclosure.** The opt-in workflow layer first shipped
  `record-session-usage` on Claude `Stop`/`SessionEnd`, with the corresponding
  Codex hook projection, in 1.7.1. That release also introduced
  `schemaVersion: 2` in token-report JSON; 1.7.0 emitted no schema-version field.
  This entry corrects the omitted names in the 1.7.1 release notes.
- **Reproducible candidate identity.** The
  [source-archive recipe](docs/release-candidate-identity.md) records the exact
  commit, tree, Git version, archive format, prefix and command alongside the
  digest. The later 1.7.1 freeze decision's archive digest retains its unknown
  original recipe; the frozen candidate commit and tree remain unchanged.

## 1.7.1

**1.7.1 follows the owner's release plan for published 1.7.0.** This patch
includes additive usage reporting alongside the corrections below, as an
owner-directed exception to the additive-is-a-minor convention.

### Fixed

- **Outcome Evidence excludes premature or malformed review replies.** Replies
  preceding the recorded fan-out or naming malformed heads no longer count as
  observed SHIP. Invalid claim-to-merge durations remain unavailable.
- **Usage reports preserve observed controller and subagent measurements.**
  Claude and Codex cumulative readers retain version provenance. Incomplete
  selected journals, incompatible time windows, unknown partial counters,
  unverified accounting versions and ambiguous child identities withhold
  unsupported combined totals while valid isolated observations remain visible.
- **Windows path guards recognize existing 8.3 aliases.** Ordinary short-path
  working-directory edits remain usable; credential filenames, including
  alternate-data-stream targets, remain blocked through their aliases.
- **Upgrade history includes the verified published 1.7.0 payload.** Its hashes
  and package integrity are recorded for predecessor verification.

## 1.7.0

**1.7.0 is additive on the 1.6 line — Outcome Evidence.** It adds a
descriptive read of how agent work went, built only from records a rig
already keeps, and lets a repository see and deliberately override the
versions of the providers Rig pins. Nothing in it scores work or people, and
nothing updates a provider on its own.

### Added

- **Outcome Evidence** (opt-in workflow layer).
  `release-evidence.mjs --outcome --run <name> [--run <name>…]` reports
  versioned signals — first shipping verdict, gate rounds, claim to merge,
  interventions and continuation — over named run directories, and
  `--baseline <name>…` compares two named run sets. Each signal is defined
  once in `lib/outcome-signals.mjs`; missing evidence is `unknown`, never
  zero; a comparison across a different repository, `signalVersion`, lane
  mix or harness is `not comparable`, and a side below the coverage
  threshold (`--min-coverage`, default one half) is `insufficient`.
  `tokens-per-ship` is defined but not computed.
  [`docs/decisions/outcome-signals.md`](docs/decisions/outcome-signals.md)
  (RP-355, RP-356).
- **Journal events the signals read.** A counted escalation journals
  `item-escalated` and a close that transitioned journals `item-closed`, each
  naming its item; `continuation.mjs --post` journals a `continuation`
  record when the tracker took the note, or when the adapter answers that
  the journal is where it lands (`plan-md`) (RP-446, RP-447).
- **`create-agent-rig integrations freshness [--json] [--include-prereleases]`**
  — read-only and explicitly networked: it reports the newest npm and GitHub
  releases of Probity, Playwright MCP and Spec Kit next to the Rig-tested
  versions; BMAD TEA is `unknown`, since Rig records no upstream for it. A
  network failure is an `unknown` result, not an error; it writes nothing and
  changes no pin. `doctor` stays offline (RP-445).
- **Exact repository version overrides.** A declared version of Probity,
  BMAD TEA or Spec Kit must name one exact release; a range or a tag is
  rejected as `malformed`. A repository may declare an exact Probity, BMAD
  TEA or Playwright MCP version that differs from the Rig-tested one, and
  `doctor` reports each such check's `version` as `tested`, `overridden` or
  `drift` next to the Rig-tested default. For
  Playwright MCP the declared exact version is the one wired into `.mcp.json`
  and `.codex/config.toml`; a declared tag keeps the Rig-tested version
  wired. The declaration model and the states are in
  [`docs/command-contract.md`](docs/command-contract.md), "Declared versions
  (RP-445)".

### Changed

- **`setup add` and `setup apply` re-wire Rig's own unmodified MCP entry**
  when the entry they would write differs from it, instead of refusing it as
  `foreign-or-modified-mcp-entry`. An entry is Rig's own while its bytes
  still match the hash recorded in `.rig/integrations.json`; a foreign or
  hand-edited entry is still refused (RP-445).

### Known limitations

- `tokens-per-ship` stays `not computed`: dispatch usage evidence is not yet
  trustworthy enough to divide by (RP-355 token audit of RP-225..228/269).
- `doctor --json` reports a Playwright MCP `version.installed` read from
  Rig's own hash-matching entry without a version-shape check; the plain-text
  output never prints it.
- The `evidence-attach.mjs` and `doctor` follow-ups recorded for 1.6.1 remain
  in RP-501. RP-476 made the `delegated-rounds` test fixture build once per
  file; the same per-case git fixture cost in other test files still times
  out on the hosted Windows runner at times, recorded on RP-476.

## 1.6.1

**1.6.1 is a corrections patch on the published 1.6.0.** It adds no workflow
capability: it fixes defects that 1.6.0's gate reviewers and the 1.6.0
"Known limitations" named, each re-verified on `master` before it was taken.

### Fixed

- **The Windows second-open identity check is back.** The dispatch
  transcript reader (`record-dispatch.mjs` `readBoundedLines`) and the shared
  item-record append (`lib/item-records.mjs` `appendItemRecordLine`, used by
  `delegated-decision.mjs` and `evidence-attach.mjs`) re-open the path and
  require the same device and inode again, as 1.5.0–1.5.2 did. This closes
  the limitation the 1.6.0 notes tracked for 1.6.1; POSIX behaviour is
  unchanged (RP-494).
- **`init` adding a layer rewires unedited hook wiring.** When the manifest
  vouches for `.claude/settings.json` or `.codex/hooks.json` and the newly
  rendered wiring differs, `init` rewrites it instead of reporting a
  conflict — unless the rewrite would stop calling a hook still installed on
  disk. Then the file is kept, and `init` says so and points to
  `create-agent-rig upgrade` to merge the wiring by hand (RP-495).
- **`init`'s "already exists — it was kept" warning for kept wiring**
  hands over the entries of the layers the manifest records after the
  install, so `--layer workflow` no longer prints Core-only wiring to merge
  (RP-499).
- **Delegated decisions re-check authority after journalling.**
  `delegated-decision.mjs record` re-reads the governing authority
  declaration after the decision is journalled and refuses the evidence
  write unless it is `delegated`; an ended run no longer reads as
  `delegated`, and an unreadable journal is reported as unreadable
  (RP-487).
- **`run-journal.mjs` append refuses an unterminated tail.** A complete
  record missing its trailing newline was counted and the next record glued
  onto the same line, after which the run read as unusable; `append` now
  refuses any final line without a newline, as the module header stated
  (RP-500).
- **`apply_patch` Move context matches the way Codex does.** A Move whose
  context matches the source only after Codex's own fallback (trailing
  whitespace, surrounding whitespace, typographic punctuation) is no longer
  refused, and each relaxed pass is charged per character against the
  existing comparison budget, so long lines cannot keep the guard working
  past the hook timeout (RP-485).
- **`evidence-attach.mjs` refusals** (RP-436):
  - a remote reference is refused when it carries a signed-URL query
    parameter, or — for a non-special scheme only — userinfo spelled with
    non-ASCII, `%40` or `%3A` separators in its authority;
  - the `github-pat` credential shape in `lib/secrets.mjs` also matches a
    token glued to a preceding word character;
  - refusals of `--producer`, `--producer-version`, `--kind`,
    `--subject-kind` and `--authority-class` name the flag and never print
    the refused value;
  - `attach` refuses, before journalling, an append that would grow the
    evidence file past the bound `list` reads.
- **`doctor` precision** (RP-436, RP-423, RP-431):
  - a preset's `declared` state is read from the parsed declaration
    entries, so one rejected entry no longer marks a valid integration
    undeclared; the plain-text report names the recorded preset; a YAML
    `Null`/`NULL` BMAD TEA version reads as version-unknown;
  - `dod-checks` fails an entry `gate-stop-dod` cannot run, through one
    shared predicate (`.claude/scripts/lib/dod-checks.mjs`);
  - ignored runtime paths are decided by `git check-ignore`, not by
    matching `.gitignore` lines literally;
  - a timed-out or failed-cleanup guard fixture batch reads as unknown
    integrity, not a required failure;
  - `codex-hook-trust` is omitted on a rig with no Codex hook wiring;
  - a legacy unscoped unattended flag reports decision authority as
    `unknown`, not `owner`;
  - in the `unattended` report, a queue adapter `doctor` does not know
    reads `tracker-credentials-missing` as `unknown`, not `pass`, and on a
    rig with no manifest an existing `AGENT_LOOP_STOP` kill-switch path
    reads as `fail`, not `unknown`.
- **`preflight.mjs`** escapes control characters in the unattended-flag
  detail it prints, as its queue detail already did (RP-422).

### Documentation and tests

- The `loop` skill's §6.0 pins a recorded elevated-change acceptance to the
  gated head: any later commit other than the record voids it, and the
  merge head is the record commit (RP-433).
- `docs/decisions/discipline-providers.md` and the README state that
  Probity judges a subagent's edit against the parent session's transcript
  (RP-429, RP-465).
- `test/template/authority.test.ts` checks against its own independent
  expected lists instead of production's (RP-428).

### Known limitations

- Remaining `evidence-attach.mjs` and `doctor` follow-ups verified after
  RP-436 — a sibling-run SELECT, value echo in three further refusals, the
  size check's read-then-append window under concurrent attaches, and three
  `doctor` checks that still read declaration intent — are tracked in
  RP-501.
- The Windows test-harness follow-ups RP-461, RP-474 and RP-476 need a
  native Windows host and are not part of this release.

## 1.6.0

**1.6.0 is additive on the 1.5 line — Composable Evidence & Capabilities.** It
opens a bounded path for an externally produced verification artifact to
attach to a queue item as advisory-only Rig evidence, adds the first two real
producers behind that path, and adds named composition presets that install
nothing on their own. The delegated extra-gate-round authority is now
mechanically bounded, and the item-record read bound the 1.5.2 "Known
limitations" note deferred to this release is now exact.

### Added

- **Advisory evidence for a queue item** (opt-in workflow layer).
  `evidence-attach.mjs attach` binds an externally produced artifact — a local
  file or a remote reference — to an item and to HEAD as a provenance-aware
  descriptor in `.rig/evidence/<ticket>.jsonl`, sharing the `.rig/decisions/`
  record mechanism (`lib/item-records.mjs`). It never writes a gate verdict
  and never touches `decisions.jsonl` or gate coverage; `evidence-attach.mjs
list` reads the record back bounded and refuses a forged line, naming it.
  [`docs/decisions/artifact-evidence.md`](docs/decisions/artifact-evidence.md)
  (RP-312).
- **Playwright MCP** as the first attended, external verification producer
  behind that path: `setup add/apply/remove playwright-mcp`, pinned through
  `PLAYWRIGHT_MCP_VERSION`; the path stays npx-launcher only, never vendored
  (RP-313).
- **BMAD TEA** as a second, upstream-managed advisory evidence producer,
  declaration-only — Rig never installs, upgrades or removes it, and writes
  no MCP/Codex wiring for it (RP-315).
- **Named composition presets with no runtime state.** `init --preset
<name>` / `create <dir> --preset <name>` (`minimal`, `sdd`, `composed`),
  backed by the static `templates/agent-os/profiles.json`. An integration is
  never installed by a preset — `init` only prints the `setup add` step it
  still needs; a repository without a preset upgrades byte-identically
  (RP-314).
- **`docs/decisions/discipline-providers.md`** states how Probity and
  Superpowers coexist with the Rig loop: one authoritative loop, Probity's
  block is the harness's own `permissionDecision` and never a Rig verdict,
  and Superpowers orchestration stays unsupported inside a loop run
  (RP-316).

### Changed

- **`maxDelegatedRounds`** in `.claude/queue.json` (default 1) makes the
  delegated extra-gate-round authority mechanically bounded:
  `delegated-decision.mjs record --decision extra-gate-round` refuses once
  the branch already holds that many authorizations, whatever ticket each
  names, and `gate-round --authorized` counts a round only when a
  committed authorization covers HEAD and no review verdict exists yet on a
  covered head (RP-442).
- **`verdict.mjs coverage <head>`** now walks first parents through
  record-only `.rig/evidence/` commits before the requested head, so
  evidence attached and then committed by the loop is read as current at its
  own PR head instead of stale (RP-437).
- **Provider versions are recorded, never invented** (RP-443):
  `evidence-attach.mjs attach --producer playwright-mcp` stamps the pinned
  `@playwright/mcp` version as `declared` and refuses a stated
  `--producer-version` that contradicts the pin; the Spec Kit import writes
  the Spec Kit version into its projections; `run-state.mjs providers`
  journals Probity's versions. All are read from files already on disk.
- **`queue/checkout.mjs`** no longer treats an untracked `journal/YYYY-MM.md`
  left by the previous loop stop as dirt blocking the next `gate-round`
  (RP-450).
- **`queue/github-issues.mjs` `find()`** reads the same open/closed link view
  `listEligible`'s SELECT baseline reads, so an untouched linked item no
  longer holds at `BEFORE_CLOSE` on an unseen `blocks` link (RP-449).
- **`spec-kit-import.mjs`** bounds a projected GitHub issue title to 256
  characters and names `gh`'s own failure reason instead of a bare exit code
  (RP-441).
- **`test-writer`** now pins each rule an item states with at least one test
  that rule alone decides (RP-448).
- **`docs/decisions/outcome-signals.md`** fixes the six Outcome Evidence
  comparison signals for the 1.7.0 work ahead of any implementation — data
  only, nothing computes a signal yet — with a no-person-dimension invariant
  (RP-356).

### Fixed

- **`lib/item-records.mjs` `readItemRecordFile`** now reads one byte past its
  documented bound; a file that grew after its `fstat` check is refused whole
  instead of silently returning a truncated read. This closes the race the
  1.5.2 "Known limitations" note named as deferred to 1.6.0 (RP-430).
- **Windows credential paths written through an alternate data stream or a
  drive-relative spelling** — `.env:acceptance`,
  `secrets::$INDEX_ALLOCATION/config`, `C:secrets::$INDEX_ALLOCATION/config`
  — are now recognised as credential paths on Windows by `isCredentialPath`
  in `.claude/scripts/lib/secrets.mjs`, which `guard-secret-file` reads.
  1.5.2 let these spellings through on native Windows; POSIX is unaffected
  (RP-496).
- **Codex on Windows keeps a guard's refusal.** An outer PowerShell
  `-Command` launch can turn a guard's blocking exit 2 into exit 1, which
  Codex reads as a failed hook rather than a denial. The Windows guard
  wrappers in `.codex/hooks.json` now emit a structured `PreToolUse`
  `permissionDecision: "deny"` on stdout and exit 0, for a guard's refusal
  and for a wrapper failure or an expired stage bound alike;
  `docs/decisions/codex-adapter.md` states the contract (RP-498).

### Known limitations

- The delegated `extra-gate-round` budget is consumed from this checkout's
  own run journals — per-checkout, not shared across clones or machines
  (RP-442, stated limit).
- On Windows, the dispatch transcript reader (`record-dispatch.mjs`
  `readBoundedLines`) and the item-record append
  (`lib/item-records.mjs` `appendItemRecordLine`, also used by
  `evidence-attach.mjs`) confirm file identity by inode only; they do not
  re-open the path to compare devices as 1.5.0–1.5.2 did. POSIX is
  unaffected: device and inode are both compared. Restoring the 1.5.x
  check is tracked for 1.6.1 (RP-494).

### Verification and limits

- A macOS-only timing budget in the eight-writer journal-race fixture was
  tightened without weakening its assertion; every iteration still runs to
  completion (RP-438).

## 1.5.2

This is a bounded safety and authority patch on the 1.5 line, cut from the
published 1.5.1, without adding a new workflow capability.

### Fixed

- `run-state.mjs authority` now journals every authority declaration — an
  `authority-declared` event recording `from` and `to` — and a delegated
  decision is recorded or resolved only when the journal's last declaration
  is actually `delegated` (RP-467).
- The `worktree-task` skill's cleanup now disarms the removed worktree's
  unattended flag (`unattended-flag.mjs off --root`) before
  `git worktree remove`. Flags now record their canonical `root`, and a new read-only
  `unattended-flag.mjs list` reports each flag as active, orphaned (remedy:
  remove that flag file), or without a recorded root — never deleting one
  itself (RP-421).

### Documentation

- The Codex POSIX hook command's root lookup has no bound of its own — a
  stalled `git rev-parse` waits for the harness hook timeout instead — now
  stated in the codex-adapter decision record and pinned by a limit test;
  the bounded Windows wrappers are pinned to launch git through the
  resolved `git.exe` path (RP-424).

### Known limitations carried on the 1.5 line

- Delegated-decision `list` reads a decision file behind a 256 KiB size
  check that does not hold if the file grows concurrently while being read
  (RP-430; the fix is planned for 1.6.0).
- Concurrent replacement of `.rig/decisions` during a read is not confined
  (RP-454, documented).

## 1.5.1

This is a patch on the 1.5 line: it brings the credential and rulebook guards'
reading of Codex `apply_patch` in line with how Codex itself parses and applies
a patch, without adding a new workflow capability.

### Fixed

- Match `apply_patch` section headers the way Codex parses them: outside an
  Update section an indented `*** Add File:`, `*** Update File:` or
  `*** Delete File:` header is still a header, so indentation cannot hide a
  credential file or a rulebook path from the guards; inside one, an
  indented line stays hunk context, as it does for Codex (RP-479).
- Open an Update section's hunk on its first context, added, removed or empty
  line, as Codex does, so a Move's added lines are inspected even when the
  patch never spells `@@` (RP-480).
- Scan the context lines of a non-move Update as well as its added lines:
  Codex can write a patch's context text into the file after matching it
  loosely, so a context line could carry a credential past the guard
  (RP-481).
- Treat an empty line inside a hunk as empty context, and retry a hunk
  without its trailing empty context line, as Codex does, so a valid Move
  is no longer refused as not matching its source (RP-482).
- Scan every line Codex can write into a Move destination — the source text
  and the patch's context and added lines — beside the rebuilt destination.
  Codex matches Move context loosely from a moving cursor, so a removal
  could take a lookalike line in Codex's output and the real credential in
  the guard's rebuild (RP-484).
- Pin these shapes as regression tests, including the largest Move the guard
  inspects; a credential found in a Move's source is reported at its source
  line (RP-483).

Two refusals are deliberate over-approximations, and fail closed: an Update
whose context repeats a credential already in the file, and a Move whose
patch removes the source's credential.

### Documentation

- `docs/decisions/decision-authority.md` separates the committed claim
  record that revalidation checks from the working-tree file the
  delegated-decision reader reads (RP-452).

## 1.5.0

**1.5.0 is additive on the 1.4 line.** It separates two questions a run used
to answer with one word: whether anyone is watching (execution mode), and who
may decide when the rules route a choice to a human (decision authority).
Authority is declared once per run instead of living in a prompt. An absent
declaration reads as owner. Publication stays with the owner under every
authority.
[`docs/decisions/decision-authority.md`](docs/decisions/decision-authority.md)
records the decision and its consequences.

### Added

- **`.claude/scripts/lib/authority.mjs`** (Core). It is the single source of
  the controller authority contract: the execution modes, the decision
  authorities, the closed list of decisions a delegated run may make, and the
  closed list of boundaries it never may. Documentation points at the module
  and does not re-list it (RP-339).
- **Durable delegated decisions** (opt-in workflow layer).
  - `run-state.mjs authority <owner|delegated>` declares the run's authority.
  - `delegated-decision.mjs record` refuses unless the run is delegated and
    the decision is delegable. An accepted decision is journaled to the run
    and appended to `.rig/decisions/<ticket>.jsonl`, which the `loop` skill
    commits with the branch, so a later session or another clone can read it
    with `delegated-decision.mjs list` (RP-340).
- **Stop classes** (opt-in workflow layer). `.claude/scripts/queue/stop-class.mjs`
  separates a stop that needs a decision from one where the work is blocked,
  a systemic wall, and a hard external boundary. `queue/index.mjs next`
  reports the class of a stop, and `delegated-decision.mjs resolve` names the
  resolution a stop gets under the run's authority (RP-341).

### Changed

- **The `loop` skill declares authority at launch and resolves stops through
  it** (opt-in workflow layer). A delegated run records a decision and
  continues where the contract allows it, escalates the item otherwise, and
  on resume applies the decisions already recorded for the item instead of
  asking again (RP-342).
- **Preflight reports the authority posture** (opt-in workflow layer). It
  takes `--unattended` and `--decision-authority <owner|delegated>` and adds
  an `authority` object to `--json` (RP-343).
- **`create-agent-rig doctor` reports the authority posture.** Its
  `authority` section is read from observed state — the unattended flag and
  the run it names — and never changes doctor's status or exit code (RP-343).

### Fixed

- Carry the accepted 1.4.1 absolute patch-path containment and Codex
  patch-header whitespace corrections into the 1.5.0 line (RP-463, RP-478,
  RP-471). The original frozen 1.5.0 candidate remains preserved; this
  replacement requires its own exact-source and packed acceptance.
- Reject malformed delegated-decision schema versions, typed fields and
  timestamps while retaining valid records (RP-439). Evidence:
  `test/template/delegated-decision.test.ts` › "parseDecisions rejects an
  unsupported decision-record schema version", › "parseDecisions rejects
  malformed typed decision fields", and ›
  "parseDecisions(text, { ticket }) still accepts a well-formed delegated
  record of a delegable kind".
- Refuse persistent linked or junction decisions directories and hard-linked
  foreign decision evidence; ordinary records and safe absence retain their
  behavior (RP-440). Evidence: `test/template/delegated-decision.test.ts` ›
  "a .rig/decisions directory junction to a different checkout is unreadable —
  exit 2, never that checkout's decision", › "a ticket file hard-linked from
  another checkout is unreadable — exit 2, never that checkout's decision",
  › "an unresolved ticket (no file at all) reports an empty array, exit 0",
  and › "still lists a well-formed delegated record of a delegable kind";
  `test/template/item-records.test.ts` › "reports exists: false for an absent
  file".
- Correct Windows Node 22 file-identity verification without dropping POSIX
  device/inode checks, and use nonblocking opens so FIFO replacements are
  rejected without waiting for a writer (RP-451, RP-455). Evidence:
  `test/template/content-blind-revalidation.test.ts` › "reads an unchanged
  regular selection state without treating its open handle as replacement",
  › "refuses a selection state replaced after initial lstat instead of reading
  the replacement stop", and › "fails closed promptly when the selection state
  becomes a FIFO after initial lstat";
  `test/template/delegated-decision.test.ts` › "refuses before appending when
  the pre-open lstat device differs from the opened regular file", and ›
  "refuses promptly without appending when the decisions pathname becomes a
  FIFO after initial lstat".
- Decode non-ASCII Git roots correctly in the Windows Codex Probity wrapper
  and preserve raw input without adding a UTF-8 BOM (RP-460). Evidence:
  `test/template/probity-windows-wrapper.test.ts` › "forwards exact Codex input
  and relays the selected Probity block from a non-ASCII root", and › "forwards
  exact Codex input without adding a BOM from a preamble-bearing console
  encoding".

### Verification and limits

- An e2e acceptance test drives the authority model on a generated workflow
  rig: cold start, an ordinary decision under owner and delegated authority,
  non-delegable boundaries including a failing Definition-of-Done gate, the
  kill switch through both harnesses' hook invocations, the publication
  boundary in preflight and doctor, and reading a decision back from a second
  session and a second clone (RP-344).
- Live Claude Code sessions were driven for the original RP-344 acceptance;
  its historical Codex session was unavailable because of an account usage
  limit. Independent replacement validation records deterministic Codex-path
  execution separately from live observations; generated-hook tests do not
  prove that a native Codex session loaded those hooks.
- The record command writes decision evidence but does not stage or commit it.
  Stage and commit `.rig/decisions/<ticket>.jsonl` for another clone to read it;
  the per-run journal is local evidence (RP-452).
- Decisions-directory containment is static. Concurrent replacement of that
  directory during a read remains a known Low limitation; the reader is not
  race-proof (RP-454).

## 1.4.1

This is a patch on the 1.4 line: it corrects guard compatibility and source
inspection without adding a new workflow capability.

### Fixed

- Accept absolute `apply_patch` paths only when they can be mechanically
  resolved inside the repository. Keep path containment and credential checks
  active in both attended and unattended modes, including Windows Unicode,
  drive, UNC, device and alternate-stream paths, traversal, and linked escapes
  (RP-463).
- Match Codex's trailing patch-header whitespace while preserving FEFF and
  leading pathname characters, so whitespace cannot hide an absolute
  credential filename or change which linked file the guard inspects
  (RP-478).
- Reopen a Move source after path verification and compare its file identity
  before inspecting its content; refuse a changed source or inspection errors
  other than a missing file. A missing source emits a warning and retains
  addition-only scanning (RP-459).

## 1.4.0

**1.4.0 is additive on the 1.3 line.** It adds one contract for the conditions
that decide whether a checkout is ready to run unattended, and reports it on
two surfaces: preflight, before an unattended run starts, and
`create-agent-rig doctor`. Rig is still not a sandbox, a daemon or a remote
execution platform; [`docs/unattended-execution.md`](docs/unattended-execution.md)
says what it enforces, verifies and leaves to the harness.

### Added

- **`.claude/scripts/lib/posture.mjs`** (Core). It is the closed list of
  unattended-posture conditions. Each condition has a stable id, a
  classification (`required`, `advisory`, `not-observable`) and the surfaces
  that report it. The module also maps an outcome to preflight's verdict and
  doctor's status. Documentation points at the module and does not re-list
  it (RP-280).
- **An `unattended` section in `doctor --json`.**
  - It has one entry per condition on the doctor surface, with its outcome and
    status, plus the worst of those statuses.
  - Doctor cannot observe the native sandbox mode, workspace trust, whether
    the harness loaded its hooks, or Codex hook trust. It names that state as
    `unknown`.
  - The section changes neither doctor's own status nor its exit code
    (RP-282).
- **[`docs/unattended-execution.md`](docs/unattended-execution.md).** It covers
  the preflight sequence before the first task, troubleshooting with doctor,
  and the kill switch (RP-284).

### Changed

- **Preflight reports against the contract** (opt-in workflow layer).
  - Each check carries its posture id and an outcome in `--json`. The verdict
    is the contract's.
  - A new required check stops the run on an unattended flag that an earlier
    run left on disk for this checkout.
  - ⚠ Preflight names the two items it does not check as `unknown`. While
    they remain, a clean scripted run reads **CAUTION**, never GO (RP-281).
- **The Windows Codex wrapper for the guards.**
  - It starts `git.exe` from PATH instead of going through `cmd.exe`, so a
    UNC repository root resolves.
  - It reads git's output as UTF-8.
  - When it cannot run the guard, it now blocks with exit 2. That covers
    three failures: no repository, a missing guard file, and git not on PATH.
    Before, the wrapper exited with a code that Codex reads as non-blocking
    (RP-321).
- **An `apply_patch` move whose source cannot be resolved** is now refused
  with wording that names the source, not the destination (RP-366).

### Fixed

- **Windows Node 22 file identity checks.** Run-state and claim readers now
  compare two opened file handles; Codex rollout and patch-move checks retain
  inode checks and apply pathname device checks on POSIX. This avoids false
  refusals when Windows pathname and handle APIs report different device ids
  for the same file (RP-451).
- **FIFO evidence replacements fail promptly.** Run-state and claim-contract
  readers use nonblocking opens before checking the opened file type, so a
  regular file replaced by a FIFO cannot stall selection (RP-455).
- **Selected Probity on Windows non-ASCII roots.** The Codex wrapper decodes
  Git output as UTF-8, including when PowerShell starts under CP437, so it
  reaches the selected provider. Forwarding preserves exact input without
  adding a UTF-8 BOM and relays response bytes unchanged (RP-460).
- **A kill switch that cannot be inspected reads as set.** A STOP path that
  exists but cannot be inspected, for example behind a directory without
  search permission, now arms the brake in `guard-bash` and fails
  `kill-switch-armed` in preflight and doctor. Only a missing path reads as
  absent (RP-462).

### Verification and limits

- An e2e acceptance test runs the contract's scenario matrix on a generated
  workflow rig on Linux, macOS and Windows (RP-283). It covers:
  - the kill switch and the detection contract;
  - the scope of the unattended flag;
  - changed Claude Code and Codex hook wiring;
  - unobservable native state;
  - a guard refusal under an armed run, through both harnesses' invocations;
  - no change to the repository or to the harness configuration in HOME.
- Live Claude Code and Codex sessions were not driven for this release.
- The bounded guard wrapper's non-ASCII repository root case did not reproduce on
  the hosted Windows runner. It stays as a regression test.

## 1.3.1

### Fixed

- Windows Node 22 file identity checks in run-state and claim readers (RP-451).
- FIFO replacements fail promptly in state and claim readers (RP-455).
- Windows Codex guards resolve UNC roots and selected Probity on non-ASCII
  roots without adding a UTF-8 BOM (RP-321, RP-460).

Published from `19a9dc648b336732b495d5dd98eb2e32dd8e3b1f`. This records the
completed hotfix publication; its source candidate remains unchanged.

## 1.3.0

**1.3.0 is additive on the 1.2 line.** It adds upstream
[Probity](https://github.com/nizos/probity) (`@nizos/probity` 1.10.1) as an
opt-in TDD-enforcement provider for Claude Code and Codex, behind a thin
Rig-owned boundary: Rig owns the setup, the hook that hands write actions to
Probity, the diagnostics and owned-only removal; Probity owns the methodology
and every allow/deny decision. Every rig gains the `probity-gate` hook in its
write-tool wiring; until Probity is selected it makes no decision. Nothing in
the 1.2 contract is removed or renamed.

### Added

- **`create-agent-rig setup add probity`** (`--harness claude-code|codex`,
  `--dry-run`, `--yes`, `--adopt`) records the integration in
  `.rig/integrations.json` at the pinned version 1.10.1 and, when the project
  has no Probity config yet, writes a `probity.config.mjs` that scopes
  `enforceTdd()` to `src/**`, `lib/**`, `test/**` and `tests/**`. `setup`
  never installs the package or runs Probity; the plan names the
  dev-dependency install as a manual step. An existing config is used only with `--adopt`
  and is never rewritten. `setup remove probity` deletes the generated config
  only while it is still Rig's own bytes; an edited or adopted config is kept
  and named in the result (RP-416).
- **A `probity-gate` PreToolUse hook** in both harnesses' write-tool wiring.
  It does nothing unless `.rig/integrations.json` selects Probity for that
  harness; then it hands the unmodified write payload to the project's own
  `node_modules/@nizos/probity` launcher and relays its decision. Commands
  are not forwarded, so Probity's command rules are not enforced through
  Rig (RP-415).
- **`doctor` reports Probity per harness**: `config-missing` (fail),
  `launcher-missing`, `version-drift`, `wiring-missing`, `config-drift`
  (warn) or `wired`, plus a top-level `probity` state. Doctor never runs
  Probity or a model, so runtime health stays `unverified` (RP-416).

### Verification and limits

- A live pilot on Claude Code with the packed candidate showed a
  production-first write blocked, red → green → refactor proceeding, two
  concurrent sessions unaffected by each other, `setup remove` restoring
  normal behaviour, and a missing launcher or config reported by the gate and
  doctor (RP-417).
- Codex is wired and covered by tests with a stand-in launcher; live Codex
  enforcement was not observed for this release. Probity 1.10.1 bundles Codex
  CLI 0.154, which rejected a current configured model in discovery; a
  package-manager override of `@openai/codex` to 0.160 cleared it (RP-399).

### Generator repository (not a rig-facing change)

- This repository enforces TDD on its own code with Probity, enabled through
  `setup add probity --adopt` and installed from a private workspace package
  so the `npx github:` install path never downloads it (RP-418).

## 1.2.1

**1.2.1 is a reliability patch on the 1.2 line.** It fixes defects found while
running the 1.2 release loop itself — `create` hanging on a stalled git,
`doctor` leaving an unattended flag in the operator's real home, and PEM
shapes that `check-run.mjs` let through to its log — and folds the 1.2
pilot's findings into the `loop` skill. **It also carries one additive,
opt-in workflow-layer command, the Spec Kit importer's Jira target: a
departure from the numbering rule above, taken because the owner scoped the
Jira projection follow-up into this patch (RP-267).** Nothing in the 1.2
contract is removed or renamed.

### Added

- **Spec Kit's `tasks.md` can be projected into Jira as well as GitHub
  Issues.**
  `node .claude/scripts/queue/index.mjs import spec-kit --to jira --tasks <file>`
  (workflow layer; `.claude/queue.json` must name the `jira` adapter and a
  project) reuses the GitHub target's parsing, identities and dry-run report.
  Each task becomes a Jira Task with the `rig-spec-kit` label and its
  identity marker, and an explicit dependency becomes a native Blocks link,
  so the Jira queue holds a dependent until its blocker is done. A re-import
  adds a missing link and refuses, never deletes, a projected link that
  `tasks.md` no longer lists; a failed write names the issues already
  written, retries nothing and echoes no task text. See
  `docs/parallel-workflows.md`, "Import into Jira" (RP-279).

### Changed

- **The `loop` skill carries the 1.2 pilot's findings.** A headless session
  waits for CI with a bounded foreground command instead of ending its turn;
  after a refused claim it deletes the uncommitted `SELECT` baseline and
  selects a different item; and the skill states that the run's own progress
  comments make `BEFORE_CLOSE` hold on `claim:commentary` (RP-409).

### Fixed

- **`create` no longer hangs forever on a stalled git.** Each `git init`,
  `add` and `commit` child runs under a 60-second bound and is killed on
  expiry; a step that exceeds it fails `create` with an error naming the step
  and the bound. A missing or failing git still skips silently, as before
  (RP-252).

- **`doctor` no longer leaves an unattended flag in the operator's real
  `~/.claude`.** Its guard fixtures arm a scoped unattended flag that is
  mirrored into the real home, and only the fixture child cleared it, so a
  batch killed at its 30-second bound left the flag behind for good. The
  parent now creates the fixture root and, after every batch whatever its
  status, clears the flag and removes the root; a cleanup that fails is
  reported instead of swallowed (RP-310).

- **`check-run.mjs` redacts private-key bodies in PEM shapes it used to let
  through.** An OSC sequence (a terminal title or hyperlink) inside a
  `-----BEGIN … PRIVATE KEY-----` header, a header split across the read edge
  of an over-limit line, and a header that matches only after the working
  directory is relativized each leaked the key body into the check log and
  the journal tail. OSC sequences are now stripped, an over-limit line is
  normalised the way a whole line is, and an open header is carried across
  read edges (RP-323).

### Generator repository (not a rig-facing change)

- Release tooling: `scripts/release-candidates.json` records an accepted,
  unpublished predecessor RC's frozen sha, which `build-hash-history.mjs`
  verifies from git instead of needing a ledger row (RP-349); ordinary
  `release-preflight.mjs` resolves `origin/master` as the exact
  remote-tracking ref (RP-410); the acceptance report carries a non-ok
  `doctor` check's detail and fix, sanitised and capped (RP-411).
- `docs/command-contract.md` states two existing behaviours: an upgrade
  conflict on an ordinary rig-owned file drops it from the manifest, while a
  held-back `CLAUDE.md` keeps its claim; and `uninstall` prunes only the
  directories its own removals emptied (RP-250).
- Test reliability: command-stub teardown (RP-348, RP-412), e2e
  descendant-process cleanup (RP-359), the nested vitest probe's scrubbed
  environment (RP-395), platform-aware admin-share evidence (RP-365), and
  about half the spawns in one revalidation test case, with two case budgets
  named rather than changed (RP-319); and the Windows e2e harness runs pnpm
  11's own `bin/pnpm.mjs` instead of falling through to a Corepack download
  of the latest pnpm (RP-414).

## 1.2.0

**1.2.0 is additive on the 1.1 line.** It ships Parallel Workflows: Spec
Kit's `tasks.md` projects into GitHub Issues as a dependency-aware queue, the
`loop` skill's claim/close lifecycle keeps a projected issue open through
Rig's own `BEFORE_CLOSE` gate instead of letting a non-Rig close race it, the
Jira queue adapter's comment-history hydration is bounded and scoped to the
one ticket that fails rather than the whole board, and a frozen,
unpublished release candidate can be preflighted against its own frozen refs
independently of where `origin/master` has since moved. It also withdraws
the experimental Mechanical TDD evidence contract before any published rig
ever installed it. Nothing in the 1.1 contract is removed or renamed.

### Added

- **Parallel Workflows: Spec Kit's `tasks.md` projects into GitHub Issues as
  a dependency-aware queue.**
  `node .claude/scripts/queue/index.mjs import spec-kit --to github-issues --tasks <file>`
  (workflow layer) recognises checklist tasks carrying an ID and title, reads
  an explicit `(depends on T001)` suffix as a dependency, and writes each as
  a `rig-spec-kit`-labelled issue with its own identity marker and
  `Blocked by #<issue>` lines the GitHub Issues queue already understands;
  `--dry-run` reports creates/updates/unchanged without writing anything.
  Required lifecycle labels (`in-progress`, `escalated`, `triage`) are
  provisioned on import when absent, idempotently, and an empty label list is
  handled rather than refused. Malformed IDs, duplicate or unknown
  dependencies, cycles and ambiguous existing projections are refused before
  any issue write. See `docs/parallel-workflows.md` (RP-275, RP-277, RP-327,
  RP-329).

- **The `loop` skill references a projected GitHub issue non-closingly, so
  Rig's own `BEFORE_CLOSE` gate — not a merge — is what closes it.** PR
  descriptions and squash commits now say `Refs #<issue>` rather than
  `Closes #<issue>`; GitHub no longer auto-closes the issue the moment the PR
  merges, so the claim/close lifecycle and the adapter's own close ordering
  remain the thing that actually closes it (RP-330).

- **A frozen, unpublished release candidate can be preflighted against its
  own frozen refs, independently of where `origin/master` has since
  moved.** `node scripts/release-preflight.mjs --frozen-candidate <sha>`
  requires HEAD to be exactly that sha, requires the fully-qualified
  `refs/remotes/origin/release/<version>-rc` to resolve to that same sha, and
  requires the sha to still be an ancestor of `origin/master`; any git finding
  in this mode stops before `npm pack` is ever reached. See
  `docs/releasing.md`, "Preflighting a frozen, unpublished release candidate"
  (RP-353).

### Fixed

- **The Jira queue adapter's per-ticket comment hydration no longer fails
  selection for the whole board over one ticket's bad read.** A comment-page
  error, an oversized page, or the shared selection byte/time budget running
  out now leaves only that ticket's comment window incomplete
  (`UNVERIFIABLE` for that item alone) instead of throwing out of
  `listEligible` and reporting `queue-unreadable` for every item. Hydration
  also now finishes correctly against Jira Cloud's real comment-endpoint page
  shape — it carries a declared `total`, never the `isLast` flag the fixtures
  had invented — and every byte read, including bytes read before a
  mid-stream error, is charged to the shared budget exactly once (RP-368).

- **The Jira queue adapter fails closed, rather than reporting a false empty
  queue, when it cannot confirm it is allowed to see the configured
  project.** A genuinely empty live search now also asks Jira for
  `BROWSE_PROJECTS` permission on that project; an unconfirmed permission
  refuses the read instead of being indistinguishable from "there is no
  ready work" (RP-325).

- **`plan-md` refuses a configured `options.scope` instead of silently
  treating its label-less items as out-of-scope.** PLAN.md items carry no
  release labels, so a tracker-backed scope can no longer select against an
  adapter that cannot express one; a board's own `"scope": null` still
  overrides a shared `options.scope` to select unscoped. PLAN.md also gains
  two scheduling markers, `[frozen]` and `[later]`, read as `parked` without
  setting a lifecycle, each keeping its own item-level deferral reason rather
  than needing a human to un-park it the way `parked` does. The `loop`
  skill's stop line now says to change the declared scope, not wait on a
  human, when only out-of-scope items remain (RP-286, RP-326).

- **A claim's remote default is resolved through unambiguous, fully-qualified
  refs instead of bare branch names.** `targetShaOf` resolves `origin/HEAD`
  first, then falls back to `origin/master` or `origin/main`, refusing when
  those two disagree; local `master`/`main` are used only when no `origin`
  remote is configured at all. When a configured `origin` has no usable
  remote default, `SELECT` now refuses with an `UNVERIFIABLE` revalidation
  result before creating any claim — no claim record is written — instead of
  proceeding with no resolvable target (RP-358).

### Removed

- **The experimental Mechanical TDD evidence contract is withdrawn before any
  published rig ever installed it.** `tdd-evidence.mjs`, `lib/tdd-evidence.mjs`,
  the git-diff fingerprinting and portable-claim verification built for it
  (RP-305, RP-306, RP-336, RP-350, RP-352, RP-360, RP-361, RP-362,
  RP-364, RP-370), and the `pr-ship` step that ran and held on it, all leave
  the shipped template and the workflow layer in this same release — they
  landed after 1.1.1 and reached no published version. `check-run.mjs` drops
  the `--vitest-json` structured result and git-diff capture that were this
  gate's only consumer, returning to its 1.1.1 behaviour. Ordinary TDD
  discipline (a failing test first, `test-writer` then
  `implementation-agent`) is unchanged; specialised TDD enforcement is
  expected to move to an upstream, opt-in provider in a later release
  (RP-398).

## 1.1.1

**1.1.1 is a corrective hardening patch on the 1.1 line.** It closes fail-open
gaps in `guard-bash` and `guard-rulebook` that an accidental (not adversarial)
command or path spelling could still slip through, fixes review-flagged
corners of the workflow layer's own scripts (`continuation.mjs`,
`token-report.mjs`, `record-dispatch.mjs`, `check-run.mjs`, the `loop` and
`pr-ship` skills, `implementation-agent`), and tightens two CLI/hook edges — `init`'s
AGENTS.md write, and a hook's git-lookup timeout — found while running the
1.1.0 release loop itself. **The 1.1 contract is unchanged:** no new CLI flag,
command, `doctor` check id, manifest key, or JSON key the command contract
covers. `token-report.mjs`
gains two additive report fields, `usageEvidence` and `orphanEnds` — these are
workflow-layer script output, not part of the CLI contract.

### Added

- **`token-report` states whether dispatch usage was actually witnessed, only
  configured, or unknown, and why.** Each harness's report gains a
  `usageEvidence` field: `witnessed` comes only from a recorded dispatch
  event — never from wiring alone, and never from an orphan end (see
  RP-294 below) — otherwise the state is `configured-no-witness`,
  `not-configured`, or `unknown`, each with a reason and a bounded tally of
  the `usageUnavailable` codes seen. A fixed `controller` entry in
  `usageEvidence` states that parent-session usage is never journalled, only subagent dispatches. This is
  an additive report field, not a CLI contract change (RP-292).

### Fixed

- **`guard-bash` folds a `..` escape in an anchored `cd` or `rm` target before
  judging it.** `cd ~/.ssh/.. && rm -rf *` walks back to `~` and used to slip
  past the catastrophic-path check because the raw, unfolded target was
  compared instead of where it actually resolves; the fold is a single
  bounded pass with no recursion and no unbounded array growth, and a plain
  relative `..` in an ordinary project command is unaffected (RP-262).

- **`guard-bash` now also tracks a bare `cd`, a relative `cd` after an
  anchored one, the `./`/`..`/`../*` operands, and `pushd`, so a home wipe
  spelled through any of them is refused the same way `cd ~ && rm -rf *`
  already was.** `cd` and `pushd` update one bounded tracked position (a
  single location, not a model of the shell's directory stack); a `pushd` or
  `popd` never lowers an already-tracked catastrophic position back to an
  ordinary one; the original cd-only tracking keeps running alongside the new
  tracker as a floor, so nothing the 1.1.0 guard blocked is allowed; and a
  `..` `rm` operand is resolved against the tracked cwd before it is judged.
  Stated, pinned limits: `cd -` clears tracking, `~user` is never resolved
  (a `pushd` to one keeps an already-catastrophic tracking), `popd` is never
  tracked, a bare, `-n` or `+N` `pushd` leaves tracking unchanged, a
  subshell-local cd is not told apart from the outer shell (over-blocks), and
  `builtin cd` is not tracked (RP-309).

- **`guard-rulebook` now judges every spelling of a path — its resolved
  location and every literal spelling it was given — and refuses if any one
  of them names a non-allowed rulebook path; a resolved, allow-listed path no
  longer authorizes a literal spelling that actually names something else.**
  This closes the case 1.0.1's own entry named as not caught: a Windows
  admin-share UNC repository root (`\\host\C$\...`), where a write spelled
  through the local-drive form of the same file (`C:\...`) is now recognised
  as the rulebook too, via a new pure `adminShareDriveSpelling` helper. The
  same every-spelling rule also covers a symlink or junction under an allowed
  prefix that resolves into `.claude/hooks` (RP-246).

- **Two fail-open guards now refuse instead of doing unbounded work on a
  pathological path, rather than risking the hook timeout that resolves to
  allow.** A relative path past 512 components is refused — naming the limit
  and a split-and-retry remedy — before it is filesystem-normalized, and
  `guard-rulebook`'s realpath walk checks the component count first and no
  longer builds its result with an input-sized array spread. A generated rig
  now also installs `.claude/hooks/lib/canonical-path.mjs` (RP-247).

- **The generated Windows Codex guard wrapper no longer has an unbounded
  wait, and its four guard hooks declare a Codex-side timeout.** The git
  lookup, the stdin copy and the guard process itself are each bounded (5 s;
  a shared 35 s deadline), a stall is tree-killed and reported on stderr
  instead of hanging past the harness default, and a cwd-planted
  `git.cmd`/`node.exe` can no longer hijack the child process. The projected
  `.codex/hooks.json` now declares `timeout: 90` on those four hooks; Claude
  Code's own wiring is unchanged (RP-266).

- **A hook's `apply_patch` repository-root lookup no longer times out under
  ordinary host load.** It bounded `git rev-parse --show-toplevel` at
  1000 ms; under CI or Windows process-start load that call could take over
  1.6 s, and the resulting unset repo root made every destination look
  unresolvable — refusing an ordinary in-repo edit with no code change
  involved. The bound is now 10000 ms, matching the equivalent bound
  `unattended-flag.mjs` already used for the same call (RP-322).

- **A continuation note no longer swallows a file:line or a fraction as if it
  were a path.** The free-text scrub treated any slash-bearing token as a
  path; it now decides by shape — a leading `~`, `/` or `\`, a backslash
  anywhere, a drive prefix, a `..` segment, a non-http(s) URI, or a
  `$VAR`/`%VAR%` token — so `3/3` and a repo-relative `file.test.ts:367`
  survive while home, absolute, UNC and `..`-climbing paths still redact.
  This is the case 1.1.0 tracked as open (RP-297).

- **Resuming from a continuation note and a repeated revalidation hold each
  have a stated path in the `loop` and `pr-ship` skills.** A resumed session
  checks out the note's branch by its own name (`git checkout <branch>`, no
  `-b`, no rename), because `duplicate-work.mjs` recognises this session's
  own work by the exact branch name; its behaviour is unchanged and its
  Limits now say so. In `pr-ship` step 1, a hold that repeats the id and
  sources of one already answered with `actionChanged: false` gets its own
  recorded outcome and the gate run continues from step 2, instead of
  re-entering step 0 until the rounds run out; a new id or source set is
  still a fresh hold (RP-300).

- **The dispatch journal and `token-report` no longer count a harness-internal
  `dispatch-end` with no matching start as a dispatch.** `record-dispatch.mjs`
  marks such an event `orphan: true` only when no earlier `dispatch-start` in
  the run names its agent reference and the payload carries no valid agent
  type; `token-report.mjs` now excludes orphans from every dispatch count and
  reports them separately in an additive `orphanEnds` field (RP-294).

- **`implementation-agent` no longer re-runs a reproduction a
  `failure-diagnostician` already owns.** While a diagnostician is still
  working a failure, the implementation agent reports back and asks for that
  evidence instead of re-executing the same reproduction at the same head
  (RP-291).

- **`check-run` and `continuation` close review-flagged gaps in redaction and
  failure reporting.** A PEM block's arm/disarm state now follows the
  END and BEGIN markers in their order on a line, and is tracked across an
  over-limit line by an incremental last-marker state, so a header split
  across the read boundary or carrying colour codes still gets redacted; interrupt handlers stay installed through capture
  read-back so a signal can't leak a temp file; and a failing-test identity is
  cut cleanly at an embedded carriage return. A continuation note now reports
  a failed check as `timed out` or `killed by <SIGNAL>` instead of an
  uninformative unknown exit, and its failed-check lines survive the note's
  size cap ahead of other fields (RP-295).

- **`init` writes an appended `AGENTS.md` region using the file's mode read at
  write time, and a system-level failure while writing it is reported as
  `init`'s or `upgrade`'s own typed error.** `upgrade` already read the mode
  this way; `init` used to read it earlier, at plan time. A Node system error
  (for example `EACCES`) during the region write is now wrapped as
  `InitError`/`UpgradeError` with the original message and cause preserved; a
  programming error is rethrown unchanged rather than mis-reported the same
  way (RP-289).

### Generator repository (not a rig-facing change)

- Speeds up the `tracker-credentials` doctor-mutation Windows test by linking
  (not copying) `templates/` into the sandbox and gives the case its own
  measured timeout budget, fixing a windows-e2e lane-budget flake seen in the
  1.1.0 acceptance run (RP-301).
- Hardens the unattended-flag leak audit's test isolation: `CLAUDE_PROJECT_DIR`
  is scrubbed in test setup, a peer suite's own correctly-cleared flag is no
  longer misreported as this run's leak (re-checked over a bounded window),
  and the nested-vitest-child skip now reacts to its own env var only
  (RP-288).

## 1.1.0

**1.1.0 is additive on the 1.0 line.** It gives an unfinished stop a bounded
continuation note another controller can pick up, gives the dispatch journal
subagent start/end events and both harnesses' own token usage read back
through a new token-economics report, and gives team queue use three guards
it did not have before — assignee-aware selection, a duplicate-work check
before a claim, and stale-in-progress hygiene — plus release-scoped `next`
selection and two new deferral labels. Nothing in the 1.0 contract is
removed or renamed; its additions — `--help` on every subcommand, the
`counts` key on `rig-owned-files`, the new `doctor` check ids, the `seeded`
verdict, the manifest's `regions` key — are named in their entries below.
Two existing cases change behaviour, each in its own entry: a `kept`
user-owned file no longer keeps the manifest alive, so such an `uninstall`
now reports `uninstalled` rather than `partial` (RP-260); and `PLAN.md` is
seed-once, so `upgrade` reports an edited one as `seeded` rather than
`conflict` (RP-257).

### Added

- **A red required check now leaves durable evidence in the run
  directory.** The new Core script `check-run.mjs`
  (`node .claude/scripts/check-run.mjs --name <check> -- <command>`) runs a
  check, passes its output through, exits with its code, and — when a run
  directory is declared — journals one `check-result` event: the exit
  status, signal or timeout, the failing test identities the runner printed,
  a bounded tail of the output, and a capped, secret-redacted full log. A
  continuation note then carries a `failed-check:` line naming the check and
  its failing tests, so another controller can identify the original failure
  without the lost terminal. `pr-ship` runs required checks through it
  (RP-290).

- **`doctor` adds two personal-machine onboarding diagnostics.**
  `personal-tracker` is a presence-only check of the tracker credential
  environment variable names the repository's own `.claude/queue.json`
  adapter requires — `ok`/`tracker-credentials-present` when all are set,
  `warn`/`tracker-credentials-missing` (naming only the missing names in
  `fix`) otherwise, and absent from the report entirely when there is
  nothing personal to check (no `queue.json`, the `plan-md` default, or the
  `github-issues` adapter, which delegates auth to the `gh` CLI).
  `codex-hook-trust` is a diagnostic-only pointer at Codex's own `/hooks`
  view, emitted only when this repository has checked-in Codex hook wiring
  (`.codex/hooks.json`), always `warn`, and never claiming those hooks are
  already active or trusted. Neither check can push a clean rig's `doctor`
  exit code past `0` (RP-230).

- **The dispatch journal now records when a subagent starts and stops,
  observe-only.** A new hook, `record-dispatch.mjs`, fires on
  `SubagentStart`/`SubagentStop` in both harnesses and appends
  `dispatch-start`/`dispatch-end` events to the run journal already declared
  for the run (`RIG_RUN_DIR`, or the unattended flag's run directory) —
  nothing when no run directory is declared. Every field is filtered through
  one allowlist before the write: schema, harness, a hashed controller id,
  agent reference/type, and the model/effort the agent definition declares —
  never cwd, transcript paths, prompts, response text, raw ids, or email. The
  gate's verdict-coverage reader now also reports, per launched reviewer,
  whether a dispatch was witnessed in that round (advisory; unavailable
  without events) (RP-225).

- **The dispatch journal records Claude subagent token usage.** On a Claude
  `SubagentStop`, `record-dispatch.mjs` reads the subagent's own transcript
  (only a non-UNC `agent_transcript_path` named `agent-<agent_id>.jsonl` for
  that event's `agent_id`), sums the assistant
  records' `message.usage` counters deduplicated per request, and journals
  them as `usage`, with `measuredModel` when every record names the same
  model AND that model string is a short allowlisted shape. Reading is
  bounded (32 MiB total, 8 MiB per line, 3 s); a crossed bound, an empty or
  usage-less transcript, an out-of-range counter, a UNC-shaped, mismatched or
  unreadable path, or a malformed line records `usageUnavailable` with a
  reason code instead of a partial number, and no path or message content is
  ever journalled. Codex dispatches now get their own equivalent capture —
  see the next entry (RP-226, RP-227).

- **The dispatch journal records Codex subagent token usage too.** On a
  Codex `SubagentStop`, `record-dispatch.mjs` reads the subagent's own child
  rollout (only an absolute, non-UNC `agent_transcript_path` — never the
  parent's `transcript_path`), checks that the rollout's FIRST
  `session_meta.payload.id` matches the event's own `agent_id`
  (`usageUnavailable: 'rollout-identity-mismatch'` otherwise, including a
  rollout with no `session_meta` at all) — a forked child rollout carries a
  SECOND `session_meta` naming its parent, which is never consulted for
  identity — and reads the LAST `token_usage_record` for that thread's
  `thread_token_usage` — the running cumulative total, mapped onto
  `inputTokens`/`cachedInputTokens`/`outputTokens`/`reasoningOutputTokens`. A
  matched record whose `thread_token_usage` is absent, `null`, `{}`, or not
  an object is `usageUnavailable: 'no-usage-counters'`, never a `usage` key
  with no counters in it. The read reuses the Claude reader's bounds and
  reason codes verbatim (32 MiB total, 8 MiB per line, 3 s; a crossed bound,
  an unreadable/mismatched path, an out-of-range counter, or a malformed line
  records `usageUnavailable` instead of a partial number), and no rollout
  path or content is ever journalled. The UNC-path refusal (both harnesses)
  matches any leading pair of `\`/`/` separators in any mix, not just two of
  the same character, since Windows treats them as interchangeable.
  `measuredModel` stays Claude-only — a Codex rollout carries no per-message
  model field this hook reads (RP-227).

- **`init` installs beside a pre-existing root `CLAUDE.md` instead of
  refusing outright.** A repo that already has its own `CLAUDE.md` keeps it
  byte-identical; the Rig shim installs nested at `.claude/CLAUDE.md`
  instead, importing the rulebook as `@../AGENTS.md`. Both files are loaded
  (measured — see `docs/decisions/agents-md-canonical.md`, "CLAUDE.md
  coexistence — measured") (RP-256 slice 1).

- **`init` installs beside a pre-existing `AGENTS.md` too, through one
  bounded managed region, superseding slice 1's blanket refusal above.** A
  repo that already has its own `AGENTS.md` keeps its bytes as an exact
  prefix, and anything the user later appends AFTER the region (the natural
  place to add a new section) survives byte-for-byte through every refresh
  or strip too; this release's rendered rulebook is appended after the
  prefix inside one marked region (`<!-- create-agent-rig:begin -->` … `<!--
create-agent-rig:end -->`), and `.claude/.rig-manifest.json` gains a
  `regions` field vouching for the region body alone. Re-running `init` on
  an already region-tracked AGENTS.md is idempotent — left alone, never
  refused, whether or not the user has since edited inside it — exactly like
  any other rig-tracked path; a whole-file rig-owned AGENTS.md from before
  this feature (or a clean install this same release did) keeps its own,
  older behaviour unchanged: unedited is left alone, edited is refused.
  AGENTS.md bytes that are not valid UTF-8 are refused outright rather than
  silently corrupted by a lossy re-encode, in `init`, `upgrade` and
  `uninstall` alike. Every write to the user's own AGENTS.md (`init`'s
  append, `upgrade`'s refresh, `uninstall`'s strip) is now atomic — a temp
  file in the same directory, then a rename over the target, preserving the
  original file's EXACT mode (set with `fchmod` after the write, so an
  ordinary process umask can never silently narrow it) — so a hard-linked
  AGENTS.md is replaced rather than written through to whatever else it
  names, and a crash mid-write can never leave it partially truncated. A
  region-tracked AGENTS.md the user deletes entirely and re-runs `init` over
  is treated as a clean-repo install — the whole rulebook is written,
  recorded under `files` (never left recorded under the now-stale `regions`
  entry, and never both). `upgrade` refreshes an unedited region and
  reports an edited one as an ordinary quiet conflict, never merging over
  it — re-verified immediately before it writes, not trusted from the plan:
  an edit landing inside the region (or its markers going missing) between
  the plan and `--yes` refuses that one write instead of silently
  overwriting or losing it, reported on the new
  `UpgradeResult.changedSincePlanning` (the same field name `uninstall`
  already uses for the identical concept). `uninstall` strips only the
  region and always keeps the file, and its CLAUDE.md/AGENTS.md pairing note
  now also fires truthfully when a region strip, not a whole-file removal,
  leaves no readable rulebook anywhere. The refusal its contents decide is
  markers `init` cannot safely merge with — a region already there (that
  THIS rig's own manifest does not already vouch for), or a malformed
  fragment of one; the file changing before the region write is refused
  too (RP-268, under Fixed). A combined file over Codex's default combined AGENTS.md
  budget (`project_doc_max_bytes`, 32 KiB by default) is a warning, not a
  refusal, when this one file alone already exceeds it (see
  `docs/decisions/agents-md-canonical.md`, "AGENTS.md coexistence — the
  managed region (RP-256 slice 2)").

- **`doctor` gains a ninth check, `rig-managed-regions`.** Reports whether
  the AGENTS.md managed region above is intact and unedited, or a warning
  when it is missing, malformed, or edited since install; absent from the
  report entirely on a rig with nothing region-tracked (RP-256 slice 2).

- **`doctor`'s `rig-owned-files` check reports per-reason counts.** The JSON
  record gains an additive
  `counts: { absent, contentDrift, lineDrift, unreadable }` field, so a caller
  can see an absent owned file and a content-drifted one at once instead of
  `reason`'s single precedence-picked word masking one behind the other;
  `fix` now names the specific affected paths, bounded, while `reason` and
  `detail` never do (RP-239 A2).

- **A new read-only report turns the dispatch journal into token-usage
  economics.** `node .claude/scripts/token-report.mjs` (workflow layer)
  groups journalled dispatches by run → controller/harness → ticket → agent
  type → declared model/effort, and reports ticket occurrences with attempts,
  gate rounds, reviewer outcomes, wall time, and dispatch state (`ended` /
  `noEndObserved` / `unavailable`, never silently `0`). Claude and Codex usage
  are reported as separate rows, never summed, and there is no pricing: the
  report states only "usage measured; monetary cost unavailable" or "usage
  unavailable; monetary cost unavailable", and `--pricing` is refused.
  `--json` gives the structured form, text otherwise (RP-228).

- **A new script, `continuation.mjs`, composes a short, bounded note so
  another controller can pick up unfinished work.** On an escalation,
  blocker, pause, or terminated stop — never an ordinary stop, a subagent
  stop, or a review round — it assembles ticket, stop kind, branch, PR, head,
  this checkout's own gate-round count, the latest checked verdict with
  blocker rules, and a capped diagnosis/remaining-work line, from durable
  local pointers only. An absent value prints `unknown`, never a guess; every
  field is scrubbed for filesystem paths and redacted for anything
  secret-shaped before the note is built. Nothing touches the network unless
  `--post` is given, and an adapter that cannot comment (`plan-md`) refuses
  to post while the note still prints. A known limitation: the coarser
  free-text scrub used for the `diagnosis`/remaining-work fields treats any
  whitespace-delimited token containing a slash as the start of a path span,
  so a repo-relative `file:line` reference, or a fraction such as `3/3`,
  inside `--diagnosis` is also replaced with `[path]` — tracked for 1.1.1
  (RP-297) (RP-224).

- **Queue selection and claiming now respect who the tracker says owns an
  item.** The `jira` and `github-issues` queue adapters each read the current
  actor (Jira `/myself`, `gh api user`); an item assigned to someone else is
  held under a new `assigned` cause instead of offered, and with the actor
  unknown, an assigned item is held too. Unassigned and self-assigned items
  stay eligible, and `claim()` re-checks the assignee immediately before its
  write — an item reassigned since selection is refused as claim-stale, with
  no mutation (RP-221).

- **`doctor` gains a check that warns when the repository's installed rig is
  newer than the CLI running it.** The new `rig-version` check compares the
  manifest's recorded rig version against the running CLI: a manifest version
  newer than the CLI warns `cli-older-than-repository` and says to update the
  CLI before running `setup` or `upgrade`; an equal or older manifest version
  is `ok`; a version that is not plain `major.minor.patch` warns
  `version-uncomparable` instead of guessing (RP-229).

- **A new script, `duplicate-work.mjs --ticket <id>`, checks for an existing
  branch or open PR for a ticket before work starts on it.** It reads remote
  branches and open PRs — excluding this checkout's own branch/PR — and
  answers `clean` (exit 0), `duplicate-work` (exit 2, naming each match and
  the field that matched), or `unverifiable` (exit 3, when a source could not
  be read; never reported as clean). The `loop` skill runs it before claiming
  an item from the `jira` or `github-issues` queue (not `plan-md`), and
  `pr-ship` before opening a PR for a ticketed branch; a non-clean exit stops the claim
  or holds the PR (RP-222).

- **Queue hygiene now also reports `stale-in-progress` items.** An item left
  "in progress" longer than a configurable threshold
  (`options.staleInProgressDays`, default 3) is named with its last-updated
  instant, its age, and the threshold — as an advisory finding only: no
  takeover, reassignment, or mutating request. An item left in progress on
  purpose (escalated) or one with no timestamp (`plan-md`) is never reported
  this way (RP-223).

### Changed

- **`unattended-flag.mjs on` and `verify` now require `--root <checkout>`, and
  confirm it is that checkout's own git toplevel.** Without a root at all,
  `on` wrote a flag `readUnattended` could not tell apart from stale
  unscoped state, and `verify` could then read that same ambiguity back as
  armed — both now refuse before doing anything else, naming the missing
  `--root`. A blank `--root`, one that does not exist, or one that names a
  subdirectory rather than the checkout's own toplevel is refused the same
  way, before any flag write or lookup — any of those still scoped a flag to
  a spelling `guard-rulebook` (always scoped by the real checkout toplevel)
  could never see. The shared refusal `readUnattended` returns for an
  unscoped flag now names the actual root-scope problem instead of only
  saying "legacy machine-wide"; `guard-rulebook` still fails closed on it
  (RP-258).

- **`guard-bash` names credentials, not the filesystem root, when it blocks
  deleting `~/.ssh`.** The reason it gives for that specific target used to
  say "this deletes the filesystem root or the whole home directory" — true
  for `/` and `~`, false for `~/.ssh` — and now names SSH key material
  instead, including for `cd ~/.ssh && rm -rf *`; the command is refused
  exactly as before. The credential wording is withheld for a target that only
  reaches `~/.ssh` by an upward `..` escape (`~/.ssh/..` is `~`, not the key
  directory it looks like from the prefix alone) — that case keeps the
  root/home reason, since escaping upward is not a credential delete.
  `AGENTS.md` and `README.md` also now state, next to where `guard-bash` is
  introduced, that it protects specific Rig/git/credential invariants rather
  than acting as a general command sandbox — that job is the harness's own
  native sandbox setting; `README.md`'s sentence now names the shapes it
  covers (git, credential, deploy and destructive-delete) rather than
  shorthanding them as "Rig/git/credential", which undersold the deploy and
  delete cases the guard also refuses. **`init --force`'s help text, JSDoc and
  contract doc no longer
  claim the flag was "removed in 0.6".** It never was: `--force` is still
  recognised and still refused, in favour of `upgrade`, exactly as it has
  been since 0.5 — the usage text, `InitOptions['force']`'s JSDoc, and
  `docs/command-contract.md` now say only what is true today (RP-259).
- **`PLAN.md` is seed-once, not byte-owned.** `init` still seeds it once, but
  from that moment it is the user's own Agent/Operator queue, never diffed or
  rewritten again: `doctor` no longer reports an ordinary queue edit as
  `content-drift`, `upgrade` never plans it as `conflict`, `update` or
  `wiring` (a new `seeded` verdict covers a present-but-edited seed-once
  path) and never silently overwrites a pristine-but-outdated queue with a
  newer release's template, and a `PLAN.md` the user deleted stays deleted —
  neither `upgrade` nor a plain `init` re-run recreates it. `uninstall`
  preserves it, edited or not. A manifest written before this change
  (`PLAN.md` recorded under `files`) migrates to the new shape (`kept`) the
  next time `init` or `upgrade` runs, without a false conflict or an
  overwrite; `uninstall` does not migrate it, so on such a manifest it still
  removes an unedited `PLAN.md` (RP-257, RP-270).

- **`next` selection can now be scoped to a release, and recognises two more
  deferral labels.** `frozen` and `later` join `parked` as labels that hold an
  item under the existing `deferred` cause, in every queue adapter. A new,
  adapter-neutral `scope: { labels: [...] }` option (set in `options`, or on a
  `boards.<name>` entry) skips any item missing a listed label as
  `out-of-scope`; a scope with no eligible item ends as `queue-empty` rather
  than silently falling back to an out-of-scope item, and a malformed scope
  refuses selection instead of running unscoped. Unscoped selection, ordering,
  the elevated-tier ration, and the claim/revalidation path are unchanged
  (RP-273).

- **The `pr-ship` skill now states explicitly that a finding from a harness's
  own review or a CI scanner is evidence, never the verdict.** Such a finding
  is handed to whichever Rig reviewer's ground it covers, which either
  promotes it to an ordinary blocker or drops it with a stated reason; the
  merge decision stays the gate's own verdict for the current head SHA, and an
  upstream tool that did not run — or reviewed a different commit — is not
  evidence at all. No change to orchestration, the verdict schema, reviewer
  specs, or the fan-out itself (RP-240).

### Fixed

- **A bootstrapped `upgrade` now records a deleted `PLAN.md`, so a later
  `init` does not recreate it.** With no manifest to read, `upgrade` already
  left a deleted `PLAN.md` deleted, but the manifest it wrote had no entry
  for it, and the next plain `init` read the path as never seeded and wrote
  it back. The path is now recorded under `kept` (RP-270).

- **The AGENTS.md region writes are hardened (RP-268).** `init` re-reads a
  foreign AGENTS.md immediately before appending the region and refuses —
  non-zero exit, the edited file left as it is, no manifest written, the
  rig files this run already installed left on disk — when it changed since
  `init` first read it, instead of overwriting the edit. An errno failure
  from the region write (EACCES on an unwritable repo root) is reported as
  `init`'s or `upgrade`'s own error message, not a raw Node stack. The
  atomic write masks the mode to `0o777` itself, so setuid, setgid and the
  sticky bit never reach the written file whatever a caller passes. A
  region append also clears a stale `kept['AGENTS.md']` manifest entry.

- **`decision-router` diagnoses a missing `origin/HEAD` instead of printing
  git's raw `fatal:` transcript.** A fresh `git init` checkout with no remote
  never sets `origin/HEAD`, and the default diff used to hand git's own
  "ambiguous argument" text straight to stderr; it now names the missing ref
  and points at `git remote set-head origin --auto` or `--base <ref>`, and
  still fails closed the same way (RP-239 A3).

- **`uninstall` no longer treats a user-owned `kept` path as a reason to keep
  the manifest.** A `kept` entry (e.g. a pre-existing root `CLAUDE.md` `init`
  found already in place and left alone) was never the rig's to begin with —
  `uninstall` only ever vouched for its bytes — yet `wouldDeleteManifest`
  counted it the same as any other `preserved` verdict, so a repository whose
  only preserved path was a kept file finished uninstall still reporting the
  rig as installed. Such a path is still listed as `preserved` with the same
  `'user-owned (kept by init)'` reason and its bytes are still left
  untouched; it just no longer keeps the manifest alive on its own, and the
  run now reports `outcome: "uninstalled"` in that case. A hook preserved
  because a _kept_ wiring file still references it is unaffected — that is a
  rig-owned file preserved for a different reason, and it still keeps the
  manifest exactly as before (RP-260).

- **`record-dispatch` no longer loses dispatch evidence silently when the
  controller session was started in a different checkout.** When the hook
  finds no run directory for its own checkout while another checkout's
  unattended flag is armed **in the same home** (the home `HOME`/`USERPROFILE`
  itself declares), it now prints one `record-dispatch:` line on stderr
  naming the checkout it checked; it still records nothing and exits 0. The
  `loop` skill states that a session must be started from the checkout whose
  run directory it declares (RP-287).

- **Every CLI subcommand now answers `--help` instead of erroring or falling
  into the wrong path.** `init`/`upgrade` used to exit 1 on `--help`,
  `doctor`/`memory` exited 2, `uninstall` suggested `-- "--help"`, and `setup`
  fell into the interactive-wizard refusal; every subcommand now prints its
  own usage and exits 0 with no side effects (wrong invocations keep their
  existing exit codes). `--json` always wins over `--help`: with `--json`
  present the help flag is neither honoured nor stripped, so
  `uninstall --json --yes --help` still refuses to run for real, exactly as
  1.0.1 already did — only without `--json` does `--help` short-circuit to
  usage text.
  `doctor`'s workflow-layer line no longer names an internal ticket id in its
  output; `upgrade` now names `create-agent-rig@<version>` (and the path
  inside the package) rather than an npx-cache path, and reports that the
  manifest was rewritten even when it wrote zero rig files.
  `docs/command-contract.md` gains `--help` as an additive, per-subcommand
  contract row (RP-239).

- **Concurrent dispatch writers into one run directory no longer corrupt the
  journal.** `append()` used to read the journal, compute the next sequence
  number, and write with no lock; two writers landing on the same sequence —
  which the dispatch-start/dispatch-end hooks above can do whenever reviewers
  launch in parallel — made `readRun` refuse that run permanently. `append()`
  now holds an exclusive, self-owned lock around the read-then-write (bounded
  wait, a stale lock reclaimed once through a second exclusive marker);
  running out of the wait is reported as a new `busy` failure, treated as a
  lost record rather than a stopped run. Reading a run takes no lock and skips
  a final line still being written (RP-225).

- **A Windows lock-file race is now told apart from a genuinely unwritable
  directory.** Opening a lock name whose previous file is still being deleted
  fails on Windows with EACCES/EPERM while `lstat` no longer sees it; this
  used to read as "the directory refuses writes" and lose the record as
  unusable. A one-file probe now decides: if the directory still accepts a
  new file, the lock name was only transiently pending and the writer keeps
  waiting within its bounded attempts; if the probe is refused too, the
  directory really refuses writes and the call still fails fast (RP-254).

- **A `gh` invocation from the queue or preflight can no longer hang past its
  case budget.** `github-issues.mjs` and `preflight.mjs` now bound every `gh`
  child process (10 s), throwing a named error (which command, its arguments,
  and the bound) on a real timeout; the current actor and the deploy check
  still fail closed / report `unknown` rather than throw. Only an actual
  `ETIMEDOUT` is reported as a timeout — a large-output kill
  (`ENOBUFS`/`SIGTERM`) or any other signal death is rethrown unchanged
  instead of being misreported as "did not complete within 10000ms" (RP-255).

- **A queue claim is now verified by reading the tracker back, not assumed
  from a successful write.** `claim()` takes the selection snapshot and
  refuses — as `claim-stale`, with no write — when the item moved since
  selection; after writing the transition it re-reads the item, and the claim
  is only recorded (`workflowClaim`) once the tracker's own status history
  (Jira) or label/event (GitHub) confirms it landed after that snapshot. On
  Jira no two controllers can ever both be verified from one snapshot; on
  `github-issues` that same guarantee holds only across different GitHub
  accounts — a race between two controllers under the same account is a
  stated, tested limit, not a guarantee (RP-220).

- **The dispatch usage readers are hardened against a symlink swap and a
  relative path, and two of their limits are now stated rather than silent.**
  After `openSync`, the file actually opened is compared against the
  preceding `lstatSync` by device and inode, rejecting a different file
  opened in the window between the two calls before its changed content is
  read (both the Claude transcript and the Codex rollout reader). A relative
  `agent_transcript_path` is now refused as `transcript-path-not-absolute`
  before it is opened, rather than read through a path that could resolve
  outside the expected transcript. Two limits are now documented in the
  hook's own header: the Codex `no-usage-records` reason is returned only
  once identity has matched and no `token_usage_record` names the thread —
  a matched record with no usable counter is `no-usage-counters` instead; and
  an absolute, non-UNC path is not proven local — a Windows mapped drive
  letter or `SUBST` alias can still denote a network location this hook has
  no detector for (RP-269).

### Generator repository (not a rig-facing change)

- Adds `test/helpers/unattended-flag-audit.ts` and
  `unattended-flag-leak-audit.ts`, wiring `vitest.config.ts` to fail a test
  that leaks a scoped unattended flag into the real home (RP-271); the same
  audit's teardown no longer misreads an outer test file's own flag as a leak
  from the nested vitest child `rig-run-dir-scrub.test.ts` spawns — the
  nested child now skips the audit under `RIG_SCRUB_TEST_CHILD`, since the
  outer run's own audit already owns anything it could leak (RP-296).
- The same nested-vitest-child theme, scoped to
  `test/template/dispatch-journal.test.ts` (RP-263).
- Test-only: bounds spawn-heavy test children (the `create`/Spec Kit suites)
  below their Windows case budget (RP-248).
- `packages/cli/src/commands/doctor.ts` gains an optional `guardRunner` test
  seam; production callers never pass it, so a real `doctor` run is
  unaffected (RP-261).
- `packages/cli/src/commands/uninstall.ts` gains a read-count test seam and
  drops one duplicate file read the code never used; the plan's own output is
  unchanged (RP-245).
- `docs/decisions/native-first-review.md` records a 2026-09-24 decision to
  keep the existing Rig reviewers/router/verdict contract rather than grow
  review behaviour, pending upstream Claude/Codex capability revalidation
  (RP-241).
- The secrets-lib linear-growth timing test now compares the minimum of
  several interleaved samples per input size instead of one wall-clock
  sample, so a single GC or scheduler pause on a shared CI runner no longer
  fails it; the bound and the property it checks are unchanged (RP-299).

## 1.0.1

**1.0.1 is a patch on the 1.0 line.** It closes guard gaps an unattended run
could use to rewrite the rulebook, fixes a `doctor` side effect, and moves the
reviewer tier of both harnesses to newer models. The 1.0 contract is
unchanged: no flag, JSON shape, exit code, verdict or outcome word, and no
manifest key is added, removed or renamed.

### Changed

- **The Claude reviewer tier runs on Opus 5.5.** `code-reviewer`,
  `security-scanner` and `failure-diagnostician` route to `claude-opus-5-5`
  (was `claude-opus-5`), effort `high` unchanged (RP-232).
- **The Codex reviewer tier runs on GPT-6 Sol.** The same three roles route to
  `gpt-6-sol` (was `gpt-5.6-sol`), reasoning effort `high` unchanged. Under
  ChatGPT-account auth, Codex CLI 0.156.1 dispatched it and 0.154.0 rejected
  the model id; versions in between were not tested (RP-233).

### Fixed

- **`guard-rulebook` judges the paths an `apply_patch` removes.** A
  `*** Delete File:` section, and the source of a `*** Move to:`, were never
  judged, so an armed unattended run could delete or move a rulebook file —
  including the guard itself (RP-214).
- **A miscased rulebook path is recognised.** `.Codex/config.toml` or
  `.AGENTS/…` passed where the lowercase spelling was refused, and on a
  case-insensitive filesystem the write landed on the real file. A miscased
  allow-list entry is refused like its canonical spelling (RP-215).
- **A Win32 trailing dot or space in a path component no longer hides a
  rulebook path.** Windows strips them, so `.claude./settings.json` is
  `.claude/settings.json` (RP-243).
- **A Win32 verbatim or device path no longer hides a rulebook path.**
  `\\?\C:\…`, `\\.\C:\…` and a `..` run above the drive root are judged as the
  plain path Windows writes to. A UNC or other device-namespace path that does
  not resolve under the repository root is refused while unattended rather
  than judged as outside the rulebook (RP-244). One case stays open: when the
  repository root is itself spelled as a UNC admin share, the local drive
  spelling of the same file is not caught (RP-246).
- **`doctor` no longer leaves an unattended flag in your home directory.** Its
  guard fixture armed the flag in the invoking user's real `~/.claude` as well
  as in its temporary home, and never cleared it (RP-238).
- **The workflow layer's seed declares the revalidation contract elevated.**
  `.rig/revalidation.json` was already protected from an unattended edit but
  was missing from the `elevated-paths` seed, so the gate sweep could not see a
  merge that rewrote it (RP-217).

### Generator repository (not a rig-facing change)

- The evidence-pointer check resolves a directory-qualified citation against
  that exact path instead of any file with the same name (RP-216).
- The package-manager CLI-start test bounds its child process and reports a
  timeout as one (RP-212); a credential-masking test no longer serialises 41
  fixture rewrites, which made it time out under sibling disk load (RP-218).

## 1.0.0

**The harness-configuration contract is frozen.** Nothing here changes what a
`create` or `init` installs in a way a 0.10.x rig would notice; what changes is
that the surface those commands present — their flags, their JSON shapes, their
exit codes, their verdict and outcome vocabularies, the manifest they write —
is now a contract with a stated deprecation policy, and a test suite that goes
red when the document and the code disagree. The major number says that, and
only that: from here, removing or renaming something in that surface is a major
bump, and adding to it is a minor.

The rest of this entry is what the rigs themselves gain, down to the last
section — which is the changes that stayed in the generator, named there so a
reader does not go looking for them in a rig.

### The contract

What a rig gains here is the promise, not a file: the document and its tests
live in the generator, and the section at the end of this entry says so.

- **The 1.0 public surface is stated, and so is how it may change** — what is
  promised, what is explicitly not, and what a deprecation costs (RP-184).
- **Seven correspondences keep it honest**, each red when either side drifts:
  the `upgrade` verdict union, the closed set of seven `doctor` check ids, the
  `setup` outcome values, the manifest keys a fresh `init` writes, the
  integrations declaration schema against a real `setup add`, the packed tarball
  carrying no third-party provider payload, and the CI Node matrix against
  `engines.node` (RP-184).

### Added

- **`failure-diagnostician`** — a read-only agent that reproduces a red check or
  a claimed defect on the current default branch and answers with one of six
  checked verdicts, so "is this still live?" is measured before work is planned
  on it (RP-195).
- **`diagnose`** — the Core skill that dispatches it, for a failure whose cause
  is not obvious (RP-195).
- **`skill-authoring`** — the Core skill for writing a new skill, with
  structural checks over the ones a rig ships (RP-195).
- **`plan-slices`** — the workflow-layer skill that cuts a large item into
  slices that can each be shipped on their own (RP-195).
- **`release-propose`**, and the `release-evidence.mjs` it reads through — the
  workflow-layer skill that proposes a release only from repeated,
  pointer-backed evidence, never from one bad run (RP-203).
- **`queue/propose.mjs`** — one root-safe entry point for filing a triage
  proposal, so a session standing in a subdirectory files into the project's
  real queue rather than a cwd-relative one that does not exist (RP-209).

### Changed

- **The gate-round cap defaults to three**, not two — one round to find, one to
  fix, one to confirm (RP-210).
- **The verdict vocabulary carries the diagnosis words** and an optional
  `classification`, so a diagnostician's answer is checked the same way every
  other gate's is (RP-195).
- **An escalation names the diagnostician's verdict.** The `loop` skill no
  longer escalates a failure as a bare stop; it carries the checked verdict that
  says whether the failure is live (RP-195).

### Fixed

- **The Definition-of-Done gate no longer leaks the run directory into its own
  checks.** `gate-stop-dod` passed `RIG_RUN_DIR` down to every configured
  command, so a project whose tests spawn the queue CLI wrote fixture records
  into the live run's trace (RP-207).
- **A closed issue can no longer push open work out of the GitHub queue.** The
  adapter asks for open and closed items in separate windows and says so on
  stderr when a window is capped (RP-208).
- **`upgrade --dry-run` exits 1 where the real run refuses** a symlinked
  manifest, instead of 0 (RP-206).
- **`guard-rulebook` no longer loses the path an `apply_patch` actually wrote
  to.** When a guarded prefix such as `.claude/hooks` is a junction or symlink
  to a directory inside the same checkout, the resolved spelling no longer
  starts with a protected prefix, and an unattended `apply_patch` through it was
  allowed. Both spellings are now compared. The four Claude edit surfaces were
  never affected, and a junction pointing outside the checkout already failed
  closed (RP-60).

### Rulebook

- **The revalidation detection contract is governance input.**
  `.rig/revalidation.json` decides whether preflight stops and what the scope
  fingerprint watches, and an unattended run could rewrite it. It joins the
  protected rulebook set — as the exact file, because `.rig/claims/` must stay
  writable for a SELECT to record its own baseline. The matching elevated-path
  declaration landed in this repository's own rulebook, not in the payload's
  seed (RP-61).
- **The independent-oracle invariant.** A test of a security, ownership or
  governance mechanism must not derive its expected result from the same
  production mechanism it checks; `code-reviewer` enforces it as a checklist
  item, and the rule says plainly that no hook can (RP-187).

### Generator repository (not a rig-facing change)

- `layers.json` is a declared elevated path of this repository. It is the
  manifest `init` installs _from_ — it names the paths of each layer and never
  names itself — so no rig receives it (RP-211).
- The Memory conformance probe, `scripts/memory-conformance.mjs`, reports a
  buffer overflow as what it is — a killed child — rather than as a child that
  could not start. The script is not packed (RP-206).
- The 1.0 contract document, `docs/command-contract.md`, and the seven
  correspondence tests that pin it live in this repository; what a rig gains is
  the promise they hold the commands to, not the files (RP-184).

## 0.10.1

**A fixes-only patch on 0.10.0, plus one narrowing.** Every other entry
corrects existing behaviour or states a rule the rulebook already follows;
nothing is added to what `create`, `init` or `upgrade` install beyond the
corrected files and the Node floor below, and no agent, skill, hook or routing
row is new.

### Changed

- **The Node floor is raised from `>=20` to `>=22`** (`package.json`'s
  `engines.node`), matching the only runtime every CI lane still tests — Node
  20 has been end-of-life since April 2026. The CLI still runs unchanged on
  any Node 22 or newer (RP-184).

### Fixed

- **`upgrade` no longer crashes on a directory where a rig-owned file
  belongs.** A tracked path that is a directory or another non-regular entry
  is reported as a conflict with a reason and left untouched, in `--dry-run`
  and `--yes` alike, instead of ending in an `EISDIR` stack trace (RP-189).
- **`upgrade` re-checks a leftover `AGENTS.md.rig-new` before removing it.**
  The file is removed only while it still holds exactly the rendered
  `AGENTS.md` bytes, so one edited after the plan was shown is kept, one
  removed in the meantime no longer crashes the run, and the closing notice
  reports a removal only when one happened (RP-202).
- **`upgrade --dry-run` exits 1 where the real run refuses** a non-file at
  `AGENTS.md.rig-new`, instead of 0 (RP-202).
- **The Stop gate's budget is measured on the monotonic clock.**
  `gate-stop-dod` computed its shared deadline from the wall clock, so a clock
  step lengthened or shortened it (RP-204).

### Rulebook

- `workflow.md` states the review-findings rule as a Core section of its own:
  a blocking finding closes by a fix the reviewer reads again, or by evidence
  the reviewer can re-check that its premise is false — with or without the
  opt-in workflow layer (RP-194).
- `check-premises` treats a claim about an external API, CLI or library as a
  premise: backed by a four-part record (version, authoritative source, date,
  quote or pointer), it holds or is `PREMISE FALSE`; without one it stays
  `UNVERIFIABLE` (RP-194).

### Generator repository (not a rig-facing change)

- `packages/cli/src/commands/integrations.ts` is a declared elevated path.
- `scripts/memory-conformance.mjs` names why a rig spawn failed — exit code or
  signal plus the child's error code — instead of a bare "exit 1" (RP-188).
- `docs/decisions/agent-roles-1.0.md` records the 1.0 agent-role targets; it
  is repository-local and not shipped.

## 0.10.0

Platforms: the packed release candidate is accepted on Linux, Windows and
macOS on Apple silicon (`scripts/release-acceptance.mjs`, dispatched on the
exact release commit; `e2e.yml` gains a `macos-e2e` job for it). Every CI job
now runs on a GitHub-hosted image; `e2e.yml` no longer has a runner switch.
On Windows, Spec Kit 1.0.8 rewrites `.claude/settings.json` and `.codex/config.toml` with CRLF line endings, so
`doctor` reports `rig-owned-files` as `warn` after Spec Kit setup there.
Ownership hashes cover exact bytes (`docs/decisions/raw-byte-ownership.md`), so
where a Codex MCP provider is also wired, `doctor` reports that wiring as
`drift` and a later `setup` change to a Codex MCP provider refuses with the
managed fragment for a manual merge instead of overwriting the file.

`doctor [--json]` aggregates Rig file integrity, installed guards, optional
workflow mechanisms, MCP wiring, pinned offline Spec Kit status and the
machine's custom Memory diagnosis. It preserves the existing versioned
`ok`/`warn`/`fail` contract and keeps connectivity and trust unobserved.

A new project gets an `implementation-agent` for the Green step of TDD, pinned
like the other roles (`claude-sonnet-5` / `gpt-5.6-terra`, `high`) in
`.claude/agents/` and `.codex/agents/`. Ordinary implementation no longer falls
to the unnamed general-purpose subagent, which remains for ad-hoc work.

Basic Memory is available as an optional, wiring-only MCP preview for Claude Code
and Codex. Rig records only its project MCP wiring; it never installs, updates,
inspects, synchronizes, or removes Basic Memory data. `uvx` remains a launcher
observation rather than a runtime, connectivity, or trust verification.

`setup` now offers a provider/harness wizard and delegates Spec Kit setup to
the pinned official CLI after an explicit plan and consent. Existing external
installations use `setup add spec-kit --adopt`; updates and removal use the
official integration lifecycle without destructive force. Spec Kit retains
its files and manifests; Rig records intent after authoritative status succeeds.

`setup apply` and `setup remove` manage explicitly selected Figma and Atlassian
MCP configuration through Claude Code's documented project config. Dry-run and
consent apply before changes; existing user entries are preserved. Ownership
hashes live alongside provider selection in `.rig/integrations.json`.
Authorization stays with the provider and harness. Codex uses whole-file
rendering from the installed release baseline and a rolling intent hash; a
manual edit refuses rather than being merged or overwritten.

**`AGENTS.md` is now the canonical rulebook; `CLAUDE.md` is a short
compatibility shim.** A new project gets the full rulebook text in
`AGENTS.md` and a `CLAUDE.md` that is just an `@AGENTS.md` import (Claude
Code's own import syntax) plus Claude-Code-specific notes — never a second
copy of the rulebook. This is not a claim that Claude Code always reads
`AGENTS.md` on its own: that support is version- and configuration-dependent,
and the shim exists precisely for the sessions where it is not active (see
`docs/decisions/agents-md-canonical.md` for what is verified and what is
not). Provider-specific wiring (`.claude/settings.json`, `.claude/agents/`,
`.codex/hooks.json`, `.codex/config.toml`) is unaffected.

Migrating an existing rig: `upgrade` treats both files as the ordinary
manifest-tracked paths they always were, with one deliberate coupling. An
untouched pair is replaced with the new shim/canonical split. A `CLAUDE.md`
or `AGENTS.md` the user edited is reported as a conflict and kept exactly as
edited, never force-shimmed or overwritten — and if the kept CLAUDE.md is not
already the `@AGENTS.md` shim, the reason also says it **shadows AGENTS.md**
(by Claude Code's own default, a `CLAUDE.md` is read _instead of_ `AGENTS.md`,
not alongside it) and names the fix. A file the user deleted stays deleted.
**Security fix, content-based since round 5:** CLAUDE.md is held back —
kept as its old, still-readable content, never replaced with the shim —
only when the on-disk AGENTS.md genuinely cannot serve as the rulebook:
absent, or present but carrying no non-empty `elevated-paths` block. A
CUSTOMISED AGENTS.md that still carries a readable block lets the shim
through — the shim then imports the user's own rulebook, which is the whole
point of it — and AGENTS.md itself stays a perfectly ordinary, quiet
conflict, because a customised `elevated-paths` block is this project's own
designed steady state, not a broken rulebook (an earlier version of this
rule keyed on AGENTS.md's verdict alone, which could not tell the two
apart). Without the hold at all, an unreadable AGENTS.md combined with an
untouched CLAUDE.md would silently install a shim over a rulebook that may
carry no `elevated-paths` declaration at all. Holding CLAUDE.md back
re-vouches it for its own current bytes — the same mechanism that lets a
later `upgrade` resolve cleanly — which means a later `uninstall` reads it
as rig-owned and unedited and **removes it**, not "leaves it in place" the
way an ordinary, never-vouched conflict does; the decision record's
uninstall column and a dedicated test cover this.

The one always-reachable remedy for a genuinely unreadable AGENTS.md:
`upgrade` WRITES the already-rendered content to a real sibling file,
`AGENTS.md.rig-new` (never recorded in the manifest, and appearing ONLY in
the genuinely held-back state — never for an ordinary, readable conflict),
instead of printing it to stdout for a verbatim paste — measured (gate cycle
3, round 3's own remedy) not to survive a real copy-paste byte-for-byte. Its
status (`would-write` / `identical` / `differs` / `unsafe`) is decided
entirely at plan time, so a dry run and a real run agree, and a symlink or
directory at the path is refused BEFORE anything else is written. `mv
AGENTS.md.rig-new AGENTS.md` is printed only for bytes this run wrote or
verified — for a pre-existing, differing rescue file the remedy is `rm` (or
restoring AGENTS.md some other way), never `mv`, since that file is not this
run's bytes. The instruction is the short, delimited, LAST thing the run
prints, not buried between the plan and the consent prompt. Once AGENTS.md
resolves and the rig is no longer held back, a leftover matching rescue file
is cleaned up and the run says so; unrelated clutter at the path (a stray
directory or symlink) on an otherwise healthy rig is never touched and never
mentioned. **Round 4, security disclosure:** `uninstall` removing CLAUDE.md
or AGENTS.md while the other of the pair is not a clean removal now says so,
naming which file stays and as what — a bare `- CLAUDE.md` line previously
did not. See `docs/decisions/agents-md-canonical.md`, "The remedy that
actually works", for what was measured and what did not work.

Pinned by `packages/cli/test/upgrade.test.ts`'s describe block "RP-186:
AGENTS.md becomes canonical, CLAUDE.md becomes its shim" (untouched pair,
edited/deleted each side, the shadow-note cases, the held-back cases, the
rescue-file state machine, the held-back uninstall case, and the re-derived
4×3 pristine/edited-with-block/edited-without-block/deleted grid across both
files), `packages/cli/test/uninstall.test.ts`'s pair-disclosure and
rescue-file tests, `packages/cli/test/cli-report.test.ts`'s CLI-boundary
tests for the rescue file (an independent oracle, never `plan.contents`) and
for the quiet, customised-AGENTS.md conflict, and
`test/e2e/agents-md-migration.test.ts` (the same migration, including the
rescue-file remedy end to end and the customised-rulebook case, against a
rig built from the actual pre-RP-186 payload).

**Breaking: the application skeletons are removed, exactly as 0.9.0
announced.** `create <dir>` no longer takes `--target` and no longer
scaffolds `aws-serverless` or `node-service` — there is one payload, the same
one `init` installs, and `create` is now a thin wrapper: `mkdir` → `git init`
→ that install → the pristine baseline commit. The product is a package
manager for repository-scoped Claude Code and Codex configuration, never an
application generator (owner ruling, 2026-09-13). The universal layer's
create-only "architecture group" (`.claude/rules/architecture.md`,
`guard-core-purity`, `guard-web-boundary`, and the monorepo-shaped
`CLAUDE.md`/`AGENTS.md` map) is retired along with it — it was an
application-shape promise a harness configurator has no business making.
`templates/agent-os/stack/*` (the node-ts and aws-cdk overlays) and
`templates/agent-os/init/*` (the override layer `init` used to shadow
`universal` with) are deleted; the init flavour's map and process-only scope
_is_ the universal layer now.

Migration for a repository this tool already generated: nothing breaks.
`upgrade` still recognises your rig, still refreshes the files it installed
and you did not touch, and still leaves your application code alone — it was
never part of any install set, before or after this release. A path from a
retired layer (an aws-cdk or node-ts rule, an architecture hook) gets a new
verdict, `retired`: never written, never deleted, dropped from the manifest,
and reported as no longer shipped — it is yours now. `upgrade`'s `--dry-run`
output and its summary line both show a `retired` count when there is one.
The full pre-0.10 migration path is pinned in `test/e2e/upgrade.test.ts` ›
"retires the deleted stack overlay, and preserves the application and the
process layer".

**Fixed: Codex rejected the `SessionStart` rules refresh.** `inject-rules`
printed plain text opening with `[agent-os]`, and Codex 0.154.0 was measured
failing the hook with `hook returned invalid session start JSON output`, so
that session started without the autonomy rules. The hook now prints one JSON object —
`hookSpecificOutput.additionalContext`, the shape both harnesses document —
carrying the same text, character for character, that Claude Code received
before. It also waits for that write to finish instead of exiting over it,
and a stdout failure other than an abandoned reader is reported on stderr
with a non-zero exit rather than looking like a healthy session
(`docs/decisions/session-start-wire-format.md`). That decision record now
ships with the hook that cites it — the process layer's manifest
(`layers.json`) had omitted it, so a generated rig received the hook's
citation but not the file it pointed at.

**Breaking: the workflow layer (queue/loop/pr-ship/run-state/journal/
revalidation/claim-records/PR-lifecycle helpers) is now an experimental,
opt-in install (RP-180).** A default `init`/`create` installs Lean Core only
— rules, gates, stop rules, the review-gate agents and their hooks — and
never the autonomous, cooperative multi-session machinery on top of it. Pass
`--layer workflow` to `init` or to `create-agent-rig <dir>` to install it too;
a rig that already has it keeps it on a plain re-run of `init` with no flag.
`RigManifest` gains a `layers` field recording the choice, and `upgrade`
refreshes only the layer(s) a rig recorded. Migration for an existing rig:
nothing breaks and nothing is deleted — a manifest written before this field
existed carries no `layers` key, and that absence is read as "every layer,"
exactly what every release before this one installed, so `upgrade` keeps
managing the workflow files a rig already has. Revalidation and claim-records
keep their existing behavior unchanged (RP-53's freeze through the RP-26 gate
on 2026-10-27) — this release only relocates their install-time layer.
`uninstall` (RP-181) needs no layer awareness of its own: it walks
`manifest.files` and `manifest.kept` directly, and those two records already
reflect exactly what a given install wrote, by construction — a Core-only
rig's manifest simply has no workflow-layer entries in `files` for
`uninstall` to find, and an inherited pre-0.10 rig's workflow files are
recorded in `files` exactly as every other installed path is (its manifest
carries no `layers` key, read as "every layer" the same way `upgrade` reads
it), so `uninstall` removes them under the same byte-hash check as anything
else it owns. Nothing about the layer split widens or narrows what
`uninstall` was already willing to remove.

**This repository's own node-ts conventions move out of the shipped
package**, into `scripts/dogfood/` — a repo-local overlay `sync-agent-os.mjs`
composes into this repository's own rulebook, same as before, just no longer
a template any generated rig receives.

### Added

- **Setup MCP ownership (RP-22)** uses one schema-v1
  `.rig/integrations.json` for intent and Claude entry hashes. The
  `list | add | apply | remove` commands replace the intermediate receipt
  and `setup verify` surface. See `docs/command-contract.md`,
  "setup integrations", and the command-level regressions in
  `packages/cli/test/integrations-intent.test.ts`. The published
  `setup --memory-root` interface remains compatible.
- **`uninstall [dir] [--dry-run] [--yes] [--json]`** removes what a rig
  installed, file by file, against the evidence `.claude/.rig-manifest.json`
  carries and nothing else: a path is removed only when its bytes on disk
  still match the recorded hash exactly (compared as raw bytes, never a
  UTF-8-decoded string — ADR-RP-003), the path is a plain file the whole way
  down from the repository root (never a symlinked ancestor or a symlink
  itself), and the path is itself one of the EXACT paths this release
  actually installs — a boundary drawn at a top-level directory would let a
  manifest pair almost any path under `.claude/`, `.rig/`, `docs/` or
  `journal/` with its true hash and have it removed. Anything under `.git` is
  refused outright, for the whole run, for any segment that NORMALISES to
  `.git` (case folded, a Windows alternate-data-stream suffix stripped,
  trailing dots and spaces stripped) at any depth — not only a literal
  top-level `.git` — regardless of the hash a manifest pairs it with; the same
  refusal covers a manifest that lists one path under both `files` and
  `kept`, which this tool's own writer never produces. An edited,
  already-deleted, foreign, `init`-kept, or otherwise unrecognised file is
  reported and left in place, and so is modified hook wiring
  (`.claude/settings.json`, `.codex/hooks.json`), which names the hooks still
  referenced — and so is a hook file such wiring still calls, even when that
  hook file's own bytes are pristine, naming the wiring file that holds it, so
  a kept settings file is never left pointing at a hook `uninstall` just
  deleted. The manifest itself is read, and later removed, through the same
  symlink-safe per-segment check every other manifest-owned path gets, never
  a plain lexical one. It prints the plan, then asks before removing anything
  — `--yes` up front, a prompt on a terminal, an outright refusal off one, and
  always required with `--json`, which never prompts, never deletes
  unattended, and reports an unplanned filesystem error (not only its own
  refusals) as the same one JSON object rather than a bare stack trace. The
  manifest is deleted last, and only once nothing was preserved: a CRLF
  checkout, an edit, or any other conflict keeps the manifest even after
  every removal that WAS planned succeeded, because the rig still owns bytes
  it did not remove and the manifest is the only record naming them. A run
  interrupted partway also keeps it and reports what finished and what a
  re-run still owes — including the manifest itself, whenever a clean re-run
  really would go on to delete it — so a repeat run is safe, and a repeat run
  that finds no manifest at all is a no-op, exit 0. `.rig/` itself is never
  removed, empty or not; the one manifest-owned file the rig installs
  directly inside it is removed like any other file when it is pristine.
  `--json` prints one JSON object and nothing else on stdout — `removed` is
  always what was actually deleted, and `planned` carries the plan's own
  answer regardless of outcome — documented next to the other command
  contracts in `docs/command-contract.md` ("## uninstall (RP-181)"). A
  successful removal names its own next step (`git add -A` and a commit) —
  `uninstall` never touches git history itself. Selected MCP wiring and
  delegated Spec Kit removal have their own lifecycle, `setup remove`;
  `uninstall` touches only files the Rig manifest names (RP-181).
- **`uninstall` re-verifies bytes twice more, and gains `--detach`.** A plan
  can go stale in the window a confirmation prompt sits in: each `remove`
  action now carries the plan's own recorded hash, re-read and compared
  immediately before that one file's removal — a mismatch skips that file
  (reported `preserved`, reason "changed since planning"), never aborts the
  run, and never deletes it. The manifest's own bytes are checked the same
  way at two points: once before the first removal (a mismatch refuses the
  whole apply, nothing removed) and once immediately before the manifest's
  own deletion (a mismatch keeps the manifest and reports an honest partial
  result — what finished, and that the manifest is what a re-run still owes).
  `--json`'s payload now names which of three outcomes a completed,
  non-dry-run reached — `uninstalled`, `partial`, `detached`; a `--dry-run`
  preview names none of them, since it has no end state to name — and folds
  any
  changed-since-planning path into `preserved` rather than a separate,
  easy-to-miss list. **`--detach`** performs the identical safe cleanup and
  then removes the manifest anyway, leaving every preserved (or
  changed-since-planning) path for the user and printing the complete
  handover list — it never forces away a conflicting or modified file, and
  there is no `--force`. A hook file a wiring file still calls survives even
  when that protection is only discoverable at apply time — a symlinked
  wiring file (whose referenced hooks cannot be safely read, so every owned
  hook is protected instead of a guessed subset) or one edited inside the
  confirmation-prompt window, re-checked immediately before the first hook
  removal, since hook files sort ahead of the wiring that references them.
  **Protection also now follows a hook's own imports to a fixed point**: a
  wired hook is not self-contained (`guard-bash.mjs` imports
  `.claude/hooks/lib/hook-input.mjs`, `.claude/scripts/stop-flag.mjs`,
  `.claude/scripts/lib/shell-tools.mjs`, …), and protecting only the
  directly-named hook while deleting what it imports left every one of
  those dying at module resolution with exit 1 — silently inert, since a
  `PreToolUse` hook that exits non-2 is non-blocking. Every REAL read this
  walk performs is gated by the same symlink-safe check every other read in
  this command gets, not the purely lexical containment alone: a hook file
  swapped for a symlink to an unbounded or blocking special file — reachable
  from nothing worse than `git clone`ing a hostile branch, before consent —
  no longer makes the walk's own read hang or exhaust the heap; the file
  stays protected regardless, since that is recorded before the read is
  attempted. A `kept` wiring file (a pre-existing `.claude/settings.json`
  `init` never took ownership of — the ordinary "starts from an existing
  repository" path) now protects its hooks too: it used to protect NONE of
  them, silently, because the pass that decides this read only `files`'
  hashes and a `kept` path has none. **The reason a protected hook reports
  now names WHY its wiring file survives, not only THAT it does** — a `kept`
  wiring file's hook used to say "which was preserved as edited" too, which
  is false (nobody edited it; the rig never wrote it), and told a
  contradictory story two lines apart from `.claude/settings.json`'s own
  "user-owned (kept by init)" verdict in the same report. It now reads
  "which init found already in place and never took ownership of"; a hook
  whose wiring file could not be safely read at all (itself a symlink) now
  says so ("which could not be safely read…") instead of "edited" too. A
  file reached only through another protected file's own import, rather
  than named by the wiring file directly, now gets its own reason wording
  naming the immediate importer, since the wiring file itself may never
  mention it at all. **A hook file that cannot itself be safely read (a
  symlink) now protects the conservative superset of every owned `.mjs`
  path, not only itself.** Two dependencies in the shipped tree have exactly
  ONE hook that imports them — `.claude/scripts/lib/secrets.mjs` (only
  `guard-secret-file.mjs`) and `.claude/scripts/unattended-flag.mjs` (only
  `guard-rulebook.mjs`) — so symlinking that one seeder used to drop the
  dependency's protection entirely: measured end to end through a real
  `git commit` and a fresh `git clone`, the credential guard went from
  blocking a credential write (exit 2) to dying at module resolution (exit 1,
  non-blocking for `PreToolUse`) once its own import was gone, wiring still
  in place and still claiming to enforce it. **The sweep that protects a
  dependency it could not trace now says so, instead of claiming it as a
  confirmed reference.** Reusing the "still referenced by … which was
  preserved as edited" wording for a swept-in path made the sentence that
  sounds most certain describe the files the command was least sure about:
  in one reproduced run, of 84 owned paths under one preserved wiring file,
  only ~7 were genuinely referenced by it, and ~30 were swept in by caution
  alone — including a test fixture no hook could ever import — all reported
  with the identical, fully-confident wording. A fifth reason string now
  names the file whose own unreadability triggered the sweep instead
  ("protected because `<file>` could not be read…"), and the plain-text
  summary adds a one-line roll-up — how many `preserved` paths were
  genuinely traced versus kept only as a precaution — once any are.
  Which wording a hook gets does not depend on where the unreadable file
  sits in the wiring file's own order: a hook the wiring names, or one a
  readable file imports, is reported as referenced or imported whether the
  precaution sweep ran before or after the command reached it. The sweep
  itself is also
  now narrower: it fires on a file that could not be SAFELY READ, never on one that is simply gone. Sweeping on absence bought
  nothing (an absent file has no imports that can fail to resolve, because
  the module that would make them is itself gone) and cost a real one: an
  ordinary "I turned this hook off by hand" deletion, with the wiring still
  naming it, used to turn 83 planned removals into 40 planned / 43
  preserved on a repository that had done nothing hostile at all. Two other
  apply-time-only fixes in the same area: the removal loop now re-reads a
  wiring file's bytes fresh, immediately before that file's own removal,
  instead of reusing a copy `protectedHooksFor` read before the loop even
  started (an edit landing in that window was previously missed); and a
  filesystem error surfacing from the new apply-time hook-protection re-check
  itself is now caught the same way `planUninstall`'s own errors are, so
  `--json` still gets its one promised object rather than a bare stack trace.
  A manifest key with more path segments than any real path this release ever
  installs no longer reaches the native path-join call that segment count
  could otherwise overflow — reported the same honest, per-path `preserved`
  way any other unowned path is (deeper than any path this release could ever
  own), rather than aborting the whole run, `--dry-run` included, through a
  message that used to claim the path "resolves outside" the repository,
  which was simply false for one that never left it lexically at all; the
  genuine `..`/absolute escape check is unweakened and still aborts the whole
  run exactly as before.
  Every ancestor check now makes two independent tests per segment, not one:
  the existing symlink/type classification, and a separate `realpath`
  containment check that does not read that classification at all — the
  second is what makes the containment guarantee hold for a Windows
  directory junction (or any future reparse-point kind) by construction,
  rather than resting on `isSymbolicLink()` reporting it correctly, which is
  the one part of this that a Windows-only test in the `windows-e2e` lane
  (`packages/cli/test/uninstall.test.ts`, gated by `onlyOnWindows`) actually
  measures — this repository's own development environment cannot build a
  junction to verify it directly. Also: a manifest segment with a very long
  run of trailing dots or spaces no longer costs quadratic time to
  normalise (a hostile committed manifest could otherwise hang
  `uninstall --dry-run`); `rigOwnedPaths` reads the bare install-manifest
  list rather than rendering every template's content just to learn which
  paths exist.

### Generator (not a rig-facing change)

**Generator-only (RP-178): nothing a newly scaffolded project receives changes.**
No file under `templates/` moved. This entry records what changed inside the
generator's own repository, ahead of 0.10.0.

- **The speculative policy-declaration library and its benchmark are gone.**
  `packages/cli/src/policy/` (a declaration schema, registry, decision-record
  format and per-harness adapters, RP-36/RP-76) and
  `scripts/policy-benchmark*.mjs` (the child-process benchmark that measured
  it) shipped nothing a CLI command, an installed hook, or the sync scripts
  ever called — its own module header said so. Removed as dead code, along
  with `contracts/session-messaging/` (its sole remaining consumer) and the
  vitest `benchmark` project. RP-157, RP-160 and RP-161 are closed by
  deletion rather than by fix, since all three findings were against this
  unreachable surface; the consumer graph behind each deletion is on pull
  request #227.
- **`docs/compatibility.md`** replaces the removed framework's claim to be a
  compatibility check: a Claude Code × Codex × capability matrix — every
  wired hook, the Windows command strings, skills/agents delivery, and the
  optional external-subsystem contract — with one status vocabulary for the
  matrix (SUPPORTED, DEGRADED, UNSUPPORTED, NOT-APPLICABLE, UNVERIFIED).
  `test/template/compatibility-matrix.test.ts` refuses a status outside it,
  a measured status without a test pointer, and a pointer whose test file is
  gone or no longer contains the quoted test name. Windows is stated as
  measured: the Claude Code wiring and most Codex `commandWindows` scripts
  are UNVERIFIED there.
- **`test/template/guard-acceptance.test.ts`** invokes the retained
  `PreToolUse` guards through the real `.claude/settings.json` /
  `.codex/hooks.json` wiring strings on POSIX, with one allowed and one
  denied fixture per guard for each harness that wires it, in the payload
  shape that harness sends (Codex edits arrive as `apply_patch`); the denied
  one must exit exactly 2 and name its reason. It is the wiring a generated
  project actually runs, not a parallel path. The guard list is derived from
  the two wiring files, so a newly wired guard with no fixture and no
  reasoned exception fails the suite, and so does one without a
  `docs/compatibility.md` row. `guard-subagent-model` is Claude-only and
  runs through the Claude Code wiring alone.
- **Meta-tests that pinned shape instead of behaviour were removed or cut
  down to the assertion that survives review as real**, each with its own
  reason recorded in the pull request: a citation count nothing rereads
  (RP-82, `generator-neutrality.test.ts`), an exact skip-site count that
  named the deleted benchmark files, and the project-count/ordering
  assertions that named the deleted `benchmark` vitest project.
- **RP-110: the CI spawn-baseline diagnostic is removed** from the
  `windows-smoke` job. It measured bare `node` startup, which stayed flat
  across a red run and its green rerun while their wall clocks differed by
  roughly half, so it read "healthy" on the run it was built to diagnose — a
  diagnostic that argues against the correct conclusion is worse than none.
  No replacement baseline was added, per the ticket's own accepted
  resolution.

## 0.9.1

**A patch, numbered by the owner.** Every entry corrects existing behaviour;
two of them (RP-182, RP-59) do it by recording or reporting something new.
Nothing is added to what `create`, `init` or `upgrade` install beyond the
corrected files, the contract version stays `1.0`, and the application
skeletons remain deprecated and scheduled for removal in 0.10.0 exactly as
0.9.0 announced.

### Fixed

- **`init` records the files it kept.** When `init` finds a payload path
  already present and leaves it alone, the manifest now records that file's
  hash under `kept`, so a later `upgrade` can say whether the file is
  unchanged or edited since `init` found it instead of reporting it with no
  history (RP-182). A manifest with nothing kept is written exactly as
  before.
- **`memory load` passes Memory a deadline of its own.** A `load` that names
  no `--timeout-ms` gets `--timeout-ms 45000` appended, below the rig's 60 s
  kill. A well-formed `--timeout-ms <value>` pair raises that kill to the
  value plus 15 s when that is above 60 s, capped at Node's timer limit of
  2 147 483 647 ms; any other spelling passes through unchanged. `doctor`'s
  arguments are untouched. The README example adds `--cwd .`, which the Memory
  owner names as part of Memory's own contract (RP-183).
- **`reconcile-external-prs.mjs` works on a `gh` that does not serve
  `authorAssociation`** from `gh pr list`: the association is fetched
  separately and kept only when it answers for the same pull request, and a
  failed lookup leaves those pull requests untrusted rather than failing the
  sweep. A failure now names the one cause the evidence shows, with terminal
  control sequences and credential shapes removed from the detail (RP-99).
- **The queue reports a Blocks link the ticket body says was removed but the
  tracker still carries** — a body line of the form
  `The Blocks link A -> B is removed` — as a `link-contradicted-by-body`
  hygiene finding (RP-59).
- **A Jira triage proposal with a long `change` is filed, not refused by the
  tracker.** Jira rejects a summary over 255 characters; the summary is now
  cut to fit and the full text stays in the description (RP-121).

### Generator CI (not a rig-facing change)

Test-fixture cleanup goes through one bounded-retry helper, and an audit holds
every other recursive removal and every in-repository fixture to a written
reason. The four child-process time bounds are measured inside the child, and
the package-manager CLI-start cases carry their own measured budget. The e2e
installs run in a vitest group of their own, so they no longer compete with
the template tests on the Windows full-suite runner (RP-158).

## 0.9.0

**The harness ↔ Memory boundary is executable, and the rig is a consumer of
Memory rather than a host for it.** The CLI gains a `setup --memory-root
<checkout>` command that records the Memory executable in a machine-scoped
subsystem manifest after a `--version --json` handshake, and a `memory
<doctor|load>` command that runs the registered executable through that
handshake and refuses a foreign contract major with exit 4 before any verb
runs; the CLI itself answers `--version --json` with its name, version and
contract version. These are commands of the tool, not files in a project: the
manifest is machine-scoped and nothing Memory-related is added to what
`create`, `init` or `upgrade` write into a project. None of this puts
Memory code inside the rig: the executable is spawned across a process
boundary and only its handshake is parsed (`docs/command-contract.md`, "The
version handshake"; `docs/decisions/memory-rig-boundary.md`).

**Deprecated: the application skeletons.** `create <dir> [--target <name>]`
still scaffolds `aws-serverless` and `node-service` in this release, unchanged, and they are
**scheduled for removal in 0.10.0**. The product boundary the owner fixed on
2026-09-13 is a package manager for repository-scoped Claude Code and Codex
configuration — `init` into an existing repository, `upgrade`, `doctor`, the
Memory handshake — and application scaffolding is outside it. Take `init` for
a new project's rig; a skeleton generated today is yours and stays yours, but
`upgrade` will not carry skeleton files forward once they are gone.

**Numbered a minor by the rule at the top of this file**: two new commands and
a new payload are additive.

### Added

- **`setup --memory-root <checkout> [--memory-ref <sha>] [--dry-run]`** and the
  machine subsystem manifest it writes (`~/.config/create-agent-rig/subsystems.json`,
  `%APPDATA%` on Windows) — RP-147. `upgrade` re-runs the same derivation when a
  manifest exists, so `installedVersion` follows the executable the root holds.
- **`memory <doctor|load> [args…]`** through the registered executable, with the
  handshake first and Memory's answer passed through unchanged; `--version
--json` on the rig bin — RP-19. Exit codes on that surface: 0 unsupported /
  absent, 1 integration-failed, 2 invalid invocation, 3 prerequisite unmet, 4
  foreign contract major.
- **Role-specific subagent routing** in the payload: one routing table
  (`templates/agent-os/subagent-routing.json`) pins each reviewer's model and
  effort for both harnesses; the Claude agent specs carry the pins, the Codex
  profiles are derived from the same table, and two Claude Code hooks —
  `guard-subagent-model` (refuses a call-site `model` override on a pinned
  reviewer) and `warn-subagent-routing` (says so at session start when an
  effort override is in force) — are wired in `.claude/settings.json`
  (RP-166, RP-173; `docs/decisions/subagent-routing.md`).
- **`preflight` fails on an unreadable configured queue** instead of selecting
  from nothing (RP-56).
- **Concurrent sessions on one machine** — the ruling on what shared state
  they may touch, and a bounded rename retry so a Windows gate-round counter
  is not lost to a transient lock (RP-120; `docs/decisions/concurrent-sessions.md`).
- **A mechanical release preflight**, `node scripts/release-preflight.mjs`,
  for the step the owner types by hand (`docs/releasing.md`).
- **The Rig-side conformance runner** for the Memory boundary,
  `scripts/memory-conformance.mjs --from <checkout> --json`, and the contract
  schemas under `contracts/conformance/v1/` (RP-13) — generator repository
  only, never delivered to a rig; the authoritative cross-repository run lives
  in the private Memory repository and checks this one out at an exact SHA.
- **The policy benchmark** (`docs/policy-benchmark.md`, RP-111): adapter-process
  evidence for both harnesses on an immutable snapshot of the tree. It remains
  in 0.9.0; whether it stays is a 0.10.0 decision.

### Fixed

- **`edit-input`** — an unreadable `tool_input` is a refusal on every edit
  surface, never a clean edit (RP-85); a widening `--allow` entry no longer
  leaves an unattended run with no flag on disk, and the `loop` skill verifies
  the flag armed instead of trusting that it did (RP-103).
- **Capability coverage** — the policy capability contract names exactly what
  the code covers, and the two silent passes it had are closed (RP-36); policy
  validators read own-and-enumerable record fields (RP-153).
- **Windows** — the node-service skeleton's static-dir tests use a native file
  URL (RP-168); the e2e harness spawns package managers and file checks on
  Windows (RP-169); the one PowerShell case carries its own measured budget
  (RP-162); the benchmark's guard-spawning cases are classified UNVERIFIABLE
  on the hosted Windows image rather than reported green on nothing (RP-111),
  and the Windows governance fixtures are set up under a bound that names the
  stage that timed out (RP-172).
- **Repository scans skip sibling worktrees** under `.claude/worktrees/`, so a
  second checkout is no longer reported as this one's drift (RP-155).

### Generator CI (not a rig-facing change)

The pull-request path runs on GitHub-hosted runners only: in `ci.yml`, `ci`
and the two template checks on Linux and `windows-smoke` (the CLI's unit
project) on Windows; in `e2e.yml`, the Linux `e2e` job — the full suite with
the e2e installs and the benchmark — when the pull request touches the CLI,
the templates, the e2e harness or that workflow. The full suite on Windows
runs in `e2e.yml` on master, nightly and by dispatch only
(`docs/runners.md`).

## 0.8.0

**Three stale second copies, spread over three payload files a rig obeys,
described the mechanisms behind them wrongly — and each fix is a deletion.** A
count and a path list, both in `.claude/rules/autonomy.md`, and a paraphrase of
that same path list in `loop/SKILL.md`, which ships in both harnesses' copies.
Every one of them was a second writing of a fact the code owns, and every one
had drifted from its source while the suite stayed green.

**The `templates/agent-os/` payload gains no file and loses none**, measured
tarball to tarball — `npm pack create-agent-rig@0.7.1` unpacked, against this
release's own `npm pack`. That payload is the same 95 files either way, and
exactly three of them differ in content. ⚠ The tarball as a whole is **not**
unchanged: it grows by eleven files, and the section below names which and why.

**Numbered a minor by the owner's call, not by this file's rule.** The rule at
the top — additive is a minor, a fix is a patch — makes this delta a patch,
because nothing is added to what a project installs. It ships as `0.8.0`
because the owner's milestone of that name closes here and the number was fixed
before the delta was measured. Recorded rather than reconciled, the way `0.3.2`
is recorded above: a consumer on "I only take minors" receives three corrected
documents and no new capability.

### Fixed

- **`.claude/rules/autonomy.md` stated a blind-spot count `guard-secret-file`
  had outgrown.** The Never bullet said the guard's header "states the four
  blind spots"; the header had been raised past four in `51402e99`, and the
  stale copy shipped in 0.6.1, 0.6.2, 0.7.0 and 0.7.1 — a security rule
  describing its own mechanism wrongly for four releases. The fix is not a
  corrected number, which would only restart the same clock: the prose states
  no count and points at the header, and `README.md` moved with it for the same
  reason. Pinned in the generator's `test/template/guard-secret-file.test.ts`
  (absent in a generated rig) › "no live rulebook document restates the guard’s
  limit count" and › "the rule and the README still send the reader to the
  guard’s own header".

- **The same file re-listed the paths `guard-rulebook` protects, and its list
  was incomplete.** The enumeration of trees an unattended run may not edit
  omitted `.claude/doctor-exemptions.json`, which the guard does refuse. It is
  replaced by a pointer to `RULEBOOK_PREFIXES` in
  `.claude/scripts/unattended-flag.mjs` — the set the guard judges an edit
  against — so there is one spelling of it rather than two. One fact that
  pointer cannot carry is stated beside it, because it does not follow from the
  set: the checkout board selector is refused **even when an item's allow-list
  names it**.

- **`loop/SKILL.md` paraphrased that set too, in both harnesses' copies.** The
  step where a session composes an allow-list summarised the protected rulebook
  in prose, so the one moment the set is read in anger was the moment it was
  read from a summary that had already drifted. It now names
  `RULEBOOK_PREFIXES` and says to open it. Both copies carry the change — the
  Claude skill at `.claude/skills/loop/SKILL.md` and its Codex projection at
  `.agents/skills/loop/SKILL.md`.

### Inside the generator, and not inside a rig

`packages/cli/src/policy/` is new — a typed policy declaration, a registry, a
decision-record schema and one adapter per harness. Its compiled output adds
eleven files to the published tarball, 245 → 256. **No command imports it**, so nothing a
project scaffolded from this release does comes from it. What such a project
does get from this release is the three corrected documents above — and an
installed 0.7.1 rig still needs `create-agent-rig upgrade` to receive them —
which is a necessary condition and not a sufficient one, because a rig whose
owner has edited one of those three files is handed a conflict to merge rather
than an overwrite.
This module is named here only because a reader diffing the two tarballs sees
eleven new files and is owed the reason they are not part of that answer.

`templates/release-ledger.json` carries `0.7.1` at `52e879b6`, the commit it was
published from, read from `npm view create-agent-rig@0.7.1 gitHead` and verified
an ancestor of `master`. `templates/hash-history.json` is regenerated from it and
now covers eleven releases, `0.2.0` through `0.7.1`, so `upgrade` can tell an
untouched file from an edited one in a rig installed from 0.7.1.

## 0.7.1

**The gate could not be run on work that has no queue item.** `pr-ship` names
owner-directed work and hotfixes with no item as a legitimate path — step 4
tells the fan-out to declare it and have the reviewer skip the item-contract
check openly. Step 1 then made that path unexecutable: it called
`revalidate.mjs` with an unconditional `--ticket`, and the script refused
without one. A newly scaffolded project inherited a rulebook that contradicted
itself at the one checkpoint before every PR, so the first hotfix in a fresh rig
had nothing it was allowed to do. Found downstream while integrating published
0.7.0.

A patch: no file is added or removed, no new dependency, and the public CLI of
the generator is untouched. What changes is one flag on one internal script and
the skill step that calls it.

### Fixed

- **`revalidate.mjs` BEFORE_PR now has two modes, and neither is inferred.**
  `--ticket <key>` is unchanged, including the mandatory claim comparison.
  `--owner-directed` runs the same default-branch drift comparison for work
  with no item, reaching no tracker, no adapter and no claim record — so it
  needs no tracker credentials. Passing both flags, or neither, is exit 1: a
  mode chosen by absence is a mode nobody reviewed.

  It is not a lighter checkpoint. A default-branch change under a path the
  branch touches, or one a `check-premises` record cited, holds with the same
  exit 2. What it drops is the claim comparison, because work with no item has
  no claim to compare, and it records `ticket: null` rather than inventing an
  id.

  **Four refusals keep it from becoming a bypass** — exit 1, nothing
  journalled: when the run carries an unresolved `revalidationHold`, when the
  run declares a take-up, when the branch touches a tracked
  `.rig/claims/*.json` in any direction (added, modified, removed or renamed),
  and at `BEFORE_CLOSE`. The first is the one that makes re-running a held or
  `UNVERIFIABLE` ticketed call in this mode a refusal rather than a way past
  it; the run's stop inputs are read fail-closed, so an unreadable
  `state.json` refuses instead of reading as an empty run.

  An owner-directed HOLD is answered the same way a ticketed one is, with
  `revalidate.mjs outcome` at the same point, passing `--owner-directed`
  instead of `--ticket`. It addresses the detection by mode, since that
  detection carries no ticket to name.

  ⚠ Its stated limits, because a governance mode is trusted as far as it is
  described. Nothing can prove an item does not exist. With no `RIG_RUN_DIR`
  there is no run state, so the hold and take-up refusals cannot fire — the
  command says so on stdout and in `evidence.runState` rather than reporting a
  clean check. The claim refusal reads the branch diff, so a record already on
  the default branch or not yet committed is not seen. And `--base` is the sole
  authority for the verdict here, the claim comparison that would otherwise
  survive a wrong base being absent.

- **`pr-ship` step 1 states both paths**, and step 4 now spells the words the
  fan-out is launched with — `no item — owner-directed` — and says that this
  skips the item-contract check and **nothing else**: the checks, the routing,
  the security, code and prose/governance reviews, the coverage check and the
  DoD all still run.

## 0.7.0

**A durable claim record under the revalidation 0.6.2 already had, and the
governance fixes that followed it.** 0.6.2 could already re-check at a
checkpoint whether the branch about to ship is still the branch the run took
up. What a newly scaffolded project gains here is the layer under that: a
content-blind record of what was claimed, so the re-check no longer rests on
the run's own take-up snapshot. The public CLI is unchanged — no new command,
no new flag, no new dependency.

**Numbered a minor deliberately.** The rule at the top of this file is that
additive is a minor and a fix is a patch, so that "I only take minors" stays a
usable policy. **Five** files land in a generated rig that the published 0.6.2
does not contain — the four listed under Added, plus
`.claude/scripts/lib/shell-tools.mjs`, the shared shell-tool list the Never-tier
guards read. One of the five is a config file the project owns. Shipping that as
a patch is the case the rule exists to prevent.

### Added

- **Content-blind revalidation claims.** A run records what it claimed at each
  checkpoint and compares it later without copying the tracker's content, so the
  re-check does not depend on the run remembering correctly. A generated project
  receives `.claude/scripts/lib/claim-records.mjs`,
  `.claude/scripts/lib/revalidation-evidence.mjs`, `.rig/revalidation.json` and
  the decision record `docs/decisions/content-blind-revalidation.md`.

### Fixed

- **The Never-tier guards, and the kill switch they carry, run on every shell
  surface — where before they ran on one.** They were wired under a single tool
  matcher, so a second shell surface reached none of them: a force-push of a shared branch, a filesystem wipe and a
  pre-commit bypass all ran there with the brake armed. The guards now read one
  shared list of shell tools rather than each comparing its own literal, and the
  tests spawn them on every entry in that list instead of checking the wiring
  alone — which is how the gap survived its own test suite.

  ⚠ Running is not the same as covering, and the limit is stated where the list
  is. The rules match a command NAME, so they refuse an operation only in that
  spelling: with the brake armed, `gh pr merge …` is refused on both surfaces
  while `gh.exe pr merge …` and `Remove-Item -Recurse -Force C:\` are not. That
  bound belongs to the rule set rather than to the matcher — the `.exe` spelling
  was allowed on the original surface too — and it is unchanged by this
  release.

- **A shell command the two shell guards cannot read is refused, where it used
  to be allowed.** `guard-bash` and `block-no-verify` read the `command` a hook
  hands them on a shell tool, and asked only whether it was a string. A command
  that was **there** in some other container — an array of argv words, an
  object — failed that test and returned _allow_ before the kill switch was ever
  consulted, so restating a forbidden command in another shape stepped over an
  armed brake. Those two guards now decide the three outcomes in one shared
  place: an **absent** command still allows, because there is nothing to judge;
  a **string** is inspected as before; a command that is present in a shape they
  cannot read is **refused**, naming the shape they expected.

  ⚠ The scope is those two guards, and it is narrow on purpose — it is **not** a
  repository-wide ruling on the word `command`. `guard-secret-file` reads an
  `apply_patch` `command` that is a _list of strings_, exactly the shape this
  contract calls unreadable, and it is right to; routing a third guard through
  the same place without checking what its tool actually sends would start
  refusing input another guard exists to read.

  ⚠ Two further limits. This changes only the unreadable case — the name-exact
  bound described just above is untouched, and an absent field remains fail-open
  on purpose, since a guard that blocked when handed nothing would be turned off
  within the hour. And the **edit** surfaces are not part of this: what
  `.claude/hooks/lib/edit-input.mjs` does with a `tool_input` it cannot read is
  unchanged by this release.

- **An adapter it cannot read is `UNVERIFIABLE`, not a stack trace.** A
  revalidation whose queue adapter could not be reached exited on a raw Node
  stack trace, which a caller could read as noise rather than as a hold. It now
  takes the same hold path a real drift takes and never returns a pass. The
  reason it prints is withheld whenever it carries userinfo — as a class, not as
  a list of spellings, after two rounds in which each fix closed the form just
  found and left the next one open. A queue configuration that cannot be
  resolved at all is a refusal with a readable message rather than a crash.

- **The instruction surface no longer cites this repository's backlog.** The
  `loop` and `pr-ship` skills and the Node/TypeScript stack rule carried ticket
  identifiers, commit SHAs and PR numbers from the tracker that built them —
  provenance a downstream reader cannot open, in artifacts whose only job is to
  instruct. A mechanical check now scans every layer's rules, skills, agent
  specs and top-level instruction files and fails on a backlog identifier,
  without banning those letters repository-wide.

  ⚠ Scoped deliberately, and the scope is not the whole rig. Two of the check's
  exclusions ship: the `.claude/scripts/**` and `.claude/hooks/**` trees, whose
  citations are comments addressed to whoever edits the mechanism rather than
  instructions the agent follows, and `docs/decisions/`, where a record's whole
  job is to say what happened. Together **86 citations across 27 files** still
  arrive with a generated project — 78 in the first pair, 8 in the records.
  Whether they are the same defect is a live question this release does not
  settle.

- **Evidence pointers are checked rather than trusted.** A pointer of the form
  `file › "test name"` is what keeps a claim about a mechanism honest; several
  named tests that had been renamed or moved. A check now resolves them, and a
  pointer into a suite a generated project never receives has to say so.

  ⚠ Its coverage is partial and it states that itself: it reads a citation's
  names from the line the file is named on and the two after it, and resolves a
  target by basename, so a test moved to another directory still passes. A green
  run means no citation it read has gone dead — not that every pointer was
  verified.

- **The `loop` skill now describes how the run directory actually reaches each
  command.** It had described a directory most of its own commands could not be
  told about, so a reader could journal into one place while a check looked in
  another. The correction is to the skill's text, not to the plumbing: the two
  commands that take it as an argument rather than from the environment are now
  named, and a correspondence check walks every script rather than a list
  somebody maintains.

### Documentation

- `docs/command-contract.md` records what the CLI promises and which of its
  commands conform today. Generator-only; it does not ship into a rig.

## 0.6.2

**Patch hardening for the Agent OS shipped by 0.6.1.** This release closes six
downstream-found governance and transport defects without changing the public
CLI or adding a dependency.

### Fixed

- **A UTF-8 BOM on a hook's stdin no longer disarms it.** PowerShell prepends
  one on some Windows hosts, `JSON.parse` throws on a leading U+FEFF, and every
  hook resolved that to its documented fail-open — so a well-formed refusal
  became an allow. On such a host all eight hooks failed open together,
  `guard-bash` among them, which carries the Never tier and the kill switch.
  They now read through one shared `.claude/hooks/lib/hook-input.mjs`. Pinned in
  `test/template/hook-stdin.test.ts` › "blocks the same command when PowerShell
  prepends a UTF-8 BOM" and › "reads stdin through the one shared reader, in
  every hook that reads it".
- **Windows 8.3 short paths no longer hide a rulebook edit from the guard.**
  `realpathSync` normalises separators but leaves a short name (`RUNNER~1`,
  `SERHII~1`) unexpanded, so a checkout reached by two spellings hashed to two
  unattended-flag names and compared as two directories. Both
  `guard-rulebook` and `unattended-flag` now canonicalise with
  `realpathSync.native`. Pinned in `test/template/unattended-flag.test.ts` ›
  "scopes the flag by the checkout, so two spellings of one directory arm one
  file".
- **Codex hooks carry the canonical repository root in `CLAUDE_PROJECT_DIR` on
  POSIX and Windows.** A session started in a nested directory therefore judges
  a rulebook edit against the checkout the hook came from. Pinned in
  `test/template/codex.test.ts` › "anchors a nested-cwd Codex rulebook edit to
  the canonical repository root"; the same test file decodes and checks the
  Windows command.
- **Jira retry is limited to safe reads and the semantically read-only search
  POST.** Comment, transition, issue-create and issue-update mutations return
  the first ambiguous transient failure instead of replaying the write. Pinned
  in `test/template/queue-jira.test.ts` › "does not retry %s" and › "retries a
  semantically read-only search POST after a 429".
- **`.claude/doctor-exemptions.json` is protected as rulebook input.** An
  unattended edit is refused unless the current item's allow-list names that
  exact file. Pinned in `test/template/guard-rulebook.test.ts` › "allows doctor
  exemptions only when the item names that exact rulebook file" and the guarded
  path table in the same suite.
- **`lastCompletedTier` is explicitly repository-global across board switches.**
  A selector change cannot reset the spacing brake and admit a second elevated
  mechanism change in the same checkout. The ruling is in
  `docs/decisions/spacing-rations-mechanisms.md`, pinned by
  `test/template/queue-board.test.ts` › "keeps completed-tier spacing
  repository-global when the active board switches".

## 0.6.1

**Security and upgrade hardening for the Agent OS shipped by 0.6.0.** This patch
closes the rulebook, unattended-run and queue-board gaps found while upgrading a
live generated repository; it adds no dependency and changes no public CLI
command.

### Security

- **`guard-rulebook` now covers the whole shared rulebook and symlink aliases on
  either side of the comparison.** `AGENTS.md` and `.codex/hooks.json` are
  protected alongside the Claude files. Checkout roots and payload paths are
  judged in both their selected and canonical spellings, including a
  payload-only alias.
- **Queue board names containing terminal control characters are rejected before
  selection, diagnostics or selector writes.** Ordinary names, including names
  with spaces, remain valid; ANSI, OSC, C1 and DEL bytes from repository-owned
  `queue.json` keys can no longer repaint terminal output.
- **Unattended authorization is checkout-scoped.** Concurrent worktrees derive
  distinct flag paths from canonical checkout identity, legacy machine-wide
  state fails closed, and migration or cleanup refuses when any armed flag cannot
  be removed instead of reporting a partial disarm as success.

### Fixed

- The generated prose-reviewer exception for upstream-only tests now applies
  only to manifest-proven generator snapshots and expires on local drift. This
  keeps intentional generator test references available without turning a dead
  reference in an edited downstream rulebook into a pass.

## 0.6.0

**The loop now checks its premises against the tracker at three points, and
the rulebook cannot be edited from an unattended run.** Everything below is what
a newly scaffolded or `init`ed project receives.

**The released-hash table no longer depends on tags** (AR-35). It is built
from `templates/release-ledger.json` — the commit each version was published
from — so it now carries 0.5.0's bytes, 0.4.0's real bytes (the stale `v0.4.0`
tag is reported and ignored) and a 0.2.0 row; the consequence 0.5.0's notes
state for a rig upgraded without a readable manifest is closed for every
release the ledger records. This release itself is excluded, as every release
being prepared is: commit `.claude/.rig-manifest.json`.

### Added

- **Revalidation at SELECT, BEFORE_PR and BEFORE_CLOSE** (AR-133, AR-134,
  AR-135, AR-136). `.claude/scripts/revalidate.mjs` compares the item the run
  took against the tracker's current state — at selection against this run's
  take-up, before a PR against the item and the default branch, and before a
  close against the item's fields and its dependants — and every point records
  one evidence shape in the run directory; `revalidation-report.mjs` reads them
  back. A close now proves it transitioned rather than reporting the write. The
  points themselves have one spelling, `.claude/scripts/lib/revalidation-points.mjs`,
  and the `loop` and `pr-ship` skills are checked against it in both directions
  (AR-137).
- **`guard-rulebook`** (AR-51): a `PreToolUse` hook that refuses an edit to the
  hooks, their wiring, `.claude/queue.json`, the queue adapters, the router, the
  gate sweep, the rules or `CLAUDE.md` while the unattended flag the `loop` skill
  writes at claim time is on disk (`.claude/scripts/unattended-flag.mjs`), unless
  the item's allow-list names the path. Attended sessions are untouched. Its
  header states its limits, each one under test in the generator.
- **`doctor`** (AR-5): `node .claude/scripts/doctor.mjs` reads
  `.claude/.rig-manifest.json` and reports every hook the project owns — bytes
  that differ from what the generator installed, or no manifest entry — that has
  no `<hook>.test.mjs` beside it. Exemptions are an explicit list with reasons in
  `.claude/doctor-exemptions.json`, a file the project writes (none ships); a
  doctor that looked nowhere never says GO.
- **Fan-out coverage is checked, not just recorded** (AR-79, AR-118): `pr-ship`
  compares the reviewers that answered against the route the router gave the
  head, bound to that head; `docs/decisions/gate-coverage.md` records the shape
  and the unreadable states.
- **Queue items carry more of the tracker's meaning into selection:**
  - an item marked for another repository (`owner-<name>`; `[owner:<name>]` in
    `PLAN.md`) is held, never taken — a checkout names itself in
    `options.owner` (AR-132);
  - the lifecycle vocabulary `keep-core` / `re-scope` / `obsolete` and the
    `parked` pile are read above the adapter seam, and the loop infers none of
    it (AR-144);
  - a proposal the loop files records the commit it was measured against
    (`asOf`), and `hygiene` reports the one git has overtaken (AR-116); it also
    names what it measured and what it inferred, and an inference past the
    measurement is refused at filing (AR-142);
  - the take-up baseline reaches into earlier runs, so a marker the adapter's
    own write produced is not read back as a catch (AR-138, AR-140);
  - `gate-round` refuses to count a round on a checkout that cannot ship, and
    states the cap as a spent count rather than a convergence verdict (AR-141,
    AR-115).

### Changed

- **The Jira adapter is harder to knock over** (AR-54): a request timeout that
  stays armed through the body read, transient retry honouring `Retry-After`
  (capped at 60 s), cursor pagination with a stated page cap, a priority-id
  fallback, and a JQL that is always project-qualified — an explicit
  `options.jql` must begin with `project = <KEY>`.
- **The adapter contract gained `find` and `listProposals`** (AR-135, AR-116)
  and the ticket shape gained `updatedAt`, `owner`, `lifecycle` and `parked`.
  On `jira`, `limit` is now the **page** size, not a result cap.
- **A close is a close only when the tracker says so** (AR-135): all three
  adapters read the item back and return `transitioned` from what they read,
  instead of from the argument they were given or a `gh` exit code.
- **`gate-stop-dod` measures the project the hook belongs to, not the cwd**, and
  names the tree in its refusal (AR-119).
- **`.claude/rules/node-ts.md` names the third state of a PR head** — one that
  gets no workflow run at all — and says it is retriggered per required check,
  never merged on an older head's green (AR-149).
- **The autonomy and invariants rules state the enforcement they have exactly**:
  `guard-secret-file`'s four blind spots, the unattended flag as what arms
  `guard-rulebook`, and the unbacked-claim rule with its two exits (delete, or
  point at the test).

### Fixed

- **`MultiEdit` and `NotebookEdit` reached every content guard and produced no
  fragment**, so an impure edit to the core through either passed unchecked.
  `hooks/lib/edit-input.mjs` now yields one fragment per edit for both (AR-51).
- **`manifest.version` is held to the same value check its siblings get**, and
  the comment no longer claims a prerelease the rig never wrote (AR-128).
- **Hooks resolve the project root inside `main()`**, so a throw there announces
  itself instead of failing open silently (AR-119).

- **The upgrade plan's header told you your rig was old when it could not know
  that.** It greeted every rig it could not read a manifest for with "no manifest
  here (a pre-0.4.0 rig)". There are three ways to reach that branch and the
  claim is false for two of them: a manifest you deleted, and one that is on disk
  and voided by its own reader — the case 0.5.0's notes below single out. The
  header now states the condition the code actually has, **no readable manifest
  here**, and offers the three causes without asserting any of them.
- **`--no-color` is accepted by `upgrade` and `init`**, not only by the
  scaffolder. It was advertised under Options without being scoped to one
  command, and the other two exited 1 with "Unknown option". **Nothing about
  their output changes** — the CLI builds its palette on the `create` path alone,
  so neither command had colour to switch off, and neither read `NO_COLOR`
  either. What changes is that a flag the help offers is no longer a refusal.
- **The plan's summary now accounts for every action, not four kinds out of
  six.** It counted files to replace, new files, yours-kept and already-current,
  while the plan above it also prints a line for a hook wiring hand-over and for
  a file you removed — so the four buckets could not add up to what was printed.
  Both are counted now, in the order the plan lists them, and they appear only
  when they occurred: a plan without them reads exactly as it did.

## 0.5.0

**Codex is a harness of this rig now, not a thing you adapt it to.** A generated
project carries one rulebook and two readers: `CLAUDE.md` for Claude Code and
the same text as `AGENTS.md` for Codex, with repository skills in
`.agents/skills/`, agent profiles in `.codex/agents/` and portable hook wiring
in `.codex/hooks.json`. Neither harness gets the weaker policy, and the derived
half is drift-checked rather than maintained twice.

**This release ships untagged, by the owner's decision, and it has exactly one
consequence — read it if you ever run `upgrade` on a rig whose
`.claude/.rig-manifest.json` is missing or unreadable.**
`templates/hash-history.json`, the table such a rig is measured against, is
built from `v*` tags. So 0.5.0's bytes never enter it, and the `0.4.0` row it
gained in this release carries the _previous_ release's bytes: that tag points at
0.3.2's content, which is why the row adds no hash to any path. Both paths 0.4.0
actually changed — `.claude/skills/loop/SKILL.md` and `PLAN.md` — are in the
table with their 0.3.x hashes; what is absent is 0.4.0's bytes from their hash
lists.

**Who that reaches, and who it does not.** `create`, `init` and `upgrade` each
write the manifest, and `upgrade` matches it **before** it consults the table, so
a rig whose manifest is present and parseable is unaffected whatever the table
says. Without a readable manifest the table decides, and it decides in the
conservative direction: bytes it recognises are replaced, bytes it does not are
kept and reported as yours — see `packages/cli/test/upgrade.test.ts` › "replaces
a file that matches a released version, and reports the rest".

A rig installed **before** 0.4.0 is not the exposed case: its 0.3.x bytes are in
the table, so those two files are recognised and replaced. The rig that keeps
them is one installed at **0.4.0** whose manifest is unreadable.

**And the scale of it grows with this release, which matters more than those two
files.** Because 0.5.0 is untagged, nothing it ships enters the table either — so
a rig installed at 0.5.0 and later upgraded **without a readable manifest** has
most of its agent-os files unrecognised, and many of them are paths the table has
no row for at all. Every one is kept and reported as yours, so no edit is lost
and no file is silently skipped, but almost nothing would be refreshed either. **Commit `.claude/.rig-manifest.json`** — that single habit makes the
table irrelevant to you, and it is what `README.md` puts in bold.

### Added

- **Codex is now a native target of the Agent OS.** Generated and `init`ed
  projects receive `AGENTS.md`, repository skills in `.agents/skills/`, custom
  agent profiles in `.codex/agents/`, and portable `.codex/hooks.json` wiring.
  These files are derived from the Claude Code sources and drift-checked.
- Architecture guards now understand Codex `apply_patch` payloads, inspecting
  additions and bounded existing content for moves, so removing an old
  violation does not create a false block.

### Changed

- **`upgrade` now replaces `.claude/settings.json` when the manifest proves you
  never touched it** — closing the decision 0.4.0's notes left open below. The
  case it exists for is a release that adds a hook: the hook file arrived and
  the wiring that calls it did not, so the guard sat on disk doing nothing. When
  the on-disk bytes hash-match the entry the manifest recorded for the installed
  release, they are provably the rig's own and the release's version is written.

  **Three limits. The first two are there because not having them was tried,
  and each produced a regression two reviewers reproduced independently.**

  1. **The released-hash fallback does not apply to this file.** Every other
     file the rig installed can be recognised by matching a tagged release even
     with no manifest entry. This one cannot: a rig with no manifest that has
     run `init` is recorded as `kind: "init"`, and the wiring that flavour
     writes deliberately omits the hooks `init` does not install.
  2. **A replacement that would stop calling a hook still present in
     `.claude/hooks/` is handed over instead**, whatever the manifest says. This
     is the guard that does not depend on getting `kind` right — a manifest
     saying `init` on a rig `create` produced reaches the same wrong wiring
     through the hash arm alone.
  3. **Anything else is unchanged:** the new entries are printed for you to
     merge, and nothing is written.

- **`init --force` is deprecated.** It refuses, names `upgrade` as the command
  that refreshes a rig, and writes nothing. It only ever replaced `CLAUDE.md`,
  which `upgrade` now does per file and with the manifest behind it. **The flag
  is removed in 0.6** — this release is the one warning you get.

  The way into a `create` rig that `--force` used to provide is a deleted
  `CLAUDE.md`; that is what `init`'s refusal is actually about, and it is the
  case the manifest-preserving fix below was written for.

### Security

- 🔴 **A committed `.claude/.rig-manifest.json` could run code on the machine
  of whoever upgraded the rig.** `project.name`, `project.scope`,
  `project.region` and `stacks` were each validated — but only as _path_
  segments, a predicate that asks whether a value can steer a write. Two of
  them are also substituted into installed **files**:
  `.claude/scripts/stop-flag.mjs` embeds the name inside a single-quoted
  JavaScript string literal that `guard-bash` imports on every Bash call. A
  value closing that quote steers no path at all and passed — it executed in
  the hook process, **and** moved the kill switch's path off
  `~/.claude/<name>-loop-STOP`, so the brake read as installed while doing
  nothing. The manifest travels in pull requests, so the delivery was an
  ordinary PR plus an `upgrade`. All four are now held to the shape the rig
  actually produces (`^[a-z0-9_][a-z0-9._-]*$`), and a manifest carrying
  anything else is void as a whole rather than corrected.

  **Checking a rig you upgraded from a manifest you did not write — three
  places, because the name is not the only value that travelled.**
  `.claude/scripts/stop-flag.mjs` is the executable sink: its kill-switch line
  must read your own project name. `region` lands in
  `.claude/skills/ro-debug/SKILL.md` as `export AWS_REGION=…` on rigs carrying
  the `aws-cdk` overlay — and a manifest also declares `stacks`, so it can
  request that overlay on a rig that never had it. The name is substituted into
  the documents the agent obeys as well (`CLAUDE.md`, `PLAN.md`, the `loop`
  skill), where a hostile value arrives as injected text rather than as code.

  Nothing `create` or `init` writes is rejected by the new rule — including an
  empty `region` and a name with a leading underscore, which
  `projectNameFor` really can produce.

### Fixed

- **`init --force` inside a generated project used to make `upgrade` stop
  refreshing the stack overlays — silently.** ⚠ Read this next to the
  deprecation above: `--force` is refused in this same release, so
  the route described here is gone. The fix is not idle — the manifest is
  preserved on **every** `init` over a `create` rig, and the remaining route in
  is a deleted `CLAUDE.md`. `init` rewrote the rig manifest
  as `kind: "init"`, `stacks: []`, empty `region`, and `upgrade` trusts a
  manifest wholesale rather than re-detecting: the stack files simply left the
  plan, reported neither as deleted nor as a conflict, and `CLAUDE.md` came
  back in the `init` flavour. `init` now carries the `kind`, `project` and
  `stacks` it found in the manifest through unchanged, and adds an entry for
  each file it wrote without dropping the entries already there. It also says,
  before writing anything, that this rig came from `create` and `upgrade` is
  the command that refreshes it.

  ⚠ **Both halves read the manifest, so a rig that has none — anything
  installed before 0.4.0 — is not covered.** There `init` still writes
  `kind: "init"`, `stacks: []`, empty `region`, and prints no advisory; worse,
  such a rig could previously be recovered by `upgrade`, which re-detects the
  install from the files on disk **only when there is no manifest at all**, and
  the one `init` writes takes that route away. On a pre-0.4.0 rig, run
  `upgrade` before `init`.

  **Recovering a rig whose manifest was already flattened:** delete
  `.claude/.rig-manifest.json` and run `upgrade` — the detection restores
  `kind`, `stacks` and `region` from the files themselves; hand-writing the
  manifest is not needed and `parseManifest` rejects the whole file on any
  malformed field. What that does **not** repair is `CLAUDE.md`: the flattening
  `init` overwrote it with the `init` flavour, so `upgrade` reports it as
  `conflict` ("not a version this rig ever released — treated as yours") and
  the create flavour has to be merged back by hand.

- **The `jira` queue adapter was calling an endpoint Atlassian removed.** Both
  selection and the triage dedupe went through `GET /rest/api/3/search`, which
  answers `410 Gone`; the adapter threw on the status line and the loop read
  that as an unreadable queue. It now uses `POST /rest/api/3/search/jql`. If
  your rig is on the `jira` adapter, this is the difference between a loop that
  works and one that reports an empty board. Cursor pagination
  (`nextPageToken`) is **not** implemented yet, so a board with more open issues
  than `limit` (default 100) still loses its tail.

### Changed — action needed if your board uses the `jira` adapter

- 🔴 **The elevated-tier marker on Jira is now the `elevated` label, not
  `human-review`.** A board that marked elevated work with `human-review` will,
  after this upgrade, hand every item to the loop as `normal` — the
  elevated-spacing ration silently stops holding anything back. **Relabel those
  issues to `elevated` before running the loop again.** The change is
  deliberate: on a Jira board `human-review` reads as "a human is looking at
  it", which is a different claim from "this change is expensive to reverse".
  The `github-issues` adapter is unaffected and still reads `human-review`,
  where it does mean a human reviewed the diff.
- **Selection now excludes the `operator-queue` label as well as `triage`.** An
  item in the owner's lane is work a human has taken, so the loop no longer
  picks one up. If you used `operator-queue` for something else, rename it
  first.

## 0.4.0

Upgrading is a command now: **`npx create-agent-rig@0.4.0 upgrade`** (`@latest`
once you know what latest is — this section will not). That sentence replaces
the six-file manual procedure 0.3.2 had to print, and it is the whole point of
this release: a rig you cannot bring forward stops being maintained at whatever
version you installed it at.

Read the [Upgrading](README.md#upgrading-a-rig-you-already-have) section before
the first run on an existing rig; `--dry-run` prints the plan and writes
nothing.

### Added

- **`create-agent-rig upgrade [--dry-run] [--yes]`** — brings an installed rig
  to this version: it replaces the files the rig wrote **and you have not
  touched**, installs what the release adds, and **reports everything else**.
  There is no three-way merge and no patching, by decision rather than
  omission: silently folding your edits into the documents an agent loop obeys
  is how a rig stops meaning what its owner thinks it means. Every conflict
  names the file, why it was kept, and the path to the new version, so the diff
  you may want is one command away.
- **`.claude/.rig-manifest.json`** — written by `create` and by `init`: the rig
  version and a hash per installed file. **Commit it.** It is what lets an
  upgrade tell a file the rig wrote from a file you own, and without it in the
  repository the command is blind on CI and on a colleague's machine. `init`
  records only files it actually wrote — never one it kept, which would be
  claiming somebody else's document.
- **A released-hash table travels in the package**, generated from the git tags
  at release time and never by hand. It is what makes a 0.3.x rig upgradable at
  all, and it answers a second question too: a file that shipped in every
  release it covers and is gone from disk was **deleted on purpose**, so it
  stays deleted. The rules tell you to delete the invariants your project does
  not have; an upgrade that quietly restored them would be undoing your work.
- **The `loop` skill writes back what a close unblocked**, in a required
  journal field with three distinct answers — the items that were waiting, by
  name; "nothing was waiting"; or "this queue has no dependency links" where
  the adapter cannot answer at all. It is a **report, not an edit** to those
  items: correcting queue state by hand destroys the evidence that the state is
  unreliable, which the rules forbid by name.

### Two things `upgrade` deliberately will not do

- **Replace `.claude/settings.json`.** It is where your own hooks live, so the
  new wiring is printed for you to merge — in the dry run too. The cost is
  real and stated: a release that adds a hook delivers the file and not its
  wiring, and whether a manifest-proven-unmodified settings file should be
  refreshed is an open decision for 0.5.
- **Touch the skeleton.** After `create`, the code is your project. The manifest
  covers the agent-os layer and nothing else.

### Deferred, and on what condition

- The clarify-gate (`C-0…C-2`) — unchanged from 0.3.2: it enters once that gate
  has fired at least once anywhere. Until then there is nothing to copy but an
  intention.
- `init --force` now overlaps `upgrade`, and its future is an open question
  rather than a deprecation: decided in 0.5, unchanged here.

## 0.3.2

Numbered as a patch by the owner's call; the content below is additive, so
nothing that shipped in 0.3.1 changed shape.

A generated project gains two review gates it did not have — one before the work
starts, one over the prose that instructs it — and three more queue-hygiene
checks.

**Upgrading an existing rig: `init` alone is not enough, and here is exactly
why.** `create-agent-rig init` installs files that are not there and **keeps
every file that is** — `--force` replaces `CLAUDE.md` and nothing else
(`packages/cli/src/commands/init.ts`). Re-running it on a 0.3.1 rig therefore
delivers the two new files, `.claude/agents/prose-reviewer.md` and
`.claude/skills/check-premises/SKILL.md`, and **none of their wiring**: the
skill arrives with nothing calling it, and the agent arrives with `pr-ship`
never launching it. Six files below changed rather than appeared, and `init`
will not touch them:

```
.claude/agents/code-reviewer.md          # the sixth blocking item
.claude/skills/loop/SKILL.md             # calls check-premises, and §3/§6/§8
.claude/skills/pr-ship/SKILL.md          # fans out prose-reviewer, passes the item
.claude/scripts/queue/core.mjs           # the three hygiene checks + Ticket.body
.claude/scripts/detect-missed-gate.mjs   # sees a rulebook outside the repo root
.claude/hooks/gate-stop-dod.mjs          # judges the tree it is in
```

Delete those six and re-run `init`, or copy them across by hand. This note tells
you the manual steps rather than an easy sentence that leaves half the release
inert — that failure mode is the whole subject of 0.3.1, immediately below.

> **Superseded in 0.4.0.** `create-agent-rig upgrade` delivers exactly these
> files, and the ones every release after it changes. The procedure above is
> kept as the record of what 0.3.2 asked of its users; do not follow it if you
> have 0.4.0 or later.

### Added

- **`check-premises` skill** — a queue item is a _claim about the code_, written
  by someone who was not reading the code at the time, and nothing downstream
  re-checks it: the failing test is written against the item, the implementation
  against the test, and the reviewer compares the diff to the item. A false
  premise therefore produces work that is correct, tested, reviewed and useless.
  The skill runs between taking the item and the Red step, is read-only by
  frontmatter so it cannot start implementing, and returns `PREMISES HOLD` /
  `PREMISE FALSE` / `UNVERIFIABLE`. Its two boundaries are the point: a false
  load-bearing premise is **stop and report**, never a silent re-aim of the task,
  and only load-bearing claims are checked — an audit is what makes the step
  expensive enough to skip. The `loop` skill calls it, and treats `PREMISE FALSE`
  as a per-task escalation rather than a licence to rewrite the item.
- **`prose-reviewer` agent** — a fourth gate, read-only. In this layer the prose
  _is_ the implementation: a rule that overstates its own enforcement fails
  exactly like broken code, silently and in the direction of false confidence. It
  blocks on five things — enforcement claimed beyond the mechanism, a dead
  reference, two rules that contradict each other, stated limits gone stale in
  either direction, and domain that must not travel (a vendor name, a host path,
  a tracker key or a credential in a layer meant to be neutral) — and its
  boundary comes before its checklist: it is **not
  a literary editor**, and prose that is merely clumsy is not a finding. Wired
  into the `pr-ship` fan-out and named in both maps.
- **A sixth blocking item for `code-reviewer`** — a change that contradicts the
  queue item it claims to implement. The instruction is to report the mismatch,
  never to decide which side "must have been meant": a reviewer who reconciles
  the two silently turns a visible mismatch into an invisible one. Where no item
  was supplied, it says so rather than reconstructing one from the PR body —
  which is evidence `autonomy.md` refuses by name. `pr-ship` now passes the item.
- **Three queue-hygiene checks** — a parent that says it was split up and is
  still open; a dependency line naming a blocker no link carries (worse than a
  stale label: selection reads the item as unblocked); and a document link that
  is broken on its face. The neutral `Ticket` shape gains a **nullable `body`**
  so these live in one pure function instead of once per adapter — and `null`
  means "this adapter cannot answer", never "checked, found nothing".

### Fixed

- **The baseline commit of a generated project could land in the caller's
  repository.** Git hands its hooks an absolute `GIT_DIR`, and the CLI spawned
  git with the environment intact — so `git init` re-initialised the caller's
  repo, `add -A` staged its tree, and the commit landed on whatever branch it had
  checked out, while the generated project got no `.git` at all. A redirected
  `git init` can also flip the caller's repository to `core.bare=true`. The path
  that triggers it is a pre-commit hook running a suite that generates projects —
  which is what made the `worktree-task` skill unusable. Every git call site now
  strips the variables that locate a repository, including the shipped
  `gate-stop-dod` hook (which asked git whether _which_ tree was clean) and
  `preflight`.
- **The Tier-2 gate sweep could not see a rulebook outside the repository root.**
  `detect-missed-gate` exempts the rulebook from its inert-file rule so a merge
  rewriting the autonomy tiers cannot pass as "just prose" — but the exemption
  was anchored at `CLAUDE.md` / `.claude/`. Any project that vendors, templates
  or nests a rig keeps its rulebook elsewhere, and every `.md` there was dropped
  before the elevated-path test ran. It is now recognised wherever it sits, and
  the sweep's verdict vocabulary knows the words `pr-ship` actually emits.

### Deferred, and on what condition

Two pieces of the source brief did **not** travel, because shipping an unproven
gate into other people's projects is worse than not having one:

- the queue-closing discipline for blocked dependents — enters when it has been
  merged and used in the project it came from;
- the clarify-gate (`C-0…C-2`) — enters once that gate has fired at least once
  anywhere. Until then there is nothing to copy but an intention.

## 0.3.1

`create-agent-rig init` shipped a rig that looked installed and enforced
nothing. Everything below is that one failure, in its four parts — a repo
`init`ed with 0.3.0 should be re-run with this version (`--force` to replace the
CLAUDE.md it wrote).

### Fixed

- **The hooks are wired.** `init` laid the hook files down and stopped there: no
  `.claude/settings.json` meant `guard-bash`, `block-no-verify`, `gate-stop-dod`
  and `inject-rules` were never called, while the installed `CLAUDE.md` claimed
  they were enforced at the tool layer. The wiring is now _derived_ from the
  shipped settings, so it names exactly the hooks that travelled — never one that
  did not. Where the repo already has a `settings.json`, `init` keeps it and
  prints the entries to merge rather than failing silently.
- **The kill switch works.** `init` copied templates byte-for-byte, leaving
  `__PROJECT_NAME__` in six places — including `stop-flag.mjs`, so the brake
  looked for `~/.claude/__PROJECT_NAME__-loop-STOP` while the operator, following
  the instructions in the same install, created `~/.claude/<repo>-loop-STOP`. It
  never fired, and never said so.
- **The installed `CLAUDE.md` describes the repo it landed in.** It used to be
  the generated monorepo's map — `packages/core/`, `apps/web/`, links to an
  `architecture.md` and two guards that `init` deliberately does not install. It
  is now its own document: what was installed, what was not, and that the
  architecture rules are yours to write.
- **The elevated-path block names paths that exist.** It seeded
  `packages/db/src/` into repos that have no such directory, so the Tier-2 gate
  sweep reported "clean" while looking at nothing.

### Added

- A template test that fails if anything `init` installs references a `.claude`
  file `init` does not install — the drift that produced three of the four
  findings above, now mechanical.

## 0.3.0

The factory extraction: a scaffolded project now arrives with a working
autonomous loop and the mechanisms that watch it, rather than an empty `.claude/`.

### Added

- **`guard-bash` hook** — the "Never" tier made mechanical: force-pushing or
  deleting a shared branch, a direct push to the default branch, a production
  deploy trigger, a catastrophic delete. It **parses** the command (quotes
  honoured) instead of pattern-matching, so a commit message that mentions a
  forbidden flag is prose, not a bypass.
- **A kill switch that is a real file.** `touch ~/.claude/<project>-loop-STOP`
  and no merge lands until it is removed. Everything short of the merge stays
  allowed on purpose — stopping cleanly must not mean losing work.
- **The queue seam.** `loop` no longer reads one tracker: selection goes through
  `.claude/scripts/queue/`, with a pure core (filters, blocker resolution, tier
  ration, sort, stop conditions) and three adapters — `plan-md` (the default; the
  only one that works before a project has a remote), `github-issues`, `jira`.
- **Two sweeps that run outside any session** — `detect-missed-gate` finds merges
  that crossed an elevated path with no recorded reviewer verdict;
  `reconcile-external-prs` accounts for work that reached the default branch
  outside the queue. Both exist because a run cannot report its own missed gate.
- **`preflight`** — the pre-run checks, which also print the items it did _not_
  check, every time.
- **Skills** — `worktree-task` (isolation when a second session may run) and
  `new-invariant` (a generator for the invariant→hook→test pattern, with a
  working example and its test).
- **`rules/invariants.md`** — the pattern behind every hook here, stated once, so
  the hooks read as examples rather than as laws.
- **`aws-cdk` target extras** — the `ro-debug` skill (read-only runtime
  investigation, with the traps that produce confident wrong diagnoses) and the
  transferable AWS rules.
- **`elevated-paths`** — a declaration in `CLAUDE.md`, composed with any block in
  `.claude/rules/`, naming the paths where Tier-2 changes live.

### Changed

- The governance summary counts `.mjs` hooks only — a config file listed as an
  enforced hook overstated the one number this tool exists to make credible.
- `autonomy.md`: the tier is decided by what a change **touches**, not by what
  the task predicted it would touch.

### Fixed

Four review rounds, ten reviewers, on this release's own code. What they caught,
each reproduced before the fix and re-verified after:

- a PR body could **forge its own reviewer verdict** and suppress the gate sweep
  — the body is written by the actor being audited, so only the `human-review`
  label (which needs repository permission) suppresses now;
- the `plan-md` adapter's close **deleted the wrong line**, destroying a human's
  Operator-queue entry and leaving the shipped item selectable;
- every `github-issues` write **threw on success** (those `gh` subcommands print
  text, not JSON) — `escalate` posted its diagnosis and then died before applying
  the label that stops the item being re-picked;
- the kill switch could be **disarmed by an env variable**, and was fixed in the
  hook while the identical hole sat in `preflight` — the brake now has one
  implementation;
- three **total bypasses** in the guard, each an exception inside its own work
  that the fail-open catch turned into "allow": an unbounded spread, a recursive
  brace expansion, and a quadratic path collapse;
- a heredoc pre-pass that could **hide any command** from every rule;
- a ReDoS in the blocker parser reachable by anyone able to open an issue.

Rounds 4 and 5, on the fixes themselves:

- a here-string (`cat <<<X`) and an arithmetic left shift (`$((1<<n))`) were each
  read as heredoc markers, **hiding every command up to the next matching line**;
- `git commit -nm "msg"` bypassed the pre-commit gate outright — the one thing
  that hook exists to stop, in the spelling people actually type;
- with the kill switch armed, `git merge feat/x && git push` still landed a merge
  on the default branch; a push must now name its ref while stopped;
- pointing `HOME` at an empty directory disarmed the brake; it is now found
  through the password database as well as the environment;
- `gh --json files` truncates at 100 with **no marker**, and the gate sweep read
  the short list as "touched nothing elevated" — a PR padded past 100 files hid
  its elevated change. The sweep now compares against `changedFiles`;
- declaring `.claude/` elevated was a no-op, because every `.md` under it counted
  as inert — so a merge rewriting the autonomy tiers passed the gate meant to
  catch exactly that;
- a quadratic reviewer-name regex cost ~4 s per crafted PR body, minutes across a
  sweep that reports nothing when killed.

The README's enforcement claims were overstated and are now scoped to what the
guard actually inspects, with the omissions listed in the hook itself: only `rm`
for deletes, only a workflow dispatch for deploys, only a push that names its
branch, and nothing carried as a flag value.

The lesson that generalises is now a rule (`invariants.md`): **a guard that fails
open must do provably bounded work**, because fail-open makes every line of work
a potential total bypass — and prefer deleting a rule to adding one.

## 0.2.0

Distribution hardening (file modes, the `gitignore`→`.gitignore` trick, a
pack-path e2e per target), agent-os v2 (`pr-ship`, `post-deploy-verify`,
`cdk-diff-reviewer`, review-context isolation, session staleness), the `apps/web`
frontend proving core purity across the wire, the `gate-stop-dod` and
`inject-rules` hooks, `agent-rig init`, the `loop` skill, and the dev deploy
workflows.

## 0.1.0

First release: the CLI, `agent-os/universal` + the `node-ts`/`aws-cdk` stack
layers, and the `aws-serverless` and `node-service` targets.

---

## Releasing

`npm publish` needs 2FA and cannot be undone, so an agent prepares a release and
**stops at the first step it is not allowed to take** — normally `npm publish`,
sometimes earlier (step 6). Everything before that is mechanical:

1. `pnpm test` — the full suite, including the e2e that generates both targets
   cold and runs their own checks through the git path **and** the pack path.
2. `npm pack --dry-run` — confirm the templates, including the dotted `.claude/`
   tree, are in the tarball. This is where scaffolders break, and the git path
   cannot catch it.
3. Version in `package.json` (and the private inner package, kept in step).
4. **Record where the previous release was published from, then regenerate
   the released-hash table.** `templates/release-ledger.json` maps each released
   version to the commit it was published from; the entry for the release
   _before_ this one is written now, because a commit cannot carry its own sha:

   ```sh
   npm view create-agent-rig@<previous> gitHead   # → the sha for the ledger
   node scripts/build-hash-history.mjs             # rebuilds the table from it
   ```

   If npm recorded no `gitHead` (1.9.0 has none), use the commit of the
   frozen candidate, after comparing every tracked file in the downloaded
   tarball with that commit byte for byte.

   In the same change, record that release's published `dist.integrity` and
   `dist.shasum` in `scripts/release-predecessor-integrity.json`, checked
   against the downloaded tarball bytes rather than trusted from the registry
   response alone:

   ```sh
   npm view create-agent-rig@<previous> dist.integrity dist.shasum
   ```

   The builder reads every `## X.Y.Z` this file lists below the version in
   `package.json` and **refuses, naming the version and that command**, when
   the ledger has no entry for one — it never drops a release silently, since a
   dropped release is one `upgrade` can no longer recognise. A value of `null`
   is the one other answer: the published bytes are not recoverable from git
   (0.1.0 was published from a commit whose `package.json` already read
   0.2.0), so that version deliberately gets no row. Pinned in
   `test/template/hash-history.test.ts` › "throws for a released version the
   ledger does not mention, naming the version and the npm command" and ›
   "points at a commit whose package.json carries that version".

   A heading can also read `## X.Y.Z (release candidate)`: that version has
   been accepted and frozen for publication but is not yet published — no
   ledger row and no hash-history entry for it until the owner actually
   publishes. After publication, reconcile the heading back to the plain
   `## X.Y.Z` form and write the ledger row at the **next** release, as step 4
   above already does. `node scripts/build-hash-history.mjs` refuses to run
   when a candidate heading is left on any version other than the one
   currently being prepared, naming the stale version — reconciliation was
   forgotten, not still pending. Pinned in `test/template/hash-history.test.ts`
   › "throws, naming the stale version, for a candidate heading on a version
   other than the one being prepared".

   A heading on a version BELOW the one being prepared can also be a
   still-frozen, accepted, unpublished predecessor RC rather than a forgotten
   reconciliation (RP-349) — the case where the version now being prepared is
   itself a later RC frozen on top of an earlier one that has not published
   yet. Record that predecessor's exact frozen sha in
   `scripts/release-candidates.json` instead of a ledger row, and leave its
   `## X.Y.Z (release candidate)` heading as it is; the version gets no ledger
   row, and no hash-history entry (`test/template/build-hash-history-candidates-e2e.test.ts`
   › "exits 0 and does not list the frozen 1.2.0 baseline among released
   versions"), until it actually publishes. Once it
   does, add the ledger row from `npm view` as usual — a recorded sha that
   disagrees with what the ledger says was actually published stops the build
   rather than silently trusting either one. Pinned in
   `test/template/hash-history.test.ts` › "flags a published ledger gitHead,
   or null, that disagrees with the frozen RC sha".

5. This file, and `PLAN.md` if the plan's claims changed.
6. **`pnpm test` again — this run, not step 1, is the one that can catch a
   stale hash table.** The check compares the table against the versions this
   file lists below the one in `package.json`, so before steps 3–5 it is
   comparing the _old_ release to the _old_ table and passes either way. A
   guard that can only fire after the thing it guards has changed has to be run
   after it.
7. **Tagging is not part of this project's release process** — standing owner
   decision, recorded at 0.5.0: the owner publishes by hand and does not tag.
   Since 0.6.0 (AR-35) that costs nothing: the table is built from the ledger in
   step 4, not from tags, and a `v*` tag is neither required nor trusted. One
   that exists and points elsewhere than the ledger — `v0.4.0` does, at 0.3.2's
   content — is printed as a warning by the builder and changes nothing:
   `test/template/hash-history.test.ts` › "builds the table from the ledger
   alone — tags are a warning source, never an input".

8. **Owner:** `npm publish` — and immediately before it, from the checkout you
   are about to publish from:

   ```sh
   node scripts/release-preflight.mjs   # exit 0, or it names what to fix
   ```

   It checks the manifests, the ledger, the checkout, and the tarball `npm pack`
   would actually produce. What it looks at is the code, not this list; what it
   cannot see is stated in its own header. It is a preflight, not a gate —
   nothing runs it for you, and exit 0 is not a verdict on the release.

   A release candidate frozen under `release/<version>-rc` while
   `origin/master` has since moved on preflights with
   `node scripts/release-preflight.mjs --frozen-candidate <40-char-lowercase-hex-sha>`
   instead — see `docs/releasing.md`, "Preflighting a frozen, unpublished
   release candidate".

   When several accepted candidates await publication, publish in increasing
   version order. Publishing an older patch after a newer minor requires an
   explicit non-`latest` tag, for example `npm publish --tag v1.4-patch`:
   an ordinary publish moves `latest` to the version just published. Check
   `npm view create-agent-rig dist-tags --json` before and after publication.
   Publication and dist-tag changes remain owner-only.

9. **Owner:** smoke the published artifact — `npx create-agent-rig@<version>` in
   an empty directory, then `pnpm install && pnpm check` inside it; and
   `upgrade --dry-run` in a rig installed from the previous version.
