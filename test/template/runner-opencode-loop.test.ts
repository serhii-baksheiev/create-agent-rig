import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/** RP-680: `runAttempt` with an OpenCode-shaped session digest, including its usage ceiling. */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'runner.mjs'),
).href;
const loadRunner = () => import(runnerModuleUrl);

const baseCtx = {
  commonDir: '/fake/common',
  item: 'RP-680-opencode-loop',
  token: 'oc1',
  baseSha: 'base-sha',
  branch: 'runner/RP-680-opencode-loop-oc1',
  worktree: '/fake/worktree',
  runDir: '/fake/run',
  attemptDir: '/fake/attempt',
};

/** The ports every test below shares, up to the point the two tests diverge. */
const sharedPorts = (calls: string[], digest: unknown) => ({
  child: {
    run: (command: string, args: string[]) => {
      if (command === 'node' && args.includes('duplicate-work.mjs')) {
        calls.push('duplicate');
        return { status: 0 };
      }
      calls.push('spawn');
      return { status: 0, pid: 99 };
    },
    wait: () => {
      calls.push('wait');
      return {
        status: 0,
        survivors: {
          status: 'unknown',
          remaining: [],
          processGroupEmpty: true,
          outputFileScan: 'complete',
        },
      };
    },
  },
  git: (args: string[]) => {
    if (args[0] === 'worktree') calls.push('worktree');
    return { status: 0, stdout: '' };
  },
  adapter: {
    comment: (_ticket: { id: string }, body: string) => {
      calls.push(body.includes('acquired') ? 'comment-acquired' : 'comment-terminal');
      return { ok: true, journalInstead: null };
    },
  },
  attempts: {
    acquire: () => {
      calls.push('acquire');
      return { ok: true, record: {} };
    },
    recordFlagIntent: () => calls.push('intent'),
    recordEffectStarted: () => calls.push('effect-started'),
    register: () => calls.push('register'),
    recordTerminal: ({ outcome }: { outcome: { trackerProjection?: string } }) => {
      calls.push(outcome.trackerProjection === 'pending' ? 'terminal-pending' : 'terminal-ack');
    },
    reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) => {
      journal.appendTerminal();
      calls.push('terminal-reconcile');
    },
  },
  unattended: {
    read: () =>
      calls.includes('arm')
        ? { on: true, item: baseCtx.item, runDir: baseCtx.runDir }
        : { on: false },
    write: () => calls.push('arm'),
    clear: () => calls.push('clear'),
  },
  realpath: async (candidate: string) => candidate,
  readDigest: () => {
    calls.push('digest');
    return digest;
  },
  journal: {
    hasTerminal: () => false,
    appendTerminal: () => calls.push('journal'),
  },
  now: () => '2026-12-20T00:00:00.000Z',
  env: { RIG_RUN_DIR: '/caller-owned-run' },
});

describe('RP-680 — an OpenCode-shaped digest safely under both ceilings completes and is projected as pushed', () => {
  it('a "steps"-sourced usage under maxTurns and maxBudgetUsd reaches outcome completed, with the observer invoked and the push accepted', async () => {
    const { runAttempt } = await loadRunner();
    const calls: string[] = [];
    const checks = { ran: true, results: [{ name: 'dod-0', ok: true }] };

    const ctx = {
      ...baseCtx,
      config: {
        timeoutS: 30,
        graceS: 5,
        maxTurns: 10,
        maxBudgetUsd: 5,
        allow: [],
        harness: 'opencode',
      },
    };
    const digest = {
      init: { trusted: true, servers: [], count: 0 },
      usage: { source: 'steps', numTurns: 2, costUsd: 0.1 },
    };

    const result = await runAttempt(ctx, {
      ...sharedPorts(calls, digest),
      observer: {
        snapshot: () => {
          calls.push('snapshot');
          return { refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha };
        },
        outcomeOf: (input: { checks: unknown }) => {
          expect(input.checks).toBe(checks);
          calls.push('observe');
          return { outcome: 'completed', reason: 'pushed-ahead-checks-green' };
        },
      },
      checks: {
        runOutsideChecks: () => {
          calls.push('outside-checks');
          return checks;
        },
      },
    });

    expect(result).toEqual({ outcome: 'completed', stop: false });
    expect(calls).toContain('observe');
    expect(calls).toContain('outside-checks');
    expect(calls.indexOf('digest')).toBeLessThan(calls.indexOf('outside-checks'));
  });
});

describe('RP-680 — an OpenCode-shaped usage over maxTurns holds as max-turns-exceeded, before the observer ever runs, and nothing is pushed', () => {
  it('a "steps"-sourced usage over maxTurns ends the attempt as hold/max-turns-exceeded without reaching the observer or outside checks', async () => {
    const { runAttempt } = await loadRunner();
    const calls: string[] = [];

    const ctx = {
      ...baseCtx,
      config: {
        timeoutS: 30,
        graceS: 5,
        maxTurns: 3,
        maxBudgetUsd: null,
        allow: [],
        harness: 'opencode',
      },
    };
    const digest = {
      init: { trusted: true, servers: [], count: 0 },
      usage: { source: 'steps', numTurns: 5, costUsd: 0.2 },
    };

    const ports = {
      ...sharedPorts(calls, digest),
      observer: {
        snapshot: () => {
          calls.push('snapshot');
          return { refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha };
        },
        outcomeOf: () => {
          calls.push('observe');
          throw new Error('outcomeOf must never be reached when the ceiling holds the attempt');
        },
      },
      checks: {
        runOutsideChecks: () => {
          calls.push('outside-checks');
          throw new Error(
            'runOutsideChecks must never be reached when the ceiling holds the attempt',
          );
        },
      },
    };

    const result = await runAttempt(ctx, ports);

    expect(result.outcome).toBe('hold');
    expect(result.reason).toBe('max-turns-exceeded');
    expect(calls).not.toContain('observe');
    expect(calls).not.toContain('outside-checks');
    expect(calls).toContain('comment-terminal');
  });
});
