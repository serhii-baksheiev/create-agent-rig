# security-scanner, round 2: RP-619 local iteration (feat/RP-619a-runner-loop)

**Head reviewed:** `aee217b5526b73935e2074872bb6dd0496001366`
**Worktree:** `<home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a`
**Scope of the review:**

- the fix diff `a7d35de6..aee217b5`;
- a re-scan of the whole iteration `47e1b056..aee217b5` for blocker classes not reported in round 1.

**Sync check.** `cmp` shows that `.claude/scripts/runner/{import,mirror}.mjs` are byte-identical to their
`templates/agent-os/universal/` sources. `unattended-flag.mjs` differs only in the `__PROJECT_NAME__`
substitution at line 91. Line numbers below cite the template copy.

**Verdict: HOLD.**

- All nine round-1 blockers are closed.
- One new blocker class is open, with two instances: the hard-refused/rulebook folding is weaker than the
  case folding that default APFS really performs.
- One previously unreported claim-without-behaviour is open: a credential shape in a _path name_ is not swept.

## Round-1 blockers: all closed (re-probed against the real module)

| Round-1 id                                           | Probe at aee217b5                                                                                                                                                                                  | Result                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| quoted diff path bypasses HARD_REFUSED_PATHS (no -z) | `.github/workflows/é.yml`, `.husky/é`, `.github/a<TAB>b`, `.github/a<LF>b`, scope `**`                                                                                                             | `hard-refused-path` for each                                                                         |
| quoted diff path bypasses rulebook gate (no -z)      | `.claude/hooks/é.mjs`, scope `**`, no allow                                                                                                                                                        | `a rulebook path has no covering allow entry`                                                        |
| hard-refused paths compared by raw spelling          | `.Husky/pre-push`; `.Claude/hooks/dod-checks.json` and `.claude/hooks./dod-checks.json` (allow exact); `.claude/hooks/dod-checks.json. ` (allow `.claude/hooks/`); `PACKAGE.JSON`; `Scripts./x.sh` | `hard-refused-path` for each                                                                         |
| secret sweep skips unreadable/oversize blobs         | 1.1 MB blob ending in the swept token                                                                                                                                                              | `a changed blob carries a swept secret value`                                                        |
| importBundle reason embeds error.message             | bundle header naming `refs/heads/tok-<synthetic>` (absent sha) plus a corrupt pack                                                                                                                 | `importing the bundle into the mirror failed`; nothing written to the probe's stderr (`stdio` piped) |
| hard-refused reason echoes path                      | `.github/tok-ABCDEF123456`                                                                                                                                                                         | fixed phrase                                                                                         |
| symlink/gitlink reason echoes path                   | mode 120000 `tok-ABCDEF123456`                                                                                                                                                                     | fixed phrase                                                                                         |
| rulebook reason echoes canonical path                | `.claude/rules/tok-ABCDEF123456.md`                                                                                                                                                                | fixed phrase                                                                                         |
| out-of-scope reason echoes path                      | `tok-ABCDEF123456.txt`, scope `src/**`                                                                                                                                                             | `a changed path is outside the item scope`                                                           |

**Other fix-diff behaviour checked:**

- **Rulebook fall-through to scope.** `.claude/rules/a.md` with allow `.claude/rules/` is refused under
  scope `src/**` and accepted under `**`. This is correct.
- **`bundle verify` and fsck.** `bundle verify` and `-c fetch.fsckObjects=true` are now present, so round-1
  advisory 1 is resolved.
- **Exported `stripTrailingDotsAndSpaces`.** Its behaviour is unchanged; only the export was added.
- **Tests.** `vitest run test/template/runner-import.test.ts runner-pipeline.test.ts runner-cli.test.ts`
  passed all 71 tests.

## Blockers

### N1. The fold is weaker than default APFS: U+017F `ſ` bypasses the hard-refused list (HIGH)

**Location.** `templates/agent-os/universal/.claude/scripts/runner/import.mjs:140-145`.
`foldHardRefusedCandidate` folds with `String.prototype.toLowerCase()`. That is not Unicode case folding:
`'ſ'.toLowerCase() === 'ſ'`, while default case-insensitive APFS resolves `ſ` (LATIN SMALL LETTER LONG S)
to `s`.

**Filesystem evidence.** I probed with `existsSync` on this host, which runs APFS:

