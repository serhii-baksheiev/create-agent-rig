# RP-619 design note v8d (V8c-1 fix): code-reviewer, re-check of item 11 only

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`. The fix is §15.4 item 11, lines 512-517. Line numbers below are in that file.

**Scope.** As requested, only the V8c-1 fix, with blockers only.

**What the verdict covers.** Every blocker I raised in earlier rounds was confirmed closed in the round that followed it. The last open one was V8c-1, re-checked here. The verdict below therefore means: no blocker from this gate remains open on the note at this revision.

**What the verdict does not cover:**

- It is not a fresh full review of the note.
- It is not a review of the implementation, which does not exist yet.

## V8c-1, by id

`design-note-v8c|item6|scope gate does not exclude the session journal from the bundle; it refuses the attempt`: **closed.**

- **The exclude keeps the journal out of commits.** Line 514: when the runner creates the clone, it adds `.rig-session-run/` to `clone/.git/info/exclude`. An excluded path is not staged by `git add -A` and does not appear in `git status --porcelain`. So the journal is never committed by an honest session, and it does not make the tree dirty for `gate-stop-dod`'s clean-tree early return. The clone is created by the runner with `git init` and a fetch (§13.4) before any session runs, so the exclude is in place from the start.
- **The scope gate is now described correctly.** Line 515: if the session removes the exclude and commits the journal, the attempt is refused as `diff-out-of-scope`, retained and not pushed. That is what §2.5 and §5 do. The earlier wording, "excluded from the bundle by the scope gate", is gone.
- **Nothing else in item 11 conflicts with it.** Lines 513, 516 and 517 are unchanged in substance: the journal stays in `clone/`, P2b copies it into `out-p2/`, and the runner reads it as bounded, untrusted metadata, never as gate evidence. The fix contradicts none of them.

No new contradiction was found in the changed lines.

## Verdict

SHIP. V8c-1 is closed, and the fix introduces no new blocker. Every blocker this gate raised on the design note is now closed.

```json
{
  "gate": "code-reviewer",
  "verdict": "SHIP",
  "blockers": [],
  "advisories": [],
  "evidence": [
    "note §15.4 item 11 (lines 512-517) read; checked against §2.5/§5 (diff-out-of-scope retained, not pushed) and §13.4 (clone created by git init plus fetch before the session)",
    "scope: a re-check of the V8c-1 fix only; all earlier code-reviewer blockers (v1 to v8c) were confirmed closed in their follow-up rounds",
    "this is a design-note verdict, not an implementation review; nothing run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
