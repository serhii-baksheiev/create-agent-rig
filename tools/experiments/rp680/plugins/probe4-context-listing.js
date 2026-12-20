import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';
const log = (o) => appendFileSync(LOG, JSON.stringify(o) + '\n');
export default Plugin.define({
  id: 'rig.probe',
  async setup(ctx) {
    const out = {
      at: 'setup',
      tool: Object.keys(ctx.tool),
      session: Object.keys(ctx.session),
      permission: Object.keys(ctx.permission),
      plugin: Object.keys(ctx.plugin),
      event: Object.keys(ctx.event),
    };
    for (const [k, f] of [
      ['tools', () => ctx.tool.list?.()],
      ['mcp', () => ctx.mcp.list?.()],
      ['plugins', () => ctx.plugin.list?.()],
    ]) {
      try {
        const v = await f();
        out[k] = Array.isArray(v) ? v.map((x) => x?.name ?? x?.id ?? x) : v;
      } catch (e) {
        out[k] = 'ERR ' + String(e).slice(0, 200);
      }
    }
    log(out);
  },
});
