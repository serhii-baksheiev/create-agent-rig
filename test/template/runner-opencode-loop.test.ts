import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-680 — one loop-level pass of `runAttempt` (`runner/runner.mjs`, already
 * shipped and harness-agnostic by design) carrying an OpenCode-shaped
 * session digest end to end, modelled directly on
 * `test/template/runner-loop.test.ts`'s ports-level fixtures.
 *
 * Decision 8's own closing bullet ("Everything after the session is
 * unchanged: the observer, the scope and credential check over the pushed
 * diff, the outside checks and the terminal record do not know which client
 * ran") means `runAttempt` itself needs no opencode-specific branch for the
 * observer/checks/terminal machinery — `digest.init` is already the
 * harness-neutral `{ trusted, servers, count }` shape both dispatchers
 * produce. What IS harness-specific, and not yet wired at all, is the
 * CEILING check: today `runAttempt` always reads `digest.usage` through
 * `claude-dispatch.mjs`'s `exceedsCeiling`, whose `KNOWN_USAGE_SOURCES` is
 * `['result', 'stream-partial', 'none']` — an OpenCode `usageOfOpencode`
 * digest's `source: 'steps'` is UNRECOGNISED there, so it reads as
 * `usage-unknown` regardless of whether the real ceiling was exceeded. Both
 * tests below are red today for exactly that reason: the first expects a
 * `'steps'`-sourced usage safely under both ceilings to reach `completed`
 * (today it holds as `usage-unknown` instead), and the second expects a
 * `'steps'`-sourced usage over `maxTurns` to hold with the SPECIFIC reason
 * `'max-turns-exceeded'` (today it also holds, but as `usage-unknown`,
 * which is the wrong reason for the wrong cause — a budget-ceiling check
 * that has gone entirely unverified, not one that measured a real
 * overrun). A production fix must select `exceedsOpencodeCeiling` when
 * `ctx.config.harness === 'opencode'`; this file does not prescribe HOW
 * that seam is injected, only the externally observable behaviour.
 *
 * `runAttempt`'s CLI wiring itself (`runCliAttempt`, same file) is not
 * exercised here — selecting which dispatch module to spawn by
 * `config.harness` is a wiring decision with no ports-level seam today, and
 * a real end-to-end check needs the runner-layer `.opencode/` tree and
 * install manifest slice A has not shipped yet in this worktree. That gap is
 * named, not silently assumed closed, in this change's own report.
 */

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
