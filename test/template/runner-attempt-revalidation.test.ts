import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-620 slice 2 — a third explicit BEFORE_PR mode, `--runner-attempt <item>`,
 * for an item the runner owns. No `.rig/claims` file, no tracker status move:
 * the comparison baseline lives inside the runner's own attempt record
 * (`runner/attempts.mjs`), stored at acquisition time from the same scope
 * fingerprint `lib/claim-records.mjs` already computes for an open item.
 *
 * None of this exists yet:
 *   lib/claim-records.mjs: openScopeFingerprintOf({ projectRoot, ticket })
 *   runner/attempts.mjs:   acquire({ ..., scopeBaseline? })  — additive
 *   runner/runner.mjs:     runAttempt holds (never acquires) when
 *                          ctx.scopeBaseline is { ok: false }, and forwards
 *                          ctx.scopeBaseline.baseline to attempts.acquire
 *                          when it is { ok: true }
 *   revalidate.mjs:        --point BEFORE_PR --runner-attempt <item> --base <ref>
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const revalidateScript = path.join(scriptsDir, 'revalidate.mjs');
const runnerDir = path.join(scriptsDir, 'runner');

const loadScript = (file: string) => import(pathToFileURL(path.join(scriptsDir, file)).href);
const loadQueue = (file: string) =>
  import(pathToFileURL(path.join(scriptsDir, 'queue', file)).href);
const loadRunner = (file: string) => import(pathToFileURL(path.join(runnerDir, file)).href);

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'preflight.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };

const journal = (await loadScript('run-journal.mjs')) as {
  readRun: (input: { runDir: string }) => {
    events: Array<{ kind: string; data: Record<string, unknown> | null }>;
  };
};

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  out: string;
}

const runOperation = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Run> =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, env }, (error, stdout, stderr) => {
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        stdout,
        stderr,
        out: stdout + stderr,
      });
    });
  });

