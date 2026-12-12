# RP-646 — passive/offline CI topology assessment

## Decision

**No topology change is recommended.** Preserve the current governed HOLDs and
the five required Node 22 checks (`ci`, `windows-smoke`, `e2e`,
`windows-e2e`, `macos-e2e`); Node 24/26 remain optional, visible matrix
coverage rather than a waiver. There is no evidence for changing sharding,
workers, or timeouts. Comparative configurations used: **0 of 2**.

This is a source-bound, offline report only; it is neither a completion nor a
review verdict.

## Method and limits

I read retained GitHub job/run metadata, the current workflow/check contract,
and retained diagnoses for RP-544, RP-601, RP-640, and RP-641. I neither
dispatched nor retried CI, changed source/configuration, fetched another
CI-provider record, or read/dumped raw private logs. Runs with different heads,
triggers, and fixture contents are observational evidence, **not controlled
topology comparisons**.

CPU, RAM, disk, network, billed cost, queue-phase timing, and per-step timing
are **UNKNOWN** unless explicitly listed below. A completed job duration is not
runner cost; absent data is not zero. Retained local scheduled summaries are
nonportable evidence only and are deliberately not reproduced here.

## Evidence

| Head / trigger / source                                                                                                                                                                                                                             | OS / Node / job                                                                                                                                                                                                                                                                    | Test or observed condition                                                                                               | Error/result                                                                                                                                                       | Duration                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| [`845a60d`](https://github.com/serhii-baksheiev/create-agent-rig/commit/845a60d8a8bff180ddd6247774618d9a0182195f) / scheduled [`48852925563`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48852925563)                        | Windows / 26 / [`150222934532`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48852925563/job/150222934532)                                                                                                                                                    | `guard-secret-file.test.ts`, real credential-alias case                                                                  | 15 s timeout; compare with RP-641's **revalidation failure** timeout family, not its passing cleanup fixture                                                       | UNKNOWN (suite elapsed and file counts not independently re-extracted) |
| same scheduled run                                                                                                                                                                                                                                  | macOS / 22 / [`150222935059`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48852925563/job/150222935059)                                                                                                                                                      | `git-install.test.ts`, local git + `npx` install                                                                         | `npm` E404 for `eslint-scope@9.1.3`; 7,603 pass / 106 skip / 1 fail                                                                                                | UNKNOWN (suite elapsed and file counts not independently re-extracted) |
| same scheduled run                                                                                                                                                                                                                                  | macOS / 26 / [`150222934852`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48852925563/job/150222934852)                                                                                                                                                      | same test                                                                                                                | same E404; 7,603 pass / 106 skip / 1 fail                                                                                                                          | UNKNOWN (suite elapsed and file counts not independently re-extracted) |
| [`1877d953`](https://github.com/serhii-baksheiev/create-agent-rig/commit/1877d95317ddc6d083a764cb40c54a0d8895ac80) / manual full platform [`48825539222`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48825539222)            | Windows / required 22 / [`150125648817`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48825539222/job/150125648817); Windows / optional 24 / [`150125648954`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48825539222/job/150125648954) | Node 22: six failures detailed below; Node 24: `queue-claim-verified` (1) and `duplicate-work` (8), exact errors UNKNOWN | both Windows jobs failed; macOS 22/24/26 jobs were cancelled with no runner/steps/error assertion, so their cause is UNKNOWN                                       | UNKNOWN                                                                |
| [`9a027470`](https://github.com/serhii-baksheiev/create-agent-rig/commit/9a027470c8db7a9bd64d37132753a25d4b3e55e1) / historical manual full platform [`48772476808`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48772476808) | Linux, macOS, Windows / 22, 24, 26 / all 9 jobs                                                                                                                                                                                                                                    | RP-544 isolated the prior grouped macOS owner cases without changing timeout policy or concurrency                       | all 9 jobs success (retained historical verification; not current proof)                                                                                           | run 21:59; aggregate completed jobs 115:31                             |
| [`aeff534b`](https://github.com/serhii-baksheiev/create-agent-rig/commit/aeff534b919e2bffd0178333bfd1a63e4ae8c2d9) / E2E [`48734525878`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48734525878)                             | Windows / required 22 / [`149811594657`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48734525878/job/149811594657)                                                                                                                                           | eight concurrent gate-round callers                                                                                      | one `EPERM` opening fixture `gate-rounds.json`; retained diagnosis: product concurrency defect; file holder/transience UNKNOWN                                     | UNKNOWN                                                                |
| [`d8462732`](https://github.com/serhii-baksheiev/create-agent-rig/commit/d8462732db9ae95f557c05ebeb517160878c08ee) / E2E [`48733227602`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48733227602)                             | Windows / required 22 / [`149807315085`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48733227602/job/149807315085)                                                                                                                                           | `duplicate-work.test.ts`                                                                                                 | eight failures: two 15 s timeouts, one unverifiable result, five empty-stdout parses; retained diagnosis INCONCLUSIVE                                              | UNKNOWN                                                                |
| [`46c5322b`](https://github.com/serhii-baksheiev/create-agent-rig/commit/46c5322b51b35724c0e5c64dc733d3b1edc2bd0b) / E2E [`48848006378`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48848006378)                             | Windows / optional 26 / [`150205590815`](https://github.com/serhii-baksheiev/create-agent-rig/actions/runs/48848006378/job/150205590815)                                                                                                                                           | `revalidate.test.ts` and `revalidation-evidence.test.ts`                                                                 | eleven unchanged 15 s timeouts; changed cleanup fixture 19/19 pass; 8/9 full jobs and all five required Node 22 jobs passed; diagnosis INCONCLUSIVE, governed HOLD | UNKNOWN                                                                |

RP-544's retained Windows 22 diagnosis identifies six failures at
`1877d953`: `queue-jira.test.ts:793` (the transition-POST no-retry case)
timed out after 17.571 s against its 15 s limit;
`queue-jira.test.ts:1057` (request cap) expected three calls and observed
four; and `revalidate.test.ts:615/:631/:649/:1020` exceeded 15 s. Vitest
also reported an unexpected worker exit with code 1 while reporting
`probity-gate`. The overall diagnosis is **INCONCLUSIVE**. Between
`9a027470` and `1877d953`, Git records only one added decision-JSONL line;
there was no source change to explain the different results. Windows 24's
nine retained failures have no authorized detailed log capture here, so
their exact errors remain UNKNOWN.

These are different observations from RP-640's counter-file `EPERM`.
RP-641 overlaps the revalidation file/category, but a common mechanism is
unproved. No hosted-runner instability is established.

The scheduled Windows and macOS failures have **no established common cause**.
The macOS jobs ran their normal `pnpm test` step and failed there; they were not
zero-step/capacity cancellations. Conversely, RP-640's classified product race
must not be relabelled as hosted-runner capacity, and the RP-601/RP-641 timeout
families lack the child/stage evidence needed to classify them. The four
existing PR sources remain evidence, not merge authority:
[PR #566](https://github.com/serhii-baksheiev/create-agent-rig/pull/566) at
[`aeff534b`](https://github.com/serhii-baksheiev/create-agent-rig/commit/aeff534b919e2bffd0178333bfd1a63e4ae8c2d9);
[PR #567](https://github.com/serhii-baksheiev/create-agent-rig/pull/567) at
[`d8462732`](https://github.com/serhii-baksheiev/create-agent-rig/commit/d8462732db9ae95f557c05ebeb517160878c08ee);
[PR #568](https://github.com/serhii-baksheiev/create-agent-rig/pull/568) at
[`1877d953`](https://github.com/serhii-baksheiev/create-agent-rig/commit/1877d95317ddc6d083a764cb40c54a0d8895ac80); and
[PR #569](https://github.com/serhii-baksheiev/create-agent-rig/pull/569) at
[`46c5322b`](https://github.com/serhii-baksheiev/create-agent-rig/commit/46c5322b51b35724c0e5c64dc733d3b1edc2bd0b).

## Current configuration (immutable source)

At [`845a60d`](https://github.com/serhii-baksheiev/create-agent-rig/commit/845a60d8a8bff180ddd6247774618d9a0182195f),
[`ci.yml`](https://github.com/serhii-baksheiev/create-agent-rig/blob/845a60d8a8bff180ddd6247774618d9a0182195f/.github/workflows/ci.yml#L86-L110)
defines Node 22 `windows-smoke` with `pnpm test:smoke --testTimeout=15000
--maxWorkers=2`; [`e2e.yml`](https://github.com/serhii-baksheiev/create-agent-rig/blob/845a60d8a8bff180ddd6247774618d9a0182195f/.github/workflows/e2e.yml#L317-L404)
defines non-PR Node 22 `windows-e2e` as `pnpm test --maxWorkers=2` and
`macos-e2e` as `pnpm test`; [`vitest.config.ts`](https://github.com/serhii-baksheiev/create-agent-rig/blob/845a60d8a8bff180ddd6247774618d9a0182195f/vitest.config.ts#L17-L69)
sets global `maxWorkers: 2`, unit/template `testTimeout: 15000`, and E2E
`testTimeout`/`hookTimeout: 300000` with `groupOrder: 1`. These are current
`845a60d` values only; the historical `9a027470` success above is not used to
assert an identical configuration.

## Diagnostic limits and local permission comparison

The Windows 26 alias fixture contains Git, PowerShell, and Node child stages
without an outer `execFile` deadline or cancellation. This is a risk in the
fixture's bounds, not proof of which stage exceeded the observed test budget.
The queue-Jira fixture shares a call list and global fetch stub, restored in
`afterEach`. A late operation interfering with a subsequent case is a
hypothesis, not an established origin for the fourth request. Any future
owning-task trace should reuse existing helpers and record only local stub
generation, request ordinal, method, and abort state; no raw URL or body is
needed. No new tracing framework or source change is proposed here.

The controller's unauthenticated HEAD observation, with curl user configuration
disabled, received HTTP 200 in 0.040949 s at approximately 07:21 UTC on
2026-12-12 for the exact `eslint-scope@9.1.3` tarball URL present in both
macOS captures. This establishes reachability at that observation only.
It does not explain either historical E404 or admit an unchanged retry.
Scheduled suite elapsed and file counts are UNKNOWN in this report because
they were not independently re-extracted from the retained captures.

A separate local manual DoD invocation reported 55 failures across 12 files
(7,426 passed, 105 skipped); its complete failure identities were not retained.
It is not hosted-CI evidence. A single existing isolated case,
`unattended-flag.test.ts` › "keeps concurrent worktrees separate and clears
only the current checkout record", failed in default tool scope with
`EPERM` opening its own temporary scoped real-home flag. The same case
passed once under normal narrow approval for those owned temporary writes;
no source, permissions, sandbox, trust, or configuration changed.
The existing `check-run` receipts retain full failure output privately:
default-scope exit 1 and approved-scope exit 0, neither timed out.

This comparison establishes a native execution-permission boundary for that
one fixture. It does **not** explain all 55 failures, establish a report
behavior defect, or clear the DoD HOLD. The remaining local failures are
INCONCLUSIVE pending the controller's properly scoped verification; no full
suite or manual Stop-hook retry was performed in this diagnostic stage.

## Recommendation and bounded next evidence

Disposition RP-646 as **no topology change pending narrow diagnostics**. Keep
the existing acceptance/HOLD state: the all-green RP-544 source is historical
evidence, while the later required Windows red and optional Windows 26 red are
not waived. Do not close a mandatory verification issue through this research.

The next deciding evidence is not a CI experiment. The already scoped,
test-only RP-601 capture on a changed head, if its owning task admits it, can
record bounded outer-process state, exit/signal, elapsed time, and
stdout/stderr byte counts for the **RP-601 duplicate-work** family while
preserving deadlines, assertions, race participants, and concurrency. It does
not decide the Windows alias timeout or RP-641 revalidation timeouts. Those two
families separately lack bounded stage/child evidence; the macOS E404 also
needs a separately attributable package-resolution observation. Until those
gaps are closed, none is a topology signal. Only after a measured mechanism
and coverage correspondence may a separately designated (maximum two) CI
comparison be proposed.

## Rollout, rollback, and no-change

There is no rollout: no workflow, Vitest, required-check, dependency, or
provider setting changed. Therefore no rollback is needed. If a later approved
comparison supports a reversible configuration edit, preserve all five Node 22
required checks, optional Node 24/26 semantics, and exact-head coverage; its
rollback is restoration of the current configuration and required-check
contract. This report does not authorize a provider change, timeout increase,
worker/shard adjustment, retry, or test weakening.

## Sources

- Retained passive baseline: `.claude/runs/20261211-controller-primary/rp646-passive-baseline.md`.
- Retained diagnoses/observations: `rp544-9a-verification-complete-comment.txt`,
  `rp601-consolidated-windows-diagnosis.md`,
  `rp640-windows-diagnosis-verbatim.md`, and
  `rp641-optional-windows26-diagnosis.md` in the same run directory.
- Scheduled-run summary: controller event `seq 290`; local supporting evidence
  is nonportable and remains outside this report.
- RP-544 Windows 22 diagnosis: retained controller capture for run `48825539222`,
  job `150125648817`; private and nonportable. Windows 24 exact errors remain UNKNOWN.
- Local permission comparison: `check-result` events 15 and 16 in this task's
  active run; private, nonportable receipts, not hosted-CI or acceptance proof.
