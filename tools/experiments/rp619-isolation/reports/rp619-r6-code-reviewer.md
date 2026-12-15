# RP-619 / PR #583: code-reviewer, round 6

Head reviewed: `47e1b0565dfca1f080751872af22314f8d3c93be` in worktree `rel180-rp619a`. The previous reviewed head was `c1bd4246`.
Branch commits reviewed: `eb5cecd3` (K1-K4 and prose), `a5a99916` (duplicate-work and win32 skips), `250f4b12` (attempt base and decision-records layers), `47e1b056` (decision line only). `8b06c5ea` is a master merge with no manual conflict resolution: `git show 8b06c5ea --format=` prints an empty combined diff.
Item inputs: the R5 fix spec (`specs/RP-619-r5-fixes.md`) and the R5 code report. **Jira c25792 was not read.** D1 and D2 are taken from the spec's paraphrase. The R6 exit rule in c25792 was not read, so it was not applied here; this report gives findings only.
Template and dogfood copies of `runner.mjs`, `claude-dispatch.mjs`, `checkout.mjs` and `duplicate-work.mjs` are byte-identical (`cmp`). Each code blocker below is listed at both paths.

## Tests run at head

`npx vitest run --project template` over `runner-*`, `duplicate-work`, `decision-records`, `layers-split`, `queue-lifecycle`, `evidence-pointers`, `dogfood` and `command-contract`: **43 files, 588 passed, 0 skipped** (darwin).

## R5 blockers and new tests: mutation proof

All probes ran in one `mktemp -d` scratch copy (`git archive HEAD`) under the session scratchpad. It was deleted by exact path afterwards. Each mutation was one hunk in the template copy, and the file was restored and re-checked with `cmp` after every run.

| Check               | Mutation (old behaviour restored)                                  | New test result                                                                                                                    |
| ------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| K2, R5 blocker 1    | drop `acted = true` in the terminal-record branch                  | `runner-reconcile` › "RP-619 R5 K2 — a terminal record with a pending projection, …": **red**. `runner-cli-reconcile` stays green. |
| K3, R5 blocker 2    | `${pushedHead}:${planRelative}` changed to `${pushedHead}:PLAN.md` | `runner-cli` › "RP-619 r5 K3 — …": **red**. At head the journaled reason is `plan-line-present`, the right cause.                  |
| K4(a), R5 blocker 3 | old bare message `hand-back receipt already exists for ${item}`    | `runner-receipt-security` › "RP-619 r5 K4(a) — …": **red**. K4(b) pins a limit, so no one-hunk revert can turn it red; it passes.  |
| K1(b), R5 blocker 4 | re-add `-c credential.helper= -c core.sshCommand=ssh`              | `runner-cli` › "RP-619 r5 K1(b) — post-session git still honours a GLOBAL credential.helper": **red**                              |
| K1(a)               | duplicate-work child env = full `ports.env`                        | `runner-loop` › "spawns duplicate-work with the minimal allowlisted env, …": **red**                                               |
| a5a99916            | remove the try/catch around the receipt read                       | `duplicate-work` › "exit 3, verdict unverifiable — a git failure that is neither …": **red**                                       |
| 250f4b12 base       | base = local `rev-parse HEAD`                                      | `runner-cli` › "bases the attempt branch on origin's default-branch head, …": **red**                                              |
| 250f4b12 layers     | `[...process, ...workflow]`                                        | `decision-records` › "counts a record listed only under the runner layer as listed": **red**                                       |

**Independent oracles.**

- Every new test asserts literal values: `stop: true`, `hold`, a path substring, `fixture-global-credential-helper`, an exit code, or a SHA read from the bare origin.
- None takes its expected value from the production function.

**Status of the R5 blockers.**

- **R5 blocker 1 (retained terminal cancels the recovery stop):** closed. `acted` is set before every `reconcileTerminal` (`runner.mjs:567`, `:577`), and the main call site only consults `stop` when records exist (`:1143`).
- **R5 blocker 2 (configured planPath unpinned):** closed.
- **R5 blocker 4 (credential.helper reset):** closed. `SESSION_SAFE_GIT_FLAGS` keeps only fsmonitor and hooksPath.
- **R5 blocker 3 (second hand-back):** the code half is closed. The refusal names the receipt path and the manual recovery, it reaches the user through `runCli`'s stderr (`runner.mjs:1214-1217`), and both K4 tests pass. **The D2 "stated limit" half is not done** (blocker 1 below).
- **R5 blocker 5 (C8 acceptance):** handed to the owner, per the brief. See "Acceptance (C8)" below.

## Blockers

### 1. Contract drift: decision-accepted limits are stated nowhere a runner user reads (checklist item 4)

**Instance 1a: D2, one hand-back per item, and its manual recovery.**

