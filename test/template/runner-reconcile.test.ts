import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G16 / D6 — startup reconciliation has one small runner surface:
 * `reconcileRunner({ commonDir }, { attempts, journal, unattended, isAlive,
 * runAttempt }) -> { stop: boolean }`. It uses the existing attempts store's
 * `listRecords`, `reconcile`, `recordTerminal`, and `reconcileTerminal`; it
 * never acquires or retries an item while reconciling. A nonterminal record
 * that cannot prove a dead registered check-run remains HOLD and is retained.
 */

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
const attemptsUrl = pathToFileURL(
  path.join(
    root,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'attempts.mjs',
  ),
).href;
const loadRunner = () => import(runnerUrl);
const loadAttempts = () => import(attemptsUrl);

describe('RP-619 G16 — startup reconciliation', () => {
  it('holds an unregistered attempt in place without acquiring or retrying it, including when a foreign unattended flag exists', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-reconcile-hold-')));
    const item = 'RP-619-unregistered';
    let acquired = 0;
    let retried = 0;
    try {
      attempts.acquire({
        commonDir,
        item,
        token: 'h1',
        baseSha: 'base',
        branch: 'runner/h1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            acquire: () => {
              acquired += 1;
            },
          },
          journal: { hasTerminal: () => false, appendTerminal: () => {} },
          unattended: {
            read: () => ({ on: true, item: 'RP-619-foreign', runDir: '/foreign' }),
            clear: () => {
              throw new Error('foreign flag must remain');
            },
          },
          isAlive: () => false,
          runAttempt: () => {
            retried += 1;
          },
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(acquired).toBe(0);
      expect(retried).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item, token: 'h1' }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('records a confirmed-dead owned attempt as interrupted, journals it, and stops without an automatic retry', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-reconcile-dead-')));
    const item = 'RP-619-dead';
    const journaled: unknown[] = [];
    let retried = 0;
    try {
      attempts.acquire({
        commonDir,
        item,
        token: 'd1',
        baseSha: 'base',
        branch: 'runner/d1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });
      attempts.register({
        commonDir,
        item,
        token: 'd1',
        checkRunPid: 42,
        startTime: '2026-12-10T00:00:01.000Z',
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => {
              journaled.push(entry);
            },
          },
          unattended: { read: () => ({ on: true, item, runDir: '/fake/run' }), clear: () => {} },
          isAlive: (pid: number) => pid !== 42,
          runAttempt: () => {
            retried += 1;
          },
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(retried).toBe(0);
      expect(journaled).toEqual([
        expect.objectContaining({
          item,
          token: 'd1',
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'interrupted' }),
          }),
        }),
      ]);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('reconciles a persisted terminal by its token without a duplicate append or a new attempt', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-terminal-')),
    );
    const item = 'RP-619-terminal-retry';
    let appends = 0;
    let retried = 0;
    try {
      attempts.acquire({
        commonDir,
        item,
        token: 'j1',
        baseSha: 'base',
        branch: 'runner/j1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item,
        token: 'j1',
        outcome: { outcome: 'hold', reason: 'journal-failed' },
        now: '2026-12-10T00:01:00.000Z',
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: {
            hasTerminal: (token: string) => token === 'j1',
            appendTerminal: () => {
              appends += 1;
            },
          },
          unattended: { read: () => ({ on: false }), clear: () => {} },
          isAlive: () => false,
          runAttempt: () => {
            retried += 1;
          },
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(appends).toBe(0);
      expect(retried).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
    } finally {
      await removeFixture(commonDir);
    }
  });
});
