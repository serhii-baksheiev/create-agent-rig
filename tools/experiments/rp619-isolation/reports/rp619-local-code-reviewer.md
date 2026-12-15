# code-reviewer — RP-619 local iteration (feat/RP-619a-runner-loop)

**Head reviewed:** `a7d35de6a9a10babb39df08555f28c4b64153f73`, worktree `.claude/worktrees/rel180-rp619a`
**Range:** `47e1b056..a7d35de6`, 5 commits, 28 files.
**Item supplied:** yes. The owner's intent is in the brief. The plan is `specs/RP-619-impl-slices.md` (S1–S6), and the design note is `specs/RP-619-design-note-isolation-push.md` v8d.

**Verdict: HOLD.** The post-session gate `verifyAttempt` can be bypassed toward publish in four confirmed ways. Each was reproduced against the real module with a local git fixture. Three of them come from requirements the plan and design note state but the code dropped (`-z`, `cat-file --batch`, and the "rulebook paths must _also_ be in scope" rule). The import step also drops `bundle verify` and `fetch.fsckObjects`. Two docs now drift from the layer contract, and two new runner failure branches have no test.

Line numbers below refer to `templates/agent-os/universal/.claude/scripts/...`. The synced `.claude/scripts/...` copies are byte-identical (`diff -q` is clean for all 8 files), so every finding applies to both copies.

## Blocking findings

### B1. Quoted path names bypass the hard-refused list and the rulebook allow rule (`runner/import.mjs:261`, parser at `:205-210`)

Checklist item 6 (the change contradicts the item) and item 3 (a failure path that ends in publish).

The plan S2 and design §2.4 both require `git diff --raw -z --no-renames`. The code at `:261` runs `git diff --raw --no-renames` without `-z`. Under the default `core.quotepath`, git C-quotes any path with non-ASCII bytes, and the parser does not unquote it. So `.github/workflows/évil.yml` reaches the checks as `".github/workflows/\303\251vil.yml"`:

- `isHardRefusedPath` fails, because the string starts with `"`;
- `canonicalRulebookPath` does not recognise it;
- `pathInScope` passes it under a scope like `**`.

Probe results against the template module, with real commits and scope `**`:

- `.github/workflows/x.yml` → `hard-refused-path` (the control);
- `.github/workflows/évil.yml` → `{"ok":true}`;
- `.husky/pré-commit` → `{"ok":true}`;
- `.claude/hooks/é.mjs`, with an empty allow-list → `{"ok":true}`.

So both the rulebook allow rule and the hard-refused list are bypassed.

**Precondition.** The scope must match the quoted string. `**` matches it, and the suite itself treats `**` as a real scope (`runner-import.test.ts` › "hard-refuses a change under .github/ even when scope is **"). Under a narrow scope such as `src/**`, the same path is refused as `diff-out-of-scope`. That is the right result for the wrong reason.

**Consequence.** Under a broad scope, a session can publish a new CI workflow or hook. The header at `:28-30` ("refused whatever the scope or the rulebook allow-list say") is false for these names. The stated limit at `:51-53` names the quoting but not this consequence.

### B2. Case variants bypass the hard-refused list (`runner/import.mjs:92-93`)

Checklist item 3: a failure path that ends in publish.

`isHardRefusedPath` compares case-sensitively. Scope matching is case-folded (`scope.mjs:61,73`), and so is `canonicalRulebookPath`. Probe results:

- `.GITHUB/workflows/x.yml`, scope `**` → `{"ok":true}`;
- `.HUSKY/pre-commit`, scope `**` → `{"ok":true}`;
- `.claude/Hooks/dod-checks.json`, with `allowRulebook: ['.claude/hooks/']` → `{"ok":true}`. The lowercase spelling is hard-refused even with that allow entry.

**Honest effect.** The pipeline's own DoD read is not affected, because it uses `git show <base>:.claude/hooks/dod-checks.json`, which is case-sensitive. The risk is on case-insensitive checkouts, which is the default on macOS, the runner's only platform. There, checking out the published branch writes into the real `.husky/` and `.claude/hooks/dod-checks.json`. Same header claim as B1 (`:28-30`).

### B3. A blob over 1 MiB skips the secret sweep entirely (`runner/import.mjs:319-324`)

Checklist item 3 (a swallowed error, catch-and-continue, ending in publish) and item 6 (the plan and §2.4 say "read with `cat-file --batch`").

