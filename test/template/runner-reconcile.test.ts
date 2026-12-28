import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G16 / D6 — startup reconciliation has one small runner surface:
 * `reconcileRunner({ commonDir }, { attempts, journal, reconcileUnattended,
 * isAlive, runAttempt }) -> { stop: boolean }`. It uses the existing attempts store's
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

const acquireRegisteredDeadAttempt = ({
  attempts,
  commonDir,
  item,
  token,
}: {
  attempts: Awaited<ReturnType<typeof loadAttempts>>;
  commonDir: string;
  item: string;
  token: string;
}) => {
  attempts.acquire({
    commonDir,
    item,
    token,
    baseSha: 'base',
    branch: `runner/${token}`,
    worktree: '/fake/worktree',
    now: '2026-12-10T00:00:00.000Z',
  });
  attempts.register({
    commonDir,
    item,
    token,
    checkRunPid: 42,
    startTime: '2026-12-10T00:00:01.000Z',
  });
  return attempts.listRecords({ commonDir })[0];
};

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

  it('retains a confirmed-dead attempt when no unattended reconciliation capability is provided', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-no-port-')),
    );
    const item = 'RP-619-no-unattended-port';
    const journaled: unknown[] = [];
    let terminalReconciliations = 0;
    try {
      const original = acquireRegisteredDeadAttempt({ attempts, commonDir, item, token: 'np1' });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              terminalReconciliations += 1;
              return attempts.reconcileTerminal(args);
            },
          },
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => {
              journaled.push(entry);
            },
          },
          isAlive: (pid: number) => pid !== 42,
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(journaled).toEqual([]);
      expect(terminalReconciliations).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([original]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('retains a confirmed-dead attempt when unattended reconciliation holds', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-port-hold-')),
    );
    const item = 'RP-619-unattended-hold';
    const journaled: unknown[] = [];
    const reconciledRecords: unknown[] = [];
    let terminalReconciliations = 0;
    try {
      const original = acquireRegisteredDeadAttempt({ attempts, commonDir, item, token: 'uh1' });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              terminalReconciliations += 1;
              return attempts.reconcileTerminal(args);
            },
          },
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => {
              journaled.push(entry);
            },
          },
          reconcileUnattended: async (record: unknown) => {
            reconciledRecords.push(record);
            return { verdict: 'hold' };
          },
          isAlive: (pid: number) => pid !== 42,
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(reconciledRecords).toEqual([original]);
      expect(journaled).toEqual([]);
      expect(terminalReconciliations).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([original]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('retains a confirmed-dead attempt when unattended reconciliation throws', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-port-throw-')),
    );
    const item = 'RP-619-unattended-throw';
    const journaled: unknown[] = [];
    const reconciledRecords: unknown[] = [];
    let terminalReconciliations = 0;
    try {
      const original = acquireRegisteredDeadAttempt({ attempts, commonDir, item, token: 'ut1' });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              terminalReconciliations += 1;
              return attempts.reconcileTerminal(args);
            },
          },
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => {
              journaled.push(entry);
            },
          },
          reconcileUnattended: async (record: unknown) => {
            reconciledRecords.push(record);
            throw new Error('unattended reconciliation cannot prove ownership');
          },
          isAlive: (pid: number) => pid !== 42,
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(reconciledRecords).toEqual([original]);
      expect(journaled).toEqual([]);
      expect(terminalReconciliations).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([original]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('retains an already-terminal attempt when unattended reconciliation holds', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-terminal-hold-')),
    );
    const item = 'RP-619-terminal-unattended-hold';
    const journaled: unknown[] = [];
    const reconciledRecords: unknown[] = [];
    let terminalReconciliations = 0;
    try {
      acquireRegisteredDeadAttempt({ attempts, commonDir, item, token: 'th1' });
      attempts.recordTerminal({
        commonDir,
        item,
        token: 'th1',
        outcome: { outcome: 'hold', reason: 'journal-failed' },
        now: '2026-12-10T00:01:00.000Z',
      });
      const original = attempts.listRecords({ commonDir })[0];

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              terminalReconciliations += 1;
              return attempts.reconcileTerminal(args);
            },
          },
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => {
              journaled.push(entry);
            },
          },
          reconcileUnattended: async (record: unknown) => {
            reconciledRecords.push(record);
            return { verdict: 'hold' };
          },
          isAlive: () => false,
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(reconciledRecords).toEqual([original]);
      expect(journaled).toEqual([]);
      expect(terminalReconciliations).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([original]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('records a confirmed-dead owned attempt as interrupted, journals it, and stops without an automatic retry', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-reconcile-dead-')));
    const item = 'RP-619-dead';
    const journaled: unknown[] = [];
    const reconciliationOrder: string[] = [];
    let reconciledRecord: unknown;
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
      const original = attempts.listRecords({ commonDir })[0];

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              reconciliationOrder.push('release');
              return attempts.reconcileTerminal(args);
            },
          },
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => {
              journaled.push(entry);
            },
          },
          reconcileUnattended: async (record: unknown) => {
            reconciliationOrder.push('unattended');
            reconciledRecord = record;
            return { verdict: 'absent' };
          },
          isAlive: (pid: number) => pid !== 42,
          runAttempt: () => {
            retried += 1;
          },
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(reconciledRecord).toEqual(original);
      expect(reconciliationOrder).toEqual(['unattended', 'release']);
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
    const reconciliationOrder: string[] = [];
    let reconciledRecord: unknown;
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
      const original = attempts.listRecords({ commonDir })[0];

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              reconciliationOrder.push('release');
              return attempts.reconcileTerminal(args);
            },
          },
          journal: {
            hasTerminal: (token: string) => token === 'j1',
            appendTerminal: () => {
              appends += 1;
            },
          },
          reconcileUnattended: async (record: unknown) => {
            reconciliationOrder.push('unattended');
            reconciledRecord = record;
            return { verdict: 'cleared' };
          },
          isAlive: () => false,
          runAttempt: () => {
            retried += 1;
          },
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(reconciledRecord).toEqual(original);
      expect(reconciliationOrder).toEqual(['unattended', 'release']);
      expect(appends).toBe(0);
      expect(retried).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('retries a recorded failed terminal projection before journal release, retaining the record when the retry fails', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-projection-retry-')),
    );
    const item = 'RP-619-terminal-projection-retry';
    const order: string[] = [];
    let projectionAttempts = 0;
    try {
      attempts.acquire({
        commonDir,
        item,
        token: 'p1',
        baseSha: 'base',
        branch: 'runner/p1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item,
        token: 'p1',
        outcome: {
          outcome: 'hold',
          reason: 'tracker-projection-failed',
          trackerProjection: 'pending',
        },
        now: '2026-12-10T00:01:00.000Z',
      });

      const first = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              const result = await attempts.reconcileTerminal(args);
              order.push('release');
              return result;
            },
          },
          journal: { hasTerminal: () => false, appendTerminal: () => order.push('journal') },
          reconcileUnattended: async () => ({ verdict: 'cleared' }),
          projectTerminal: async () => {
            projectionAttempts += 1;
            order.push('projection');
            throw new Error('tracker still unavailable');
          },
          isAlive: () => false,
        },
      );

      expect(first).toEqual(expect.objectContaining({ stop: true }));
      expect(projectionAttempts).toBe(1);
      expect(order).toEqual(['projection']);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item,
          token: 'p1',
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ trackerProjection: 'pending' }),
          }),
        }),
      ]);

      const second = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              const result = await attempts.reconcileTerminal(args);
              order.push('release');
              return result;
            },
          },
          journal: { hasTerminal: () => false, appendTerminal: () => order.push('journal') },
          reconcileUnattended: async () => ({ verdict: 'cleared' }),
          projectTerminal: async () => {
            projectionAttempts += 1;
            order.push('projection');
          },
          isAlive: () => false,
        },
      );

      expect(second).toEqual(expect.objectContaining({ stop: true }));
      expect(projectionAttempts).toBe(2);
      expect(order).toEqual(['projection', 'projection', 'journal', 'release']);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('RP-619 r4 C3 — a recovered interrupted attempt stops the runner, even alongside a retained completed record', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-mixed-retained-')),
    );
    const retainedItem = 'RP-619-retained-completed';
    const deadItem = 'RP-619-recovered-interrupted';
    try {
      // One retained, journaled COMPLETED record — on its own this sets
      // `retainedTerminal: true` and must never, by itself, cancel the stop
      // that a DIFFERENT recovered-interrupted attempt in the same store
      // requires.
      attempts.acquire({
        commonDir,
        item: retainedItem,
        token: 'rt1',
        baseSha: 'base',
        branch: 'runner/rt1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item: retainedItem,
        token: 'rt1',
        outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
        now: '2026-12-10T00:00:01.000Z',
      });
      await attempts.reconcileTerminal({
        commonDir,
        item: retainedItem,
        journal: { hasTerminal: () => false, appendTerminal: async () => {} },
        afterStep: () => {},
      });

      // A separate, registered-dead attempt that this run recovers to
      // `interrupted`.
      attempts.acquire({
        commonDir,
        item: deadItem,
        token: 'd1',
        baseSha: 'base',
        branch: 'runner/d1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:01:00.000Z',
      });
      attempts.register({
        commonDir,
        item: deadItem,
        token: 'd1',
        checkRunPid: 42,
        startTime: '2026-12-10T00:01:01.000Z',
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: { hasTerminal: () => false, appendTerminal: async () => {} },
          reconcileUnattended: async () => ({ verdict: 'absent' }),
          isAlive: (pid: number) => pid !== 42,
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      // Controller decision (C3): no automatic retry — a recovered
      // interrupted attempt stops the runner, whatever retained completed
      // records are also present.
      expect(result).toEqual(expect.objectContaining({ stop: true }));
    } finally {
      await removeFixture(commonDir);
    }
  });

  // RP-619 R5 K2 (code "retained terminal cancels recovery stop"):
  // `reconcileRunner` must set the recovered flag for EVERY record it
  // reconciles or projects THIS pass — including a terminal record whose
  // `trackerProjection` was pending and gets projected now — not only for a
  // freshly recovered interrupted attempt. A retained, already-journaled
  // completed record sets `retainedTerminal: true` on its own and must never
  // by itself cancel the stop a projected-this-pass record requires.
  it('RP-619 R5 K2 — a terminal record with a pending projection, projected this pass, stops the runner alongside a retained completed record', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-reconcile-pending-projection-')),
    );
    const retainedItem = 'RP-619-retained-completed';
    const pendingItem = 'RP-619-pending-projection';
    try {
      // One retained, journaled COMPLETED record — on its own this sets
      // `retainedTerminal: true` and must never, by itself, cancel the stop
      // that projecting the OTHER record this pass requires.
      attempts.acquire({
        commonDir,
        item: retainedItem,
        token: 'rt1',
        baseSha: 'base',
        branch: 'runner/rt1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item: retainedItem,
        token: 'rt1',
        outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
        now: '2026-12-10T00:00:01.000Z',
      });
      await attempts.reconcileTerminal({
        commonDir,
        item: retainedItem,
        journal: { hasTerminal: () => false, appendTerminal: async () => {} },
        afterStep: () => {},
      });

      // A separate terminal record whose tracker projection was left
      // pending, and gets projected successfully THIS pass.
      attempts.acquire({
        commonDir,
        item: pendingItem,
        token: 'pp1',
        baseSha: 'base',
        branch: 'runner/pp1',
        worktree: '/fake/worktree',
        now: '2026-12-10T00:01:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item: pendingItem,
        token: 'pp1',
        outcome: {
          outcome: 'hold',
          reason: 'tracker-projection-failed',
          trackerProjection: 'pending',
        },
        now: '2026-12-10T00:01:01.000Z',
      });

      let projected = 0;
      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: { hasTerminal: () => false, appendTerminal: async () => {} },
          reconcileUnattended: async () => ({ verdict: 'absent' }),
          projectTerminal: async () => {
            projected += 1;
          },
          isAlive: () => false,
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(projected).toBe(1);
      // The projected record is resolved (outcome is `hold`, not
      // `completed`, so `reconcileTerminal` releases it) and must not be
      // re-dispatched on a later selection.
      expect(
        attempts.listRecords({ commonDir }).map((record: Record<string, unknown>) => record.item),
      ).toEqual([retainedItem]);
      expect(result).toEqual(expect.objectContaining({ stop: true }));
    } finally {
      await removeFixture(commonDir);
    }
  });
});

