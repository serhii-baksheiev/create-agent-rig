import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';
const log = (o) => appendFileSync(LOG, JSON.stringify(o) + '\n');

export default Plugin.define({
  id: 'rig.probe',
  async setup(ctx) {
    let mcp;
    try {
      mcp = Object.keys(ctx.mcp);
    } catch (e) {
      mcp = String(e);
    }
    log({
      at: 'setup',
      js: true,
      execPath: process.execPath,
      versions: process.versions.node ?? null,
      bun: process.versions.bun ?? null,
      mcp,
      location: ctx.location,
      pid: process.pid,
      ppid: process.ppid,
    });
    await ctx.tool.hook('execute.before', (event) => {
      const r = spawnSync(
        'node',
        [
          '-e',
          "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const p=JSON.parse(d);if(JSON.stringify(p).includes('FORBIDDEN')){process.stderr.write('child says no');process.exit(2)}})",
        ],
        {
          input: JSON.stringify({ tool: event.tool, input: event.input }),
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      log({
        at: 'execute.before',
        id: event.id,
        tool: event.tool,
        agent: event.agent,
        info: event.info,
        codemode: event.codemode,
        child: { status: r.status, err: r.error?.code ?? null, stderr: r.stderr },
      });
      if (r.status === 2) throw new Error('rig-guard: ' + r.stderr);
    });
  },
});
