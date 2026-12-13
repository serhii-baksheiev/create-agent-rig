import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aroundEach, describe, expect, it } from 'vitest';

// AR-136 [RX4] Revalidation evidence log. Three points now revalidate (SELECT,
// BEFORE_PR, BEFORE_CLOSE) and each one journals a `revalidation` event — but
// a `changed: true` is only a CATCH if the re-read altered what the run did.
// A hold that changed nothing is noise, and the sources of noise are what
// decides whether a point is worth its cost. So this item does three things:
// one event shape at all three points, so a reader can join them; an `outcome`
// command with a deterministic join (the outcome ANSWERS one revalidation by
// seq — no guessing by ticket); and a report that counts opportunities,
// catches, false holds and unresolved holds per point, over every run under
// `.claude/runs`, and never silently drops a run it could not read.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const queueDir = path.join(scriptsDir, 'queue');
const revalidateScript = path.join(scriptsDir, 'revalidate.mjs');
const reportScript = path.join(scriptsDir, 'revalidation-report.mjs');
const loopSkill = path.join(universal, '.claude', 'skills', 'loop', 'SKILL.md');
const read = (...parts: string[]) => readFile(path.join(...parts), 'utf8');
const { createStageDiagnostics } = await import(
  pathToFileURL(path.join(repoRoot, 'test', 'template', 'lib', 'stage-diagnostics.mjs')).href
);
const failureDiagnostics = createStageDiagnostics({ failureOnly: true });
const testCapture = () => failureDiagnostics.testCapture();
const testCaptureStore = new AsyncLocalStorage<ReturnType<typeof testCapture>>();

aroundEach(async (runTest, context) => {
  const capture = testCapture();
  context.onTestFailed(() => capture.captureFailure());
  await testCaptureStore.run(capture, runTest);
});

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'preflight.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };

interface JournalRecord {
  seq: number;
  at: string;
  kind?: string;
  data?: Record<string, unknown> | null;
  [key: string]: unknown;
}

const journal = (await import(pathToFileURL(path.join(scriptsDir, 'run-journal.mjs')).href)) as {
  recordEvent: (input: {
    runDir: string;
    kind: string;
    data?: unknown;
    now: string;
  }) => JournalRecord;
  recordDecision: (input: {
    runDir: string;
    gate: string;
    verdict: string;
    now: string;
  }) => JournalRecord;
  readRun: (input: { runDir: string }) => { events: JournalRecord[]; ended: boolean };
};

const T1 = '2026-08-24T20:56:23.474Z';
const T2 = '2026-08-25T09:00:00.000Z';
const NOW = '2026-08-25T10:00:00.000Z';
const REVALIDATION_CONTRACT = {
  schemaVersion: 1,
  detection: {
    mode: 'pull',
    sources: ['run-state', 'journal'],
    acceptedLatency: '24h',
    push: false,
  },
  pairedFacts: [],
};

const POINTS = ['SELECT', 'BEFORE_PR', 'BEFORE_CLOSE'] as const;
type Point = (typeof POINTS)[number];

/** The keys every `revalidation` event carries, at every point, in one shape. */
interface CommonShape {
  ticket: string;
  point: Point;
  changed: boolean | null;
  source: string[];
  action: 'hold' | 'continue' | 'unverifiable';
  task: { from: string | null; to: string | null };
}

type CommandResult = {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
  out: string;
};

const runOperation = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<CommandResult> =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, env }, (error, stdout, stderr) => {
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        signal: error?.signal ?? null,
        stdout,
        stderr,
        out: stdout + stderr,
      });
    });
  });

const run = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<CommandResult> => {
  const capture = testCaptureStore.getStore();
  return capture
    ? capture.run(file === 'git' ? 'git-subprocess' : 'node-subprocess', () =>
        runOperation(file, args, cwd, env),
      )
    : runOperation(file, args, cwd, env);
};

const fixtureStage = <T>(operation: () => Promise<T>): Promise<T> => {
  const testCapture = testCaptureStore.getStore();
  return testCapture?.run('fixture-stage', operation) ?? operation();
};

const node = (script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  run(process.execPath, [script, ...args], cwd, env);

/** An issue in the shape the Jira REST search returns. */
const jiraIssue = (over: Record<string, unknown> = {}) => ({
  key: 'AR-1',
  fields: {
    summary: 'add a route',
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    labels: ['ready'],
    priority: null,
    created: '2026-07-01T00:00:00.000+0000',
    issuelinks: [],
    ...over,
  },
});

const IN_PROGRESS = { name: 'In Progress', statusCategory: { key: 'indeterminate' } };

/** A plain directory holding a jira queue config run OFFLINE, plus a run dir. */
const project = async (issue: Record<string, unknown>) => {
  return fixtureStage(async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'evidence-'));
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await mkdir(path.join(dir, '.rig'), { recursive: true });
    await writeFile(
      path.join(dir, '.rig', 'revalidation.json'),
      `${JSON.stringify(REVALIDATION_CONTRACT)}\n`,
    );
    await git(['init', '-q', '-b', 'master'], dir);
    await git(['add', '.rig/revalidation.json'], dir);
    await git(['commit', '-q', '-m', 'seed contract'], dir);
    await git(['checkout', '-q', '-b', 'feat/revalidation-evidence'], dir);
    const configPath = path.join(dir, '.claude', 'queue.json');
    await writeFile(
      configPath,
      JSON.stringify({ adapter: 'jira', options: { project: 'AR', issues: [jiraIssue(issue)] } }),
    );
    const runDir = await mkdtemp(path.join(tmpdir(), 'run-'));
    return { dir, configPath, runDir, env: { ...withoutGitLocation(), RIG_RUN_DIR: runDir } };
  });
};

const trackClaim = async (root: string) => {
  await git(['add', '.rig/claims/AR-1.json'], root);
  await git(['commit', '-q', '-m', 'track claim baseline'], root);
};

