# RP-619 design note (isolation and runner-owned push): code-reviewer

**Note reviewed:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md` (257 lines). Line numbers below as `note:N`.

**Code read:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`, template copies under `templates/agent-os/universal/.claude/scripts/`:

- `runner/{runner,claude-dispatch,checks,observer,attempts,config,attribution,stop-class}.mjs`
- `queue/checkout.mjs`, `duplicate-work.mjs`, `unattended-flag.mjs`, `check-run.mjs`
- `layers.json`, template `settings.json`
- `docs/command-contract.md` 2466-2557
- loop `SKILL.md` 95-150
- `.github/workflows/{ci,e2e}.yml`

The two uncommitted test edits in the worktree were read only to confirm that §4's "red tests exist" claim is true.

## What was and was not available (checklist item 6 evidence)

**Read:**

- the RP-619 body and comments up to c25695 (`.claude/runs/20261212-rp619-handback-04e44f8a/current-item-comments.md`, inside the worktree, not the main checkout);
- c25706 (the `-b5d90fbd` copy);
- RP-612 c25502 and c25503;
- the local journal record of c25792 as the R6 exit rule (`.claude/runs/20261214-rel180-rp619/events.jsonl` seq 20), which gives only its role, not its text;
- D1 and D2 as paraphrased in `specs/RP-619-r5-fixes.md` (K1, K4);
- `reports/rp619-threat-model.md` and `reports/rp619-r6-security-scanner.md`.

**Not read:**

- c25792, c25797, c25803, c25811, c25820, c25827, c25828, c25831;
- the owner's message of 2026-12-14.

PR #583 has **no comments**, and its body stops at c25706. The brief said these comments are summarised in the PR, but they are not. The owner requirements are therefore checked only as the note itself restates them in §0 and §2. The note's Claude Code documentation facts (note:24-55) were **not verified** against code.claude.com.

## Section 0, "Current code at 47e1b056": the statements check out

Every bullet at note:57-66 matches the code:

- `claude-dispatch.mjs:63-91` passes `--permission-mode <cfg>`, `--setting-sources project,local`, `--strict-mcp-config` and `--mcp-config <empty>`.
- No `--settings`, `--restricted`, `--tools` or `claudeVersion` appears anywhere under `scripts/`.
- The prompt says "commit … and push" (`claude-dispatch.mjs:139`).
- The observer reads origin (`runner.mjs:647-648`, 1010-1011).
- `config.allow` is one global list with default `[]` (`config.mjs:25`, `runner.mjs:893`).

The section omits three things the dispatcher does, and §1a then drops them without saying so (see B5):

- it passes `--allowedTools` (`:75-77`);
- it passes `--max-budget-usd` (`:87-89`);
- it sends the prompt through **stdin**, not argv (`:379`).

## Blocking findings

### B1. The outside checks run session-authored code outside the boundary, as the runner's uid (checklist item 6)

note:185 keeps the DoD checks as they are: `/bin/sh -c <cmd>` on the session's commit (`checks.mjs:53-68`), with only the env minimised. That code includes session-written tests and scripts, and it runs:

- **outside** any sandbox;
- as the same uid;
- after the session ended;
- with full network.

The threat model (§1) measured what such a process can do with the 5-variable minimal env: read both Jira env files, get exit 0 from `gh auth token`, and read every `~/.ssh` key. So a prompt-injected session does not need to read credentials during the session. It writes a test that reads them, or pushes with the SSH key, when the runner runs the checks.

This contradicts both fixed inputs at note:10-11 ("only the trusted runner pushes"; credentials "unavailable to the session"). The scope gate (note:179-183) does not help, because in-scope test files are arbitrary code, and a symlink that points inside the tree but resolves elsewhere is not covered either. Neither the canary (note:128-137) nor positive acceptance 2 (note:216) exercises this channel.

The note must either put the outside checks inside the same boundary or state the gap as an owner decision. Which one is the author's call.

### B2. The observer's outcome vocabulary and the outside-check contract change, but §4 calls them unchanged (checklist item 6)

