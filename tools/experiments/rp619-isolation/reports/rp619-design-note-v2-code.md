# RP-619 design note v2 (whole-process isolation and runner push): code-reviewer, round 2

**Note reviewed:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v2 (241 lines). Line numbers below as `v2:N`.

**Code read:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies), as in round 1. This round adds:

- `queue/plan-md.mjs` 136-150;
- `queue/jira.mjs` 133-150 and 205;
- `queue/github-issues.mjs` 119 and 224;
- `unattended-flag.mjs` 373-376;
- `stop-flag.mjs` 32-44;
- `runner-cli.test.ts` 565-650;
- the `ci.yml`/`e2e.yml` jobs.

**Evidence limits.** These are unchanged from round 1:

- I did not read the text of c25792, c25827, c25828, c25831, c25835 or the owner's 2026-12-14 message;
- the owner inputs are checked as the note restates them;
- the vendor documentation quotes (v2:35-39) are not verified.

I did not read `reports/rp619-design-note-security.md`, so I did not verify the three measured facts attributed to it (v2:31-33).

## 1. The round-1 blockers, by id

| v1 id (short)                                     | Status                                   | Why                                                                                                                                                                                                                                |
| ------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1 `outside checks run session code unsandboxed`  | **Closed**                               | v2:52 and v2:120 run the DoD checks inside the isolation, with no network. The new install contradiction is N1 below.                                                                                                              |
| B2 `observer outcomes … called unchanged`         | **Open (narrowed)**                      | D-P (v2:224) now records the c25503 amendment. §3 still leaves three outcomes and the stop/continue column unmapped (see 2.1).                                                                                                     |
| B3 `held unpushed attempt has no hand-back …`     | **Closed as to re-dispatch; superseded** | Retention and D-H answer re-dispatch. The extended hand-back has no resume path and cannot pass the existing proof (N2, N3).                                                                                                       |
| B4 `disableAllHooks retires flag …`               | **Refuted**                              | v2:90 says the hooks load in the clone and that the flag and `config.allow` "keep governing edits as before". The flag lives in the operator's home, which the isolation removes (see 2.2).                                        |
| B5 `dispatch argv drops agreed …`                 | **Closed**                               | v2:85-89: stdin prompt, `--allowedTools`, `--max-budget-usd`, `acceptEdits\|auto`.                                                                                                                                                 |
| B6 `canary outside check-run, init check …`       | **Open (re-scoped)**                     | `check-run` wraps the exec and the ceilings apply (v2:89). Two gaps remain: stop classes are called "unchanged" although they cannot see inside a container, and no per-attempt mechanism produces `isolation-unproven` (see 2.3). |
| B7 `linked worktree shares writable common dir …` | **Closed; superseded**                   | Fresh clone from the mirror plus a bundle (v2:107-108). Every existing worktree-bound code path is left unmapped (N2).                                                                                                             |
| B8 `second spellings …`                           | **Open (re-scoped)**                     | Closed: the forbidden set reuses `unattended-flag.mjs`; the deny lists are moot. Still open: the scope "one list" (N4), the global git config (N5) and `originUrl` in duplicate-work (N6).                                         |
| B9 `secret sweep names generator-only script`     | **Closed**                               | v2:94 names `lib/secrets.mjs`. The `layers.json` change is now an advisory.                                                                                                                                                        |
| B10 `acceptance criteria not checkable`           | **Open (narrowed)**                      | Closed: completed, retention, hand-back, egress and stderr. Still open: criterion 5 under the recommended D-CI (a) (see 2.5).                                                                                                      |
| B11 `canary counts a probe error as a denial`     | **Closed**                               | Each probe now has a positive control outside the isolation that must show the marker (v2:181).                                                                                                                                    |
| B12 `decisions D-S/D-A mis-shaped …`              | **Open (narrowed)**                      | Closed: D-I, D-H, D-CI, Linux (v2:214) and I-2 (own home, cross-user kill). Still open: D-S (a) is false for two of the three adapters (see 2.4).                                                                                  |

## 2. Blocking findings

### 2.1 (v1 B2, still open) §3 maps only the new hold reasons. `unchecked` and `no-effect` disappear, and so does every reason's stop/continue (checklist item 6)