- The spec's K4 requires the limit and the manual recovery in the loop SKILL.md hand-back paragraph and in `docs/command-contract.md`, with pointers to the K4 tests.
- `eb5cecd3` changed those paragraphs only for the removeLabel citations and the SELECT pointers.
- A grep for `already exists|remov.*receipt|second|K4` finds no limit or recovery wording in any of these places:
  - `docs/command-contract.md:2492-2557` (`### Experimental runner hand-back`);
  - `templates/agent-os/universal/.claude/skills/loop/SKILL.md:96-159`;
  - `templates/agent-os/universal/.agents/skills/loop/SKILL.md:96-159`;
  - `.claude/skills/loop/SKILL.md:96-159`;
  - `.agents/skills/loop/SKILL.md:96-159`;
  - `README.md` and `CHANGELOG.md`.
- The limit exists only in a code comment and in the error message (`checkout.mjs:224-231`).
- Behaviour a user hits: a second runner cycle on a handed-back item is refused at hand-back. The refusal comes after the tracker comment and with the record retained, and nothing in the docs tells the user it will happen or what to do.

**Instance 1b: D1, the duplicate-work child no longer authenticates `gh` through environment tokens.** (Read from the code; not probed.)

- The spec's K1 says: "Where gh then cannot authenticate, duplicate-work reports unverifiable and the attempt holds. That is a stated limit."
- Unlike K4, K1 has no "Docs:" line, so "stated" may mean only that D1 accepts the limit. I do not claim the spec requires docs here. The finding is the behaviour change from the previous head with no statement anywhere, which is the R5 blocker-4 class.
- `runner.mjs:215` (both copies) now gives the child `minimalChildEnv` (PATH, HOME, TMPDIR, LANG, USER). `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` are dropped.
- At `c1bd4246` the child received the full env.
- A GitHub-origin rig that authenticates `gh` only through a token variable now gets duplicate-work exit 3. `runAttempt` maps that to `hold unverifiable, stop:true`, so the runner stops at its first item.
- Keyring or `hosts.yml` auth is unaffected, because HOME is kept.
- A grep for `authenticat|GH_TOKEN|minimal env` over the contract, the loop SKILL.md, AGENTS.md, README.md and the runner scripts finds only the comment listing which variables are dropped (`runner.mjs:210`). Nothing states the consequence.

### 2. a5a99916: the new bare catch turns an unreadable common dir into `clean` and hides the receipt's moved-head duplicate (checklist item 3)

- Locations: `templates/agent-os/universal/.claude/scripts/duplicate-work.mjs:542-547` and `.claude/scripts/duplicate-work.mjs:542-547`.
- The comment at `:534-541` says: "A receipt can only SUPPRESS a match … never hides duplicate work." That is false. `classify` at `:246` skips the session's own branch only when no receipt names it. So a receipt for the own branch whose remote head moved produces `duplicate-work`, and a `null` receipt produces `clean`.
- **Probe 1, `classify` directly:** own branch `runner/RP-7-x` at head b, receipt `{branch: runner/RP-7-x, headSha: a}` gives `duplicate-work`. The same input with `handedBackReceipt: null` gives `clean`.
- **Probe 2, the real CLI**, run from a checkout of the receipted branch itself with the remote head moved past the receipt. This is the line-246 case, the 1.x resume flow, and the shape `runner-resume-admission.test.ts` › "keeps a moved receipted branch as duplicate-work when that branch is the current checkout" pins with a readable receipt. The sibling test "keeps a receipted branch as duplicate-work after its remote head moves" checks out `master` first, and with that shape a null receipt still gives `duplicate-work`.
  - With real git: `{"verdict":"duplicate-work"}`, exit 2.
  - With a PATH `git` wrapper that answers `rev-parse --path-format=absolute --git-common-dir` the way a git too old for `--path-format` does (flag echoed, then `.git`), and passes every other call to real git: `{"verdict":"clean"}`, **exit 0**.
- `commonDirOf` throws on that shape by design. `checkout.mjs:110-118` pins it with `queue-runner-refusal.test.ts` › "a PATH-stubbed git that echoes --path-format=absolute and prints a relative, multi-line path makes commonDirOf throw".
- The module's own contract (`checkout.mjs:45-52`) says: "A bare catch here would turn … a git too old for `--path-format` … into the permissive answer — silently … swallowing it one level up would just move it." This catch does exactly that, one level up.
- At `c1bd4246` the same input crashed with exit 1, which every caller treats as not clean. Now the claim gate is told `clean` while the receipt says `duplicate-work`.
- The runner's own duplicate-work spawn runs with cwd = the main checkout, not the receipted branch, so the runner path is not affected. The 1.x claim gate run from the resumed branch is.
- The new test stubs **every** git call to fail, so branches are unavailable as well and the verdict is `unverifiable` for that other reason. It does not exercise the case where only the receipt read fails.