`git(['cat-file', '-p', sha])` uses `execFileSync` with its default `maxBuffer` of 1 MiB. A larger blob throws `ENOBUFS`. The `catch { continue; }` then skips both `findSecretValues` and the literal `tokenValues` sweep for that blob. The literal sweep is the one the design calls the hard gate for the P2 token.

Probe with a swept literal that matches no credential shape:

- 1,000,<n> bytes of padding plus the literal → `secret-in-diff`;
- 1,050,<n> bytes of padding plus the literal → `{"ok":true}`.

I confirmed separately that `execFileSync` raises `ENOBUFS` at 1,050,<n> bytes of output. This is below the 2 MiB `DEFAULT_SCAN_LIMIT` in `lib/secrets.mjs`, so no stated limit covers it. Whatever the cause of a failed read, the path ends in `{ ok: true }`. A failed read must refuse.

### B4. An allowed rulebook path skips the scope check (`runner/import.mjs:303`)

Checklist item 6.

The plan S2 says "every path is in scope; rulebook paths … must **also** pass the existing allow rule". Design §2.4 says "Rulebook paths must also be inside the unattended `allow` set". At `:303`, a rulebook path that is legitimised by `allowRulebook` hits `continue` before `pathInScope`.

Probe: `.claude/rules/x.md`, with scope `docs/**` and `allowRulebook: ['.claude/rules/']` → `{"ok":true}`. The only accepting test ("accepts a rulebook path when the allow entry is the specific, non-widening prefix it falls under") uses scope `**`, so it cannot tell "allow alone" from "allow and scope".

### B5. `importBundle` runs neither `git bundle verify` nor `fetch.fsckObjects` (`runner/import.mjs:189-194`)

Checklist item 6.

The plan S2 requires "`git bundle verify` passes" and "the fetch uses … `-c fetch.fsckObjects=true`". Design §2.4 says the same. The fetch at `:192` is `git -C <mirror> fetch --no-tags --quiet <bundle> <ref>:<target>`, with no fsck config, and grep finds no `bundle verify` anywhere in `runner/`.

Without `fsckObjects`, malformed objects are imported into the mirror, and from there they can be pushed to origin. That includes trees with `.git` or `..` entries, which fsck rejects. The header at `:15` ("never trusting `git bundle verify` alone") reads as if `bundle verify` runs. This review does not decide whether the header check is meant to replace it; that decision belongs to the author or owner.

### B6. Layer contract drift: "nine files" is now fifteen (`docs/command-contract.md:2473-2476`, `test/template/layers-split.test.ts:164`)

Checklist item 4: contract drift.

`layers.json` adds six runner files (`import`, `isolation`, `mirror`, `pipeline`, `recovery`, `scope`), so the pinned list now has 15 entries. `docs/command-contract.md` still says the layer "ships only its own nine files" and cites the test by its title. That title, "ships `runner` as exactly its own nine files, overlapping neither other layer", was not updated either. The fix needs the doc and the test title to change together, because the doc cites the title.

### B7. The `mirror.mjs` header is false since the pipeline commit (`runner/mirror.mjs:25-27`)

Checklist item 4: the behaviour change is not reflected in the docs.

The header says "nothing in this repository imports `createMirror`, `fetchBase` or `cloneAt` outside this file's tests". Since 75699a75, `runner/pipeline.mjs:92` imports `cloneAt`. Deleting the sentence fixes it.

### B8. Two new failure branches in `runCliAttempt` have no test (`runner/runner.mjs:927`, `:930`)

Checklist item 2: implementation without a test that demonstrates it.

The R6 fetch-before-`worktree add` introduces two new hold reasons, `origin-fetch-failed` and `origin-base-missing`. They flow into the attempt terminal through `runner.mjs:256`. The new runner-cli test covers only the happy path (origin ahead, so fetch succeeds), and grep across `test/` finds neither reason string. `origin-base-missing` is the race branch: origin moves between `ls-remote` and `fetch`. It is fail-closed, but nothing demonstrates that.

## Frozen contracts: checked, none changed

