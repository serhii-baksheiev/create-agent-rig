import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 G11 + G14a — one runner attempt and the enclosing loop.
 *
 * Minimal runner surface:
 *   runAttempt(ctx, ports) -> Promise<{ outcome: string, stop: boolean }>
 *   runLoop(ports) -> Promise<{ attempted: string[], stop: boolean }>
 *
 * `ctx` fixes the attempt identity (`commonDir`, `item`, `token`, `baseSha`,
 * `branch`, `worktree`, `runDir`, `attemptDir`, `config`). `ports` uses the
 * shapes already present in the runner: `child.run(command, args, options)`
 * reports a native `{ status }`, `git(args, { cwd })` reports `{ status,
 * stdout }`, `adapter.comment` is the only tracker projection, `attempts`
 * supplies the existing durable-record operations, `unattended` is the G10
 * flag port, and `journal` owns terminal append/release recovery. Observer
 * and outside-check helpers are injected as their existing pure input/output
 * shapes. `runLoop` receives `adapter.listEligible`, `selectNext` and an
 * attempt seam so it can filter already-attempted ids before each selection;
 * it invokes `preAttemptStop` before that seam and honours
 * `config.maxAttemptsPerRun`. `journal.endRun` belongs only after that loop
 * has ended. Child options
 * receive an environment with caller `RIG_RUN_DIR`
 * stripped; exit status, never child output or foreign journal data, decides
 * duplicate-work.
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