### 3. 250f4b12: the attempt cannot start whenever origin's default branch is ahead of the local object store (checklist item 4)

- Locations: `templates/agent-os/universal/.claude/scripts/runner/runner.mjs:876` (consumed at `:911`) and `.claude/scripts/runner/runner.mjs:876`.
- `base` now comes from `originSnapshot`, which is `ls-remote` and fetches nothing. There is no `fetch` anywhere in `runner.mjs`.
- `git worktree add -b <branch> <path> <sha>` needs that commit locally.
- **Probe:** a `runner-cli` fixture plus a second clone that pushes one commit to origin's default branch, with no fetch in the main checkout.
  - At head: `attempt-terminal {outcome:hold, reason:worktree-add-failed}`. Claude is never called, and the run ends.
  - With the base hunk reverted to local HEAD, the same fixture dispatches Claude.
- This is the normal state after an owner merges a PR on the host, including a previous runner attempt's branch.
- The failure is closed, but:
  - the reason does not name the unfetched base;
  - no test pins origin-ahead (the new test covers only local-ahead);
  - no doc states that the main checkout must have fetched origin's default head. The contract, the loop SKILL.md, AGENTS.md and the prompt only say the branch "starts from origin's default branch".
- This is the same class as R5 blocker 4: a setup that worked at the previous head becomes unusable, and nothing states or pins the limit.

## Acceptance (C8)

- Per the brief, this is the owner's decision. It is not counted as a code blocker, and R5's carried id `RP-619|acceptance|real-small-item-unestablished` passes to the owner rather than being dropped.
- I did not read c25797, c25803, c25811 or the run-4 record, so I cannot confirm the terminal records independently.
- The four reported endings (max-turns hold, digest-unreadable after a timeout, no-effect twice) do not include `worktree-add-failed`. Blocker 3 therefore did not cause those runs to fail, as far as the reported outcomes show.
- Blocker 3 would have the outcome `worktree-add-failed` on any acceptance run started from a checkout that has not fetched.

## Evidence