| Name              | Existing directory | Resolves to it? |
| ----------------- | ------------------ | --------------- |
| `ſcripts`         | `scripts`          | yes             |
| `.huſky`          | `.husky`           | yes             |
| `.gıthub`         | `.github`          | no              |
| `scr<U+200B>ipts` | `scripts`          | no              |

**Reproduced with `verifyAttempt` and real git, scope `**`, no allow entry.** Each of these returned
`{ok:true}`:

- `.huſky/pre-push`
- `ſcripts/x.sh`
- `package.jſon`
- `.rig-ſession-run/x`
- `.claude/hookſ/dod-checks.json`

**Precondition, as in round 1:** the scope must match the variant.

- `**` and `.hu*/**` match it and accept it.
- `src/**` refuses it.

**End to end with real git on APFS:**

- **Checking out an existing branch.** A branch adding `.huſky/pre-push` and `.claude/hookſ/dod-checks.json`
  wrote `.husky/pre-push` (`echo PWNED`) and `.claude/hooks/dod-checks.json`.
- **A fresh `git clone`.** A branch adding `package.jſon` and `ſcripts/prepare.sh` produced a working tree
  where `package.json` = `{"scripts":{"postinstall":"echo PWNED"}}` and `scripts/prepare.sh` = `echo PWNED`.
  git only printed a "paths have collided" warning.

**Attack.** A session commits `.huſky/pre-push` or `package.jſon`. `verifyAttempt` passes, and the runner
pushes `runner/<item>-<token>` to origin. When a reviewer checks it out on a Mac:

- husky runs the hook on their next push, or
- `pnpm install` runs the planted `postinstall`, or
- `gate-stop-dod` executes the planted `dod-checks.json` in their session.

This is exactly what the owner decision (package.json and scripts/ always refused) and the hard list are
meant to prevent.

**The header claim is contradicted.** Lines 45-46 say "a case or trailing-dot variant that resolves to the
same file on APFS/NTFS is refused identically to its canonical spelling".

**Untested members of the same class** (Windows was not available on this host, so none was reproduced):

- NTFS's upcase table. It probably maps `ſ`→`S` and `ı`→`I`.
- 8.3 short names (`HUSKY~1`).
- HFS+ ignorable code points.

**Smallest fix.** Fold with `component.toUpperCase().toLowerCase()` instead of `toLowerCase()`.

- **Checked here:** it maps `ſcripts`→`scripts`, `.huſky`→`.husky`, `package.jſon`→`package.json`,
  `.gıthub`→`.github`, and Kelvin-sign `K`→`k`.
- **Why it is safe:** any over-folding only refuses more, so it fails closed.
- **Tests:** add a Red test for `.huſky/pre-push`, `ſcripts/x`, `package.jſon` and
  `.claude/hookſ/dod-checks.json` under scope `**`.

### N2. The same fold weakness in the rulebook gate lets an unallowed rulebook edit through (HIGH)

**Location.** `import.mjs:379` calls `canonicalRulebookPath`, whose per-component fold is `toLowerCase()`
at `unattended-flag.mjs:234`.

**Reproduced with `verifyAttempt`, scope `**`, no allow entry.** Each of these returned `{ok:true}`. On
APFS, each lands in the protected file or directory:

- `.claude/hookſ/dod-checks.json`
- `.claude/ſettings.json`
- `AGENTſ.md`
- `.claude/ruleſ/x.md`
- `.claude/ſcripts/x.mjs`
- `.claude/ſkills/x`

**Attack.** A session writes `.claude/ſettings.json` or `.claude/hookſ/<hook>.mjs`. The runner publishes it.
On a reviewer's Mac checkout it becomes `.claude/settings.json` or a hook, which rewires or replaces the
guards the reviewer's next session runs under.

**Smallest fix.** Apply the same `toUpperCase().toLowerCase()` fold in `canonicalRulebookPath`
(`unattended-flag.mjs:234`), and in the `FOLDED_RULEBOOK_PREFIXES`/segment construction for symmetry.

- **Systemic note:** `guard-rulebook.mjs` shares this function, so the live-edit guard has the same gap
  outside this diff. The fix closes both.
- **Tests:** add a Red test with `.claude/ſettings.json` and no allow entry.

### N3. A credential shape in a path name is not swept, contrary to the header (MEDIUM)

**Location.** `import.mjs:405-410`. The path-name loop checks only the `tokenValues` variants.
`findSecretValues` runs only over blob content (line 437).

