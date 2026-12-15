# code-reviewer — RP-619 local iteration, round 2 (feat/RP-619a-runner-loop)

**Head reviewed:** `aee217b5526b73935e2074872bb6dd0496001366`, worktree `.claude/worktrees/rel180-rp619a`
**Fix range:** `a7d35de6..aee217b5`, 11 files. **Full iteration re-read for new classes:** `47e1b056..aee217b5`, 31 files.
**Item supplied:** yes. The plan is `specs/RP-619-impl-slices.md`, the design note is v8d (`specs/RP-619-design-note-isolation-push.md`), and the owner decisions in RP-619 c25888 are as relayed in the brief. The text of c25888 was not on disk.

Line numbers below refer to `templates/agent-os/universal/.claude/scripts/...`. The synced `.claude/scripts/...` copies are byte-identical, except that `unattended-flag.mjs` differs only by the expected `__PROJECT_NAME__` substitution in `FLAG_BASENAME`.

**Verdict: HOLD.** Seven of my eight round-1 blockers are resolved, with evidence below. B2 is only partly resolved. The new folding (`toLowerCase` after NFC) does not cover Unicode case folding, and on this macOS (APFS) volume the folding is real: `.huſky` (U+017F, LATIN SMALL LETTER LONG S) opens the real `.husky`. Three blockers follow:

- **N1.** The residual of B2: hard-refused paths can still be bypassed.
- **N2.** The same weakness lets a path bypass the rulebook allow gate, and I show that the variant lands in `.claude/hooks/` and `.claude/skills/` on a macOS clone.
- **N3.** The B3 fix makes blobs over 2 MiB readable, and `findSecretValues` then silently stops at its 2 MiB cap. That contradicts the new header line "never truncated and swept short".

## Round-1 blockers, re-verified at `aee217b5`

| #                                      | Status                                                                                        | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1 (path quoting)                      | **Resolved**                                                                                  | `git diff --raw --no-renames -z` at `import.mjs:360`, NUL-split parser at `:300-310`. Probed with real commits under scope `**`: `.github/workflows/évil.yml` → `hard-refused-path`, `.husky/pré-commit` → `hard-refused-path`, `.claude/hooks/é.mjs` with allow `[]` → `diff-out-of-scope`. Tests › "hard-refuses a non-ASCII path under .github/ even when scope is ** (git diff --raw quoting, no -z)" and › "resolves the two remaining non-ASCII-quoting instances: …" pass. |
| B2 (case variants)                     | **Partly resolved: ASCII case and trailing dots fixed; Unicode case folding is not (N1, N2)** | `foldHardRefusedCandidate` at `:140-154`. Probed: `.GITHUB/workflows/x.yml`, `.HUSKY/pre-commit`, `Package.json`, `SCRIPTS/x.mjs` and `.rig-session-run./x` → `hard-refused-path`; `.claude/Hooks/dod-checks.json` with allow `['.claude/hooks/']` → `hard-refused-path`. Test › "hard-refuses every case/trailing-dot spelling variant …" passes.                                                                                                                                |
| B3 (secret sweep skipped past 1 MiB)   | **Resolved** (but see N3)                                                                     | `maxBuffer` is sized from `cat-file -s` (`:416-430`), and a failed read now refuses (`:431-436`). Probed: 1,050,000 and 3,000,<n> bytes of padding plus the swept literal → `secret-in-diff`; a clean 1.2 MB blob → `ok`. The corrupted-object case is pinned by › "refuses a blob the secret sweep cannot read, …".                                                                                                                                                              |
| B4 (allowed rulebook path skips scope) | **Resolved**                                                                                  | Fall-through at `:396-402`. Probed: `.claude/rules/x.md`, scope `docs/**`, allow `['.claude/rules/']` → `diff-out-of-scope`; the control with scope `**` → `ok`. Test › "refuses an allowed rulebook path that is outside the item scope" passes.                                                                                                                                                                                                                                 |
| B5 (no bundle verify, no fsck)         | **Resolved**                                                                                  | `bundle verify` at `:255-263`, `-c fetch.fsckObjects=true` at `:269-270`. Mutation probe with a duplicate-entry tree bundle: under both git 2.47.1 (Homebrew) and 2.50.1 (Apple), the plain fetch → IMPORTED and the fsck fetch → REFUSED; `bundle verify` passes the bad bundle under both (so calling it "defence-in-depth" is accurate). Test › "refuses a bundle carrying a structurally malformed object …" therefore discriminates.                                         |
| B6 (nine vs fifteen files)             | **Resolved**                                                                                  | `docs/command-contract.md:2473-2476` and the `layers-split.test.ts` title both say "fifteen". `layers.json` `runner` has 15 entries. Grep finds no remaining "nine files".                                                                                                                                                                                                                                                                                                        |
| B7 (`mirror.mjs` header)               | **Resolved**                                                                                  | The false sentence is deleted (`mirror.mjs:25-28` in the fix diff).                                                                                                                                                                                                                                                                                                                                                                                                               |
| B8 (untested hold reasons)             | **Resolved**                                                                                  | `runner-cli.test.ts` gains › "holds with origin-fetch-failed when …" (a git shim fails the targeted fetch) and › "holds with origin-base-missing when …" (the shim pushes a racing commit before letting the fetch through, and the fixture checks that origin really moved). Both pass and assert the terminal `reason`.                                                                                                                                                         |

