import { Plugin } from '@opencode/plugin';
import { appendFileSync, existsSync } from 'node:fs';
const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';
const MARK = process.env.RIG_PROBE_MARK ?? '/nonexistent';
const log = (o) => appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n');
export default Plugin.define({
  id: 'probe.rig-guard',
  async setup(ctx) {
    if (process.env.RIG_PROBE_THROW === '1') {
      log({ at: 'setup', plugin: 'rig-guard', throwing: true });
      throw new Error('probe: setup fails');
    }
    let mcp, plugins;
    try {
      mcp = await ctx.mcp.list();
    } catch (e) {
      mcp = { error: String(e) };
    }
    try {
      plugins = await ctx.plugin.list();
    } catch (e) {
      plugins = { error: String(e) };
    }
    log({
      at: 'setup',
      plugin: 'rig-guard',
      pid: process.pid,
      mcp: mcp?.data ?? mcp,
      plugins: plugins?.data ?? plugins,
    });
    await ctx.tool.hook('execute.before', (event) => {
      const accepted = existsSync(MARK);
      log({ at: 'call', id: event.id, tool: event.tool, accepted });
      if (!accepted) throw new Error('rig-guard: session not accepted yet');
    });
  },
});
