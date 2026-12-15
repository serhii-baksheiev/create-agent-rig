# RP-619 local implementation slices (owner authorization, 2026-12-14)

The basis is the design note `specs/RP-619-design-note-isolation-push.md` (v8d; section numbers below refer to it) and RP-619 c25848.

**Hard limits:**

- No push to GitHub, no `gh workflow run`, no network.
- No real Claude, GitHub, Jira or SSH credentials, and no `claude` binary.
- Use temporary local bare origins, synthetic data and a fake isolation runtime.
- macOS only.
- Every new module lives under `templates/agent-os/universal/.claude/scripts/runner/`, and is then synced with `node scripts/sync-agent-os.mjs`.
- Tests go in `test/template/runner-*.test.ts`.

**DO NOT CHANGE THESE CONTRACTS** (they need an owner decision under §15.4):

- runner lock and concurrency (item 3);
- hand-back refusal while a loop runs (item 4);
- hand-back removing the worktree or clone (item 9);
- receipt schema `kind` (item 10);
- resume behaviour (item 13).

If a slice seems to need one of these, stop and report it.

## S1. Mirror and phase clones (`runner/mirror.mjs`)

- `createMirror({ stateDir })` creates `<stateDir>/mirror.git`, a bare repository. The state directory has mode 0700.
- `fetchBase({ mirror, originUrl, defaultBranch, token })` makes an **origin-facing** git call (§2.2), then:
  - fetches origin's default branch head into `refs/rig/base/<token>`;
  - returns the SHA.
  - It sets `GIT_NO_REPLACE_OBJECTS=1`, `-c core.hooksPath=/dev/null` and `-c core.fsmonitor=false`, and passes a minimal env.
- `cloneAt({ mirror, ref, dest, branch })` makes the clone with `git init`, then `git fetch --no-tags file://<mirror> <ref>`, then checks out `branch` at the fetched SHA.
  - It uses mirror-local git env: `GIT_CONFIG_GLOBAL=<empty file>`, `GIT_CONFIG_NOSYSTEM=1`, and `protocol.file.allow` only for `<stateDir>` paths.
  - It writes `.rig-session-run/` into the clone's `.git/info/exclude`.
- `assertMirrorUnshared({ mirror })` checks that every file under `objects/` has `nlink === 1`, and throws if one does not.

**Tests:**

- A clone shares no inode with the mirror.
- An object reachable only from `refs/quarantine/x/head` in the mirror is absent from a clone.
- Writing bytes into the clone's packs leaves the mirror's `fsck` clean and its packs unchanged.
- `refs/replace` in the mirror never affects `cloneAt`'s content, because `GIT_NO_REPLACE_OBJECTS` is set.
- The info/exclude entry is present.

## S2. Scope grammar, import, verify, build

**`runner/scope.mjs`**

- `compileScope(globs)` and `pathInScope(scope, path)` use a zero-dependency grammar: literal segments, `*` within one segment, `**` across segments. Comparison is case-folded and NFC.

**`runner/import.mjs`**

- `copyBundleOut(src, dest, { maxBytes })` opens the source with `O_NOFOLLOW|O_NONBLOCK` and checks with `fstat` that it is a regular file with `nlink 1` and within the size bound.
- `importBundle({ mirror, bundle, base, token })` imports into `refs/quarantine/<token>/head`:
  - `git bundle verify` passes;
  - the bundle lists exactly one ref, `HEAD` or `refs/heads/*`;
  - the prerequisite equals the base;
  - the fetch uses that one explicit refspec, `--no-tags` and `-c fetch.fsckObjects=true`.
  - It returns the head SHA, or `{ refused: 'bundle-invalid', reason }`.
- `verifyAttempt({ mirror, base, head, scope, allowRulebook, tokenValues })` checks:
  - history is linear on the base, and head ≠ base;
  - `git diff --raw -z --no-renames base head`, where every path is in scope; rulebook paths (RULEBOOK_PREFIXES from `unattended-flag.mjs`) must also pass the existing allow rule; there are no new symlinks (mode 120000), no gitlinks (160000), and no exec-bit change outside scope; `.rig-session-run/` is always refused;
  - every added or changed blob, read with `cat-file --batch`, is swept with `lib/secrets.mjs` and against the token values, plus their base64, hex and reversed forms;
  - path names are swept for the token values.
  - It returns `{ ok: true }` or `{ refused: 'diff-out-of-scope' | 'secret-in-diff', detail }`, and never prints a secret value.
