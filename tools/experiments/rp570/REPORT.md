# RP-570 — passive Codex observation compatibility

**Observation date:** 2026-12-10. **Delivery revision:** 2026-12-12, read-only
source and prose verification only. The CLI `0.175.0` observations below are
historical; this revision makes no claim about the currently installed CLI or
its runtime compatibility. This report does not run a
model, open a Codex/Claude session, read an account, authentication store,
settings, rollout database, or raw transcript. It is not a runtime-acceptance
claim and does not estimate savings, subscription quota consumption, or causal
effects.

## Bounded evidence

| Source             | What was checked                                                         | Result and limit                                                                                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native PATH CLI    | `command -v codex`, `codex --version`, `codex --help`                    | The shell resolved a local CLI reporting `codex-cli 0.175.0`. Help establishes only the local CLI interface; it is not a model/provider observation.                                                                                                                                                                            |
| Declared SDK       | `tools/dogfood/package.json:5-8`; `pnpm-lock.yaml:400-407,1782-1793`     | The repository declares and resolves `@openai/codex-sdk`/`@openai/codex` `0.161.0`. The installed workspace package manifest at `tools/dogfood/node_modules/@openai/codex-sdk/package.json` also reports `0.161.0`; no SDK invocation was run. This is **not** evidence of the selected binary or an actual host.               |
| Existing reader    | `.claude/scripts/token-report.mjs:3-45,56-115,531-538,755-764,2119-2184` | A deterministic, read-only run-journal reader accepts `--since`, optional `--runs`, and `--json`; it groups declared model/effort and Codex usage without summing across harnesses. Absent numeric fields become `null`, not zero. It refuses an unconstrained window.                                                          |
| Closed aggregate A | `tools/experiments/rp615/evidence/codex-hooks-trusted-main.json`         | 1,792 bytes; closed native aggregate with usage values, configuration hashes, and a bounded stderr tail. It records platform `win32`, Codex `exec --json` mode, and usage keys for model, input, cache read, output, and turns. Executable version, specific host/session identity, role, reasoning, and compaction are absent. |
| Closed aggregate B | `tools/experiments/rp615/evidence/codex-quota.json`                      | 987 bytes; closed aggregate of persisted rate-limit event fields. It exposes a quota-percent, window, and reset shape, but its own reading says the attempted runs cannot yield per-attempt quota cost at that precision. No raw rollout was read.                                                                              |

Only those two closed artifacts were opened; each is below the 2 MiB limit.
The named external RP-539 baseline-script directory was absent, so no external
script was read. The supplied RP-567/RP-539 context is treated as historical
direction, not current runtime evidence.

## Identity evidence

The PATH CLI identity check on 2026-12-10 was **PASS** for `codex-cli 0.175.0`
in `--version` / `--help` mode only. Signal compatibility for that executable
was **NOT OBSERVABLE**: no model request was made. The declared/resolved and
historically installed SDK package `0.161.0` was not executed, so an SDK-selected
binary and its signal compatibility remain **NOT OBSERVABLE** too.

Aggregate A's recorded `exec --json` mode and usage-field shape were **PASS**,
but it omits executable version and specific host identity (**NOT OBSERVABLE**).
Its `win32` platform field does not identify the current machine's executable.
These identity observations do not enter the ten signal-cell counts below.

