import { Plugin } from '@opencode/plugin';
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const LOG = process.env.RIG_PROBE_LOG;
const GUARD = process.env.RIG_PROBE_GUARD;
const log = (o) => appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n');
const run = (bin) =>
  new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(bin, [GUARD], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ bin, threw: String(e.code || e.message) });
    }
    child.on('error', (e) => resolve({ bin, error: String(e.code || e.message) }));
    child.stdin.on('error', (e) => log({ at: 'stdin-error', bin, code: e.code }));
    child.stdout.on('data', (c) => (out += c));
    child.on('close', (code) => resolve({ bin, code, out: out.slice(0, 80) }));
    child.stdin.end('{"x":1}');
  });
export default Plugin.define({
  id: 'probe.async',
  async setup(ctx) {
    log({ at: 'setup', execPath: process.execPath });
    await ctx.tool.hook('execute.before', async (event) => {
      const cmd = String(event.input?.command ?? '');
      log({ at: 'before-await', tool: event.tool, forbid: cmd.includes('FORBID') });
      const viaNode = await run('node');
      const viaExec = cmd.includes('FORBID') ? null : await run(process.execPath);
      await new Promise((r) => setTimeout(r, 400));
      log({ at: 'after-await', viaNode, viaExec });
      if (cmd.includes('FORBID')) throw new Error('probe14: refused asynchronously');
    });
  },
});
