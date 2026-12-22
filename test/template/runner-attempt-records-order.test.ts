import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Pins where `runAttempt`'s `sweepAttemptRecords` port is consulted relative
 * to two other decisions: the hold returned when the check-run child cannot
 * be confirmed live, and the hold returned when `verifyScripts` reports a
 * mismatch.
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

const context = (item = 'RP-683-attempt-records-order') => ({
  commonDir: '/fake/common',
  item,
  token: 't1',
  baseSha: 'base-sha',
  branch: `runner/${item}-t1`,
  worktree: '/fake/worktree',
  runDir: '/fake/run',
  attemptDir: '/fake/attempt',
  config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
});

type Ctx = ReturnType<typeof context>;

const baseAttempts = () => ({
  acquire: () => ({ ok: true, record: {} }),
  recordFlagIntent: () => {},
  recordEffectStarted: () => {},
  register: () => {},
  recordTerminal: () => {},
  reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) =>
    journal.appendTerminal(),
});

const runChild = (command: string, args: string[]) =>
  command === 'node' && args.includes('duplicate-work.mjs')
    ? { status: 0 }
    : { status: 0, pid: 42 };

const basePorts = (ctx: Ctx, armedRef: { armed: boolean }) => ({
  git: () => ({ status: 0, stdout: '' }),
  adapter: { comment: () => ({ ok: true, journalInstead: null }) },
  attempts: baseAttempts(),
  unattended: {
    read: () => (armedRef.armed ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false }),
    write: () => {
      armedRef.armed = true;
    },
    clear: () => {
      armedRef.armed = false;
    },
  },
  realpath: async (candidate: string) => candidate,
  observer: {
    snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
    outcomeOf: () => {
      throw new Error('reached past the hold this test is pinning');
    },
  },
  journal: { hasTerminal: () => false, appendTerminal: () => {} },
  now: () => '2026-12-21T00:00:00.000Z',
  env: {},
});

describe('a check-run child the runner cannot confirm live still reaches the attempt-records sweep', () => {
  it('a hit from the sweep is the reported hold reason', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };

    const result = await runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      child: {
        run: runChild,
        wait: () => null,
        detachedLiveness: () => 'unknown',
      },
      readDigest: () => {
        throw new Error('read before the sweep had decided the outcome');
      },
      sweepAttemptRecords: () => ({ outcome: 'hit' }),
    });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'credential-in-attempt-records',
        detachedLiveness: 'unknown',
      }),
    );
  });

  it('an unreadable sweep is the reported hold reason', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };

    const result = await runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      child: {
        run: runChild,
        wait: () => null,
        detachedLiveness: () => 'unknown',
      },
      readDigest: () => {
        throw new Error('read before the sweep had decided the outcome');
      },
      sweepAttemptRecords: () => ({ outcome: 'unreadable' }),
    });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'attempt-records-unreadable',
        detachedLiveness: 'unknown',
      }),
    );
  });

  it('a bound sweep is the reported hold reason', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };

    const result = await runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      child: {
        run: runChild,
        wait: () => null,
        detachedLiveness: () => 'unknown',
      },
      readDigest: () => {
        throw new Error('read before the sweep had decided the outcome');
      },
      sweepAttemptRecords: () => ({ outcome: 'bound' }),
    });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'attempt-records-bound',
        detachedLiveness: 'unknown',
      }),
    );
  });

  it('control: a clean sweep leaves the hold reason as detached-liveness-unknown', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };

    const result = await runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      child: {
        run: runChild,
        wait: () => null,
        detachedLiveness: () => 'unknown',
      },
      readDigest: () => {
        throw new Error('read before the sweep had decided the outcome');
      },
      sweepAttemptRecords: () => ({ outcome: 'clean' }),
    });

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'detached-liveness-unknown' }),
    );
  });
});

