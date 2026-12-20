import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';
const log = (o) => appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n');
const shape = (v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x]))
    : typeof v;
export default Plugin.define({
  id: 'probe.rig-guard',
  async setup(ctx) {
    log({ at: 'setup', cwd: process.cwd() });
    await ctx.tool.hook('execute.before', (event) => {
      const input = event.input ?? event.args ?? event.params;
      log({
        at: 'call',
        tool: event.tool,
        eventKeys: Object.keys(event),
        inputShape: shape(input),
        workdir: input && typeof input.workdir === 'string' ? input.workdir : null,
        command: input && typeof input.command === 'string' ? input.command : null,
      });
    });
  },
});
