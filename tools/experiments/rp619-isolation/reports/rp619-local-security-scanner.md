# security-scanner — RP-619 local iteration (feat/RP-619a-runner-loop)

Head reviewed: `a7d35de6a9a10babb39df08555f28c4b64153f73` (diff `47e1b056..a7d35de6`), worktree
`<home>/Documents/create-agent-rig/.claude/worktrees/rel180-rp619a`.

The change is in scope for this gate: it parses an untrusted git bundle, sweeps for secrets, decides what
gets published to origin, and builds container specs. Every `.claude/scripts/runner/*.mjs` and
`.claude/scripts/duplicate-work.mjs` file is byte-identical to its `templates/agent-os/universal/` source
(checked with `cmp`). Line numbers below cite the template file, which is where the fix belongs, and they
match the synced copy.

**Verdict: HOLD.** There are four blocker classes, nine instances in total. All of them are in
`runner/import.mjs`'s `verifyAttempt`/`importBundle`. Each one was reproduced with a throwaway probe that
called the real module against a scratch repo. The probes used no real credentials, and each scratch
`mktemp -d` dir was deleted by exact path.

## Blockers

### B1. The diff is parsed without `-z`, so a quoted path skips the hard refusal and the rulebook gate (HIGH). Two instances.

`import.mjs:261` runs `git diff --raw --no-renames` without `-z`. With git's default `core.quotepath`, any
path containing a non-ASCII byte, a tab, a newline or a `"` is printed as a C-quoted string, for example
`".github/workflows/\303\251.yml"`. The parser at 205-211 keeps the leading quote.

- **Instance 1: the hard refusal at `import.mjs:268`.** `isHardRefusedPath` checks `startsWith('.github/')`
  against `".github/..."` and never matches.
- **Instance 2: the rulebook gate at `import.mjs:283`.** `canonicalRulebookPath('".claude/hooks/é.mjs"')`
  returns `undefined` because the first component is `".claude`. The path then skips the rulebook check and
  is judged only against the scope.

Probe results with real git and the real module:

| Scope        | Path                                        | Result                                                      |
| ------------ | ------------------------------------------- | ----------------------------------------------------------- |
| `**`         | ASCII `.github/workflows/ci2.yml` (control) | `hard-refused-path`                                         |
| `**`         | `.github/workflows/é.yml`                   | `{ok:true}`                                                 |
| `**`         | `.claude/hooks/é.mjs`                       | `{ok:true}`                                                 |
| `**/*`       | `.github/workflows/é.yml`                   | `{ok:true}`                                                 |
| `*github/**` | `.github/workflows/é.yml`                   | `{ok:true}`                                                 |
| `src/**`     | `.github/workflows/é.yml`                   | refused as out of scope                                     |
| `**/*.yml`   | `.github/workflows/é.yml`                   | refused as out of scope (the trailing `"` breaks the match) |

So the precondition is a scope whose pattern also matches a leading `"`. `**` is such a scope, and it is
the one the suite itself uses for "hard-refuses a change under .github/ even when scope is **".

**Attack.** A session commits `.github/workflows/é.yml` with `on: push`, and the workflow sends
`${{ secrets.* }}` to an external host. `verifyAttempt` passes, `buildCommit` keeps the tree, P3 passes,
and the runner pushes `runner/<item>-<token>` to origin. GitHub Actions then runs the new workflow on that
push, with repository secrets and network access. The same route lands an edit under `.claude/hooks/`
with no allow entry.

**Contradiction with the header.** `import.mjs:28-30` says these paths are refused "whatever the scope or
the rulebook allow-list say". The limit at 51-53 states the quoting, but not that it defeats both gates.
Design note §2.5 already requires `git diff --raw -z`.

**Smallest fix.** Run `git diff --raw -z --no-renames <base> <head>` and parse NUL-separated records: the
meta field, then the path. Add a Red test that uses a non-ASCII `.github/workflows/` file and a non-ASCII
`.claude/hooks/` file under scope `**`.

### B2. The hard-refused list uses the raw spelling while the rulebook gate canonicalises it (MEDIUM). One instance.

`isHardRefusedPath` at `import.mjs:92-93` (used at 268) compares the raw path case-sensitively and does
not strip trailing dots or spaces. The rulebook gate at 283 goes through `canonicalRulebookPath`. That
function was made case-insensitive and trailing-dot-insensitive in RP-215 and RP-243 precisely because
APFS and NTFS resolve those spellings to the same file. Probe results:

- **`.Husky/pre-push`, scope `**`:** `{ok:true}`.
- **`.claude/hooks/dod-checks.json` exact, allow `['.claude/hooks/dod-checks.json']`:** `hard-refused-path`
  (control).
