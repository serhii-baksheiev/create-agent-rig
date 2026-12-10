import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const runnerUrl = pathToFileURL(
  path.join(
    root,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'runner.mjs',
  ),
).href;
const load = () => import(runnerUrl);

const context = {
  commonDir: '/fake/common',
  item: 'RP-619-acquisition-projection',
  token: 'round2-token',
  baseSha: 'base-sha',
  branch: 'runner/RP-619-acquisition-projection-round2-token',
  worktree: '/fake/worktree',
  runDir: '/fake/run',
  attemptDir: '/fake/attempt',
  config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
};

describe('RP-619 round 2 — acquisition projection', () => {
  it('records an acquisition-projection terminal before it arms or dispatches when the tracker does not acknowledge the comment', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let dispatches = 0;
    let terminal: unknown;

    const result = await runAttempt(context, {
      child: {
        run: (command: string, args: string[]) => {
          if (command === 'node' && args.includes('duplicate-work.mjs')) return { status: 0 };
          dispatches += 1;
          return { status: 0, pid: 42 };
        },
        wait: () => ({
          survivors: {
            status: 'unknown',
            remaining: [],
            processGroupEmpty: true,
            outputFileScan: 'complete',
          },
        }),
      },
      git: () => ({ status: 0, stdout: '' }),
      adapter: { comment: () => ({ ok: false }) },
      attempts: {
        acquire: () => ({ ok: true }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: (entry: unknown) => {
          terminal = entry;
        },
        reconcileTerminal: () => {},
      },
      unattended: {
        read: () =>
          armed ? { on: true, item: context.item, runDir: context.runDir } : { on: false },
        write: () => {
          armed = true;
        },
        clear: () => {
          armed = false;
        },
      },
      realpath: async (value: string) => value,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: context.baseSha }),
        outcomeOf: () => ({ outcome: 'completed' }),
      },
      checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
      readDigest: () => ({ init: { trusted: true, servers: [], count: 0 }, usage: {} }),
      journal: { hasTerminal: () => false, appendTerminal: () => {} },
      now: () => '2026-12-11T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual({
      outcome: 'hold',
      reason: 'acquisition-projection-failed',
      stop: true,
    });
    expect(dispatches).toBe(0);
    expect(armed).toBe(false);
    expect(terminal).toEqual(
      expect.objectContaining({
        outcome: expect.objectContaining({ reason: 'acquisition-projection-failed' }),
      }),
    );
  });

  it('records the same retained terminal when the acquisition comment throws', async () => {
    const { runAttempt } = await load();
    const ctx = { ...context, item: 'RP-619-acquisition-projection-throws' };
    let terminal: unknown;
    let armed = false;
    let dispatches = 0;

    await expect(
      runAttempt(ctx, {
        child: {
          run: (command: string, args: string[]) => {
            if (command === 'node' && args.includes('duplicate-work.mjs')) return { status: 0 };
            dispatches += 1;
            return { status: 0, pid: 42 };
          },
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: {
          comment: () => {
            throw new Error('tracker unavailable');
          },
        },
        attempts: {
          acquire: () => ({ ok: true }),
          recordTerminal: (entry: unknown) => {
            terminal = entry;
          },
          reconcileTerminal: () => {},
        },
        unattended: {
          read: () => (armed ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false }),
          write: () => {
            armed = true;
          },
          clear: () => {
            armed = false;
          },
        },
        realpath: async (value: string) => value,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
        },
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-11T00:00:00.000Z',
        env: {},
      }),
    ).resolves.toEqual({ outcome: 'hold', reason: 'acquisition-projection-failed', stop: true });

    expect(dispatches).toBe(0);
    expect(armed).toBe(false);
    expect(terminal).toEqual(
      expect.objectContaining({
        outcome: expect.objectContaining({ reason: 'acquisition-projection-failed' }),
      }),
    );
  });
});
