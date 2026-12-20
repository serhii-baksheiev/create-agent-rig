// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "Shape.") — the
// thin OpenCode plugin shell. It holds no decision logic of its own: every
// tool call is translated and handed to `opencode-guard.mjs`, the pure
// module this file delegates to, which is the one place that chain of
// reasoning lives (`.claude/rules/invariants.md`, "one mechanism, one
// implementation").
//
// Measured field names (`tools/experiments/rp680/REPORT.md`, result 2, and
// `tools/experiments/rp680/raw/probe5-write-tools-subagent.plugin.log`): the
// tool-call event this plugin's hook receives carries `tool`, `input`, `id`,
// `agent` and `sessionID`; this plugin reads exactly those.
//
// The checkout is resolved from this file's OWN location — three levels up
// from `.opencode/plugins/rig-guard/` reaches the checkout root — never from
// an environment variable the worktree could set differently
// (Decision 8: "the plugin runs the checkout's copy of that file, not the
// worktree's"). The worktree is this process's own working directory. The
// attempt directory is `RIG_RUN_DIR`, which the OpenCode dispatcher (a later
// slice) sets for the session it starts. With `RIG_RUN_DIR` unset or empty, `setup` returns
// immediately: it registers no hook, writes nothing, and throws nothing —
// the plugin is inert outside a runner attempt. An operator's own OpenCode
// session, opened by hand in this same checkout, is not a runner attempt at
// all and is not judged by this plugin; that is the dispatcher's own
// acceptance gate's job (`docs/decisions/runner-layer.md`, Decision 8), not
// a silent refusal engine for every other use of OpenCode in the checkout.
// This slice ships no dispatcher, so that acceptance-gate check does not
// exist yet.
//
// Limit: the variable is the only signal. It is not the dispatcher's alone —
// the workflow layer's own run journal uses the same name — so an OpenCode
// session opened by hand from a shell that already exports `RIG_RUN_DIR` IS
// judged, and with no acceptance file in that directory every call of it is
// refused. Unset the variable for such a session.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Plugin } from '@opencode/plugin';
import {
  appendRecord,
  defaultRunGuard,
  judgeToolCall,
  loadRecord,
} from '../../../.claude/scripts/runner/opencode-guard.mjs';

const pluginFile = fileURLToPath(import.meta.url);
const checkoutDir = join(dirname(pluginFile), '..', '..', '..');
const worktreeDir = process.cwd();
const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

export default Plugin.define({
  id: 'rig-guard',
  async setup(ctx) {
    const runDir = process.env.RIG_RUN_DIR;
    const hasRunDir = typeof runDir === 'string' && runDir !== '';
    // RP-680 round-2 code review (blocker B2) — with no RIG_RUN_DIR, this is
    // not a runner attempt at all: an operator's own OpenCode session,
    // opened by hand in this checkout, has no such variable. Returning here,
    // before anything is registered or written, is what makes the plugin
    // inert outside a runner attempt (header comment above) rather than a
    // refusal engine for every tool call of every other use of OpenCode in
    // the checkout.
    if (!hasRunDir) return;

    // Set once the load record is attempted below — `undefined` means
    // "nothing went wrong yet", not "nothing was attempted".
    let loadError;

    // RP-680 round-1 review — the hook is registered BEFORE anything else in
    // this function that can throw (the load-record write below). OpenCode
    // does not hold the session's first prompt back until every plugin's
    // `setup` has resolved, so a `setup` that throws before registering its
    // hook leaves every subsequent tool call UNGUARDED rather than failing
    // the session closed. Registering first and catching the load-record
    // write's own failure into `loadError` means the hook is always there,
    // and a load record that could not be written is read inside the hook
    // as a refusal with a reason, never as a skipped registration.
    await ctx.tool.hook('execute.before', async (event) => {
      if (loadError) {
        throw new Error(
          `rig-guard: refused — the load record could not be written: ${loadError.message ?? loadError}`,
        );
      }
      const call = {
        tool: event?.tool,
        input: event?.input,
        id: event?.id,
        session: event?.sessionID,
      };
      const verdict = await judgeToolCall(call, { checkoutDir, worktreeDir, runDir, runGuard });
      if (verdict.decision !== 'allow') {
        throw new Error(verdict.reason ? `rig-guard: refused — ${verdict.reason}` : 'rig-guard: refused');
      }
    });

    try {
      const digest = createHash('sha256').update(readFileSync(pluginFile)).digest('hex');
      await appendRecord(
        runDir,
        loadRecord({ pluginFile, digest, cwd: process.cwd(), pid: process.pid }),
      );
    } catch (error) {
      loadError = error;
    }
  },
});