- **Runner lock and concurrency (item 3).** `attempts.mjs` is not in the diff, no lock code was added, and `runAttempt`'s acquire path is unchanged.
- **Hand-back refusal while a loop runs (item 4).** This does not exist in code today (it is a §15.4 amendment proposal), and the diff does not add it.
- **Hand-back removing the worktree or clone (item 9).** `handBack` and `HANDBACK_STEPS` are unchanged. `archiveAttempt` removes `clone/` but is not wired into hand-back: no caller outside its tests.
- **Receipt schema (item 10).** `queue/checkout.mjs` is not in the diff. `runner-recovery.test.ts` › "unchanged: a pushed, completed, journaled attempt still hands back through the real CLI with its exact {branch, headSha} receipt" pins the byte-exact receipt.
- **Resume (item 13).** The fetch wrapper applies only to the fresh-attempt `worktree add` in `runCliAttempt`. No resume code is touched.
- **Order of hand-back refusals.** The new refusal (`runner.mjs:822`) now precedes `queueAdapter.find` and `nativeHandBackProof`. Before, a `retained-with-bundle` record was already refused by the proof, which accepts only `completed`/journaled or `found-reaped` terminals. So the outcome is the same (a refusal, the record unchanged, no receipt, the label kept, all pinned by the new test). Only the message changes, and the tracker is no longer contacted first. No production path writes a `retained-with-bundle` terminal yet: `pipeline.mjs` returns that outcome but nothing records it. Not a contract change.

## The brief's focus points, answered

- **Fail-open toward publish:** B1–B4. No path in `pipeline.mjs` deletes saved work. `archiveAttempt` removes `clone/` only after the hash comparison, and a failed confirmation keeps both files (tested).
- **Can the DoD list come from the session tree?** No. It is read with `git show <base>:…` in the mirror with `GIT_NO_REPLACE_OBJECTS=1`, and a committed change to the lowercase `.claude/hooks/dod-checks.json` is hard-refused. The case and quoting variants (B1/B2) do not reach the pipeline's own list.
- **Can a result be accepted for another SHA?** Not on the tested path. Every command is followed by `rev-parse HEAD` in the same P3 container, which must equal `built`, and a mismatch or failure gives `checks-unconfirmed` (tested both ways).
- **Create-only push:** `--force-with-lease=refs/heads/<branch>:` with an empty expectation, a porcelain `*` line required, and an `ls-remote` match. The collision case is tested and leaves the pre-existing ref untouched.
- **Independent oracle (item 7):** no blocker. The import and isolation tests use hand-written expectations, and the import test says explicitly that it does not import `isWidening` or `RULEBOOK_PREFIXES`. One caveat: the pipeline fake's passing inspect is generated from production `phaseSpec` (`faithfulInspectFromSpec`). That is fine for control-flow tests, but only P3 has a mutation (Privileged) test, and P2b's mismatch path is untested, which the header states.

## Advisory findings

1. **`pipeline.mjs:267-269,274-275`.** Every push failure, including a network error or a missing origin, is reported as `push-refused`/`branch-exists`. The limit is stated, and `branchPublished:false` is truthful. Telling the cases apart is cheap: a lease rejection prints a `!` porcelain line, and a transport failure prints no porcelain at all.
2. **`pipeline.mjs:278`.** The `ls-remote` after a successful push is unguarded. A throw leaves a ref on origin and returns no three-fact result. More broadly, any exception (`buildCommit`, `cloneAt`, a runtime method) rejects instead of returning `{ sessionEnded, checksPassed, branchPublished }`. This fails closed, and the design's crash-after-push recovery covers it, but the owner's "report separately" requirement holds only on the non-throwing paths.
3. **`pipeline.mjs:205-211`.** `checksPassed:false` for a verification refusal (checks never ran) next to `null` for `no-trusted-dod` is inconsistent. This is stated in the header.
4. **Runtime port shapes disagree.** `isolation.mjs` `fakeRuntime()` returns `undefined` from every method, so `afterSession` cannot run on it. `dockerRuntime` returns argv arrays. `networkInspect` takes `{network}` in `dockerRuntime` but `{container}` in the pipeline. `dockerRuntime.exec` sets no `-w /workspace`, so the real `rev-parse HEAD` confirmation runs in the image's WORKDIR. The real runtime path is a stated, known limit.
5. **`dockerRuntime.create`.** It interpolates `mount.source` into a `--mount` key=value string unescaped, so a comma in `stateDir` would inject mount options.
6. **`copyBundleOut` (`import.mjs:121-126`).** It checks `size` from `fstat`, then reads the whole handle, so a file growing after the stat is read past `maxBytes`. Reading at most `maxBytes + 1` closes this.
7. **`duplicate-work.mjs:555`.** The override forces `unverifiable` for every verdict, including `clean` with no matches and `duplicate-work`. In `runAttempt` (`runner.mjs:235-236`), `duplicate` holds the item but `unverifiable` stops the runner. This matches the owed R6 fix as design §8 words it, but it widens a receipt-read failure into a runner stop even when nothing matched. The new test covers only the own-branch-match case.
8. **`recovery.mjs`.**
   - `archive/` is created with the default mode, where design §5 says 0700.
   - The archive file is fsynced but its directory entry is not.
   - The comparison re-reads the source rather than a hash taken before the copy.
   - An existing archive with the same name is overwritten. This is stated.