describe('RP-619 G14a — runAttempt', () => {
  it('records a completed attempt in durable order from duplicate-work through terminal reconciliation', async () => {
    const { runAttempt } = await loadRunner();
    const calls: string[] = [];
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP-619-loop',
      token: 't1',
      baseSha: 'base-sha',
      branch: 'runner/RP-619-loop-t1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
    };

    const checks = { ran: true, results: [{ name: 'dod-0', ok: true }] };
    let terminalProjectionAcknowledged = false;
    const result = await runAttempt(ctx, {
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
          calls.push('spawn');
          return { status: 0, pid: 42 };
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
          if (outcome.trackerProjection === 'pending') {
            calls.push('terminal-pending-in-store');
            return;
          }
          expect(outcome.trackerProjection).toBe('complete');
          terminalProjectionAcknowledged = true;
          calls.push('terminal-projection-ack-in-store');
        },
        reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) => {
          expect(terminalProjectionAcknowledged).toBe(true);
          journal.appendTerminal();
          calls.push('terminal-reconcile');
        },
      },
      unattended: {
        read: () =>
          calls.includes('arm') ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false },
        write: () => calls.push('arm'),
        clear: () => calls.push('clear'),
      },
      realpath: async (candidate: string) => candidate,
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
      readDigest: () => {
        calls.push('digest');
        return {
          init: { trusted: true, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        };
      },
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => calls.push('journal'),
      },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run' },
    });

    expect(result).toEqual({ outcome: 'completed', stop: false });
    expect(calls).toEqual([
      'duplicate',
      'acquire',
      'worktree',
      'snapshot',
      'comment-acquired',
      'intent',
      'arm',
      'effect-started',
      'spawn',
      'register',
      'wait',
      'digest',
      'outside-checks',
      'observe',
      'clear',
      'terminal-pending-in-store',
      'comment-terminal',
      'terminal-projection-ack-in-store',
      'journal',
      'terminal-reconcile',
    ]);
  });

  it("carries the item's own allow list on the completed terminal, in both the store and the journal (RP-685)", async () => {
    const { runAttempt } = await loadRunner();
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP685-completed-allow',
      token: 't1',
      baseSha: 'base-sha',
      branch: 'runner/RP685-completed-allow-t1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      allow: ['AGENTS.md'],
    };
    const terminal: unknown[] = [];
    const journaled: unknown[] = [];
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
            ? { on: true, item: ctx.item, runDir: ctx.runDir, allow: ctx.allow }
            : { on: false },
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
        appendTerminal: (entry: unknown) => journaled.push(entry),
      },
      now: () => '2026-12-20T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual({ outcome: 'completed', stop: false });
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

  it('keeps unattended-flag-allow-changed as the retained reason after a completed check, rather than overwriting it with unattended-flag-not-owned (RP-685)', async () => {
    const { runAttempt } = await loadRunner();
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP685-completed-allow-changed',
      token: 't1',
      baseSha: 'base-sha',
      branch: 'runner/RP685-completed-allow-changed-t1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      allow: ['AGENTS.md'],
    };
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
        reconcileTerminal: () => {},
      },
      unattended: {
        read: () =>
          armed
            ? { on: true, item: ctx.item, runDir: ctx.runDir, allow: [...ctx.allow, 'CLAUDE.md'] }
            : { on: false },
        write: () => {
          armed = true;
        },
        clear: () => {
          throw new Error('must not clear on an allow-list mismatch');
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
        appendTerminal: () => {},
      },
      now: () => '2026-12-20T00:00:00.000Z',
      env: {},
    });

    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'hold',
        reason: 'unattended-flag-allow-changed',
        stop: true,
      }),
    );
  });

  // RP-619 R5 K1(a) (c25792): the duplicate-work child must get the same
  // minimal allowlist the session itself gets — never the runner's own full
  // ambient environment, which carries JIRA_*, GH_TOKEN, GITHUB_TOKEN,
  // CLAUDE* and foreign RIG_* secrets `ports.env` stands in for here.
  it("spawns duplicate-work with the minimal allowlisted env, never the runner's full ambient env", async () => {
    const { runAttempt } = await loadRunner();
    let observedEnv: Record<string, string | undefined> | null = null;

    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-env-only',
        token: 'e1',
        baseSha: 'base-sha',
        branch: 'runner/RP-619-env-only-e1',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (
            _command: string,
            args: string[],
            options: { env: Record<string, string | undefined> },
          ) => {
            expect(args).toContain('duplicate-work.mjs');
            observedEnv = options.env;
            // Status 2 (duplicate) short-circuits before any further port is
            // needed, so this fixture stays minimal like the exit-2 test above.
            return { status: 2 };
          },
        },
        attempts: {
          acquire: () => ({ ok: true, record: {} }),
          recordTerminal: () => {},
          reconcileTerminal: async () => {},
        },
        journal: { hasTerminal: () => false, appendTerminal: () => {}, recordEvent: () => {} },
        // Stands in for the runner's own ambient process.env: a real PATH/HOME
        // the child legitimately needs, alongside the secret-shaped variables
        // S1 names, which the child must never see. Runtime-assembled rather
        // than written out, per `autonomy.md`'s fixture convention.
        env: {
          PATH: '/usr/bin:/bin',
          HOME: '/home/fixture',
          RIG_RUN_DIR: '/caller-owned-run',
          JIRA_API_TOKEN: ['fixture', 'jira', 'token'].join('-'),
          GH_TOKEN: ['fixture', 'gh', 'token'].join('-'),
          GITHUB_TOKEN: ['fixture', 'github', 'token'].join('-'),
          CLAUDE_API_KEY: ['fixture', 'claude', 'key'].join('-'),
          RIG_FOREIGN_SECRET: ['fixture', 'foreign', 'rig', 'value'].join('-'),
        },
        now: () => '2026-12-10T00:00:00.000Z',
      },
    );

    expect(result).toEqual({ outcome: 'hold', reason: 'duplicate', stop: false });
    expect(observedEnv).not.toBeNull();
    expect(observedEnv!.PATH).toBe('/usr/bin:/bin');
    expect(observedEnv!.HOME).toBe('/home/fixture');
    expect(observedEnv!.JIRA_API_TOKEN).toBeUndefined();
    expect(observedEnv!.GH_TOKEN).toBeUndefined();
    expect(observedEnv!.GITHUB_TOKEN).toBeUndefined();
    expect(observedEnv!.CLAUDE_API_KEY).toBeUndefined();
    expect(observedEnv!.RIG_FOREIGN_SECRET).toBeUndefined();
  });

  it('maps native duplicate-work exit 2 to a durable duplicate terminal without acquiring an attempt', async () => {
    const { runAttempt } = await loadRunner();
    let acquired = 0;
    let attemptStoreTerminal = 0;
    let releases = 0;
    let journalTerminal: unknown;

    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-duplicate',
        token: 'd2',
        baseSha: 'base-sha',
        branch: 'runner/RP-619-duplicate-d2',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (
            _command: string,
            args: string[],
            options: { env: Record<string, string | undefined> },
          ) => {
            expect(args).toContain('duplicate-work.mjs');
            expect(options.env.RIG_RUN_DIR).toBeUndefined();
            return { status: 2, stdout: '{"verdict":"clean"}' };
          },
        },
        attempts: {
          acquire: () => {
            acquired += 1;
            return { ok: true, record: {} };
          },
          recordTerminal: () => {
            attemptStoreTerminal += 1;
          },
          reconcileTerminal: () => {
            releases += 1;
          },
        },
        journal: {
          hasTerminal: () => false,
          appendTerminal: () => {},
          recordEvent: (entry: unknown) => {
            journalTerminal = entry;
          },
        },
        env: { RIG_RUN_DIR: '/caller-owned-run' },
        now: () => '2026-12-10T00:00:00.000Z',
      },
    );

    expect(result).toEqual({ outcome: 'hold', reason: 'duplicate', stop: false });
    expect(acquired).toBe(0);
    expect(attemptStoreTerminal).toBe(0);
    expect(releases).toBe(0);
    expect(journalTerminal).toEqual(
      expect.objectContaining({
        kind: 'attempt-terminal',
        data: expect.objectContaining({
          outcome: 'hold',
          reason: 'duplicate',
          duplicateExitStatus: 2,
        }),
      }),
    );
  });

  it('maps native duplicate-work exit 3 to a durable unverifiable terminal without acquiring an attempt', async () => {
    const { runAttempt } = await loadRunner();
    let acquired = 0;
    let attemptStoreTerminal = 0;
    let releases = 0;
    let journalTerminal: unknown;

    const result = await runAttempt(
      {
        commonDir: '/fake/common',
        item: 'RP-619-unverifiable',
        token: 'u3',
        baseSha: 'base-sha',
        branch: 'runner/RP-619-unverifiable-u3',
        worktree: '/fake/worktree',
        runDir: '/fake/run',
        attemptDir: '/fake/attempt',
        config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      },
      {
        child: {
          run: (
            _command: string,
            args: string[],
            options: { env: Record<string, string | undefined> },
          ) => {
            expect(args).toContain('duplicate-work.mjs');
            expect(options.env.RIG_RUN_DIR).toBeUndefined();
            return { status: 3, stdout: '{"verdict":"clean"}' };
          },
        },
        attempts: {
          acquire: () => {
            acquired += 1;
            return { ok: true, record: {} };
          },
          recordTerminal: () => {
            attemptStoreTerminal += 1;
          },
          reconcileTerminal: () => {
            releases += 1;
          },
        },
        journal: {
          hasTerminal: () => false,
          appendTerminal: () => {},
          recordEvent: (entry: unknown) => {
            journalTerminal = entry;
          },
        },
        env: { RIG_RUN_DIR: '/caller-owned-run' },
        now: () => '2026-12-10T00:00:00.000Z',
      },
    );

    expect(result).toEqual({ outcome: 'hold', reason: 'unverifiable', stop: true });
    expect(acquired).toBe(0);
    expect(attemptStoreTerminal).toBe(0);
    expect(releases).toBe(0);
    expect(journalTerminal).toEqual(
      expect.objectContaining({
        kind: 'attempt-terminal',
        data: expect.objectContaining({
          outcome: 'hold',
          reason: 'unverifiable',
          duplicateExitStatus: 3,
        }),
      }),
    );
  });

  // RP-619 P5 (owner decision c25903): an operator-account connector loaded
  // into an unattended session is in scope for the threat model — the
  // allowlist is `config.allowedMcpServers` (empty here), and `inspectInit`
  // already marks an init event untrusted when it carries anything outside
  // it. This test pins what the LOOP does with that untrusted digest: hold
  // with a named reason, never the outside checks or observer, and the
  // server name is findable in the recorded terminal.
  it('an init event with an unexpected MCP server holds with reason unexpected-mcp-servers, names the server, and stops', async () => {
    const { runAttempt } = await loadRunner();
    const calls: string[] = [];
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP-619-mcp',
      token: 'm1',
      baseSha: 'base-sha',
      branch: 'runner/RP-619-mcp-m1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: {
        timeoutS: 30,
        graceS: 5,
        maxTurns: 4,
        maxBudgetUsd: null,
        allow: [],
        allowedMcpServers: [],
      },
    };

    const recordedOutcomes: Array<Record<string, unknown>> = [];
    const result = await runAttempt(ctx, {
      child: {
        run: (command: string, args: string[]) => {
          if (command === 'node' && args.includes('duplicate-work.mjs')) {
            calls.push('duplicate');
            return { status: 0 };
          }
          calls.push('spawn');
          return { status: 0, pid: 42 };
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
        recordTerminal: ({ outcome }: { outcome: Record<string, unknown> }) => {
          calls.push('record-terminal');
          recordedOutcomes.push(outcome);
        },
        reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) => {
          journal.appendTerminal();
          calls.push('terminal-reconcile');
        },
      },
      unattended: {
        read: () =>
          calls.includes('arm') ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false },
        write: () => calls.push('arm'),
        clear: () => calls.push('clear'),
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => {
          calls.push('snapshot');
          return { refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha };
        },
        outcomeOf: () => {
          calls.push('observe');
          throw new Error('observer.outcomeOf must not run on an untrusted init');
        },
      },
      checks: {
        runOutsideChecks: () => {
          calls.push('outside-checks');
          throw new Error('runOutsideChecks must not run on an untrusted init');
        },
      },
      readDigest: () => {
        calls.push('digest');
        return {
          init: { trusted: false, servers: ['mystery-mcp'], count: 1 },
          usage: { source: 'result', numTurns: 1 },
        };
      },
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => calls.push('journal'),
      },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run' },
    });

    expect(result).toEqual({ outcome: 'hold', reason: 'unexpected-mcp-servers', stop: true });
    expect(calls).not.toContain('outside-checks');
    expect(calls).not.toContain('observe');
    const finalOutcome = recordedOutcomes.at(-1);
    expect(finalOutcome).toMatchObject({ outcome: 'hold', reason: 'unexpected-mcp-servers' });
    expect(JSON.stringify(finalOutcome)).toContain('mystery-mcp');
  });

  // RP-619 P5 follow-up: `inspectInit`'s untrusted sentinel (no init event
  // was ever seen, e.g. Claude crashed before emitting one) carries the same
  // `servers: [], count: 0` shape as a clean init with zero MCP servers
  // configured would carry if it were trusted. `trusted` still tells them
  // apart, but reporting both as 'unexpected-mcp-servers' misleads: there
  // were no unexpected servers here, there was no init event at all. This
  // pins the loop's own reason for that distinct case.
  it('an absent init event holds with reason session-init-missing, not unexpected-mcp-servers, and stops', async () => {
    const { runAttempt } = await loadRunner();
    const calls: string[] = [];
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP-619-no-init',
      token: 'n1',
      baseSha: 'base-sha',
      branch: 'runner/RP-619-no-init-n1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: {
        timeoutS: 30,
        graceS: 5,
        maxTurns: 4,
        maxBudgetUsd: null,
        allow: [],
        allowedMcpServers: [],
      },
    };

    const recordedOutcomes: Array<Record<string, unknown>> = [];
    const result = await runAttempt(ctx, {
      child: {
        run: (command: string, args: string[]) => {
          if (command === 'node' && args.includes('duplicate-work.mjs')) {
            calls.push('duplicate');
            return { status: 0 };
          }
          calls.push('spawn');
          return { status: 0, pid: 42 };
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
        recordTerminal: ({ outcome }: { outcome: Record<string, unknown> }) => {
          calls.push('record-terminal');
          recordedOutcomes.push(outcome);
        },
        reconcileTerminal: ({ journal }: { journal: { appendTerminal: () => void } }) => {
          journal.appendTerminal();
          calls.push('terminal-reconcile');
        },
      },
      unattended: {
        read: () =>
          calls.includes('arm') ? { on: true, item: ctx.item, runDir: ctx.runDir } : { on: false },
        write: () => calls.push('arm'),
        clear: () => calls.push('clear'),
      },
      realpath: async (candidate: string) => candidate,
      observer: {
        snapshot: () => {
          calls.push('snapshot');
          return { refs: {}, defaultBranch: 'master', defaultSha: ctx.baseSha };
        },
        outcomeOf: () => {
          calls.push('observe');
          throw new Error('observer.outcomeOf must not run on an untrusted init');
        },
      },
      checks: {
        runOutsideChecks: () => {
          calls.push('outside-checks');
          throw new Error('runOutsideChecks must not run on an untrusted init');
        },
      },
      readDigest: () => {
        calls.push('digest');
        // The exact untrusted sentinel `claude-dispatch.mjs`'s `UNTRUSTED_INIT`
        // writes when no init event was ever read — not a server name found
        // and rejected, nothing found at all.
        return {
          init: { trusted: false, servers: [], count: 0 },
          usage: { source: 'result', numTurns: 1 },
        };
      },
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => calls.push('journal'),
      },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run' },
    });

    expect(result).toEqual({ outcome: 'hold', reason: 'session-init-missing', stop: true });
    expect(calls).not.toContain('outside-checks');
    expect(calls).not.toContain('observe');
    const finalOutcome = recordedOutcomes.at(-1);
    expect(finalOutcome).toMatchObject({ outcome: 'hold', reason: 'session-init-missing' });
  });
});