- **`.Claude/hooks/dod-checks.json`, same allow:** `{ok:true}`.
- **`.claude/hooks./dod-checks.json`, same allow:** `{ok:true}`. `isWidening` accepts both
  `.claude/hooks/` and the exact file as allow entries.

**Attack.** The runner branch is checked out on default case-insensitive APFS (macOS) or on NTFS. There,
`.Husky/pre-push` lands inside the existing `.husky/`, and husky runs it on the reviewer's next push.
`.claude/hooks./dod-checks.json` becomes the `dod-checks.json` that `gate-stop-dod` executes in the
reviewer's session. Both break "refused whatever the scope or the rulebook allow-list say" (header 28-30).

**Smallest fix.** Before matching `HARD_REFUSED_PATHS`, fold the path the same way the rulebook gate does:
lower-case each component, strip trailing `.`/space per component and NFC-normalise. Add a Red test for
each of the three spellings above.

### B3. The secret sweep fails open on any blob it cannot read, including every blob over 1 MiB (HIGH). One instance.

At `import.mjs:317-324`, `git cat-file -p <sha>` runs through `execFileSync` with Node's default
`maxBuffer` of 1 MiB. A larger blob throws `ENOBUFS`. The `catch { continue; }` then skips both
`findSecretValues` and the swept-token check for that file. Probe: a 16-byte file holding the swept value
is refused `secret-in-diff` (control), while a 1.1 MB file ending in the same value returns `{ok:true}`.

**Attack.** The session pads a file to just over 1 MiB and appends `CLAUDE_CODE_OAUTH_TOKEN`, which it has
in its P2 exec env. The file passes verification, and the token is published on a `runner/*` branch on
origin.

**Smallest fix.** Treat a blob-read failure as a refusal with a fixed phrase, such as
`secret-in-diff`/`blob-unreadable`, instead of `continue`. Read blobs with `cat-file --batch` (design note
§2.5) or with a `maxBuffer` sized to the bundle bound. Add a Red test with a blob over 1 MiB.

### B4. Session-controlled text reaches refusal reasons and host argv, including a swept secret value (HIGH). Five instances.

The header at `import.mjs:37-39` claims a reason "never [comes] from the blob content or a swept value, so
no refusal can echo what it refused". The session controls ref names and path names, and it can embed the
P2 token in either.

- **Instance 1: `import.mjs:198`, `importBundle`.** The reason is `error.message`: the full host
  `git fetch` command line, which contains the session-chosen `ref.name`, followed by git's stderr. git's
  stderr is also inherited onto the runner's stderr. Probe: a bundle header naming
  `refs/heads/tok-<synthetic>` with a corrupt pack returned
  `reason: "importing the bundle failed: Command failed: git -C <mirror> fetch ... refs/heads/tok-<synthetic>:refs/quarantine/t1/head\nfatal: early EOF..."`.
- **Instance 2: `import.mjs:269`, the hard-refused reason.** It echoes `entry.path`.
- **Instance 3: `import.mjs:277`, the symlink/gitlink reason.** It echoes `entry.path`.
- **Instance 4: `import.mjs:300`, the rulebook reason.** It echoes `canonical`, which keeps every
  component after the prefix as written.
- **Instance 5: `import.mjs:306`, the out-of-scope reason.** It echoes `entry.path`.

All four path-echoing checks run before the path-name secret sweep at 310-314. Probe: path
`tok-ABCDEF123456.txt` with `tokenValues: ['tok-ABCDEF123456']` returned
`reason: "tok-ABCDEF123456.txt is outside the item scope"` instead of `secret-in-diff`.

**Sink.** Today the reason is returned verbatim as `afterSession`'s `reason` (`pipeline.mjs:205`,
`pipeline.mjs:211`). `afterSession` has no production caller yet. The runner's existing pattern persists
`outcome.reason` into attempt records via `recordTerminal` and into the journal (`runner.mjs:240`,
`runner.mjs:257`), so the token goes wherever those reasons go once this is wired.

**Smallest fix.**

- Move the path-name sweep, both raw and the swept variants, ahead of every check that echoes a path, and
  refuse with a fixed phrase.
- In `importBundle`, return a fixed phrase. Capture stderr (`stdio: ['ignore','pipe','pipe']`) instead of
  embedding `error.message`.
- Add a Red test for each echoing branch with a token-bearing path or ref name.

## Advisories (non-blocking)

1. **The bundle import skips two design-note checks.** `importBundle` (`import.mjs:190-194`) runs neither
   `-c fetch.fsckObjects=true` nor `git bundle verify`, though design note §2.4 requires both. Malformed
   objects enter the mirror. I tried one evasion, an unsorted root tree hiding `.github/` that `fsck`
   flags as `treeNotSorted`, and the diff still saw it and refused it. I found no bypass, so this stays
   defence-in-depth.
