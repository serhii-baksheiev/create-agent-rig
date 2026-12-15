# RP-619 design note v8 (§15 amendments): code-reviewer, round 8

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v8 (517 lines). §15 (v8:465-510) takes precedence over §14. Line numbers below as `v8:N`.

**Compared against:**

- the code at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies);
- `docs/command-contract.md` 2492-2557;
- `runner-round2-recovery.test.ts:476`;
- the agreed design, from the local copies of RP-612 c25502 (design v2 items 0 and a-j), c25503, and RP-619 c25513, c25532, c25547, c25565, c25567 and c25706.

**Evidence limits:**

- Comments after c25706, including the owner decisions c25838 and c25835, were not read. They are taken as the note restates them.
- Nothing was run.

## 1. The v7 blockers, by id

| v7 id                                                                                                                               | Status     | Basis                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note-v7\|item6\|runner lock claimed as today's rule; hand-back/status under the lock unspecified`                           | **Closed** | v8:469-475 states the lock is new, records it as an amendment of design v2 b, makes `hand-back` take the lock (refused while a loop runs) and makes `status` read-only and lock-free. The note's test reference is wrong; see advisory A1, where the fault is partly mine.                   |
| `design-note-v7\|item6\|lock replaces agreed start-time holds (registration gap, surviving check-run) without recording amendments` | **Closed** | v8:479-484 keeps both holds unchanged: the registration gap stays a HOLD with no container removal, and a surviving registered check-run means `reconciliation-hold` with its containers untouched. Bundling and removal apply only to records proven dead. The §14.1 sentence is withdrawn. |

## 2. Blocking finding

### V8-1. §15.4 is presented as the list of amendments for owner approval, but it misses at least six the note makes (checklist item 6)

§15.4 (v8:500-510) lists seven amendments and then says "Everything else agreed stays unchanged". The note also changes these agreed points. Each one is a change the owner would approve without seeing it on the list.

1. **macOS-only becomes macOS and Linux.**
   - Agreed: design v2 g, "v0 runs on macOS only"; the item body, "macOS only".
   - The note: v8:49, "Linux works the same way as macOS".
   - v8:510 lists only "the win32 refusal" as unchanged, which is a narrower claim.
2. **Hand-back no longer keeps the worktree.**
   - Agreed: the hand-back contract (c25532; `docs/command-contract.md:2515`) says "It keeps the worktree and its progress".
   - The note: v8:459, "Hand-back removes `clone/` once its bundle is archived". Under D-H a held attempt's progress then exists only as an archived bundle, which the note treats as hostile input (v8:209).
3. **The receipt schema changes.**
   - Agreed: the receipt is exactly `{branch, headSha}` (c25567; contract 2551-2554, "reads only the exact receipt schema").
   - The note: v8:207 adds `kind`, a second receipt kind and a changed duplicate-work classification.
4. **The session hooks' journal leaves the attempt directory.**
   - Agreed: design v2 d, "check-run, the outside checks and the session's hooks get RIG_RUN_DIR=<run>/attempts/<token>/". c25567 also commits to measuring the in-session DoD hook ("how often the hook actually ran, its wall time … we report the numbers in the PR"), and that measurement reads this journal.
   - The note: v8:229 sends the session hooks to a container tmpfs run directory, which the host never reads and teardown destroys.
5. **The attempt worktree location and model change.**
   - Agreed: c25567 "Names", "worktree `.claude/worktrees/runner-<item>-<token8>` in the main checkout".
   - The note: v8:220 uses a separate clone under `<state>/<token>/clone`. The command contract and the loop skill's hand-back text describe the linked worktree.
6. **`unchecked` attempts are retained.**
   - Agreed: c25706 retains the full record "ONLY for completed/awaiting-gate" and says "do NOT retain all terminals".
   - The note: v8:192 retains `unchecked` until hand-back.
   - §15.4 item 5 covers "held attempts with commits", but an `unchecked` attempt is pushed, not held.
7. **Held attempts lose the resume path (borderline).**
   - Agreed: design v2 §0 and c25565 have a handed-back item continue from `origin/<attempt branch>`.
   - The note: for a held attempt, v8:209 says "the next attempt starts fresh from the base".
   - §15.4 item 5 says hand-back "is extended" to held attempts. It does not say that re-take loses the work, which is the part the owner approves.

