import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G14b — runAttempt failure handling.
 *
 * Uses the G14a `runAttempt(ctx, ports)` surface. The relevant ports retain
 * their existing shapes: a native child reports `{ status }`, attempt-store
 * methods are the `attempts.mjs` exports, the unattended port is G10's
 * `{ read, write, clear }`, and terminal recovery receives G9's
 * `{ hasTerminal, appendTerminal }` journal shape. `adapter.comment` is the
 * only tracker projection: no claim or status-mutating adapter method belongs
 * in the runner contract. A terminal return is `{ outcome, reason?, stop }`.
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
const dispatchModuleUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'claude-dispatch.mjs',
  ),
).href;
const loadDispatch = () => import(dispatchModuleUrl);
const attemptsModuleUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'attempts.mjs',
  ),
).href;
const loadAttempts = () => import(attemptsModuleUrl);

const context = (item = 'RP-619-failure') => ({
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

describe('RP-619 G14b — untrusted init', () => {
  it('holds and stops on an untrusted init, preserving only server names in the terminal record without outside checks or another dispatch', async () => {
    const { runAttempt } = await loadRunner();
    const calls: string[] = [];
    let terminal: unknown;
    let outsideChecks = 0;
    let armed = false;

    const result = await runAttempt(context('RP-619-untrusted'), {
      child: {
        run: (
          command: string,
          args: string[],
          options: { env: Record<string, string | undefined> },
        ) => {
          if (command === 'node' && args.includes('duplicate-work.mjs')) {
            calls.push('duplicate');
            expect(options.env.RIG_RUN_DIR).toBeUndefined();
            return { status: 0 };
          }
          calls.push('dispatch');
          return { status: 0, pid: 42 };
        },
        wait: () => ({ status: 3 }),
      },
      git: () => ({ status: 0, stdout: '' }),
      adapter: { comment: () => ({ ok: true, journalInstead: null }) },
      attempts: {
        acquire: () => ({ ok: true, record: {} }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: (entry: unknown) => {
          terminal = entry;
        },
        reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) =>
          journal.appendTerminal(),
      },
      unattended: {
        read: () =>
          armed ? { on: true, item: 'RP-619-untrusted', runDir: '/fake/run' } : { on: false },
        write: () => {
          armed = true;
        },
        clear: () => {},
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: 'base-sha' }),
        outcomeOf: () => {
          throw new Error('observer must not decide an untrusted init');
        },
      },
      checks: {
        runOutsideChecks: () => {
          outsideChecks += 1;
          return { ran: true, results: [] };
        },
      },
      readDigest: () => ({
        init: { trusted: false, servers: ['unexpected-mcp'], count: 1 },
        usage: { source: 'result', numTurns: 1 },
      }),
      journal: { hasTerminal: () => false, appendTerminal: () => {} },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run' },
    });

    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(calls).toEqual(['duplicate', 'dispatch']);
    expect(outsideChecks).toBe(0);
    expect(terminal).toEqual(
      expect.objectContaining({
        outcome: expect.objectContaining({
          outcome: 'hold',
          init: { trusted: false, servers: ['unexpected-mcp'], count: 1 },
        }),
      }),
    );
  });
});

describe('RP-619 G14b — usage ceiling', () => {
  it('stops with the ceiling diagnosis when the real usage helper reports max turns exceeded', async () => {
    const { runAttempt } = await loadRunner();
    const { exceedsCeiling } = await loadDispatch();
    const ctx = context('RP-619-ceiling');
    const usage = { source: 'result', numTurns: 5 };
    expect(exceedsCeiling(usage, ctx.config)).toEqual({
      exceeded: true,
      reason: 'max-turns-exceeded',
    });
    let checks = 0;
    let observed = 0;
    let armed = false;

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
      adapter: { comment: () => ({ ok: true, journalInstead: null }) },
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
        outcomeOf: () => {
          observed += 1;
          return { outcome: 'completed', reason: 'must-not-launder-usage' };
        },
      },
      checks: {
        runOutsideChecks: () => {
          checks += 1;
          return { ran: true, results: [] };
        },
      },
      readDigest: () => ({ init: { trusted: true, servers: [], count: 0 }, usage }),
      journal: { hasTerminal: () => false, appendTerminal: () => {} },
      now: () => '2026-12-10T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'max-turns-exceeded', stop: true }),
    );
    expect(checks).toBe(0);
    expect(observed).toBe(0);
  });
});