const createAndTrackClaim = async (
  root: string,
  issue: Record<string, unknown>,
  targetRef: string | null,
) => {
  const jira = (await import(pathToFileURL(path.join(queueDir, 'jira.mjs')).href)) as {
    find: (id: string, options: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  };
  const claims = (await import(
    pathToFileURL(path.join(scriptsDir, 'lib', 'claim-records.mjs')).href
  )) as {
    revalidateClaim: (input: Record<string, unknown>) => { result: string };
    recordClaimTransition: (input: Record<string, unknown>) => { claimedState: string } | null;
    targetShaOf: (projectRoot: string, ref?: string | null) => string | null;
  };
  const ticket = await jira.find('AR-1', {
    project: 'AR',
    issues: [jiraIssue({ ...issue, status: { name: 'To Do', statusCategory: { key: 'new' } } })],
  });
  if (!ticket) throw new Error('claim fixture could not map its Jira issue');
  const result = claims.revalidateClaim({
    projectRoot: root,
    ticket,
    point: 'SELECT',
    targetSha: claims.targetShaOf(root, targetRef),
    allowCreate: true,
  });
  if (result.result !== 'BASELINE_CREATED') throw new Error(`claim fixture: ${result.result}`);
  claims.recordClaimTransition({ projectRoot: root, ticket, claimedState: 'in-progress' });
  await trackClaim(root);
};

const eventsOf = (runDir: string, kind: string): JournalRecord[] =>
  journal.readRun({ runDir }).events.filter((record) => record.kind === kind);

const rawEvents = async (runDir: string): Promise<JournalRecord[]> =>
  (await read(runDir, 'events.jsonl').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JournalRecord);

const git = async (args: string[], cwd: string): Promise<string> => {
  const result = await run(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
    cwd,
    withoutGitLocation(),
  );
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.out}`);
  return result.stdout.trim();
};

/** The smallest clone BEFORE_PR can compare: an origin, one seed commit, a branch. */
const gitClone = async (): Promise<string> =>
  fixtureStage(async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'evidence-git-'));
    const origin = path.join(root, 'origin.git');
    const clone = path.join(root, 'clone');
    await mkdir(origin);
    await git(['init', '--bare', '-b', 'master'], origin);
    await git(['clone', '-q', origin, clone], root);
    await mkdir(path.join(clone, '.rig'), { recursive: true });
    await writeFile(
      path.join(clone, '.rig', 'revalidation.json'),
      `${JSON.stringify(REVALIDATION_CONTRACT)}\n`,
    );
    await writeFile(path.join(clone, 'a.txt'), 'a.txt v1\n');
    await git(['add', '-A'], clone);
    await git(['commit', '-q', '-m', 'seed'], clone);
    await git(['push', '-q', '-u', 'origin', 'master'], clone);
    await git(['checkout', '-q', '-b', 'feat/ar-1'], clone);
    await writeFile(path.join(clone, 'a.txt'), 'a.txt on the branch\n');
    await git(['commit', '-q', '-a', '-m', 'branch touches a.txt'], clone);
    return clone;
  });

const expectCommonShape = (data: unknown, point: Point) => {
  const record = data as CommonShape;
  expect(record.point).toBe(point);
  expect(record.ticket).toBe('AR-1');
  expect([true, false, null]).toContain(record.changed);
  expect(Array.isArray(record.source), `source at ${point} is an array`).toBe(true);
  expect(['hold', 'continue', 'unverifiable']).toContain(record.action);
  expect(record.task, `task at ${point}`).toEqual(
    expect.objectContaining({ from: expect.anything(), to: expect.anything() }) as unknown,
  );
  for (const key of ['from', 'to'] as const) {
    const value = record.task[key];
    expect(value === null || typeof value === 'string', `task.${key} at ${point}`).toBe(true);
  }
};

describe('A. one revalidation shape at all three points', () => {
  it('takeUpEvidenceOf reports marker movement without returning a drift decision', async () => {
    const { takeUpEvidenceOf } = (await import(
      pathToFileURL(path.join(queueDir, 'core.mjs')).href
    )) as {
      takeUpEvidenceOf: (input: {
        ticket: unknown;
        snapshot?: string | null;
      }) => Record<string, unknown>;
    };
    expect(takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: T2 }, snapshot: T1 })).toEqual({
      changed: true,
      task: { from: T1, to: T2 },
    });
    expect(takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: T1 }, snapshot: T1 })).toEqual({
      changed: false,
      task: { from: T1, to: T1 },
    });
    expect(takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: null }, snapshot: T1 })).toEqual({
      changed: null,
      task: { from: T1, to: null },
    });
  });

  it('the journaled events of SELECT, BEFORE_PR and BEFORE_CLOSE share exactly the common keys and value types', async () => {
    // SELECT — through the queue CLI, twice, so the second one is a real compare.
    const select = await project({ updated: T1 });
    const first = await node(
      path.join(queueDir, 'index.mjs'),
      ['next', '--json', '--config', select.configPath],
      select.dir,
      select.env,
    );
    expect(first.code, first.out).toBe(0);
    await trackClaim(select.dir);
    await writeFile(
      select.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'AR', issues: [jiraIssue({ updated: T2 })] },
      }),
    );
    const second = await node(
      path.join(queueDir, 'index.mjs'),
      ['next', '--json', '--config', select.configPath],
      select.dir,
      select.env,
    );
    expect(second.code, second.out).toBe(0);
    const selectEvents = eventsOf(select.runDir, 'revalidation');
    expect(selectEvents).toHaveLength(2);
    expectCommonShape(selectEvents[1]!.data, 'SELECT');
    expect(selectEvents[1]!.data).toMatchObject({
      changed: false,
      source: [],
      action: 'continue',
      task: { from: T1, to: T2 },
    });

    // BEFORE_PR — in a git clone whose run took the item up at T1.
    const clone = await gitClone();
    await mkdir(path.join(clone, '.claude'), { recursive: true });
    const prConfig = path.join(clone, '.claude', 'queue.json');
    await writeFile(
      prConfig,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'AR', issues: [jiraIssue({ status: IN_PROGRESS, updated: T1 })] },
      }),
    );
    const prRun = await mkdtemp(path.join(tmpdir(), 'run-pr-'));
    await writeFile(path.join(prRun, 'state.json'), JSON.stringify({ takeUps: { 'AR-1': T1 } }));
    await createAndTrackClaim(clone, { status: IN_PROGRESS, updated: T1 }, 'origin/master');
    const pr = await node(
      revalidateScript,
      ['--point', 'BEFORE_PR', '--ticket', 'AR-1', '--config', prConfig, '--json'],
      clone,
      { ...withoutGitLocation(), RIG_RUN_DIR: prRun },
    );
    expect(pr.code, pr.out).toBe(0);
    const prEvents = eventsOf(prRun, 'revalidation');
    expect(prEvents).toHaveLength(1);
    expectCommonShape(prEvents[0]!.data, 'BEFORE_PR');

    // BEFORE_CLOSE reuses SELECT's tracked baseline, acknowledging only the
    // workflow transition. Its separate run still has exactly one event.
    const closeRun = await mkdtemp(path.join(tmpdir(), 'run-close-'));
    const close = {
      ...select,
      runDir: closeRun,
      env: { ...select.env, RIG_RUN_DIR: closeRun },
    };
    await writeFile(
      close.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'AR', issues: [jiraIssue({ status: IN_PROGRESS, updated: T1 })] },
      }),
    );
    const claimPath = path.join(close.dir, '.rig', 'claims', 'AR-1.json');
    const selectedClaim = JSON.parse(await read(claimPath)) as { fingerprints: unknown };
    const claims = await import(pathToFileURL(path.join(scriptsDir, 'lib/claim-records.mjs')).href);
    expect(
      claims.recordClaimTransition({
        projectRoot: close.dir,
        ticket: { id: 'AR-1' },
        claimedState: 'in-progress',
      }),
    ).toEqual({ claimedState: 'in-progress' });
    const closeClaim = await read(claimPath);
    expect(JSON.parse(closeClaim).fingerprints).toEqual(selectedClaim.fingerprints);
    await trackClaim(close.dir);
    await writeFile(
      path.join(close.runDir, 'state.json'),
      JSON.stringify({ takeUps: { 'AR-1': T1 } }),
    );
    const closed = await node(
      revalidateScript,
      ['--point', 'BEFORE_CLOSE', '--ticket', 'AR-1', '--config', close.configPath, '--json'],
      close.dir,
      close.env,
    );
    expect(closed.code, closed.out).toBe(0);
    const closeEvents = eventsOf(close.runDir, 'revalidation');
    expect(closeEvents).toHaveLength(1);
    expectCommonShape(closeEvents[0]!.data, 'BEFORE_CLOSE');
    expect(await read(claimPath)).toBe(closeClaim);
  });

  it('the SELECT text line does not turn updatedAt-only movement into a hold', async () => {
    const p = await project({ updated: T1 });
    const first = await node(
      path.join(queueDir, 'index.mjs'),
      ['next', '--config', p.configPath],
      p.dir,
      p.env,
    );
    expect(first.code, first.out).toBe(0);
    await trackClaim(p.dir);
    expect(first.stdout).not.toMatch(/^revalidate:/m);
    await writeFile(
      p.configPath,
      JSON.stringify({
        adapter: 'jira',
        options: { project: 'AR', issues: [jiraIssue({ updated: T2 })] },
      }),
    );
    const second = await node(
      path.join(queueDir, 'index.mjs'),
      ['next', '--config', p.configPath],
      p.dir,
      p.env,
    );
    expect(second.code, second.out).toBe(0);
    expect(second.code, second.out).toBe(0);
    expect(second.stdout).not.toContain('task:updatedAt');
    expect(second.stdout).not.toContain('re-read');
  });
});

describe('B. `revalidate.mjs outcome` answers one revalidation event by seq', () => {
  /** A run dir seeded with the given revalidation events, in order. */
  const seeded = async (
    events: Array<{ ticket: string; point: Point }>,
  ): Promise<{ dir: string; runDir: string; env: NodeJS.ProcessEnv }> => {
    const p = await project({ updated: T1 });
    for (const data of events) {
      journal.recordEvent({
        runDir: p.runDir,
        kind: 'revalidation',
        data: {
          ...data,
          changed: true,
          source: ['task:updatedAt'],
          action: 'hold',
          task: { from: T1, to: T2 },
        },
        now: NOW,
      });
    }
    return p;
  };

  const outcome = (p: { dir: string; env: NodeJS.ProcessEnv }, args: string[]) =>
    node(revalidateScript, ['outcome', ...args], p.dir, p.env);

  it('appends one revalidation-outcome whose `answers` is the seq of the latest matching revalidation', async () => {
    const p = await seeded([
      { ticket: 'AR-1', point: 'SELECT' }, // seq 1
      { ticket: 'AR-1', point: 'BEFORE_PR' }, // seq 2
      { ticket: 'AR-1', point: 'SELECT' }, // seq 3 — the latest SELECT for AR-1
      { ticket: 'AR-2', point: 'SELECT' }, // seq 4 — another ticket
    ]);
    const result = await outcome(p, [
      '--point',
      'SELECT',
      '--ticket',
      'AR-1',
      '--action-changed',
      'true',
      '--note',
      'a late comment re-scoped it',
    ]);
    expect(result.code, result.out).toBe(0);
    const outcomes = eventsOf(p.runDir, 'revalidation-outcome');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.data).toMatchObject({
      ticket: 'AR-1',
      point: 'SELECT',
      actionChanged: true,
      actionRequired: true,
      action: 'semantic decision',
      driftOrigin: 'unknown',
      resolvedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      note: 'a late comment re-scoped it',
      answers: 3,
    });
    expect(journal.readRun({ runDir: p.runDir }).events).toHaveLength(5);
  });

  it('records `actionChanged: false` with `note: null` when no note is given', async () => {
    const p = await seeded([{ ticket: 'AR-1', point: 'BEFORE_CLOSE' }]);
    const result = await outcome(p, [
      '--point',
      'BEFORE_CLOSE',
      '--ticket',
      'AR-1',
      '--action-changed',
      'false',
    ]);
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome')[0]!.data).toMatchObject({
      ticket: 'AR-1',
      point: 'BEFORE_CLOSE',
      actionChanged: false,
      actionRequired: false,
      action: 'continue',
      driftOrigin: 'unknown',
      resolvedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      note: null,
      answers: 1,
    });
  });

  it('stores a note carrying a quote character verbatim', async () => {
    const p = await seeded([{ ticket: 'AR-1', point: 'SELECT' }]);
    const note = `the owner's "done" comment changed nothing`;
    const result = await outcome(p, [
      '--point',
      'SELECT',
      '--ticket',
      'AR-1',
      '--action-changed',
      'false',
      '--note',
      note,
    ]);
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome')[0]!.data).toMatchObject({ note });
  });

  it('--json prints the record it wrote', async () => {
    const p = await seeded([{ ticket: 'AR-1', point: 'SELECT' }]);
    const result = await outcome(p, [
      '--point',
      'SELECT',
      '--ticket',
      'AR-1',
      '--action-changed',
      'true',
      '--json',
    ]);
    expect(result.code, result.out).toBe(0);
    const printed = JSON.parse(result.stdout) as JournalRecord;
    expect(printed).toMatchObject({
      seq: 2,
      kind: 'revalidation-outcome',
      data: { ticket: 'AR-1', point: 'SELECT', actionChanged: true, answers: 1 },
    });
    expect(eventsOf(p.runDir, 'revalidation-outcome')[0]).toEqual(printed);
  });

  it('refuses without RIG_RUN_DIR: exit 1, stderr only, nothing written', async () => {
    const p = await seeded([{ ticket: 'AR-1', point: 'SELECT' }]);
    const env = { ...p.env };
    delete env['RIG_RUN_DIR'];
    const result = await outcome({ dir: p.dir, env }, [
      '--point',
      'SELECT',
      '--ticket',
      'AR-1',
      '--action-changed',
      'true',
    ]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).not.toBe('');
    expect(eventsOf(p.runDir, 'revalidation-outcome')).toHaveLength(0);
  });

  it('refuses when no revalidation event matches the ticket AND point: exit 1, nothing written', async () => {
    const p = await seeded([
      { ticket: 'AR-1', point: 'SELECT' },
      { ticket: 'AR-2', point: 'BEFORE_PR' },
    ]);
    const result = await outcome(p, [
      '--point',
      'BEFORE_PR',
      '--ticket',
      'AR-1',
      '--action-changed',
      'true',
    ]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).not.toBe('');
    expect(await rawEvents(p.runDir)).toHaveLength(2);
  });

  it.each([['yes'], ['1'], ['TRUE'], ['']])(
    'refuses --action-changed %j: only the literal true or false is an answer',
    async (value) => {
      const p = await seeded([{ ticket: 'AR-1', point: 'SELECT' }]);
      const result = await outcome(p, [
        '--point',
        'SELECT',
        '--ticket',
        'AR-1',
        '--action-changed',
        value,
      ]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(await rawEvents(p.runDir)).toHaveLength(1);
    },
  );

  it('refuses a missing --action-changed', async () => {
    const p = await seeded([{ ticket: 'AR-1', point: 'SELECT' }]);
    const result = await outcome(p, ['--point', 'SELECT', '--ticket', 'AR-1']);
    expect(result.code).toBe(1);
    expect(await rawEvents(p.runDir)).toHaveLength(1);
  });

  it('the existing `--point BEFORE_CLOSE --ticket` form without `outcome` still revalidates', async () => {
    const p = await project({ status: IN_PROGRESS, updated: T1 });
    await createAndTrackClaim(p.dir, { status: IN_PROGRESS, updated: T1 }, 'master');
    await writeFile(path.join(p.runDir, 'state.json'), JSON.stringify({ takeUps: { 'AR-1': T1 } }));
    const result = await node(
      revalidateScript,
      ['--point', 'BEFORE_CLOSE', '--ticket', 'AR-1', '--config', p.configPath, '--json'],
      p.dir,
      p.env,
    );
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation')).toHaveLength(1);
    expect(eventsOf(p.runDir, 'revalidation-outcome')).toHaveLength(0);
  });
});