- **`unchecked`.** The agreed outcome is "pushed but there is no dod-checks.json" (design v2 e; `observer.mjs:127-128`; `checks.mjs:28-44`, which returns `no-dod-checks-at-base`). v2:120 and v2:155 do not say whether a base without DoD checks is pushed, held or refused.
- **`no-effect`.** The agreed rule is "no commit is no-effect, not completed", pinned in `observer.mjs:24-25` › "an attempt branch that equals the base (no commit) is no-effect, not completed".
  - Under v2, head = base is refused at verify (v2:111).
  - A bundle of an empty `base..HEAD` range is refused by `git bundle create` itself, which would land in `bundle-invalid` (v2:159).
  - Today, `no-effect` is released (`attempts.mjs:284-285`). Under v2 it would read as held. Which one applies is not stated.
- **Stop or continue, and outcome or hold.** v2:156 says each new reason "gets a unit row" in "the existing stop and outcome tables", but gives no rows. It does not say:
  - whether `secret-in-diff` or `push-unverified` stops the runner;
  - whether `checks-failed-prepush` is the agreed outcome `checks-failed` or a `hold`.

### 2.2 (v1 B4, refuted) The unattended flag and the session hooks' journal cannot work inside the isolation as v2:90 claims (checklist item 6)

- **The flag lives in the operator's home.** `unattended-flag.mjs:373` resolves it to `<home>/.claude/<scoped basename>`, scoped by the checkout root. guard-rulebook reads it through `readUnattended` (`guard-rulebook.mjs:303-369`).
  - The isolation has "**no** operator home directory" (v2:55), and the clone has a different root.
  - So the in-session guard-rulebook sees **no flag**. It reads the session as attended and does not refuse rulebook edits.
  - The runner's own arm/verify/clear (`runner.mjs:127-155`, `flagEnv` with `CLAUDE_PROJECT_DIR: worktree`) acts on the host flag, which no in-session hook reads.
  - "Keep governing edits as before" is therefore false. Either the runner arms a flag inside the isolation, under the clone's root, or the claim goes.
- **The journal directory is not mounted.**
  - Design v2 d: "check-run, the outside checks and the session's hooks get RIG_RUN_DIR=<run>/attempts/<token>/".
  - The attempt directory is on the host (`runner.mjs:859`). v2:66 mounts only the clone read-write.
  - If the directory stays unmounted, the session hooks' records have nowhere to go.
  - If it is mounted, the session can write the per-attempt journal from which the runner reads its own `check-result` survivor receipt (`runner.mjs:953-960`, and `nativeHandBackProof` :770-774).
  - The note chooses neither.
- **The kill switch.** guard-bash's STOP file is also in the operator's home (`stop-flag.mjs:32-44`), so it is invisible inside. The runner-side `brakeIsOn` check still applies; this belongs with the advisories.

### 2.3 (v1 B6, re-scoped) Stop classes are called "unchanged", and the owner's fail-closed input has no per-attempt mechanism (checklist item 6)