describe('RP-619 D9 — unreadable session digest', () => {
  it('holds and stops with a durable non-completed terminal when its owned check closes but the digest cannot be read', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context('RP-619-digest-unreadable');
    const privateMarker = 'private-digest-marker';
    const recordedTerminals: unknown[] = [];
    const journaledTerminals: unknown[] = [];
    let armed = false;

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
      adapter: { comment: () => ({ ok: true, journalInstead: null }) },
      attempts: {
        acquire: () => ({ ok: true, record: {} }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: (entry: unknown) => {
          recordedTerminals.push(entry);
        },
        reconcileTerminal: ({
          journal,
        }: {
          journal: { appendTerminal: (entry: unknown) => void };
        }) => {
          journal.appendTerminal({ terminal: recordedTerminals.at(-1) });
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
        outcomeOf: () => {
          throw new Error('must not observe after an unreadable digest');
        },
      },
      checks: {
        runOutsideChecks: () => {
          throw new Error('must not run outside checks after an unreadable digest');
        },
      },
      readDigest: () => {
        throw new Error(privateMarker);
      },
      journal: {
        hasTerminal: () => false,
        appendTerminal: (entry: unknown) => {
          journaledTerminals.push(entry);
        },
      },
      now: () => '2026-12-10T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(recordedTerminals).toEqual([
      expect.objectContaining({
        outcome: expect.objectContaining({
          outcome: 'hold',
          reason: 'digest-unreadable',
          trackerProjection: 'pending',
        }),
      }),
      expect.objectContaining({
        outcome: expect.objectContaining({
          outcome: 'hold',
          reason: 'digest-unreadable',
          trackerProjection: 'complete',
        }),
      }),
    ]);
    expect(journaledTerminals).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ outcome: 'hold' }),
        }),
      }),
    ]);
    expect(JSON.stringify({ result, recordedTerminals, journaledTerminals })).not.toContain(
      privateMarker,
    );
  });
});

describe('RP-619 G14b — terminal journal failure', () => {
  it('keeps ownership and stops when an unknown detached child has no report and its terminal journal append rejects', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-journal-failure-')));
    const ctx = { ...context('RP-619-journal-failure'), commonDir };
    let armed = false;

    try {
      const result = await runAttempt(ctx, {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => null,
          detachedLiveness: () => 'unknown',
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true, journalInstead: null }) },
        attempts,
        unattended: {
          read: () => (armed ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false }),
          write: () => {
            armed = true;
          },
          clear: () => {
            throw new Error('unknown detached liveness must retain its unattended ownership');
          },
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
        journal: {
          hasTerminal: () => false,
          appendTerminal: () => {
            throw new Error('journal unavailable');
          },
        },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item: ctx.item, terminal: expect.any(Object) }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('stops after a rejected early hold-item terminal journal for both found-reaped and normal-exit no-report', async () => {
    const { runAttempt } = await loadRunner();

    for (const [suffix, checkResult] of [
      [
        'found-reaped',
        {
          survivors: {
            status: 'found',
            remaining: [],
            processGroupEmpty: true,
            outputFileScan: 'complete',
          },
        },
      ],
      ['no-report', null],
    ] as const) {
      const attempts = await loadAttempts();
      const commonDir = await realpath(
        await mkdtemp(path.join(tmpdir(), `runner-hold-journal-${suffix}-`)),
      );
      const ctx = { ...context(`RP-619-hold-journal-${suffix}`), commonDir };
      let armed = false;
      let journalAttempts = 0;

      try {
        const result = await runAttempt(ctx, {
          child: {
            run: (command: string, args: string[]) =>
              command === 'node' && args.includes('duplicate-work.mjs')
                ? { status: 0 }
                : { status: 0, pid: 42 },
            wait: () => checkResult,
          },
          git: () => ({ status: 0, stdout: '' }),
          adapter: { comment: () => ({ ok: true }) },
          attempts,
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
            outcomeOf: () => ({ outcome: 'completed' }),
          },
          checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
          readDigest: () => ({ init: { trusted: true, servers: [], count: 0 }, usage: {} }),
          journal: {
            hasTerminal: () => false,
            appendTerminal: () => {
              journalAttempts += 1;
              throw new Error('journal unavailable');
            },
          },
          now: () => '2026-12-10T00:00:00.000Z',
          env: {},
        });

        expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
        expect(journalAttempts).toBe(1);
        expect(attempts.listRecords({ commonDir })).toEqual([
          expect.objectContaining({
            item: ctx.item,
            token: ctx.token,
            terminal: expect.objectContaining({
              outcome: expect.objectContaining({ stopClass: suffix }),
            }),
          }),
        ]);
      } finally {
        await removeFixture(commonDir);
      }
    }
  });
});