9. **`pipeline.mjs`.**
   - It does not call `assertMirrorUnshared` before reading the mirror (design §12).
   - The branch name `runner/<itemKey>-<token>` is not regex-validated (design §3).
   - `base` is caller-supplied rather than resolved from `refs/rig/base/<token>`.
10. **`import.mjs`.** `git diff --raw` and `rev-list` also use the 1 MiB default `maxBuffer`. A very large diff is refused as `history-not-linear`, which is fail-closed but under the wrong reason.

## Evidence

- `git diff 47e1b056..a7d35de6` was read in full for every production file and for the test files' assertions. All 8 synced pairs are byte-identical.
- I ran `vitest run` on the 6 new runner test files (`runner-import`, `-pipeline`, `-isolation`, `-mirror`, `-recovery`, `-scope`) plus `layers-split` at the head: 7 files and 103 tests passed. The full suite at commit time is recorded in `rp619-s5-commit.log` (289 files passed, 7971 tests, 105 skipped).
- Probes ran from one `mktemp -d` scratch directory against `templates/.../runner/import.mjs` with real git commits, and the directory was deleted by exact path afterwards. They reproduced B1, B2, B3 (the 1,000,000 vs 1,050,000 boundary, plus `ENOBUFS` confirmed from `execFileSync`) and B4.
- Grep confirms that `fsckObjects` and `bundle verify` are absent in `runner/`, and that no test names `origin-fetch-failed` or `origin-base-missing`.
- The R6 changes in `duplicate-work.mjs` and the fetch-before-`worktree add` are authorized as "R6 fixes still owed" in design note §8.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 261,
      "id": "runner/import.mjs|verify-path-quoting|git diff --raw without -z lets quoted .github/.husky/.claude/hooks paths pass",
      "rule": "checklist item 6 — contradicts the item (plan S2 / design §2.4 require `git diff --raw -z`); item 3 — failure path ending in publish",
      "note": "Without -z, non-ASCII paths arrive C-quoted and are never unquoted. Under scope ** this gives: .github/workflows/évil.yml ok:true, .husky/pré-commit ok:true, and .claude/hooks/é.mjs ok:true with an empty allow-list (probed). That bypasses the hard-refused list and the rulebook allow rule, and the header claim at :28-30 is false. Synced twin: .claude/scripts/runner/import.mjs."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 92,
      "id": "runner/import.mjs|hard-refused-case|isHardRefusedPath compares case-sensitively",
      "rule": "checklist item 3 — failure path ending in publish",
      "note": "Probed results: .GITHUB/workflows/x.yml ok:true and .HUSKY/pre-commit ok:true under scope **; .claude/Hooks/dod-checks.json ok:true with allowRulebook ['.claude/hooks/']. Scope and rulebook matching are case-folded, but the hard-refused list is not. On a case-insensitive (macOS) checkout these land in the real .husky/ and dod-checks.json."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 323,
      "id": "runner/import.mjs|secret-sweep-skip|catch continue on cat-file -p",
      "rule": "checklist item 3 — swallowed error / catch-and-continue; item 6 — plan S2 requires cat-file --batch",
      "note": "cat-file -p via execFileSync has a 1 MiB default maxBuffer. A larger blob throws ENOBUFS, and catch { continue } skips both findSecretValues and the tokenValues literal sweep. Probed: the swept literal after 1,000,<n> bytes is refused; after 1,050,<n> bytes the result is ok:true. A failed read must refuse."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 303,
      "id": "runner/import.mjs|rulebook-skips-scope|continue before pathInScope for allowed rulebook path",
      "rule": "checklist item 6 — contradicts the item (plan S2: rulebook paths must ALSO pass the allow rule; design §2.4)",
      "note": "An allowed rulebook path never reaches the scope check. Probed: .claude/rules/x.md with scope docs/** and allowRulebook ['.claude/rules/'] gives ok:true. The only accepting test uses scope **, so it cannot see this."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 192,
      "id": "runner/import.mjs|import-no-fsck-no-verify|bundle fetch without fetch.fsckObjects and no git bundle verify",
      "rule": "checklist item 6 — contradicts the item (plan S2 / design §2.4 require `git bundle verify` and `-c fetch.fsckObjects=true`)",
      "note": "Neither requirement is implemented (grep finds no fsckObjects or 'bundle verify' in runner/), and the header at :15 reads as if bundle verify runs. Malformed objects are imported into the mirror and can be pushed to origin. This review does not decide whether the header check is meant to replace them."
    },
    {
      "file": "docs/command-contract.md",
      "line": 2473,
      "id": "docs/command-contract.md|layer-count-drift|runner ships only its own nine files",
      "rule": "checklist item 4 — contract drift",
      "note": "layers.json now pins 15 runner files (six added). The contract still says nine and cites the layers-split.test.ts:164 title 'ships `runner` as exactly its own nine files…', which is also stale. Both must change together."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/mirror.mjs",
      "line": 25,
      "id": "runner/mirror.mjs|stale-header|nothing in this repository imports createMirror, fetchBase or cloneAt",
      "rule": "checklist item 4 — behaviour change not reflected in docs",
      "note": "pipeline.mjs:92 imports cloneAt since 75699a75, so the header sentence is false. Delete it. Synced twin: .claude/scripts/runner/mirror.mjs."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/runner.mjs",
      "line": 927,
      "id": "runner/runner.mjs|untested-hold-reasons|origin-fetch-failed and origin-base-missing",
      "rule": "checklist item 2 — implementation without a test that demonstrates it",
      "note": "The R6 fetch-before-worktree-add adds two new hold reasons (:927, :930) that reach the attempt terminal via :256. No test triggers either (grep across test/ finds neither string). Only the origin-ahead happy path is tested."
    }
  ],
  "advisories": [
    "pipeline.mjs:267-275 reports every push failure as push-refused/branch-exists (stated limit); a lease rejection and a transport failure are cheap to tell apart",
    "pipeline.mjs:278: an unguarded ls-remote after a successful push, and any thrown step, return no three-fact result (fail-closed; design crash recovery covers it)",
    "pipeline.mjs: checksPassed false for a verify refusal vs null for no-trusted-dod is inconsistent (stated)",
    "runtime port shapes disagree: fakeRuntime returns undefined, networkInspect takes {container} vs {network}, dockerRuntime.exec sets no -w /workspace",
    "dockerRuntime.create interpolates mount.source into --mount unescaped",
    "copyBundleOut checks size from fstat, then reads the whole file; a growing file is read past maxBytes",
    "duplicate-work.mjs:555 forces unverifiable (runner stop) even for clean or duplicate-work verdicts; the test covers only the match case",
    "recovery.mjs: archive dir not 0700, dir entry not fsynced, hash compared to a re-read source, same-name archive overwritten (stated)",
    "pipeline.mjs: no assertMirrorUnshared before mirror reads, branch name not regex-validated, base is caller-supplied",
    "import.mjs: diff/rev-list share the 1 MiB maxBuffer; a huge diff is refused as history-not-linear (fail-closed, wrong reason)"
  ],
  "evidence": [
    "diffed 47e1b056..a7d35de6 (5 commits, 28 files); 8 template/synced pairs byte-identical",
    "queue item supplied: owner intent in brief + specs/RP-619-impl-slices.md + design note v8d",
    "vitest run on the 6 new runner-*.test.ts files + layers-split at head: 7 files, 103 tests passed",
    "rp619-s5-commit.log: full suite at commit a7d35de6, 289 files passed",
    "probes against templates runner/import.mjs with real git fixtures reproduced B1-B4; probe dir deleted by exact path",
    "frozen contracts (lock, hand-back while loop runs, hand-back removal, receipt schema, resume) checked: none changed"
  ],
  "headSha": "a7d35de6a9a10babb39df08555f28c4b64153f73"
}
```