describe('finishSession', () => {
  it('journals the end of a later session whose flag was not cleared under its own number', async () => {
    const { finishSession } = await loadRunner();
    const asked: unknown[] = [];
    const written: unknown[] = [];
    const result = { outcome: 'hold', stop: true };
    const answer = await finishSession(
      { commonDir: '/common', item: 'RP-1', token: 't' },
      {
        now: () => 'now',
        attempts: { recordTerminal: () => ({ token: 't', session: 2 }) },
        journal: {
          hasTerminal: (...args: unknown[]) => {
            asked.push(args);
            return false;
          },
          appendTerminal: (entry: unknown) => written.push(entry),
        },
      },
      { cleared: false, outcome: { outcome: 'hold' }, result },
    );
    expect(answer).toBe(result);
    expect(asked).toEqual([['t', 2]]);
    expect(written).toMatchObject([{ token: 't', session: 2, item: 'RP-1' }]);
  });
});

describe('RP-619 G14a — runLoop', () => {
  it('filters an attempted runner-owned id before reselection and ends the run only after the loop exits', async () => {
    const { runLoop } = await loadRunner();
    const calls: string[] = [];
    const ticket = {
      id: 'RP-619-once',
      labels: ['runner-owned'],
      state: 'open',
      tier: 'normal',
      blockedBy: [],
      priority: 0,
    };

    const result = await runLoop({
      adapter: {
        listEligible: () => {
          calls.push('list');
          return [ticket]; // The tracker status and ownership label remain unchanged after terminal HOLD.
        },
      },
      selectNext: (candidates: (typeof ticket)[]) => {
        calls.push(`select:${candidates.map((candidate) => candidate.id).join(',')}`);
        return { ticket: candidates[0] ?? null, skipped: [] };
      },
      runAttempt: async (selected: typeof ticket) => {
        expect(calls).not.toContain('end-run');
        calls.push(`attempt:${selected.id}`);
        return { outcome: 'hold', stop: false };
      },
      journal: {
        endRun: () => {
          expect(calls).toContain('attempt:RP-619-once');
          calls.push('end-run');
        },
      },
      config: { maxAttemptsPerRun: 2 },
    });

    expect(result).toEqual({ attempted: ['RP-619-once'], stop: false });
    expect(calls).toEqual([
      'list',
      'select:RP-619-once',
      'attempt:RP-619-once',
      'list',
      'select:',
      'end-run',
    ]);
  });

  it('runs the pre-attempt stop check before dispatching a selected item', async () => {
    const { runLoop } = await loadRunner();
    const calls: string[] = [];
    const ticket = {
      id: 'RP-619-braked',
      labels: ['runner-owned'],
      state: 'open',
      tier: 'normal',
      blockedBy: [],
      priority: 0,
    };

    const result = await runLoop({
      adapter: { listEligible: () => [ticket] },
      selectNext: () => ({ ticket, skipped: [] }),
      preAttemptStop: ({ candidates }: { candidates: number }) => {
        calls.push(`stop:${candidates}`);
        return { kind: 'kill-switch' };
      },
      runAttempt: () => {
        throw new Error('must not dispatch after a pre-attempt stop');
      },
      journal: { endRun: () => calls.push('end-run') },
      config: { maxAttemptsPerRun: 1 },
    });

    expect(result).toEqual({ attempted: [], stop: true });
    expect(calls).toEqual(['stop:1', 'end-run']);
  });

  it('honours maxAttemptsPerRun before a second eligible item can dispatch', async () => {
    const { runLoop } = await loadRunner();
    const first = {
      id: 'RP-619-first',
      labels: ['runner-owned'],
      state: 'open',
      tier: 'normal',
      blockedBy: [],
      priority: 0,
    };
    const second = { ...first, id: 'RP-619-second', priority: 1 };
    const dispatched: string[] = [];

    const result = await runLoop({
      adapter: { listEligible: () => [first, second] },
      selectNext: (candidates: (typeof first)[]) => ({
        ticket: candidates[0] ?? null,
        skipped: [],
      }),
      preAttemptStop: () => null,
      runAttempt: async (ticket: typeof first) => {
        dispatched.push(ticket.id);
        return { outcome: 'hold', stop: false };
      },
      journal: { endRun: () => {} },
      config: { maxAttemptsPerRun: 1 },
    });

    expect(result).toEqual({ attempted: ['RP-619-first'], stop: false });
    expect(dispatched).toEqual(['RP-619-first']);
  });

  it('forwards every configured core selection constraint before dispatching a runner-owned item', async () => {
    const { runLoop } = await loadRunner();
    const ticket = {
      id: 'RP-619-configured-selection',
      labels: ['runner-owned'],
      state: 'open',
      tier: 'normal',
      blockedBy: [],
      priority: 0,
    };
    const selectOptions = {
      owner: 'create-agent-rig',
      currentActor: { id: 'runner-account' },
      scope: ['RP'],
      triggersFired: { 'RP-619-configured-selection': 'auto' },
      lastCompletedTier: 'normal',
    };
    let receivedOptions: unknown;

    const result = await runLoop({
      adapter: { listEligible: () => [ticket] },
      selectOptions,
      selectNext: (candidates: (typeof ticket)[], options: unknown) => {
        receivedOptions = options;
        return { ticket: candidates[0] ?? null, skipped: [] };
      },
      preAttemptStop: () => null,
      runAttempt: async () => ({ outcome: 'hold', stop: true }),
      journal: { endRun: () => {} },
      config: { maxAttemptsPerRun: 1 },
    });

    expect(result).toEqual({ attempted: ['RP-619-configured-selection'], stop: true });
    expect(receivedOptions).toEqual(selectOptions);
  });
});