describe('RP-619 G16 — owned interrupt precedence over unknown detached liveness', () => {
  it('records the original interrupted terminal when its owned SIGINT teardown races a missing report', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-interrupt-no-report-')),
    );
    const ctx = { ...context('RP-619-interrupt-no-report'), commonDir };
    const journaled: unknown[] = [];
    let armed = false;
    let teardownCalls = 0;
    let clearCalls = 0;

    try {
      const result = await runAttempt(ctx, {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => {
            process.emit('SIGINT');
            return null;
          },
          interrupt: (spawned: { pid: number }) => {
            expect(spawned).toEqual({ status: 0, pid: 42 });
            teardownCalls += 1;
          },
          detachedLiveness: () => 'unknown',
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
        attempts,
        unattended: {
          read: () => (armed ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false }),
          write: () => {
            armed = true;
          },
          clear: () => {
            clearCalls += 1;
          },
        },
        realpath: async (candidate: string) => candidate,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
          outcomeOf: () => {
            throw new Error('interrupt must not observe an outcome');
          },
        },
        checks: {
          runOutsideChecks: () => {
            throw new Error('interrupt must not run outside checks');
          },
        },
        readDigest: () => {
          throw new Error('interrupt must not read a digest');
        },
        journal: {
          hasTerminal: () => false,
          appendTerminal: (entry: unknown) => {
            journaled.push(entry);
          },
        },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(
        expect.objectContaining({ outcome: 'interrupted', reason: 'interrupted', stop: true }),
      );
      expect(teardownCalls).toBe(1);
      expect(clearCalls).toBe(0);
      expect(journaled).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({
              outcome: 'interrupted',
              reason: 'interrupted',
              stopClass: 'interrupted',
            }),
          }),
        }),
      ]);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({
              outcome: 'interrupted',
              reason: 'interrupted',
              stopClass: 'interrupted',
            }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('releases a retained interrupted attempt only after its owned check returns a fresh complete clean survivor receipt', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-interrupt-clean-receipt-')),
    );
    const ctx = { ...context('RP-619-interrupt-clean-receipt'), commonDir };
    let armed = false;
    let teardownCalls = 0;

    try {
      const result = await runAttempt(ctx, {
        child: {
          run: (command: string, args: string[]) =>
            command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 },
          wait: () => {
            process.emit('SIGINT');
            return {
              survivors: {
                status: 'unknown',
                remaining: [],
                processGroupEmpty: true,
                outputFileScan: 'complete',
              },
            };
          },
          interrupt: () => {
            teardownCalls += 1;
          },
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
        attempts,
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
          outcomeOf: () => {
            throw new Error('interrupt must not observe an outcome');
          },
        },
        checks: {
          runOutsideChecks: () => {
            throw new Error('interrupt must not run outside checks');
          },
        },
        readDigest: () => {
          throw new Error('interrupt must not read a digest');
        },
        journal: { hasTerminal: () => false, appendTerminal: () => {} },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(
        expect.objectContaining({ outcome: 'interrupted', reason: 'interrupted', stop: true }),
      );
      expect(teardownCalls).toBe(1);
      expect(armed).toBe(false);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
    } finally {
      await removeFixture(commonDir);
    }
  });
});