- **Stop classes cannot see the session.** v2:89 says the `check-run` stop classes "apply unchanged". The survivor report reads the host process group and output-file holders (`stop-class.mjs` over `check-run.mjs`'s `survivors`). Processes inside a container or VM are not in that group, so the scan reports "group empty / clean-unknown" for a session it cannot see. v2:71 itself lists "timeout and kill mapped onto the existing stop classes" as work to do. The two lines contradict each other, and the mapping is not given.
- **Nothing produces `isolation-unproven` per attempt.** Fixed input v2:19: "Fail closed when isolation cannot be shown." The only per-attempt checks are runtime presence and image hash (N1 in §4, v2:201). The mounts, network policy and probe controls are verified only in the one-off acceptance run (v2:181). §3 lists `isolation-unproven` (v2:158), but nothing in §1 or §2 produces it before each session.

### 2.4 (v1 B12, narrowed) D-S (a), "a `runner-scope` block in the item text", does not work for every adapter (checklist item 6)

v2:227 says it "works for every adapter (Jira body, GitHub issue body, a PLAN.md line block)". The code disagrees for two of the three:

- **PLAN.md.** An item is one line, and `body` is deliberately `null` (`plan-md.mjs:142-147`: "a flat list has no per-item body … `raw` … is not a body"). No "line block" exists in the parser or the adapter contract.
- **Jira.** `body` is `descriptionTextOf(issue)` (`jira.mjs:133-150`, :205). It flattens ADF to node text and drops node types and attributes, so a code block's fence and language tag (`runner-scope`) never reach the runner.
- **GitHub.** Only the GitHub body (`github-issues.mjs:119`) carries the text verbatim.

Also:

- A plan-md item's scope must always include the plan file, because the prompt makes the session delete its line (`claude-dispatch.mjs:140`) and `completed` requires the line gone (`observer.mjs:136-153`). The note does not say so.
- v2 no longer says where the scope is recorded at claim time (v1 put it in the attempt record).

### 2.5 (v1 B10, narrowed) Acceptance criterion 5 cannot pass under the recommended D-CI (a) (checklist item 6)

- v2:197 requires "the required checks complete green" on the pushed SHA.
- The required check is the `ci` job (`ci.yml:52`). `ci.yml` has no `workflow_dispatch` (its `on:` lists only `push: [master]` and `pull_request`). D-CI (a) (v2:149, :229) dispatches `e2e.yml`, which contains no `ci` job. Under the recommended option, the required check never runs.
- D-CI (a) also names this repository's `e2e.yml` inside the runner, which is a shipped payload. A generated rig ships no CI workflow (AGENTS.md, "Generated rigs ship no CI workflow by default"), so the runner would dispatch a workflow most rigs do not have.

## 3. New blocking findings

### N1. Dependencies cannot be installed under the egress rule v2 sets (checklist item 6)

v2:52 runs "the dependency install" inside the isolation. v2:60 restricts egress to "the Claude API endpoint (and none at all for the DoD-check phase)". A `pnpm install` from the clone cannot then reach a registry, and nothing says dependencies are baked into the pinned image or pre-fetched by the runner. Without them, the in-session TDD (v2:90, "in-session DoD run stays") and the outside checks in acceptance 4 ("green", v2:196) cannot run.

### N2. "The runner never runs git inside a session-writable repository" (v2:98) contradicts every existing worktree-bound path, and §1c lists none of them (checklist item 6)

Each of these runs git in the attempt worktree, or depends on it being a linked worktree of the main checkout:

- **Hand-back proof** (`runner.mjs:756-790`):
  - `commonDirOf(worktree) !== commonDir` refuses, which always fails for a separate clone;
  - `branch --show-current` and `rev-parse HEAD` in the worktree;
  - `ls-remote origin` in the worktree;
  - `planBindingMatches` runs `git show <baseSha>:<plan>` in the **main checkout** (`runner.mjs:740-754`), but v2:107 fetches the base only into the mirror.
- **Observer:** `merge-base --is-ancestor` and `show <pushedHead>:<plan>` in the worktree (`runner.mjs:970-1000`).
- **Attribution:** `reflog show HEAD` in the worktree (`attribution.mjs:34`).
- **Outside checks:** `status`, `rev-parse` and `show` in the worktree (`checks.mjs:18-28`).
- **Attempt setup:** `git worktree add -b` in the main checkout (`runner.mjs:254`, 909-911).

Acceptance 6 (v2:198) requires "retention and hand-back of the completed attempt work as agreed". As coded, the agreed hand-back proof cannot succeed for a clone. The note must re-map each path, against the mirror or the bundle, or state that the proof changes.

### N3. The extended hand-back for held attempts has no resume path (checklist item 6: c25565, D2)

v2:168 and D-H (v2:225) hand back a held attempt "keeping the bundle as an artifact", with "the receipt bind[ing] the bundle's head instead of an origin head".

- **c25565 requires a re-take.** It asks for "a test showing a handed-back item can be re-taken, and that someone else's branch for the same item is still refused".
- **The agreed resume reads origin.** Design v2 §0 and the loop SKILL (95-150) say a 1.x session "makes its worktree from `origin/<attempt branch>`".
- **No branch exists.** A held attempt has no branch on origin, and the note says neither how a 1.x session gets the bundle from the runner state directory nor whether that branch is pushed later.
- **The receipt has one meaning today.** The schema is exact, and the contract (2541-2557) says the receipt "permits only that branch at that remote SHA through duplicate-work". v2 gives the same `headSha` a second meaning without saying how `classify` (`duplicate-work.mjs:240-246`) and D2's one-receipt-per-item rule treat it.

### N4. "There is not a second list" (v2:93): the scope reuses the flag's `allow` but changes what it means (`invariants.md`, "One mechanism, one implementation"; checklist item 6)

- **Today.** `allow` governs only **rulebook** paths. An entry outside `RULEBOOK_PREFIXES` is "not widening and is accepted", and ordinary source is always editable (autonomy.md "Never" tier; `unattended-flag.mjs:291-298`, :471, :500). The default `[]` means "no rulebook edits; source free".
- **v2:113.** The same list refuses "a path outside the item scope" for **every** path, so `[]` would refuse any change.

This is one list carrying two meanings: in-session through guard-rulebook, which in any case sees no flag (2.2), and at push. It is not one mechanism. The note must state the new meaning, and what `config.allow` (global, `runner.mjs:893`) means once it is joined with the per-item scope.

### N5. `GIT_CONFIG_GLOBAL=<empty file>` contradicts D1/K1(b), and the push credential is never named (checklist item 6: D1, c25792)

- **K1(b) requires the global helper.** Runner git must honour a **global** `credential.helper`, pinned in `runner-cli.test.ts:570` › "RP-619 r5 K1(b) — post-session git still honours a GLOBAL credential.helper".
- **v2 removes it.** v2:101 sets `GIT_CONFIG_GLOBAL` to a runner-owned empty file for **every** runner git call, which removes that helper (and any `insteadOf`) for the origin fetch (v2:106) and the push (v2:121).
- **The credential is unnamed.** The minimal env has no `SSH_AUTH_SOCK` (`claude-dispatch.mjs:336`; threat model §1, origin is SSH).
- **Not recorded as an amendment.** The note does not say which credential the push uses, and does not record this as an amendment of D1.

### N6. Making duplicate-work use `runner.json`'s `originUrl` contradicts K1 and the layer direction (checklist item 6; checklist item 1)

- **K1 forbids changing the 1.x invocation.** v2:92 has duplicate-work use the operator-authored `runner.json` key `originUrl`. `specs/RP-619-r5-fixes.md` K1 says: "Do not change duplicate-work.mjs's own git invocation for the 1.x loop."
- **Layer direction.** `duplicate-work.mjs` belongs to the workflow layer, while `runner.json` ships only with the runner layer (contract 2477-2481). Making a workflow-layer script read runner-layer configuration inverts "runner requires workflow".
- **The motive is gone.** Under whole-process isolation the main checkout's `.git/config` is no longer session-writable, so the v1 reason for the change no longer applies.
- **"Compared byte-for-byte" (v2:92)** does not say what `originUrl` is compared with.

## 4. Advisories

- **A1. `protocol.allow=never`.** It also forbids the `file` protocol (v2:103), yet the runner makes the session clone and the check clone from the mirror, a local path (v2:107, :120). State the protocol each step uses.
- **A2. The bundle output path** (v2:108) is a second read-write mount, while v2:66 says only the clone is mounted read-write.
- **A3. Retained held records.** `reconcileRunner` (`runner.mjs:513-590`) skips only `completed`+journaled and `found-reaped` records. Every other retained terminal sets `acted` and stops, so a retained held record would stop every runner start. If that is intended, say so.
- **A4. A third block on re-dispatch.** "duplicate-work learns that a retained, held attempt blocks re-dispatch" (v2:169). The attempt record already blocks 1.x (`index.mjs next` refusal, design v2 c), and `heldItems` blocks the runner. The new block is a third spelling of the same thing, in a workflow-layer script.
- **A5. GitHub issue bodies.** A GitHub issue body can be edited by its author after the owner applies `runner-owned`. D-S (a) makes that text the push policy. Fixed input v2:18 is "policy … outside any area the agent can write". Refer this to security-scanner.
- **A6. Two positive controls do not fit their probes.** The "marker SSH directory" does not exercise `ssh-add -l`, which queries an agent. `gh auth token` outside the isolation returns the real keychain token. State the signature of each control.
- **A7. "A small item … derived beforehand by replaying the planned change"** (v2:177, :215). The agreed wording is "a real item"; say whether this item is a real tracker item.
- **A8. Layer and contract changes.** The new runner modules (mirror, bundle import, verify/push, isolation lifecycle) change `layers.json`, the "exactly its own nine files" contract and the closed `runner.json` keys (`originUrl`, pins).
- **A9. `--force-with-lease` in the runner** (v2:121). State that a create-only lease is not a "force-push a shared branch" (autonomy.md "Never"), so a later reader does not route around a guard.
- **A10. The figure "3 of 7"** (v2:234) is still not verifiable from the sources read.

## Verdict

HOLD.

- Closed: six round-1 blockers (B1, B5, B9 and B11 outright; B3 and B7 closed but superseded).
- Still open: six (B2, B6, B8 re-scoped, B10, B12 narrowed; B4 refuted).
- New: six blockers (N1-N6).

The four focus areas the coordinator named:

- **§1c hooks:** the flag claim does not hold (2.2).
- **§1c originUrl:** N6.
- **§3:** outcomes (2.1), worktree-bound code (N2) and resume (N3).
- **D-S (a) across adapters:** 2.4.
- **§4 checkability:** criterion 5 (2.5) and N1.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 156,
      "id": "design-note|item6|observer outcomes and outside-check contract changed but called unchanged",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "v1 B2 still open (narrowed): §3 does not map 'unchecked' (no dod-checks at base, checks.mjs:28-44) or 'no-effect' (head==base refused at v2:111; an empty base..HEAD bundle fails as bundle-invalid; observer.mjs:24-25 pins no-effect, released at attempts.mjs:284-285); no stop/continue column for any new reason; checks-failed-prepush vs the agreed checks-failed outcome unstated"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 90,
      "id": "design-note|item6|disableAllHooks retires flag/guard-rulebook and in-session DoD silently",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "v1 B4 closure refuted: the unattended flag lives at <home>/.claude/<scoped basename> (unattended-flag.mjs:373, keyed by root) and guard-rulebook reads it there (guard-rulebook.mjs:303-369); the isolation has no operator home (v2:55) and the clone has a different root, so in-session guard-rulebook sees no flag and allows rulebook edits; per-attempt RIG_RUN_DIR (design v2 d) is on the host and unmounted (v2:66); mounting it would expose the check-result receipts the runner trusts (runner.mjs:953-960, 770-774)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 89,
      "id": "design-note|item6|canary outside check-run, init check, usage ceilings and journal",
      "rule": "checklist item 6 — contradicts the item it claims to implement (stop classes; fixed input v2:19)",
      "note": "v1 B6 re-scoped: stop classes claimed 'unchanged' (v2:89) although check-run's process-group/holder scan cannot see container or VM processes, and v2:71 lists that mapping as undone; nothing in §1/§2 produces isolation-unproven per attempt: mounts, egress and probe controls are verified only in one-off acceptance (v2:181), against 'fail closed when isolation cannot be shown'"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 227,
      "id": "design-note|item6|decisions D-S/D-A mis-shaped and decisions missing",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "v1 B12 narrowed to D-S(a): plan-md items are single lines with body null by design (plan-md.mjs:142-147), so no 'PLAN.md line block' exists; Jira body is descriptionTextOf (jira.mjs:133-150, :205), which flattens ADF and drops a code block's fence and language tag; only the GitHub body is verbatim; plan-md scope must include the plan file (claude-dispatch.mjs:140; observer.mjs:136-153); where the scope is recorded at claim time is no longer stated"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 197,
      "id": "design-note|item6|acceptance criteria not checkable (CI trigger, missing agreed criteria)",
      "rule": "checklist item 6 — contradicts the item it claims to implement (restated acceptance point 1)",
      "note": "v1 B10 narrowed: the required check is the ci job (ci.yml:52) and ci.yml has no workflow_dispatch; recommended D-CI(a) dispatches e2e.yml, which has no ci job, so criterion 5 cannot pass; D-CI(a) also hardcodes this repo's e2e.yml into the shipped runner although generated rigs ship no CI workflow"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 60,
      "id": "design-note-v2|item6|dependency install inside isolation has no registry egress",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "v2:52 runs the dependency install inside the isolation; v2:60 limits egress to the Claude API and gives the DoD phase none; nothing bakes dependencies into the image or pre-fetches them, so in-session TDD/DoD (v2:90) and green outside checks (v2:196) cannot run"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 98,
      "id": "design-note-v2|item6|existing worktree-bound code paths unmapped (hand-back proof, observer, attribution, checks)",
      "rule": "checklist item 6 — contradicts the item it claims to implement (c25706 hand-back, acceptance 6)",
      "note": "'never runs git inside a session-writable repository' vs code that runs git in the attempt worktree or needs it to be a linked worktree: nativeHandBackProof commonDirOf(worktree)===commonDir, branch/rev-parse/ls-remote in worktree (runner.mjs:756-790); planBindingMatches shows the base in the main checkout although the base is fetched only into the mirror (runner.mjs:740-754; v2:107); observer merge-base and plan show (runner.mjs:970-1000); attribution reflog (attribution.mjs:34); checks.mjs:18-28; worktree add (runner.mjs:909-911); acceptance 6 needs the agreed hand-back to work, and §1c lists none of these"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 168,
      "id": "design-note-v2|item6|extended hand-back for held bundles has no resume path",
      "rule": "checklist item 6 — contradicts the item it claims to implement (c25565 re-take requirement, D2)",
      "note": "a held attempt's bundle has no origin branch; the agreed resume makes the worktree from origin/<attempt branch> (design v2 §0; loop SKILL 95-150) and c25565 requires a tested re-take; the receipt's headSha gains a second meaning (bundle head) under the exact schema that 'permits only that branch at that remote SHA' (contract 2541-2557; duplicate-work.mjs:240-246), with no statement for classify or D2"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 93,
      "id": "design-note-v2|invariants|scope reuses the flag allow list but changes its meaning",
      "rule": "invariants.md — one mechanism, one implementation; checklist item 6",
      "note": "the flag's allow governs only rulebook paths and accepts ordinary source (unattended-flag.mjs:291-298, :471, :500; autonomy.md Never tier), so default [] means source is free; v2:113 refuses any path outside the scope, so the same list would refuse every change; two meanings in one list, plus global config.allow (runner.mjs:893) joined with the per-item scope, unstated"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 101,
      "id": "design-note-v2|item6|empty GIT_CONFIG_GLOBAL contradicts D1/K1(b); push credential unnamed",
      "rule": "checklist item 6 — contradicts the item it claims to implement (D1, c25792)",
      "note": "K1(b) requires runner git to honour a GLOBAL credential.helper, pinned at runner-cli.test.ts:570 'RP-619 r5 K1(b) — post-session git still honours a GLOBAL credential.helper'; v2:101 replaces global config with an empty file for every runner git call, including the origin fetch and the push; the minimal env has no SSH_AUTH_SOCK (claude-dispatch.mjs:336); the push credential is never named and the D1 amendment is not recorded"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 92,
      "id": "design-note-v2|item6|duplicate-work reads runner.json originUrl against K1 and the layer direction",
      "rule": "checklist item 6 — contradicts the item it claims to implement (K1); checklist item 1 — boundary violations (workflow layer depending on runner layer)",
      "note": "r5 K1: 'Do not change duplicate-work.mjs's own git invocation for the 1.x loop'; duplicate-work is a workflow-layer script and runner.json ships only with the runner layer (contract 2477-2481); under whole-process isolation the main checkout config is no longer session-writable, so the motive is gone; 'compared byte-for-byte' names no comparand"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 103,
      "note": "protocol.allow=never also forbids file:// and local-path clones from the mirror (v2:107, :120); state the protocol each step uses"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 108,
      "note": "the bundle output path is a second read-write mount, while v2:66 says only the clone is mounted read-write"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 166,
      "note": "reconcileRunner (runner.mjs:513-590) stops on every retained terminal that is neither completed+journaled nor found-reaped; a retained held record would stop every runner start; say if that is intended"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 169,
      "note": "the attempt record (index.mjs next refusal) and heldItems already block re-dispatch; teaching duplicate-work adds a third spelling in a workflow-layer script"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 227,
      "note": "a GitHub issue body is editable by its author after runner-owned is applied; making it the push policy conflicts with fixed input v2:18; refer to security-scanner"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 178,
      "note": "the marker SSH directory does not exercise ssh-add -l (which queries an agent), and gh auth token outside returns the real keychain token; state each control's signature"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 177,
      "note": "'a small item … replaying the planned change' vs the agreed 'a real item': say whether it is a real tracker item"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 100,
      "note": "the new modules change layers.json, the 'exactly its own nine files' contract and the closed runner.json keys (originUrl, pins)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 121,
      "note": "state that a create-only --force-with-lease is not 'force-push a shared branch' (autonomy.md Never)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 234,
      "note": "'3 of 7' delegated rounds still not verifiable from the sources read"
    }
  ],
  "evidence": [
    "design note v2 read in full (241 lines); round-1 report re-read for blocker ids",
    "code at 47e1b056 (template copies): runner.mjs, claude-dispatch.mjs, checks.mjs, observer.mjs, attempts.mjs, attribution.mjs, stop-class.mjs, config.mjs, duplicate-work.mjs, unattended-flag.mjs 291-298/373-376/471/500, stop-flag.mjs 32-44, guard-rulebook.mjs readUnattended calls, queue/plan-md.mjs 136-150, queue/jira.mjs 133-150/205, queue/github-issues.mjs 119/224, runner-cli.test.ts 565-650, ci.yml/e2e.yml triggers and jobs, command-contract 2466-2557",
    "item context as in round 1 (RP-619 comments to c25695, c25706, RP-612 c25502/c25503, r5 K1/K4); c25792/c25827/c25828/c25831/c25835 and the 2026-12-14 owner message NOT read; reports/rp619-design-note-security.md not read",
    "vendor documentation quotes not verified; no live run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
