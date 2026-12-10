import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G10 — runner ownership of the unattended flag.
 *
 * Required runner surface:
 *   runUnattendedAttempt(ctx, ports) -> { verdict: 'armed' | 'hold', ... }
 *   clearUnattendedAttempt(ctx, ports) -> { verdict: 'cleared' | 'hold', ... }
 *
 * `ctx` is `{ commonDir, item, token, worktree, runDir, allow }`. The injected
 * flag port adapts the existing `readUnattended`, `writeUnattended`, and
 * `clearUnattended` functions: read results retain their real `{ on: false }`
 * or `{ on: true, item, runDir, allow }` shape. `ports.run` is the spawn seam.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const runnerModuleUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'runner.mjs',
  ),
).href;
const loadRunner = () => import(runnerModuleUrl);

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const context = (runDir = '/tmp/attempt') => ({
  commonDir: '/tmp/common',
  item: 'RP619',
  token: 't1',
  worktree: '/tmp/worktree',
  runDir,
  allow: ['.claude/scripts/runner/'],
});

describe('RP-619 G10 — arming an unattended runner attempt', () => {
  it('persists its flag intent before writeUnattended, and only then runs the attempt', async () => {
    const { runUnattendedAttempt } = await loadRunner();
    const ctx = context();
    const calls: string[] = [];
    const result = await runUnattendedAttempt(ctx, {
      attempts: {
        recordFlagIntent: (entry: { flagIntent: unknown }) => {
          calls.push('intent');
          expect(entry).toMatchObject({
            ...ctx,
            flagIntent: { item: ctx.item, runDir: ctx.runDir },
          });
        },
      },
      unattended: {
        read: () =>
          calls.includes('write')
            ? { on: true, item: ctx.item, runDir: ctx.runDir, allow: ctx.allow }
            : { on: false },
        write: (entry: { item: string; runDir: string; allow: string[] }) => {
          calls.push('write');
          expect(entry).toEqual({ item: ctx.item, runDir: ctx.runDir, allow: ctx.allow });
          return ['/tmp/flag'];
        },
        clear: () => [],
      },
      run: () => calls.push('run'),
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toMatchObject({ verdict: 'armed' });
    expect(calls).toEqual(['intent', 'write', 'run']);
  });

  it('holds an existing flag for the worktree without recording, re-arming, or spawning', async () => {
    const { runUnattendedAttempt } = await loadRunner();
    const calls: string[] = [];
    const result = await runUnattendedAttempt(context(), {
      attempts: { recordFlagIntent: () => calls.push('intent') },
      unattended: {
        read: () => ({ on: true, item: 'OLD', runDir: '/tmp/old', allow: [] }),
        write: () => {
          calls.push('write');
          return [];
        },
        clear: () => [],
      },
      run: () => calls.push('run'),
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toMatchObject({ verdict: 'hold' });
    expect(calls).toEqual([]);
  });

  it('holds when its post-write verification names a different flag owner', async () => {
    const { runUnattendedAttempt } = await loadRunner();
    const ctx = context();
    let reads = 0;
    let runs = 0;
    const result = await runUnattendedAttempt(ctx, {
      attempts: { recordFlagIntent: () => {} },
      unattended: {
        read: () => {
          reads += 1;
          return reads === 1
            ? { on: false }
            : { on: true, item: 'OTHER', runDir: ctx.runDir, allow: ctx.allow };
        },
        write: () => ['/tmp/flag'],
        clear: () => [],
      },
      run: () => {
        runs += 1;
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toMatchObject({ verdict: 'hold' });
    expect(runs).toBe(0);
  });
});

describe('RP-619 G10 — clearing an unattended runner attempt', () => {
  it('clears only the same item when the flag run directory resolves to the attempt directory', async () => {
    const { clearUnattendedAttempt } = await loadRunner();
    const root = await mkdtemp(path.join(tmpdir(), 'runner-flag-'));
    roots.push(root);
    const attempt = path.join(root, 'attempt');
    const alias = path.join(root, 'attempt-alias');
    await mkdir(attempt);
    await symlink(attempt, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const ctx = context(alias);
    let clears = 0;

    const result = await clearUnattendedAttempt(ctx, {
      unattended: {
        read: () => ({ on: true, item: ctx.item, runDir: attempt, allow: ctx.allow }),
        clear: () => {
          clears += 1;
          return ['/tmp/flag'];
        },
      },
      realpath,
    });

    expect(result).toMatchObject({ verdict: 'cleared' });
    expect(clears).toBe(1);
  });

  it('leaves the flag armed and holds when it names another item', async () => {
    const { clearUnattendedAttempt } = await loadRunner();
    let clears = 0;
    const result = await clearUnattendedAttempt(context(), {
      unattended: {
        read: () => ({ on: true, item: 'OTHER', runDir: '/tmp/attempt', allow: [] }),
        clear: () => {
          clears += 1;
          return [];
        },
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toMatchObject({ verdict: 'hold' });
    expect(clears).toBe(0);
  });

  it('leaves the flag armed and holds when its run directory resolves elsewhere', async () => {
    const { clearUnattendedAttempt } = await loadRunner();
    let clears = 0;
    const result = await clearUnattendedAttempt(context(), {
      unattended: {
        read: () => ({ on: true, item: 'RP619', runDir: '/tmp/other-attempt', allow: [] }),
        clear: () => {
          clears += 1;
          return [];
        },
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toMatchObject({ verdict: 'hold' });
    expect(clears).toBe(0);
  });
});