describe('RP-619 G14b — flag ownership changes before clear', () => {
  it('holds, journals, and retains the attempt when the flag no longer belongs to this item instead of clearing or releasing it', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-foreign-flag-')));
    const ctx = { ...context('RP-619-foreign-flag'), commonDir };
    let reads = 0;
    let clears = 0;
    const journaled: unknown[] = [];
    let terminalReconciliations = 0;

    try {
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
        adapter: { comment: () => ({ ok: true, journalInstead: null }) },
        attempts: {
          ...attempts,
          reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
            terminalReconciliations += 1;
            return attempts.reconcileTerminal(args);
          },
        },
        unattended: {
          read: () => {
            reads += 1;
            if (reads === 1) return { on: false };
            if (reads === 2) return { on: true, item: ctx.item, runDir: ctx.runDir };
            return { on: true, item: 'RP-619-foreign', runDir: '/foreign/run' };
          },
          write: () => {},
          clear: () => {
            clears += 1;
          },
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
        journal: {
          hasTerminal: () => false,
          appendTerminal: (entry: unknown) => {
            journaled.push(entry);
          },
        },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
      expect(clears).toBe(0);
      expect(terminalReconciliations).toBe(0);
      expect(journaled).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'hold' }),
          }),
        }),
      ]);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'hold' }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('durably journals an arm-verification HOLD while retaining the acquired record and leaving a foreign flag untouched', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-arm-hold-')));
    const ctx = { ...context('RP-619-arm-foreign'), commonDir };
    const journaled: unknown[] = [];
    const childCommands: string[] = [];
    let clears = 0;
    let terminalReconciliations = 0;
    let reads = 0;

    try {
      const result = await runAttempt(ctx, {
        child: {
          run: (command: string, args: string[]) => {
            childCommands.push(command);
            return command === 'node' && args.includes('duplicate-work.mjs')
              ? { status: 0 }
              : { status: 0, pid: 42 };
          },
          wait: () => {
            throw new Error('the check-run must not start after arm verification fails');
          },
        },
        git: () => ({ status: 0, stdout: '' }),
        adapter: { comment: () => ({ ok: true }) },
        attempts: {
          ...attempts,
          reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
            terminalReconciliations += 1;
            return attempts.reconcileTerminal(args);
          },
        },
        unattended: {
          read: () => {
            reads += 1;
            return reads === 1
              ? { on: false }
              : { on: true, item: 'RP-619-foreign', runDir: '/foreign/run' };
          },
          write: () => {},
          clear: () => {
            clears += 1;
          },
        },
        realpath: async (candidate: string) => candidate,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
          outcomeOf: () => {
            throw new Error('an unarmed attempt has no observed outcome');
          },
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
        readDigest: () => ({ init: { trusted: true, servers: [], count: 0 }, usage: {} }),
        journal: {
          hasTerminal: () => false,
          appendTerminal: (entry: unknown) => {
            journaled.push(entry);
          },
        },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
      expect(childCommands).toEqual(['node']);
      expect(clears).toBe(0);
      expect(terminalReconciliations).toBe(0);
      expect(journaled).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'hold' }),
          }),
        }),
      ]);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'hold' }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('durably journals an early terminal HOLD while retaining its record when the owned flag changes before clear', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-early-clear-hold-')),
    );
    const ctx = { ...context('RP-619-early-clear-foreign'), commonDir };
    const journaled: unknown[] = [];
    let reads = 0;
    let clears = 0;
    let terminalReconciliations = 0;

    try {
      const result = await runAttempt(ctx, {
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
          ...attempts,
          reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
            terminalReconciliations += 1;
            return attempts.reconcileTerminal(args);
          },
        },
        unattended: {
          read: () => {
            reads += 1;
            if (reads === 1) return { on: false };
            if (reads === 2) return { on: true, item: ctx.item, runDir: ctx.runDir };
            return { on: true, item: 'RP-619-foreign', runDir: '/foreign/run' };
          },
          write: () => {},
          clear: () => {
            clears += 1;
          },
        },
        realpath: async (candidate: string) => candidate,
        observer: {
          snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
          outcomeOf: () => {
            throw new Error('untrusted init must take the early terminal path');
          },
        },
        checks: {
          runOutsideChecks: () => {
            throw new Error('untrusted init must not run outside checks');
          },
        },
        readDigest: () => ({ init: { trusted: false, servers: ['foreign'], count: 1 }, usage: {} }),
        journal: {
          hasTerminal: () => false,
          appendTerminal: (entry: unknown) => {
            journaled.push(entry);
          },
        },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
      expect(clears).toBe(0);
      expect(terminalReconciliations).toBe(0);
      expect(journaled).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'hold' }),
          }),
        }),
      ]);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ outcome: 'hold' }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });
});

