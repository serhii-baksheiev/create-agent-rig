import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 — adapter re-baselining must not write into the runner journal.
 *
 * A tracker comment is allowed to keep the caller's other environment values,
 * but it must receive an explicit environment without `RIG_RUN_DIR`: the
 * runner remains the sole journal writer for its attempt.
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

describe('RP-619 — runner tracker comments', () => {
  it('passes both acquired and terminal projections an explicit journal-free environment', async () => {
    const { runAttempt } = await loadRunner();
    const sentinelName = ['SAFE', 'SENTINEL'].join('_');
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP-619-comment-env',
      token: 't1',
      baseSha: 'base-sha',
      branch: 'runner/RP-619-comment-env-t1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
    };
    let armed = false;
    const comments: Array<{
      ticket: { id: string };
      body: string;
      options: { env: Record<string, string | undefined> } | undefined;
    }> = [];

    const result = await runAttempt(ctx, {
      child: {
        run: (command: string, args: string[]) =>
          command === 'node' && args.includes('duplicate-work.mjs')
            ? { status: 0 }
            : { status: 0, pid: 42 },
        wait: () => ({
          status: 0,
          survivors: {
            status: 'unknown',
            remaining: [],
            processGroupEmpty: true,
            outputFileScan: 'complete',
          },
        }),
      },
      git: () => ({ status: 0, stdout: '' }),
      adapter: {
        comment: (
          ticket: { id: string },
          body: string,
          options: { env: Record<string, string | undefined> } | undefined,
        ) => {
          comments.push({ ticket, body, options });
          return { ok: true, journalInstead: null };
        },
      },
      attempts: {
        acquire: () => ({ ok: true, record: {} }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: () => {},
        reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) =>
          journal.appendTerminal(),
      },
      unattended: {
        read: () => (armed ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false }),
        write: () => {
          armed = true;
        },
        clear: () => {},
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
        outcomeOf: () => ({ outcome: 'completed', reason: 'pushed-ahead-checks-green' }),
      },
      checks: { runOutsideChecks: () => ({ ran: true, results: [{ name: 'dod-0', ok: true }] }) },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      journal: { hasTerminal: () => false, appendTerminal: () => {} },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run', [sentinelName]: 'preserved' },
    });

    expect(result).toEqual({ outcome: 'completed', stop: false });
    expect(comments.map(({ ticket, body }) => ({ ticket, body }))).toEqual([
      { ticket: { id: ctx.item }, body: 'acquired' },
      { ticket: { id: ctx.item }, body: 'terminal: completed' },
    ]);
    for (const { options } of comments) {
      expect(options).toBeDefined();
      expect(options?.env.RIG_RUN_DIR).toBeUndefined();
      expect(options?.env[sentinelName]).toBe('preserved');
    }
  });
});