const git = async (args: string[], cwd: string): Promise<string> => {
  const result = await runOperation(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
    cwd,
    withoutGitLocation(),
  );
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.out}`);
  return result.stdout.trim();
};

const CONTRACT = {
  schemaVersion: 1,
  detection: {
    mode: 'pull',
    sources: ['run-state', 'journal'],
    acceptedLatency: '24h',
    push: false,
  },
  pairedFacts: [],
};

const ITEM = 'RP-1';

/** An open Jira-shaped issue — `fields.comment`/`fields.updated` are
 * compatibility evidence only and never move the scope fingerprint. */
const openIssue = (over: Record<string, unknown> = {}) => ({
  key: ITEM,
  fields: {
    summary: 'a runner-owned item',
    description: 'original body text',
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    labels: ['runner-owned'],
    priority: null,
    created: '2026-07-01T00:00:00.000+0000',
    issuelinks: [],
    ...over,
  },
});

interface Fixture {
  clone: string;
  configPath: string;
  runDir: string;
  env: NodeJS.ProcessEnv;
  moveMain: (files: string[]) => Promise<void>;
}

let fixtureTemplate: Promise<string> | null = null;

const buildFixtureTemplate = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-attempt-revalidation-template-'));
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  await mkdir(origin);
  await git(['init', '--bare', '-b', 'master'], origin);
  await git(['clone', '-q', origin, clone], root);
  for (const name of ['a.txt', 'b.txt']) {
    await writeFile(path.join(clone, name), `${name} v1\n`);
  }
  await git(['add', '-A'], clone);
  await git(['commit', '-q', '-m', 'seed'], clone);
  await git(['push', '-q', '-u', 'origin', 'master'], clone);
  await git(['checkout', '-q', '-b', 'runner/RP-1-abc'], clone);
  await writeFile(path.join(clone, 'a.txt'), 'a.txt on the attempt branch\n');
  await git(['commit', '-q', '-a', '-m', 'the attempt touches a.txt'], clone);
  return root;
};

/** `queueOptions` controls the inline jira `issues` seam the queue.json names;
 * `null` leaves the tracker unreachable (no credentials, no inline fixture). */
const fixture = async (issue: Record<string, unknown> | null = openIssue()): Promise<Fixture> => {
  if (!fixtureTemplate) fixtureTemplate = buildFixtureTemplate();
  const template = await fixtureTemplate;
  const root = await mkdtemp(path.join(tmpdir(), 'runner-attempt-revalidation-'));
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  const other = path.join(root, 'other');
  await cp(path.join(template, 'origin.git'), origin, { recursive: true });
  await cp(path.join(template, 'clone'), clone, { recursive: true });
  await git(['remote', 'set-url', 'origin', origin], clone);
  await git(
    ['commit', '--allow-empty', '-q', '-m', `fixture anchor ${path.basename(root)}`],
    clone,
  );
  await git(['push', '-q', '-u', 'origin', 'master'], clone);

  await mkdir(path.join(clone, '.rig'), { recursive: true });
  await writeFile(path.join(clone, '.rig', 'revalidation.json'), JSON.stringify(CONTRACT));
  await mkdir(path.join(clone, '.claude'), { recursive: true });
  const configPath = path.join(clone, '.claude', 'queue.json');
  await writeFile(
    configPath,
    JSON.stringify({
      adapter: 'jira',
      options: { project: 'RP', ...(issue ? { issues: [issue] } : {}) },
    }),
  );

  const moveMain = async (files: string[]): Promise<void> => {
    if (!existsSync(other)) await git(['clone', '-q', origin, other], root);
    for (const name of files) await writeFile(path.join(other, name), `${name} moved on main\n`);
    await git(['add', '-A'], other);
    await git(['commit', '-q', '-m', `main touches ${files.join(',')}`], other);
    await git(['push', '-q', 'origin', 'HEAD:master'], other);
    await git(['fetch', '-q', 'origin'], clone);
  };

  const runDir = await mkdtemp(path.join(tmpdir(), 'run-'));
  const env: NodeJS.ProcessEnv = { ...withoutGitLocation(), RIG_RUN_DIR: runDir };
  for (const key of ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN']) delete env[key];
  return { clone, configPath, runDir, env, moveMain };
};

/** Computes the baseline the runner would have stored at acquisition, using
 * exactly the ticket the tracker reports right now — never a second,
 * hand-rolled fingerprint. */
const baselineFor = async (clone: string, issue: Record<string, unknown>) => {
  const jira = (await loadQueue('jira.mjs')) as {
    find: (id: string, options: Record<string, unknown>) => Promise<unknown>;
  };
  const claims = (await loadScript('lib/claim-records.mjs')) as {
    openScopeFingerprintOf: (input: { projectRoot: string; ticket: unknown }) => unknown;
  };
  const ticket = await jira.find(ITEM, { project: 'RP', issues: [issue] });
  return claims.openScopeFingerprintOf({ projectRoot: clone, ticket });
};

const acquireAttempt = async (
  clone: string,
  scopeBaseline: unknown,
  overrides: Record<string, unknown> = {},
) => {
  const attempts = (await loadRunner('attempts.mjs')) as {
    acquire: (input: Record<string, unknown>) => { ok: boolean };
    commonDirOf: (cwd: string) => string;
  };
  const commonDir = attempts.commonDirOf(clone);
  const result = attempts.acquire({
    commonDir,
    item: ITEM,
    token: 'tok-1',
    baseSha: 'deadbeef',
    branch: 'runner/RP-1-abc',
    worktree: path.join(clone, '..', 'wt'),
    now: '2026-09-01T00:00:00.000Z',
    ...(scopeBaseline === undefined ? {} : { scopeBaseline }),
    ...overrides,
  });
  if (!result.ok) throw new Error('attempt fixture: acquire did not win');
  return { commonDir };
};

const runnerAttempt = (f: Fixture, extra: string[] = []) =>
  runOperation(
    process.execPath,
    [
      revalidateScript,
      '--point',
      'BEFORE_PR',
      '--runner-attempt',
      ITEM,
      '--base',
      'origin/master',
      '--config',
      f.configPath,
      ...extra,
    ],
    f.clone,
    f.env,
  );

// No `.rig/claims/<ticket>.json` is written anywhere in this file — the
// ticketed mode's own "missing claim record" UNVERIFIABLE is the boring,
// deterministic way to latch a revalidation hold through the OTHER mode,
// without touching the tracker at all.
const ticketed = (f: Fixture, extra: string[] = []) =>
  runOperation(
    process.execPath,
    [
      revalidateScript,
      '--point',
      'BEFORE_PR',
      '--ticket',
      ITEM,
      '--base',
      'origin/master',
      '--config',
      f.configPath,
      ...extra,
    ],
    f.clone,
    f.env,
  );

const outcomeFor = (f: Fixture, extra: string[]) =>
  runOperation(
    process.execPath,
    [revalidateScript, 'outcome', '--point', 'BEFORE_PR', ...extra, '--action-changed', 'false'],
    f.clone,
    f.env,
  );

const revalidationHoldOf = async (runDir: string) =>
  (
    JSON.parse(await readFile(path.join(runDir, 'state.json'), 'utf8')) as {
      revalidationHold?: { detectionId: string };
    }
  ).revalidationHold;

interface Result {
  ticket: string;
  mode?: string;
  point: string;
  action: 'hold' | 'continue' | 'unverifiable';
  source: string[];
  changed: boolean | null;
  main: { base: string; mergeBase: string; cited: string[]; changed: string[] };
  id?: string;
}

const jsonOf = (r: Run): Result => {
  expect(r.stdout, r.out).not.toBe('');
  return JSON.parse(r.stdout) as Result;
};

const revalidationEvents = (runDir: string) =>
  journal.readRun({ runDir }).events.filter((e) => e.kind === 'revalidation');

describe('lib/claim-records.mjs — openScopeFingerprintOf, the runner open-item baseline', () => {
  it('throws when the detection contract is missing — nothing to compute a baseline from', async () => {
    const claims = (await loadScript('lib/claim-records.mjs')) as {
      openScopeFingerprintOf: (input: { projectRoot: string; ticket: unknown }) => unknown;
    };
    const root = await mkdtemp(path.join(tmpdir(), 'runner-attempt-no-contract-'));
    await expect(
      Promise.resolve().then(() =>
        claims.openScopeFingerprintOf({ projectRoot: root, ticket: { id: ITEM, title: 't' } }),
      ),
    ).rejects.toThrow(/no-detection-contract/);
  });

  it('gives a changed title a different scope fingerprint than the unchanged ticket', async () => {
    const f = await fixture();
    const base = (await baselineFor(f.clone, openIssue())) as { scope: { value: string } };
    const changed = (await baselineFor(f.clone, openIssue({ summary: 'a different title' }))) as {
      scope: { value: string };
    };
    expect(changed.scope.value).not.toBe(base.scope.value);
  });

  it('gives a comment-only, updatedAt-only change the SAME scope fingerprint', async () => {
    const f = await fixture();
    const base = (await baselineFor(f.clone, openIssue())) as { scope: { value: string } };
    const commented = (await baselineFor(
      f.clone,
      openIssue({
        comment: { comments: [{ id: '1', body: 'a comment' }], total: 1 },
        updated: '2026-08-01T00:00:00.000+0000',
      }),
    )) as { scope: { value: string } };
    expect(commented.scope.value).toBe(base.scope.value);
  });

  it('gives an item moved out of the open state a different scope fingerprint', async () => {
    const f = await fixture();
    const base = (await baselineFor(f.clone, openIssue())) as { scope: { value: string } };
    const moved = (await baselineFor(
      f.clone,
      openIssue({ status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } }),
    )) as { scope: { value: string } };
    expect(moved.scope.value).not.toBe(base.scope.value);
  });
});

describe('runner/attempts.mjs — acquire stores an optional scope baseline', () => {
  it('stores the scope baseline inside the attempt record it creates', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    const { commonDir } = await acquireAttempt(f.clone, baseline);
    const attempts = (await loadRunner('attempts.mjs')) as {
      listRecords: (input: {
        commonDir: string;
      }) => Array<{ item: string; scopeBaseline?: unknown }>;
    };
    const record = attempts.listRecords({ commonDir }).find((r) => r.item === ITEM);
    expect(record?.scopeBaseline).toEqual(baseline);
  });

  it('still creates a record with no scopeBaseline field when none is given (a pre-RP-620 caller)', async () => {
    const f = await fixture();
    const { commonDir } = await acquireAttempt(f.clone, undefined);
    const attempts = (await loadRunner('attempts.mjs')) as {
      listRecords: (input: {
        commonDir: string;
      }) => Array<{ item: string; scopeBaseline?: unknown }>;
      register: (input: Record<string, unknown>) => void;
    };
    const record = attempts.listRecords({ commonDir }).find((r) => r.item === ITEM);
    expect(record).toBeTruthy();
    expect(record?.scopeBaseline).toBeUndefined();
    // the rest of the store still reads and writes this legacy-shaped record
    expect(() =>
      attempts.register({
        commonDir,
        item: ITEM,
        token: 'tok-1',
        checkRunPid: 1,
        startTime: '2026-09-01T00:00:01.000Z',
      }),
    ).not.toThrow();
  });

  // Corrected design: a baseline that could not be computed never holds the
  // attempt (see the runAttempt describe block below) — it still acquires,
  // with no `scopeBaseline` field, naming why in `scopeBaselineError`.
  it('stores scopeBaselineError, and no scopeBaseline, when the baseline could not be computed', async () => {
    const f = await fixture();
    const reason = 'no-detection-contract: detection contract .rig/revalidation.json is missing';
    const { commonDir } = await acquireAttempt(f.clone, undefined, { scopeBaselineError: reason });
    const attempts = (await loadRunner('attempts.mjs')) as {
      listRecords: (input: {
        commonDir: string;
      }) => Array<{ item: string; scopeBaseline?: unknown; scopeBaselineError?: unknown }>;
    };
    const record = attempts.listRecords({ commonDir }).find((r) => r.item === ITEM);
    expect(record?.scopeBaseline).toBeUndefined();
    expect(record?.scopeBaselineError).toBe(reason);
  });
});

describe('runner/runner.mjs — runAttempt and the scope baseline (RP-620 slice 2)', () => {
  // Corrected design (the coordinator's brief originally said a baseline
  // that cannot be computed holds the attempt before acquire — wrong: that
  // would change today's documented runner behaviour on a repository with
  // no `.rig/revalidation.json`, which ~72 other runner tests already pin).
  // The attempt runs exactly as it does today; only `--runner-attempt`
  // later reads the absence as unverifiable.
  it('runs normally and records why in scopeBaselineError when the scope baseline could not be computed', async () => {
    const { runAttempt } = await loadRunner('runner.mjs');
    const calls: string[] = [];
    let acquireArgs: Record<string, unknown> | undefined;
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP-620-baseline-unavailable',
      token: 't1',
      baseSha: 'base-sha',
      branch: 'runner/RP-620-baseline-unavailable-t1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      scopeBaseline: {
        ok: false,
        reason: 'no-detection-contract: detection contract .rig/revalidation.json is missing',
      },
    };

    const checks = { ran: true, results: [{ name: 'dod-0', ok: true }] };
    let terminalProjectionAcknowledged = false;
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
        acquire: (args: Record<string, unknown>) => {
          calls.push('acquire');
          acquireArgs = args;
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
          terminalProjectionAcknowledged = true;
          calls.push('terminal-projection-ack-in-store');
        },
        reconcileTerminal: ({ journal: j }: { journal: { appendTerminal: () => void } }) => {
          expect(terminalProjectionAcknowledged).toBe(true);
          j.appendTerminal();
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
      journal: { hasTerminal: () => false, appendTerminal: () => calls.push('journal') },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run' },
    });

    expect(result.outcome).toBe('completed');
    expect(calls).toContain('acquire');
    expect(acquireArgs?.scopeBaseline).toBeUndefined();
    expect(acquireArgs?.scopeBaselineError).toBe(ctx.scopeBaseline.reason);
  });

  it('forwards the computed baseline to attempts.acquire and completes normally when it is ok', async () => {
    const { runAttempt } = await loadRunner('runner.mjs');
    const calls: string[] = [];
    let acquireArgs: Record<string, unknown> | undefined;
    const ctx = {
      commonDir: '/fake/common',
      item: 'RP-620-baseline-ok',
      token: 't1',
      baseSha: 'base-sha',
      branch: 'runner/RP-620-baseline-ok-t1',
      worktree: '/fake/worktree',
      runDir: '/fake/run',
      attemptDir: '/fake/attempt',
      config: { timeoutS: 30, graceS: 5, maxTurns: 4, maxBudgetUsd: null, allow: [] },
      scopeBaseline: {
        ok: true,
        baseline: { scope: { algorithm: 'sha256', value: 'marker-scope-value' } },
      },
    };

    const checks = { ran: true, results: [{ name: 'dod-0', ok: true }] };
    let terminalProjectionAcknowledged = false;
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
        acquire: (args: Record<string, unknown>) => {
          calls.push('acquire');
          acquireArgs = args;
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
          terminalProjectionAcknowledged = true;
          calls.push('terminal-projection-ack-in-store');
        },
        reconcileTerminal: ({ journal: j }: { journal: { appendTerminal: () => void } }) => {
          expect(terminalProjectionAcknowledged).toBe(true);
          j.appendTerminal();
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
      journal: { hasTerminal: () => false, appendTerminal: () => calls.push('journal') },
      now: () => '2026-12-10T00:00:00.000Z',
      env: { RIG_RUN_DIR: '/caller-owned-run' },
    });

    expect(result.outcome).toBe('completed');
    expect(calls).toContain('acquire');
    expect(acquireArgs?.scopeBaseline).toEqual(ctx.scopeBaseline.baseline);
  });
});

describe('revalidate.mjs --runner-attempt (RP-620 slice 2)', () => {
  it('refuses --runner-attempt together with --ticket: exit 1, nothing journalled', async () => {
    const f = await fixture();
    const r = await runOperation(
      process.execPath,
      [
        revalidateScript,
        '--point',
        'BEFORE_PR',
        '--runner-attempt',
        ITEM,
        '--ticket',
        ITEM,
        '--base',
        'origin/master',
        '--config',
        f.configPath,
      ],
      f.clone,
      f.env,
    );
    expect(r.code, r.out).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/--runner-attempt/);
    expect(r.stderr).toMatch(/--ticket/);
    expect(revalidationEvents(f.runDir)).toHaveLength(0);
  });

  it('refuses --runner-attempt together with --owner-directed: exit 1, nothing journalled', async () => {
    const f = await fixture();
    const r = await runOperation(
      process.execPath,
      [
        revalidateScript,
        '--point',
        'BEFORE_PR',
        '--runner-attempt',
        ITEM,
        '--owner-directed',
        '--base',
        'origin/master',
        '--config',
        f.configPath,
      ],
      f.clone,
      f.env,
    );
    expect(r.code, r.out).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/--runner-attempt/);
    expect(r.stderr).toMatch(/--owner-directed/);
    expect(revalidationEvents(f.runDir)).toHaveLength(0);
  });

  it('refuses --runner-attempt at a point other than BEFORE_PR: exit 1, nothing journalled', async () => {
    const f = await fixture();
    const r = await runOperation(
      process.execPath,
      [
        revalidateScript,
        '--point',
        'BEFORE_CLOSE',
        '--runner-attempt',
        ITEM,
        '--config',
        f.configPath,
      ],
      f.clone,
      f.env,
    );
    expect(r.code, r.out).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/BEFORE_PR/);
    expect(r.stderr).toMatch(/BEFORE_CLOSE/);
    expect(revalidationEvents(f.runDir)).toHaveLength(0);
  });

  it('continues on an unchanged open item, and journals one revalidation event naming the ticket at BEFORE_PR', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(0);
    const result = jsonOf(r);
    expect(result.action).toBe('continue');
    expect(result.ticket).toBe(ITEM);
    const events = revalidationEvents(f.runDir);
    expect(events).toHaveLength(1);
    expect(events[0]?.data?.point).toBe('BEFORE_PR');
    expect(events[0]?.data?.ticket).toBe(ITEM);
  });

  it('holds on a changed title, naming claim:scope as the ticketed path names it', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'RP', issues: [openIssue({ summary: 'a different title' })] },
      }),
    );
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    const result = jsonOf(r);
    expect(result.action).toBe('hold');
    expect(result.source).toEqual(['claim:scope']);
  });

  it('holds on a changed description, naming claim:scope', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'RP', issues: [openIssue({ description: 'a different body' })] },
      }),
    );
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    const result = jsonOf(r);
    expect(result.action).toBe('hold');
    expect(result.source).toEqual(['claim:scope']);
  });

  it('holds when the item moved out of its open state', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: {
          project: 'RP',
          issues: [
            openIssue({
              status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            }),
          ],
        },
      }),
    );
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    expect(jsonOf(r).action).toBe('hold');
  });

  it('continues on a comment-only, updatedAt-only change', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: {
          project: 'RP',
          issues: [
            openIssue({
              comment: { comments: [{ id: '1', body: 'a comment' }], total: 1 },
              updated: '2026-08-01T00:00:00.000+0000',
            }),
          ],
        },
      }),
    );
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(0);
    expect(jsonOf(r).action).toBe('continue');
  });

  it('is UNVERIFIABLE, exit 2, when there is no attempt record for the item at all', async () => {
    const f = await fixture();
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    expect(jsonOf(r).action).toBe('unverifiable');
  });

  it('is UNVERIFIABLE, exit 2, when the attempt record carries no scope baseline', async () => {
    const f = await fixture();
    await acquireAttempt(f.clone, undefined);
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    expect(jsonOf(r).action).toBe('unverifiable');
  });

  it('is UNVERIFIABLE, exit 2, never a crash, when the attempt record is corrupt', async () => {
    const f = await fixture();
    const attempts = (await loadRunner('attempts.mjs')) as { commonDirOf: (cwd: string) => string };
    const commonDir = attempts.commonDirOf(f.clone);
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${ITEM}.json`);
    await mkdir(path.dirname(recordPath), { recursive: true });
    await writeFile(recordPath, '{not json');
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).not.toMatch(/at Object\.|at Module\./);
    expect(jsonOf(r).action).toBe('unverifiable');
  });

  it('is UNVERIFIABLE, exit 2, when the tracker cannot be read', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    // No inline `issues`, and no JIRA_* credentials in `f.env` — the tracker
    // is unreachable, same shape `revalidate-adapter.test.ts` already pins.
    await writeFile(f.configPath, JSON.stringify({ adapter: 'jira', options: { project: 'RP' } }));
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    const result = jsonOf(r);
    expect(result.action).toBe('unverifiable');
    // This detection reaches `answerUnverifiable`'s shared adapter-unreadable
    // path, not `runnerAttemptUnverifiable` — the one place a runner-attempt
    // detection could lose its own mode and become indistinguishable from a
    // ticketed one.
    expect(result.mode).toBe('runner-attempt');
    const [event] = revalidationEvents(f.runDir);
    expect(event?.data?.mode).toBe('runner-attempt');
  });

  // A detection that lost its `mode` is answerable by the WRONG outcome
  // selector: `outcome --ticket` would wrongly resolve it (mode is read as
  // "not runner-attempt, not owner-directed"), and `outcome --runner-attempt`
  // would wrongly fail to find it (mode is read as "not runner-attempt"
  // either). Both directions are asserted, against the very detection the
  // test above pins.
  it('after a tracker-unreadable detection, a ticketed outcome is refused and the hold stays, but a runner-attempt outcome clears it', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(f.configPath, JSON.stringify({ adapter: 'jira', options: { project: 'RP' } }));
    const held = await runnerAttempt(f, ['--json']);
    expect(held.code, held.out).toBe(2);
    const detection = jsonOf(held);

    const ticketedOutcome = await outcomeFor(f, ['--ticket', ITEM]);
    expect(ticketedOutcome.code, ticketedOutcome.out).toBe(1);
    expect((await revalidationHoldOf(f.runDir))?.detectionId).toBe(detection.id);

    const runnerOutcome = await outcomeFor(f, ['--runner-attempt', ITEM]);
    expect(runnerOutcome.code, runnerOutcome.out).toBe(0);
    expect((await revalidationHoldOf(f.runDir))?.detectionId).not.toBe(detection.id);
  });

  it('holds when the default branch moved under a path the attempt touches, naming main:<path>', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await f.moveMain(['a.txt']);
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    const result = jsonOf(r);
    expect(result.action).toBe('hold');
    expect(result.source).toEqual(['main:a.txt']);
    expect(result.main.changed).toEqual(['a.txt']);
  });

  // Also the control for "only the default branch moved and no touched path
  // changed": the branch's own baseline scope fingerprint is unchanged here
  // too (the ticket is never re-written), and the result is `continue` —
  // `main:<path>` is the only comparison a default-branch-only move can ever
  // reach, scope or no scope.
  it('does not hold when the default branch moved under an unrelated path', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await f.moveMain(['b.txt']);
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(0);
    expect(jsonOf(r).action).toBe('continue');
  });

  // Measured: an implementation that resolves the current ticket through
  // `adapter.listEligible` and then searches that list for the item, instead
  // of `adapter.find(item, options)`, cannot see an item `listEligible` drops
  // (jira's own `EXCLUDED_LABELS` — RP-685) and falls back to a stub ticket
  // with no title/labels/body at all — which differs from the real baseline
  // and is wrongly reported as `claim:scope` drift.
  it('continues on an item listEligible excludes from its scope, whose content is otherwise unchanged', async () => {
    const f = await fixture();
    const excludedIssue = openIssue({ labels: ['runner-owned', 'operator-queue'] });
    const baseline = await baselineFor(f.clone, excludedIssue);
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({ adapter: 'jira', options: { project: 'RP', issues: [excludedIssue] } }),
    );
    const jira = (await loadQueue('jira.mjs')) as {
      listEligible: (options: Record<string, unknown>) => Promise<Array<{ id: string }>>;
    };
    const eligible = await jira.listEligible({ project: 'RP', issues: [excludedIssue] });
    expect(
      eligible.some((t) => t.id === ITEM),
      'the fixture must actually exclude the item',
    ).toBe(false);

    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(0);
    const result = jsonOf(r);
    expect(result.action).toBe('continue');
    expect(result.ticket).toBe(ITEM);
  });

  it('is UNVERIFIABLE, exit 2, naming "not found" — never claim:scope — when the tracker no longer has the item at all', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({ adapter: 'jira', options: { project: 'RP', issues: [] } }),
    );
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    const result = jsonOf(r);
    expect(result.action).toBe('unverifiable');
    expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
    expect(r.out).toMatch(/not found|no longer (?:offers|has)|missing/i);
  });

  it('writes no .rig/claims file either way', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await writeFile(
      f.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'RP', issues: [openIssue({ summary: 'changed' })] },
      }),
    );
    const r = await runnerAttempt(f, ['--json']);
    expect(r.code, r.out).toBe(2);
    expect(existsSync(path.join(f.clone, '.rig', 'claims'))).toBe(false);
  });

  // The attempt lives on `record.branch` (`runner/RP-1-abc` — `acquireAttempt`
  // always records that exact branch). Today's comparison reads plain `HEAD`
  // of whatever checkout the command happens to run in, never checking it
  // against the record at all — so a caller sitting on the wrong branch
  // (or on no branch — detached HEAD) gets a silent, wrong answer instead of
  // a refusal.
  describe('wrong checkout', () => {
    it('is unverifiable, exit 2, naming both the attempt branch and the current one, when the checkout is not the attempt branch', async () => {
      const f = await fixture();
      const baseline = await baselineFor(f.clone, openIssue());
      await acquireAttempt(f.clone, baseline);
      await git(['checkout', 'master'], f.clone);
      const r = await runnerAttempt(f, ['--json']);
      expect(r.code, r.out).toBe(2);
      const result = jsonOf(r);
      expect(result.action).toBe('unverifiable');
      expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
      expect(JSON.stringify(result)).toMatch(/runner\/RP-1-abc/);
      expect(JSON.stringify(result)).toMatch(/master/);
    });

    it('without --json, still prints the reason naming both branches, and still exits 2', async () => {
      const f = await fixture();
      const baseline = await baselineFor(f.clone, openIssue());
      await acquireAttempt(f.clone, baseline);
      await git(['checkout', 'master'], f.clone);
      const r = await runnerAttempt(f, []);
      expect(r.code, r.out).toBe(2);
      expect(r.stdout).toMatch(/runner\/RP-1-abc/);
      expect(r.stdout).toMatch(/master/);
    });

    it('is unverifiable, exit 2, naming the attempt branch, when HEAD is detached at the very same commit', async () => {
      const f = await fixture();
      const baseline = await baselineFor(f.clone, openIssue());
      await acquireAttempt(f.clone, baseline);
      // Same content, same commit — only the symbolic branch name is gone.
      // A check that re-derived "wrong" from content drift would pass this
      // one by accident; a check of branch identity will not.
      await git(['checkout', '--detach'], f.clone);
      const r = await runnerAttempt(f, ['--json']);
      expect(r.code, r.out).toBe(2);
      const result = jsonOf(r);
      expect(result.action).toBe('unverifiable');
      expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
      expect(JSON.stringify(result)).toMatch(/runner\/RP-1-abc/);
      expect(r.out.toLowerCase()).toMatch(/detach/);
    });
  });

  // `scopeBaseline` is read straight off the attempt record with no shape
  // check before its `.scope.value` is compared — `null`, `{}` and
  // `{scope:{}}` all reach that comparison with nothing a `.value` access
  // can read, and today's code never compares `.scope.algorithm` at all, so
  // a baseline computed under a different algorithm is silently compared as
  // if it were the current one.
  describe('malformed baseline', () => {
    it('is unverifiable, exit 2, never a crash, when scopeBaseline is null', async () => {
      const f = await fixture();
      await acquireAttempt(f.clone, null);
      const r = await runnerAttempt(f, ['--json']);
      expect(r.stderr).not.toMatch(/at Object\.|at Module\./);
      expect(r.code, r.out).toBe(2);
      const result = jsonOf(r);
      expect(result.action).toBe('unverifiable');
      expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
    });

    it('is unverifiable, exit 2, never a crash, when scopeBaseline is an empty object', async () => {
      const f = await fixture();
      await acquireAttempt(f.clone, {});
      const r = await runnerAttempt(f, ['--json']);
      expect(r.stderr).not.toMatch(/at Object\.|at Module\./);
      expect(r.code, r.out).toBe(2);
      const result = jsonOf(r);
      expect(result.action).toBe('unverifiable');
      expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
    });

    it('is unverifiable, exit 2, never a crash, when scopeBaseline.scope carries no value', async () => {
      const f = await fixture();
      await acquireAttempt(f.clone, { scope: {} });
      const r = await runnerAttempt(f, ['--json']);
      expect(r.stderr).not.toMatch(/at Object\.|at Module\./);
      expect(r.code, r.out).toBe(2);
      const result = jsonOf(r);
      expect(result.action).toBe('unverifiable');
      expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
    });

    it('is unverifiable, exit 2, never continue or claim:scope, when scopeBaseline.scope.algorithm is not the current one', async () => {
      const f = await fixture();
      await acquireAttempt(f.clone, { scope: { algorithm: 'sha1', value: 'deadbeefdeadbeef' } });
      const r = await runnerAttempt(f, ['--json']);
      expect(r.stderr).not.toMatch(/at Object\.|at Module\./);
      expect(r.code, r.out).toBe(2);
      const result = jsonOf(r);
      expect(result.action).toBe('unverifiable');
      expect(JSON.stringify(result)).not.toMatch(/claim:scope/);
      expect(result.action).not.toBe('continue');
    });
  });

  // Mirrors owner-directed's own refusal (RP-94): a run that already carries
  // an unresolved revalidation hold must not run a second, different
  // detection on top of it — `--owner-directed` refuses this; `--runner-attempt`
  // today does not even look at `state.revalidationHold`.
  describe('latched hold', () => {
    it('refuses, nothing new journalled, when the run carries a hold the ticketed mode wrote', async () => {
      const f = await fixture();
      const baseline = await baselineFor(f.clone, openIssue());
      await acquireAttempt(f.clone, baseline);
      const ticketedHold = await ticketed(f, ['--json']);
      expect(ticketedHold.code, ticketedHold.out).toBe(2);
      const before = await revalidationHoldOf(f.runDir);
      expect(before?.detectionId).toBeTruthy();
      expect(revalidationEvents(f.runDir)).toHaveLength(1);

      const r = await runnerAttempt(f, ['--json']);
      expect(r.code, r.out).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/unresolved revalidation hold/);
      expect(r.stderr).toMatch(new RegExp(ITEM));
      expect(revalidationEvents(f.runDir)).toHaveLength(1);
      expect((await revalidationHoldOf(f.runDir))?.detectionId).toBe(before?.detectionId);

      const outcome = await outcomeFor(f, ['--ticket', ITEM]);
      expect(outcome.code, outcome.out).toBe(0);
      expect((await revalidationHoldOf(f.runDir))?.detectionId).not.toBe(before?.detectionId);

      const after = await runnerAttempt(f, ['--json']);
      expect(after.code, after.out).toBe(0);
      expect(jsonOf(after).action).toBe('continue');
    });

    it('refuses, nothing new journalled, when the run carries a hold an earlier --runner-attempt wrote', async () => {
      const f = await fixture();
      const baseline = await baselineFor(f.clone, openIssue());
      await acquireAttempt(f.clone, baseline);
      await f.moveMain(['a.txt']);
      const firstHold = await runnerAttempt(f, ['--json']);
      expect(firstHold.code, firstHold.out).toBe(2);
      const detection = jsonOf(firstHold);
      expect(revalidationEvents(f.runDir)).toHaveLength(1);

      const r = await runnerAttempt(f, ['--json']);
      expect(r.code, r.out).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/unresolved revalidation hold/);
      expect(r.stderr).toMatch(new RegExp(ITEM));
      expect(revalidationEvents(f.runDir)).toHaveLength(1);
      expect((await revalidationHoldOf(f.runDir))?.detectionId).toBe(detection.id);

      const outcome = await outcomeFor(f, ['--runner-attempt', ITEM]);
      expect(outcome.code, outcome.out).toBe(0);
      expect((await revalidationHoldOf(f.runDir))?.detectionId).not.toBe(detection.id);

      const after = await runnerAttempt(f, ['--json']);
      expect(after.code, after.out).toBe(2);
      expect(jsonOf(after).action).toBe('hold');
    });
  });
});

