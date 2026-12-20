# RP-680 probe material

`REPORT.md` is the result. `plugins/` holds the plugins the probes used, including the ones that turned out not to load.
For probes 2 to 5 each was copied in turn to
`.opencode/plugins/rig-guard/index.{ts,js}` of a scratch repository; probes
6, 7 and 8 used the `probe6-*`, `probe7-*` and `probe8-*` files in the layouts `REPORT.md`
describes. `raw/`
holds what they logged, what the sessions streamed and, for probes 9 and 10, the
output of the commands they ran; `REPORT.md` says which
of those files are hand-made excerpts and which are whole.

To repeat a probe: create a scratch git repository, copy one plugin in under
that name, set `RIG_PROBE_LOG` to a writable file, and run
`opencode run --standalone --format json --model <provider/model> "<prompt>"`.
The prompts are quoted in `REPORT.md`'s evidence rows only by their effect;
the calls they produced are the `input` fields in `raw/`.