**Owner decision "refusal reasons are fixed phrases" — no weakening.** `runner-pipeline.test.ts:726-731` replaces `toBe('outside.txt is outside the item scope')` with `toBe('a changed path is outside the item scope')`, which is still an exact match. It also adds `expect(result.reason).not.toContain('outside.txt')`. The assertion stays exact and gains a leak check, so this strengthens the test. The fix commit removes no other assertion lines: the `runner-import.test.ts` diff has no `-` lines.

**Owner decision "package.json and scripts/ are always refused".** Root `package.json` and `scripts/` are hard-refused (› "hard-refuses a change to package.json and a change under scripts/ even when scope is **"). Nested paths are not: `packages/a/package.json` and `tools/scripts/x.sh` under scope `**` → `{"ok":true}`. That root-only reading matches `specs/RP-619-ci-plan.md` (`<built>:package.json == <base>:package.json`). This review does not decide whether c25888 meant nested manifests too. That is the owner's call, so it is reported here and not as a blocker.

## Blocking findings

### N1. Unicode case-fold variants still bypass the hard-refused list (`runner/import.mjs:140-154`; header claim at `:42-47`)

Checklist item 3 (a failure path that ends in publish) and item 4 (the code contradicts its own header).

The header says a "case or trailing-dot variant that resolves to the same file on APFS/NTFS is refused identically to its canonical spelling". The folding is `normalize('NFC')` plus `toLowerCase()`, and that does not fold U+017F `ſ` to `s`. APFS does fold it. On this machine's APFS data volume, with a directory `.husky/` present, `readFileSync('.huſky/pre-commit')` returned the canonical file's content.

Probes through `verifyAttempt`, using real commits whose tree carries the exact variant name (written with `update-index --cacheinfo`), scope `**`, allow `[]`:

- `.huſky/pre-commit` → `{"ok":true}`
- `package.jſon` → `{"ok":true}`
- `ſcripts/build.mjs` → `{"ok":true}`
- `.rig-ſession-run/j.json` → `{"ok":true}`
- `.claude/hookſ/dod-checks.json` → `{"ok":true}` (it also passes the rulebook gate; see N2)

**Landing, demonstrated.** I made a base with no `.husky/`, which is normal for a generated rig because none ships one, and a session commit that adds `.huſky/pre-commit`. `verifyAttempt` returned `ok`. In a fresh clone on this Mac, `cat .husky/pre-commit` printed the session's content.

**Preconditions.**

- The scope must match the variant: `**` does, and `src/**` refuses it as `diff-out-of-scope`.
- Where the base already tracks the canonical file, my probes left that file intact. Checking out on top of base aborted with "untracked working tree files would be overwritten".
- The pipeline's own DoD read uses `git show <base>:…`, so it is unaffected.

