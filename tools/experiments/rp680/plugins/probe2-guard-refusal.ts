import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';

const LOG = process.env.RIG_PROBE_LOG ?? '/dev/null';

export default Plugin.define({
  id: 'rig.probe',
  async setup(ctx) {
    appendFileSync(
      LOG,
      JSON.stringify({
        at: 'setup',
        keys: Object.keys(ctx),
        cwd: process.cwd(),
        env: Object.keys(process.env).filter((k) => /RIG|OPENCODE/.test(k)),
      }) + '\n',
    );
    await ctx.tool.hook('execute.before', (event) => {
      appendFileSync(
        LOG,
        JSON.stringify({
          at: 'execute.before',
          keys: Object.keys(event),
          tool: event.tool,
          input: event.input,
        }) + '\n',
      );
      const text = JSON.stringify(event.input ?? {});
      if (text.includes('FORBIDDEN')) throw new Error('rig-guard: refused by probe rule FORBIDDEN');
    });
  },
});