**The header claim is contradicted.** Lines 55-56 say "a blob or path name carrying a `secrets.mjs`
credential shape or a swept `tokenValues` entry" is refused.

**Probe.** A file named `notes-<a github-pat-shaped value, assembled at runtime>.txt` returned `{ok:true}`
under scope `**`. The same value in blob content is refused.

**Attack.** A session that read a credential other than the swept runner token wants to get it out. It
cannot put it in a file body, because the shape sweep catches that. It puts it in a file name instead, and
the name is published on the `runner/*` branch at origin.

**Smallest fix.** In the loop at 405-410, also refuse when `findSecretValues(entry.path).length > 0`, with a
fixed phrase. Add a Red test using a runtime-assembled shape in a path name.

## Advisories (non-blocking)

1. **Nested `package.json` and `scripts/` are not hard-refused.** `HARD_REFUSED_PATHS` is root-anchored, so
   `packages/a/package.json` (with a `postinstall`) and `tools/scripts/x` pass when they are in scope. In a
   pnpm workspace, a nested `package.json` lifecycle script runs on install just like the root one. Confirm
   with the owner that "package.json and scripts/ always refused" means the root only.
2. **Blob reads are sized from the blob's own declared size, with no cap.** `cat-file -s` (lines 416-430)
   sets `maxBuffer` from the blob's own declared size.
   - The bundle bound limits compressed bytes, so a highly compressible blob (about 1000:1 for zeros)
     inflates to gigabytes inside the host runner process.
   - Above the V8 string limit the throw is caught and refused, so it fails closed. Below that limit it
     costs host memory, plus a `findSecretValues` regex pass over hundreds of MB.
   - Suggested change: cap the declared size (for example, refuse above a fixed bound) instead of trusting it.
3. **A bundle with a garbage pack lands a quarantine ref when its ref sha is `base` itself.** Probe: a
   header naming `<base> refs/heads/x` with a garbage pack returned the base sha and created
   `refs/quarantine/<token>/head`. The fetch never needs the pack, because the object already exists.
   `verifyAttempt` then refuses `no-change`, so nothing is published. Still, `importBundle` could refuse
   `ref.sha === base` up front.
4. **`fetch.fsckObjects` on a bundle fetch is evidenced only on git 2.47.1.** That is the version here, and
   the "duplicate tree entries" test passes on it. I did not verify whether older git versions apply fsck
   to a fetch from a bundle file. If the runner declares a minimum git version, pin it.
5. **`parseRawDiffZ` silently drops an odd trailing token** (lines 304-308). It cannot happen with
   well-formed `-z --no-renames` output. A fail-closed refusal on an odd token count would be more
   defensive.
6. **Round-1 advisories 2-8 are carried forward unchanged**, because the fix diff did not touch those files:
   - the `copyBundleOut` read-to-EOF bound;
   - `archiveAttempt` proving only the copy;
   - `cloneAt` reusing `dest` and not neutralising hooksPath/fsmonitor;
   - the push and `ls-remote` lacking the `core.hooksPath`/`fsmonitor` flags, the name-based push and the
     uncaught `ls-remote` throw;
   - the `networkInspect({container})` mismatch;
   - mount-source comma escaping;
   - the `**/**` globstar marker.

**Stated limits, not reported:**

- the real container runtime and the probe shell logic are not exercised;
- there is no container cleanup;
- `runner.mjs` is not yet wired to `afterSession`. Its `message`/`tokenValues` sources are callers that do
  not exist yet.

## Evidence

- **Secret sweep.** `node scripts/validate-no-secrets.mjs` at aee217b5 printed `clean — 1199 tracked file(s)
scanned, no credential found`. A shape grep (gh*_/github_pat_/sk-ant-/AKIA/xox/PEM/JWT) over the added
  lines of `runner-import.test.ts` and `runner-cli.test.ts` found no hits.