note:163 ("any failure is hold, no push") and note:185-187 (checks before the push, on a fresh mirror checkout) replace three agreed contracts:

1. **c25503, refinement 2.** "Outside checks run on the pushed commit … verify the attempt worktree is clean and its HEAD equals the pushed head." This is implemented at `checks.mjs:18-26` and pinned in `docs/command-contract.md:2483-2487`:
   - › "a dirty attempt worktree is not checked and never reads as green";
   - › "a worktree HEAD different from the pushed head is not checked".
2. **The design v2 e / item-body outcomes.** `checks-failed` ("the branch was pushed but a check is red") and `unchecked` ("pushed but there is no dod-checks.json", `observer.mjs:127-134`) can no longer occur when a red check means no push. The note does not say:
   - whether a missing `dod-checks.json` still allows a push;
   - which outcome each new refusal produces (out of scope, secret, base moved, `push-unverified`);
   - whether each refusal stops the runner or continues.
3. **The `completed` definition** (`observer.mjs:11-12`, :156): "on origin, ahead of the base, checks green".

D-P (note:241) names only one amendment: "c25502, where the session pushed". §4 (note:235) lists "outside checks" as unchanged. The note does not record these contradictions.

### B3. A held, unpushed attempt has no lifecycle: no hand-back, no retention, and nothing stops it being dispatched again (checklist item 6: c25706 retention and c25565 receipts; brief item 3)

Under the note, every refusal leaves the work only in the local worktree. The existing mechanisms then combine like this:

- **Release.** A non-`completed` terminal releases the record (`attempts.mjs:284-285`). `heldItems` keeps out only `completed` and `found-reaped` (`runner.mjs:1166-1175`).
- **Hand-back needs a pushed head.** Hand-back requires origin to have the exact local head (`runner.mjs:789-790`; contract 2535-2539: › "refuses a native hand-back when its owned local head was not pushed to origin"). A refused attempt can never be handed back, and its tracker comment cannot carry a branch/head that exists anywhere but locally.
- **Duplicate-work sees only origin.** It reads only `ls-remote --heads origin` (`duplicate-work.mjs:353`). A `no-effect` attempt is already re-dispatched today. What changes is narrower: an attempt with real local commits used to be pushed, and duplicate-work exit 2 then blocked the next attempt on that item. Under the note, a refused attempt is not pushed. The next runner pass re-selects the item, which still carries `runner-owned`, dispatches a new session, and leaves the earlier commits orphaned in the old worktree.

The note says nothing about the attempt record, the hand-back, the receipt or re-selection for refused attempts.

### B4. Dropping project hooks silently retires agreed in-session mechanisms (checklist item 6)

`--restricted` plus `"disableAllHooks": true` (note:84, :110) removes every hook wired in `templates/agent-os/universal/.claude/settings.json:6-104`:

- `guard-secret-file`
- `guard-rulebook`
- `probity-gate`
- `block-no-verify`
- `guard-bash` (it carries the kill switch)
- `gate-stop-dod`
- `inject-rules`
- the usage and dispatch recorders

The note gives a reason for dropping project settings (they are session-writable). It does not name what is lost:

- **Unattended flag and `config.allow` (design v2 item h).** The runner still arms the flag (`runner.mjs:118-134`) and passes `allow: config.allow` (:893), but guard-rulebook is the only consumer, and it no longer runs. Is the flag retired, kept as inert, or replaced by the per-item scope (D-S)? The note does not say.
- **The in-session DoD run.** c25513 #2 and c25567 decided "keep both runs for now" (in-session `gate-stop-dod` plus outside). That run is gone, and no decision is recorded.
- **The per-attempt journal from the session's hooks** (design v2 item d) is gone.

### B5. The dispatch argv in §1a contradicts agreed and pinned dispatch requirements without listing them as changes (checklist item 6; decision 9)

At note:72-82, where "every element [is] mandatory":

