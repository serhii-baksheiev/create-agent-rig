import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
export default Plugin.define({
  id: 'probe.above-git-root',
  async setup() {
    appendFileSync(
      process.env.RIG_PROBE_LOG ?? '/dev/null',
      JSON.stringify({ at: 'setup', plugin: 'above-git-root' }) + '\n',
    );
  },
});