describe('revalidate.mjs outcome --runner-attempt (RP-620 slice 2)', () => {
  it('answers a runner-attempt hold, and clears the latched revalidation hold', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await f.moveMain(['a.txt']);
    const held = await runnerAttempt(f, ['--json']);
    expect(held.code, held.out).toBe(2);
    const detection = jsonOf(held);

    const beforeState = JSON.parse(await readFile(path.join(f.runDir, 'state.json'), 'utf8')) as {
      revalidationHold?: { detectionId: string };
    };
    expect(beforeState.revalidationHold?.detectionId).toBe(detection.id);

    const outcome = await runOperation(
      process.execPath,
      [
        revalidateScript,
        'outcome',
        '--point',
        'BEFORE_PR',
        '--runner-attempt',
        ITEM,
        '--action-changed',
        'false',
        '--note',
        'the main move does not touch the attempt',
        '--json',
      ],
      f.clone,
      f.env,
    );
    expect(outcome.code, outcome.out).toBe(0);
    const record = JSON.parse(outcome.stdout) as {
      data: { detectionId: string; ticket: string; actionRequired: boolean };
    };
    expect(record.data.detectionId).toBe(detection.id);
    expect(record.data.ticket).toBe(ITEM);
    expect(record.data.actionRequired).toBe(false);

    const afterState = JSON.parse(await readFile(path.join(f.runDir, 'state.json'), 'utf8')) as {
      revalidationHold?: { detectionId: string };
    };
    expect(afterState.revalidationHold?.detectionId).not.toBe(detection.id);
  });

  it('refuses a ticketed outcome aimed at a runner-attempt detection', async () => {
    const f = await fixture();
    const baseline = await baselineFor(f.clone, openIssue());
    await acquireAttempt(f.clone, baseline);
    await f.moveMain(['a.txt']);
    const held = await runnerAttempt(f, ['--json']);
    expect(held.code, held.out).toBe(2);

    const r = await runOperation(
      process.execPath,
      [
        revalidateScript,
        'outcome',
        '--point',
        'BEFORE_PR',
        '--ticket',
        ITEM,
        '--action-changed',
        'false',
      ],
      f.clone,
      f.env,
    );
    expect(r.code, r.out).toBe(1);

    const state = JSON.parse(await readFile(path.join(f.runDir, 'state.json'), 'utf8')) as {
      revalidationHold?: { detectionId: string };
    };
    expect(state.revalidationHold?.detectionId).toBeTruthy();
  });
});

