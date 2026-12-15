# security-scanner, round 3: RP-619 local iteration (feat/RP-619a-runner-loop)

**Head reviewed:** `dd550aaffb150b5443ac75edc334a40341625e3d`
**Worktree:** `<home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a`
**Scope:** the fix diff `aee217b5..dd550aaf` (commits ebc1208a and dd550aaf), in `runner/import.mjs` and
`test/template/runner-import.test.ts`.

**Sync check.** `cmp` shows `.claude/scripts/runner/import.mjs` is byte-identical to its template. Line
numbers below cite the template copy, `templates/agent-os/universal/.claude/scripts/runner/import.mjs`.

**Verdict: HOLD.**

- All three round-2 blockers are closed, and I re-probed each one.
- One blocker is newly found. It is not from this fix diff; it has been present since `c3bb5fbb`. The blob
  loop decides "deleted entry" by matching an **abbreviated** object id against `/^0+$/`. A real blob whose
  abbreviated id is all zeros therefore skips the size bound and both secret sweeps. I reproduced it with a
  mined blob.

## Round-2 blockers, re-probed at dd550aaf

I called the real `verifyAttempt` against real bare-git fixtures built with plumbing (`update-index
--index-info`), so the tree held the exact byte sequence of each path.

| Round-2 id                           | Probe (scope `**`, allow `[]` unless noted)                                                                                                                                                                | Result                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| hard-refused fold misses ſ           | `.huſky/pre-push`, `ſcripts/x.sh`, `package.jſon`, `.rig-ſession-run/x`, `.claude/hookſ/dod-checks.json`                                                                                                   | `path-not-portable` for each                                                                                                                         |
| rulebook fold misses ſ               | `.claude/ſettings.json`, `AGENTſ.md`, `.claude/ruleſ/x.md`, `.claude/ſcripts/x.mjs`, `.claude/ſkills/x/SKILL.md`; and `.claude/rules/xſ.md` with allow `['.claude/rules/']`                                | `path-not-portable` for each                                                                                                                         |
| (same class, other spellings)        | Kelvin sign `.husKy/`; `.gitıhub/` (dotless i); ZWJ `scr‍ipts/`; `HUSKY~1/`; `package.json::$DATA`; `.husky\pre-push`; NBSP, space, trailing LF, NFC `é`, NFD `é`, fullwidth `ａ` under `src/`             | all refused (`hard-refused-path` or `path-not-portable`)                                                                                             |
| (ASCII remains covered by the fold)  | `.HUSKY/`, `.husky./`, `package.json ` (trailing space), `.CODEX/config.toml`, `.Agents/skills/…`, `claude.md`                                                                                             | refused (`hard-refused-path` / rulebook)                                                                                                             |
| path-name credential shape not swept | github-pat (`ghp_`, `github_pat_`), cloud-access-key, anthropic, slack, gitlab, npm and atlassian shapes, each assembled at runtime and placed as a filename infix, a directory component and a whole leaf | `secret-in-diff` with "a changed path name carries a recognised credential shape" for every one; the value never appears in `JSON.stringify(result)` |
| findSecretValues 2 MiB cap           | `limit: blob.length` at line 528. A shape on the last line of an exactly 1 MiB blob gives `secret-in-diff`; 1 MiB gives `ok`; 1 MiB + 1 gives `blob-too-large`                                             | closed                                                                                                                                               |

The controls behave correctly: `src/ok.txt` gives `ok`, and `.claude/rules/x.md` with its allow entry gives `ok`.
`/^[A-Za-z0-9._-]+$/.test('a\n')` is `false`, because JS `$` does not match before a trailing LF.

**Ordering.** The checks run in this order: hard-refused (raw-path fold) → new symlink/gitlink → rulebook →
portable → scope → path-name secrets → per-blob size → blob read → blob secrets. Every path in the diff,
deletions included, reaches the portable check unless an earlier check has already refused it. A
non-portable path cannot reach the scope check or anything after it. Each refusal reason is a fixed phrase,
and none of the new reasons interpolates a path, size or content. I checked these modes:

- new `120000` (symlink), new `160000` (gitlink) and a `100644→120000` typechange (`T`) are each refused
  `a new symlink or gitlink is never in scope`;
- `100755` is accepted.

**Tests.** `vitest run test/template/runner-import.test.ts test/template/runner-pipeline.test.ts` passed
61 of 61. All seven test titles quoted in the new header text exist in the test file, one match each.

## Blockers

### B1. An abbreviated all-zero blob id bypasses the size bound and both secret sweeps (HIGH)

**Location.** `import.mjs:482`, `if (ZERO_SHA.test(entry.newSha)) continue;`, with `ZERO_SHA = /^0+$/` at
`:360` and the diff at `:416`.