The exposure is the operator's macOS checkout of the published branch. That is the platform the runner supports.

**Not a bypass.** The Kelvin sign U+212A is folded by `toLowerCase` (`.husKy` → `.husky`). The zero-width joiners U+200C/U+200D and U+FEFF did not resolve to `.husky` on this volume.

### N2. The same folding weakness bypasses the rulebook allow gate (`runner/import.mjs:379`, via `canonicalRulebookPath` in `unattended-flag.mjs`)

Checklist item 3 (a failure path that ends in publish). It also contradicts design §2.4: "compared after case-folding and NFC … Rulebook paths must also be inside the unattended `allow` set".

`verifyAttempt` decides whether a path is a rulebook path with `canonicalRulebookPath`, which also folds with `toLowerCase` only. Probes under scope `**` with an **empty** `allowRulebook`:

- `.claude/hookſ/x.mjs` → `{"ok":true}`
- `.claude/ſettings.json` → `{"ok":true}`
- `.claude/ſkills/x/SKILL.md` → `{"ok":true}`
- `.claude/hookſ/dod-checks.json` → `{"ok":true}`

**Landing, demonstrated.** I built the commit with plumbing, so the tree really holds `.claude/hook\305\277/planted.mjs` and `.claude/\305\277kills/x/SKILL.md` per `ls-tree`. The base tracks `.claude/hooks/guard.mjs` and `.claude/skills/a/SKILL.md`. `verifyAttempt` returned `ok`. A fresh `git clone -b pub` on this Mac then gave:

- `.claude/hooks/planted.mjs` = `SESSION`;
- `.claude/skills/x/SKILL.md` = `SESSION`;
- `ls .claude/hooks` → `guard.mjs planted.mjs`.

So an unattended session can publish a new hook module or skill that a macOS checkout places in the real rulebook directories, with no allow entry.

**Scope of this finding.** It is reported at its point of use in this diff, `import.mjs:379`. The folding itself lives in `canonicalRulebookPath`, which the live `guard-rulebook` hook also uses. That part predates this iteration and is outside its diff, but the owner should know that the same spelling bypasses it.

### N3. Credential shapes past 2 MiB are silently not swept (`runner/import.mjs:437`; header claim at `:77-81`)

Checklist item 3 (part of the input is silently dropped, ending in publish; `invariants.md`: "when a bound is hit, fail **closed** … never silently drop part of it") and item 4 (the header contradicts the behaviour).

The B3 fix makes the whole blob readable. However, `findSecretValues(blob)` is called with its default `limit`, `DEFAULT_SCAN_LIMIT` = 2 MiB (`lib/secrets.mjs:430`), and it slices the input to that limit before scanning (`:494-497`) without reporting anything. The new header at `:77-81` says a blob is "never truncated and swept short".

Probe through `verifyAttempt`, scope `src/**`, `tokenValues: ['unrelated-token']`, with a `ghp_` credential shape after padding:

- 1,500,<n> bytes of padding → `secret-in-diff`;
- 2,097,<n> bytes of padding → `{"ok":true}`.

**What is unaffected.** The literal `tokenValues` sweep uses `blob.includes` on the full blob, so the P2 token, which the design calls the hard gate, is still caught: 3,000,<n> bytes of padding plus the literal → `secret-in-diff`. The gap is the credential-shape arm only. This review does not choose the remedy, for example refusing above the cap or scanning in windows.

## Advisory findings

1. **Stale present-tense comments in `test/template/runner-import.test.ts`.** These comments still describe the pre-fix defects as current behaviour:
   - `:112` ("the four hard-refused paths"; there are now six);
   - `:673` ("fetches … with a PLAIN `git fetch`");
   - `:1414` ("runs `git diff --raw` WITHOUT `-z`");
   - `:1533` ("compares the raw spelling, case-sensitively");
   - `:1633` ("the surrounding `catch { continue; }`");
   - `:1771` ("embeds `error.message`");
   - `:1924` ("Today the rulebook branch `continue`s").

   Several test titles, which the header cites, also end in "(…, no -z)".

