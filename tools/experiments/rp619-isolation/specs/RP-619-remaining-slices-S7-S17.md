# RP-619: remaining implementation plan, S7 onward (worktree at ebc1208a)

This plan comes from reading the code only. I edited nothing and ran nothing.

Three findings change what the slices have to do:

- **The hard refusal is partly built.** `import.mjs:140-147,401-405` refuses any changed path under `.github/`, `.husky/`, `scripts/`, `.claude/hooks/dod-checks.json` or `.rig-session-run/`, and the root `package.json` only. Because it rejects any changed path under those prefixes, it amounts to tree equality for them. It does not cover a nested `packages/*/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, or the tsconfig, vitest and eslint configs that the required jobs run. The CI plan §1 asked for those too.
- **`ci.yml` has no `workflow_dispatch` yet** (`ci.yml:6-9`). `e2e.yml` already has it.
- **`runner.json` has two keys** (`permissionMode`, `maxTurns`), and `config.mjs` `CLOSED_KEYS` has none of the new ones.

## (1) Where runner.mjs still uses the worktree or lets the session push

| Site                                                              | Problem                                                                                                                   | Rewire to                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `runner.mjs:868, 919-935, 254`                                    | `worktree add` in the main checkout                                                                                       | `createMirror`/`fetchBase`, then `cloneAt(refs/rig/base/<token>)` into `<state>/<token>/clone` |
| `:870-889, 647-656`                                               | `ls-remote origin` from the main checkout                                                                                 | the mirror, with `originUrl` compared byte for byte at start                                   |
| `:949-972`                                                        | check-run spawns `claude-dispatch exec` on the **host**, cwd = worktree, env = `withoutGitLocation()` (the full host env) | the P2 container exec                                                                          |
| `claude-dispatch.mjs:138`                                         | the prompt says "commit … and push"                                                                                       | commit only; no push                                                                           |
| `:991-1036` + `attribution.mjs`                                   | `observer.outcomeOf` derives `completed` from a branch the session pushed; reflog read in the worktree                    | `afterSession` result plus a recorded `ls-remote` default-branch before/after                  |
| `:1037-1060` + `checks.mjs:18-26`                                 | DoD checks run in the worktree and need `HEAD == pushedHead`                                                              | P3 inside `afterSession`                                                                       |
| `:740-754` `planBindingMatches`, `:756-813` `nativeHandBackProof` | `git show`, `commonDirOf` and `ls-remote` in the worktree                                                                 | mirror + record + `ls-remote <originUrl>`                                                      |
| `:693-738, 936-938`                                               | unattended flag in the host HOME                                                                                          | the P2 tmpfs HOME (a drift guard only)                                                         |

## Slices, in dependency order

Every slice names the tests it flips and the §15.4 item that allows it. Tests inject `runtime`, `gh`, `spawn` and the clock through exported functions with ports. There is no env switch that could turn isolation off.

**S7. Config, state directory, platform.**

- **Files:** `config.mjs`; `runner.mjs` (`main`, state directory); `layers.json`; `layers-split.test.ts:164` ("fifteen files").
- **Red first:**
  - unknown or invalid values of `originUrl`, `items`, `isolation.{runtime,image,proxyImage,claudeTokenFile}`, `ci.{workflows,requiredJobs}` and `committer` are refused;
  - `main('linux')` returns `{ok:false}`;
  - an `originUrl` that differs from the raw `remote.origin.url` is refused before any claim, and the oracle checks that no record file exists;
  - `<state>` is mode 0700, sha256-keyed, and outside the checkout.
- **Implementation:** `<state>` keyed on sha256 of the checkout realpath.
- **Closes:** §15.5 macOS-only.
- **Elevated:** no.

**S8. A docker CLI executor and fixing the argv/inspect defects.**

- **Files:** `isolation.mjs`, and a new `docker-exec.mjs` that spawns the binary.
- **Red first:**
  1. exec uses `--env-file <state>/<token>/secret/env` (0600, deleted after the exec), never `-e`. Oracle: grep every recorded argv for the token value and its base64, hex and reversed forms.
  2. A CLI without `exec --env-file` → `isolation-unavailable`.
  3. Labels `rig.state` and `rig.attempt` are on every object.
  4. `networkInspect({network})`: `pipeline.mjs:135` passes `{container}` today.
  5. `--internal` networks and the dual-homed proxy are created and removed.
  6. `compareInspect` covers Tmpfs, PidMode, IpcMode, UTSMode and network membership, and declares the image-baked env names explicitly. Without that, every real inspect mismatches.
  7. The probe script is rewritten in bash, with real outside controls, for every phase.
- **Elevated:** no (template). **security-scanner: yes** (isolation boundary).

**S9. Image, P1 and P2.**

- **Files:** a new Dockerfile template (and `layers.json`); a new `phases.mjs`; `claude-dispatch.mjs` (`buildClaudeArgv`, `buildPrompt`).
- **Red first:**
  - a wrong image or proxy digest, or a wrong claude version or hash, → refusal before claim (N1);
  - P1 runs `pnpm install --frozen-lockfile --store-dir /store` only in a proven container;
  - an init-only probe that returns a non-empty `mcp_servers` → `isolation-unproven`, and no session exec ever happens (N2c);
  - after the probe is killed, `ps` must show exactly `sleep` plus `ps`;
  - session argv has `--settings` inline, `--disallowedTools mcp__*`, and no push in the prompt.
- **Flips:** `runner-dispatch.test.ts` argv pins.
- **Closes:** item 1 (D-P, prompt side).
- **security-scanner:** yes.

**S10. Close the pipeline gaps.**

- **Files:** `pipeline.mjs`, `mirror.mjs`.
- **Red first:**
  - branch = `record.branch` (token8), regex-validated; `pipeline.mjs:251` uses the full token today;
  - HEAD == base → `no-effect`, and the record is released;
  - a failure before import → `bundle-invalid`, with the raw bundle archived within the size bound;
  - push failure classes split: porcelain `!` rejected vs transport error, not everything reported as `branch-exists`;
  - origin-facing env/argv snapshot: `SSH_AUTH_SOCK`, `-c core.hooksPath=/dev/null`, `core.fsmonitor=false`. `fetchBase` and the push lack them now, and a local bare origin can't show it;
  - the `check/` clone uses `--no-checkout`, and the checkout happens inside P3;
  - P3 runs the offline install first;
  - the probes and `assertMirrorUnshared` run before the gates;
  - containers are stopped and removed in `finally`;
  - P2b writes the session journal as one regular file;
  - a `phase` marker is written before each container.
- **security-scanner:** yes.

**S11. Rewire runner.mjs.** This is the core of item 8.

- **Files:** `runner.mjs`, `checks.mjs`, `observer.mjs`, `attribution.mjs`.
- **Red first (CLI level, fake runtime, local bare origin):**
  - no `worktree add` and no `.claude/worktrees/` dir is ever created;
  - the session child never receives the origin URL or a git credential env;
  - only `runner/<item>-<token8>` changes on origin;
  - `tokenValues` is read from `claudeTokenFile`.
- **Flips:** `runner-cli`, `-loop`, `-loop-failures`, `-checks`, `-attribution`, `-cli-reconcile`, `-handback-native`, `-attempts` (the `worktree` field), `-survivor-integration`.
- **Closes:** items 1, 2, 8.

**S12. Retention, phase and `bundleBeforeRelease`.**

- **Files:** `attempts.mjs` (`reconcileTerminal` :265), `runner.mjs` (`reconcileRunner` :540, `heldItems` :1187), `recovery.mjs`.
- **Red first:**
  - `retained-with-bundle` is handled in all four predicates;
  - phase p1 → release; phase p2 with no registration → HOLD (keeps `runner-attempts.test.ts:114`); p2b/p3 → bundle; push → `ls-remote` decides between pushed outcome, `interrupted`-retained and `push-unverified`;
  - `p2b:{done}` prevents a re-run;
  - a failed import → `bundle-invalid`, and the runner does not stop.
- **Closes:** items 5, 12, §13.1.

**S13. Lock, signals, sweep.** Items 3 and 4.

- **Files:** a new `lock.mjs`, `runner.mjs`.
- **Red first:**
  - a second loop on the same state is refused;
  - hand-back during a live loop says "stop the runner first";
  - a stale lock is reclaimed by atomic rename plus a nonce re-check;
  - EPERM counts as alive;
  - a named test pins the same-host PID-namespace limit;
  - SIGINT, SIGTERM and SIGHUP do `docker kill` and `rm` on **own** labels only, write `interrupted`, and exit;
  - the start sweep writes a removal record before each removal;
  - a failed or unparsable listing → stop with every record kept;
  - a label value that fails the token regex is never turned into a path;
  - leftover `secret/` files are deleted.
- **Test to check:** `runner-attempts.test.ts:78` (per-item store concurrency) may stay as a store-level test. A new CLI test pins the lock.

**S14. Receipt `kind` and bundle hand-back.** Items 9 and 10.

- **Files:** `queue/checkout.mjs:254-270`, `duplicate-work.mjs`, `command-contract.md` (~2551), `runner.mjs:815-860`, `recovery.mjs`.
- **Red first:**
  - the exact reader accepts `{kind, branch, headSha}`, and legacy receipts read as `origin`;
  - duplicate-work excludes only `origin` receipts;
  - a `held-bundle` hand-back archives, confirms the hash, then removes `clone/`;
  - the archive count bound counts orphan bundles;
  - `runner.mjs status` is read-only.
- **Flips:** the S5 refusal test (`runner.mjs:822`).

**S15. Fresh re-take.** Item 13.

- I found no c25565 resume code in `runner/*.mjs`.
- **Red first:** a re-take after hand-back fetches only the default branch and never `runner/*`.
- The §15.5 resume-base check is deferred until resume exists.

**S16. `ci.yml` gains `workflow_dispatch`.**

- **Elevated: yes, Tier 2.** It goes in its own PR, merged to master **before** acceptance, because `.github` must equal the base.
- **Files:** `.github/workflows/ci.yml`, `test/template/root-ci.test.ts`.
- **Red first:** the dispatch block is present and has no inputs.
- **Reviews:** security-scanner and code-reviewer.
- **Closes:** item 7.

**S17. CI dispatch and the trust chain.** See (3).

## (2) The §15.4 items you asked about

- **3:** S13 lock (one loop per checkout state).
- **4:** S13; hand-back takes the same lock.
- **9:** S14; `archiveAttempt` already exists, and hand-back has to call it.
- **10:** S14, together with the reader, duplicate-work and the contract doc.
- **13:** S15. It is mostly a pin test, because `fetchBase` always takes the default branch.

## (3) CI dispatch and the trust chain (S17, new `ci.mjs`)

It uses a `gh` port that takes argv and returns JSON.

1. An empty `ci.workflows` → `ci-not-configured`, which is how a generated rig without CI is reported.
2. For each workflow, run `gh workflow run <file> --ref runner/<item>-<token8>`.
3. List the runs for that head SHA and accept a run only if all of these hold:
   - `head_sha == built`;
   - `head_branch == branch`;
   - `event == workflow_dispatch`;
   - `path == .github/workflows/<file>`;
   - the repository equals the one `originUrl` names.
4. Check blob equality locally: `git -C mirror rev-parse <built>:<path>` must equal `<base>:<path>`, where base is the one recorded at attempt start.
5. Read the jobs **through that run** (its check suite), never by a name search. Require:
   - `app.slug == github-actions`;
   - each name in `requiredJobs` has `conclusion == success`.
6. Pending or absent is not green. `completed` does not wait for CI, so the CI result is recorded separately.

**Tests with no network,** using hand-built fixtures:

- a forged `ci` check-run from another app;
- a run from an added workflow path;
- the right path with the wrong SHA;
- pending, and absent;
- an empty workflow list;
- an argv snapshot proving no `pr create`, no `--ref master` and no `pull_request_target`.

**Before writing this slice:** confirm the exact API field names, and the check-run names of matrix jobs (for example `e2e (…)`), instead of relying on memory. **security-scanner:** yes (outbound calls).

## (4) Real docker vs `fakeRuntime`

S8–S10 can fix and unit-test the argv and env-file handling, the labels, the network calls and the inspect fields. These remain unproven until the live acceptance run:

- the bind-mount `Source` path form, `/private` realpaths and uid on Docker Desktop;
- whether a container can reach the host listener and the gateway;
- the real `--internal` and proxy behaviour, and proxy domain fronting (§11);
- the probe script's real verdicts;
- pnpm offline install from a read-only store (§11);
- setup-token TDD with subagents (§11);
- start-up and image-build cost (§11);
- real dispatch and green results on GitHub.

## (5) Parts of v8d no slice covers yet, and open questions

- **Conflict with v8d:** `pipeline.mjs:217-220` keeps `no-trusted-dod` retained and unpushed, and a test pins that. v8d §2.7 and approved item 12 say `unchecked` is pushed. My default: push `unchecked` only when the DoD file is **absent** at base, and keep a malformed file retained. This repo has a list, so it doesn't block acceptance here.
- **Hard-refusal scope:** whether to also refuse nested manifests, the lockfile, `pnpm-workspace.yaml` and the configs the required jobs run.
- **Not covered:**
  - the §8 one-time `.git` and SSH config audit;
  - the check-run minimal env, the D1/D2 docs and the R6 prose;
  - SHA-pinning of the Actions used in the workflows;
  - the acceptance setup (markers, `ssh-agent`, N1–N5) as a script.

### Critical Files for Implementation

- <home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a/templates/agent-os/universal/.claude/scripts/runner/runner.mjs
- <home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a/templates/agent-os/universal/.claude/scripts/runner/pipeline.mjs
- <home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a/templates/agent-os/universal/.claude/scripts/runner/isolation.mjs
- <home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a/templates/agent-os/universal/.claude/scripts/runner/attempts.mjs
- <home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a/templates/agent-os/universal/.claude/scripts/runner/config.mjs