describe('a verifyScripts mismatch and an attempt-records sweep finding on the same attempt', () => {
  const cleanCheckResult = {
    status: 0,
    survivors: {
      status: 'unknown' as const,
      remaining: [] as unknown[],
      processGroupEmpty: true,
      outputFileScan: 'complete',
    },
  };

  const runWithSweepOutcome = async (sweepOutcome: { outcome: string }) => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };

    return runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      child: { run: runChild, wait: () => cleanCheckResult },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      sweepAttemptRecords: () => sweepOutcome,
      verifyScripts: async () => ({ ok: false }),
    });
  };

  it('a credential hit still runs the scripts check, and a mismatch is recorded beside the credential reason rather than replacing it', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };
    let verifyScriptsCalls = 0;
    let commentCalls = 0;

    const result = await runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      adapter: {
        comment: () => {
          commentCalls += 1;
          return { ok: true, journalInstead: null };
        },
      },
      child: { run: runChild, wait: () => cleanCheckResult },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      sweepAttemptRecords: () => ({ outcome: 'hit', recordsRemoved: true }),
      verifyScripts: async () => {
        verifyScriptsCalls += 1;
        return { ok: false };
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'credential-in-attempt-records',
        recordsRemoved: true,
        runnerScriptsChanged: true,
        stop: true,
      }),
    );
    expect(verifyScriptsCalls).toBe(1);
    // the only comment call on this path is the 'acquired' projection made
    // before the sweep ever ran; no terminal is ever projected to the tracker
    expect(commentCalls).toBe(1);
    expect(armedRef.armed).toBe(true);
  });

  it('a credential hit whose scripts check reports clean carries no scripts-changed marker, and clears the flag', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };
    let verifyScriptsCalls = 0;

    const result = await runAttempt(ctx, {
      ...basePorts(ctx, armedRef),
      child: { run: runChild, wait: () => cleanCheckResult },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      sweepAttemptRecords: () => ({ outcome: 'hit', recordsRemoved: true }),
      verifyScripts: async () => {
        verifyScriptsCalls += 1;
        return { ok: true };
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'credential-in-attempt-records',
        recordsRemoved: true,
      }),
    );
    expect(result).not.toHaveProperty('runnerScriptsChanged');
    expect(verifyScriptsCalls).toBe(1);
    expect(armedRef.armed).toBe(false);
  });

  it('pinning: an unreadable attempt directory leaves the scripts-changed hold in place, naming the records outcome it found', async () => {
    const result = await runWithSweepOutcome({ outcome: 'unreadable' });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'runner-scripts-changed',
        attemptRecords: 'unreadable',
      }),
    );
  });

  it('pinning: an over-bound attempt directory leaves the scripts-changed hold in place, naming the records outcome it found', async () => {
    const result = await runWithSweepOutcome({ outcome: 'bound' });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'runner-scripts-changed',
        attemptRecords: 'bound',
      }),
    );
  });
});

describe('a throw from the check-run child or its registration still reaches the attempt-records sweep', () => {
  it('a wait() rejection is preceded by exactly one sweep call, and runAttempt rejects with the same error', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };
    let sweepCalls = 0;
    const waitError = new Error('malformed events.jsonl line');

    await expect(
      runAttempt(ctx, {
        ...basePorts(ctx, armedRef),
        child: {
          run: runChild,
          wait: () => {
            throw waitError;
          },
        },
        readDigest: () => {
          throw new Error('reached past the throw this test pins');
        },
        sweepAttemptRecords: () => {
          sweepCalls += 1;
          return { outcome: 'clean' };
        },
      }),
    ).rejects.toBe(waitError);

    expect(sweepCalls).toBe(1);
  });

  it('an attempts.register() rejection after the check-run child spawns is preceded by exactly one sweep call, and runAttempt rejects with the same error', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context();
    const armedRef = { armed: false };
    let sweepCalls = 0;
    const registerError = new Error('register failed');

    await expect(
      runAttempt(ctx, {
        ...basePorts(ctx, armedRef),
        attempts: {
          ...baseAttempts(),
          register: () => {
            throw registerError;
          },
        },
        child: { run: runChild, wait: () => null, detachedLiveness: () => 'unknown' },
        readDigest: () => {
          throw new Error('reached past the throw this test pins');
        },
        sweepAttemptRecords: () => {
          sweepCalls += 1;
          return { outcome: 'clean' };
        },
      }),
    ).rejects.toBe(registerError);

    expect(sweepCalls).toBe(1);
  });
});
