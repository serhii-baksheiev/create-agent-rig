# RP-619: R5 blocker classes (head c1bd4246)

Reports: `reports/rp619-r5-{code-reviewer,security-scanner,prose-reviewer}.md`. They are read-only; never write into them.
Edit the templates, then run `node scripts/sync-agent-os.mjs`. Every class gets its failing test first.

## K1. Env-only (decision D1, Jira RP-619 c25792); NO config snapshot/diff

- Remove `credential.helper=` and `core.sshCommand=ssh` from SESSION_SAFE_GIT_FLAGS. Keep `core.fsmonitor=false` and `core.hooksPath=<empty>`.
- The duplicate-work child the runner spawns gets `minimalChildEnv`, the same env the session had. It never receives the runner's full env (no JIRA__, GH_TOKEN, GITHUB_TOKEN, CLAUDE_ or foreign RIG_*).
- Where gh then cannot authenticate, duplicate-work reports unverifiable and the attempt holds. That is a stated limit.
- Do not change duplicate-work.mjs's own git invocation for the 1.x loop.

Tests:

- (a) The env the duplicate-work child receives from the runner lacks the planted secret-shaped vars, while PATH and HOME are present.
- (b) Post-session git still honours a GLOBAL credential.helper. In an isolated HOME with `.gitconfig` setting `credential.helper`, `git config --get credential.helper`, run through the runner's own git path (its flags and env), returns the global value.
- (c) The existing fsmonitor test stays green.

## K2. Recovery stop is incomplete

Addresses code "retained terminal cancels recovery stop".

`reconcileRunner` must set the recovered flag for EVERY record it reconciles or projects this pass, including:

- a terminal record whose `trackerProjection` was pending and gets projected now;
- the dead-PID interrupted case.

The result is `stop: true`.

Test: a store holding a retained completed record plus a terminal record with a pending projection gives `stop:true`, and the item is not re-dispatched. This must stay consistent with `runner-cli-reconcile` › "reconciles a persisted terminal, then stops before queue selection…".

## K3. The configured planPath is untested

Addresses code "configured planPath unpinned".

Test: a plan-md item whose configured plan is NOT `PLAN.md`. At the pushed head the configured plan still lists the item, while a `PLAN.md` exists that lacks it. The outcome must be `hold`, never `completed`.

## K4. One hand-back per item: state and test the limit (decision D2, c25792); no re-keying

- A second hand-back on an item that already has a receipt for a DIFFERENT branch or head is refused. The message names the existing receipt's path and says the owner removes it after confirming that the earlier branch is resolved.
- The identical-receipt resume (trigger A) stays.

Tests:

- A second cycle with a different branch is refused, with a message naming the receipt path.
- After that receipt file is removed, the hand-back succeeds.

Docs: state the limit and the manual recovery in the loop SKILL.md hand-back paragraph and in docs/command-contract.md, with pointers to those tests.

## P. Prose

- **Loop SKILL.md (~144) and command-contract (~2538).** The sentence "SELECT / claim admission still require checkout, run and tracked-baseline binding" gets these pointers: `runner-resume-admission.test.ts › "admits a tracked native SELECT in the same checkout after an exact hand-back receipt"` and `› "refuses a native SELECT when the declared run belongs to another checkout"`. DROP the "tracked-baseline" term: no test backs it in the receipted context.
- **removeLabel sentence (SKILL ~121, contract ~2517).** Cite all three adapters' titles from `runner-adapter-remove-label.test.ts`: the GitHub one, the two PLAN ones and the Jira one.

## Acceptance (C8)

A real small item must reach a pushed branch with green outside checks. This is a separate controller step after convergence. It is not a code fix.
