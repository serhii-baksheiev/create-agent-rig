# RP-538 Probe 1 — 60-day interruption baseline (2026-10-08..2026-12-07)

Sources: `.claude/runs/*`, `.claude/worktrees/*/.claude/runs/*`,
`journal/2026-10.md`, `journal/2026-11.md` (no `2026-12.md` yet). Detail: `probe1.json`.

## Counts (113 run dirs in window)

| class                                                                     | count | class       | count |
| ------------------------------------------------------------------------- | ----: | ----------- | ----: |
| unknown                                                                   |    45 | interrupted |     4 |
| complete                                                                  |    27 | crashed     |     0 |
| stopped                                                                   |    21 | hung        |     0 |
| HOLD                                                                      |    16 | quota       |     0 |
| No run carries a record proving abnormal process death or a timeout/kill, |
| so crashed/hung/quota are 0, not inferred absences.                       |

## Manual relaunches (same ticket, multiple run dirs)

RP-521 (3: interrupted→stopped(owner handoff)→complete), RP-522 (5, all
HOLD, never completed), RP-524 (2: HOLD→complete), RP-553 (5, recurring
infra-dispatch stops, never completed), RP-554 (2: interrupted→HOLD, never
completed), RP-563 (3: stopped→stopped→complete), RP-562 (2:
stopped(mismatch)→complete), RP-596 (3, never completed), RP-597 (2:
HOLD→complete, own record: "Merged as dabb33d8 PR #541"), RP-598 (2, never
completed).

## Coverage

109/113 dirs had readable events.jsonl/decisions.jsonl; 3 more (2
codex-preflight-blocked stubs + owner-stop-handoff) had readable prose
instead; 1 (20261012-084359-m170) was empty.

## Uncertainty

The 45 "unknown" are dominated by a ~39-run batch (2026-10-10..13) of
gate-round-only dirs (reviewer SHIP verdicts only, no item-closed/run-end,
no journal corroboration) — journal says several of these "remain In
Progress" at the time. Several dirs are byte-identical or snapshot
duplicates of another dir here (same run captured twice); these inherit
the fuller copy's class. Two dirs end 2026-12-07 itself (probe day) with no
terminal record — read as still-open, not interrupted/complete.

## Verdict: PASS

Coverage is sufficient (109/113 readable); every dir gets a class from
stated evidence; main finding is evidentiary thinness (40% unknown),
reported explicitly rather than smoothed over.
