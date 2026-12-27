import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/** RP-620 — the next start after a runner died during a gate round. */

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

/** The runner that recorded a round; dead unless a test says otherwise. */
const RUNNER = 77;

type Attempts = Awaited<ReturnType<typeof loadAttempts>>;

/** Only ever called with a numeric reviewerPid — throws otherwise, so a stray
 * call for 'starting' or null shows up as a test failure, not a silent pass. */
const aliveOnly = (alive: Set<number>) => (pid: unknown) => {
  if (typeof pid !== 'number')
    throw new Error(`isAlive must only be called with a numeric pid, got ${String(pid)}`);
  return alive.has(pid);
};

const newCommonDir = (tag: string) =>
  mkdtemp(path.join(tmpdir(), `runner-reconcile-gate-${tag}-`)).then((d) => realpath(d));

/** A completed, journalled record carrying `gate` exactly as given — the
 * shape a record left mid-round would have after a crash. */
const acquireCompletedWithGate = async ({
  attempts,
  commonDir,
  item,
  token,
  gate,
}: {
  attempts: Attempts;
  commonDir: string;
  item: string;
  token: string;
  gate: unknown;
}) => {
  attempts.acquire({
    commonDir,
    item,
    token,
    baseSha: 'base',
    branch: `runner/${token}`,
    worktree: '/fake/worktree',
    now: '2026-12-27T00:00:00.000Z',
  });
  attempts.recordTerminal({
    commonDir,
    item,
    token,
    outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
    now: '2026-12-27T00:00:01.000Z',
  });
  await attempts.reconcileTerminal({
    commonDir,
    item,
    journal: { hasTerminal: () => false, appendTerminal: async () => {} },
    afterStep: () => {},
  });
  attempts.recordGate({ commonDir, item, token, gate });
  return attempts.listRecords({ commonDir }).find((r: { item: string }) => r.item === item);
};