2. **The bundle size bound is checked before the read, not during it.** `copyBundleOut`
   (`import.mjs:117-126`) checks `fstat` size and then `readFile`s to EOF, while the P2b container (never
   stopped) keeps `/out` writable. The bound is not re-checked against what was actually read.
3. **`archiveAttempt` proves the copy, not the content.** `recovery.mjs:62-84` confirms the archive is
   byte-equal to `bundle`, not that `bundle` is a valid bundle containing the clone's HEAD. It then
   `rm -rf`s the clone, which also holds any uncommitted work. There is no caller yet; gate the removal on
   a `bundle verify` plus a head match when it is wired.
4. **`cloneAt` will reuse an existing `dest`.** `mirror.mjs:106-141` neither refuses an existing `dest` nor
   neutralises `core.hooksPath`/`core.fsmonitor`. The `check` dir is mounted read-write into P3, which runs
   session code. A second `afterSession` for the same token would run host-side `git checkout` under a
   `.git/config` the session wrote. This is not reachable today, because each token gets one call.
5. **The origin-facing calls lack two flags and one guard.**
   - The push (`pipeline.mjs:254-266`) and the `ls-remote` (`pipeline.mjs:278`) lack the
     `-c core.hooksPath=/dev/null -c core.fsmonitor=false` that design note §2 requires.
   - The push sends `refs/rig/built/<token>` by name, not the verified `built` sha.
   - A failing `ls-remote` throws uncaught after a successful push, with `originUrl` in the message.
6. **`networkInspect` gets the wrong argument.** `pipeline.mjs:135` calls `runtime.networkInspect({ container })`,
   but `dockerRuntime().networkInspect` (`isolation.mjs:540`) reads `{ network }`. It is latent until a
   networked phase goes through this path.
7. **Mount sources are not escaped.** `dockerRuntime().create` (`isolation.mjs:523`) interpolates
   `mount.source` into `--mount type=bind,source=...` without escaping commas. The value is
   operator-controlled (`stateDir`/`token`), but a comma would inject mount options.
8. **Repeated globstars fail closed.** `scope.mjs:38-42` leaves the NUL marker in the regex for
   `**/**/x`. The pattern then under-matches, so this is a correctness issue, not a security one.

Stated limits that the code does not claim to have closed, so they are not reported: the container runtime
and probe-script shell behaviour are not exercised; there is no container cleanup.

## Evidence

- **Secret sweep.** `node scripts/validate-no-secrets.mjs` in the worktree printed
  `clean — 1199 tracked file(s) scanned, no credential found`. A grep of the added diff lines for
  `ghp_`/`github_pat_`/`sk-ant`/`AKIA`/`xox`/PEM/JWT shapes found nothing.
- **Template sync.** `cmp` shows every changed runner module and `duplicate-work.mjs` in `.claude/` is
  identical to its template.
- **Probes.**
  - B1/B2 ran `verifyAttempt` against a real git repo in a `mktemp -d` scratch dir, with commits built via
    `update-index --cacheinfo`.
  - B3 used a 1.1 MB blob next to a small-blob control.
  - B4 used `importBundle` with a hand-written header plus a corrupt pack, and a token-named path.
  - The advisory 1 probe used `hash-object --literally` for an unsorted tree.
  - Each scratch dir was removed by exact path.
- **Allow-prefix boundary.** `guard-rulebook.mjs:178-179` `isAllowed` uses the same `startsWith` semantics
  as `import.mjs:294-296`, so there is no divergence there.
- **Reason sinks.** `afterSession` has no production caller (repo grep). The reason persistence pattern is
  at `runner.mjs:240`, `runner.mjs:257` and `attempts.mjs:254-259`.