- Diffed `c1bd4246..47e1b056` and read each branch commit.
- Template and dogfood code copies are byte-identical.
- Targeted template suites at head: 43 files, 588 passed, 0 skipped.
- Eight one-hunk revert mutations, all red as tabled above. Origin-ahead probe at head and with the base hunk reverted. Duplicate-work CLI probed with real git and with an old-git `rev-parse` wrapper. `classify` called directly with and without a receipt.
- One `mktemp -d` under the scratchpad, deleted by exact path. `git status` in the worktree is clean, and nothing was edited, committed or pushed.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "docs/command-contract.md",
      "line": 2541,
      "id": "command-contract.md|contract-drift|D2 one-hand-back limit and manual recovery unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "D2 (spec K4) requires the one-hand-back-per-item limit and the manual receipt-removal recovery to be stated with pointers to the K4 tests; the Experimental runner hand-back section (2492-2557) states neither; the limit lives only in checkout.mjs:224-231's comment and error"
    },
    {
      "file": "templates/agent-os/universal/.claude/skills/loop/SKILL.md",
      "line": 147,
      "id": "template-claude-loop-SKILL.md|contract-drift|D2 one-hand-back limit and manual recovery unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "hand-back paragraphs (96-159) carry no D2 limit or recovery wording; spec K4 names this paragraph"
    },
    {
      "file": "templates/agent-os/universal/.agents/skills/loop/SKILL.md",
      "line": 147,
      "id": "template-agents-loop-SKILL.md|contract-drift|D2 one-hand-back limit and manual recovery unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "Codex projection of the same hand-back paragraph; same omission"
    },
    {
      "file": ".claude/skills/loop/SKILL.md",
      "line": 147,
      "id": "claude-loop-SKILL.md|contract-drift|D2 one-hand-back limit and manual recovery unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "dogfood copy of the same hand-back paragraph; same omission"
    },
    {
      "file": ".agents/skills/loop/SKILL.md",
      "line": 147,
      "id": "agents-loop-SKILL.md|contract-drift|D2 one-hand-back limit and manual recovery unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "dogfood Codex copy of the same hand-back paragraph; same omission"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 215,
      "id": "template-runner.mjs|contract-drift|D1 gh token auth dropped from duplicate-work child unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "duplicate-work child now gets minimalChildEnv (no GH_TOKEN/GITHUB_TOKEN); a token-authenticated GitHub origin gets duplicate-work exit 3 -> hold unverifiable stop:true at the first item; worked at c1bd4246 (full env); read from code, not probed; spec K1 has no Docs line, so this is not claimed as a spec requirement: the finding is a behaviour change from the previous head that no doc, contract, SKILL or code comment states (R5 blocker-4 class)"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 215,
      "id": "runner.mjs|contract-drift|D1 gh token auth dropped from duplicate-work child unstated",
      "rule": "checklist item 4 — contract drift",
      "note": "dogfood copy of the same unstated D1 limit"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/duplicate-work.mjs",
      "line": 542,
      "id": "template-duplicate-work.mjs|error-handling|bare catch makes unreadable common dir clean",
      "rule": "checklist item 3 — error handling (failure path lies to the caller)",
      "note": "catch maps any commonDirOf throw to receipt=null; classify :246 then skips the own branch, so a receipted own branch whose remote head moved reports clean/exit 0 instead of duplicate-work/exit 2 (CLI probe from a checkout of the receipted branch, the shape runner-resume-admission › 'keeps a moved receipted branch as duplicate-work when that branch is the current checkout' pins with a readable receipt: real git -> duplicate-work exit 2, old-git --path-format wrapper -> clean exit 0; the runner's own spawn runs from the main checkout and is unaffected); the comment at :538 'a receipt can only SUPPRESS a match' is false; contradicts checkout.mjs:45-52 'swallowing it one level up would just move it'; c1bd4246 crashed exit 1 (not clean); new test stubs all git so it never isolates this case"
    },
    {
      "file": ".claude/scripts/duplicate-work.mjs",
      "line": 542,
      "id": "duplicate-work.mjs|error-handling|bare catch makes unreadable common dir clean",
      "rule": "checklist item 3 — error handling (failure path lies to the caller)",
      "note": "dogfood copy of the same fail-open catch"
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 876,
      "id": "template-runner.mjs|contract-drift|origin-ahead base not fetched -> worktree-add-failed",
      "rule": "checklist item 4 — contract drift",
      "note": "base SHA now comes from ls-remote with no fetch; when origin's default branch is ahead of the local object store (normal after a host-side merge), worktree add -b ... <sha> fails; probe: hold worktree-add-failed and Claude never called at head, while the same fixture dispatches with the base hunk reverted to local HEAD; reason does not name the cause, origin-ahead is untested (new test covers local-ahead only), and no doc states the fetched-checkout precondition"
    },
    {
      "file": ".claude/scripts/runner/runner.mjs",
      "line": 876,
      "id": "runner.mjs|contract-drift|origin-ahead base not fetched -> worktree-add-failed",
      "rule": "checklist item 4 — contract drift",
      "note": "dogfood copy of the same origin-ahead regression"
    }
  ],
  "advisories": [
    "a5a99916 win32 skips: the shared reason says 'these two tests drive a real runner session end-to-end', which is wrong for runner-receipt-durability.test.ts:87 (it calls writeHandedBackReceipt with platform darwin and needs a directory fd) and for the 20 runner-exec.test.ts skips (they drive claude-dispatch.mjs exec directly, and claude-dispatch.mjs has no win32 gate of its own). The skips are defensible on substance: runner.mjs main() refuses win32 at :181-186 before both hand-back and run (:1073), and the dispatcher is only spawned from runner.mjs. The same commit also changed the NODE_OPTIONS preload to a file URL, which may have been the real Windows failure. Windows was not run here",
    "decision-records.test.ts RP-619a test rewrites the tracked templates/agent-os/universal/layers.json in place (restored in finally) while maxWorkers:2 runs other files; a fixture copy would avoid a parallel reader seeing the patched manifest",
    "C8 acceptance is the owner's decision per the brief; R5 id RP-619|acceptance|real-small-item-unestablished is handed to the owner, not closed by this review"
  ],
  "evidence": [
    "diffed c1bd4246..47e1b056; read eb5cecd3, a5a99916, 250f4b12, 47e1b056; template and dogfood code copies byte-identical",
    "R5 fix spec and R5 code report read; Jira c25792 and acceptance comments c25797/c25803/c25811 NOT read (D1/D2 from the spec paraphrase)",
    "template suites runner-*, duplicate-work, decision-records, layers-split, queue-lifecycle, evidence-pointers, dogfood, command-contract: 43 files, 588 passed, 0 skipped (darwin)",
    "one-hunk revert mutations in one mktemp -d scratch copy: K2, K3, K4(a), K1(a), K1(b), duplicate-work catch, attempt base, decision-records layers all red; K3 reason at head plan-line-present",
    "probes: origin-ahead runner-cli fixture (head: worktree-add-failed, no dispatch; base reverted: dispatch); duplicate-work CLI on a receipted moved-head branch with real git (duplicate-work exit 2) vs an old-git --path-format wrapper (clean exit 0); classify with and without a receipt",
    "merge 8b06c5ea: empty combined diff (no manual resolution); R6 exit rule (c25792) not read and not applied; Windows not run",
    "scratch dir deleted by exact path; worktree git status clean; no edits, commits or pushes"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
