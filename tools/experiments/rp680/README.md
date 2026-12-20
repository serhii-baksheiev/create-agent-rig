# RP-680 probe material

`REPORT.md` is the result. `plugins/` holds the four plugins the probes
loaded, each copied in turn to `.opencode/plugins/rig-guard/index.{ts,js}` of
a scratch repository; `raw/` holds what they logged and the reduced streams.

To repeat a probe: create a scratch git repository, copy one plugin in under
that name, set `RIG_PROBE_LOG` to a writable file, and run
`opencode run --standalone --format json --model <provider/model> "<prompt>"`.
The prompts are quoted in `REPORT.md`'s evidence rows only by their effect;
the calls they produced are the `input` fields in `raw/`.