// A REAL runner start, not injected `runAttempt` ports: the same fake-`claude`
// dispatcher and plan-md-adapter rig `runner-cli.test.ts` drives end to end.
// Nothing above this point proves a genuine acquisition actually computes and
// stores a baseline — every `runAttempt`-level test hands `ctx.scopeBaseline`
// in by hand, so an implementation that never sets it at all is still green
// against them.
describe('runner.mjs — a real attempt actually computes and stores the baseline (RP-620 slice 2)', () => {
  const realRunnerRoots: string[] = [];
  afterEach(async () => {
    while (realRunnerRoots.length > 0) {
      const root = realRunnerRoots.pop();
      if (root) await removeFixture(root);
    }
  });

  const FAKE_INIT = { type: 'system', subtype: 'init', mcp_servers: [], tools: [] };
  const FAKE_RESULT = {
    type: 'result',
    subtype: 'success',
    usage: { input_tokens: 1, output_tokens: 1 },
    num_turns: 1,
  };
  const FAKE_CLAUDE_STREAM = `${JSON.stringify(FAKE_INIT)}\n${JSON.stringify(FAKE_RESULT)}\n`;
  const DOD_COMMAND = 'node -e "process.exit(0)"';
  const PLAN_ITEM_TITLE = 'ship the runner-attempt baseline';

  interface RealRunnerRig {
    root: string;
    runDir: string;
    marker: string;
    bin: string;
    revalidateConfigPath: string;
    env: NodeJS.ProcessEnv;
  }

  const realRunnerFixture = async ({
    withContract = true,
  }: { withContract?: boolean } = {}): Promise<RealRunnerRig> => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-attempt-real-'));
    realRunnerRoots.push(root);
    await git(['init', '-q', '-b', 'master'], root);
    await git(['config', 'user.name', 'Runner attempt fixture'], root);
    await git(['config', 'user.email', 'runner-attempt-fixture@example.invalid'], root);
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      `## Agent queue\n- ${PLAN_ITEM_TITLE} [runner-owned]\n\n## Operator queue\n`,
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({
        permissionMode: 'auto',
        maxTurns: 1,
        items: { [PLAN_ITEM_TITLE]: { scope: ['**'] } },
      }),
    );
    await writeFile(
      path.join(root, '.claude', 'hooks', 'dod-checks.json'),
      `${JSON.stringify([DOD_COMMAND])}\n`,
    );
    if (withContract) {
      await mkdir(path.join(root, '.rig'), { recursive: true });
      await writeFile(path.join(root, '.rig', 'revalidation.json'), JSON.stringify(CONTRACT));
    }
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await git(['add', '.'], root);
    await git(['commit', '-q', '-m', 'baseline'], root);
    // A `--runner-attempt` follow-up call runs from the attempt's own
    // worktree (the "wrong checkout" fix below), not `root` — but the
    // worktree's OWN `PLAN.md` already lost the dispatched item (the fake
    // dispatcher removes its `[runner-owned]` line as part of "completing"
    // it, on that very branch). An explicit, untracked `--config` naming
    // `root`'s own, never-mutated `PLAN.md` by absolute path keeps ticket
    // lookup stable regardless of which checkout the git comparison itself
    // runs from.
    const revalidateConfigPath = path.join(root, 'revalidate-queue.json');
    await writeFile(
      revalidateConfigPath,
      JSON.stringify({ adapter: 'plan-md', options: { planPath: path.join(root, 'PLAN.md') } }),
    );
    const origin = path.join(root, 'origin.git');
    await git(['init', '--bare', '-q', '-b', 'master', origin], root);
    await git(['remote', 'add', 'origin', origin], root);
    await git(['push', '-q', '-u', 'origin', 'HEAD'], root);

    const runDir = path.join(root, '.claude', 'runs', 'cli');
    await mkdir(runDir, { recursive: true });
    // A second, never-run, run dir for a follow-up `--runner-attempt` CLI
    // call: `runDir` above carries the real runner's own completed run (its
    // `run-end` marker), and a second event recorded against an ended run
    // is refused.
    await mkdir(path.join(root, '.claude', 'runs', 'revalidate'), { recursive: true });
    const marker = path.join(root, 'claude-invoked');
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\n` +
        `import { execFileSync } from 'node:child_process';\n` +
        `import { readFileSync, writeFileSync } from 'node:fs';\n` +
        `const stream = ${JSON.stringify(FAKE_CLAUDE_STREAM)};\n` +
        `writeFileSync(${JSON.stringify(marker)}, 'called');\n` +
        `process.stdout.write(stream);\n` +
        `const plan = readFileSync('PLAN.md', 'utf8').split('\\n');\n` +
        `const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\n` +
        `if (selected >= 0) plan.splice(selected, 1);\n` +
        `writeFileSync('PLAN.md', plan.join('\\n'));\n` +
        `writeFileSync('runner-change.txt', 'completed\\n');\n` +
        `execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\n` +
        `execFileSync('git', ['commit', '-m', 'runner fixture']);\n` +
        `execFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    return {
      root,
      runDir,
      marker,
      bin,
      revalidateConfigPath,
      env: {
        ...withoutGitLocation(),
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
      },
    };
  };

  const invokeRunner = (cwd: string, env: NodeJS.ProcessEnv): Promise<Run> =>
    runOperation(
      process.execPath,
      [path.join('.claude', 'scripts', 'runner', 'runner.mjs')],
      cwd,
      env,
    );

  const unattendedFlagModuleUrl = pathToFileURL(path.join(scriptsDir, 'unattended-flag.mjs')).href;
  const loadUnattended = () =>
    import(unattendedFlagModuleUrl) as Promise<{
      clearUnattended: (env: NodeJS.ProcessEnv) => void;
    }>;

  // The real unattended flag is mirrored into the OPERATOR'S REAL home
  // regardless of any fixture HOME override (`stop-flag.mjs`'s `homesOf`,
  // by design — RP-271) — a hold that retains the attempt (rather than
  // clearing it, as `runAttempt` deliberately does for several hold reasons)
  // leaves it armed there unless cleared explicitly, exactly as
  // `runner-cli.test.ts`'s own real-runner tests already do.
  const clearRealUnattended = async (rig: RealRunnerRig): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(path.join(rig.root, '.git', 'rig-runner', 'attempts'));
    } catch {
      return;
    }
    const { clearUnattended } = await loadUnattended();
    for (const name of names) {
      try {
        const record = JSON.parse(
          await readFile(path.join(rig.root, '.git', 'rig-runner', 'attempts', name), 'utf8'),
        ) as { worktree?: unknown };
        if (typeof record.worktree === 'string') {
          clearUnattended({ ...rig.env, CLAUDE_PROJECT_DIR: record.worktree });
        }
      } catch {
        // best effort only — nothing more to clear from an unreadable record
      }
    }
  };

  it('leaves a scope baseline on the attempt record, and --runner-attempt continues against it', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await realRunnerFixture();
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let r: Run;
    try {
      r = await invokeRunner(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
      await clearRealUnattended(rig);
    }
    expect(r.code, r.out).toBe(0);
    expect(await readFile(rig.marker, 'utf8').catch(() => null)).toBe('called');

    const recordPath = path.join(rig.root, '.git', 'rig-runner', 'attempts', '1.json');
    const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
      scopeBaseline?: { scope?: { value?: string } };
      worktree?: string;
    };
    expect(typeof record.scopeBaseline?.scope?.value).toBe('string');

    // Run from the attempt's OWN worktree, not the main checkout: the main
    // checkout stays on the default branch the whole time, and comparing
    // ITS HEAD against `origin/master` would trivially read as unchanged
    // regardless of what the attempt branch actually did (the "wrong
    // checkout" fix below).
    expect(typeof record.worktree).toBe('string');
    const revalidated = await runOperation(
      process.execPath,
      [
        revalidateScript,
        '--point',
        'BEFORE_PR',
        '--runner-attempt',
        '1',
        '--base',
        'origin/master',
        '--config',
        rig.revalidateConfigPath,
        '--json',
      ],
      record.worktree as string,
      { ...rig.env, RIG_RUN_DIR: path.join(rig.root, '.claude', 'runs', 'revalidate') },
    );
    expect(revalidated.code, revalidated.out).toBe(0);
    expect(jsonOf(revalidated).action).toBe('continue');
  });

  // Corrected design: a baseline that cannot be computed (no
  // `.rig/revalidation.json`) never holds the attempt or skips dispatch —
  // that would change documented runner behaviour on a repository with no
  // detection contract, which ~72 other runner tests already pin. The
  // session runs exactly as it does today; only the later
  // `--runner-attempt` revalidation reads the absence as unverifiable,
  // naming why.
  it('dispatches the session normally when the baseline cannot be computed, and --runner-attempt later reports unverifiable naming the reason', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await realRunnerFixture({ withContract: false });
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let r: Run;
    try {
      r = await invokeRunner(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
      await clearRealUnattended(rig);
    }
    expect(r.code, r.out).toBe(0);
    expect(await readFile(rig.marker, 'utf8').catch(() => null)).toBe('called');

    const recordPath = path.join(rig.root, '.git', 'rig-runner', 'attempts', '1.json');
    const record = JSON.parse(await readFile(recordPath, 'utf8')) as { worktree?: string };
    expect(typeof record.worktree).toBe('string');

    const revalidated = await runOperation(
      process.execPath,
      [
        revalidateScript,
        '--point',
        'BEFORE_PR',
        '--runner-attempt',
        '1',
        '--base',
        'origin/master',
        '--config',
        rig.revalidateConfigPath,
        '--json',
      ],
      record.worktree as string,
      { ...rig.env, RIG_RUN_DIR: path.join(rig.root, '.claude', 'runs', 'revalidate') },
    );
    expect(revalidated.code, revalidated.out).toBe(2);
    const result = jsonOf(revalidated);
    expect(result.action).toBe('unverifiable');
    expect(JSON.stringify(result)).toMatch(/no-detection-contract/);
  });
});

