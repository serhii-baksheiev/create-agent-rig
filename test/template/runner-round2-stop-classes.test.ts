import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 round 2 — every terminal that follows a check receipt retains the
 * receipt's survivor stop class. These are integration tests over
 * `runAttempt`'s existing ports: no runner-only test interface is introduced.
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
const load = () => import(runnerUrl);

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

const cleanReceipt = {
  survivors: {
    status: 'unknown',
    remaining: [],
    processGroupEmpty: true,
    outputFileScan: 'complete',
  },
};

// The non-empty group is the only survivor condition that makes this receipt
// `stop`; it lets each terminal case below vary only its own terminal cause.
const stopReceipt = {
  survivors: {
    status: 'unknown',
    remaining: [],
    processGroupEmpty: false,
    outputFileScan: 'complete',
  },
};

const run = async ({
  item,
  checkResult = stopReceipt,
  detachedLiveness,
  readDigest = () => ({
    init: { trusted: true, servers: [], count: 0 },
    usage: { source: 'result', numTurns: 1 },
  }),
  mismatchFlagRunDir = false,
}: {
  item: string;
  checkResult?: object | null;
  detachedLiveness?: () => string;
  readDigest?: () => object;
  mismatchFlagRunDir?: boolean;
}) => {
  const { runAttempt } = await load();
  const ctx = context(item);
  const terminals: unknown[] = [];
  const journaled: unknown[] = [];
  let armed = false;
  let armedReads = 0;

  const result = await runAttempt(ctx, {
    child: {
      run: (command: string, args: string[]) =>
        command === 'node' && args.includes('duplicate-work.mjs')
          ? { status: 0 }
          : { status: 0, pid: 42 },
      wait: () => checkResult,
      detachedLiveness,
    },
    git: () => ({ status: 0, stdout: '' }),
    adapter: { comment: () => ({ ok: true }) },
    attempts: {
      acquire: () => ({ ok: true }),
      recordFlagIntent: () => {},
      recordEffectStarted: () => {},
      register: () => {},
      recordTerminal: (entry: unknown) => {
        terminals.push(entry);
      },
      reconcileTerminal: () => {},
    },
    unattended: {
      read: () => {
        if (!armed) return { on: false };
        armedReads += 1;
        return {
          on: true,
          item: ctx.item,
          // The first armed read is runUnattendedAttempt's ownership
          // verification. The second is clearUnattendedAttempt's own read;
          // only it sees a different flag directory.
          runDir: mismatchFlagRunDir && armedReads > 1 ? '/fake/armed-run' : ctx.runDir,
        };
      },
      write: () => {
        armed = true;
      },
      clear: () => {
        armed = false;
      },
    },
    realpath: async (candidate: string) =>
      mismatchFlagRunDir && candidate === ctx.runDir ? '/different-run' : candidate,
    observer: {
      snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
      outcomeOf: () => ({ outcome: 'completed' }),
    },
    checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
    readDigest,
    journal: {
      hasTerminal: () => false,
      appendTerminal: (entry: unknown) => {
        journaled.push(entry);
      },
    },
    now: () => '2026-12-11T00:00:00.000Z',
    env: {},
  });

  return { result, terminals, journaled };
};

describe('RP-619 round 2 — native no-report terminal', () => {
  it('journals no-report when a native wait has no receipt and detached liveness is unknown', async () => {
    const { result, terminals, journaled } = await run({
      item: 'RP-619-native-no-report',
      checkResult: null,
      detachedLiveness: () => 'unknown',
    });

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'detached-liveness-unknown', stop: true }),
    );
    expect(terminals).toEqual([
      expect.objectContaining({
        outcome: expect.objectContaining({ stopClass: 'no-report' }),
      }),
    ]);
    expect(journaled).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ stopClass: 'no-report' }),
        }),
      }),
    ]);
  });
});

describe('RP-619 round 2 — fallback terminals retain their precomputed survivor class', () => {
  const cases: Array<{
    name: string;
    checkResult?: object | null;
    readDigest: () => object;
    mismatchFlagRunDir?: boolean;
    stopClass: string;
  }> = [
    {
      name: 'digest unreadable',
      readDigest: () => {
        throw new Error('digest unavailable');
      },
      stopClass: 'stop',
    },
    {
      name: 'untrusted init',
      readDigest: () => ({
        init: { trusted: false, servers: ['unexpected'], count: 1 },
        usage: {},
      }),
      stopClass: 'stop',
    },
    {
      name: 'usage ceiling',
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 5 },
      }),
      stopClass: 'stop',
    },
    {
      name: 'early flag-clear failure',
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      mismatchFlagRunDir: true,
      stopClass: 'stop',
    },
    {
      name: 'normal flag-clear failure',
      checkResult: cleanReceipt,
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      mismatchFlagRunDir: true,
      stopClass: 'clean-unknown',
    },
  ];

  it.each(cases)('persists the already-classified receipt through $name', async (scenario) => {
    const { result, terminals } = await run({
      item: `RP-619-stop-class-${scenario.name.replaceAll(' ', '-')}`,
      checkResult: scenario.checkResult,
      readDigest: scenario.readDigest,
      mismatchFlagRunDir: scenario.mismatchFlagRunDir,
    });

    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(terminals.at(-1)).toEqual(
      expect.objectContaining({
        outcome: expect.objectContaining({ stopClass: scenario.stopClass }),
      }),
    );
  });
});