// RP-549's selector is intentionally narrow: it answers one unresolved blocking
// observation in the declared run, without changing journal history.
describe('B2. `revalidate.mjs outcome --detection` (RP-549)', () => {
  const A_ID = 'opaque/adapter:A-unverifiable';
  const B_ID = 'opaque/adapter:B-current';
  const DETECT_A = '2026-10-01T08:00:00.000Z';
  const DETECT_B = '2026-10-01T09:00:00.000Z';

  const outcome = (p: { dir: string; env: NodeJS.ProcessEnv }, args: string[]) =>
    node(revalidateScript, ['outcome', ...args], p.dir, p.env);

  const detection = (
    runDir: string,
    over: Record<string, unknown> = {},
    now = DETECT_A,
  ): JournalRecord =>
    journal.recordEvent({
      runDir,
      kind: 'revalidation',
      data: {
        id: A_ID,
        ticket: 'AR-1',
        point: 'SELECT',
        checkpoint: 'SELECT',
        result: 'UNVERIFIABLE',
        changed: null,
        source: ['queue:unreadable'],
        action: 'unverifiable',
        task: { from: T1, to: null },
        ...over,
      },
      now,
    });

  const latchedState = (detectionId: string, ticket = 'AR-1') =>
    JSON.stringify({
      revalidationHold: {
        kind: 'revalidation-hold',
        ticket,
        checkpoint: 'SELECT',
        result: 'UNVERIFIABLE',
        detectionId,
      },
    });

  const selectedOutcome = (detectionId: string) => [
    '--point',
    'SELECT',
    '--ticket',
    'AR-1',
    '--detection',
    detectionId,
    '--action-changed',
    'false',
  ];

  it('selects the older UNVERIFIABLE hold after a later CURRENT re-read, preserves prior evidence, and lets the queue select again', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID, result: 'UNVERIFIABLE', changed: null }, DETECT_A); // seq 1
    detection(
      p.runDir,
      {
        id: B_ID,
        result: 'CURRENT',
        changed: false,
        source: [],
        action: 'continue',
        task: { from: T1, to: T1 },
      },
      DETECT_B,
    ); // seq 2
    await writeFile(path.join(p.runDir, 'state.json'), latchedState(A_ID));
    const before = await rawEvents(p.runDir);

    const resolved = await outcome(p, selectedOutcome(A_ID));
    expect(resolved.code, resolved.out).toBe(0);
    const after = await rawEvents(p.runDir);
    expect(after).toHaveLength(before.length + 1);
    expect(after.slice(0, -1)).toEqual(before);
    expect(after.at(-1)).toMatchObject({
      kind: 'revalidation-outcome',
      data: { detectionId: A_ID, answers: 1, ticket: 'AR-1', point: 'SELECT' },
    });
    expect(
      JSON.parse(await readFile(path.join(p.runDir, 'state.json'), 'utf8')),
    ).not.toHaveProperty('revalidationHold');

    const next = await node(
      path.join(queueDir, 'index.mjs'),
      ['next', '--config', p.configPath],
      p.dir,
      p.env,
    );
    expect(next.code, next.out).toBe(0);
    expect(next.out).not.toContain('revalidation-hold');
  });

  it('keeps the default no-selector outcome on the latest matching event and leaves an older hold latched', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID }, DETECT_A); // seq 1
    detection(
      p.runDir,
      { id: B_ID, result: 'CURRENT', changed: false, source: [], action: 'continue' },
      DETECT_B,
    ); // seq 2
    await writeFile(path.join(p.runDir, 'state.json'), latchedState(A_ID));

    const result = await outcome(p, [
      '--point',
      'SELECT',
      '--ticket',
      'AR-1',
      '--action-changed',
      'false',
    ]);
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome')[0]!.data).toMatchObject({
      detectionId: B_ID,
      answers: 2,
    });
    expect(JSON.parse(await readFile(path.join(p.runDir, 'state.json'), 'utf8'))).toMatchObject({
      revalidationHold: { detectionId: A_ID },
    });
  });

  it('keeps a different latch and its unresolved blocking detection intact', async () => {
    const p = await project({ updated: T1 });
    const otherId = 'opaque/adapter:other-hold';
    detection(p.runDir, { id: A_ID }, DETECT_A);
    detection(
      p.runDir,
      { id: otherId, ticket: 'AR-2', result: 'CHANGED', changed: true, action: 'hold' },
      DETECT_B,
    );
    await writeFile(path.join(p.runDir, 'state.json'), latchedState(otherId, 'AR-2'));

    const result = await outcome(p, selectedOutcome(A_ID));
    expect(result.code, result.out).toBe(0);
    expect(JSON.parse(await readFile(path.join(p.runDir, 'state.json'), 'utf8'))).toMatchObject({
      revalidationHold: { detectionId: otherId },
    });
    const { unresolvedBlockingDetectionOf } = (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      unresolvedBlockingDetectionOf: (events: JournalRecord[]) => { detectionId: string } | null;
    };
    expect(
      unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
    ).toMatchObject({
      detectionId: otherId,
    });
  });

  it('selects the latest unresolved occurrence when an opaque detection id repeats after an earlier resolution', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID }, DETECT_A); // seq 1
    journal.recordEvent({
      runDir: p.runDir,
      kind: 'revalidation-outcome',
      data: {
        detectionId: A_ID,
        ticket: 'AR-1',
        point: 'SELECT',
        actionChanged: false,
        actionRequired: false,
        resolvedAt: '2026-10-01T08:10:00.000Z',
      },
      now: '2026-10-01T08:10:00.000Z',
    }); // seq 2 resolves seq 1
    detection(p.runDir, { id: A_ID }, DETECT_B); // seq 3 is a later repeat
    await writeFile(path.join(p.runDir, 'state.json'), latchedState(A_ID));

    const result = await outcome(p, selectedOutcome(A_ID));
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome').at(-1)!.data).toMatchObject({
      detectionId: A_ID,
      answers: 3,
    });
  });

  it('accepts an opaque non-hash selector for an owner-directed unresolved hold without crossing modes', async () => {
    const p = await project({ updated: T1 });
    const ownerId = 'external/ref:owner-directed/1';
    detection(
      p.runDir,
      {
        id: ownerId,
        ticket: null,
        point: 'BEFORE_PR',
        checkpoint: 'BEFORE_PR',
        mode: 'owner-directed',
        result: 'CHANGED',
        changed: true,
        action: 'hold',
      },
      DETECT_A,
    );

    const result = await outcome(p, [
      '--point',
      'BEFORE_PR',
      '--owner-directed',
      '--detection',
      ownerId,
      '--action-changed',
      'false',
    ]);
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome')[0]!.data).toMatchObject({
      detectionId: ownerId,
      answers: 1,
      ticket: null,
      mode: 'owner-directed',
    });
  });

  // RP-658: partitioned into one test per case so each gets its own timeout
  // budget. The wrapping `describe` keeps the original sentence intact for
  // the evidence pointer in `revalidate.mjs`, which cites it by exact text.
  describe('refuses absent, ineligible, foreign, malformed, and already-resolved selectors without writing an outcome or state', () => {
    const negativeSelectorCases: Array<{
      name: string;
      selector?: string;
      event?: Record<string, unknown>;
      subject: string[];
      otherRun?: boolean;
      resolved?: boolean;
    }> = [
      { name: 'missing', subject: ['--point', 'SELECT', '--ticket', 'AR-1'] },
      {
        name: 'unknown',
        selector: 'opaque:missing',
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
      },
      {
        name: 'cross-run',
        selector: 'opaque:other-run',
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
        otherRun: true,
      },
      {
        name: 'other ticket',
        selector: 'opaque:other-ticket',
        event: { id: 'opaque:other-ticket', ticket: 'AR-2' },
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
      },
      {
        name: 'other point',
        selector: 'opaque:other-point',
        event: { id: 'opaque:other-point', point: 'BEFORE_PR', checkpoint: 'BEFORE_PR' },
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
      },
      {
        name: 'other mode',
        selector: 'opaque:owner-mode',
        event: {
          id: 'opaque:owner-mode',
          ticket: null,
          point: 'BEFORE_PR',
          checkpoint: 'BEFORE_PR',
          mode: 'owner-directed',
        },
        subject: ['--point', 'BEFORE_PR', '--ticket', 'AR-1'],
      },
      {
        name: 'owner-directed mode with a matching string ticket',
        selector: 'opaque:owner-mode-string-ticket',
        event: {
          id: 'opaque:owner-mode-string-ticket',
          ticket: 'AR-1',
          point: 'BEFORE_PR',
          checkpoint: 'BEFORE_PR',
          mode: 'owner-directed',
        },
        subject: ['--point', 'BEFORE_PR', '--ticket', 'AR-1'],
      },
      {
        name: 'nonblocking',
        selector: B_ID,
        event: { id: B_ID, result: 'CURRENT', changed: false, source: [], action: 'continue' },
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
      },
      {
        name: 'malformed',
        selector: 'opaque:malformed',
        event: { id: 'opaque:malformed', checkpoint: 7 },
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
      },
      {
        name: 'already resolved',
        selector: 'opaque:resolved',
        event: { id: 'opaque:resolved' },
        subject: ['--point', 'SELECT', '--ticket', 'AR-1'],
        resolved: true,
      },
    ];

    // A plain loop, not `it.each`'s `$name` interpolation: vitest truncates a
    // long interpolated value for display, which would make the title for
    // "owner-directed mode with a matching string ticket" unselectable by
    // `-t`. Building the title here keeps it whole.
    for (const testCase of negativeSelectorCases) {
      it(`refuses a ${testCase.name} selector without writing an outcome or state`, async () => {
        const p = await project({ updated: T1 });
        if (testCase.otherRun) {
          const otherRun = path.join(p.dir, 'other-declared-run');
          await mkdir(otherRun);
          detection(otherRun, { id: testCase.selector });
        } else if (testCase.event) {
          detection(p.runDir, testCase.event);
        }
        if (testCase.resolved) {
          journal.recordEvent({
            runDir: p.runDir,
            kind: 'revalidation-outcome',
            data: {
              detectionId: testCase.selector,
              ticket: 'AR-1',
              point: 'SELECT',
              actionChanged: false,
              actionRequired: false,
              resolvedAt: '2026-10-01T08:10:00.000Z',
            },
            now: '2026-10-01T08:10:00.000Z',
          });
        }
        const state = JSON.stringify({ sentinel: 'must not be rewritten' });
        await writeFile(path.join(p.runDir, 'state.json'), state);
        const before = await rawEvents(p.runDir);
        const result = await outcome(p, [
          ...testCase.subject,
          '--detection',
          ...(testCase.selector ? [testCase.selector] : []),
          '--action-changed',
          'false',
        ]);
        expect(result.code, `${testCase.name}: ${result.out}`).toBe(1);
        expect(await rawEvents(p.runDir), testCase.name).toEqual(before);
        expect(await readFile(path.join(p.runDir, 'state.json'), 'utf8'), testCase.name).toBe(
          state,
        );
      });
    }
  });

  it('refuses --detection outside outcome before a tracker checkpoint, without writing events or state', async () => {
    const p = await project({ updated: T1 });
    const statePath = path.join(p.runDir, 'state.json');
    const before = await rawEvents(p.runDir);

    const result = await node(
      revalidateScript,
      [
        '--point',
        'BEFORE_CLOSE',
        '--ticket',
        'AR-1',
        '--detection',
        A_ID,
        '--config',
        p.configPath,
      ],
      p.dir,
      p.env,
    );

    expect(result.code, result.out).toBe(1);
    expect(result.stderr).toMatch(/--detection[\s\S]*outcome|outcome[\s\S]*--detection/i);
    expect(await rawEvents(p.runDir)).toEqual(before);
    expect(existsSync(statePath)).toBe(false);
  });

  it('refuses a trailing selector without its operand, including after a valid selector, without falling back to the latest event', async () => {
    const cases: Array<[string, string[]]> = [
      [
        'a lone trailing selector',
        ['--point', 'SELECT', '--ticket', 'AR-1', '--action-changed', 'false', '--detection'],
      ],
      ['a duplicate trailing selector', [...selectedOutcome(A_ID), '--detection']],
    ];

    for (const [label, args] of cases) {
      const p = await project({ updated: T1 });
      detection(p.runDir, { id: A_ID }, DETECT_A);
      detection(
        p.runDir,
        { id: B_ID, result: 'CURRENT', changed: false, source: [], action: 'continue' },
        DETECT_B,
      );
      const state = latchedState(A_ID);
      await writeFile(path.join(p.runDir, 'state.json'), state);
      const before = await rawEvents(p.runDir);

      const result = await outcome(p, args);
      expect(result.code, `${label}: ${result.out}`).toBe(1);
      expect(await rawEvents(p.runDir), label).toEqual(before);
      expect(await readFile(path.join(p.runDir, 'state.json'), 'utf8'), label).toBe(state);
    }
  });

  it('answers and clears a point-only blocking observation that the shared reader already holds', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID, checkpoint: undefined });
    await writeFile(path.join(p.runDir, 'state.json'), latchedState(A_ID));
    const { unresolvedBlockingDetectionOf } = (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      unresolvedBlockingDetectionOf: (events: JournalRecord[]) => { detectionId: string } | null;
    };
    expect(
      unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
    ).toMatchObject({
      detectionId: A_ID,
    });

    const result = await outcome(p, selectedOutcome(A_ID));
    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome')[0]!.data).toMatchObject({
      detectionId: A_ID,
      answers: 1,
    });
    expect(
      JSON.parse(await readFile(path.join(p.runDir, 'state.json'), 'utf8')),
    ).not.toHaveProperty('revalidationHold');
  });

  it('refuses ticketed selectors whose literal CLI subject only string-coerces a reader-ineligible observation', async () => {
    type InvalidTicketSubject = null | number | boolean | readonly string[];
    const cases: ReadonlyArray<{
      name: string;
      eventTicket: InvalidTicketSubject;
      cliTicket: string;
    }> = [
      { name: 'null', eventTicket: null, cliTicket: 'null' },
      { name: 'number', eventTicket: 123, cliTicket: '123' },
      { name: 'boolean', eventTicket: true, cliTicket: 'true' },
      { name: 'array', eventTicket: ['DEMO-1'], cliTicket: 'DEMO-1' },
    ];
    const { unresolvedBlockingDetectionOf } = (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      unresolvedBlockingDetectionOf: (events: JournalRecord[]) => { detectionId: string } | null;
    };

    for (const testCase of cases) {
      const p = await project({ updated: T1 });
      detection(p.runDir, { id: A_ID, ticket: testCase.eventTicket });
      const state = JSON.stringify({ sentinel: 'must not be rewritten' });
      await writeFile(path.join(p.runDir, 'state.json'), state);
      const before = await rawEvents(p.runDir);
      expect(
        unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
      ).toBeNull();

      const result = await outcome(p, [
        '--point',
        'SELECT',
        '--ticket',
        testCase.cliTicket,
        '--detection',
        A_ID,
        '--action-changed',
        'false',
      ]);
      expect(result.code, `${testCase.name}: ${result.out}`).toBe(1);
      expect(await rawEvents(p.runDir), testCase.name).toEqual(before);
      expect(await readFile(path.join(p.runDir, 'state.json'), 'utf8'), testCase.name).toBe(state);
    }
  });

  it('refuses a selected blocking detection one hour in the future before changing its journal or latch', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID }, new Date(Date.now() + 60 * 60 * 1000).toISOString());
    const state = latchedState(A_ID);
    const journalPath = path.join(p.runDir, 'events.jsonl');
    const statePath = path.join(p.runDir, 'state.json');
    await writeFile(statePath, state);
    const journalBytes = await readFile(journalPath, 'utf8');
    const { unresolvedBlockingDetectionOf } = (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      unresolvedBlockingDetectionOf: (events: JournalRecord[]) => { detectionId: string } | null;
    };

    expect(
      unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
    ).toMatchObject({ detectionId: A_ID });

    const result = await outcome(p, selectedOutcome(A_ID));

    expect(result.code, result.out).toBe(1);
    expect(await readFile(journalPath, 'utf8')).toBe(journalBytes);
    expect(await readFile(statePath, 'utf8')).toBe(state);
    expect(
      unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
    ).toMatchObject({ detectionId: A_ID });
  });

  it('refuses a selected blocking detection with an invalid timestamp before changing its journal or latch', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID }, 'not-an-ISO-timestamp');
    const state = latchedState(A_ID);
    const journalPath = path.join(p.runDir, 'events.jsonl');
    const statePath = path.join(p.runDir, 'state.json');
    await writeFile(statePath, state);
    const journalBytes = await readFile(journalPath, 'utf8');
    const { unresolvedBlockingDetectionOf } = (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      unresolvedBlockingDetectionOf: (events: JournalRecord[]) => { detectionId: string } | null;
    };

    expect(
      unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
    ).toMatchObject({ detectionId: A_ID });

    const result = await outcome(p, selectedOutcome(A_ID));

    expect(result.code, result.out).toBe(1);
    expect(await readFile(journalPath, 'utf8')).toBe(journalBytes);
    expect(await readFile(statePath, 'utf8')).toBe(state);
    expect(
      unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events),
    ).toMatchObject({ detectionId: A_ID });
  });

  it('answers a selected blocking detection with a past timestamp and releases its matching latch', async () => {
    const p = await project({ updated: T1 });
    detection(p.runDir, { id: A_ID }, '2000-01-01T00:00:00.000Z');
    await writeFile(path.join(p.runDir, 'state.json'), latchedState(A_ID));
    const { unresolvedBlockingDetectionOf } = (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      unresolvedBlockingDetectionOf: (events: JournalRecord[]) => { detectionId: string } | null;
    };

    const result = await outcome(p, selectedOutcome(A_ID));

    expect(result.code, result.out).toBe(0);
    expect(eventsOf(p.runDir, 'revalidation-outcome')).toHaveLength(1);
    expect(
      JSON.parse(await readFile(path.join(p.runDir, 'state.json'), 'utf8')),
    ).not.toHaveProperty('revalidationHold');
    expect(unresolvedBlockingDetectionOf(journal.readRun({ runDir: p.runDir }).events)).toBeNull();
  });
});

