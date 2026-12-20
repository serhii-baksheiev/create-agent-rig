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

  it("records the attempt's allow list in the flag intent", async () => {
    const { runUnattendedAttempt } = await loadRunner();
    const ctx = context();
    let flagIntent: unknown;
    await runUnattendedAttempt(ctx, {
      attempts: {
        recordFlagIntent: (entry: { flagIntent: unknown }) => (flagIntent = entry.flagIntent),
      },
      unattended: { read: () => ({ on: false }), write: () => [], clear: () => [] },
      run: () => {},
      realpath: async (candidate: string) => candidate,
    });

    expect(flagIntent).toEqual({ item: ctx.item, runDir: ctx.runDir, allow: ctx.allow });
  });

  it('records an empty allow list in the flag intent when the attempt has none', async () => {
    const { runUnattendedAttempt } = await loadRunner();
    const ctx = { ...context(), allow: [] };
    let flagIntent: unknown;
    await runUnattendedAttempt(ctx, {
      attempts: {
        recordFlagIntent: (entry: { flagIntent: unknown }) => (flagIntent = entry.flagIntent),
      },
      unattended: { read: () => ({ on: false }), write: () => [], clear: () => [] },
      run: () => {},
      realpath: async (candidate: string) => candidate,
    });

    expect(flagIntent).toEqual({ item: ctx.item, runDir: ctx.runDir, allow: [] });
  });

  it('never arms or dispatches when writing the flag throws', async () => {
    const { runUnattendedAttempt } = await loadRunner();
    const ctx = context();
    let runs = 0;
    const result = await runUnattendedAttempt(ctx, {
      attempts: { recordFlagIntent: () => {} },
      unattended: {
        read: () => ({ on: false }),
        write: () => {
          throw new Error('disk full');
        },
        clear: () => [],
      },
      run: () => {
        runs += 1;
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result.verdict).not.toBe('armed');
    expect(runs).toBe(0);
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

describe('RP-619 G10 — a failed arming ends the attempt without dispatching', () => {
  it('runAttempt holds with unattended-flag-write-failed and never spawns check-run when writing the flag throws', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP619-write-fails',
      token: 'tok',
      baseSha: 'base-sha',
      branch: 'runner/RP619-write-fails',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null },
      allow: ['AGENTS.md'],
    };
    let checkRunCalls = 0;

    const result = await runAttempt(ctx, {
      child: {
        run: (command: string, args: string[]) => {
          if (command === 'node' && args.includes('duplicate-work.mjs')) return { status: 0 };
          checkRunCalls += 1;
          return { status: 0, pid: 1 };
        },
      },
      git: () => ({ status: 0, stdout: '' }),
      adapter: { comment: () => ({ ok: true }) },
      attempts: {
        acquire: () => ({ ok: true }),
        recordFlagIntent: () => {},
        recordTerminal: () => {},
        reconcileTerminal: () => {},
      },
      unattended: {
        read: () => ({ on: false }),
        write: () => {
          throw new Error('disk full');
        },
        clear: () => [],
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
      },
      now: () => '2026-12-20T00:00:00.000Z',
      journal: { recordEvent: () => {} },
      env: {},
    });

    expect(result.outcome).toBe('hold');
    // RP-685 round 1 (code finding): distinct from unattended-flag-not-owned,
    // the reason the same hold reports when the flag is simply already armed
    // by another attempt rather than unwritable.
    expect(result.reason).toBe('unattended-flag-write-failed');
    expect(result.stop).toBe(true);
    expect(checkRunCalls).toBe(0);
  });
});

describe("RP-685 — terminal records carry the item's own allow list", () => {
  const writeFailureCtx = (allow?: string[]) => ({
    commonDir: '/fake/common',
    item: 'RP685-terminal-allow',
    token: 'tok',
    baseSha: 'base-sha',
    branch: 'runner/RP685-terminal-allow',
    worktree: '/fake/worktree',
    runDir: '/fake/run',
    attemptDir: '/fake/attempt',
    config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null },
    ...(allow === undefined ? {} : { allow }),
  });

  const runWriteFailure = async (ctx: ReturnType<typeof writeFailureCtx>) => {
    const { runAttempt } = await loadRunner();
    const recordCalls: unknown[] = [];
    const appendCalls: unknown[] = [];
    await runAttempt(ctx, {
      child: { run: () => ({ status: 0 }) },
      git: () => ({ status: 0, stdout: '' }),
      adapter: { comment: () => ({ ok: true }) },
      attempts: {
        acquire: () => ({ ok: true }),
        recordFlagIntent: () => {},
        recordTerminal: (entry: unknown) => recordCalls.push(entry),
        reconcileTerminal: () => {},
      },
      unattended: {
        read: () => ({ on: false }),
        write: () => {
          throw new Error('disk full');
        },
        clear: () => [],
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
      },
      now: () => '2026-12-20T00:00:00.000Z',
      journal: {
        recordEvent: () => {},
        hasTerminal: async () => false,
        appendTerminal: (entry: unknown) => appendCalls.push(entry),
      },
      env: {},
    });
    return { recordCalls, appendCalls };
  };

  it("carries the item's own allow list on both the attempts.recordTerminal outcome and the journal appendTerminal event", async () => {
    const { recordCalls, appendCalls } = await runWriteFailure(writeFailureCtx(['AGENTS.md']));

    expect(recordCalls).toEqual([
      expect.objectContaining({ outcome: expect.objectContaining({ allow: ['AGENTS.md'] }) }),
    ]);
    expect(appendCalls).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ allow: ['AGENTS.md'] }),
        }),
      }),
    ]);
  });

  it('carries an empty allow list when the item declares none', async () => {
    const { recordCalls, appendCalls } = await runWriteFailure(writeFailureCtx());

    expect(recordCalls).toEqual([
      expect.objectContaining({ outcome: expect.objectContaining({ allow: [] }) }),
    ]);
    expect(appendCalls).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({ outcome: expect.objectContaining({ allow: [] }) }),
      }),
    ]);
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

  // RP-685 round 1 (code finding) — same item, same run directory, but the
  // armed flag's own `allow` no longer matches the attempt's: an entry was
  // added to it since the attempt was armed.
  it('leaves the flag armed and holds with unattended-flag-allow-changed when the armed allow list gained an entry', async () => {
    const { clearUnattendedAttempt } = await loadRunner();
    const ctx = context();
    let clears = 0;
    const result = await clearUnattendedAttempt(ctx, {
      unattended: {
        read: () => ({
          on: true,
          item: ctx.item,
          runDir: ctx.runDir,
          allow: [...ctx.allow, 'AGENTS.md'],
        }),
        clear: () => {
          clears += 1;
          return [];
        },
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toEqual({ verdict: 'hold', reason: 'unattended-flag-allow-changed' });
    expect(clears).toBe(0);
  });

  // The other shape named in the design: the list replaced wholesale rather
  // than extended.
  it('leaves the flag armed and holds with unattended-flag-allow-changed when the armed allow list was replaced', async () => {
    const { clearUnattendedAttempt } = await loadRunner();
    const ctx = context();
    let clears = 0;
    const result = await clearUnattendedAttempt(ctx, {
      unattended: {
        read: () => ({ on: true, item: ctx.item, runDir: ctx.runDir, allow: ['CLAUDE.md'] }),
        clear: () => {
          clears += 1;
          return [];
        },
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toEqual({ verdict: 'hold', reason: 'unattended-flag-allow-changed' });
    expect(clears).toBe(0);
  });

  it("clears when the armed allow list is identical to the attempt's own, same order", async () => {
    const { clearUnattendedAttempt } = await loadRunner();
    const ctx = context();
    let clears = 0;
    const result = await clearUnattendedAttempt(ctx, {
      unattended: {
        read: () => ({ on: true, item: ctx.item, runDir: ctx.runDir, allow: [...ctx.allow] }),
        clear: () => {
          clears += 1;
          return [];
        },
      },
      realpath: async (candidate: string) => candidate,
    });

    expect(result).toMatchObject({ verdict: 'cleared' });
    expect(clears).toBe(1);
  });
});