## 3. Advisories

- **A1. The test that §15.1 says changes does not test concurrent hand-back.** §15.1 (v8:473) and §15.4 item 4 (v8:505) cite `runner-round2-recovery.test.ts:476` as the test that pins hand-back running alongside a live loop. That test ("keeps a journaled completed item awaiting owner hand-back while dispatching the next eligible item once") pins only that the loop does not re-select a retained item. It runs no concurrent hand-back. The citation came from my v7 report, where I used it too loosely. No test I found pins hand-back during a live loop. Drop "and the test changes", or name a test the lock really changes.
- **A2. P1 widens the registration-gap window.** The gap HOLD (v8:481) was sized for the moment between check-run spawn and `register` (design v2 b). If P1 runs after acquisition and before the P2 registration, a crash anywhere in the dependency install produces a permanent HOLD, and its P1 container and proxy (with registry egress) stay up until the operator resolves the record. Either run P1 before acquisition, or record a phase marker that the reconcile can act on.
- **A3. Where does a bundle from an unrecorded object go?** v8:486 bundles "any clone the object mounted" for labelled objects with no record. With no record to retain into, state where that bundle goes (the archive?) and how the operator finds it.
- **A4. Refinement 1 loses its first half.** c25503 refinement 1 has two halves: a move created in the attempt's worktree is the attempt's push and a HOLD; otherwise the move is external. With the session unable to push and the reflog attribution replaced (v8:225), the first half can never fire. §15.4 calls refinement 1 "unchanged" (v8:510). State that only the external half remains meaningful.

## Verdict

HOLD.

- V7-1 and V7-2 are closed.
- One blocker: V8-1. §15.4 claims to be the complete amendment list for owner approval and misses six or seven amendments the note makes:
  - Linux support;
  - hand-back removing the clone;
  - the receipt schema;
  - the session hooks' journal and the c25567 measurement;
  - the worktree location;
  - `unchecked` retention;
  - possibly, the loss of resume for held attempts.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 500,
      "id": "design-note-v8|item6|amendment list for owner approval is incomplete",
      "rule": "checklist item 6 — contradicts the item it claims to implement (amendments presented as complete; 'everything else unchanged')",
      "note": "§15.4 omits amendments the note makes: (1) Linux support (v8:49) vs design v2 g / item body 'macOS only'; (2) hand-back removes clone/ (v8:459) vs the c25532 contract 'It keeps the worktree and its progress' (command-contract.md:2515); (3) receipt schema gains kind (v8:207) vs c25567 {branch, headSha} and the exact-schema contract (2551-2554); (4) session hooks journal to container tmpfs (v8:229) vs design v2 d RIG_RUN_DIR=<run>/attempts/<token>/ and the c25567 in-session DoD measurement; (5) separate clone under <state>/<token>/clone (v8:220) vs c25567 worktree .claude/worktrees/runner-<item>-<token8>; (6) unchecked retained until hand-back (v8:192) vs c25706 'ONLY for completed'; (7, borderline) held attempts restart fresh (v8:209) vs the design v2 §0 / c25565 resume path"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 473,
      "note": "runner-round2-recovery.test.ts:476 pins loop retention, not concurrent hand-back (the citation came from my v7 report); drop 'the test changes' or name a test the lock really changes"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 481,
      "note": "if P1 runs after acquisition and before the P2 registration, a crash during the install becomes a permanent registration-gap HOLD with the P1 container and proxy left running; run P1 before acquisition or record a phase marker"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 486,
      "note": "say where the bundle of an unrecorded object's clone goes and how the operator finds it"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 510,
      "note": "refinement 1's 'attempt's push → HOLD' half can no longer fire (session cannot push; reflog attribution replaced, v8:225); say that only the external half remains"
    }
  ],
  "evidence": [
    "design note v8 read: §15 (v8:465-510) in full; earlier sections re-scanned for amendment statements (v8:49, 192, 207, 209, 220, 225, 229, 459)",
    "agreed design from local copies: RP-612 c25502 (design v2 0, a-j), c25503, RP-619 c25513/c25532/c25547/c25565/c25567/c25706; later comments NOT read",
    "docs/command-contract.md 2492-2557 (2515 'keeps the worktree and its progress'); runner-round2-recovery.test.ts:476 read",
    "nothing run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