Vendor material was consulted only to avoid conflating integration layers: the
[Codex platform overview](https://developers.openai.com/blog/codex-as-a-platform)
describes CLI, SDK, and app-server as distinct surfaces (read 2026-12-10).
That documentation does not upgrade any row above into runtime proof.

## Version / mode / signal / reader compatibility matrix

`PASS` means a bounded existing source contains the named signal; `FAIL` means
no such source was found in scope; `NOT OBSERVABLE` means the source can name
or potentially carry it but this passive evidence did not. A reader interface
does not itself establish safe input selection or output retention.

Every reader reference below identifies the source at `b3e619d6`, unchanged at
`e71403ea`, with the full source hash in the ledger. A reader-source inspection
is not a native runtime observation. No signal row is attributed to PATH CLI
`0.175.0` or SDK `0.161.0`; their signal compatibility remains unobserved as
stated above. Unknown versions and modes remain explicit in each row.

| Signal              | Evidence executable version / mode                          | Bounded source / existing reader                                       | Cell                | Boundary                                                                                                                                  |
| ------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Input/output tokens | Version unknown; A: `exec --json`                           | Aggregate A; reader Codex counters at `b3e619d6`                       | **PASS — observed** | Historical counters are usage, not subscription quota.                                                                                    |
| Cached input        | Version unknown; A: `exec --json`                           | Aggregate A; reader `cachedInputTokens` at `b3e619d6`                  | **PASS — observed** | A cached-input counter is only that token class, not a quota share.                                                                       |
| Reasoning output    | Runtime version/mode unobserved; static reader source only  | Reader `reasoningOutputTokens` at `b3e619d6`                           | **NOT OBSERVABLE**  | Eligible schema field, absent from the two bounded artifacts; reasoning may be an output subset.                                          |
| Quota percent       | Version unknown; B: persisted `rate_limits` event aggregate | Aggregate B; no quota field established in the inspected reader        | **PASS — observed** | No per-attempt attribution, conversion, savings, or token-to-quota relation follows.                                                      |
| Window              | Version unknown; B: persisted `rate_limits` event aggregate | Aggregate B; no quota-window field established in the inspected reader | **PASS — observed** | A window field alone does not provide an exclusive measurement window.                                                                    |
| Reset               | Version unknown; B: persisted `rate_limits` event aggregate | Aggregate B; no quota-reset field established in the inspected reader  | **PASS — observed** | Reset metadata alone does not establish provider/account attribution.                                                                     |
| Session identity    | Runtime version/mode unobserved; static reader source only  | Reader controller/run grouping at `b3e619d6`                           | **NOT OBSERVABLE**  | Neither bounded artifact supplied a joinable native session identifier.                                                                   |
| Agent role          | Runtime version/mode unobserved; static reader source only  | Reader `agentType` from `dispatch-start` at `b3e619d6`                 | **NOT OBSERVABLE**  | No bounded aggregate linked native activity to a Rig role; main-thread activity is not autonomy.                                          |
| Compaction          | Runtime version/mode unobserved; static reader source only  | Reader `compactBoundaries`/`compactedRecords` at `b3e619d6`            | **NOT OBSERVABLE**  | Eligible coverage field, absent from the two bounded artifacts; do not infer it from turn completion or token counters.                   |
| Safe storage/export | Runtime version/mode unobserved; reader CLI interface only  | Reader `--runs`, `--since`, `--json` at `b3e619d6`                     | **NOT OBSERVABLE**  | The interface does not confine caller-supplied input or establish a safe output-retention destination; its home guard covers wiring only. |

Counts over the ten inventory cells: **eligible 10; observed 5; unknown/not
observable 5; fail 0.** `eligible` is a source-capability count, not a claim
that all values are present in one run. Analysis/model overhead is **UNKNOWN**;
passive reads are not evidence of zero model cost.

## Safe observation recipe for RP-577

1. Revalidate the target checkout, exact head, item ownership, reader source
   hash, and the PATH CLI identity separately. Record PATH identity, SDK
   declaration, and actual execution host/version as three distinct fields.
2. Before invocation, RP-577 must define and independently verify a closed,
   bounded source directory and an approved retention destination. The reader
   accepts a real ISO `--since`, explicit `--runs`, and `--json`, but does not
   itself confine the supplied directory or establish retention safety. Do not
   replace unavailable data with a home-directory history, database, settings,
   or raw transcript.
3. Preserve `null`/unavailable values and the reader's coverage and harness
   boundaries. Do not sum controller and subagent counters unless the reader
   declares the combination complete; do not combine harnesses.
4. Treat quota/window/reset as separate provider signals. If an active
   measurement is proposed, first obtain an externally controlled exclusive
   provider/account window; otherwise leave attribution and causality
   `NOT OBSERVABLE`.
5. Require an uninvolved review of the exact artifact and evidence manifest.
   A completed turn, historical aggregate, or main-thread record is not an
   accepted delivery or autonomy label.

On 2026-12-10 the controller rechecked workspace installation after the frozen
offline install. The root package link was absent, and the installed dogfood
workspace SDK manifest was present. That historical package-presence check does
not identify an SDK-selected executable or host.

## Evidence ledger

The reader, dependency declarations, lockfile and closed aggregates A/B are
tracked repository sources. Their hashes below were rechecked unchanged on
2026-12-12 against source authority
`e71403eae195e26d12083ba7479967f78e3e8711` after a normal merge. Only the two
named aggregate files were read; their raw source transcripts were not opened.
The local CLI and installed-manifest observations are historical local
evidence, not portable proof of a reader's installation. The supplied item
and context hashes identify private run inputs, which are not included in this
public artifact and cannot be reconstructed from their hashes.

- Observation source head: `b3e619d642e0c52c7b8445b1f3455274fcebc3bd`
- Observation date: 2026-12-10
- Installed workspace SDK manifest SHA-256: `07c20f0c1067f58afe5322fbb3014007e1ad0f3ce512c4b43b6e386d2d9088cb`
- `.claude/scripts/token-report.mjs` SHA-256:
  `0e071cdf8266f3ed378f7c132f5be81872068eb09e85e98d03702e370abfcc9e`
- `tools/dogfood/package.json` SHA-256:
  `288c4c1622b527c10546fce99666934bf526c4b132ca9e10684f1a10014209a2`
- `pnpm-lock.yaml` SHA-256:
  `acba49fb8d6ba9576f5d85ddc107d3206bb72ba259fe4cc2ba99e213d097c79a`
- Aggregate A SHA-256:
  `9167d559064c8206155fafc0252de65932827ae0e6bc3b76485846e318a61777`
- Aggregate B SHA-256:
  `c4c9e348784a3bc90a61e86c6d9f34c7a87d0820de076580e0c6d4ac33253715`
- Supplied item SHA-256:
  `69189a41203302b0529251b88dc8eadb04b6148e0e5e079036753b0ac40c5acc`
- Supplied RP-567/RP-539 context SHA-256:
  `ecee484a429a08eeee9d35f3e064267d6cebd84ddadf0bd879f61b81cbde3036`

Last historical observation: the constrained reader interface, PATH CLI
identity, and two aggregate schemas were inspected without an active provider
probe. Delivery verification rechecked source hashes and aggregate fields, and its
review rescored Compaction from FAIL to NOT OBSERVABLE from the reader's
coverage fields (`token-report.mjs:755-764`), which moved the ten-cell counts
from eligible 9 / fail 1 to eligible 10 / fail 0; it added no provider or quota
observation. Analysis/model overhead and remaining
shared research budget remain **UNKNOWN**; reviewer calls for delivery governance
are separate from research probes.