```json
{
  "gate": "security-scanner",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 268,
      "id": "runner/import.mjs|unvalidated-input|quoted diff path bypasses HARD_REFUSED_PATHS (no -z)",
      "rule": "unvalidated input",
      "note": "git diff --raw without -z (line 261) C-quotes non-ASCII paths; \".github/workflows/é.yml\" passes verifyAttempt under scope ** / **/* / *github/** (probe: {ok:true}) and would be pushed to runner/* where Actions runs it with repo secrets. Fix: diff --raw -z, NUL-split parse."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 283,
      "id": "runner/import.mjs|unvalidated-input|quoted diff path bypasses rulebook gate (no -z)",
      "rule": "unvalidated input",
      "note": "canonicalRulebookPath('\".claude/hooks/é.mjs\"') is undefined, so a rulebook edit with no allow entry passes under scope ** (probe: {ok:true}). Same fix: diff --raw -z."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 93,
      "id": "runner/import.mjs|broken-authorization|hard-refused paths compared by raw spelling, not canonicalised",
      "rule": "broken authorization",
      "note": ".Husky/pre-push (scope **), .Claude/hooks/dod-checks.json and .claude/hooks./dod-checks.json (allow .claude/hooks/dod-checks.json) all pass (probe: {ok:true}); on APFS/NTFS checkouts they become .husky/pre-push and dod-checks.json. Fix: fold case, strip trailing dots/spaces, NFC before matching HARD_REFUSED_PATHS."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 323,
      "id": "runner/import.mjs|leaky-failure|secret sweep skips unreadable/oversize blobs (catch continue, 1 MiB maxBuffer)",
      "rule": "secrets in the tree",
      "note": "cat-file -p via execFileSync hits the default 1 MiB maxBuffer; catch{continue} skips findSecretValues and the token sweep. A 1.1 MB blob with the swept token gives {ok:true} (16-byte control is refused), so the P2 token gets published. Fix: refuse on any blob-read failure; cat-file --batch or maxBuffer sized to the bundle bound."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 198,
      "id": "runner/import.mjs|leaky-failure|importBundle reason embeds error.message with session ref name and stderr",
      "rule": "leaky failure modes",
      "note": "The reason carries the full git fetch argv including the session-chosen ref name plus stderr; probe reason contained refs/heads/tok-<synthetic>. Fix: fixed-phrase reason, capture stderr."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 269,
      "id": "runner/import.mjs|leaky-failure|hard-refused reason echoes path before path-name secret sweep",
      "rule": "leaky failure modes",
      "note": "Echoes entry.path, which runs before the path-name token sweep at 310-314; a token-bearing path under .github/ puts the token in the reason. Fix: run the path sweep first with a fixed phrase."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 277,
      "id": "runner/import.mjs|leaky-failure|symlink/gitlink reason echoes path before path-name secret sweep",
      "rule": "leaky failure modes",
      "note": "Echoes entry.path for a token-named symlink before the token sweep. Same fix."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 300,
      "id": "runner/import.mjs|leaky-failure|rulebook reason echoes canonical path before path-name secret sweep",
      "rule": "leaky failure modes",
      "note": "canonical keeps every component after the prefix as written, so .claude/rules/<token>.md echoes the token. Same fix."
    },
    {
      "file": "templates/agent-os/universal/.claude/scripts/runner/import.mjs",
      "line": 306,
      "id": "runner/import.mjs|leaky-failure|out-of-scope reason echoes path before path-name secret sweep",
      "rule": "leaky failure modes",
      "note": "Probe: path tok-ABCDEF123456.txt with tokenValues [tok-ABCDEF123456] returned 'tok-ABCDEF123456.txt is outside the item scope' instead of secret-in-diff; this contradicts header lines 37-39. Same fix."
    }
  ],
  "advisories": [
    "importBundle runs neither fetch.fsckObjects nor bundle verify (design note §2.4); an unsorted-tree probe was still caught by the diff",
    "copyBundleOut readFile reads to EOF after the fstat size check; growth past maxBytes is not bounded while P2b keeps /out writable",
    "archiveAttempt confirms byte equality only, not bundle validity or clone HEAD coverage, before rm -rf of the clone (no caller yet)",
    "cloneAt does not refuse an existing dest and does not neutralise hooksPath/fsmonitor; a reused P3 check dir would run session-written .git/config on the host",
    "pipeline push and ls-remote lack -c core.hooksPath=/dev/null -c core.fsmonitor=false (design §2); the push uses a ref name, not the built sha; an ls-remote throw is uncaught",
    "pipeline.mjs:135 networkInspect({container}) vs dockerRuntime networkInspect({network}) mismatch",
    "dockerRuntime.create interpolates mount.source into --mount without comma escaping (operator-controlled)",
    "scope.mjs: **/**/x leaves the globstar marker in the regex (fails closed)"
  ],
  "evidence": [
    "node scripts/validate-no-secrets.mjs: clean, 1199 tracked files",
    "grep of added diff lines for token/PEM/JWT shapes: no hits",
    "cmp: .claude/scripts/runner/*.mjs and duplicate-work.mjs identical to templates/agent-os/universal copies",
    "probe: verifyAttempt with non-ASCII .github/workflows and .claude/hooks paths under scope ** gives ok:true; ASCII control is refused",
    "probe: scope src/** and **/*.yml refuse the quoted path; **/* and *github/** accept it",
    "probe: .Husky/pre-push, .Claude/hooks/dod-checks.json, .claude/hooks./dod-checks.json give ok:true; exact spelling is hard-refused",
    "probe: 1.1 MB blob with swept token gives ok:true; small control gives secret-in-diff",
    "probe: importBundle corrupt-pack reason contains the session ref name; token-named path is echoed in the out-of-scope reason",
    "guard-rulebook.mjs:178-179 isAllowed has the same startsWith semantics as import.mjs:294-296"
  ],
  "headSha": "a7d35de6a9a10babb39df08555f28c4b64153f73"
}
```