describe("RP-685 round 2 — the startup-recovery interrupted terminal carries the record's own flag-intent allow list", () => {
  it('a held fix session on record is left for hand-back and stops no later start', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-reconcile-fix-')));
    const key = { commonDir, item: 'fix-held', token: 'tok-fix' };
    try {
      attempts.acquire({ ...key, baseSha: 'b', branch: 'b', worktree: '/w', now: 'n' });
      attempts.recordTerminal({ ...key, outcome: { outcome: 'completed' }, now: 'n' });
      attempts.reopen(key);
      attempts.recordTerminal({ ...key, outcome: { outcome: 'hold', reason: 'x' }, now: 'n' });
      const journal = { hasTerminal: () => false, appendTerminal: async () => {} };
      await attempts.reconcileTerminal({ ...key, journal, afterStep: () => {} });
      const before = attempts.listRecords({ commonDir });
      const never = () => {
        throw new Error('a settled record needs no further look');
      };

      expect(
        await reconcileRunner(
          { commonDir },
          { attempts, journal: { recordEvent: never }, isAlive: never, reconcileUnattended: never },
        ),
      ).toEqual({ stop: false });
      expect(attempts.listRecords({ commonDir })).toEqual(before);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('sources the interrupted terminal allow list from the attempt record\u2019s own flag intent, since no ctx exists at startup', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-reconcile-allow-')));
    const item = 'RP-685-interrupted-allow';
    const token = 'tok1';
    const journaled: unknown[] = [];
    try {
      attempts.acquire({
        commonDir,
        item,
        token,
        baseSha: 'base',
        branch: `runner/${token}`,
        worktree: '/fake/worktree',
        now: '2026-12-10T00:00:00.000Z',
      });
      attempts.recordFlagIntent({
        commonDir,
        item,
        token,
        flagIntent: { item, runDir: '/fake/run', allow: ['AGENTS.md'] },
      });
      attempts.register({
        commonDir,
        item,
        token,
        checkRunPid: 42,
        startTime: '2026-12-10T00:00:01.000Z',
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: {
            hasTerminal: () => false,
            appendTerminal: (entry: unknown) => journaled.push(entry),
          },
          reconcileUnattended: async () => ({ verdict: 'absent' }),
          isAlive: () => false,
          now: () => '2026-12-10T00:02:00.000Z',
        },
      );

      expect(result).toEqual(expect.objectContaining({ stop: true }));
      expect(journaled).toEqual([
        expect.objectContaining({
          item,
          token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'interrupted', allow: ['AGENTS.md'] }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });
});