2. **Ambiguous header at `import.mjs:55-57`.** It says "a blob or path name carrying a `secrets.mjs` credential shape or a swept `tokenValues` entry". The code sweeps path names for `tokenValues` only (`:406-410`). Probe: `src/ghp_….txt` under scope `**` → `{"ok":true}`. The code matches design §2.4, which sweeps blobs. Only the wording invites the wider reading.
3. **`copyBundleOut`'s refusal reason is not a fixed phrase.** At `:174` it still interpolates `src` and `error.code`/`error.message`, and `pipeline.mjs:200` forwards it as the attempt `reason`. `src` is runner-chosen, so the leak risk is low. Whether c25888's fixed-phrase rule covers it is the owner's call.
4. **`cat-file -p` per blob instead of design §2.4's `cat-file --batch`.**
   - The behaviour is equivalent and fails closed, but it costs one process per blob.
   - `maxBuffer` comes from the declared size, so a highly compressible blob that fits under the bundle's byte bound can still force a large allocation. A V8 string-length overflow throws and is refused; a large allocation below that limit is not bounded.
5. **`parseRawDiffZ` (`:304`)** silently drops an unpaired trailing token. This is unreachable under `--no-renames`.
6. **Round-1 advisories 1–10 still apply unchanged.** Every file they concern is either outside the fix diff or untouched in the relevant lines.

## Checklist items not previously reported, checked over the full iteration

- **Boundaries (item 1).** Runner modules import only core modules (`git-env`, `lib/secrets`, `lib/dod-checks`, `unattended-flag`) and runner siblings. No core module imports the runner. The `.claude/rules/` files declare no other architecture boundary.
- **Autonomy (item 5).** `package.json` and the lockfile are unchanged, so there is no new dependency. The one new export, `stripTrailingDotsAndSpaces` from `unattended-flag.mjs`, is an internal script module rather than the CLI's public API. `unattended-flag.test.ts` passes.
- **Independent oracle (item 7).** The fix tests use literal paths, git's own `fsck --strict` and `cat-file` as fixture oracles, and `ls-tree` to confirm the spellings. None of them derives its expectation from `verifyAttempt`/`importBundle`.
- **Test edits in the iteration.** `git-env.test.ts` adds files to the explicit-env check, which strengthens it. `scan-exclusions.test.ts` classifies `runner-mirror.test.ts`. `layers-split.test.ts` extends the pinned list. None of them weakens anything.

## Evidence

- I read `git diff a7d35de6..aee217b5` in full (production code, docs and tests). The synced copies match their templates (only `FLAG_BASENAME` differs, by token substitution).
- `vitest run` at head:
  - runner-import, -pipeline, -scope, -mirror, -recovery, -isolation and layers-split: 7 files, 111 tests passed;
  - the two new runner-cli tests: passed;
  - evidence-pointers and dogfood: passed;
  - unattended-flag, duplicate-work, git-env and scan-exclusions: 4 files, 219 tests passed.
