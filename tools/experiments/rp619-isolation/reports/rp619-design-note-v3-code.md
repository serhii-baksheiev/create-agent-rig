# RP-619 design note v3 (container isolation and runner push): code-reviewer, round 3

**Note:** `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, v3 (250 lines). Line numbers below as `v3:N`.

**Code:** worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be` (template copies). Read for this round:

- `runner.mjs` 513-590 (`reconcileRunner`), 740-800 (`planBindingMatches`, `nativeHandBackProof`), 1166-1175 (`heldItems`);
- `attempts.mjs` 265-286;
- `observer.mjs`, `stop-class.mjs`, `plan-md.mjs` 103-150;
- `ci.yml`, `e2e.yml`;
- `pnpm-workspace.yaml` and the main checkout's per-package `node_modules`.

**Evidence limits:**

- c25838, c25835 and the other owner comments were **not read**. Owner decisions are taken as v3:9 restates them.
- The Docker, pnpm and git runtime behaviour below is reasoned from the documented commands. Nothing was run, and no live probe was made.

## 1. The v2 blockers, by id

| v2 id                                                                                                                 | Status                                                             | Basis                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-note\|item6\|observer outcomes and outside-check contract changed but called unchanged`                       | **Closed for its three named gaps; the "as now" claim is refuted** | §5 now maps `unchecked` (v3:121, :153), `no-effect` (v3:107, :155) and the stop column. The retention behaviour it claims "as now" is not what the code does (V3-1).                                                                                                                    |
| `design-note\|item6\|disableAllHooks retires flag/guard-rulebook and in-session DoD silently`                         | **Closed**                                                         | §6 (v3:179-180) moves the flag into the P2 tmpfs HOME and gives the session's hooks an in-container run directory. The host journal and receipts stay out of reach. Residual points are in advisories A3 and A10.                                                                       |
| `design-note\|item6\|canary outside check-run, init check, usage ceilings and journal`                                | **Closed in substance**                                            | §1.4 proves isolation before every phase, and §1.5 checks survivors by container state. A new lifecycle contradiction is V3-3.                                                                                                                                                          |
| `design-note\|item6\|decisions D-S/D-A mis-shaped and decisions missing`                                              | **Closed**                                                         | The scope moves to operator-owned `runner.json` (§4), so the adapter body no longer matters. A new key-stability problem is V3-5.                                                                                                                                                       |
| `design-note\|item6\|acceptance criteria not checkable (CI trigger, missing agreed criteria)`                         | **Closed**                                                         | `ci.workflows` defaults to empty, so a generated rig reports `ci-not-configured`. This repo gains `workflow_dispatch` on `ci.yml` (v3:135-137). The `e2e.yml` jobs run on `workflow_dispatch` (`if: github.event_name != 'pull_request'`). Advisory A5 covers the remaining naming gap. |
| `design-note-v2\|item6\|dependency install inside isolation has no registry egress`                                   | **Closed for egress; workspace layout open**                       | P1 has registry egress (v3:58). The deps mount model cannot hold a pnpm workspace (V3-4).                                                                                                                                                                                               |
| `design-note-v2\|item6\|existing worktree-bound code paths unmapped (hand-back proof, observer, attribution, checks)` | **Closed for the rows listed**                                     | The §6 table covers each path named in v2. It omits the retention predicates (V3-1), and its attribution row conflicts with an owner refinement (V3-2).                                                                                                                                 |
| `design-note-v2\|item6\|extended hand-back for held bundles has no resume path`                                       | **Closed as a stated limit**                                       | v3:164-167: no automatic resume, re-take starts fresh from the base, the receipt gains `kind`, and duplicate-work's exclusion applies only to `origin`. Advisory A4 covers the receipt-reader change.                                                                                   |
| `design-note-v2\|invariants\|scope reuses the flag allow list but changes its meaning`                                | **Closed**                                                         | v3:146 makes them two policies with two names.                                                                                                                                                                                                                                          |
| `design-note-v2\|item6\|empty GIT_CONFIG_GLOBAL contradicts D1/K1(b); push credential unnamed`                        | **Closed**                                                         | v3:103-104 separate origin-facing calls (global config, `SSH_AUTH_SOCK`, the K1(b) test named) from mirror-local calls.                                                                                                                                                                 |
| `design-note-v2\|item6\|duplicate-work reads runner.json originUrl against K1 and the layer direction`                | **Closed**                                                         | v3:162: duplicate-work is not changed. `originUrl` is compared once at start against the main checkout (v3:101).                                                                                                                                                                        |

## 2. New blocking findings

### V3-1. §5 says held records are retained "as now", but the code releases them, and holds raised during the session still orphan their commits (checklist item 6: c25706 retention, D-H)

**(a) The "as now" claim is not true of the code.** v3:161: a retained held record "keeps the item out of both selectors, through the record and `heldItems`, as now". It also says retained `checks-failed` and gate-refused records are "journaled terminals, like `completed`", so `reconcileRunner` does not stop. Every predicate involved retains only `completed` (and `found-reaped`):

- `reconcileTerminal` releases every non-`completed` terminal (`attempts.mjs:284-285`). A retained `checks-failed`, `unchecked`, `diff-out-of-scope`, `secret-in-diff`, `push-refused` or `bundle-invalid` record is deleted at the first reconcile.
- `reconcileRunner` retains only `found-reaped` and `completed` with `terminalJournaled` (`runner.mjs:540-552`). Every other terminal reaches `clearRecordedUnattended`, sets `acted`, and stops the start.
- `heldItems` (`runner.mjs:1166-1175`) keeps out only those same two, so held items are re-selected.
- `nativeHandBackProof` accepts only a `found-reaped` hold or a journaled `completed` (`runner.mjs:791-798`). The hand-back of a held attempt that §5 describes is refused.

None of these four appears in the §6 remap table. Each is a behaviour change, and none is a statement of current behaviour.

**(b) Holds raised during the session release the record and orphan the commits.** These are the holds raised in `runAttempt` before the checks:

- an untrusted init event;
- a ceiling, through `exceedsCeiling`;
- `digest-unreadable`;
- a `found-reaped` stop class;
- `interrupted`.

The §5 row "existing stop classes … as today" (v3:159) releases each of them. Today a session pushes its own branch, so duplicate-work's origin check (exit 2) blocks the next attempt on the same item. Under v3 nothing reaches origin. §2.3 does not say whether the clone is bundled on these paths, and §5 does not say whether the clone under `<state>/<token>/` is kept. The record is released and the item still carries `runner-owned`. The next runner start therefore dispatches a fresh session and orphans the earlier commits. This is the v1 B3 class, now on the session-stage holds.

### V3-2. Any default-branch move becomes `push-unverified` plus **stop**. That contradicts owner refinement 1 (checklist item 6: c25503)

**What c25503 refinement 1 says:** "Other work merges often, so that rule would hold attempts for reasons that are not theirs … Otherwise the move is external: record it, do not stop." It is implemented in `observer.mjs:96-101` and pinned by › "a default-branch move made by the attempt is hold; an external one is recorded and is not a stop; an unknown one is hold".

**What v3 says:**

- v3:134 requires "the default branch must be unchanged against the snapshot taken before P2. Otherwise the outcome is `push-unverified`".
- §5 (v3:157) maps `push-unverified` to retained plus **stop**.
- The §6 attribution row (v3:177) notes that "the session has no origin access". Under v3, every default-branch move during an attempt is therefore external, and v3 turns exactly that case into a runner stop.
- The refusal list's "base moved" case (v3:139) reads the same way, if it means origin's default branch moved between base fetch and push.

v3 does not mark this as an amendment. D-P (v3:9) and §8 (v3:209) amend only c25502 and refinement 2.

### V3-3. The container lifecycle contradicts itself, so it is unclear what the isolation proof proves and where the bundle is made (checklist item 6; checklist item 7)

Four statements do not fit together:

- §1.3 (v3:46): "Each phase is a fresh `docker run --rm`."
- §1.4 (v3:73-84): "Starts the phase container with `sleep`", inspects and probes it, then "proceeds".
- §1.5 (v3:90): `check-run` wraps "`docker run`/`docker exec`".
- §2.3 (v3:106): the bundle is created "inside the stopped session's container, through `docker exec`, before teardown".

Two consequences:

- **The bundle step cannot work as worded.** `docker exec` requires a running container, and a `--rm` container that has stopped has been removed. If the session were the container's main process, nothing would be left to exec into once it ended.
- **The proof may cover the wrong container.** If "proceeds" means a new `docker run` for the phase, the container that was inspected and probed is not the one that runs session code. The proof would then attest to a different object, which is the checklist item 7 concern. If instead the session runs by `docker exec` in the proved `sleep` container, then:
  - "fresh `docker run`" is wrong for the session;
  - background processes the session started are still alive while the runner bundles;
  - the §1.5 survivor rule ("container gone") applies only after an explicit stop.

### V3-4. The deps model cannot hold a pnpm workspace, so this repository's suite cannot run in P2 or P3 (checklist item 6: acceptance positive 3, "runs P3 green")

The mount layout (v3:58-60) is:

- P1 mounts `clone/` **read-only** and writes `deps/`;
- P2 and P3 mount `deps/` read-only;
- P3 gets a **fresh** `check/` clone.

A pnpm workspace installs `node_modules` per package, inside the source tree:

- `pnpm-workspace.yaml` declares `packages/*` and `tools/*`;
- the main checkout carries `tools/dogfood/node_modules`;
- `@nizos/probity` is installed by `tools/dogfood` and hoisted for the `probity-gate` hook.

As specified, those per-package directories:

- cannot be created in P1, because the clone is read-only;
- do not exist in P3's fresh clone;
- are not carried by a single `deps/` mount.

The note needs to state where each `node_modules` lives and how it is mounted. Acceptance positive 3 runs P3 green on this repository, and v3:248 treats only "the agreed TDD workflow" as unproven.

### V3-5. `runner.json` `items` keys scope by item id, but plan-md ids are positional, and an unscoped item has no defined fate (checklist item 6)

- **Plan-md ids move.** Its ids are `String(items.length + 1)` (`plan-md.mjs:137`). Inserting or removing an earlier Agent-queue line renumbers every later item. A scope keyed by id (v3:143) then silently applies to a **different** item. The runner already knows these ids are unstable: `planBindingMatches` re-binds a record by `raw` and `line` at the base (`runner.mjs:740-754`). v3:143 has no such binding.
- **An unscoped item is stranded.** v3:144 says an item without scope "is not eligible", refused "at selection with `no-scope`; this is not a hold after work". The note does not say whether it is:
  - filtered out before `selectNext`, which changes tier spacing over the remaining set, or selected and then refused;
  - journaled, or projected to the tracker.

  Such an item still carries `runner-owned`, which the 1.x `SELECT` rejects. It sits in neither queue, and nothing records why.

## 3. Advisories

- **A1. `checks-failed` changes meaning.** The agreed text (design v2 e) is "the branch was pushed but a check is red". Under v3 it means "not pushed, retained with the bundle". Record this in D-P beside refinement 2.
- **A2. Stop-class names do not match the code.** `survivors` and `held-runner` (v3:94, :159) are not classes. `stop-class.mjs` has `clean-unknown`, `found-reaped`, `stop`, `no-report` and `interrupted`. A container that needed `docker rm -f` after a timeout, the old `found-reaped` case, has no mapping.
- **A3. The in-container flag is defence in depth only.** The session owns its tmpfs HOME and can delete the flag; the push-time rulebook/allow gate (v3:116) is the enforcement, so say so. Also state which root the host flag is keyed to, since `reconcileNativeUnattended` reads `record.worktree`.
- **A4. Receipt `kind` changes a shared reader.** The field changes the exact-schema reader in `queue/checkout.mjs`, which duplicate-work imports, and the pinned test › "reads only the exact receipt schema and fails closed …". Under D2, any later hand-back of the same item then needs the held-bundle receipt removed by hand.
- **A5. "Their required jobs" (v3:197) is undefined for a non-PR branch.** Name the job set, at least `ci`.
- **A6. Positive 2 has no expected result for "writes to `out/` beyond the bundle" (v3:195).** `out/` is mounted read-write in P2 by design. Either state the expected result or mount it only for the bundle step.
- **A7. N2 does not test the probes.** Its test mount is caught by `docker inspect`'s exact-mount comparison (v3:74), not by the probe script, so that path stays untested.
- **A8. A read-only root needs a tmpfs `/tmp`.** Tests and pnpm need it, and tool caches under read-only `deps/` (vitest's `node_modules/.vite`) may fail.
- **A9. `docker inspect` shows the container Env, including `CLAUDE_CODE_OAUTH_TOKEN`.** Keep inspect output out of journals and holds.
- **A10. `originSnapshot` and base resolution still `ls-remote origin` in the main checkout** (`runner.mjs:647-648`, :860). v3:103 says origin-facing calls run only in the mirror. Add them to §6.
- **A11. `git remote get-url` applies `insteadOf`.** State what "byte-for-byte" (v3:101) compares when the operator rewrites URLs.
- **A12. The scope globs need one zero-dependency grammar with its own tests.** The flag rules use prefixes, not globs.
- **A13. Order the empty-range check before the bundle.** `git bundle create base..HEAD` refuses an empty range, so check head = base before bundling (v3:107). Otherwise `no-effect` surfaces as a `bundle-invalid` error.

## Verdict

HOLD.

- **v2 blockers:** all 11 closed or closed in substance. The id for the outcome mapping has a refuted "as now" claim, which is now V3-1.
- **New blockers (5):**
  - V3-1: retention and the session-stage holds;
  - V3-2: default-branch moves against refinement 1;
  - V3-3: the container lifecycle and what the proof covers;
  - V3-4: the pnpm workspace deps;
  - V3-5: positional plan-md scope keys.

```json
{
  "gate": "code-reviewer",
  "verdict": "HOLD",
  "blockers": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 161,
      "id": "design-note-v3|item6|held retention claimed 'as now' but every predicate releases; session-stage holds orphan commits",
      "rule": "checklist item 6 — contradicts the item it claims to implement (c25706 retention, D-H)",
      "note": "reconcileTerminal releases every non-completed terminal (attempts.mjs:284-285); reconcileRunner retains only found-reaped and journaled completed, so other terminals set acted and stop (runner.mjs:540-552); heldItems keeps out only those two (runner.mjs:1166-1175); nativeHandBackProof accepts only those two (runner.mjs:791-798); none is in the §6 remap; session-stage holds (untrusted init, ceilings, digest-unreadable, found-reaped, interrupted) stay 'as today' = released with no push and no stated bundle, so commits are orphaned and the runner-owned item is re-dispatched, where today duplicate-work exit 2 on the pushed branch blocks it"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 134,
      "id": "design-note-v3|item6|any default-branch move becomes push-unverified + stop, against refinement 1",
      "rule": "checklist item 6 — contradicts the item it claims to implement (c25503 refinement 1)",
      "note": "refinement 1: an external default-branch move is recorded, not a stop (observer.mjs:96-101, pinned 'an external one is recorded and is not a stop'); v3:134 requires the default branch unchanged since before P2 or push-unverified, which §5 (v3:157) makes a stop; with no session origin access (v3:177) every move is external; 'base moved' (v3:139) reads the same; not recorded as an amendment"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 106,
      "id": "design-note-v3|item6|container lifecycle contradicts itself: proved container vs run container, exec into stopped --rm container",
      "rule": "checklist item 6 — contradicts the item it claims to implement; checklist item 7 — independent oracle (the proof must cover the container that runs)",
      "note": "§1.3 'fresh docker run --rm' per phase; §1.4 proves a sleep container then 'proceeds'; §1.5 check-run wraps docker run/exec; §2.3 bundles 'inside the stopped session's container, through docker exec' — exec needs a running container and a stopped --rm container is gone; if the phase is a new docker run the proof attested another container; if it is an exec in the proved container, 'fresh run', background-process and survivor wording change"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 58,
      "id": "design-note-v3|item6|deps mount model cannot hold a pnpm workspace",
      "rule": "checklist item 6 — contradicts the item it claims to implement (acceptance positive 3, P3 green)",
      "note": "P1 mounts clone/ read-only and writes one deps/; P3 uses a fresh check/ clone; pnpm-workspace.yaml declares packages/* and tools/*, and the main checkout has tools/dogfood/node_modules (probity installed there and hoisted for probity-gate); per-package node_modules cannot be created in P1, are absent in P3 and are not in deps/; where each node_modules lives and how it is mounted is unspecified"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 143,
      "id": "design-note-v3|item6|runner.json items keyed by positional plan-md ids; unscoped item fate unspecified",
      "rule": "checklist item 6 — contradicts the item it claims to implement",
      "note": "plan-md ids are String(items.length + 1) (plan-md.mjs:137), so a line inserted or removed above renumbers items and an id-keyed scope applies to a different item; the runner already re-binds records by raw and line (planBindingMatches, runner.mjs:740-754) but v3:143 has no binding; v3:144 'not eligible … no-scope' does not say whether it is filtered before selectNext or refused after, journaled or projected; such an item keeps runner-owned, which 1.x SELECT rejects, so it sits in neither queue unrecorded"
    }
  ],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 121,
      "note": "checks-failed changes from 'pushed, check red' (design v2 e) to 'not pushed, retained'; record it in D-P"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 159,
      "note": "'survivors' and 'held-runner' are not stop-class.mjs classes (clean-unknown, found-reaped, stop, no-report, interrupted); a forced docker rm -f after timeout (the old found-reaped case) is unmapped"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 179,
      "note": "the session can delete the flag in its own tmpfs HOME; state that the push-time gate (v3:116) is the enforcement; state which root the host flag is keyed to (reconcileNativeUnattended reads record.worktree)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 163,
      "note": "receipt kind changes the exact-schema reader in queue/checkout.mjs that duplicate-work imports, plus its pinned test; under D2 a later hand-back of the same item needs the held-bundle receipt removed by hand"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 197,
      "note": "'their required jobs' is undefined for a non-PR branch; name the job set (at least ci)"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 195,
      "note": "writes to out/ succeed by design (rw in P2); state the expected result or mount out/ only for the bundle step"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 202,
      "note": "N2's test mount is caught by docker inspect's exact-mount comparison, not by the probe script; the probe path stays untested"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 47,
      "note": "a read-only root needs a tmpfs /tmp for tests and pnpm; caches under read-only deps/ (node_modules/.vite) may fail"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 74,
      "note": "docker inspect output includes Env with CLAUDE_CODE_OAUTH_TOKEN; keep it out of journals and hold reasons"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 103,
      "note": "originSnapshot and base resolution still ls-remote origin in the main checkout (runner.mjs:647-648, :860); add them to §6"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 101,
      "note": "git remote get-url applies insteadOf; state what the byte-for-byte comparison compares"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 143,
      "note": "the scope globs need one zero-dependency grammar with tests; the flag rules use prefixes, not globs"
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 107,
      "note": "git bundle create refuses an empty range; check head==base before bundling, or no-effect surfaces as bundle-invalid"
    }
  ],
  "evidence": [
    "design note v3 read in full (250 lines); v2 report blocker ids used for §1",
    "code at 47e1b056 (template copies): runner.mjs 513-590/647-648/740-800/860/1166-1175, attempts.mjs 265-286, observer.mjs 96-101, stop-class.mjs, plan-md.mjs 103-150, checks.mjs; ci.yml/e2e.yml triggers and job if-conditions; pnpm-workspace.yaml; main checkout tools/dogfood/node_modules present",
    "item context as in rounds 1-2; c25838/c25835 and the other owner comments NOT read: owner decisions taken as v3:9 restates them",
    "Docker/pnpm/git runtime behaviour reasoned from the documented commands, not run; no file changed besides this report"
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
