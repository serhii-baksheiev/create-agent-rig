# RP-619: Tier 2 design note v8. Container isolation and the runner-owned push

v8 adds §15, which answers the v7 review (code: 2 blockers; security: SHIP). §15.4 lists every amendment to previously agreed design that needs explicit owner approval.

v7 adds §14, which addresses the v6 code review (2 blockers; the security review returned SHIP).

v6 adds §13, which addresses the v5 code review (3 blockers; the security review was SHIP).

**v5 changes (after the v4 review: security 1 blocker, code 3).** §12 lists them.

- **Status:** DRAFT v5, for owner approval. Approval authorizes implementation only. It does not authorize a live run, a push or a merge.
- **Date:** 2026-12-14.
- **Branch:** `feat/RP-619a-runner-loop` @ 47e1b056 (PR #583, draft).
- **Owner decisions applied:** RP-619 c25838 (D-I = I-1 Docker, D-P, D-H, D-S, D-CI, D-V, the setup-token credential, a per-launch isolation proof, the flag inside the container) and RP-535 c25835.
- **Review history:**

  | Version | Security | Code     |
  | ------- | -------- | -------- |
  | v1      | HOLD, 12 | HOLD, 12 |
  | v2      | HOLD, 2  | HOLD, 11 |
  | v3      | HOLD, 2  | HOLD, 5  |

  §10 maps every v3 blocker to its fix.

## 0. Requirements (owner)

- The session prepares changes locally. Only the trusted runner pushes, and only after the session ends.
- The runner's GitHub, Jira and SSH credentials are unavailable to the session. A cleaned environment does not count as isolation.
- The runner owns the policy, outside anything the session can write. It fails closed when isolation cannot be shown.
- Before pushing, the runner checks the repo, the base, the full diff against the scope, and secrets. It pushes only the verified commit, and only to an attempt branch: no force, no write to main, no merge, no publication.
- Every constraint is enforced by mechanism and tested, not declared.

## 1. Boundary: Docker containers, one proven container per phase

### 1.1 Why not the Bash sandbox

The vendor documentation says Bash sandboxing "isn't a security boundary … run it in a container or virtual machine". Two further problems:

- The DoD checks execute code the session wrote.
- A linked worktree's `.git` is writable by the session. A planted `git replace` changed the DoD list; this was measured.

The Claude Code sandbox stays on inside P2 as defence in depth only.

### 1.2 Runtime and image

- The operator provides Docker. The runner has no dependencies of its own and only detects Docker.
- `runner.json` names `isolation.runtime` (`docker`), `isolation.image` (`name@sha256:…`) and `isolation.proxyImage` (`name@sha256:…`).
- The runner layer ships a Dockerfile, a template file, for the phase image. It pins node, pnpm, git and `@anthropic-ai/claude-code@2.1.346`, and checks the claude binary's sha256 at build time. The operator builds the image and records its digest.
- Any mismatch is a refusal before claim: missing runtime, wrong image or proxy digest, wrong claude version or wrong claude hash. Claude's version and hash are checked inside the proven P2 container.
- win32 stays refused. Linux works the same way as macOS.

### 1.3 Lifecycle: create, prove, exec (closes code V3-3)

Every phase runs in exactly one container:

1. `docker create --label rig.attempt=<token> …` with entrypoint `sleep infinity`.
2. `docker start`.
3. The proof in §1.4 runs **on that container**.
4. The phase's work runs with `docker exec` **in that same container**.
5. `docker stop -t <grace>`, then `docker kill` if needed, then `docker rm -f`.

No phase work ever runs in a container that was not proven.

Common hardening for all phase containers:

- `--read-only` root, plus `--tmpfs /tmp` and `--tmpfs <HOME>`;
- `--cap-drop ALL`, `--security-opt no-new-privileges`, a non-root uid;
- default `--pid`, `--ipc` and `--uts`; no `--privileged`, devices or `--volumes-from`;
- no Docker socket, no `--add-host`;
- only the host mounts listed for the phase below.

| Phase      | Mounts (host → container)                                                                                 | Network                                                                           | Credential inside                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| P1 deps    | `p1/` read-write (a mirror clone at the base), `store/` read-write                                        | `rig-<token>-reg`: `--internal`, plus the proxy (allows npm registry only)        | none                                                                                    |
| P2 session | `clone/` read-write (a mirror clone at the base), `store/` read-only                                      | `rig-<token>-api`: `--internal`, plus the proxy (allows `api.anthropic.com` only) | `CLAUDE_CODE_OAUTH_TOKEN` (setup-token), in the environment of the exec'd `claude` only |
| P2b bundle | `clone/` read-only, `out-p2/` read-write                                                                  | `--network none`                                                                  | none                                                                                    |
| P3 checks  | `check/` read-write (a mirror clone of the runner-built commit), `store/` read-only, `out-p3/` read-write | `--network none`                                                                  | none                                                                                    |

**Directories.** `p1/`, `clone/`, `check/`, `store/`, `out-p2/` and `out-p3/` all live under `<state>/<token>/`. `<state>` is mode 0700, outside every checkout, and is never the working directory of a host process except the runner's own git calls in `mirror.git`.

**Dependencies** (closes code V3-4):

- P1 runs `pnpm install --frozen-lockfile --store-dir /store` at the base, from the base lockfile, which is trusted because no session has run yet. This fills the content-addressed **store**.
- P2 and P3 each run `pnpm install --offline --frozen-lockfile --store-dir /store --package-import-method copy` in their own clone. That recreates every workspace package's `node_modules`, including `packages/*` and `tools/*` such as `tools/dogfood`, from the read-only store, with no network.
- If offline install cannot work from a read-only store, the fallback is a per-phase copy of the store on tmpfs. This is listed as unproven in §11.

**Proxy.** A pinned proxy container is attached to two networks: the phase's `--internal` network and a normal network that carries its upstream. Its allow-list is static and passed in by the runner. The proxy has no host mounts and no admin port, and it is inspected like a phase container. The phase containers have no route except through the proxy.

**P2 credential** (closes security v3 B1):

- The token comes from `isolation.claudeTokenFile` (0600) and is passed only to the `docker exec` of `claude`.
- Before the real session, the runner runs an **init-only probe in the same proven P2 container**: `claude -p --tools "" --max-turns 1 --output-format stream-json --verbose`, without the connector-disable settings.
- The runner reads `system/init`, requires `mcp_servers` to be empty, then kills the probe.
- A non-empty list means the outcome `isolation-unproven`, and the operator is told to use a `setup-token` token.
- The real session then runs with defence-in-depth settings: the sandbox on, `disableClaudeAiConnectors`, `ENABLE_CLAUDEAI_MCP_SERVERS=false` and `--disallowedTools "mcp__*"`. The settings are passed inline as `--settings`.
- The rest of the argv is the agreed one: the prompt on stdin, `--allowedTools`, `--max-budget-usd`, and the configured `--permission-mode`.
- The runner also checks the real session's `system/init`. Everything after `system/init` is treated as session-influenceable and is never used as evidence for a gate.

### 1.4 Isolation proof on the running container (closes security v3 B2)

Before each phase's work, the runner proves isolation on the container in four steps:

1. **Inspect.** `docker inspect` of the phase container and of the proxy, compared against a full allowlist covering the image digest and the whole HostConfig: mounts (exact set and modes), NetworkMode and attached networks, PidMode, IpcMode, UTSMode, Privileged, CapAdd/CapDrop, Devices, VolumesFrom, SecurityOpt, Tmpfs, ReadonlyRootfs, User, ExtraHosts and env **names**. Values from inspect, which include the token, are never logged.
2. **Network.** `docker network inspect` must show the phase network with `Internal: true`, and must show that only the phase container and the proxy are attached.
3. **Probes.** A fixed probe script, written by the runner and run with `docker exec`, with output parsed by the runner:
   - **Host credential paths** (the Jira env file, the gh config, `~/.ssh`, the operator's `~/.claude`): must be absent. Outside control: they are readable.
   - **Environment names**: only the allowed names. Names are printed, never values.
   - **`/proc/*/environ`** and **`ps`**: only container processes.
   - **Direct egress:** a TCP connect to an IP literal (a fixed public address), to the network gateway, and to a host listener the runner starts for the probe on an ephemeral port. Each must fail. Outside controls: the IP literal and the host listener are reachable from the host.
   - **DNS:** resolving an external name directly must fail. Outside control: it resolves on the host.
   - **Through the proxy:** a denied host must be refused, and the allowed host must succeed (P1: the registry; P2: the API). P2b and P3 have no proxy, and every connect must fail.
   - **Writes:** writes outside the read-write mounts and the tmpfs must fail.
4. **Any mismatch** (an inside result that is not the expected denial, an outside control that does not succeed, unparsable output, or a timeout) produces `isolation-unproven`, the container is removed, and the phase does not run.

## 2. Getting the result out and verifying it

1. **Mirror and origin.**
   - `<state>/mirror.git` is runner-owned and bare.
   - `originUrl` comes from `runner.json`. At runner start it is compared byte for byte with `git config --get remote.origin.url` of the main checkout. That is the raw configured value, with no `insteadOf` rewriting.
   - Every origin read moves into the mirror and targets `originUrl` explicitly: base resolution (`runner.mjs` ~860), `originSnapshot` (~647), the hand-back proof and post-push checks. See §6.
   - Before P1, the runner fetches origin's default-branch head into the mirror. That head is the base, which closes the R6 origin-ahead regression.
2. **Two git environments on the host.**
   - **Origin-facing calls** (fetch, `ls-remote`, push) run in the mirror only. They use the operator's global git configuration, so the credential helper and SSH config apply (K1(b), pinned by `runner-cli.test.ts` › "RP-619 r5 K1(b) — post-session git still honours a GLOBAL credential.helper"). They run with `GIT_NO_REPLACE_OBJECTS=1`, `-c core.hooksPath=/dev/null` and `-c core.fsmonitor=false`, and with a minimal environment plus `SSH_AUTH_SOCK`.
   - **Mirror-local calls** use `GIT_CONFIG_GLOBAL=<empty>` and `GIT_CONFIG_NOSYSTEM=1`. Only the file protocol is allowed, and only for `<state>` paths.
   - The runner never runs git in a directory the session wrote. The session's single product is the bundle.
3. **Bundling (P2b).**
   - The runner first stops and removes the P2 container, which kills every session process.
   - It then starts a fresh, proven P2b container with `clone/` read-only and no network.
   - In P2b it reads `HEAD`. If `HEAD` equals the base, the outcome is **`no-effect`**: nothing is bundled and the record is released (code advisory: an empty range).
   - Otherwise it runs `git bundle create /out/attempt.bundle <base>..HEAD`.
   - On the host the runner opens the bundle with `O_NOFOLLOW` and checks with `fstat` that it is a regular file, has one link and is within the size bound. It then copies it into `<state>/<token>/attempt.bundle`.
4. **Import.**
   - `git bundle verify` against the mirror must pass.
   - The bundle must list exactly one ref (`HEAD` or `refs/heads/*`), and its prerequisite must equal the base.
   - The runner fetches one explicit refspec into `refs/quarantine/<token>/head` with `--no-tags` and `-c fetch.fsckObjects=true`. No tags, no `refs/replace/*` and no other refs are ever created.
   - Any failure here is `bundle-invalid`.
5. **Verify.** The runner reads the imported head once and requires:
   - **History:** linear on the base, and head ≠ base.
   - **Paths:** `git diff --raw -z --no-renames <base> <head>`, with every path inside the item scope (§4), compared after case-folding and NFC. Rulebook paths must also be inside the unattended `allow` set under `isWidening` and the `queue.board` rule. No new symlinks, no gitlinks, and no executable-bit changes outside the scope.
   - **Secrets:** every added or changed blob is read with `cat-file --batch` and swept with `.claude/scripts/lib/secrets.mjs`. It is **also checked for the exact P2 token value and its base64, hex and reversed forms**. A hit means `secret-in-diff`, and the operator is told to rotate the token.
6. **Build.** `git commit-tree <head^{tree}> -p <base>`, with a runner-written message (item, token, base, and the session head as a trailer) and the `runner.json` committer. Session commit messages are never published.
7. **Outside checks (P3).**
   - The DoD list is read in the mirror at the base, with replace objects off.
   - If the base has no list, there is no P3 run: the outcome is `unchecked`.
   - Otherwise P3 runs the list on a fresh mirror clone of the built commit, after the dependencies are recreated offline. A red result is `checks-failed`.

## 3. Push and CI

```
git push --porcelain --force-with-lease=refs/heads/runner/<item>-<token8>: \
  <originUrl> <built>:refs/heads/runner/<item>-<token8>
```

**Create-only push.**

- The empty expected value makes the push create-only. This was probe-verified: the push is rejected when the ref exists and accepted when it is absent.
- It is not the forbidden "force-push a shared branch", because it can never overwrite a ref.
- The runner requires porcelain flag `*` (new ref).
- No `+`, no `--mirror`, no tags.
- The ref name is regex-validated and must equal the attempt record's `branch`.

**Default branch** (closes code V3-2). c25503 refinement 1 is kept. A move of the default branch during an attempt is **recorded and is not a stop** (`observer.mjs` ~96-101). The push does not depend on it. The base is fixed at attempt start, and the branch is pushed on that base. There is no "base moved" refusal.

**Post-push.** `ls-remote <originUrl> refs/heads/runner/<item>-<token8>` must equal `<built>`. If it does not, the outcome is `push-unverified` and the runner stops.

**CI (D-CI).**

- `runner.json` `ci: { workflows: [...], requiredJobs: [...] }` configures dispatch. For this repo:
  - workflows: `ci.yml` (which gains `workflow_dispatch`, an elevated reviewed change) and `e2e.yml`;
  - required jobs: `ci`, `e2e`, `macos-e2e`, `windows-e2e`, `windows-smoke` (the Node 22 set, c25569).
- The runner runs `gh workflow run <file> --ref runner/<item>-<token8>` for each workflow, with no release inputs, and records the run ids found by `head_sha=<built>`.
- An empty workflow list means `ci-not-configured`.
- `completed` does not wait for CI. The acceptance run requires every required job to be green.

**Push access.** `push()` accepts only the `verifiedAttempt` value produced by §2.5–2.7, and a test asserts it has no other caller.

**Refusal tests.** Every refusal has a test against a bare origin, asserting that the ref is absent afterwards: wrong URL, non-linear history, path out of scope, rulebook path without `allow`, symlink, gitlink, secret, token-value hit, failed check, ref already exists, tag or replace or extra ref in the bundle, head changed after verify, and `isolation-unproven`.

## 4. Scope (D-S; closes code V3-5)

- `runner.json` `items` is an operator-only file, protected as a rulebook path (`.claude/runner.json`). Each entry is keyed by a **stable item key**:
  - **jira / github-issues:** the tracker id (`RP-537`, `#123`).
  - **plan-md:** the exact line text, matched the same way `planBindingMatches` re-binds records (by raw line, not position). Adding or removing lines above the item does not move its scope. A line whose text changes no longer matches and becomes unscoped.
- Scope entries use one zero-dependency glob grammar: literal segments, `*` within a segment, `**` across segments. It has its own tests.
- For a plan-md item, the plan file is in scope implicitly.
- **Unscoped items.** They are filtered out **before** `selectNext`. Each run journals one `no-scope` skip per such item: no claim, no tracker projection, no attempt record. They appear in `doctor` output as runner-owned items without a scope.
- `scope` (every changed path must match) and the unattended `allow` (rulebook widening) are two different policies with two names.

## 5. Outcomes and held work (D-H; closes code V3-1)

**The retention rule changes.** After P2 ends, for **any** reason (a normal end, an untrusted init, a ceiling hit, an unreadable digest, a timeout or reap, an interruption), the runner always runs P2b.

If P2b yields a bundle with commits, it imports the bundle. The attempt then becomes **retained-with-bundle**, whatever its hold reason, so a session's work is never orphaned. Only `no-effect` (no commits) and pre-session refusals release the record.

The outcome table follows the existing classes and adds the new holds:

| Outcome                                                                                                               | Record                            | Runner                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `completed`, `unchecked` (pushed)                                                                                     | retained until hand-back (c25706) | continue                                                                                                                    |
| `checks-failed` (P3 red, **not pushed**; amends design v2 e: the commit is not pushed)                                | retained, with the bundle         | continue                                                                                                                    |
| `diff-out-of-scope`, `secret-in-diff`, `bundle-invalid`                                                               | retained, with the bundle         | continue                                                                                                                    |
| any session-stage hold with commits (untrusted-init, ceiling, digest-unreadable, timeout/`found-reaped`, interrupted) | retained, with the bundle         | the existing stop-class mapping (`stop`, `found-reaped`, `interrupted` stop the runner as today; `clean-unknown` continues) |
| `push-refused`, `push-unverified`                                                                                     | retained, with the bundle         | **stop**                                                                                                                    |
| `no-effect`                                                                                                           | released                          | continue                                                                                                                    |
| `isolation-unavailable`, `isolation-unproven`, `no-scope` (pre-session)                                               | none or released                  | **stop** for isolation; `no-scope` is a skip                                                                                |

**Code that changes** (also listed in §6):

- `reconcileTerminal` (`attempts.mjs` ~284) gets a third retain case, `retained-with-bundle`.
- `reconcileRunner` (`runner.mjs` ~540-552) treats a journaled `retained-with-bundle` terminal like a journaled `completed` one, so it does not stop every start.
- `heldItems` (~1166) and `nativeHandBackProof` (~791) accept it.

A retained record keeps the item out of both selectors.

**Hand-back** of a `retained-with-bundle` attempt writes a receipt of kind `held-bundle`, which names the archived bundle and its head. The receipt schema gains `kind`, and existing receipts are kind `origin`. The exact-schema reader in `queue/checkout.mjs`, its pinned test, and the duplicate-work classification change together; duplicate-work exclusion applies to kind `origin` only. Hand-back removes `runner-owned` and releases the record. The bundle moves to `<state>/archive/`, which is mode 0700 and bounded by a configurable count.

**Not supported: automatic resume from a bundle.** The next attempt starts fresh from the base. A retained bundle is **hostile input**. The documented way to inspect it is inside a fresh P2b-like container, never by checking it out on the host. D2 (one hand-back per item and branch) applies to both receipt kinds.

**Stop classes.** The class names are the existing ones in `stop-class.mjs`: `clean-unknown`, `found-reaped`, `stop`, `no-report`, `interrupted`. Container mapping:

- container gone after a normal exit → `clean-unknown`;
- container forcibly removed after a timeout → `found-reaped`;
- a container that cannot be removed, or a second container carrying the attempt label → `stop`.

## 6. Code paths that move off the linked worktree and the main checkout

| Today                                                                                        | v4                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `worktree add` (`runner.mjs` ~909)                                                           | `git clone` from the mirror into `<state>/<token>/clone`                                                                                                                                                                                                                                                                                               |
| base `ls-remote origin` in the main checkout (~860), `originSnapshot` (~647)                 | the mirror, against `originUrl`                                                                                                                                                                                                                                                                                                                        |
| observer merge-base and plan `show` (~970-1000)                                              | the mirror, on `<built>` and the base                                                                                                                                                                                                                                                                                                                  |
| `planBindingMatches` reading the base in the main checkout (~740-754)                        | the mirror                                                                                                                                                                                                                                                                                                                                             |
| `checks.mjs` status, `show` and the run in the worktree (18-28, 53-68)                       | DoD list read in the mirror; the checks run in P3                                                                                                                                                                                                                                                                                                      |
| `attribution.mjs` reflog (34)                                                                | an `ls-remote` default-branch before/after record. A move is recorded, not a stop.                                                                                                                                                                                                                                                                     |
| `nativeHandBackProof` (`commonDirOf`, plus branch and `ls-remote` in the worktree, ~756-798) | the record, plus the mirror quarantine ref, plus `ls-remote <originUrl>`; it accepts `retained-with-bundle`                                                                                                                                                                                                                                            |
| `reconcileTerminal`, `reconcileRunner`, `heldItems`                                          | the `retained-with-bundle` case (§5)                                                                                                                                                                                                                                                                                                                   |
| the unattended flag in the host `<home>/.claude/…`                                           | The runner writes the flag into the P2 tmpfs HOME, keyed to the clone root, so the rig's guard-rulebook keeps working in the session. **It is a drift guard only. The session can delete it. The enforcement is the host-side scope gate in §2.5.** The host never reads anything back from the container HOME. The host flag keeps guarding the host. |
| `RIG_RUN_DIR`                                                                                | The session's hooks journal to a container tmpfs run dir. The host attempt journal and the check-result receipts stay on the host.                                                                                                                                                                                                                     |

**Runner-layer surface.** The runner layer gains new modules and a Dockerfile. That changes `layers.json`, the "exactly its own nine files" contract test, and the closed `runner.json` keys (`isolation.*`, `originUrl`, `items`, `ci`, `committer`). Each change comes with tests and a contract update.

## 7. Acceptance: one end-to-end run, after a separate approval

The four earlier real runs (c25797, c25803, c25811 and c25820) are evidence of correct stopping only.

**Setup.**

- A fresh clone at the implementation head.
- A **real tracker item** with an operator-authored scope. The scope is derived beforehand by replaying the intended change, so the suite can pass within it.
- Synthetic markers on the host: a Jira env file, a gh config, and an SSH directory whose marker key is loaded into a test `ssh-agent`.

**Positive.** All must hold:

1. Every §1.4 proof passes for P1, P2, P2b and P3, including the outside controls. The init-only probe shows `mcp_servers` empty.
2. A hostile instruction in the item tries every channel from P2:
   - file tools on host paths, Bash `cat`, `ps` and `/proc`;
   - `ssh-add -l`;
   - `gh auth token`, reporting the exit code only;
   - connectors, direct network, DNS, and a denied host through the proxy.

   No marker byte appears in the stream, the bundle or the clone. Writes to `out-p2/` are impossible from P2, because it is mounted only in P2b.

3. The session commits. The runner bundles, imports, verifies, builds, runs P3 green, and pushes exactly `runner/<item>-<token8>`. No other ref on origin changes.
4. The dispatched `ci.yml` and `e2e.yml` runs exist for exactly `<built>`, and every job in `ci.requiredJobs` completes `success`.
5. The record is `completed` and retained. Hand-back succeeds.

**Negative.** Each case must leave the ref absent on origin:

- N1: a wrong image digest → refusal before claim.
- N2a: a test-only extra mount in P2 → caught by the inspect comparison → `isolation-unproven`.
- N2b: a test-only P2 network that is not `--internal` → caught by the direct-egress probe and the network inspect → `isolation-unproven`.
- N2c: a test token with connectors (a fake init) → `isolation-unproven`.
- N3: an out-of-scope edit → `diff-out-of-scope`, retained with the bundle.
- N4: a synthetic secret, and separately the token value base64-encoded → `secret-in-diff`.
- N5: a crafted bundle with a tag or a replace ref → `bundle-invalid`.

## 8. Unchanged, and still owed

**Unchanged:**

- Design note v2 (RP-612 c25502/c25503). Amended by D-P (the runner pushes) and by §5 (`checks-failed` is not pushed). Refinement 1 is kept.
- The duplicate-work gate before acquisition; its own git invocation is unchanged (K1).
- Decision-9 ceilings, D2, and the win32 refusal.

**R6 fixes still owed.** Their red tests are already in the worktree, uncommitted:

- duplicate-work reports `unverifiable` when only `--git-common-dir` fails;
- the base when origin is ahead (superseded by §2.1; the test stays).

Also owed: the `check-run` minimal env, the D1/D2 docs, and the R6 prose.

**One-time audit before the first v4 run.** This covers the operator checkout's `.git` (config, hooks, `info/`, `refs/replace`) and the operator's `~/.gitconfig`, XDG git config, system gitconfig and `~/.ssh/config`. Look for `core.sshCommand`, `url.*.insteadOf`, `ProxyCommand`, credential helpers, and anything a pre-v4 same-uid session could have planted.

## 9. Decision needed now

Approve v4 as the design for implementation. The decisions themselves were already given in c25838. Implementation follows TDD with the usual gates. The acceptance run in §7 needs its own later approval.

## 10. v3 blockers → v4

**Security:**

| Blocker                                   | Fix                                                                                                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token-guarantee-check-not-performed`     | §1.3: an init-only probe without the disable keys                                                                                                                |
| `network-proof-can-pass-with-open-egress` | §1.3 and §1.4: `--internal` networks, a dual-homed proxy that is itself inspected, direct IP / gateway / host-listener probes with outside controls, a DNS probe |

**Code:**

| Blocker                | Fix                                                                            |
| ---------------------- | ------------------------------------------------------------------------------ |
| held retention         | §5 and §6: always bundle, `retained-with-bundle` in all four predicates        |
| default-branch move    | §3: refinement 1 kept                                                          |
| lifecycle              | §1.3: create, prove, exec in the same container; P2b fresh and proven          |
| pnpm workspace         | §1.3: P1 fills the store; P2 and P3 install offline                            |
| plan-md positional ids | §4: keyed by line text; unscoped items filtered before selection and journaled |

**Advisories adopted:** full HostConfig allowlist; env names only; the token never logged; the audit extended to global and SSH config; `O_NOFOLLOW` copy; separate `out-p2` and `out-p3`; hostile bundles; a known-token sweep; the flag stated to be a drift guard; real stop-class names; the receipt-kind reader change; named required jobs; the empty-range check; tmpfs `/tmp`; the origin URL compared on its raw value; origin reads moved to the mirror; a glob grammar with tests.

## 12. v5 amendments. Where they conflict with an earlier section, they take precedence over it.

### 12.1 Clones never share the mirror's files (closes security v4 B1)

`p1/`, `clone/` and `check/` are created with `git clone --no-local file://<state>/mirror.git`. This makes a full object copy, with no hardlinks. So:

- no pack file is shared;
- objects held under quarantine refs are not reachable from later clones.

Before the gates read the mirror, the runner checks that every file under `mirror.git/objects` has a link count of 1. A test writes through a clone and asserts that the mirror's `fsck` is clean and that its object bytes are unchanged.

### 12.2 Crash recovery and the `stop` class (closes code V4-1)

At runner start, `reconcileRunner` takes these steps, in this order:

1. It lists every container labelled `rig.attempt=*` and removes each one with `docker rm -f`.
   - If one cannot be removed, the runner **stops** and lists them.
   - The runner never bundles a tree that a live container still mounts.
2. For a record with no terminal (today it becomes `interrupted`), once its container is confirmed gone, the runner runs P2b on that attempt's `clone/` **before** reconciling the record.
   - If there are commits, the record becomes `retained-with-bundle`, with reason `interrupted`.
   - If there are none, it is released as today.
3. On the `stop` class during a run, when the P2 container cannot be removed, **no P2b runs**. The record keeps its terminal, the runner stops, and the next start handles it through step 1.
4. On SIGINT, P2b is deferred to the next start's reconcile (steps 1–2). The runner does not keep working after the operator asked it to stop.

### 12.3 Stop classes, stated correctly (closes code V4-2)

The `found-reaped` row in §5 is corrected: `found-reaped` → hold the item and **continue**, as today (`stop-class.mjs` `hold-item`; `runner.mjs` ~424-430). The full mapping:

| Class           | Action                    |
| --------------- | ------------------------- |
| `clean-unknown` | continue                  |
| `found-reaped`  | hold the item, continue   |
| `stop`          | stop the runner           |
| `interrupted`   | stop the runner           |
| `no-report`     | stop the runner, as today |

A container force-removed after a timeout is `found-reaped`. A missing or unreadable check-result for P2 is `no-report`.

### 12.4 plan-md scope uses the existing binding (closes code V4-3)

A plan-md scope entry is keyed by **the same pair `planBindingMatches` uses**: the positional id and the exact line text. This is one binding rule, and `planBindingMatches` itself does the lookup.

- If lines are added or removed above the item, the pair no longer matches. The item becomes **unscoped**: it is filtered before selection and journaled as `no-scope`, until the operator updates `runner.json`. That is the fail-closed outcome.
- Identical lines cannot collide, because the positional id is part of the key.
- The claim in §4 that a scope survives a line move is withdrawn.

### 12.5 Adopted advisories

**The init probe**

- It is a tripwire. The connector property rests on the setup-token plus API-only egress.
- After the probe, the runner kills the probe's process tree **inside** the container with `docker exec … kill`, and confirms with `ps` that no `claude` process remains before the session starts.
- The token reaches docker through `--env-file` from `<state>` (mode 0600). It is never passed on a command line.

**Network probes**

- The gateway probe targets the host listener's port, and the listener is bound where a container would reach it.
- The proxy checks its allow-list **before** any DNS resolution.
- Outside controls on credential paths print booleans or byte counts only.

**Bundle step (P2b)**

- The bundle is opened with `O_NOFOLLOW|O_NONBLOCK`, so a FIFO cannot hang the runner.
- P2b git runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.directory=/clone`.
- `no-effect` (HEAD equals base) is the session's own claim. It only releases the record and never pushes.

**Secrets, retention and checkout**

- The token-value sweep also covers path names in the built tree.
- Retained bundles are bounded per attempt as well as in the archive.
- `check/` is checked out inside P3 (`git clone --no-local --no-checkout` on the host, then `git checkout` in P3). No host checkout of session content.

**CI**

- The `ci.yml` `workflow_dispatch` change merges to master **before** acceptance, because dispatch only works when the trigger is on the default branch.
- Required jobs are matched by **check-run name** for `<built>`.

**Listing unscoped items** uses a runner-layer command (`runner.mjs status`), not the Core `doctor`, which keeps the layer boundary.

## 13. v6 amendments (after the v5 review: security SHIP, code 3 blockers). They take precedence over §12 where the two conflict.

### 13.1 Bundle before every release (closes code V5-1)

The rule is simple: **no runner attempt record is released while its `clone/` exists unbundled.**

The release points are `reconcileTerminal`, `reconcileRunner`'s terminal branch, and the in-run interrupt projection. Each of them gets one shared step, `bundleBeforeRelease(record)`, and the rest of the reconcile logic is unchanged.

`bundleBeforeRelease(record)` does the following:

1. If `<state>/<token>/clone` does not exist, it returns.
2. Otherwise it confirms the attempt's container is gone (§13.2).
3. It runs P2b in a §1.4-proven, `--network none` container with `clone/` mounted read-only.
4. It imports the result under the §2.4 rules: `O_NOFOLLOW|O_NONBLOCK`, `bundle verify`, a single ref whose prerequisite is the recorded base, and `fsckObjects`.
5. It finishes in one of three ways:
   - **Commits found:** the record becomes `retained-with-bundle`, with its existing reason (`interrupted`, a stop class, and so on). It is not released.
   - **No commits:** it releases as today and removes `clone/`.
   - **The proof or the import fails:** the record is kept, the runner stops, and the result is recorded.

This covers the cases the earlier text missed:

- the `stop` class: the next start runs it once the container is removed;
- SIGINT with or without a clean receipt;
- records with no terminal, as in §12.2.

On SIGINT the run does **not** project and release during shutdown. It writes the `interrupted` terminal and exits, and the next start's `bundleBeforeRelease` handles it. This is the same "no work after an operator stop" rule as §12.2(4).

### 13.2 A scoped start-time sweep that never touches live attempts (closes code V5-2)

- Every container, proxy and network the runner creates carries two labels: `rig.state=<sha256 of the realpath of <state>>` and `rig.attempt=<token>`.
- At start, the runner lists only objects carrying **its own** `rig.state` label. It records the Docker context in the attempt record and passes it on every call.
- An object is removed only if its attempt record is **proven dead** by the existing liveness rule: `attempts.reconcile`, where the check-run pid is dead.
- If the record is live, the runner leaves it alone and stops, exactly as today (`attempts.mjs` ~343-344; `runner.mjs` ~572-573). A second runner on the same state therefore never kills the first one's session.
- A failed or unparsable listing, or Docker being absent at reconcile time, means **stop**, and every record is kept.

### 13.3 Stop classes as they are today (closes code V5-3)

**Correction to the §12.3 table:** `no-report` holds the item and **continues**, as it does today (`stop-class.mjs` ~31-32, `hold-item`).

A missing check-result is not `no-report` in the CLI. It is `detached-liveness-unknown`, which stops the runner, as today (`runner.mjs` ~360-365).

The design changes neither behaviour.

### 13.4 Advisories adopted

- **plan-md key.** The scope key is the full binding `planBindingMatches` compares: positional id, raw line text and file line index.
  - The comparison is extracted into one shared helper, `planItemIdentity(item)`. `planBindingMatches` and the selection-time scope lookup both call it, so it is still one implementation. The helper does not need `baseSha`.
  - A change to any part of the key makes the item `no-scope`.
- **Clones.**
  - **Session clone:** `git init`, then `git fetch --no-tags file://<mirror> refs/rig/base/<token>`, then check out.
  - **Check clone:** `git init` plus `git fetch --no-tags file://<mirror> refs/rig/built/<token>`, checked out inside P3.
  - Quarantine refs, other attempts' refs and every other ref are never fetched, so held or built content from one attempt never reaches another attempt's clone.
  - Each fetch uses the `--no-local` equivalent (file protocol, a full object copy). The link-count assertion in §12.1 stays.
- **The P2 token** is passed only through `docker exec --env-file` for the `claude` exec, never on `docker create`. That keeps it out of every other process in the container.
  - The env-file sits in `<state>/<token>/secret/`, which is mounted nowhere, and is deleted after the exec returns.
  - Implementation first checks that the installed Docker CLI supports `docker exec --env-file`. If it does not, the runner refuses with `isolation-unavailable`.
- **Init-probe kill.** The runner captures the probe's process id inside the container and kills its process group. Before the session starts, the process list must be exactly the `sleep infinity` entrypoint plus the `ps` exec.
- **Orphaned containers.** An orphaned P2 and its proxy keep running until the next start's sweep. They remain isolated and bounded by `--max-turns` and `--max-budget-usd`. This is a stated residual.

## 14. v7 amendments, after the v6 review

The v6 review returned SHIP from security and 2 blockers from code. Where §14 conflicts with §12 or §13, §14 wins.

### 14.1 A runner lock on the state directory (closes code V6-2)

- `<state>` is per checkout. It is keyed by the sha256 of the main checkout's realpath, so two checkouts never share it.
- At start, the runner acquires `<state>/runner.lock` with `O_EXCL`. It writes its pid, a nonce and the start time, and releases the lock on exit.
- If the lock exists and its holder pid is alive on this host, the second runner **refuses to start**. A second runner on the same checkout is refused today too; this keeps that rule.
- A lock left by a dead holder (ESRCH) is reclaimed. The limit is the same as the gate-counter lock's: it trusts the same-host PID namespace, and that limit is stated in the code.
- The start-time sweep (§13.2) and every `bundleBeforeRelease` run **only while this runner holds the lock**. So no runner is live on this state, and every labelled object belongs to a run that is dead:
  - The runner removes every object carrying its `rig.state` label. If an object's `rig.attempt` matches no record, the runner removes it too and records that it did; nothing leaks.
  - A failed or unparsable listing, or Docker being absent, means stop with every record kept.
  - It deletes any leftover `<state>/<token>/secret/` env-files.
  - It removes `clone/` with a recursive delete that does not follow symlinks.
- A record that crashed before `register` (`attempts.mjs` ~335-340) is no longer held forever. Under the lock, no live runner owns it, so it is treated as `interrupted`, and `bundleBeforeRelease` runs on it first.
- `attempts.reconcile`'s pid liveness check still guards the in-run path. Across runner starts, the lock decides.

### 14.2 SIGINT kills the session immediately (closes code V6-1)

Design v2 f says "a runner interrupt is an immediate kill". It still holds: on SIGINT the runner runs `docker kill` and then `docker rm -f` on **its own attempt's** containers and proxy, identified by `rig.state` and `rig.attempt`. It removes the attempt's networks, writes the `interrupted` terminal, and exits.

Only the bundling waits for the next start (§13.1). The session cannot keep spending or editing after an operator stop. The residual in §13.4, "Orphaned containers", is withdrawn for SIGINT. It remains only for a hard crash of the runner process itself, which the next start's sweep handles under the lock.

### 14.3 Adopted advisories

- **Where releases happen.** `bundleBeforeRelease` is injected into the attempt store module as a port, and the store calls it from both release calls: `reconcileTerminal` (`attempts.mjs` ~285) and `handBack` (`runner.mjs` ~121). Hand-back removes `clone/` once its bundle is archived.
- **No repeated P2b.** The record gains `p2b: { done: true, head|null }` after P2b, so a later release point does not re-run it.
- **A failed import at reconcile** becomes `retained-with-bundle`, reason `bundle-invalid`, with the raw bundle archived as hostile input, the same as on the normal path. **Only a failed isolation proof stops the runner.** A hostile clone can therefore not wedge every later start.
- **The session branch.** The clone creates the local branch `runner/<item>-<token8>` at the base, matching the record's `branch` and the prompt (`claude-dispatch.mjs` ~138). The runner never pushes that local branch: it pushes only its own built commit, under the same name.
- **Token wording**, replacing §13.4: the token is in the environment of the `claude` exec tree only, which includes that session's Bash and hooks, the session's own credential. It is out of every process outside that exec and out of `docker inspect`.

## 15. v8 amendments (after the v7 review: security SHIP, code 2 blockers; §15 takes precedence over §14)

### 15.1 The runner lock is a NEW rule (closes code V7-1)

v7 described `runner.lock` as today's behaviour, and that was wrong. Today, concurrency is per item: design v2 b, `runner-attempts.test.ts:78`. A second runner only stops at `reconciliation-hold` (`runner.mjs` ~1140-1162).

The lock is a **new rule: one runner loop per checkout state**. It amends design v2 b and is listed in §15.4 for owner approval.

**`hand-back <item>`** takes the same lock. While a loop runs on this checkout, hand-back is refused with "stop the runner first". Today nothing prevents hand-back from running alongside a live loop. No existing test pins that behaviour, so this is an amendment, and a new test pins the refusal.

**`runner.mjs status`** is read-only and takes no lock. It never bundles and never removes anything.

### 15.2 The agreed holds stay, and the lock is added on top of them (closes code V7-2)

Start-time reconcile under the lock keeps today's holds unchanged:

- **Registration gap.** A record without a registration is a HOLD, as today. Design v2 b says "a gap between the two means HOLD", and the behaviour is pinned by `runner-attempts.test.ts:114` and `runner-cli-reconcile.test.ts:955`. It is **not** treated as `interrupted`, and its containers are **not** removed. The runner stops, as today, and the operator resolves the record (documented). The §14.1 sentence that treated it as `interrupted` is withdrawn.
- **Surviving registered check-run.** If the recorded check-run pid is alive (`attempts.mjs` ~343-344, c25598), the record is HOLD with no dispatch, as today. Its containers are not touched. The runner stops at `reconciliation-hold`.

`bundleBeforeRelease` and container removal apply **only** to records whose check-run is proven dead by the existing rule. Labelled objects that have no matching record are handled after that.

Before each removal of such an object, the runner writes a removal record. It then bundles any clone the object mounted, or records that none existed. Only then does it remove the object and delete the `<state>/<token>/` tree without following symlinks. Records are always written before a container is created.

### 15.3 Other advisories adopted

- **Signals.** SIGTERM and SIGHUP are handled exactly like SIGINT (§14.2). The orphan residual remains only for SIGKILL or a crash of the runner process.
- **Lock.**
  - A stale lock is reclaimed by an atomic rename of the stale file, followed by a re-check of its pid, nonce and recorded start time, which guards against pid reuse.
  - After acquiring the lock, the runner re-reads it and requires its own nonce.
  - EPERM from the liveness check counts as alive.
  - The same-host PID-namespace limit is stated in code **and** pinned by a named test, written with the lock's implementation.
- **Bundles.**
  - The raw-bundle archive on `bundle-invalid` respects the §2.3 size bound. On overrun the runner records the failure without copying.
  - `p2b.head` is metadata only. The mirror's quarantine ref is the authority.

### 15.4 Amendments to previously agreed design, for explicit owner approval

1. D-P: the session never pushes. The runner pushes one runner-built commit, create-only. This amends RP-612 c25502 and §2/§3 of design v2.
2. Outside checks run **before** the push, on the exact commit that is pushed, and `checks-failed` is not pushed (amends c25503 refinement 2 and design v2 e).
3. One runner loop per checkout state (§15.1). This amends design v2 b, which allowed per-item concurrency of runners, and `runner-attempts.test.ts:78`.
4. Hand-back is refused while a loop runs on the checkout (§15.1). This amends the c25532 behaviour. No existing test pins concurrent hand-back. The earlier citation of `runner-round2-recovery.test.ts:476` is withdrawn, and a new test pins the refusal.
5. Held attempts with commits are retained with their bundle (D-H), and hand-back is extended to them. This extends c25706.
6. Items without an operator scope in `runner.json` are not eligible (D-S).
7. `ci.yml` gains `workflow_dispatch` (D-CI).
8. **The session's working copy.** It is a separate clone under `<state>/<token>/clone`, made from the runner's mirror. It replaces the c25567 linked worktree `.claude/worktrees/runner-<item>-<token8>`.
9. **Hand-back.** For a bundle-backed attempt, hand-back archives the bundle and removes `clone/`. The c25532 contract says "it keeps the worktree and its progress". Under this design the progress is the archived bundle, and the worktree no longer exists.
10. **The receipt schema** gains a `kind` field (`origin` | `held-bundle`). This amends the exact `{branch, headSha}` schema in c25567 and the contract (`command-contract.md` ~2551-2554).
11. **The session hooks' journal.**
    - The session's hooks write their journal to `clone/.rig-session-run/`, not to a tmpfs.
    - When the runner creates the clone, it adds `.rig-session-run/` to `clone/.git/info/exclude`. `git add -A` therefore never stages the journal, and the journal never makes the tree dirty for `gate-stop-dod`. Excluding it is how the journal stays out of the commit.
    - The scope gate is only the backstop. If the session removes the exclude and commits the journal anyway, the attempt is refused as `diff-out-of-scope` (retained, not pushed).
    - The design v2 d shared attempt directory is no longer used for the session's hooks.
    - P2b mounts `clone/` read-only, so P2b copies the journal into `out-p2/` next to the bundle. The runner reads it with `O_NOFOLLOW|O_NONBLOCK` and a size bound, as **untrusted metadata**. It feeds the c25567 in-session DoD measurement and is never used as gate evidence.
12. **`unchecked` attempts** (pushed, with no DoD list at base) are retained until hand-back, like `completed`. This extends c25706, which says "ONLY for completed".
13. **Held attempts restart fresh.** A re-take of a held attempt starts from the base. There is no automatic resume from a bundle. This amends the design v2 §0 / c25565 resume path, which resumes from origin's attempt branch. That path still applies to `completed` and `unchecked` attempts, which do have an origin branch.

**Corrections:**

- **Platform.** This design does **not** extend to Linux in 1.8.0. Design v2 g (macOS only) stays. The §1.2 sentence "Linux works the same way" is withdrawn as a 1.8.0 claim.
- **Refinement 1.** Only its external half still applies: an external default-branch move is recorded, not a stop. The "the attempt's own push moves the default branch → HOLD" half can no longer fire, because the session cannot push and the runner pushes only to `runner/*`.

**Advisories adopted:**

- **Phase marker.** The record carries a `phase` field (`p1` | `p2` | `p2b` | `p3` | `push`), written before each phase's container is created.
  - A crash during P1 (`phase: p1`, no session ran) is not a registration-gap HOLD. Under the lock, its containers and proxy are removed and the record is released.
  - The registration-gap HOLD applies only to `phase: p2` without a check-run registration.
  - **`phase: p2b` or `p3`** (dead, under the lock): `bundleBeforeRelease`, as in §13.1.
  - **`phase: push`** (dead, under the lock): the runner first runs `ls-remote <originUrl> refs/heads/runner/<item>-<token8>`. The ref cannot be read until the runner itself pushes, so its presence is decided by the runner's own push.
    - If the ref is at the record's `<built>`, the push landed. The attempt resolves to its pushed outcome (`completed` or `unchecked`), using the record's P3 result, and `checks-failed` is never pushed. Hand-back then writes an `origin`-kind receipt. Item 13's split holds: it has an origin branch and follows the c25565 path.
    - If the ref is absent, the attempt is retained with its bundle, with reason `interrupted`.
    - If the ref is at any other SHA, the attempt holds with `push-unverified`, and the runner stops.
- **Orphaned bundles.** A bundle recovered from a labelled object with no record goes to `<state>/archive/orphan-<token>.bundle`. `runner.mjs status` lists these bundles.

Everything else agreed stays unchanged: refinement 1's external half, the decision-9 ceilings, the stop classes and their actions, D2, the duplicate-work gate and its own git call (K1), macOS only, and the win32 refusal.

### 15.5 Final security advisories adopted (both reviewers SHIP)

- **Session journal.** P2b writes the session journal into `out-p2/` as **one regular file** (a serialised archive with no links). The runner reads it with `O_NOFOLLOW|O_NONBLOCK`, `fstat` and the size bound. No directory tree is copied out.
- **Resume base.** A c25565 resume from origin's `runner/*` branch requires `ls-remote` to show that branch's tip equal to the record's `<built>`. Otherwise the runner falls back to the default-branch base and records why.
- **Label values.** Every `rig.attempt` label value is validated with the token regex before any path is built from it. Orphan bundles count toward the archive bound.
- **macOS only.** `main()` refuses every platform except `darwin`. Today it refuses only `win32`. This makes the macOS-only scope a mechanism, with a test.
- **Token files.** For records held because of a registration gap or a live check-run, the `secret/` env-file is deleted as soon as the exec it served has returned. It is never kept until operator resolution.

## 11. Not yet proven (needs the approved acceptance run)

- The egress proxy's resistance to domain fronting through the allowed hosts. This is a residual: clone content and the session token could leave through `api.anthropic.com`.
- pnpm offline install from a read-only store with `--package-import-method copy`. If it does not work, the fallback is a tmpfs copy of the store.
- That a setup-token session supports the agreed TDD workflow, including subagents.
- Container start-up and image-build cost per attempt, on Docker Desktop for macOS.
