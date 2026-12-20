import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/** RP-619 G5 integration: `child.wait(spawned)` returns check-run's existing
 * check-result event. runAttempt must classify it with stopClassOf and persist
 * stopClass in its terminal outcome/journal; no new port is required. */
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

describe('RP-619 G5 — survivor result reaches runAttempt', () => {
  it('stops the runner and records stopClass when check-run reports a remaining owned pid', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let terminal: unknown;
    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-survivor',
        token: 's1',
        baseSha: 'base',
        branch: 'runner/s1',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => ({
            schema: 1,
            outcome: 'pass',
            survivors: {
              status: 'found',
              remaining: [4242],
              processGroupEmpty: true,
              outputFileScan: 'complete',
            },
          }),
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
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
            armed ? { on: true, item: 'RP-619-survivor', runDir: '/fake/run' } : { on: false },
          write: () => {
            armed = true;
          },
          clear: () => {},
        },
        realpath: async (value: string) => value,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base' }),
          outcomeOf: () => ({ outcome: 'completed' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      },
    );
    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(terminal).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ stopClass: 'stop' }) }),
    );
  });

  it('holds the item, continues the runner, and persists no-report when check-run returns no survivor report', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let terminal: unknown;
    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-no-report',
        token: 'n1',
        baseSha: 'base',
        branch: 'runner/n1',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => null,
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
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
            armed ? { on: true, item: 'RP-619-no-report', runDir: '/fake/run' } : { on: false },
          write: () => {
            armed = true;
          },
          clear: () => {},
        },
        realpath: async (value: string) => value,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base' }),
          outcomeOf: () => ({ outcome: 'completed' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      },
    );
    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: false }));
    expect(terminal).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ stopClass: 'no-report' }) }),
    );
  });

  it('holds only the item and persists found-reaped when every found pid was reaped', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let terminal: unknown;
    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-found-reaped',
        token: 'r1',
        baseSha: 'base',
        branch: 'runner/r1',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => ({
            survivors: {
              status: 'found',
              remaining: [],
              processGroupEmpty: true,
              outputFileScan: 'complete',
            },
          }),
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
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
            armed ? { on: true, item: 'RP-619-found-reaped', runDir: '/fake/run' } : { on: false },
          write: () => {
            armed = true;
          },
          clear: () => {},
        },
        realpath: async (value: string) => value,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base' }),
          outcomeOf: () => ({ outcome: 'completed' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      },
    );
    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: false }));
    expect(terminal).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ stopClass: 'found-reaped' }) }),
    );
  });

  it('stops the runner and persists stop when an otherwise clean unknown scan is unavailable', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let terminal: unknown;
    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-scan-unavailable',
        token: 'u1',
        baseSha: 'base',
        branch: 'runner/u1',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => ({
            survivors: {
              status: 'unknown',
              remaining: [],
              processGroupEmpty: true,
              outputFileScan: 'unavailable',
            },
          }),
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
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
            armed
              ? { on: true, item: 'RP-619-scan-unavailable', runDir: '/fake/run' }
              : { on: false },
          write: () => {
            armed = true;
          },
          clear: () => {},
        },
        realpath: async (value: string) => value,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base' }),
          outcomeOf: () => ({ outcome: 'completed' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      },
    );
    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(terminal).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ stopClass: 'stop' }) }),
    );
  });

  it('stops the runner and persists stop when an otherwise clean unknown scan fails', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let terminal: unknown;
    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-scan-failed',
        token: 'f1',
        baseSha: 'base',
        branch: 'runner/f1',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => ({
            survivors: {
              status: 'unknown',
              remaining: [],
              processGroupEmpty: true,
              outputFileScan: 'failed',
            },
          }),
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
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
            armed ? { on: true, item: 'RP-619-scan-failed', runDir: '/fake/run' } : { on: false },
          write: () => {
            armed = true;
          },
          clear: () => {},
        },
        realpath: async (value: string) => value,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base' }),
          outcomeOf: () => ({ outcome: 'completed' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      },
    );
    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(terminal).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ stopClass: 'stop' }) }),
    );
  });

  it('persists clean-unknown and allows the runner to continue for an empty completed survivor scan', async () => {
    const { runAttempt } = await load();
    let armed = false;
    let terminal: unknown;
    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-clean',
        token: 'c2',
        baseSha: 'base',
        branch: 'runner/c2',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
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
        adapter: { comment: () => ({ ok: true }) },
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
            armed ? { on: true, item: 'RP-619-clean', runDir: '/fake/run' } : { on: false },
          write: () => {
            armed = true;
          },
          clear: () => {},
        },
        realpath: async (v: string) => v,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base' }),
          outcomeOf: () => ({ outcome: 'completed' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      },
    );
    expect(result).toEqual(expect.objectContaining({ stop: false }));
    expect(terminal).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ stopClass: 'clean-unknown' }) }),
    );
  });
});