describe('C. `revalidation-report.mjs --since` counts catches that altered the action', () => {
  const SINCE = '2026-08-20T00:00:00.000Z';
  const BEFORE = '2026-08-01T12:00:00.000Z';
  const AFTER = '2026-08-21T12:00:00.000Z';

  const revalidation = (
    point: Point,
    changed: boolean | null,
    source: string[] = changed ? ['task:updatedAt'] : [],
  ) => ({
    ticket: 'AR-1',
    point,
    changed,
    source,
    action: changed === true ? 'hold' : changed === null ? 'unverifiable' : 'continue',
    task: { from: T1, to: changed ? T2 : T1 },
  });

  interface PointCounts {
    opportunities: number;
    catches: number;
    unverifiable: number;
    actionChanged: number;
    falseHolds: number;
    unresolved: number;
  }
  interface Report {
    since: string;
    points: Record<Point, PointCounts>;
    noise: Record<string, number>;
    totals: PointCounts;
    runs: { read: number; skipped: Array<{ run: string; why: string }> };
  }

  /**
   * Three runs: `run-a` entirely before `since`; `run-b` after it, carrying every
   * outcome the report distinguishes; `run-c` a hand-written journal with a gap
   * in its seq, which readRun refuses.
   */
  const runsFixture = async (): Promise<string> => {
    const runs = await mkdtemp(path.join(tmpdir(), 'runs-'));
    const runA = path.join(runs, 'run-a');
    const runB = path.join(runs, 'run-b');
    const runC = path.join(runs, 'run-c');
    await mkdir(runA);
    await mkdir(runB);
    await mkdir(runC);

    // run-a: before since. A hold answered true — must not count. And an
    // outcome whose `answers` collides with run-b's unanswered hold's seq — an
    // outcome only answers within its own run.
    journal.recordEvent({
      runDir: runA,
      kind: 'revalidation',
      data: revalidation('SELECT', true),
      now: BEFORE,
    });
    journal.recordEvent({
      runDir: runA,
      kind: 'revalidation-outcome',
      data: { ticket: 'AR-1', point: 'SELECT', actionChanged: true, note: null, answers: 1 },
      now: BEFORE,
    });
    journal.recordEvent({
      runDir: runA,
      kind: 'revalidation-outcome',
      data: { ticket: 'AR-1', point: 'SELECT', actionChanged: true, note: null, answers: 6 },
      now: BEFORE,
    });

    // run-b: after since (its first event exactly AT since — inclusive).
    journal.recordDecision({
      runDir: runB,
      gate: 'item-selection',
      verdict: 'selected',
      now: SINCE,
    }); // seq 1
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation',
      data: revalidation('SELECT', false),
      now: SINCE,
    }); // seq 2
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation',
      data: revalidation('SELECT', false),
      now: AFTER,
    }); // seq 3
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation',
      data: revalidation('BEFORE_PR', true),
      now: AFTER,
    }); // seq 4
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation-outcome',
      data: {
        ticket: 'AR-1',
        point: 'BEFORE_PR',
        actionChanged: false,
        note: 'own comment',
        answers: 4,
      },
      now: AFTER,
    }); // seq 5
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation',
      data: revalidation('SELECT', true),
      now: AFTER,
    }); // seq 6 — unanswered
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation',
      data: revalidation('BEFORE_CLOSE', true, ['task:state']),
      now: AFTER,
    }); // seq 7
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation-outcome',
      data: {
        ticket: 'AR-1',
        point: 'BEFORE_CLOSE',
        actionChanged: true,
        note: 'someone closed it',
        answers: 7,
      },
      now: AFTER,
    }); // seq 8
    journal.recordEvent({
      runDir: runB,
      kind: 'revalidation',
      data: revalidation('SELECT', null),
      now: AFTER,
    }); // seq 9

    // run-c: seq 1 then 3 — a gap readRun refuses.
    await writeFile(
      path.join(runC, 'events.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          at: AFTER,
          kind: 'revalidation',
          data: revalidation('SELECT', true),
        }),
        JSON.stringify({
          seq: 3,
          at: AFTER,
          kind: 'revalidation',
          data: revalidation('SELECT', true),
        }),
      ].join('\n') + '\n',
    );
    return runs;
  };

  const report = (args: string[], cwd = repoRoot) =>
    node(reportScript, args, cwd, withoutGitLocation());

  const reportJson = async (runs: string): Promise<{ code: number; out: string; data: Report }> => {
    const result = await report(['--since', SINCE, '--runs', runs, '--json']);
    expect(result.stdout, result.out).not.toBe('');
    return { code: result.code, out: result.out, data: JSON.parse(result.stdout) as Report };
  };

  it('counts per point: opportunities, catches, unverifiable, actionChanged, falseHolds, unresolved', async () => {
    const runs = await runsFixture();
    const { code, out, data } = await reportJson(runs);
    expect(code, out).toBe(0);
    expect(data.points.SELECT).toEqual({
      opportunities: 4,
      catches: 1,
      unverifiable: 1,
      actionChanged: 0,
      falseHolds: 0,
      unresolved: 1,
    });
    expect(data.points.BEFORE_PR).toEqual({
      opportunities: 1,
      catches: 1,
      unverifiable: 0,
      actionChanged: 0,
      falseHolds: 1,
      unresolved: 0,
    });
    expect(data.points.BEFORE_CLOSE).toEqual({
      opportunities: 1,
      catches: 1,
      unverifiable: 0,
      actionChanged: 1,
      falseHolds: 0,
      unresolved: 0,
    });
  });

  it('sums the three points into totals', async () => {
    const runs = await runsFixture();
    const { data } = await reportJson(runs);
    expect(data.totals).toEqual({
      opportunities: 6,
      catches: 3,
      unverifiable: 1,
      actionChanged: 1,
      falseHolds: 1,
      unresolved: 1,
    });
  });

  it('names the sources of the false holds as noise', async () => {
    const runs = await runsFixture();
    const { data } = await reportJson(runs);
    expect(data.noise).toEqual({ 'task:updatedAt': 1 });
  });

  it('reports a run it could not read under skipped, with why, and never drops it silently', async () => {
    const runs = await runsFixture();
    const { data } = await reportJson(runs);
    expect(data.runs.read).toBe(2);
    expect(data.runs.skipped).toHaveLength(1);
    expect(data.runs.skipped[0]!.run).toBe('run-c');
    expect(data.runs.skipped[0]!.why).toMatch(/seq|sequence/i);
  });

  it('text mode prints one line per point and a totals line', async () => {
    const runs = await runsFixture();
    const result = await report(['--since', SINCE, '--runs', runs]);
    expect(result.code, result.out).toBe(0);
    for (const point of POINTS) {
      expect(result.stdout).toMatch(new RegExp(`^${point}\\b`, 'm'));
    }
    expect(result.stdout).toMatch(/^totals?\b/im);
    expect(result.stdout).toMatch(/run-c/);
  });

  it('a since that no run reaches reports zero everywhere, and still counts the runs it read', async () => {
    const runs = await runsFixture();
    const result = await report(['--since', '2027-01-01T00:00:00.000Z', '--runs', runs, '--json']);
    expect(result.code, result.out).toBe(0);
    const data = JSON.parse(result.stdout) as Report;
    expect(data.totals.opportunities).toBe(0);
    expect(data.runs.read).toBe(2);
  });

  it.each([['not-a-date'], ['2026-13-45']])(
    'refuses an unparsable --since %j: exit 1',
    async (since) => {
      const runs = await runsFixture();
      const result = await report(['--since', since, '--runs', runs, '--json']);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim()).not.toBe('');
    },
  );

  it('refuses without --since: exit 1', async () => {
    const runs = await runsFixture();
    const result = await report(['--runs', runs, '--json']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
  });
});