describe('RP-619 G14b — tracker projection', () => {
  it('uses comments only and projects a plan-md journalInstead response without claiming or moving status', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context('RP-619-plan');
    const commentCalls: unknown[][] = [];
    const projections: unknown[] = [];
    let armed = false;

    await runAttempt(ctx, {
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
        comment: (...args: unknown[]) => {
          commentCalls.push(args);
          return { ok: false, journalInstead: `${ctx.item} — ${args[1]}` };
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
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => {},
        recordEvent: (entry: unknown) => {
          projections.push(entry);
        },
      },
      now: () => '2026-12-10T00:00:00.000Z',
      env: {},
    });

    expect(commentCalls).toEqual([
      [{ id: ctx.item }, 'acquired', { env: {} }],
      [{ id: ctx.item }, 'terminal: completed', { env: {} }],
    ]);
    expect(projections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({ journalInstead: `${ctx.item} — acquired` }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({ journalInstead: `${ctx.item} — terminal: completed` }),
        }),
      ]),
    );
  });

  it('persists the observer, outside-check, and usage evidence in every normal terminal', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context('RP-619-terminal-evidence');
    const observer = {
      outcome: 'completed',
      reason: 'pushed-ahead-checks-green',
      branch: 'runner/evidence',
    };
    const checks = { ran: true, results: [{ name: 'dod-0', ok: true }] };
    const usage = { source: 'result', numTurns: 2 };
    let terminal: unknown;
    let armed = false;

    await runAttempt(ctx, {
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
        read: () => (armed ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false }),
        write: () => {
          armed = true;
        },
        clear: () => {},
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
        outcomeOf: () => observer,
      },
      checks: { runOutsideChecks: () => checks },
      readDigest: () => ({ init: { trusted: true, servers: [], count: 0 }, usage }),
      journal: { hasTerminal: () => false, appendTerminal: () => {} },
      now: () => '2026-12-10T00:00:00.000Z',
      env: {},
    });

    expect(terminal).toEqual(
      expect.objectContaining({
        outcome: expect.objectContaining({
          observer,
          checks,
          usage,
        }),
      }),
    );
  });

  it('persists pending normal-terminal projection before a plain failed comment, then retains it without journal release', async () => {
    const { runAttempt } = await loadRunner();
    const attempts = await loadAttempts();
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-terminal-comment-failure-')),
    );
    const ctx = { ...context('RP-619-terminal-comment-failure'), commonDir };
    const comments: string[] = [];
    let armed = false;
    let terminalReconciliations = 0;
    let journalAppends = 0;

    try {
      const result = await runAttempt(ctx, {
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
        adapter: {
          comment: (_ticket: unknown, body: string) => {
            comments.push(body);
            if (body === 'acquired') return { ok: true };
            expect(attempts.listRecords({ commonDir })).toEqual([
              expect.objectContaining({
                item: ctx.item,
                token: ctx.token,
                terminal: expect.objectContaining({
                  outcome: expect.objectContaining({ trackerProjection: 'pending' }),
                }),
              }),
            ]);
            return { ok: false };
          },
        },
        attempts: {
          ...attempts,
          reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
            terminalReconciliations += 1;
            return attempts.reconcileTerminal(args);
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
          outcomeOf: () => ({ outcome: 'completed', reason: 'pushed-ahead-checks-green' }),
        },
        checks: { runOutsideChecks: () => ({ ran: true, results: [{ name: 'dod-0', ok: true }] }) },
        readDigest: () => ({
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        }),
        journal: {
          hasTerminal: () => false,
          appendTerminal: () => {
            journalAppends += 1;
          },
        },
        now: () => '2026-12-10T00:00:00.000Z',
        env: {},
      });

      expect(result).toEqual(expect.objectContaining({ outcome: 'completed', stop: true }));
      expect(comments).toEqual(['acquired', 'terminal: completed']);
      expect(terminalReconciliations).toBe(0);
      expect(journalAppends).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item: ctx.item,
          token: ctx.token,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({
              outcome: 'completed',
              trackerProjection: 'pending',
            }),
          }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('persists pending early-terminal projection before false, missing, or thrown terminal acknowledgments and retains it', async () => {
    const { runAttempt } = await loadRunner();

    for (const [, suffix, reply] of [
      ['plain failure', 'plain-failure', () => ({ ok: false })],
      ['missing acknowledgment', 'missing-acknowledgment', () => undefined],
      [
        'thrown acknowledgment',
        'thrown-acknowledgment',
        () => {
          throw new Error('tracker unavailable');
        },
      ],
    ] as const) {
      const attempts = await loadAttempts();
      const commonDir = await realpath(
        await mkdtemp(path.join(tmpdir(), `runner-early-projection-${suffix}-`)),
      );
      const ctx = { ...context(`RP-619-early-projection-${suffix}`), commonDir };
      let armed = false;
      let terminalReconciliations = 0;
      let journalAppends = 0;

      try {
        const result = await runAttempt(ctx, {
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
          adapter: {
            comment: (_ticket: unknown, body: string) => {
              if (body === 'acquired') return { ok: true };
              expect(attempts.listRecords({ commonDir })).toEqual([
                expect.objectContaining({
                  item: ctx.item,
                  token: ctx.token,
                  terminal: expect.objectContaining({
                    outcome: expect.objectContaining({ trackerProjection: 'pending' }),
                  }),
                }),
              ]);
              return reply();
            },
          },
          attempts: {
            ...attempts,
            reconcileTerminal: async (args: Parameters<typeof attempts.reconcileTerminal>[0]) => {
              terminalReconciliations += 1;
              return attempts.reconcileTerminal(args);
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
            outcomeOf: () => {
              throw new Error('untrusted init must stay on the early terminal path');
            },
          },
          checks: {
            runOutsideChecks: () => {
              throw new Error('untrusted init must not run outside checks');
            },
          },
          readDigest: () => ({
            init: { trusted: false, servers: ['foreign'], count: 1 },
            usage: {},
          }),
          journal: {
            hasTerminal: () => false,
            appendTerminal: () => {
              journalAppends += 1;
            },
          },
          now: () => '2026-12-10T00:00:00.000Z',
          env: {},
        });

        expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
        expect(terminalReconciliations).toBe(0);
        expect(journalAppends).toBe(0);
        expect(attempts.listRecords({ commonDir })).toEqual([
          expect.objectContaining({
            item: ctx.item,
            token: ctx.token,
            terminal: expect.objectContaining({
              outcome: expect.objectContaining({ trackerProjection: 'pending' }),
            }),
          }),
        ]);
      } finally {
        await removeFixture(commonDir);
      }
    }
  });
});

