import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 round 2 ownership: a terminal is not permission to relinquish an
 * attempt while its receipt says safety is unproven. These tests use the
 * runner's existing attempt and unattended-flag ports; they introduce no
 * runner-only test API.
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

const context = (item: string) => ({
  commonDir: '/fake/common',
  item,
  token: `${item}-token`,
  baseSha: 'base-sha',
  branch: `runner/${item}`,
  worktree: '/fake/worktree',
  runDir: '/fake/run',
  attemptDir: '/fake/attempt',
  config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
});

const runWithReceipt = async ({
  item,
  receipt,
  checks = { ran: true, results: [] },
  observedOutcome = 'completed',
}: {
  item: string;
  receipt: object;
  checks?: { ran: boolean; results: Array<{ name: string; ok: boolean; reason?: string }> };
  observedOutcome?: string;
}) => {
  const { runAttempt } = await loadRunner();
  const ctx = context(item);
  let armed = false;
  let owned = false;
  let releases = 0;
  const terminals: object[] = [];

  const result = await runAttempt(ctx, {
    child: {
      run: (command: string, args: string[]) =>
        command === 'node' && args.includes('duplicate-work.mjs')
          ? { status: 0 }
          : { status: 0, pid: 42 },
      wait: () => receipt,
    },
    git: () => ({ status: 0, stdout: '' }),
    adapter: { comment: () => ({ ok: true }) },
    attempts: {
      acquire: () => {
        owned = true;
        return { ok: true };
      },
      recordFlagIntent: () => {},
      recordEffectStarted: () => {},
      register: () => {},
      recordTerminal: ({ outcome }: { outcome: object }) => {
        terminals.push(outcome);
      },
      reconcileTerminal: () => {
        releases += 1;
        owned = false;
      },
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
    realpath: async (candidate: string) => candidate,
    observer: {
      snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
      outcomeOf: () => ({ outcome: observedOutcome }),
    },
    checks: { runOutsideChecks: () => checks },
    readDigest: () => ({
      init: { trusted: true, servers: [], count: 0 },
      usage: { source: 'result', numTurns: 1 },
    }),
    journal: { hasTerminal: () => false, appendTerminal: () => {} },
    now: () => '2026-12-11T00:00:00.000Z',
    env: {},
  });

  return { result, armed, owned, releases, terminals };
};

describe('RP-619 round 2 — unsafe receipts retain runner ownership', () => {
  it('keeps the flag and attempt record when a non-interrupted receipt reports a live survivor', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-live-survivor',
      receipt: {
        survivors: {
          status: 'found',
          remaining: [4242],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when a non-interrupted receipt has an unavailable scan', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-unavailable-scan',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'unavailable',
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when a non-interrupted receipt has a non-empty process group', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-non-empty-process-group',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: false,
          outputFileScan: 'complete',
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when a non-interrupted receipt has a failed scan', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-failed-survivor-scan',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'failed',
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when an outside check reports survivors', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-outside-check-survivor',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
      checks: {
        ran: true,
        results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivors' }],
      },
      observedOutcome: 'checks-failed',
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when an outside check survivor scan is unavailable', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-outside-check-scan-unavailable',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
      checks: {
        ran: true,
        results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivor-scan-unavailable' }],
      },
      observedOutcome: 'checks-failed',
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when an outside check has no fresh survivor receipt', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-outside-check-report-missing',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
      checks: {
        ran: true,
        results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
      },
      observedOutcome: 'checks-failed',
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
  });

  it('keeps the flag and attempt record when an outside-check receipt is stale', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-outside-check-report-stale',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
      checks: {
        ran: true,
        results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-stale' }],
      },
      observedOutcome: 'checks-failed',
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
    expect(result.terminals).toEqual([
      expect.objectContaining({
        checks: expect.objectContaining({
          results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-stale' }],
        }),
      }),
    ]);
  });

  it('keeps the flag and attempt record when an outside-check receipt cannot be read', async () => {
    const result = await runWithReceipt({
      item: 'RP-619-outside-check-report-unavailable',
      receipt: {
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      },
      checks: {
        ran: true,
        results: [
          { name: 'dod-0', ok: false, reason: 'check-run-unavailable: receipt unavailable' },
        ],
      },
      observedOutcome: 'checks-failed',
    });

    expect(result).toEqual(
      expect.objectContaining({ result: expect.objectContaining({ stop: true }) }),
    );
    expect(result.armed).toBe(true);
    expect(result.owned).toBe(true);
    expect(result.releases).toBe(0);
    expect(result.terminals).toEqual([
      expect.objectContaining({
        checks: expect.objectContaining({
          results: [
            { name: 'dod-0', ok: false, reason: 'check-run-unavailable: receipt unavailable' },
          ],
        }),
      }),
    ]);
  });
});

describe('RP-619 round 2 — found-reaped holds survive restart', () => {
  it('preserves a found-reaped HOLD at startup while allowing other eligible items to be selected', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-found-reaped-hold-')),
    );
    const item = 'RP-619-found-reaped-restart';
    const attemptId = ['found', 'reaped', 'restart'].join('-');

    try {
      attempts.acquire({
        commonDir,
        item,
        token: attemptId,
        baseSha: 'base',
        branch: '',
        worktree: '/fake/worktree',
        now: '2026-12-11T00:00:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item,
        token: attemptId,
        outcome: { outcome: 'hold', reason: 'found-reaped', stopClass: 'found-reaped' },
        now: '2026-12-11T00:00:01.000Z',
      });

      let releases = 0;
      const result = await reconcileRunner(
        { commonDir },
        {
          attempts: {
            ...attempts,
            reconcileTerminal: () => {
              releases += 1;
            },
          },
          journal: { hasTerminal: () => false, appendTerminal: () => {} },
          reconcileUnattended: () => ({ verdict: 'absent' }),
          isAlive: () => false,
        },
      );

      expect(result).toEqual({ stop: false });
      expect(releases).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ reason: 'found-reaped' }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });
});
