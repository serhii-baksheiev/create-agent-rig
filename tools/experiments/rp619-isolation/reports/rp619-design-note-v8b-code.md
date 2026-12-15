# RP-619 design note v8b (§15.4 update): code-reviewer, re-check of V8-1 only

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md` (535 lines). The update replaced §15.4 at v8:500-528. Line numbers below are in that file.

**Scope.** As requested:

- whether §15.4 is now a complete list of the note's amendments to the agreed design;
- whether the new items (8-13, the corrections) or the phase marker introduce a contradiction.

Only blockers are reported.

**Evidence and its limits:**

- The agreed design comes from the local copies of RP-612 c25502 and c25503, and RP-619 c25513, c25532, c25547, c25565, c25567 and c25706. Later comments were not read.
- Code at `47e1b0565dfca1f080751872af22314f8d3c93be`. Nothing was run.

## V8-1, by id

`design-note-v8|item6|amendment list for owner approval is incomplete`: **closed as a list.**

Each omission I named in round 8 is now on the list:

- Linux support → the Platform correction (v8:519);
- hand-back removes `clone/` → item 9;
- the receipt `kind` → item 10;
- the session hooks' journal → item 11;
- the separate clone → item 8;
- `unchecked` retention → item 12;
- held attempts restart fresh → item 13;
- my round-8 advisory on refinement 1's halves → the Refinement 1 correction.

A re-scan of §1-§15 against design v2 items 0 and a-j and the RP-619 comments above found no further agreed point that the note changes without listing it.

Two of the new statements cannot be implemented as written, or contradict the note itself. Those are the blockers below.

## Blocking findings

### V8b-1. Item 11 copies the session hooks' journal out "after P2b", but by then that journal has been destroyed (checklist item 6: c25567 in-session DoD measurement)

What the note says about the journal and the P2 container:

- Item 11 (v8:512-514): the session's hooks journal "into a run directory inside the container"; after P2b, the runner copies that journal out to feed the c25567 measurement.
- v8:229: that run directory is a "container tmpfs run dir".
- v8:63: every phase container has `--tmpfs /tmp` and `--tmpfs <HOME>`.
- v8:122: before P2b, "the runner first stops and removes the P2 container".
- P2b mounts only `clone/` (read-only) and `out-p2/` (v4 table).

A tmpfs is destroyed when its container is removed. So by the time P2b runs, the journal item 11 copies "after P2b" no longer exists. The measurement c25567 committed to ("how often the hook actually ran, its wall time … we report the numbers in the PR") then has no data, which is the dependency item 11 itself names.

To be implementable, the journal must either:

- be copied out of the P2 container before it is removed, or
- live in a mount that P2b can read, such as a path in `clone/`, which the session can write anyway, with the "untrusted" label kept.

### V8b-2. The `push` phase has no reconcile rule. A crash mid-push contradicts item 13's split, and the re-take it requires is then blocked (checklist item 6: c25565 re-take; item 13)

**The phase marker gives `push` no rule.** It adds `phase: push` (v8:523), but gives a reconcile rule only for `p1` (release) and `p2` (registration-gap HOLD; v8:524-525). A crash during or after `git push` therefore takes the general path for a record proven dead: `bundleBeforeRelease`, which retains it with its bundle, with reason `interrupted` (§13.1).

**Item 13's split breaks.** Item 13 (v8:516) separates held attempts, which restart fresh because they have no origin branch, from `completed` and `unchecked` attempts, whose "origin branch" keeps the c25565 resume path. A crash after the create-only push succeeded leaves `runner/<item>-<token8>` on origin at `<built>`, while the record is held. That attempt has an origin branch but is classed as held.

**The fresh re-take is then refused.** Hand-back of that held record writes a `held-bundle` receipt. Duplicate-work exclusion "applies to kind `origin` only" (v8:207). So the fresh re-take item 13 promises meets duplicate-work exit 2 on the attempt's own branch. c25565 requires "a test showing a handed-back item can be re-taken".

**What would fix it.** Reconcile for `phase: push` must ask origin: `ls-remote <originUrl>` for the attempt ref. If the ref is at `<built>`, the record resolves to the pushed outcome (`completed`, `unchecked`, or the post-push proof), with an `origin`-kind receipt. Otherwise it is held with no origin branch.

## Verdict

HOLD.

- V8-1 is closed as a list; §15.4 is now complete against the agreed design I could read.
- Two blockers come from the new text:
  - V8b-1: item 11's journal copy happens after the tmpfs that holds it is destroyed;
  - V8b-2: `phase: push` has no reconcile rule, so a crash after a successful push yields a held attempt with an origin branch, which contradicts item 13 and blocks the c25565 re-take.

One non-blocking inconsistency is outside the requested scope: §15.1 still states the test citation (v8:473) that §15.4 item 4 withdraws.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 514,
      "id": "design-note-v8b|item6|session hook journal copied after P2b but lives on the destroyed P2 tmpfs",
      "rule": "checklist item 6 — contradicts the item it claims to implement (c25567 in-session DoD measurement)",
      "note": "item 11 copies the in-container hook journal 'after P2b'; the run dir is a container tmpfs (v8:229, tmpfs per v8:63), the P2 container is stopped and removed before P2b (v8:122), and P2b mounts only clone/ ro and out-p2/; the journal no longer exists when the copy is due, so the c25567 measurement item 11 promises has no data; copy before P2 teardown or keep the run dir in a P2b-readable mount, still untrusted"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 523,
      "id": "design-note-v8b|item6|phase push has no reconcile rule; crash after push yields a held attempt with an origin branch",
      "rule": "checklist item 6 — contradicts the item it claims to implement (c25565 re-take; §15.4 item 13)",
      "note": "the phase marker defines reconcile only for p1 and p2 (v8:524-525); a dead record in phase push goes through bundleBeforeRelease to retained-with-bundle/interrupted even when the create-only push already landed runner/<item>-<token8> at <built>; item 13 (v8:516) says held attempts have no origin branch; that held record's hand-back writes a held-bundle receipt, and duplicate-work excludes only origin-kind receipts (v8:207), so the promised fresh re-take hits duplicate-work exit 2 on the attempt's own branch; reconcile for phase push must ls-remote <originUrl> and resolve to the pushed outcome with an origin receipt when the ref is at <built>"
    }
  ],
  "advisories": [],
  "evidence": [
    "updated §15 (v8:465-528) read in full; §1-§14 re-scanned for amendments against design v2 items 0 and a-j and RP-619 c25513/c25532/c25547/c25565/c25567/c25706 (local copies)",
    "the lines cited: v8:63 (tmpfs), v8:122 (P2 removed before P2b), v8:207 (receipt exclusion origin-only), v8:229 (tmpfs run dir), v8:473 (citation still present in §15.1)",
    "later owner comments NOT read; nothing run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