describe('RP-620 — reconcileRunner and a completed record left with gate.running: true', () => {
  it("a reviewerPid of 'starting' stops, writing and journalling nothing", async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await newCommonDir('starting');
    const item = 'RP-620-starting';
    const runDir = '/fake/gate-run';
    try {
      const before = await acquireCompletedWithGate({
        attempts,
        commonDir,
        item,
        token: 'g1',
        gate: { running: true, runDir, runnerPid: RUNNER, reviewerPid: 'starting' },
      });
      const journaled: unknown[] = [];
      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: {
            hasTerminal: () => false,
            appendTerminal: () => {},
            recordEvent: async (event: unknown) => journaled.push(event),
          },
          isAlive: aliveOnly(new Set()),
          now: () => '2026-12-27T00:02:00.000Z',
        },
      );

      expect(result).toEqual({ stop: true });
      expect(journaled).toEqual([]);
      expect(attempts.listRecords({ commonDir })).toEqual([before]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it.each([
    ['isAlive reports true', true, false],
    ['isAlive throws', false, true],
  ])(
    'a live reviewerPid (%s) stops, writing and journalling nothing',
    async (_name, alive, throwing) => {
      const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
      const commonDir = await newCommonDir('alive');
      const item = 'RP-620-alive';
      const runDir = '/fake/gate-run';
      const pid = 4321;
      try {
        const before = await acquireCompletedWithGate({
          attempts,
          commonDir,
          item,
          token: 'g1',
          gate: { running: true, runDir, runnerPid: RUNNER, reviewerPid: pid },
        });
        const journaled: unknown[] = [];
        const isAlive = throwing
          ? () => {
              throw new Error('cannot tell whether the reviewer is still alive');
            }
          : aliveOnly(new Set(alive ? [pid] : []));
        const result = await reconcileRunner(
          { commonDir },
          {
            attempts,
            journal: {
              hasTerminal: () => false,
              appendTerminal: () => {},
              recordEvent: async (event: unknown) => journaled.push(event),
            },
            isAlive,
            now: () => '2026-12-27T00:02:00.000Z',
          },
        );

        expect(result).toEqual({ stop: true });
        expect(journaled).toEqual([]);
        expect(attempts.listRecords({ commonDir })).toEqual([before]);
      } finally {
        await removeFixture(commonDir);
      }
    },
  );

  it.each([
    ['between reviewers', null, () => true],
    ['whose reviewer has ended', 4321, (pid: number) => pid === RUNNER],
    [
      'when liveness cannot be told',
      null,
      () => {
        throw new Error('cannot tell');
      },
    ],
  ])(
    'a round of a runner that still lives, %s, is left alone',
    async (_name, reviewerPid, isAlive) => {
      const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
      const commonDir = await newCommonDir('live-runner');
      try {
        const before = await acquireCompletedWithGate({
          attempts,
          commonDir,
          item: 'RP-620-live-runner',
          token: 'g1',
          gate: { running: true, runDir: '/r', runnerPid: RUNNER, reviewerPid },
        });
        const journaled: unknown[] = [];
        const journal = { recordEvent: async (event: unknown) => journaled.push(event) };

        expect(await reconcileRunner({ commonDir }, { attempts, journal, isAlive })).toEqual({
          stop: true,
        });
        expect(journaled).toEqual([]);
        expect(attempts.listRecords({ commonDir })).toEqual([before]);
      } finally {
        await removeFixture(commonDir);
      }
    },
  );

  it('the record is closed before the event is journalled, so a repeat never journals twice', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await newCommonDir('order');
    try {
      await acquireCompletedWithGate({
        attempts,
        commonDir,
        item: 'RP-620-order',
        token: 'g1',
        gate: { running: true, runDir: '/r', runnerPid: RUNNER, reviewerPid: null },
      });
      const seen: unknown[] = [];
      const journal = {
        recordEvent: async () => {
          seen.push(attempts.listRecords({ commonDir })[0].gate.reason);
        },
      };
      await reconcileRunner({ commonDir }, { attempts, journal, isAlive: () => false });
      expect(seen).toEqual(['gate-interrupted']);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it.each([
    ['reviewerPid is null', null],
    ['reviewerPid is a dead number', 4321],
  ])(
    'a dead reviewer (%s) records gate-interrupted once and is retained as an ordinary completed record',
    async (_name, reviewerPid) => {
      const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
      const commonDir = await newCommonDir('dead');
      const item = 'RP-620-dead';
      const token = 'g1';
      const runDir = '/fake/gate-run';
      try {
        const before = await acquireCompletedWithGate({
          attempts,
          commonDir,
          item,
          token,
          gate: { running: true, runDir, runnerPid: RUNNER, reviewerPid },
        });
        const journaled: unknown[] = [];
        const journal = {
          hasTerminal: () => false,
          appendTerminal: () => {},
          recordEvent: async (event: unknown) => journaled.push(event),
        };
        const result = await reconcileRunner(
          { commonDir },
          {
            attempts,
            journal,
            isAlive: aliveOnly(new Set()),
            now: () => '2026-12-27T00:02:00.000Z',
          },
        );

        expect(result).toEqual({ stop: true });
        expect(journaled).toHaveLength(1);
        expect(journaled[0]).toMatchObject({
          kind: 'gate-terminal',
          data: { item, token, result: 'hold', reason: 'gate-interrupted', runDir },
        });
        const after = attempts.listRecords({ commonDir });
        expect(after).toEqual([
          {
            ...before,
            gate: { round: null, head: null, result: 'hold', reason: 'gate-interrupted', runDir },
          },
        ]);
        expect(after[0].terminal).toEqual(before!.terminal);

        // "On the next start the record is retained as an ordinary completed
        // one" — a second pass neither touches isAlive nor journals again.
        const second = await reconcileRunner(
          { commonDir },
          {
            attempts,
            journal,
            isAlive: () => {
              throw new Error('a settled gate must never be checked for liveness again');
            },
            now: () => '2026-12-27T00:03:00.000Z',
          },
        );
        expect(second).toEqual({ stop: false });
        expect(journaled).toHaveLength(1);
      } finally {
        await removeFixture(commonDir);
      }
    },
  );

  describe('two running gates, only one of them still alive', () => {
    const buildTwo = async ({
      attempts,
      commonDir,
      aliveFirst,
    }: {
      attempts: Attempts;
      commonDir: string;
      aliveFirst: boolean;
    }) => {
      // `listRecords` sorts by `item.localeCompare` — name the two items so
      // that sort order matches the orientation this case needs.
      const aliveItem = aliveFirst ? 'RP-620-A-alive' : 'RP-620-B-alive';
      const deadItem = aliveFirst ? 'RP-620-B-dead' : 'RP-620-A-dead';
      const aliveRunDir = '/fake/gate-run-alive';
      const deadRunDir = '/fake/gate-run-dead';
      const alivePid = 999;
      const deadPid = 4321;
      const aliveBefore = await acquireCompletedWithGate({
        attempts,
        commonDir,
        item: aliveItem,
        token: 'alive-tok',
        gate: { running: true, runDir: aliveRunDir, runnerPid: RUNNER, reviewerPid: alivePid },
      });
      const deadBefore = await acquireCompletedWithGate({
        attempts,
        commonDir,
        item: deadItem,
        token: 'dead-tok',
        gate: { running: true, runDir: deadRunDir, runnerPid: RUNNER, reviewerPid: deadPid },
      });
      return {
        aliveItem,
        deadItem,
        aliveBefore,
        deadBefore,
        aliveRunDir,
        deadRunDir,
        alivePid,
        deadPid,
      };
    };

    it.each([
      ['the alive one sorts first', true],
      ['the alive one sorts second', false],
    ])(
      '%s: the alive record is always untouched, and the answer is stop',
      async (_name, aliveFirst) => {
        const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
        const commonDir = await newCommonDir(`two-${aliveFirst}`);
        try {
          const { aliveItem, deadItem, aliveBefore, alivePid, deadPid } = await buildTwo({
            attempts,
            commonDir,
            aliveFirst,
          });
          const journaled: unknown[] = [];
          const result = await reconcileRunner(
            { commonDir },
            {
              attempts,
              journal: {
                hasTerminal: () => false,
                appendTerminal: () => {},
                recordEvent: async (event: unknown) => journaled.push(event),
              },
              isAlive: aliveOnly(new Set([alivePid])),
              now: () => '2026-12-27T00:02:00.000Z',
            },
          );

          expect(result).toEqual({ stop: true });
          const alive = attempts
            .listRecords({ commonDir })
            .find((r: { item: string }) => r.item === aliveItem);
          expect(alive).toEqual(aliveBefore);
          expect(
            journaled.some((e) => (e as { data?: { item?: string } }).data?.item === aliveItem),
          ).toBe(false);
          void deadItem;
          void deadPid;
        } finally {
          await removeFixture(commonDir);
        }
      },
    );

    it('both are handled in one start when both are dead', async () => {
      const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
      const commonDir = await newCommonDir('two-both-dead');
      try {
        attempts.acquire({
          commonDir,
          item: 'RP-620-A-dead',
          token: 'a-tok',
          baseSha: 'base',
          branch: 'runner/a-tok',
          worktree: '/fake/worktree',
          now: '2026-12-27T00:00:00.000Z',
        });
        attempts.recordTerminal({
          commonDir,
          item: 'RP-620-A-dead',
          token: 'a-tok',
          outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
          now: '2026-12-27T00:00:01.000Z',
        });
        await attempts.reconcileTerminal({
          commonDir,
          item: 'RP-620-A-dead',
          journal: { hasTerminal: () => false, appendTerminal: async () => {} },
          afterStep: () => {},
        });
        attempts.recordGate({
          commonDir,
          item: 'RP-620-A-dead',
          token: 'a-tok',
          gate: { running: true, runDir: '/fake/gate-run-a', runnerPid: RUNNER, reviewerPid: 111 },
        });

        attempts.acquire({
          commonDir,
          item: 'RP-620-B-dead',
          token: 'b-tok',
          baseSha: 'base',
          branch: 'runner/b-tok',
          worktree: '/fake/worktree',
          now: '2026-12-27T00:01:00.000Z',
        });
        attempts.recordTerminal({
          commonDir,
          item: 'RP-620-B-dead',
          token: 'b-tok',
          outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
          now: '2026-12-27T00:01:01.000Z',
        });
        await attempts.reconcileTerminal({
          commonDir,
          item: 'RP-620-B-dead',
          journal: { hasTerminal: () => false, appendTerminal: async () => {} },
          afterStep: () => {},
        });
        attempts.recordGate({
          commonDir,
          item: 'RP-620-B-dead',
          token: 'b-tok',
          gate: { running: true, runDir: '/fake/gate-run-b', runnerPid: RUNNER, reviewerPid: null },
        });

        const journaled: unknown[] = [];
        const result = await reconcileRunner(
          { commonDir },
          {
            attempts,
            journal: {
              hasTerminal: () => false,
              appendTerminal: () => {},
              recordEvent: async (event: unknown) => journaled.push(event),
            },
            isAlive: aliveOnly(new Set()),
            now: () => '2026-12-27T00:02:00.000Z',
          },
        );

        expect(result).toEqual({ stop: true });
        expect(journaled).toHaveLength(2);
        const items = journaled.map((e) => (e as { data: { item: string } }).data.item).sort();
        expect(items).toEqual(['RP-620-A-dead', 'RP-620-B-dead']);
        const after = attempts.listRecords({ commonDir });
        for (const record of after) {
          expect(record.gate).toMatchObject({ result: 'hold', reason: 'gate-interrupted' });
          expect(record.gate.running).toBeUndefined();
        }
      } finally {
        await removeFixture(commonDir);
      }
    });
  });

  describe('an unreadable gate value never fires the interrupted-gate recovery; it just stops', () => {
    it.each([
      ['a string instead of an object', 'not-an-object'],
      ['null', null],
      ['a list', []],
      ['running:false', { running: false, runDir: '/r', runnerPid: RUNNER, reviewerPid: null }],
      ["running:'true'", { running: 'true', runDir: '/r', runnerPid: RUNNER, reviewerPid: null }],
      ['no runnerPid', { running: true, runDir: '/r', reviewerPid: null }],
      ['runnerPid 0', { running: true, runDir: '/r', runnerPid: 0, reviewerPid: null }],
      ['runnerPid 1.5', { running: true, runDir: '/r', runnerPid: 1.5, reviewerPid: null }],
      ['no reviewerPid', { running: true, runDir: '/r', runnerPid: RUNNER }],
      [
        'running:true with reviewerPid 0',
        { running: true, runDir: '/fake/gate-run', runnerPid: RUNNER, reviewerPid: 0 },
      ],
      [
        'running:true with reviewerPid -1',
        { running: true, runDir: '/fake/gate-run', runnerPid: RUNNER, reviewerPid: -1 },
      ],
      [
        'running:true with reviewerPid 1.5',
        { running: true, runDir: '/fake/gate-run', runnerPid: RUNNER, reviewerPid: 1.5 },
      ],
      [
        'running:true with an unrecognised reviewerPid string',
        { running: true, runDir: '/fake/gate-run', runnerPid: RUNNER, reviewerPid: 'reviewing' },
      ],
    ])('%s: stop, nothing written', async (_name, gate) => {
      const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
      const commonDir = await newCommonDir('malformed');
      const item = 'RP-620-malformed';
      try {
        const before = await acquireCompletedWithGate({
          attempts,
          commonDir,
          item,
          token: 'g1',
          gate,
        });
        const journaled: unknown[] = [];
        const result = await reconcileRunner(
          { commonDir },
          {
            attempts,
            journal: {
              hasTerminal: () => false,
              appendTerminal: () => {},
              recordEvent: async (event: unknown) => journaled.push(event),
            },
            // A throw here would read as unclear too and hide the refusal.
            isAlive: () => false,
            now: () => '2026-12-27T00:02:00.000Z',
          },
        );

        expect(result).toEqual({ stop: true });
        expect(journaled).toEqual([]);
        expect(attempts.listRecords({ commonDir })).toEqual([before]);
      } finally {
        await removeFixture(commonDir);
      }
    });
  });

  it('a completed record with no gate at all behaves as today (no forced stop from this rule)', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await newCommonDir('no-gate');
    const item = 'RP-620-no-gate';
    try {
      attempts.acquire({
        commonDir,
        item,
        token: 'g1',
        baseSha: 'base',
        branch: 'runner/g1',
        worktree: '/fake/worktree',
        now: '2026-12-27T00:00:00.000Z',
      });
      attempts.recordTerminal({
        commonDir,
        item,
        token: 'g1',
        outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
        now: '2026-12-27T00:00:01.000Z',
      });
      await attempts.reconcileTerminal({
        commonDir,
        item,
        journal: { hasTerminal: () => false, appendTerminal: async () => {} },
        afterStep: () => {},
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: { hasTerminal: () => false, appendTerminal: () => {} },
          isAlive: () => {
            throw new Error('an absent gate must never reach a liveness check');
          },
          now: () => '2026-12-27T00:02:00.000Z',
        },
      );

      expect(result).toEqual({ stop: false });
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('a completed record with a finished (non-running) gate behaves as today', async () => {
    const [{ reconcileRunner }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await newCommonDir('finished-gate');
    const item = 'RP-620-finished-gate';
    try {
      await acquireCompletedWithGate({
        attempts,
        commonDir,
        item,
        token: 'g1',
        gate: {
          round: 1,
          head: 'a'.repeat(40),
          result: 'ship',
          reason: 'ship',
          runDir: '/fake/gate-run',
        },
      });

      const result = await reconcileRunner(
        { commonDir },
        {
          attempts,
          journal: { hasTerminal: () => false, appendTerminal: () => {} },
          isAlive: () => {
            throw new Error('a finished gate must never reach a liveness check');
          },
          now: () => '2026-12-27T00:02:00.000Z',
        },
      );

      expect(result).toEqual({ stop: false });
    } finally {
      await removeFixture(commonDir);
    }
  });
});
