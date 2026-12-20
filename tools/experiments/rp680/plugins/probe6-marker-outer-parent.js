import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
export default Plugin.define({
  id: 'probe.outer-parent',
  async setup() {
    appendFileSync(
      process.env.RIG_PROBE_LOG ?? '/dev/null',
      JSON.stringify({ at: 'setup', plugin: 'outer-parent' }) + '\n',
    );
  },
});
