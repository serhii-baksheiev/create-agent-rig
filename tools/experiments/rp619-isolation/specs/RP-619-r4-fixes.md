# RP-619: R4 blocker classes to fix (head 31e44095)

Reports:

- `reports/rp619-r4-code-reviewer.md`
- `reports/rp619-r4-security-scanner.md`
- `reports/rp619-r4-prose-reviewer.md` (pending)

Edit the template sources under `templates/agent-os/universal/.claude/scripts/...`, then run `node scripts/sync-agent-os.mjs`; the synced copies follow. Each class gets a failing test first.

## Security (S)

### S1 (high): ambient secrets reach the outside DoD children

`runner/checks.mjs` (~67) runs session-authored code at the pushed head with the runner's full `process.env`.

Fix:

- spawn each DoD check with the same minimal env allowlist the dispatch uses;
- add the attempt's `RIG_RUN_DIR`;
- never pass `JIRA_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `CLAUDE*`, or any other `RIG_*`.

Test: a fake spawn records the env a DoD check receives. Planted secret-shaped variables must be absent; the allowlisted ones must be present.

### S2 (high): post-session git runs with the full env and can execute a session-planted fsmonitor

`runner.mjs` `gitResult` (~575), and `git status` (checks.mjs:17), `ls-remote` (584/725). Every post-session git call must:

- use the minimal env;
- force `-c core.fsmonitor=false`, plus `-c core.hooksPath=/dev/null` where a hook could run;
- not run a session-written `credential.helper`/`sshCommand` (decide the minimal flag set and state it).

Test: a real temp repo where the worktree's shared `.git/config` sets `core.fsmonitor` to a marker script. Post-session git must not run it, and the marker must never appear.

### S3 (medium): the attempt store follows symlinks

`attempts.mjs` acquire (127/131), `writeRecordSync` (98), release (271), `readRecord` (68) and `listRecords` (199) all follow a symlinked `rig-runner` or `attempts` directory.

Fix: apply the same non-symlink ancestor check R3 added for handed-back receipts, on every store read and write; refuse, failing closed.

Tests: for a symlinked `rig-runner/`, and separately a symlinked `attempts/`, acquire, read, list and release each refuse.

## Code (C)

### C1: an unreadable plan-md PLAN skips the gate

`runner.mjs` (~902) hardcodes `<head>:PLAN.md`. A `git show` failure, or a configured `planPath`, yields `planLine: null`, and the observer then returns `completed`.

Fix: read the configured plan path. For a plan-md item, an unreadable plan or one with an unknown line must give hold, never completed.

Test: a plan-md item whose plan cannot be read → hold.

### C2: after a failed hand-back, retry is impossible

`queue/checkout.mjs` (~210): the receipt is written with no-overwrite and never removed. A re-run after a failed or killed `removeLabel`, or a second runner cycle on the same item, is refused forever, and per c25706 hand-back is the only exit for a completed attempt.

Fix: make hand-back idempotent and resumable:

- an existing receipt for the SAME item, branch and head (from an interrupted hand-back) is accepted and the remaining steps continue;
- a different one is refused.

Tests:

- kill after `writeReceipt`, then re-run hand-back → it completes;
- a foreign or mismatched receipt → refused.

### C3: a retained terminal attempt cancels the recovery stop

`runner.mjs` (~564) sets `stop: !retainedTerminal`. Completed records alongside dead-PID records give `stop:false`, so a recovered interrupted item can be re-dispatched in the same run, which contradicts the rule of no automatic retry.

Fix: any recovered interrupted attempt stops the runner, whatever the retained completed records.

Test: a mixed store (one completed, one dead-PID interrupted) → `stop:true`.

### C4: `stop-class` is a deny-list and does not fail closed

`stop-class.mjs` (~50): `{survivors:{}}`, a null `processGroupEmpty`, or an unknown or missing `outputFileScan`/`status` all return `clean-unknown`/`continue`.

Fix: allow-list. Only the exact clean-unknown shape continues (group empty === true, scan === 'complete', no holders, status as expected). Anything malformed, missing or unknown means stop-runner, or hold where item f says so.

Tests: one row per malformed shape → not continue.

### C5: unverifiable usage reads as within the ceiling

`claude-dispatch.mjs` `exceedsCeiling` (~280): result usage with a missing, NaN or string `numTurns`, a missing `costUsd` under a set budget, or an unrecognised source returns `exceeded:false, reason:null`.

Fix: anything that cannot be measured against a set ceiling → `exceeded:true, reason:'usage-unknown'` (or `ceiling-unverified` exactly where c25567 decision 9 applies to a stream-partial lower bound).

Tests: one row per case.

### C6: the reader of the `rig-runner` symlink is untested

`queue/checkout.mjs` (~237): no test covers a symlinked `rig-runner` ancestor on the reader side. Add one; it must fail if the reader's `dirname(dir)` check is dropped.

### C7: contract drift in the docs

`docs/command-contract.md` (~2492) and the loop `SKILL.md` (~104, template and synced) must state:

- that a completed attempt keeps its record and stays out of both selectors until hand-back;
- that hand-back requires the exact origin head.

This is prose only and needs no test, but every claim must have a test pointer.

### C8: acceptance (tracked separately, not a code fix)

A real small item must reach a pushed branch with green outside checks on macOS.

## Advisories (fix if cheap)

- `graceS: 0` is accepted by config but rejected by check-run. Reject it in config, with a test.
- The PR body says "a single DoD run", while c25567 kept both runs. Fix the PR body.

## Prose (P)

### P1: bare test-file pointers

The hand-back paragraph is backed only by bare test-file names. It appears in:

- loop `SKILL.md` around line 119, in all four copies;
- `docs/command-contract.md` around line 2511.

Replace each with `<test file> › "<exact test name>"` pointers, one for each refusal or behaviour claim, and add "(absent in a generated rig)".

### P2: AGENTS.md has no pointer for the protected-path claim

`templates/agent-os/universal/AGENTS.md:164` says "remains a protected rulebook path whenever an unattended session is armed". Add the pointer `runner-install.test.ts › "protects runner.json through the existing exported rulebook-path mechanism"` (absent in a generated rig). Then run the sync to update the root `AGENTS.md`.
