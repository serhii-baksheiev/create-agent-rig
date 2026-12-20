import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';
export default Plugin.define({
  id: 'rig.probe',
  async setup(ctx) {
    appendFileSync(LOG, JSON.stringify({ at: 'setup' }) + '\n');
    await ctx.tool.hook('execute.before', (event) => {
      const input = JSON.parse(
        JSON.stringify(event.input ?? null, (k, v) =>
          typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '…' : v,
        ),
      );
      appendFileSync(
        LOG,
        JSON.stringify({
          id: event.id,
          tool: event.tool,
          agent: event.agent,
          session: event.sessionID,
          input,
        }) + '\n',
      );
    });
  },
});