describe('D. the loop skill points at the outcome command and the report', () => {
  const section = (text: string, from: string, to: string): string => {
    const start = text.indexOf(from);
    const end = text.indexOf(to, start);
    expect(start, `heading ${from}`).toBeGreaterThan(-1);
    return end === -1 ? text.slice(start) : text.slice(start, end);
  };

  it('§2 carries the outcome command instead of the recordEvent snippet', async () => {
    const s2 = section(await read(loopSkill), '## 2.', '## 3.');
    expect(s2).toContain('node .claude/scripts/revalidate.mjs outcome --point');
    expect(s2).not.toMatch(/--input-type=module[^`]*revalidation-outcome/);
  });

  it('§2 states the rule that no-change is always recorded', async () => {
    const s2 = section(await read(loopSkill), '## 2.', '## 3.');
    expect(s2).toMatch(/no-change[^\n]*always recorded|always recorded[^\n]*no-change/i);
  });

  it('§9 Closing points at the same command with BEFORE_CLOSE', async () => {
    const s9 = section(await read(loopSkill), '## 9.', '\n## 10.');
    expect(s9).toMatch(/revalidate\.mjs outcome --point BEFORE_CLOSE/);
  });

  it('pr-ship step 1 records the outcome of a BEFORE_PR hold with the same command', async () => {
    const skill = await read(path.join(universal, '.claude', 'skills', 'pr-ship', 'SKILL.md'));
    expect(skill).toMatch(/revalidate\.mjs outcome --point BEFORE_PR/);
  });

  it('the README or the loop skill names revalidation-report.mjs --since', async () => {
    const readme = existsSync(path.join(repoRoot, 'README.md'))
      ? await read(repoRoot, 'README.md')
      : '';
    const skill = await read(loopSkill);
    expect(`${readme}\n${skill}`).toMatch(/revalidation-report\.mjs --since/);
  });
});

// RP-300 part A — round 2. Round 1's block E pinned "proceeds ONCE, never a
// second re-read" for a repeated identical detection — code-reviewer AND
// prose-reviewer HOLD it on PR #354: that claims mechanism behaviour the
// frozen code does not have. `typedResolutionOf`
// (`lib/revalidation-evidence.mjs`, frozen) matches an outcome to a
// detection only when `resolvedAt >= detectionAt` — so an EARLIER outcome,
// even one recorded against the identical detection id, never resolves a
// LATER re-entry's detection event, because that later detection's own `at`
// postdates the earlier outcome's `resolvedAt`. The mechanism test right
// below this comment characterises that, driving the real, frozen module
// directly. The journal evidence behind this ticket (`journal/2026-09.md`,
// two same-day queue items) showed detection ids that repeat exactly across
// consecutive re-entries with the base unmoved, and ids that change the
// moment the shared base advances — both consistent with this mechanism,
// neither implying the mechanism itself skips a re-read.
describe('D2. lib/revalidation-evidence.mjs — typedResolutionOf matches an outcome to a detection by id, only when resolvedAt >= detectionAt (frozen mechanism, RP-300)', () => {
  const evidenceModule = async () =>
    (await import(
      pathToFileURL(path.join(scriptsDir, 'lib', 'revalidation-evidence.mjs')).href
    )) as {
      typedResolutionOf: (
        resolutions: Map<string, Array<{ resolvedAt: number; data: unknown }>>,
        event: { at: string; data?: { id?: string } },
      ) => unknown;
      typedResolutionsOf: (
        events: Array<{ kind: string; at: string; data?: Record<string, unknown> }>,
      ) => Map<string, Array<{ resolvedAt: number; data: unknown }>>;
    };

  const DETECT_1 = '2026-09-29T09:47:04.867Z';
  const RESOLVE_1 = '2026-09-29T09:50:00.000Z';
  const DETECT_2 = '2026-09-29T12:00:51.126Z'; // a LATER re-entry, same id
  const RESOLVE_2 = '2026-09-29T12:02:42.492Z';

  const detection = (id: string, at: string) => ({
    kind: 'revalidation',
    at,
    data: { id, ticket: 'RP-1', point: 'BEFORE_PR', result: 'CHANGED', changed: true },
  });
  const outcome = (detectionId: string, resolvedAt: string, actionChanged: boolean) => ({
    kind: 'revalidation-outcome',
    at: resolvedAt,
    data: { detectionId, actionChanged, resolvedAt, ticket: 'RP-1', point: 'BEFORE_PR' },
  });

  it('typedResolutionOf does not resolve a later repeat of the same detection id — each repeat needs its own outcome (resolvedAt >= detectionAt)', async () => {
    const { typedResolutionOf, typedResolutionsOf } = await evidenceModule();
    const SAME_ID = 'detect-shared-id';

    // Only the FIRST outcome exists so far.
    const resolutions = typedResolutionsOf([outcome(SAME_ID, RESOLVE_1, false)]);

    // The first detection, answered by that outcome: resolvedAt (RESOLVE_1)
    // is at/after detectionAt (DETECT_1) — a real match.
    expect(typedResolutionOf(resolutions, detection(SAME_ID, DETECT_1))).toMatchObject({
      detectionId: SAME_ID,
      actionChanged: false,
    });

    // A LATER re-entry that happens to carry the IDENTICAL id string
    // (DETECT_2, after RESOLVE_1): the existing outcome's resolvedAt
    // (RESOLVE_1) is BEFORE this detection's own `at` (DETECT_2), so it is
    // NOT a match — the earlier outcome does not silently carry forward.
    expect(typedResolutionOf(resolutions, detection(SAME_ID, DETECT_2))).toBeNull();

    // Only once this repeat gets its OWN outcome (RESOLVE_2, after DETECT_2)
    // does it resolve — proving the rule: every repeat needs its own
    // `revalidate.mjs outcome`, never a reuse of an earlier one, however
    // identical the id.
    const resolutionsAfterSecondOutcome = typedResolutionsOf([
      outcome(SAME_ID, RESOLVE_1, false),
      outcome(SAME_ID, RESOLVE_2, false),
    ]);
    expect(
      typedResolutionOf(resolutionsAfterSecondOutcome, detection(SAME_ID, DETECT_2)),
    ).toMatchObject({ detectionId: SAME_ID, actionChanged: false, resolvedAt: RESOLVE_2 });
  });
});

describe('E. pr-ship step 1 — a repeated identical revalidation hold still gets its own typed outcome (RP-300 round 2)', () => {
  const section = (text: string, from: string, to: string): string => {
    const start = text.indexOf(from);
    const end = text.indexOf(to, start);
    expect(start, `anchor ${JSON.stringify(from)} not found in pr-ship/SKILL.md`).toBeGreaterThan(
      -1,
    );
    expect(end, `anchor ${JSON.stringify(to)} not found in pr-ship/SKILL.md`).toBeGreaterThan(
      start,
    );
    return text.slice(start, end);
  };

  const holdSection = async (): Promise<string> => {
    const skill = await read(path.join(universal, '.claude', 'skills', 'pr-ship', 'SKILL.md'));
    return section(
      skill,
      'Exit 2 here is a HOLD',
      "generator's `test/template/revalidate.test.ts`",
    );
  };

  it('gives the procedural instruction: same id+sources already answered actionChanged=false still records its OWN outcome citing the earlier one', async () => {
    const text = await holdSection();
    expect(text).toMatch(/same id[\s\S]{0,60}sources?/i);
    expect(text).toMatch(
      /already answered[\s\S]{0,40}actionChanged[\s\S]{0,10}false|actionChanged[\s\S]{0,40}false[\s\S]{0,80}already answered/i,
    );
    expect(text).toMatch(/record(?:s|ing)? (?:its|your) own[\s\S]{0,120}--action-changed false/i);
    expect(text).toMatch(/citing the earlier outcome/i);
  });

  it('says a new id or source is still a fresh HOLD with a full re-read — the shortcut is only in what the re-read has to do, never whether it happens', async () => {
    const text = await holdSection();
    expect(text).toMatch(/new id or source|new (?:detection )?id[\s\S]{0,60}new source/i);
    expect(text).toMatch(/fresh HOLD/i);
    expect(text).toMatch(/full re-read/i);
  });

  it('points the mechanism claim at the test that proves it, not at unbacked prose', async () => {
    const text = await holdSection();
    expect(text).toMatch(/test\/template\/revalidation-evidence\.test\.ts/);
    expect(text).toMatch(/absent in a generated rig/i);
    expect(text).toMatch(
      /typedResolutionOf does not resolve a later repeat of the same detection id/i,
    );
  });
});

describe('the report finds the runs where the loop declared them', () => {
  const SINCE = '2026-08-20T00:00:00.000Z';
  const AFTER = '2026-08-21T12:00:00.000Z';
  const git = async (args: string[], cwd: string): Promise<void> => {
    const result = await run('git', args, cwd, withoutGitLocation());
    if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  };

  it("reads the main checkout's runs by default, even from a linked worktree", async () => {
    // A rig with the scripts installed, one run recorded in ITS .claude/runs, and
    // a linked worktree that carries no runs at all — the report run from the
    // worktree must still read the run, or a session in a worktree would report
    // a rig with no revalidations.
    const root = await mkdtemp(path.join(tmpdir(), 'report-main-'));
    const main = path.join(root, 'main');
    await mkdir(path.join(main, '.claude'), { recursive: true });
    await cp(scriptsDir, path.join(main, '.claude', 'scripts'), { recursive: true });
    await git(['init', '-q', '-b', 'master'], main);
    // The scripts are committed so the linked worktree carries them; the run
    // directory is created AFTER the commit so only the main checkout has it.
    await git(['add', '-A'], main);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], main);
    const runDir = path.join(main, '.claude', 'runs', 'run-x');
    await mkdir(runDir, { recursive: true });
    journal.recordEvent({
      runDir,
      kind: 'revalidation',
      data: {
        ticket: 'AR-1',
        point: 'SELECT',
        changed: false,
        source: [],
        action: 'continue',
        task: { from: T1, to: T1 },
      },
      now: AFTER,
    });
    const worktree = path.join(root, 'wt');
    await git(['worktree', 'add', '-q', worktree, '-b', 'wt'], main);
    expect(existsSync(path.join(worktree, '.claude', 'runs'))).toBe(false);
    const script = path.join(worktree, '.claude', 'scripts', 'revalidation-report.mjs');
    const result = await node(script, ['--since', SINCE, '--json'], worktree, withoutGitLocation());
    expect(result.code, result.out).toBe(0);
    const data = JSON.parse(result.stdout) as {
      runs: { read: number };
      totals: { opportunities: number };
    };
    expect(data.runs.read).toBe(1);
    expect(data.totals.opportunities).toBe(1);
  });
});

// Test-support seam for RP-650's child-Vitest ownership regression. These are
// existing suite entry points; exporting them does not alter the suite's setup.
export { fixtureStage, gitClone, run };