**Cause.** `git diff --raw` without `--no-abbrev` prints **abbreviated** object ids.

- The probe's raw output for an added file is `:000000 100644 0000000 b07c078 A`, which shows 7-hex ids.
- The loop treats any `newSha` made only of zeros as "deleted, no blob" and `continue`s.
- A real blob whose unique abbreviation is all zeros, meaning its first 7 hex digits are `0`, matches the
  same test.
- The entry then skips `cat-file -s`, the `maxBlobBytes` check, `findSecretValues` and the `tokenValues`
  sweep.

**Reproduced.** I mined a blob whose content holds a runtime-assembled github-pat shape, the swept token
literal, and a nonce. It took about 2^28 SHA-1 tries, 198 s on 10 laptop cores, and gave id
`00000002efc5…`.

- Committed as `src/leak.txt` under scope `src/**` with `tokenValues: [<that token>]`.
- The raw diff line was `:000000 100644 00000000 0000000 A`.
- `verifyAttempt` returned `{"ok":true}`.
- The **same content with a different nonce** returned `secret-in-diff`, so the bypass depends on the id
  alone.

**Attack.** An unattended session wants to get out the runner token it was given, or any credential it
read.

1. Inside its container it mines a nonce so that the blob carrying the value has an all-zero abbreviated
   id.
2. `verifyAttempt` accepts the attempt.
3. The runner publishes the blob on `runner/<item>-<token>` at origin.

The same skip also defeats `blob-too-large`. A mined blob of any size is accepted unread, and that undoes
the bound this round added.

**Cost to the attacker.** It is 16^k SHA-1s, where k is git's auto-abbrev length for the mirror:

- 7 hex digits for a small generated rig, which is minutes on a laptop;
- 8 for this repository (`git rev-parse --short HEAD` has 8 characters; 38k packed objects), which is
  about an hour on a laptop and far less on a GPU.

This is work done offline, before submission, so nothing on the runner side bounds it.

**Smallest fix.**

- Read full ids by adding `--no-abbrev` (or `--full-index`) to the diff at `:416`.
- Decide "no blob" from the record's own fields: `entry.status === 'D'` / `entry.newMode === '000000'`.
  Do not pattern-match the id.

**Cheap Red test.** Set `core.abbrev=4` in the fixture mirror's config, mine a blob with a `0000` prefix
(about 65k tries, milliseconds), and expect `secret-in-diff`. Then mutate: with the fix reverted, the test
returns `ok`.

## Advisories (non-blocking)

1. **`maxBlobBytes` is not validated.** `NaN` and `Infinity` disable the bound (probe: a 1 MiB + 1 blob
   gives `ok`), and `null` and negative values refuse every non-empty blob. The only caller,
   `pipeline.mjs:209`, passes nothing, so the 1 MiB default applies. Refuse a non-finite or negative value
   at entry.
2. **The bound is per blob, not per attempt.**
   - **Per-entry cost (measured):** about 31 ms for each changed entry that points at a 1 MiB blob, and
     about 40 ms for a `password = "…"` line pattern.
   - **Same blob re-swept:** entries that share one blob are read and swept again for each path (100 paths
     → 3.1 s).
   - **Entry ceiling (estimated, not measured):** the entry count is capped only by Node's default 1 MiB
     `maxBuffer` on the `git diff` call at `:416`. Overflowing it throws, and the throw is refused as
     `history-not-linear` ("could not diff base and head"). At about <n> bytes plus the path per raw
     record, that allows roughly 25k entries.
   - **Worst case (estimated):** about 13–17 min of synchronous host-side work, from a tiny bundle of one
     compressible blob and one tree.
   - It is bounded and fails closed, but neither the header nor a test states it. Suggested change:
     sweep each distinct `newSha` once, and add a per-attempt total-bytes or entry budget.
3. **`\b`-anchored shapes are missed after `_`.** A `_`-prefixed `AKIA…` value is missed in a path name
   and also in blob content, because the `\b` anchors in `lib/secrets.mjs` need a word boundary. This is
   the library's stated shape limit, outside this diff.
4. **Legitimate non-portable paths are refused.** Deleting or modifying a file that already exists in the
   base under a non-portable name (non-ASCII, a space) is refused `path-not-portable`. This affects
   availability only, but repositories with such names cannot use the runner. Say so in the header, or
   exempt deletions.
5. **Two test comments contradict the implemented order.**
   - `runner-import.test.ts:1645` says "refuses any non-ASCII-portable component before either gate runs".
   - `runner-import.test.ts:1724-1725` says "before any other path check".
   - In fact the portable check runs after the hard-refused and rulebook checks, which is what the
     production header says.