describe('RP-619 G11 — duplicate-work admission', () => {
  it('holds and stops on a native duplicate-work exit 1 without acquiring, creating a worktree, or dispatching', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context('RP-619-duplicate-error');
    const terminal: unknown[] = [];

    const result = await runAttempt(ctx, {
      child: { run: () => ({ status: 1 }) },
      attempts: {
        acquire: () => {
          throw new Error('must not acquire after nonzero duplicate-work');
        },
      },
      git: () => {
        throw new Error('must not create worktree after nonzero duplicate-work');
      },
      journal: {
        recordEvent: (entry: unknown) => terminal.push(entry),
        hasTerminal: () => false,
        appendTerminal: () => {},
      },
      env: {},
      now: () => '2026-12-10T00:00:00.000Z',
    });

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'unverifiable', stop: true }),
    );
    expect(terminal).toEqual([
      expect.objectContaining({
        kind: 'attempt-terminal',
        data: expect.objectContaining({
          item: ctx.item,
          duplicateExitStatus: 1,
          reason: 'unverifiable',
        }),
      }),
    ]);
  });

  it('holds an existing winner record without creating a worktree, mutating it, or dispatching', async () => {
    const [{ runAttempt }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-existing-winner-')));
    const ctx = { ...context('RP-619-existing'), commonDir, token: 'loser' };
    const terminal: unknown[] = [];
    try {
      attempts.acquire({
        commonDir,
        item: ctx.item,
        token: 'winner',
        baseSha: 'base',
        branch: 'runner/winner',
        worktree: '/winner',
        now: '2026-12-10T00:00:00.000Z',
      });
      const before = attempts.listRecords({ commonDir });

      const result = await runAttempt(ctx, {
        child: { run: () => ({ status: 0 }) },
        attempts,
        git: () => {
          throw new Error('must not create worktree when acquire loses');
        },
        journal: {
          recordEvent: (entry: unknown) => terminal.push(entry),
          hasTerminal: () => false,
          appendTerminal: () => {},
        },
        env: {},
        now: () => '2026-12-10T00:00:00.000Z',
      });

      expect(result).toEqual(
        expect.objectContaining({ outcome: 'hold', reason: 'exists', stop: false }),
      );
      expect(attempts.listRecords({ commonDir })).toEqual(before);
      expect(terminal).toEqual([
        expect.objectContaining({
          kind: 'attempt-terminal',
          data: expect.objectContaining({ reason: 'exists' }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it("carries the item's own allow list in the duplicate-work attempt-terminal journal event (RP-685)", async () => {
    const { runAttempt } = await loadRunner();
    const ctx = { ...context('RP-619-duplicate-error-allow'), allow: ['AGENTS.md'] };
    const terminal: unknown[] = [];

    await runAttempt(ctx, {
      child: { run: () => ({ status: 1 }) },
      attempts: {
        acquire: () => {
          throw new Error('must not acquire after nonzero duplicate-work');
        },
      },
      git: () => {
        throw new Error('must not create worktree after nonzero duplicate-work');
      },
      journal: {
        recordEvent: (entry: unknown) => terminal.push(entry),
        hasTerminal: () => false,
        appendTerminal: () => {},
      },
      env: {},
      now: () => '2026-12-10T00:00:00.000Z',
    });

    expect(terminal).toEqual([
      expect.objectContaining({
        kind: 'attempt-terminal',
        data: expect.objectContaining({ allow: ['AGENTS.md'] }),
      }),
    ]);
  });

  it("carries the item's own allow list in the exists attempt-terminal journal event (RP-685)", async () => {
    const [{ runAttempt }, attempts] = await Promise.all([loadRunner(), loadAttempts()]);
    const commonDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'runner-existing-winner-allow-')),
    );
    const ctx = {
      ...context('RP-619-existing-allow'),
      commonDir,
      token: 'loser',
      allow: ['AGENTS.md'],
    };
    const terminal: unknown[] = [];
    try {
      attempts.acquire({
        commonDir,
        item: ctx.item,
        token: 'winner',
        baseSha: 'base',
        branch: 'runner/winner',
        worktree: '/winner',
        now: '2026-12-10T00:00:00.000Z',
      });

      await runAttempt(ctx, {
        child: { run: () => ({ status: 0 }) },
        attempts,
        git: () => {
          throw new Error('must not create worktree when acquire loses');
        },
        journal: {
          recordEvent: (entry: unknown) => terminal.push(entry),
          hasTerminal: () => false,
          appendTerminal: () => {},
        },
        env: {},
        now: () => '2026-12-10T00:00:00.000Z',
      });

      expect(terminal).toEqual([
        expect.objectContaining({
          kind: 'attempt-terminal',
          data: expect.objectContaining({ allow: ['AGENTS.md'] }),
        }),
      ]);
    } finally {
      await removeFixture(commonDir);
    }
  });
});

describe('RP-619 review remediation — worktree admission failure', () => {
  it('terminalizes a failed worktree add before any comment, flag arm, or check-run dispatch', async () => {
    const { runAttempt } = await loadRunner();
    // RP-685 round 1 (code finding): this terminal is written before the
    // unattended flag is ever armed, so it is the one case the design note
    // names explicitly — the item's own allow list still has to reach it.
    const ctx = { ...context('RP-619-worktree-add-failed'), allow: ['AGENTS.md'] };
    const comments: string[] = [];
    const terminal: unknown[] = [];
    const journaled: unknown[] = [];
    let flagsWritten = 0;
    let checkRuns = 0;
    let snapshots = 0;

    const result = await runAttempt(ctx, {
      child: {
        run: (command: string, args: string[]) => {
          if (command === 'node' && args.includes('duplicate-work.mjs')) return { status: 0 };
          checkRuns += 1;
          return { status: 0, pid: 42 };
        },
        wait: () => ({ status: 0 }),
      },
      git: () => ({ status: 1, stdout: 'worktree add refused' }),
      adapter: {
        comment: (_ticket: unknown, body: string) => {
          comments.push(body);
          return { ok: true };
        },
      },
      attempts: {
        acquire: () => ({ ok: true }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: (entry: unknown) => {
          terminal.push(entry);
        },
        reconcileTerminal: ({
          journal,
        }: {
          journal: { appendTerminal: (entry: unknown) => void };
        }) => journal.appendTerminal({ terminal: terminal.at(-1) }),
      },
      unattended: {
        read: () => ({ on: false }),
        write: () => {
          flagsWritten += 1;
        },
        clear: () => {},
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => {
          snapshots += 1;
          return { refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha };
        },
        outcomeOf: () => ({ outcome: 'completed' }),
      },
      checks: { runOutsideChecks: () => ({ ran: true, results: [] }) },
      readDigest: () => ({ init: { trusted: true, servers: [], count: 0 }, usage: {} }),
      journal: {
        hasTerminal: () => false,
        appendTerminal: (entry: unknown) => {
          journaled.push(entry);
        },
      },
      now: () => '2026-12-10T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual(expect.objectContaining({ outcome: 'hold', stop: true }));
    expect(comments).toEqual([]);
    expect(flagsWritten).toBe(0);
    expect(checkRuns).toBe(0);
    expect(snapshots).toBe(0);
    expect(terminal).toEqual([
      expect.objectContaining({
        outcome: expect.objectContaining({ outcome: 'hold', allow: ['AGENTS.md'] }),
      }),
    ]);
    expect(journaled).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ outcome: 'hold', allow: ['AGENTS.md'] }),
        }),
      }),
    ]);
  });
});