- `buildCommit({ mirror, base, head, message, committer })` runs `git commit-tree <head^{tree}> -p <base>` and stores the result at `refs/rig/built/<token>`. It returns the SHA.

**Tests:**

- A crafted bundle with a tag, a `refs/replace` ref, two refs, or the wrong prerequisite is refused, and none of those refs appear in the mirror.
- A symlink, a FIFO, or an oversize bundle is refused at copy.
- Each verify refusal has its own test.
- The built commit has exactly the head tree, a single parent (the base), and the runner's message, with no session messages.

## S3. Isolation (`runner/isolation.mjs`), behind a runtime port

- `phaseSpec(phase, ctx)` returns the exact expected container spec for P1, P2, P2b and P3 (§1.3, §15): image digest, mounts with modes, network (`--internal` or none), user, read-only root, tmpfs, caps dropped, no privileged, devices, volumes-from or extra hosts, and env **names**.
- `compareInspect(expected, inspectJson)` returns `{ ok }` or `{ mismatch: [...] }` and never echoes env values.
- `probeScript(phase)` is a fixed shell script that prints a line-oriented result per probe.
- `evaluateProbes(phase, inside, outside)` decides on expected-denial versus positive-control signatures. A missing line, unparsable output, or a successful outside control that fails inside all produce `isolation-unproven`.
- The `runtime` port provides `create`, `start`, `inspect`, `networkInspect`, `exec`, `stop`, `rm` and `list`. `dockerRuntime()` builds argv only and is tested by argv snapshot. `fakeRuntime()` is used in tests.

**Tests:**

- Every mismatch class (extra mount, a rw mount where ro is expected, a non-internal network, an extra env name, privileged, a wrong digest) gives `isolation-unproven`.
- A probe whose outside control fails gives `isolation-unproven`, even if the inside probe looks denied.

## S4. Post-session pipeline (`runner/pipeline.mjs`)

`afterSession({...})` runs these steps, using the fake runtime:

1. P2b bundle (the runner runs `git bundle create` itself, inside P2b).
2. Copy out.
3. Import.
4. Verify.
5. Build.
6. Read the DoD list in the mirror at the base, with replace objects off.
7. P3, which runs the list in a fresh `cloneAt(refs/rig/built/<token>)`. Each result is bound to the built SHA: the check runner reports which SHA it ran on.
8. Publish **only if** every DoD command passed **for the exact built SHA**. Publishing means a create-only push to the temporary local bare origin, with `--force-with-lease=<ref>:`, the porcelain flag `*` required, and an `ls-remote` match afterwards.

The result reports three separate facts: `{ sessionEnded, checksPassed: true|false|null, branchPublished: true|false, outcome }`.

These cases are fail-closed. Each keeps the work (outcome `retained-with-bundle` plus the reason) and creates **no** ref on origin:

- no trusted DoD list → reason `no-trusted-dod`;
- any command red → reason `checks-failed`;
- a result SHA ≠ the built SHA, or a missing or unreadable result → reason `checks-unconfirmed`.

A test for each case asserts that the ref is absent on the bare origin.

## S5. Recovery and hand-back boundaries

- **Existing holds are kept, with tests.** A live check-run, and a registration gap (phase p2 with no registration), are both HOLD. Their containers are not touched.
- **Archive before removal.** `archiveAttempt({ ... })` copies the bundle into `<state>/archive/`, then fsyncs it, re-reads its hash and confirms the hash matches. Only after that may `clone/` be removed. A failed confirmation keeps everything.
- **Hand-back for retained-with-bundle attempts.** The existing receipt schema `{branch, headSha}` cannot express it, because an extension needs item 10 (`kind`). So hand-back of such an attempt is **refused** with a clear message naming the owner decision. The existing hand-back for pushed attempts stays unchanged.

## S6. CI plan for `runner/*`

Write `specs/RP-619-ci-plan.md` only. Do not change any workflow.