- The full suite at commit `aee217b5` is recorded in `rp619-rb-commit.log`: 289 files and 7981 tests passed, 105 skipped.
- Every quoted test title in `import.mjs`'s header exists in `runner-import.test.ts` (20 of 20 resolved by a whitespace-normalised search).
- Probes ran in a `mktemp -d` scratch directory with real git repos against the template modules. A second `mktemp -d` was used for the plumbing-built landing proof after the first attempt proved invalid (a working-tree write folded the name before git saw it). Both directories were deleted by exact path, and the worktree's `git status` is clean.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 140,
      "id": "runner/import.mjs|hard-refused-case|isHardRefusedPath compares case-sensitively",
      "rule": "checklist item 3 — failure path ending in publish; item 4 — header :42-47 claims APFS case variants are refused",
      "note": "Residual of round-1 B2. foldHardRefusedCandidate uses NFC + toLowerCase, which does not fold U+017F (ſ) to s, but APFS does (here, .huſky opened the real .husky). Probed under scope ** with allow []: .huſky/pre-commit, package.jſon, ſcripts/build.mjs, .rig-ſession-run/j.json and .claude/hookſ/dod-checks.json all return ok:true. Landing demonstrated: on a base with no .husky/, a fresh macOS clone of the accepted head reads .husky/pre-commit as the session's content. Synced twin: .claude/scripts/runner/import.mjs."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 379,
      "id": "runner/import.mjs|rulebook-unicode-fold|canonicalRulebookPath misses U+017F so .claude/hookſ/ passes with empty allow",
      "rule": "checklist item 3 — failure path ending in publish; design §2.4: rulebook paths compared after case-folding must be in the allow set",
      "note": "Probed under scope ** with an empty allowRulebook: .claude/hookſ/x.mjs, .claude/ſettings.json, .claude/ſkills/x/SKILL.md and .claude/hookſ/dod-checks.json all return ok:true. Landing demonstrated with a plumbing-built head (ls-tree shows the variant names): a fresh clone on macOS puts SESSION content at .claude/hooks/planted.mjs and .claude/skills/x/SKILL.md. The fold lives in canonicalRulebookPath (unattended-flag.mjs), which the live guard-rulebook hook shares; that part predates this iteration."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 437,
      "id": "runner/import.mjs|secret-shape-cap|findSecretValues default 2 MiB limit sweeps large blobs short",
      "rule": "checklist item 3 — silently drops part of the input (invariants.md bound rule), ending in publish; item 4 — header :77-81 says never truncated and swept short",
      "note": "The B3 fix makes the whole blob readable, but findSecretValues(blob) scans only the first DEFAULT_SCAN_LIMIT (2 MiB) and reports nothing about the rest. Probed: a ghp_ shape after 1,500,<n> bytes gives secret-in-diff; after 2,097,<n> bytes it gives ok:true. The literal tokenValues sweep (blob.includes) still covers the full blob (a 3,000,000-byte probe was refused); the credential-shape arm does not."
    }
  ],
  "advisories": [
    "runner-import.test.ts:112,673,1414,1533,1633,1771,1924: comments still describe the pre-fix defects in the present tense (four hard-refused paths, plain fetch, no -z, case-sensitive, catch-continue, error.message, continue)",
    "import.mjs:55-57: the header reads as if credential shapes in path names are refused; path names are swept for tokenValues only (src/ghp_….txt returns ok)",
    "import.mjs:174 / pipeline.mjs:200: the copyBundleOut refusal reason interpolates src and the error code, so it is not a fixed phrase (src is runner-chosen; the owner decides whether c25888 covers it)",
    "import.mjs:426: cat-file -p per blob instead of the design's --batch; the allocation is sized from the declared size, so a highly compressible blob can force a large read",
    "import.mjs:304: parseRawDiffZ silently drops an unpaired trailing token (unreachable under --no-renames)",
    "nested packages/*/package.json and tools/scripts/ are not hard-refused; root-only matches the ci-plan reading; whether c25888 meant nested paths is the owner's call",
    "round-1 advisories 1-10 still apply unchanged"
  ],
  "evidence": [
    "diffed a7d35de6..aee217b5 in full; re-read 47e1b056..aee217b5 for new classes; synced copies differ from templates only by __PROJECT_NAME__ substitution",
    "queue item supplied: plan RP-619-impl-slices.md, design note v8d, owner decisions c25888 as relayed in the brief (text not on disk)",
    "B1, B3, B4, B6, B7, B8 resolved, B5 resolved and mutation-proved under git 2.47.1 and 2.50.1; B2 partly resolved (ASCII case and trailing dot fixed, Unicode fold open: N1)",
    "vitest at head: 7 runner/layers files (111 tests), 2 new runner-cli R6 tests, evidence-pointers + dogfood, unattended-flag/duplicate-work/git-env/scan-exclusions (219 tests): all passed",
    "rp619-rb-commit.log: full suite at aee217b5, 289 files and 7981 tests passed, 105 skipped",
    "probes with real git repos against the template modules; the APFS fold of U+017F was confirmed on this volume; scratch dirs deleted by exact path; worktree status clean"
  ],
  "headSha": "aee217b5526b73935e2074872bb6dd0496001366"
}
```