// `layers.json` ships `revalidate.mjs` in the workflow layer and
// `runner/attempts.mjs` only in the runner layer — but `revalidate.mjs`
// now imports the latter statically, at module top level, so merely
// LOADING it (any mode, any args) fails on a workflow-only rig that never
// installed `.claude/scripts/runner/`.
describe('revalidate.mjs — layer independence (RP-620 slice 2 fix)', () => {
  const NO_CRASH = /Cannot find module|ERR_MODULE_NOT_FOUND|at Object\.|at Module\./;

  it('no process/workflow script under .claude/scripts statically imports a file only the runner layer ships', async () => {
    const layers = JSON.parse(await readFile(path.join(universal, 'layers.json'), 'utf8')) as {
      process: string[];
      workflow: string[];
      runner: string[];
    };
    const runnerOnly = new Set(
      layers.runner.filter(
        (p) =>
          p.startsWith('.claude/scripts/') &&
          !layers.process.includes(p) &&
          !layers.workflow.includes(p),
      ),
    );
    const coreFiles = [...layers.process, ...layers.workflow].filter(
      (p) => p.startsWith('.claude/scripts/') && p.endsWith('.mjs'),
    );
    const offenders: Array<{ file: string; imports: string }> = [];
    // Cheap and mechanical, not a parser: a line match, not an AST. A
    // commented-out import, or prose naming a runner-only path right after
    // the word "from"/"import", would also match; none of the files this
    // check reads do either today.
    const importPattern = /(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g;
    for (const relative of coreFiles) {
      const absolute = path.join(universal, relative);
      let source: string;
      try {
        source = await readFile(absolute, 'utf8');
      } catch {
        continue;
      }
      importPattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = importPattern.exec(source))) {
        const resolved = path.resolve(path.dirname(absolute), match[1] ?? '');
        const resolvedRelative = path.relative(universal, resolved).split(path.sep).join('/');
        if (runnerOnly.has(resolvedRelative))
          offenders.push({ file: relative, imports: resolvedRelative });
      }
    }
    expect(offenders).toEqual([]);
  });

  /** A copy of `.claude/scripts/` with every runner-layer file removed,
   * derived from `layers.json` itself — never a hand-written list. */
  const copyScriptsTreeWithoutRunnerLayer = async (): Promise<{ scriptsCopy: string }> => {
    const layers = JSON.parse(await readFile(path.join(universal, 'layers.json'), 'utf8')) as {
      process: string[];
      workflow: string[];
      runner: string[];
    };
    const runnerScriptRelatives = layers.runner
      .filter((p) => p.startsWith('.claude/scripts/'))
      .map((p) => p.slice('.claude/scripts/'.length));
    const root = await mkdtemp(path.join(tmpdir(), 'scripts-no-runner-layer-'));
    const scriptsCopy = path.join(root, 'scripts');
    await cp(scriptsDir, scriptsCopy, { recursive: true });
    for (const relative of runnerScriptRelatives) {
      await rm(path.join(scriptsCopy, relative));
    }
    return { scriptsCopy };
  };

  it('--owner-directed still works when the runner layer is not installed', async () => {
    const { scriptsCopy } = await copyScriptsTreeWithoutRunnerLayer();
    const f = await fixture();
    const r = await runOperation(
      process.execPath,
      [
        path.join(scriptsCopy, 'revalidate.mjs'),
        '--point',
        'BEFORE_PR',
        '--owner-directed',
        '--base',
        'origin/master',
        '--json',
      ],
      f.clone,
      f.env,
    );
    expect(r.out).not.toMatch(NO_CRASH);
    expect(r.code, r.out).toBe(0);
    expect(jsonOf(r).action).toBe('continue');
  });

  it('--ticket still works (a clean UNVERIFIABLE, no crash) when the runner layer is not installed', async () => {
    const { scriptsCopy } = await copyScriptsTreeWithoutRunnerLayer();
    const f = await fixture();
    const r = await runOperation(
      process.execPath,
      [
        path.join(scriptsCopy, 'revalidate.mjs'),
        '--point',
        'BEFORE_PR',
        '--ticket',
        ITEM,
        '--base',
        'origin/master',
        '--config',
        f.configPath,
        '--json',
      ],
      f.clone,
      f.env,
    );
    expect(r.out).not.toMatch(NO_CRASH);
    expect(r.code, r.out).toBe(2);
    const result = jsonOf(r) as unknown as { action: string; evidence?: { error?: string } };
    expect(result.action).toBe('unverifiable');
    expect(result.evidence?.error ?? '').toMatch(/missing claim record/);
  });

  it('--runner-attempt exits 1, nothing journalled, naming the missing runner layer, when it is not installed', async () => {
    const { scriptsCopy } = await copyScriptsTreeWithoutRunnerLayer();
    const f = await fixture();
    const r = await runOperation(
      process.execPath,
      [
        path.join(scriptsCopy, 'revalidate.mjs'),
        '--point',
        'BEFORE_PR',
        '--runner-attempt',
        ITEM,
        '--base',
        'origin/master',
        '--config',
        f.configPath,
      ],
      f.clone,
      f.env,
    );
    expect(r.out).not.toMatch(NO_CRASH);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/runner layer/i);
    expect(r.out).toMatch(/not installed/i);
    expect(revalidationEvents(f.runDir)).toHaveLength(0);
  });
});
