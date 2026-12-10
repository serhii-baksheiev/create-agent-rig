# RP-570 — passive Codex observation compatibility

**Scope:** 2026-12-10, read-only classification only. This report does not run a
model, open a Codex/Claude session, read an account, authentication store,
settings, rollout database, or raw transcript. It is not a runtime-acceptance
claim and does not estimate savings, subscription quota consumption, or causal
effects.

## Bounded evidence

| Source             | What was checked                                                     | Result and limit                                                                                                                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native PATH CLI    | `command -v codex`, `codex --version`, `codex --help`                | The shell resolved a local CLI reporting `codex-cli 0.175.0`. Help establishes only the local CLI interface; it is not a model/provider observation.                                                                                                                                                              |
| Declared SDK       | `tools/dogfood/package.json:5-8`; `pnpm-lock.yaml:400-407,1782-1793` | The repository declares and resolves `@openai/codex-sdk`/`@openai/codex` `0.161.0`. The installed workspace package manifest at `tools/dogfood/node_modules/@openai/codex-sdk/package.json` also reports `0.161.0`; no SDK invocation was run. This is **not** evidence of the selected binary or an actual host. |
| Existing reader    | `.claude/scripts/token-report.mjs:3-45,56-115,531-538,2119-2184`     | A deterministic, read-only run-journal reader accepts `--since`, optional `--runs`, and `--json`; it groups declared model/effort and Codex usage without summing across harnesses. Absent numeric fields become `null`, not zero. It refuses an unconstrained window.                                            |
| Closed aggregate A | `tools/experiments/rp615/evidence/codex-hooks-trusted-main.json`     | 1,792 bytes; native closed aggregate/schema metadata only. It records a Codex `exec --json` mode and aggregate usage keys for model, input, cache read, output, and turns. It does not identify the executable version/host, session identity, agent role, reasoning, or compaction.                              |
| Closed aggregate B | `tools/experiments/rp615/evidence/codex-quota.json`                  | 987 bytes; closed aggregate of persisted rate-limit event fields. It exposes a quota-percent, window, and reset shape, but its own reading says the attempted runs cannot yield per-attempt quota cost at that precision. No raw rollout was read.                                                                |

Only those two closed artifacts were opened; each is below the 2 MiB limit.
The named external RP-539 baseline-script directory was absent, so no external
script was read. The supplied RP-567/RP-539 context is treated as historical
direction, not current runtime evidence.

## Identity and mode matrix

| Surface / mode                          | Identity status                                                               | What can be concluded                                                                                                                | Cell               |
| --------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| PATH CLI, native `--version` / `--help` | Actual executable on this shell: `codex-cli 0.175.0`                          | The PATH-selected CLI and its documented local command surface were observed. No model request was made.                             | **PASS**           |
| SDK dependency                          | Declared/resolved and installed workspace package `0.161.0`; no SDK execution | A lockfile is not an SDK-selected executable, and neither is evidence of the binary an SDK would select at runtime.                  | **NOT OBSERVABLE** |
| Actual execution host/version           | No passive host/version field in the two bounded aggregates                   | The closed hook aggregate shows a historical mode, not the current machine's executable identity.                                    | **NOT OBSERVABLE** |
| Closed `exec --json` aggregate          | Version omitted; mode recorded                                                | The aggregate safely establishes field-shape availability only. It does not establish live provider behavior or delivery acceptance. | **PASS**           |

Vendor material was consulted only to avoid conflating integration layers: the
[Codex platform overview](https://developers.openai.com/blog/codex-as-a-platform)
describes CLI, SDK, and app-server as distinct surfaces (read 2026-12-10).
That documentation does not upgrade any row above into runtime proof.

## Signal / reader compatibility matrix

`PASS` means a bounded existing source can safely carry the named signal;
`FAIL` means no such source was found in scope; `NOT OBSERVABLE` means the
source can name or potentially carry it but this passive evidence did not.

| Signal              | Existing safe source / export                                 | Cell                | Boundary                                                                                                                          |
| ------------------- | ------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Input/output tokens | Closed aggregate A; reader Codex counters                     | **PASS — observed** | Token counters are usage, not subscription quota.                                                                                 |
| Cached input        | Closed aggregate A; reader `cachedInputTokens`                | **PASS — observed** | A cached-input counter is only that token class, not a quota share.                                                               |
| Reasoning output    | Reader `reasoningOutputTokens`                                | **NOT OBSERVABLE**  | Eligible schema field, absent from the two bounded artifacts; reasoning may be an output subset.                                  |
| Quota percent       | Closed aggregate B                                            | **PASS — observed** | No per-attempt attribution, conversion, savings, or token-to-quota relation follows.                                              |
| Window              | Closed aggregate B                                            | **PASS — observed** | A window field alone does not provide an exclusive measurement window.                                                            |
| Reset               | Closed aggregate B                                            | **PASS — observed** | Reset metadata alone does not establish provider/account attribution.                                                             |
| Session identity    | Reader can group a controller/run journal record              | **NOT OBSERVABLE**  | Neither bounded artifact safely supplied a joinable native session identifier.                                                    |
| Agent role          | Reader groups `agentType` from `dispatch-start`               | **NOT OBSERVABLE**  | No bounded aggregate linked native activity to a Rig role; main-thread activity is not autonomy.                                  |
| Compaction          | No current reader/aggregate field found in scope              | **FAIL**            | Do not infer it from turn completion or token counters.                                                                           |
| Safe storage/export | Reader's constrained `--runs` + `--since` and `--json` output | **PASS — eligible** | The report reader is safe only for a checkout run directory; it deliberately avoids personal/global configuration (`:2119-2133`). |

Counts over the ten inventory cells: **eligible 9; observed 5; unknown/not
observable 4; fail 1.** `eligible` is a source-capability count, not a claim
that all values are present in one run. Analysis/model overhead is **UNKNOWN**;
passive reads are not evidence of zero model cost.

## Safe observation recipe for RP-577

1. Revalidate the target checkout, exact head, item ownership, reader source
   hash, and the PATH CLI identity separately. Record PATH identity, SDK
   declaration, and actual execution host/version as three distinct fields.
2. Use only a closed, explicitly bounded run directory owned by that checkout.
   Run the existing reader with a real ISO `--since`, explicit `--runs`, and
   `--json`; retain only its aggregate output in the ignored run evidence.
   Do not substitute a home-directory history, database, settings, or raw
   transcript when the reader reports unavailable data.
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

The controller rechecked workspace installation after the frozen offline install. The root package link is absent, but the installed dogfood workspace SDK manifest is present; package presence still does not identify an actual SDK-selected executable or host.

## Reproducibility ledger

- Head: `b3e619d642e0c52c7b8445b1f3455274fcebc3bd`
- Date: 2026-12-10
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

Last verified step: the constrained reader interface, PATH CLI identity, and
two aggregate schemas were inspected without an active provider probe. Remaining
shared budget and reviewer/gate outcome are owned by the controller.