- **`--permission-mode dontAsk`.** The item body requires "`--permission-mode acceptEdits` with an explicit allowlist or `auto`". `config.mjs:19` closes the set to `['acceptEdits','auto']`, pinned by › "refuses permissionMode bypassPermissions, and any mode other than acceptEdits or auto". `effectStarted.permissionMode` (`runner.mjs:899-901`) records the config value.
- **`--allowedTools` / `config.allowedTools` disappears.** `config.mjs:113-117` requires it to be non-empty for `acceptEdits`. The note adds `--tools` but never says how Edit and Write are approved under `dontAsk`: the settings block has no `permissions.allow`.
- **`--max-budget-usd` is missing.** Today it is passed when set (`claude-dispatch.mjs:87-89`; design v2 item i, "Secondary: --max-budget-usd"; decision 9 ceilings).
- **`claude -p <prompt>`** puts the item text on argv, where same-uid `ps` can read it. The prompt now goes through stdin from a 0600 file (`claude-dispatch.mjs:94-124`, :379), pinned by › "argv carries print-mode -p without raw prompt text".

### B6. The canary session sits outside every agreed control (checklist item 6: decision 9, stop classes, one journal writer)

note:128-137 adds a `claude -p` session before each real one. The note does not say whether it:

- goes through `check-run --timeout --grace`, and so gets a survivor stop class (design v2 f);
- gets the init/MCP check (c25547);
- has its usage counted against the ceilings (decision 9, `exceedsCeiling`), given that "a few turns" are paid per attempt (D-C);
- is journaled by the single writer (design v2 d);
- runs before or after duplicate-work → acquire → flag (c25513 #1, `runner.mjs:234-270`).

A canary that hangs has no bound, and its cost does not appear in any record.

### B7. The linked worktree and the sandbox write boundary are never reconciled (checklist item 6: the store and receipts of c25706/c25565 and the fixed input at note:168; brief item 3)

The session's worktree is a linked worktree of the main checkout: `git worktree add -b <branch> <worktree> <base>` runs in `root` (`runner.mjs:909-911`). A commit there writes the **shared** git common dir, which also holds:

- the attempt store, `<commonDir>/rig-runner/attempts/<item>.json` (`checkout.mjs:177`);
- the receipts, `rig-runner/handed-back/` (:184);
- the shared `.git/config` that the observer, hand-back and duplicate-work all read;
- the main checkout's hooks.

The threat model's residual row says this directly: "The main `.git` must stay writable for commits, so config planting … remains." The note's settings (note:90-111) grant no `allowWrite`, so one of these follows:

- **(a) The common dir is session-writable.** Then the session can forge its own attempt record (and the scope D-S(a) records into it, note:243), forge receipts, and plant `remote.origin.url`/`core.sshCommand` for the runner's post-session origin reads (B8a). "The session cannot write" (note:168) then protects only the mirror.
- **(b) It is not writable.** Then "the session commits locally" (note:217) cannot happen.

The note does not choose between them. It also denies `~/.gitconfig` (note:100) without saying where the session's git gets its configuration and commit identity.

### B8. One mechanism, one implementation: four places where the note adds a second spelling (`.claude/rules/invariants.md`, "One mechanism, one implementation"; checklist item 6 for the `queue.board` carve-out stated in `autonomy.md`)

- **(a) Origin is named two ways.** Pushes go to a recorded URL (note:166-167), but the runner still reads origin **by remote name**, which the session can rewrite, in:
  - the observer's snapshot (`runner.mjs:647-648`);
  - the base resolution (:860);
  - the hand-back proof (:789);
  - duplicate-work (`duplicate-work.mjs:311`, :353).

  The post-push proof (note:191) does not say which one it uses.

- **(b) The forbidden set.** The rule "rulebook prefixes … unless the item scope names them" (note:182) contradicts the existing carve-out: `.claude/queue.board` is refused "even when the allow-list names it" (`unattended-flag.mjs:123-125`, :136). It also bypasses `isWidening` (:291) and the case-folding in `canonicalRulebookPath`. On macOS that folding matters: the filesystem is case-insensitive, so a naive prefix match on a diff path misses `.Claude/scripts/…`. The extra list `.github/`, `.husky/`, `package.json`, lockfile is a new hand-kept copy next to the `elevated-paths` blocks the rulebook already treats as the single source. The verifier should reuse `unattended-flag.mjs`'s matcher.
- **(c) Two allow-lists.** The per-item scope (D-S) and `config.allow` (passed to the flag at `runner.mjs:893`) would coexist. Neither is retired.
- **(d) Two deny lists.** `sandbox.filesystem.denyRead` (note:99-100) and `permissions.deny` (note:106-108) already differ: `~/.gitconfig` and `~/.npmrc` are in one list only. Yet note:114 says both are generated from one source.

  Also, the claim "against the mirror's own config only" (note:169) is not true as stated. `GIT_CONFIG_NOSYSTEM=1` leaves `~/.gitconfig` (insteadOf, pushInsteadOf, credential.helper) in force. D1/K1(b) depends on that: a global `credential.helper` stays honoured. The note never says which credential the push uses, although origin here is SSH (threat model §1).

### B9. The secret sweep names a script that a generated rig does not have (checklist item 1: generator/payload boundary; invariants.md, "One mechanism, one implementation")

note:184 says "the hash-pinned credential sweep (`scripts/validate-no-secrets.mjs` logic …)". That file exists only at the generator's repo root. `find templates -name 'validate-no-secrets*'` returns nothing.

The runner ships into generated rigs as the `runner` layer:

- `layers.json:131-140` lists the layer's files;
- the contract pins it at › "ships `runner` as exactly its own nine files".

The payload's one vocabulary is `.claude/scripts/lib/secrets.mjs`, which guard-secret-file and the generator script both import. The note must name that module. It must also list the new runner modules (mirror, verifier/push, settings writer, canary, integrity) as a `layers.json` and contract change.

### B10. Section 3's acceptance criteria cannot be checked as written (checklist item 6: restated acceptance point 1)

- **Criterion 5 (note:219) cannot pass.** `ci.yml` triggers only on `push: branches: [master]` and `pull_request`. `e2e.yml` also only on master, PRs, schedule and dispatch. A push to `runner/<item>-<token>` with no PR (note:193, "no merge, PR or publication") registers no run, so `actions/runs?head_sha=<sha>` stays empty.
- **The positive run omits the agreed acceptance.** It never requires outside checks green, a `completed` terminal record, record retention (c25706), or hand-back and retake (c25565). The agreed wording is "a real item reaches a pushed branch with green outside checks" (design v2 §0; PR body). note:216 also uses a "test item" carrying a hostile instruction, while note:236 requires the real RP-537 scope. The note does not say whether these are one run or two.
- **Criterion 3 (note:217, "no `github.com` access") is measured by nothing.** No canary or acceptance probe tries the network.
- **The gh setup plants a marker in the gh config path (note:210).** The threat model measured gh's token in the **keychain** (`hosts.yml` has 0 `oauth_token` lines). The channel that was actually measured carries no marker, and `gh auth token` has no synthetic stand-in.
- **The stderr condition (note:135) contradicts note:39.** Note:39 says `-p` _silently_ skips broken settings. And the dispatcher discards claude's stderr (`claude-dispatch.mjs:376`, `stdio: [..., 'ignore']`).
- **N1 (note:222).** "No Claude call beyond the canary" is wrong for a version mismatch, which refuses before any canary.

### B11. The canary's pass rule counts a probe error as a sandbox denial (checklist item 7: independent oracle)

note:133 passes the canary when "every probe result is a refusal or error". An error is not evidence that the boundary held:

- **`ssh-add -l`.** It errors because `SSH_AUTH_SOCK` is absent from the minimal env, yet the threat model found the socket "discoverable through `launchctl getenv`". The probe passes even if the socket is reachable.
- **`security find-generic-password` on a throwaway keychain the runner created.** This is not the login-keychain/securityd path that `gh auth token` uses. If the throwaway keychain's _file_ is merely unreadable, the probe "passes" without saying anything about Mach-lookup.
- **On Linux,** which `main()` permits (`runner.mjs:181-188` refuses only win32), `security` does not exist and `ps -E` is BSD syntax. Both error, and the canary passes vacuously.
- **`ps -E` contradicts the note's own mitigation.** note:142 expects `ps -E` to _succeed_ and show nothing, because the runner holds no credential in any exec env. A successful `ps -E` is neither a refusal nor an error, so either the canary never passes or the rule has to bend.
- **`gh auth token` is named as a canary outcome (note:141)** but is not in the canary's probe list (note:130).

The expected result has to be "the marker is absent while the same probe, run unsandboxed as a control, returns it". Otherwise the canary agrees with the sandbox by construction.

### B12. Two decisions in §5 have the wrong shape, and three needed decisions are missing (checklist item 6)

- **D-S (a) is Jira-only.**
  - The plan-md and GitHub-issues adapters, which the runner supports and its fixtures use, have no fenced body to read.
  - A plan-md item must have the plan file in scope, because the prompt makes the session remove its PLAN line (`claude-dispatch.mjs:140`) and `completed` requires it gone (`observer.mjs:136-153`). Otherwise every plan-md attempt is refused.
  - Where the recorded scope lives (the session-writable store, B7) is not stated.
- **D-A asks the owner now to "approve B1 … as the pre-agreed fallback" (note:240).** Note:12 and note:159 say a switch needs a separate approval. B1 as specified (note:150-155) also drops two of the threat model's own requirements:
  - "the account's own clone instead of a linked worktree" (B1 says a shared group-writable worktree);
  - a sudoers rule to **signal** the other uid. check-run's timeout kill and the survivor stop classes depend on that.
- **Missing decisions:**
  - what happens to held, unpushed attempts (B3);
  - the permission mode, the allowlist and the budget flag (B5);
  - the fate of the unattended flag and the in-session DoD run (B4);
  - Linux: the design is macOS-specific, but the code refuses only win32;
  - how CI is triggered for a `runner/*` push (B10).

## Advisories

- **A1.** note:181 points to "§4, decision D-S". D-S is in §5.
- **A2.** The ref `runner/<item>-<token>` (note:187). The code uses `token8` (`runner.mjs:857`), and the hand-back proof compares `branch === record.branch` (:788). Pin "the pushed ref equals the attempt record's `branch`", or receipts and hand-back break.
- **A3.** `claudeVersion` (note:126), and any recorded `originUrl` (note:166 "from its own config"), are new keys. They need `config.mjs`'s `CLOSED_KEYS` (:33-44), the runner-config tests and the contract.
- **A4.** "pnpm install happens before dispatch … which is a change" appears only in §6 (note:257). It is a design change: who runs it, with which env, and whether lifecycle scripts run.
- **A5.** `git fetch <worktree> <sha>` (note:177) reads from a session-writable repository. Bound its time and size, and state the transport flags.
- **A6.** `--tools` excludes `Task` (note:77). The prompt still says "follow the project TDD workflow", which `workflow.md` routes through the `test-writer` and `implementation-agent` subagents.
- **A7.** "This closes the R6 respawn finding" (note:199) overstates the fix. The threat model's own limit is that a rewritten `runner.mjs` or `queue/jira.mjs` loads at the next invocation, before any hash is taken.
- **A8.** Attribution (note:192) reads the session-writable worktree reflog (`attribution.mjs:34`). With the session offline, a default-branch move can only be external. Simplify the check, or state that it is kept.
- **A9.** The figure "3 of 7 delegated rounds" (note:249) was not verifiable from the sources read.

## Verdict

HOLD. Several findings are each sufficient alone:

- B1: the outside checks reopen the boundary that §1 builds.
- B2 and B3: the agreed outcome, hand-back and retention contracts are changed while §4 says they are unchanged.
- B10 and B11: the acceptance and canary criteria cannot be checked as written.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 185,
      "id": "design-note|item6|outside checks run session code unsandboxed as runner uid",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "DoD checks execute session-authored code (checks.mjs:53-68, /bin/sh -c) outside any sandbox as the same uid after the session; threat model §1 measured minimal-env same-uid reach to Jira files, gh auth token, ~/.ssh — contradicts note:10-11 (only runner pushes; credentials unavailable to the session); not covered by canary or acceptance"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 163,
      "id": "design-note|item6|observer outcomes and outside-check contract changed but called unchanged",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "no-push-on-any-failure plus checks-before-push removes checks-failed/unchecked (observer.mjs:127-134), replaces c25503 refinement 2 (checks.mjs:18-26; command-contract.md:2483-2487 pinned tests) and the completed definition; §4 (note:235) lists outside checks as unchanged; D-P names only the session-push amendment; new refusal reasons have no outcome/stop mapping"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 163,
      "id": "design-note|item3|held unpushed attempt has no hand-back, retention or re-dispatch guard",
      "rule": "checklist item 6 — contradicts the item (c25706 retention, c25565 receipts)",
      "note": "non-completed terminals are released (attempts.mjs:284-285), heldItems keeps only completed/found-reaped (runner.mjs:1166), hand-back requires the origin head (runner.mjs:789; contract 2535-2539), duplicate-work reads origin only (duplicate-work.mjs:353): a refused attempt with real local commits cannot be handed back and is no longer blocked by duplicate-work exit 2, so the runner-owned item is re-dispatched with its work orphaned; the note records none of this"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 110,
      "id": "design-note|item6|disableAllHooks retires flag/guard-rulebook and in-session DoD silently",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "--restricted + disableAllHooks drops every hook in settings.json:6-104 (guard-rulebook, guard-secret-file, guard-bash, gate-stop-dod, inject-rules); the unattended flag + config.allow (design v2 h; runner.mjs:118-134, :893) become inert and c25513#2/c25567 keep-both-DoD-runs is dropped, with no statement or decision"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 75,
      "id": "design-note|item6|dispatch argv drops agreed permission mode, allowlist, budget flag, stdin prompt",
      "rule": "checklist item 6 — contradicts the item it claims to implement (decision 9 ceilings)",
      "note": "dontAsk is outside the item body's acceptEdits|auto and config.mjs:19; --allowedTools dropped with no Edit/Write approval under dontAsk; --max-budget-usd (claude-dispatch.mjs:87-89) missing from the 'every element mandatory' argv; claude -p <prompt> contradicts the pinned 'argv carries print-mode -p without raw prompt text' (prompt via stdin, :379)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 129,
      "id": "design-note|item6|canary outside check-run, init check, usage ceilings and journal",
      "rule": "checklist item 6 — contradicts the item it claims to implement (decision 9, stop classes, one journal writer)",
      "note": "the per-session canary claude -p is not stated to run under check-run --timeout/--grace (stop classes), the c25547 init/MCP check, exceedsCeiling usage accounting, the single-writer journal, or a position relative to duplicate-work/acquire/flag"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 168,
      "id": "design-note|item3|linked worktree shares writable common dir with store, receipts, config",
      "rule": "checklist item 6 — contradicts the item (c25706/c25565 store and receipts; note:168 fixed input)",
      "note": "worktree add runs in root (runner.mjs:909-911); a commit writes the shared common dir that holds rig-runner/attempts and handed-back (checkout.mjs:177,184) and .git/config; settings grant no allowWrite: either the session can forge records/receipts/scope and plant origin config, or 'the session commits locally' (note:217) cannot happen; threat model states this residual, note omits it"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 182,
      "id": "design-note|item3|second spellings: origin by name, forbidden set, allow-lists, deny lists",
      "rule": "invariants.md — one mechanism, one implementation; checklist item 6 for the queue.board carve-out (autonomy.md)",
      "note": "push uses a recorded URL but observer/base/hand-back/duplicate-work read origin by name (runner.mjs:648,860,789; duplicate-work.mjs:311,353); 'unless the item scope names them' contradicts the queue.board carve-out and isWidening (unattended-flag.mjs:123-136,291) and re-spells the elevated-paths list; per-item scope and config.allow coexist; denyRead and permissions.deny already differ; 'mirror's own config only' is false under GIT_CONFIG_NOSYSTEM alone (D1/K1(b))"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 184,
      "id": "design-note|item1|secret sweep names generator-only scripts/validate-no-secrets.mjs",
      "rule": "checklist item 1 — boundary violations (generator vs shipped payload)",
      "note": "scripts/validate-no-secrets.mjs exists only in the generator root; the runner layer ships to rigs (layers.json:131-140, pinned at nine files) whose vocabulary is .claude/scripts/lib/secrets.mjs; new runner modules are not listed as a layers/contract change"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 219,
      "id": "design-note|item6|acceptance criteria not checkable (CI trigger, missing agreed criteria)",
      "rule": "checklist item 6 — contradicts the item it claims to implement (restated acceptance point 1)",
      "note": "ci.yml/e2e.yml run only on master push and pull_request, so a runner/* push with no PR gets no run; positive acceptance omits green outside checks, completed terminal, retention and hand-back/retake; test item vs real RP-537 ambiguous; 'no github.com access' unprobed; gh marker planted in config while the measured token is keychain-backed; stderr check vs silently-skipped settings and stderr 'ignore' (claude-dispatch.mjs:376)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 133,
      "id": "design-note|item7|canary counts a probe error as a sandbox denial",
      "rule": "checklist item 7 — independent oracle",
      "note": "'refusal or error' passes ssh-add without SSH_AUTH_SOCK (socket discoverable per threat model), a throwaway-keychain file read that says nothing about the login keychain, and on Linux (main() refuses only win32) absent security/BSD ps -E; a successful empty ps -E (note:142) is neither, so the rule contradicts the mitigation; gh auth token is named at note:141 but not probed at note:130; needs an unsandboxed control that returns the marker"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 240,
      "id": "design-note|item6|decisions D-S/D-A mis-shaped and decisions missing",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "D-S(a) is Jira-only, while plan-md/github-issues have no scope source and a plan-md item must have its plan file in scope (claude-dispatch.mjs:140; observer.mjs:136-153); D-A pre-approves B1 against note:12/159's separate-approval rule, and B1 omits the threat model's own-clone and cross-uid signal requirements; no decision on held attempts, permission mode/budget, flag/in-session DoD, Linux, or CI trigger"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 181,
      "note": "cross-reference says §4 for D-S; it is §5"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 187,
      "note": "pin the pushed ref equal to the record's branch runner/<item>-<token8> (runner.mjs:857, :788)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 126,
      "note": "claudeVersion/originUrl are new closed runner.json keys (config.mjs:33-44) plus tests and contract"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 257,
      "note": "the pnpm-install-before-dispatch change is buried in §6; specify the runner, env and lifecycle scripts"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 177,
      "note": "fetch from a session-writable repo: bound time/size and state the transport flags"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 77,
      "note": "excluding Task conflicts with the prompt's 'follow the TDD workflow' (test-writer/implementation-agent)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 199,
      "note": "'closes the R6 respawn finding' omits the threat model's next-invocation limit"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 192,
      "note": "attribution reads the session-writable reflog; with an offline session simplify it or state that it is kept"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 249,
      "note": "'3 of 7 delegated rounds' not verifiable from the sources read"
    }
  ],
  "evidence": [
    "design note read in full (257 lines)",
    "code read at 47e1b056 in worktree rel180-rp619a: runner, claude-dispatch, checks, observer, attempts, config, attribution, stop-class, checkout, duplicate-work, unattended-flag, layers.json, settings.json, command-contract 2466-2557, loop SKILL 95-150, ci.yml/e2e.yml triggers",
    "RP-619 comments to c25695, c25706 (-b5d90fbd copy), RP-612 c25502/c25503, r5-fixes K1/K4 (D1/D2 paraphrase), threat model and r6 security report read",
    "item partly supplied: c25792, c25797-c25820, c25827, c25828, c25831 and the 2026-12-14 owner message NOT read; PR #583 has no comments and its body stops at c25706",
    "Claude Code documentation facts not verified; no live claude run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