- **Probes.**
  - The probes were three scratch scripts that called the real `verifyAttempt`/`importBundle`/`compileScope`
    against real git repos, each in one `mktemp -d` dir deleted by exact path.
  - The APFS folding probe and the two git checkout/clone collision probes each ran in a `mktemp -d` dir
    deleted by exact path.
  - No real credentials were used. The PAT-shaped value was assembled at runtime.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 144,
      "id": "runner/import.mjs|broken-authorization|hard-refused fold uses toLowerCase, misses APFS long-s folding",
      "rule": "broken authorization",
      "note": "foldHardRefusedCandidate uses toLowerCase(); 'ſ'.toLowerCase() is 'ſ' but APFS resolves ſ to s. verifyAttempt gives ok:true under scope ** for .huſky/pre-push, ſcripts/x.sh, package.jſon, .rig-ſession-run/x and .claude/hookſ/dod-checks.json. Real git checkout/clone on APFS wrote .husky/pre-push, package.json (postinstall) and scripts/prepare.sh from them. This contradicts header lines 45-46. Fix: fold with toUpperCase().toLowerCase()."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 379,
      "id": "runner/import.mjs|broken-authorization|rulebook gate canonicalRulebookPath misses APFS long-s folding",
      "rule": "broken authorization",
      "note": "canonicalRulebookPath folds with toLowerCase() (unattended-flag.mjs:234), so .claude/ſettings.json, AGENTſ.md, .claude/ruleſ/x.md, .claude/ſcripts/x.mjs, .claude/ſkills/x and .claude/hookſ/x pass with no allow entry under scope ** (probe: ok:true), and on APFS they land in the protected rulebook paths. Fix the shared fold in unattended-flag.mjs:234 (guard-rulebook shares it)."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 407,
      "id": "runner/import.mjs|secrets-in-the-tree|path name credential shape not swept despite header",
      "rule": "secrets in the tree",
      "note": "The path-name loop checks only tokenValues variants. The header (lines 55-56) claims a path name carrying a secrets.mjs credential shape is refused, but a file named notes-<runtime-assembled github-pat shape>.txt gives ok:true, so the credential is published in the branch's path name. Fix: also refuse when findSecretValues(entry.path) is non-empty, with a fixed phrase."
    }
  ],
  "advisories": [
    "HARD_REFUSED_PATHS is root-anchored: nested packages/a/package.json (postinstall) and tools/scripts/x pass when in scope; confirm the owner decision means root only",
    "blob maxBuffer is sized from the session-controlled cat-file -s size with no cap; a compression-bomb blob inflates to GBs in the host process (fails closed only past the V8 string limit); cap the declared size",
    "importBundle with ref sha == base and a garbage pack lands refs/quarantine/<token>/head (the object is already present, so the pack is never read); verifyAttempt then refuses no-change, but refusing ref.sha === base up front is cleaner",
    "fetch.fsckObjects on a bundle fetch is evidenced only on git 2.47.1; older-git behaviour unverified; pin a minimum git version if the runner declares one",
    "parseRawDiffZ silently drops an odd trailing token; fail closed instead",
    "HFS+ ignorable code points (U+200B/U+200C) and NTFS 8.3 short names are untested members of the fold class (APFS treats the zero-width variants as distinct, per the probe)",
    "round-1 advisories 2-8 carried forward unchanged (copyBundleOut EOF read, archiveAttempt copy-only proof, cloneAt dest reuse/hooksPath, push/ls-remote flags and throw, networkInspect arg, mount comma escaping, ** globstar marker); round-1 advisory 1 (fsck/bundle verify) resolved"
  ],
  "evidence": [
    "git rev-parse HEAD = aee217b5526b73935e2074872bb6dd0496001366",
    "cmp: runner import/mirror .claude copies identical to templates; unattended-flag differs only in the __PROJECT_NAME__ token",
    "vitest runner-import/pipeline/cli: 71 passed",
    "re-probe of all 9 round-1 blockers: each now refused with a fixed phrase; corrupt-pack importBundle reason fixed, stderr empty",
    "APFS existsSync probe: ſcripts and .huſky resolve to scripts/.husky; .gıthub and zero-width variants are distinct",
    "verifyAttempt probe: .huſky/pre-push, ſcripts/x.sh, package.jſon, .rig-ſession-run/x, .claude/hookſ/dod-checks.json, .claude/ſettings.json, AGENTſ.md give ok:true under scope **; src/** refuses",
    "git checkout/clone on APFS of long-s paths wrote .husky/pre-push, .claude/hooks/dod-checks.json, package.json postinstall and scripts/prepare.sh",
    "candidate fold toUpperCase().toLowerCase() maps ſcripts->scripts, .huſky->.husky, package.jſon->package.json",
    "path name with a runtime-assembled github-pat shape gives ok:true",
    "node scripts/validate-no-secrets.mjs: clean, 1199 tracked files; shape grep over added test lines: no hits"
  ],
  "headSha": "aee217b5526b73935e2074872bb6dd0496001366"
}
```
