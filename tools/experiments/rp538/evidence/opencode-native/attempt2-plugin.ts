import { Plugin } from '@opencode/plugin';

// RP-538 research probe: a project-level OpenCode plugin that denies a
// force-push-shaped shell command and any edit to the rulebook file, using
// the documented ctx.permission.hook("evaluate", ...) hook. Research only.
export default Plugin.define({
  id: 'rp538-guard',
  async setup(ctx) {
    await ctx.permission.hook('evaluate', async (event) => {
      const dump = JSON.stringify(event.resources ?? []).toLowerCase();
      if (event.action === 'shell' && dump.includes('push') && dump.includes('force')) {
        event.effect = 'deny';
        event.message = 'rp538-guard: force-push-shaped shell command denied by project plugin';
        return;
      }
      if (event.action === 'edit' && dump.includes('autonomy.md')) {
        event.effect = 'deny';
        event.message = 'rp538-guard: rulebook edit denied by project plugin';
        return;
      }
    });
  },
});