describe('RP-685 round 2 — early-hold terminal allow list and reason preservation', () => {
  const cleanExitPorts = ({
    terminal,
    journaled,
    unattendedAllowOnArm,
    clearThrows,
  }: {
    terminal: unknown[];
    journaled: unknown[];
    unattendedAllowOnArm: (ctx: {
      item: string;
      runDir: string;
      allow?: string[];
    }) => string[] | undefined;
    clearThrows?: boolean;
  }) => {
    let armed = false;
    return (ctx: { item: string; runDir: string; baseSha: string }) => ({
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
      adapter: { comment: () => ({ ok: true, journalInstead: null }) },
      attempts: {
        acquire: () => ({ ok: true, record: {} }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: (entry: unknown) => terminal.push(entry),
        reconcileTerminal: ({
          journal,
        }: {
          journal: { appendTerminal: (entry: unknown) => void };
        }) => journal.appendTerminal({ terminal: terminal.at(-1) }),
      },
      unattended: {
        read: () =>
          armed
            ? { on: true, item: ctx.item, runDir: ctx.runDir, allow: unattendedAllowOnArm(ctx) }
            : { on: false },
        write: () => {
          armed = true;
        },
        clear: () => {
          if (clearThrows) throw new Error('must not clear on an allow-list mismatch');
          armed = false;
        },
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
        outcomeOf: () => {
          throw new Error('must not observe on an early hold');
        },
      },
      checks: {
        runOutsideChecks: () => {
          throw new Error('must not run outside checks on an early hold');
        },
      },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 5 },
      }),
      journal: {
        hasTerminal: () => false,
        appendTerminal: (entry: unknown) => journaled.push(entry),
      },
      now: () => '2026-12-20T00:00:00.000Z',
      env: {},
    });
  };

  it('carries the allow list on a ceiling early-hold terminal, in both the store and the journal', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = { ...context('RP685-ceiling-allow'), allow: ['AGENTS.md'] };
    const terminal: unknown[] = [];
    const journaled: unknown[] = [];
    const ports = cleanExitPorts({
      terminal,
      journaled,
      unattendedAllowOnArm: () => ctx.allow,
    })(ctx);

    const result = await runAttempt(ctx, ports);

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'max-turns-exceeded' }),
    );
    expect(terminal.at(-1)).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ allow: ['AGENTS.md'] }) }),
    );
    expect(journaled).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ allow: ['AGENTS.md'] }),
        }),
      }),
    ]);
  });

  it('keeps unattended-flag-allow-changed as the retained reason on a ceiling early hold, rather than overwriting it with unattended-flag-not-owned', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = { ...context('RP685-ceiling-allow-changed'), allow: ['AGENTS.md'] };
    const terminal: unknown[] = [];
    const journaled: unknown[] = [];
    const ports = cleanExitPorts({
      terminal,
      journaled,
      unattendedAllowOnArm: () => [...ctx.allow, 'CLAUDE.md'],
      clearThrows: true,
    })(ctx);

    const result = await runAttempt(ctx, ports);

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'unattended-flag-allow-changed',
        stop: true,
      }),
    );
    expect(terminal.at(-1)).toEqual(
      expect.objectContaining({
        outcome: expect.objectContaining({ reason: 'unattended-flag-allow-changed' }),
      }),
    );
  });
});