6. **Round-2 advisories carried forward.** These are untouched by this diff:
   - the `importBundle` `ref.sha === base` quarantine ref;
   - fsck evidence on git 2.47.1 only;
   - `parseRawDiffZ` dropping an odd trailing token;
   - round-1 advisories 2–8.

   Known and recorded, not re-reported: the shared fold in `unattended-flag.mjs` / `guard-rulebook`, and
   the nested `package.json`/lockfile/config refusal (decision c25895, slice S10).

## Evidence

- `git rev-parse HEAD` = `dd550aaffb150b5443ac75edc334a40341625e3d`. I read `git diff aee217b5..dd550aaf`
  in full for `import.mjs` and the changed tests.
- **Probes.** I wrote scratch scripts that import the template `import.mjs` and `scope.mjs` and run them
  against real bare repos built with plumbing. Everything ran in one `mktemp -d` directory, which I deleted
  by exact path. No real credentials were used; every shape was assembled at runtime. The mined blob held
  only a synthetic shape and a synthetic token.
- **Worktree state.** `git status` in `rel180-rp619a` shows uncommitted edits to `runner-cli`,
  `runner-config` and `runner-selection` tests, plus an untracked `runner-state-dir.test.ts`. They are not
  mine; they were present when I checked, and another session owns the worktree. I made no edits.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 482,
      "id": "runner/import.mjs|secrets-in-the-tree|ZERO_SHA test on abbreviated diff --raw id skips size bound and secret sweep",
      "rule": "secrets in the tree",
      "note": "git diff --raw at :416 prints abbreviated ids (7-8 hex) because it lacks --no-abbrev. ZERO_SHA=/^0+$/ at :482 then treats a real blob whose abbreviation is all zeros as a deletion and skips cat-file -s, maxBlobBytes, findSecretValues and the tokenValues sweep. Reproduced: a blob mined in 198 s on 10 cores to id 00000002efc5..., carrying a runtime-assembled github-pat shape and the swept token, returned ok:true under scope src/**; the same content with another nonce returned secret-in-diff. A session can mine this offline and publish any credential or oversize blob. Fix: --no-abbrev (or --full-index) on the diff, and decide deletion by status D / newMode 000000. Red test: core.abbrev=4 in the fixture mirror plus a 0000-prefixed mined blob."
    }
  ],
  "advisories": [
    "maxBlobBytes is unvalidated: NaN/Infinity disable the bound (1 MiB+1 blob -> ok), null/negative refuse all; the only caller (pipeline.mjs:209) passes none; refuse non-finite or negative at entry",
    "the bound is per blob, not per attempt: about 31-40 ms per 1 MiB entry (measured), duplicate blobs re-swept per path (measured), and an estimated ~25k-entry ceiling set only by the 1 MiB default maxBuffer on git diff (overflow refuses history-not-linear), so an estimated ~13-17 min of host work from a tiny bundle; dedupe by newSha and add a per-attempt budget",
    "\\b-anchored shapes (AKIA) are missed after '_' in path names and blobs alike; a lib/secrets.mjs limit outside this diff",
    "deleting or modifying an existing non-portable base path is refused path-not-portable; state it or exempt deletions",
    "runner-import.test.ts:1645 and :1724-1725 comments say the portable check runs before any other path check; it runs after hard-refused and rulebook",
    "round-2 advisories (ref.sha===base quarantine ref, fsck evidence on git 2.47.1 only, parseRawDiffZ odd token) and round-1 advisories 2-8 carried forward"
  ],
  "evidence": [
    "git rev-parse HEAD = dd550aaffb150b5443ac75edc334a40341625e3d; .claude copy of import.mjs cmp-identical to template",
    "round-2 N1/N2 re-probed: all long-s variants plus Kelvin, dotless-i, ZWJ, 8.3, ADS, backslash, NBSP, NFD and fullwidth refused (path-not-portable or hard-refused-path); controls ok",
    "round-2 N3 re-probed: 8 runtime-assembled credential shapes x 3 path positions -> secret-in-diff with a fixed phrase, value not echoed",
    "2 MiB scan-cap blocker re-probed: shape at the end of a 1 MiB blob -> secret-in-diff; 1 MiB -> ok; 1 MiB+1 -> blob-too-large",
    "modes: new 120000, new 160000 and 100644->120000 typechange refused; 100755 accepted",
    "B1: raw line ':000000 100644 00000000 0000000 A'; mined blob 00000002efc5... with shape and swept token -> ok:true; control nonce -> secret-in-diff",
    "vitest runner-import + runner-pipeline: 61/61 passed; all 7 header-quoted test titles resolve once each",
    "probes ran in one mktemp -d dir deleted by exact path; no edits made; worktree carries another session's uncommitted test edits"
  ],
  "headSha": "dd550aaffb150b5443ac75edc334a40341625e3d"
}
```
