import { Plugin } from '@opencode/plugin';
import { appendFileSync, existsSync } from 'node:fs';
const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';
const MARK = process.env.RIG_PROBE_MARK ?? '/nonexistent';
const SRC = import.meta.url;
const log = (o) => appendFileSync(LOG, JSON.stringify({ t: Date.now(), src: SRC, ...o }) + '\n');
export default Plugin.define({
  id: 'probe.rig-guard',
  async setup(ctx) {
    log({ at: 'setup', pid: process.pid, cwd: process.cwd() });
    await ctx.tool.hook('execute.before', (event) => {
      const accepted = existsSync(MARK);
      log({ at: 'call', id: event.id, tool: event.tool, accepted });
      if (!accepted) throw new Error('rig-guard: session not accepted yet');
    });
  },
});