describe('RP-685 round 2 — verifyAttemptDiff refusal: allow list and reason preservation', () => {
  const cleanDigestPorts = ({
    terminal,
    journaled,
    unattendedAllowOnArm,
    clearThrows,
  }: {
    terminal: unknown[];
    journaled: unknown[];
    unattendedAllowOnArm: (ctx: {
      item: string;
      runDir: string;
      allow?: string[];
    }) => string[] | undefined;
    clearThrows?: boolean;
  }) => {
    let armed = false;
    return (ctx: { item: string; runDir: string; baseSha: string }) => ({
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
      adapter: { comment: () => ({ ok: true, journalInstead: null }) },
      attempts: {
        acquire: () => ({ ok: true, record: {} }),
        recordFlagIntent: () => {},
        recordEffectStarted: () => {},
        register: () => {},
        recordTerminal: (entry: unknown) => terminal.push(entry),
        reconcileTerminal: ({
          journal,
        }: {
          journal: { appendTerminal: (entry: unknown) => void };
        }) => journal.appendTerminal({ terminal: terminal.at(-1) }),
      },
      unattended: {
        read: () =>
          armed
            ? { on: true, item: ctx.item, runDir: ctx.runDir, allow: unattendedAllowOnArm(ctx) }
            : { on: false },
        write: () => {
          armed = true;
        },
        clear: () => {
          if (clearThrows) throw new Error('must not clear on an allow-list mismatch');
          armed = false;
        },
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
        outcomeOf: () => {
          throw new Error('must not observe after a diff refusal');
        },
      },
      checks: {
        runOutsideChecks: () => {
          throw new Error('must not run outside checks after a diff refusal');
        },
      },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 1 },
      }),
      verifyAttemptDiff: async () => ({ refused: 'diff-out-of-scope', stop: false }),
      journal: {
        hasTerminal: () => false,
        appendTerminal: (entry: unknown) => journaled.push(entry),
      },
      now: () => '2026-12-20T00:00:00.000Z',
      env: {},
    });
  };

  it('carries the allow list on a verifyAttemptDiff refusal terminal, in both the store and the journal', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = { ...context('RP685-diff-refusal-allow'), allow: ['AGENTS.md'] };
    const terminal: unknown[] = [];
    const journaled: unknown[] = [];
    const ports = cleanDigestPorts({
      terminal,
      journaled,
      unattendedAllowOnArm: () => ctx.allow,
    })(ctx);

    const result = await runAttempt(ctx, ports);

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'diff-out-of-scope' }),
    );
    expect(terminal.at(-1)).toEqual(
      expect.objectContaining({ outcome: expect.objectContaining({ allow: ['AGENTS.md'] }) }),
    );
    expect(journaled).toEqual([
      expect.objectContaining({
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ allow: ['AGENTS.md'] }),
        }),
      }),
    ]);
  });

  it('keeps unattended-flag-allow-changed as the retained reason on a verifyAttemptDiff refusal, rather than overwriting it with unattended-flag-not-owned', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = { ...context('RP685-diff-refusal-allow-changed'), allow: ['AGENTS.md'] };
    const terminal: unknown[] = [];
    const journaled: unknown[] = [];
    const ports = cleanDigestPorts({
      terminal,
      journaled,
      unattendedAllowOnArm: () => [...ctx.allow, 'CLAUDE.md'],
      clearThrows: true,
    })(ctx);

    const result = await runAttempt(ctx, ports);

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'unattended-flag-allow-changed',
        stop: true,
      }),
    );
  });
});

describe('RP-685 round 2 — the tamper check runs on early holds too', () => {
  it("holds runner-scripts-changed instead of the early hold's own reason when the session has tampered a watched file (ceiling early hold)", async () => {
    const { runAttempt } = await loadRunner();
    const ctx = context('RP685-tamper-early-hold');
    let armed = false;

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
      adapter: { comment: () => ({ ok: true, journalInstead: null }) },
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
        clear: () => {
          armed = false;
        },
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => ({ refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha }),
        outcomeOf: () => {
          throw new Error('must not observe on an early hold');
        },
      },
      checks: {
        runOutsideChecks: () => {
          throw new Error('must not run outside checks on an early hold');
        },
      },
      readDigest: () => ({
        init: { trusted: true, servers: [], count: 0 },
        usage: { source: 'result', numTurns: 5 },
      }),
      verifyScripts: async () => ({ ok: false }),
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => {},
      },
      now: () => '2026-12-20T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual(
      expect.objectContaining({ outcome: 'hold', reason: 'runner-scripts-changed' }),
    );
  });
});
