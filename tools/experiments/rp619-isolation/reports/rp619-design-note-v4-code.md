# RP-619 design note v4 (container isolation and runner push): code-reviewer, round 4

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v4 (301 lines). Line numbers below as `v4:N`.

**Code:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies). Read for this round:

- `runner.mjs`:
  - `runAttempt`'s stop expression, 420-430;
  - `reconcileRunner`, 513-592, including the crash-recovery branch 572-589;
  - `planBindingMatches`, 740-754;
  - `nativeHandBackProof`, 756-798;
  - `heldItems`, 1166-1175.
- `attempts.mjs` 265-286, `stop-class.mjs`, `observer.mjs` 96-101.
- The job ids in `ci.yml` and `e2e.yml`.

**Evidence limits:**

- I did not read c25838, c25835, c25569 or the other owner comments; I take them as v4 restates them.
- I reasoned about Docker, pnpm, git and GitHub behaviour from the documented commands. I ran nothing.

## 1. The v3 blockers, by id

| v3 id                                                                                                                                | Status                                                    | Basis                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note-v3\|item6\|held retention claimed 'as now' but every predicate releases; session-stage holds orphan commits`            | **Closed for the normal path; residual in V4-1 and V4-2** | v4:176-195 names all four predicates (`reconcileTerminal`, `reconcileRunner`, `heldItems`, `nativeHandBackProof`) and always runs P2b after P2. Two paths still bypass P2b (V4-1), and the stop column misstates `found-reaped` (V4-2).                          |
| `design-note-v3\|item6\|any default-branch move becomes push-unverified + stop, against refinement 1`                                | **Closed**                                                | v4:148 keeps refinement 1 ("recorded and is not a stop") and drops the "base moved" refusal. Post-push `push-unverified` now covers only the pushed ref (v4:150).                                                                                                |
| `design-note-v3\|item6\|container lifecycle contradicts itself: proved container vs run container, exec into stopped --rm container` | **Closed**                                                | v4:45-52 runs create → start → prove → exec in the same container. P2b is a fresh, proven container with `clone/` read-only (v4:113-117).                                                                                                                        |
| `design-note-v3\|item6\|deps mount model cannot hold a pnpm workspace`                                                               | **Closed as a design, with an unproven step stated**      | P1 fills a content-addressed store. P2 and P3 run `pnpm install --offline … --package-import-method copy` in their own clone, which recreates each workspace package's `node_modules` (v4:71-73). The read-only-store question is listed in §11 with a fallback. |
| `design-note-v3\|item6\|runner.json items keyed by positional plan-md ids; unscoped item fate unspecified`                           | **Unscoped fate closed; plan-md binding refuted**         | Unscoped items are filtered before `selectNext` and journaled (v4:171). The claim that the line-text key matches "the same way `planBindingMatches` re-binds records (by raw line, not position)" is false in the code (V4-3).                                   |

## 2. Blocking findings

### V4-1. "Always runs P2b" has two paths where P2b does not run or must not run (checklist item 6: D-H, c25706)

v4:176 says P2b always runs after P2 ends, "for **any** reason … an interruption", so that work is "never orphaned". Two existing paths break that.

**(a) Crash recovery never reaches P2b.** A runner that dies mid-attempt leaves a record with no terminal. At the next start, `reconcileRunner` handles it like this (`runner.mjs:572-589`):

1. `attempts.reconcile` returns `interrupted`.
2. `recordTerminal({ outcome: 'interrupted' })` records it.
3. `attempts.reconcileTerminal` runs, and it releases every terminal that is not `completed` (`attempts.mjs:284-285`).

No P2b and no bundle ever happen on this path. The commits stay in `<state>/<token>/clone`, the record is released, and the item, still `runner-owned`, is dispatched again. A container labelled `rig.attempt=<token>` may also outlive the crash. Neither §5 nor §6 says that reconcile removes it before any bundling. §6 (v4:219) lists the three predicates, but not this branch.

**(b) The `stop` class means P2b must not run.** By v4:206, `stop` means "a container that cannot be removed, or a second container carrying the attempt label". By v4:114, P2b first stops and removes the P2 container. When that removal fails, `clone/` is still mounted read-write in a live P2 container. A P2b started then would bundle a tree that a surviving session can still change. Under "any reason", it would also import that bundle. The note needs to say that P2b is skipped, and the record kept, when removal is not proven.

### V4-2. The §5 stop column says `found-reaped` stops the runner "as today", which contradicts design v2 f and the code (checklist item 6: stop classes)

v4:187 says "`stop`, `found-reaped`, `interrupted` stop the runner as today". In fact:

- design v2 f: "found, all reaped, group empty: HOLD the item only; the runner goes on to the next item";
- `stop-class.mjs` returns `{ class: 'found-reaped', action: 'hold-item' }`;
- `runAttempt`'s stop expression (`runner.mjs:424-430`) does not stop when the hold reason equals the stop class and the action is not `stop-runner`.

`found-reaped` therefore continues today. v4:205 also maps "container forcibly removed after a timeout" onto `found-reaped`, so a timed-out session would stop the runner under v4's table but not under the agreed classes. The table must match one of them, and the note must say which.

### V4-3. Plan-md scope keyed by line text is said to match "the same way `planBindingMatches` re-binds records (by raw line, not position)". `planBindingMatches` is positional (checklist item 6; `invariants.md`, "One mechanism, one implementation")

`runner.mjs:752-753`:

```js
const original = parsePlan(basePlan.stdout).find((candidate) => candidate.id === record.item);
return original?.raw === ticket?.raw && original?.line === ticket?.line;
```

It finds the base item by its **positional id**, `String(items.length + 1)` (`plan-md.mjs:137`). It then also requires the same `line` index. Adding or removing a line above the item breaks this binding, which is the opposite of v4:168's "Adding or removing lines above the item does not move its scope". Two outcomes follow:

- If the scope lookup reuses `planBindingMatches`, as v4:168 says, the stated property is false.
- If it uses a new raw-only matcher, then two matchers bind the same plan item by different rules. The hand-back proof's binding is then still positional, while the scope's is not.

The note needs to pick one rule for both, or state the difference and test it.

## 3. Advisories

- **A1. `doctor` and the layer split.** v4:171 has `doctor` list runner-owned items without a scope. `doctor.mjs` is Core and reads only the manifest and the exemption file. Listing tracker items needs the workflow-layer queue adapter (network for Jira) and the runner-layer `runner.json`. Put the report in a runner-layer command, or this becomes a layer-boundary finding when implemented.
- **A2. GitHub dispatch precondition.** GitHub dispatches `workflow_dispatch` only for a workflow that already declares the trigger on the default branch. The `ci.yml` change (v4:154) must therefore be merged to `master` before acceptance criterion 4 can pass. State that.
- **A3. Duplicate plan-md lines.** Two identical lines produce the same key (v4:168). Say whether the key is refused or ambiguous.
- **A4. `no-report`** (a normal exit with no survivor report) is missing from the §5 stop column and from the container mapping.
- **A5. SIGINT.** On a runner interrupt, "always runs P2b" (v4:176) means creating, proving and bundling in a new container after the operator asked to stop. Bound it, or say that an interrupt defers P2b to reconcile, which today releases the record (V4-1a).
- **A6. Proof attached to the bundle.** P2b's `HEAD` read and bundle run inside a clone the session wrote. Its config is inert under `--network none` with no credentials, but state that the bundle step uses runner-supplied `-c` flags (hooks off, fsmonitor off).
- **A7. Required job ids.** The required jobs `ci`, `e2e`, `macos-e2e`, `windows-e2e` and `windows-smoke` (v4:155) exist as job ids (`ci.yml:52,86`; `e2e.yml:264,317,369`). The acceptance check should match check-run names, which can differ from job ids when a `name:` is set.

## Verdict

HOLD.

- Of the five v3 blockers, three are closed, one is closed for the normal path with a residual (V4-1, V4-2), and one is half-closed (V4-3).
- New blockers (3):
  - V4-1: P2b is bypassed on crash recovery and must not run on the `stop` class;
  - V4-2: `found-reaped` is misstated as a runner stop;
  - V4-3: the plan-md binding is claimed to match `planBindingMatches`, which is positional.
- Checked and found consistent: CI `requiredJobs` against the workflow job ids, and refinement 1.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 176,
      "id": "design-note-v4|item6|always-P2b bypassed on crash recovery and unsafe on the stop class",
      "rule": "checklist item 6 — contradicts the item it claims to implement (D-H, c25706)",
      "note": "crash recovery: reconcileRunner turns a record without a terminal into interrupted (runner.mjs:572-589), and reconcileTerminal then releases it (attempts.mjs:284-285) with no P2b, so commits in <state>/<token>/clone are orphaned and the runner-owned item is re-dispatched; leftover rig.attempt containers are not reaped; on the stop class (a P2 container that cannot be removed, v4:206) clone/ is still mounted rw in a live container, so P2b 'for any reason' would bundle and import a tree the surviving session can still change"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 187,
      "id": "design-note-v4|item6|found-reaped misstated as stopping the runner",
      "rule": "checklist item 6 — contradicts the item it claims to implement (design v2 f stop classes)",
      "note": "v4:187 says found-reaped stops the runner 'as today'; design v2 f holds the item only and goes on to the next one; stop-class.mjs returns action hold-item, and runAttempt's stop expression (runner.mjs:424-430) does not stop when reason == class and the action is not stop-runner; v4:205 maps a timeout's forced removal to found-reaped, so the table changes runner behaviour without recording it"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 168,
      "id": "design-note-v4|item6|plan-md scope key claimed to match planBindingMatches, which is positional",
      "rule": "checklist item 6 — contradicts the item it claims to implement; invariants.md — one mechanism, one implementation",
      "note": "planBindingMatches finds the base item by its positional id and also requires the same line index (runner.mjs:752-753; ids are String(items.length + 1), plan-md.mjs:137), so lines added or removed above break it, against v4:168; reusing it makes the stated property false, and a new raw-only matcher leaves two binding rules for one plan item (the hand-back proof stays positional)"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 171,
      "note": "doctor is Core and reads only the manifest and exemptions; listing unscoped runner-owned items needs the workflow adapter and runner.json; use a runner-layer command or this becomes a layer-boundary finding"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 154,
      "note": "workflow_dispatch works only when the trigger is already on the default branch; the ci.yml change must merge to master before acceptance criterion 4 can pass"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 168,
      "note": "identical plan-md lines share a key; say whether the key is refused or ambiguous"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 203,
      "note": "no-report is missing from the §5 stop column and the container mapping"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 176,
      "note": "on SIGINT, always-P2b means create, prove and bundle after the operator asked to stop; bound it or defer it to reconcile"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 117,
      "note": "state that P2b's HEAD read and bundle use runner-supplied -c flags (hooks off, fsmonitor off) in the session-written clone"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 155,
      "note": "the required job ids exist (ci.yml:52,86; e2e.yml:264,317,369); match the acceptance check on check-run names, which a name: can change"
    }
  ],
  "evidence": [
    "design note v4 read in full (301 lines); v3 report blocker ids used for §1",
    "code at 47e1b056 (template copies): runner.mjs 420-430/513-592/740-754/756-798/1166-1175, attempts.mjs 265-286, stop-class.mjs, observer.mjs 96-101, plan-md.mjs 137; ci.yml/e2e.yml job ids and if-conditions",
    "c25838/c25835/c25569 and the other owner comments NOT read: owner decisions taken as v4 restates them",
    "Docker/pnpm/git/GitHub behaviour reasoned from the documented commands, not run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
