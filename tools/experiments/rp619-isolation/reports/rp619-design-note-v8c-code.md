# RP-619 design note v8c (V8b fixes): code-reviewer, re-check of V8b-1 and V8b-2 only

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md` (541 lines). The fixes are at:

- §15.1 (line 473);
- §15.4 item 11 (lines 512-515);
- the phase marker (lines 524-531).

Line numbers below are in that file.

**Scope.** Only the two V8b blockers and the citation removal. Only blockers are reported.

**Evidence and its limits:**

- The note text, design v2 e, and the §3 and §13.1 rules the fixes rely on (lines 125, 192, 207).
- Nothing was run, and no file was changed besides this report.

## The V8b blockers, by id

| v8b id                                                                                                                   | Status                                                   | Basis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note-v8b\|item6\|session hook journal copied after P2b but lives on the destroyed P2 tmpfs`                      | **Closed as to survival; one new contradiction (V8c-1)** | The journal now lives in `clone/.rig-session-run/`, which P2b mounts, and P2b copies it to `out-p2/`. The runner reads it with `O_NOFOLLOW\|O_NONBLOCK` and a size bound, as untrusted metadata (lines 513-515). The c25567 measurement therefore has its data.                                                                                                                                                                                                                                                                       |
| `design-note-v8b\|item6\|phase push has no reconcile rule; crash after push yields a held attempt with an origin branch` | **Closed**                                               | `phase: push` now reconciles through `ls-remote <originUrl>` (lines 528-531). Each case has a defined result: <ul><li>**Ref at `<built>`:** the pushed outcome (`completed`/`unchecked`, from the record's P3 result), with an `origin` receipt. Item 13's split holds, and so does the c25565 re-take.</li><li>**Ref absent:** retained with the bundle, reason `interrupted`.</li><li>**Any other SHA:** `push-unverified` plus a stop, consistent with §3's post-push rule.</li></ul> `p2b`/`p3` go through `bundleBeforeRelease`. |
| §15.1 test citation                                                                                                      | **Removed**                                              | Line 473 no longer cites `runner-round2-recovery.test.ts:476`. Line 505 records the withdrawal.                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Blocking finding

### V8c-1. The journal is said to be "excluded from the bundle by the scope gate", but the scope gate does not exclude paths: it refuses the attempt. An honest session that stages everything is then held (checklist item 6: item 11 as stated; §2.5)

**What item 11 says.** Line 513: the journal in `clone/.rig-session-run/` "is excluded from the bundle by the scope gate, which refuses any path under it".

**What the mechanisms actually do:**

- **P2b bundles the session's commits.** It runs `git bundle create … <base>..HEAD` (line 125). An untracked journal is never in a bundle. A journal the session committed always is.
- **The scope gate refuses the attempt.** §2.5 checks every path of `git diff <base> <head>`, and a path outside scope is `diff-out-of-scope`: the attempt is **retained with its bundle and not pushed** (§5, line 192). The path is not stripped.
- **Nothing keeps the journal out of a commit.** The hooks write it inside the session's working tree, and nothing in the note adds it to `.git/info/exclude` or `.gitignore`. A session that runs `git add -A`, or `git commit -a` after a first `add`, commits it. That is the ordinary way to follow the prompt "commit the task changes" (`claude-dispatch.mjs:139`).
- **The tree is never clean.** The working tree stays dirty for the whole session, so the in-session Stop gate (`gate-stop-dod`, "returns at once on a clean tree", c25567) runs on every stop.

The result is that honest work is held as `diff-out-of-scope`, the guard firing on compliant edits that `invariants.md` warns against. The sentence also tells the owner something the mechanism does not do.

**What would fix it.** When creating the clone, the runner writes `.rig-session-run/` into the clone's `.git/info/exclude`. The scope-gate refusal stays as the backstop, because the session can remove the exclude. Item 11 should then say "kept out of commits by an exclude entry; a commit that includes it is refused as out of scope".

## Verdict

HOLD.

- V8b-1 is closed as to the journal surviving, and V8b-2 is closed. The citation is removed.
- One blocker in the new text: V8c-1. "Excluded from the bundle by the scope gate" is not what the scope gate does. With no exclude entry, a session that stages everything commits the journal, and the attempt is held as `diff-out-of-scope`.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 513,
      "id": "design-note-v8c|item6|scope gate does not exclude the session journal from the bundle; it refuses the attempt",
      "rule": "checklist item 6 — contradicts the item it claims to implement (§15.4 item 11 as stated; §2.5 scope gate)",
      "note": "item 11 says clone/.rig-session-run/ 'is excluded from the bundle by the scope gate'; P2b bundles <base>..HEAD (line 125), so the journal is in the bundle only if committed, and the §2.5 gate does not strip a committed path but makes the attempt diff-out-of-scope, retained and not pushed (line 192); nothing adds the path to .git/info/exclude or .gitignore, so a session that stages everything (git add -A, the ordinary way to follow 'commit the task changes', claude-dispatch.mjs:139) commits it and honest work is held; the dirty tree also defeats gate-stop-dod's clean-tree early return; write .rig-session-run/ into the clone's .git/info/exclude and keep the gate refusal as backstop"
    }
  ],
  "advisories": [],
  "evidence": [
    "note lines 473, 505, 512-515, 524-531 read; cross-checked with line 125 (bundle range), 192 (diff-out-of-scope retained, not pushed) and 207 (receipt kinds)",
    "claude-dispatch.mjs:139 prompt wording from the round-1 read at 47e1b056",
    "nothing run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
