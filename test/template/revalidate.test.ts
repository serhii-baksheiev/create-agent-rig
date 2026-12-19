import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aroundEach, describe, expect, it } from 'vitest';

// AR-134 [RX2] Revalidate BEFORE_PR. The SELECT check (AR-133) asks whether the
// ticket moved between take-up and the next selection. This one runs at the
// other end of the task, just before `pr-ship`, and asks two questions the
// branch itself cannot answer: did the ticket change since take-up, and did the
// default branch move under a file this task depends on — a file the branch
// edits, or one a `check-premises` verdict cited as load-bearing. Either one is
// a premise that rotted while the work was in flight; an unrelated file moving
// on main is not, and must not hold the PR.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const skillsDir = path.join(universal, '.claude', 'skills');
const revalidateScript = path.join(scriptsDir, 'revalidate.mjs');
const loadScript = (file: string) => import(pathToFileURL(path.join(scriptsDir, file)).href);
const loadQueue = (file: string) =>
  import(pathToFileURL(path.join(scriptsDir, 'queue', file)).href);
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

interface DecisionRecord {
  gate: string;
  verdict: string;
  blockers?: Array<{ file: string; rule: string; note: string }>;
}
interface EventRecord {
  kind: string;
  data: Record<string, unknown> | null;
}
const journal = (await loadScript('run-journal.mjs')) as {
  recordDecision: (input: {
    runDir: string;
    gate: string;
    verdict: string;
    blockers?: Array<{ file: string; rule: string; note: string }>;
    now: string;
  }) => unknown;
  readRun: (input: { runDir: string }) => {
    decisions: DecisionRecord[];
    events: EventRecord[];
    ended: boolean;
  };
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

interface Result {
  ticket: string;
  point: 'BEFORE_PR';
  changed: boolean | null;
  source: string[];
  action: 'hold' | 'continue' | 'unverifiable';
  task: { changed: boolean | null; from: string | null; to: string | null };
  main: { base: string; mergeBase: string; cited: string[]; changed: string[] };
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

/** `git merge-base --is-ancestor`, as a boolean — never throws on "no". */
const isAncestor = async (ancestor: string, descendant: string, cwd: string): Promise<boolean> =>
  (
    await run(
      'git',
      [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        'merge-base',
        '--is-ancestor',
        ancestor,
        descendant,
      ],
      cwd,
      withoutGitLocation(),
    )
  ).code === 0;

/**
 * The seven git spawns (init, clone, add, commit, push, checkout, commit)
 * that build an `origin.git` + feature-branch `clone` are identical on every
 * call — no case parameterises them — so RP-426 builds that tree ONCE per
 * file, lazily, on the first case that needs it, rather than once per case.
 * Each case still gets its own fully independent repository: `gitFixture`
 * below copies this template into a fresh `mkdtemp` and repoints the clone's
 * `origin` remote, so no case can observe another's writes. Never written to
 * directly — only copied from — and cleaned up the same way every other
 * tmpdir in this file is: not at all; the OS reclaims it.
 */
let gitTemplateRoot: Promise<string> | null = null;

const buildGitTemplate = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'revalidate-git-template-'));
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
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await writeFile(path.join(clone, name), `${name} v1\n`);
  }
  await git(['add', '-A'], clone);
  await git(['commit', '-q', '-m', 'seed'], clone);
  await git(['push', '-q', '-u', 'origin', 'master'], clone);
  await git(['checkout', '-q', '-b', 'feat/ar-1'], clone);
  await writeFile(path.join(clone, 'a.txt'), 'a.txt on the branch\n');
  await git(['commit', '-q', '-a', '-m', 'branch touches a.txt'], clone);
  return root;
};

/**
 * A bare `origin` and a working clone on a feature branch that edits `a.txt`.
 * `moveMain` lands a commit on master through a SECOND clone and fetches it into
 * the working clone, so `origin/master` moves without the branch doing anything.
 */
const gitFixture = async (): Promise<{
  clone: string;
  moveMain: (files: string[], options?: { fetch?: boolean }) => Promise<void>;
}> =>
  fixtureStage(async () => {
    if (!gitTemplateRoot) gitTemplateRoot = buildGitTemplate();
    const template = await gitTemplateRoot;
    const root = await mkdtemp(path.join(tmpdir(), 'revalidate-git-'));
    await cp(template, root, { recursive: true });
    const origin = path.join(root, 'origin.git');
    const clone = path.join(root, 'clone');
    const other = path.join(root, 'other');
    // The copy's `origin.git` sits at a NEW absolute path; the clone's remote
    // still names the template's own `origin.git` until this repoints it.
    await git(['remote', 'set-url', 'origin', origin], clone);

    const moveMain = async (files: string[], { fetch = true } = {}): Promise<void> => {
      if (!existsSync(other)) await git(['clone', '-q', origin, other], root);
      await git(['pull', '-q', 'origin', 'master'], other);
      for (const name of files) {
        await writeFile(path.join(other, name), `${name} moved on main ${Date.now()}\n`);
      }
      await git(['add', '-A'], other);
      await git(['commit', '-q', '-m', `main touches ${files.join(',')}`], other);
      await git(['push', '-q', 'origin', 'HEAD:master'], other);
      // `fetch: false` leaves the clone's origin/master where it was — the stale
      // ref the script's header names as its limit.
      if (fetch) await git(['fetch', '-q', 'origin'], clone);
    };
    return { clone, moveMain };
  });

/** An issue in the shape the Jira REST search returns — IN PROGRESS by default,
 *  because that is the state a ticket is in at BEFORE_PR. */
const jiraIssue = (over: Record<string, unknown> = {}) => ({
  key: 'AR-1',
  fields: {
    summary: 'add a route',
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    labels: ['in-progress'],
    priority: null,
    created: '2026-07-01T00:00:00.000+0000',
    issuelinks: [],
    ...over,
  },
});

const trackClaimBaseline = async (
  root: string,
  issue: Record<string, unknown>,
  targetRef: string | null,
) => {
  const jira = (await loadQueue('jira.mjs')) as {
    find: (id: string, options: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  };
  const claims = (await loadScript('lib/claim-records.mjs')) as {
    revalidateClaim: (input: Record<string, unknown>) => { result: string };
    recordClaimTransition: (input: Record<string, unknown>) => { claimedState: string } | null;
    targetShaOf: (projectRoot: string, ref?: string | null) => string | null;
  };
  const selectedIssue = {
    ...issue,
    fields: {
      ...((issue.fields ?? {}) as Record<string, unknown>),
      status: { name: 'To Do', statusCategory: { key: 'new' } },
    },
  };
  const ticket = await jira.find('AR-1', { project: 'AR', issues: [selectedIssue] });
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
  await git(['add', '.rig/claims/AR-1.json'], root);
  await git(['commit', '-q', '-m', 'track claim baseline'], root);
};

interface Project {
  clone: string;
  configPath: string;
  runDir: string;
  env: NodeJS.ProcessEnv;
  moveMain: (files: string[], options?: { fetch?: boolean }) => Promise<void>;
  /** `null` means the issue carries NO `updated` field at all. */
  setUpdated: (updated: string | null) => Promise<void>;
}

const project = async ({
  updated = T1,
  snapshot = T1,
}: { updated?: string | null; snapshot?: string | null } = {}): Promise<Project> => {
  return fixtureStage(async () => {
    const { clone, moveMain } = await gitFixture();
    await mkdir(path.join(clone, '.claude'), { recursive: true });
    const configPath = path.join(clone, '.claude', 'queue.json');
    const issueFor = (value: string | null) => jiraIssue(value === null ? {} : { updated: value });
    const setUpdated = (value: string | null) =>
      writeFile(
        configPath,
        JSON.stringify({
          adapter: 'jira',
          options: {
            project: 'AR',
            // `null` is the sentinel for an absent field: a parameter default
            // swallows `undefined`, so it could never mean "no marker" here.
            issues: [issueFor(value)],
          },
        }),
      );
    await setUpdated(updated);
    await trackClaimBaseline(clone, issueFor(updated), 'origin/master');
    const runDir = await mkdtemp(path.join(tmpdir(), 'run-'));
    if (snapshot !== null) {
      await writeFile(
        path.join(runDir, 'state.json'),
        JSON.stringify({ takeUps: { 'AR-1': snapshot } }),
      );
    }
    return {
      clone,
      configPath,
      runDir,
      env: { ...withoutGitLocation(), RIG_RUN_DIR: runDir },
      moveMain,
      setUpdated,
    };
  });
};

const revalidate = (p: Pick<Project, 'clone' | 'configPath' | 'env'>, extra: string[] = []) =>
  run(
    process.execPath,
    [
      revalidateScript,
      '--point',
      'BEFORE_PR',
      '--ticket',
      'AR-1',
      '--base',
      'origin/master',
      '--config',
      p.configPath,
      ...extra,
    ],
    p.clone,
    p.env,
  );

const revalidateJson = async (
  p: Pick<Project, 'clone' | 'configPath' | 'env'>,
): Promise<{ code: number; result: Result; out: string }> => {
  const { code, stdout, out } = await revalidate(p, ['--json']);
  expect(stdout, out).not.toBe('');
  return { code, result: JSON.parse(stdout) as Result, out };
};

const revalidationEvents = (runDir: string): EventRecord[] =>
  journal.readRun({ runDir }).events.filter((record) => record.kind === 'revalidation');

describe('the git fixture itself', () => {
  it('resolves origin/master, and moves it when main moves', async () => {
    const { clone, moveMain } = await gitFixture();
    const before = await git(['rev-parse', 'origin/master'], clone);
    expect(before).toMatch(/^[0-9a-f]{40}$/);
    await moveMain(['b.txt']);
    const after = await git(['rev-parse', 'origin/master'], clone);
    expect(after).not.toBe(before);
    expect(await git(['diff', '--name-only', 'origin/master...HEAD'], clone)).toBe('a.txt');
  });

  it('uses an advanced origin/master when origin/HEAD is absent and local master is stale', async () => {
    const { clone, moveMain } = await gitFixture();
    const localMaster = await git(['rev-parse', 'master'], clone);
    await moveMain(['b.txt']);
    const remoteMaster = await git(['rev-parse', 'origin/master'], clone);
    expect(remoteMaster).not.toBe(localMaster);
    await git(['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'], clone);

    const claims = (await loadScript('lib/claim-records.mjs')) as {
      targetShaOf: (projectRoot: string, ref?: string | null) => string | null;
    };

    expect(claims.targetShaOf(clone, 'origin/HEAD')).toBeNull();
    expect(claims.targetShaOf(clone)).toBe(remoteMaster);
  });

  it('keeps origin HEAD precedence and rejects ambiguous or tag-shadowed remote targets', async () => {
    const { clone } = await gitFixture();
    const localMaster = await git(['rev-parse', 'master'], clone);
    const featureHead = await git(['rev-parse', 'HEAD'], clone);
    expect(featureHead).not.toBe(localMaster);

    const claims = (await loadScript('lib/claim-records.mjs')) as {
      targetShaOf: (projectRoot: string, ref?: string | null) => string | null;
    };

    await git(['branch', 'main', featureHead], clone);
    await git(['push', '-q', 'origin', 'main:main'], clone);
    await git(['fetch', '-q', 'origin'], clone);
    const remoteMain = await git(['rev-parse', 'origin/main'], clone);
    expect(remoteMain).toBe(featureHead);
    expect(remoteMain).not.toBe(localMaster);
    await git(['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'], clone);
    const fetchedRemoteHead = await run(
      'git',
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      clone,
      withoutGitLocation(),
    );
    expect(fetchedRemoteHead.code, fetchedRemoteHead.out).toBe(1);

    expect(claims.targetShaOf(clone)).toBeNull();

    await git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], clone);
    await git(['tag', '-f', 'origin/HEAD', localMaster], clone);
    expect(claims.targetShaOf(clone)).toBe(remoteMain);
    expect(claims.targetShaOf(clone, 'origin/HEAD')).toBe(remoteMain);
    await git(['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'], clone);
    expect(await git(['rev-parse', '--verify', 'refs/remotes/origin/main'], clone)).toBe(
      remoteMain,
    );
    expect(await git(['rev-parse', '--verify', 'refs/remotes/origin/master'], clone)).toBe(
      localMaster,
    );
    expect(claims.targetShaOf(clone, 'origin/HEAD')).toBeNull();
    expect(claims.targetShaOf(clone)).toBeNull();
  });

  it('rejects shadowed explicit remote refs before falling back to the local master', async () => {
    const { clone } = await gitFixture();
    const localMaster = await git(['rev-parse', 'master'], clone);
    const featureHead = await git(['rev-parse', 'HEAD'], clone);
    expect(featureHead).not.toBe(localMaster);

    const claims = (await loadScript('lib/claim-records.mjs')) as {
      targetShaOf: (projectRoot: string, ref?: string | null) => string | null;
    };

    await git(['branch', 'main', featureHead], clone);
    await git(['push', '-q', 'origin', 'main:main'], clone);
    await git(['fetch', '-q', 'origin'], clone);
    const remoteMain = await git(['rev-parse', 'origin/main'], clone);
    expect(remoteMain).toBe(featureHead);
    expect(remoteMain).not.toBe(localMaster);
    await git(['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'], clone);

    await git(['update-ref', '-d', 'refs/remotes/origin/master'], clone);
    await git(['tag', '-f', 'origin/master', localMaster], clone);
    expect(await git(['rev-parse', 'origin/master'], clone)).toBe(localMaster);
    expect(claims.targetShaOf(clone, 'origin/master')).toBeNull();
    expect(claims.targetShaOf(clone, 'origin/main')).toBe(remoteMain);
    expect(claims.targetShaOf(clone)).toBe(remoteMain);

    await git(['update-ref', '-d', 'refs/remotes/origin/main'], clone);
    expect(claims.targetShaOf(clone, 'origin/main')).toBeNull();
    expect(claims.targetShaOf(clone)).toBeNull();

    await git(['remote', 'remove', 'origin'], clone);
    expect(claims.targetShaOf(clone)).toBe(localMaster);
  });

  it('keeps queue selection unverifiable until a unique target exists, then claims from the local target', async () => {
    const { clone } = await gitFixture();
    const localMaster = await git(['rev-parse', 'master'], clone);
    const featureHead = await git(['rev-parse', 'HEAD'], clone);
    expect(featureHead).not.toBe(localMaster);
    await git(['remote', 'remove', 'origin'], clone);

    await mkdir(path.join(clone, '.claude'), { recursive: true });
    await cp(scriptsDir, path.join(clone, '.claude', 'scripts'), { recursive: true });
    await writeFile(
      path.join(clone, 'PLAN.md'),
      '# Queue\n\n## Agent queue\n\n- select this item\n',
    );
    await writeFile(
      path.join(clone, '.claude', 'queue.json'),
      JSON.stringify({ adapter: 'plan-md' }),
    );
    const queueCli = path.join(clone, '.claude', 'scripts', 'queue', 'index.mjs');
    const queueEnv = { ...withoutGitLocation(), RIG_RUN_DIR: '' };
    const select = () => run(process.execPath, [queueCli, 'next', '--json'], clone, queueEnv);
    const claimPath = path.join(clone, '.rig', 'claims', '1.json');

    await git(['remote', 'add', 'origin', path.join(clone, 'origin.git')], clone);
    const missingRemoteTarget = await select();
    expect(missingRemoteTarget.code, missingRemoteTarget.out).toBe(2);
    expect(JSON.parse(missingRemoteTarget.out)).toMatchObject({
      revalidation: { result: 'UNVERIFIABLE', action: 'unverifiable' },
    });
    expect(existsSync(claimPath)).toBe(false);

    await git(['update-ref', 'refs/remotes/origin/master', featureHead], clone);
    await git(['update-ref', 'refs/remotes/origin/main', localMaster], clone);
    const ambiguousRemoteTarget = await select();
    expect(ambiguousRemoteTarget.code, ambiguousRemoteTarget.out).toBe(2);
    expect(JSON.parse(ambiguousRemoteTarget.out)).toMatchObject({
      revalidation: { result: 'UNVERIFIABLE', action: 'unverifiable' },
    });
    expect(existsSync(claimPath)).toBe(false);

    await git(['remote', 'remove', 'origin'], clone);
    const localOnlyTarget = await select();
    expect(localOnlyTarget.code, localOnlyTarget.out).toBe(0);
    expect(JSON.parse(localOnlyTarget.out)).toMatchObject({
      revalidation: { result: 'BASELINE_CREATED', action: 'continue' },
    });
    expect(existsSync(claimPath)).toBe(true);
  });
});

describe('revalidate.mjs — the CLI contract', () => {
  it('enumerates its points, frozen', async () => {
    const { POINTS } = await loadScript('revalidate.mjs');
    expect(POINTS).toEqual(['BEFORE_PR', 'BEFORE_CLOSE']);
    expect(Object.isFrozen(POINTS)).toBe(true);
  });

  it('never fetches: the source text carries no `fetch`', async () => {
    const source = await read(revalidateScript);
    expect(source).not.toMatch(/fetch/);
  });

  it('reads the ref as it is: a stale origin/master reports continue', async () => {
    const p = await project();
    await p.moveMain(['a.txt'], { fetch: false });
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(0);
    expect(result.action).toBe('continue');
    expect(result.main.changed).toEqual([]);
    // and once the ref is current, the same path is the hold it should be
    const publishedBeforeRefresh = await git(['ls-remote', 'origin', 'refs/heads/master'], p.clone);
    await git(['fetch', '-q', 'origin'], p.clone);
    const publishedAfterRefresh = await git(['ls-remote', 'origin', 'refs/heads/master'], p.clone);
    expect(publishedAfterRefresh).toBe(publishedBeforeRefresh);
    expect((await revalidateJson(p)).result.source).toEqual(['claim:scope', 'main:a.txt']);
  });

  it.each([
    ['an unknown point', ['--point', 'AFTER_MERGE', '--ticket', 'AR-1']],
    ['a missing ticket', ['--point', 'BEFORE_PR']],
    ['a ticket that looks like an option', ['--point', 'BEFORE_CLOSE', '--ticket', '--help']],
    [
      'a base that is not a revision',
      ['--point', 'BEFORE_PR', '--ticket', 'AR-1', '--base', 'no-such-ref'],
    ],
  ])('refuses %s: exit 1, stderr only, nothing journaled', async (_label, args) => {
    const p = await project();
    const { code, stdout, stderr } = await run(
      process.execPath,
      [revalidateScript, ...args, '--config', p.configPath, '--json'],
      p.clone,
      p.env,
    );
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr.trim()).not.toBe('');
    expect(existsSync(path.join(p.runDir, 'events.jsonl'))).toBe(false);
  });
});

describe('take-up markers remain compatibility evidence, not drift authority', () => {
  it('continues when only updatedAt moved and still reports the marker evidence', async () => {
    const p = await project({ updated: T2, snapshot: T1 });
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({
      ticket: 'AR-1',
      point: 'BEFORE_PR',
      changed: false,
      action: 'continue',
      task: { changed: true, from: T1, to: T2 },
    });
    expect(result.source).not.toContain('task:updatedAt');
  });

  it('continues when the marker is unchanged and main has not moved', async () => {
    const p = await project();
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({
      changed: false,
      action: 'continue',
      source: [],
      task: { changed: false, from: T1, to: T1 },
      main: { changed: [] },
    });
  });

  it('uses the tracked claim when the run has no take-up snapshot', async () => {
    const p = await project({ snapshot: null });
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(0);
    expect(result.task.changed).toBeNull();
    expect(result).toMatchObject({ changed: false, action: 'continue', source: [] });
  });

  it('uses the tracked claim when the ticket carries no marker', async () => {
    const p = await project({ updated: null });
    const { result } = await revalidateJson(p);
    expect(result.task).toMatchObject({ changed: null, to: null });
    expect(result.action).toBe('continue');
  });

  it('uses the tracked claim without a run dir, and still computes the main source', async () => {
    const p = await project();
    await p.moveMain(['a.txt']);
    const env = { ...p.env };
    delete env.RIG_RUN_DIR;
    const { code, result, out } = await revalidateJson({ ...p, env });
    expect(code, out).toBe(2);
    expect(result.task.changed).toBeNull();
    expect(result.source).toEqual(['claim:scope', 'main:a.txt']);
    expect(existsSync(path.join(p.runDir, 'events.jsonl'))).toBe(false);
  });
});

describe('the main source — the default branch moved under a cited file', () => {
  it('holds when main touched a file the branch also touches', async () => {
    const p = await project();
    await p.moveMain(['a.txt']);
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(2);
    expect(result).toMatchObject({
      changed: true,
      action: 'hold',
      source: ['claim:scope', 'main:a.txt'],
    });
    expect(result.main.cited).toContain('a.txt');
    expect(result.main.changed).toEqual(['a.txt']);
    expect(result.main.base).toBe('origin/master');
    expect(result.main.mergeBase).toMatch(/^[0-9a-f]{40}$/);
  });

  // RP-558 c25511: the exemption needs a recorded cited set (controller decision, round 1)
  it('does not hold on target-SHA drift when main changed only an uncited path', async () => {
    const p = await project();
    journal.recordDecision({
      runDir: p.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: NOW,
    });
    await p.moveMain(['b.txt']);
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({ changed: false, action: 'continue', source: [] });
    expect(result.main.changed).toEqual([]);
    expect(result.main.cited).not.toContain('b.txt');
  });

  it('holds when main touched a file a check-premises verdict cited as a blocker', async () => {
    const p = await project();
    journal.recordDecision({
      runDir: p.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: NOW,
    });
    await p.moveMain(['c.txt']);
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(2);
    expect(result.main.cited).toEqual(expect.arrayContaining(['a.txt', 'c.txt']));
    expect(result.source).toEqual(['claim:scope', 'main:c.txt']);
  });

  // RP-558 c25511: the exemption needs a recorded cited set (controller decision, round 1)
  it('ignores non-premise blocker paths; target-SHA drift alone does not hold', async () => {
    const p = await project();
    journal.recordDecision({
      runDir: p.runDir,
      gate: 'code-reviewer',
      verdict: 'HOLD',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: NOW,
    });
    journal.recordDecision({
      runDir: p.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'a.txt', rule: 'r', note: 'n' }],
      now: NOW,
    });
    await p.moveMain(['c.txt']);
    const { code, result, out } = await revalidateJson(p);
    expect(code, out).toBe(0);
    expect(result.main.cited).not.toContain('c.txt');
    expect(result).toMatchObject({ action: 'continue', source: [] });
  });
});

describe('what it prints and what it journals', () => {
  it('text mode on hold names authoritative sources on one line', async () => {
    const p = await project({ updated: T2 });
    await p.moveMain(['a.txt']);
    const { code, stdout } = await revalidate(p);
    expect(code).toBe(2);
    const line = stdout.split('\n').find((l) => l.startsWith('revalidate BEFORE_PR: AR-1 hold'));
    expect(line, stdout).toBeDefined();
    expect(line).toContain('main:a.txt');
    expect(line).not.toContain('task:updatedAt');
  });

  it('text mode on continue says so', async () => {
    const p = await project();
    const { code, stdout } = await revalidate(p);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^revalidate BEFORE_PR: AR-1 continue/m);
  });

  it('appends exactly one revalidation event carrying the result', async () => {
    const p = await project({ updated: T2 });
    const { result } = await revalidateJson(p);
    const events = revalidationEvents(p.runDir);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toEqual(result);
    expect(events[0]!.data).toMatchObject({ point: 'BEFORE_PR', action: 'continue' });
  });
});

describe('takeUpEvidenceOf cannot make a BEFORE_PR decision', () => {
  const load = async () =>
    (await loadQueue('core.mjs')) as {
      takeUpEvidenceOf: (input: { ticket: unknown; snapshot?: string | null }) => {
        changed: boolean | null;
        task: { from: string | null; to: string | null };
      };
    };

  it('reports a moved marker as evidence only', async () => {
    const { takeUpEvidenceOf } = await load();
    const evidence = takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: T2 }, snapshot: T1 });
    expect(evidence).toEqual({
      changed: true,
      task: { from: T1, to: T2 },
    });
    expect(evidence).not.toHaveProperty('action');
    expect(evidence).not.toHaveProperty('source');
  });

  it('reports unchanged and unavailable markers without authority', async () => {
    const { takeUpEvidenceOf } = await load();
    expect(takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: T1 }, snapshot: T1 })).toEqual({
      changed: false,
      task: { from: T1, to: T1 },
    });
    expect(takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: null }, snapshot: T1 })).toEqual({
      changed: null,
      task: { from: T1, to: null },
    });
  });
});

describe('withAdditionalDrift extends the claim detection, not marker evidence', () => {
  const load = async () =>
    (await loadScript('lib/claim-records.mjs')) as {
      withAdditionalDrift: (
        detection: Record<string, unknown>,
        sources?: string[],
      ) => Record<string, unknown>;
    };
  const current = () => ({
    schemaVersion: 1,
    id: 'current-id',
    ticket: 'AR-1',
    point: 'BEFORE_PR',
    checkpoint: 'BEFORE_PR',
    result: 'CURRENT',
    changed: false,
    source: [],
    action: 'continue',
    movedFingerprintSet: [],
    sourcePointer: '.rig/claims/AR-1.json',
  });

  it('adds cited main drift to the current claim result', async () => {
    const { withAdditionalDrift } = await load();
    expect(withAdditionalDrift(current(), ['main:a.txt', 'main:c.txt'])).toMatchObject({
      result: 'CHANGED',
      changed: true,
      action: 'hold',
      source: ['main:a.txt', 'main:c.txt'],
    });
  });

  it('adds the close state source to the current claim result', async () => {
    const { withAdditionalDrift } = await load();
    expect(withAdditionalDrift(current(), ['task:state'])).toMatchObject({
      result: 'CHANGED',
      action: 'hold',
      source: ['task:state'],
    });
  });

  it('refuses to restore task:updatedAt as a drift source', async () => {
    const { withAdditionalDrift } = await load();
    expect(() => withAdditionalDrift(current(), ['task:updatedAt'])).toThrow(/updatedAt|source/i);
  });

  it('preserves an existing fingerprint hold and adds checkpoint evidence', async () => {
    const { withAdditionalDrift } = await load();
    const hold = {
      ...current(),
      result: 'CHANGED',
      changed: true,
      action: 'hold',
      source: ['claim:scope'],
    };
    expect(withAdditionalDrift(hold, ['main:a.txt'])).toMatchObject({
      result: 'CHANGED',
      action: 'hold',
      source: ['claim:scope', 'main:a.txt'],
    });
  });

  it('returns the same current detection when there is no additional drift', async () => {
    const { withAdditionalDrift } = await load();
    const detection = current();
    expect(withAdditionalDrift(detection)).toBe(detection);
  });

  it('gives the same additional drift a stable detection id', async () => {
    const { withAdditionalDrift } = await load();
    expect(withAdditionalDrift(current(), ['main:a.txt']).id).toBe(
      withAdditionalDrift(current(), ['main:a.txt']).id,
    );
  });
});

describe('the skills that run it say so', () => {
  it('pr-ship runs the BEFORE_PR revalidation and reads exit 2 as a HOLD', async () => {
    const skill = await read(skillsDir, 'pr-ship', 'SKILL.md');
    expect(skill).toContain('node .claude/scripts/revalidate.mjs --point BEFORE_PR');
    expect(skill).toMatch(/exit(?: code)? 2[^\n]*HOLD/);
  });

  it('loop journals the check-premises verdict through recordDecision', async () => {
    const skill = await read(skillsDir, 'loop', 'SKILL.md');
    expect(skill).toMatch(/recordDecision\([\s\S]{0,400}gate:\s*['"]check-premises['"]/);
  });
});

// AR-135 [RX3] Revalidate BEFORE_CLOSE. The PR merged; the run is about to
// publish the item as Done. Two things can have happened in between that the
// merge cannot see: the ticket moved (a late comment, an edit — `updatedAt`
// against the LAST validation, not the take-up), or somebody moved its state
// (already closed it, or pushed it back to open). Either one means the close
// would publish a state the board does not agree with. No git is involved: the
// branch is gone, the merge is the fact, and the question is only about the item.

interface CloseResult {
  ticket: string;
  point: 'BEFORE_CLOSE';
  changed: boolean | null;
  source: string[];
  action: 'hold' | 'continue' | 'unverifiable';
  task: { changed: boolean | null; from: string | null; to: string | null };
  state: { expected: 'in-progress'; actual: string | null };
  dependants: string[];
  dependantState: Record<string, string>;
  // Carried straight through from `revalidateClaim` (AR-135); not yet named in
  // this interface's original declaration, so it is widened here rather than
  // read through a cast at every call site.
  movedFingerprintSet?: string[];
}

const T3 = '2026-08-25T11:30:00.000Z';

const IN_PROGRESS = { name: 'In Progress', statusCategory: { key: 'indeterminate' } };
const DONE = { name: 'Done', statusCategory: { key: 'done' } };
const TO_DO = { name: 'To Do', statusCategory: { key: 'new' } };

const blocksLink = (key: string) => ({
  type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
  outwardIssue: { key, fields: { status: { statusCategory: { key: 'new' } } } },
});

interface CloseProject {
  dir: string;
  configPath: string;
  runDir: string;
  env: NodeJS.ProcessEnv;
}

/**
 * A minimal repository holding the durable claim, queue config and a run
 * directory. `snapshot` is compatibility evidence only; `null` writes no
 * state.json at all.
 */
const closeProject = async ({
  updated = T1,
  snapshot = T1,
  status = IN_PROGRESS,
  issuelinks = [] as unknown[],
  others = [] as unknown[],
}: {
  updated?: string | null;
  snapshot?: string | null;
  status?: { name: string; statusCategory: { key: string } };
  issuelinks?: unknown[];
  /** Other issues the offline seam carries — the dependants `find` re-reads. */
  others?: unknown[];
} = {}): Promise<CloseProject> => {
  return fixtureStage(async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'revalidate-close-'));
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await mkdir(path.join(dir, '.rig'), { recursive: true });
    await writeFile(
      path.join(dir, '.rig', 'revalidation.json'),
      `${JSON.stringify(REVALIDATION_CONTRACT)}\n`,
    );
    await git(['init', '-q', '-b', 'master'], dir);
    await git(['add', '.rig/revalidation.json'], dir);
    await git(['commit', '-q', '-m', 'seed contract'], dir);
    await git(['checkout', '-q', '-b', 'feat/revalidation-close'], dir);
    const configPath = path.join(dir, '.claude', 'queue.json');
    const issue = jiraIssue({ status, issuelinks, ...(updated === null ? {} : { updated }) });
    await writeFile(
      configPath,
      JSON.stringify({
        adapter: 'jira',
        options: {
          project: 'AR',
          issues: [issue, ...others],
        },
      }),
    );
    await trackClaimBaseline(dir, issue, 'master');
    const runDir = await mkdtemp(path.join(tmpdir(), 'run-close-'));
    if (snapshot !== null) {
      await writeFile(
        path.join(runDir, 'state.json'),
        JSON.stringify({ takeUps: { 'AR-1': snapshot } }),
      );
    }
    return { dir, configPath, runDir, env: { ...withoutGitLocation(), RIG_RUN_DIR: runDir } };
  });
};

/**
 * Advances local `master` with one commit per subject (empty commits — under
 * the SHA-identity exemption a commit's subject text is never inspected, only
 * its position and identity are), then returns to the feature branch
 * `closeProject` leaves checked out, so the working tree `revalidate` reads is
 * unchanged from every other BEFORE_CLOSE test in this file. Returns the SHA
 * of each commit it creates, in order, so a caller can name one of them as
 * `--merge-commit`.
 */
const advanceMaster = async (dir: string, subjects: string[]): Promise<string[]> => {
  await git(['checkout', '-q', 'master'], dir);
  const shas: string[] = [];
  for (const subject of subjects) {
    await git(['commit', '-q', '--allow-empty', '-m', subject], dir);
    shas.push(await git(['rev-parse', 'HEAD'], dir));
  }
  await git(['checkout', '-q', 'feat/revalidation-close'], dir);
  return shas;
};

/**
 * A REAL squash merge: `feat/revalidation-close` gets one more commit with
 * actual file content (the loop's own work, beyond the claim-record commit
 * `trackClaimBaseline` already made), then `master` receives it via
 * `git merge --squash` + a commit of its own — the same shape a squash-merged
 * PR produces. Returns the merge commit's SHA and leaves the working tree back
 * on `feat/revalidation-close` (HEAD is the pre-merge task branch, exactly as
 * a loop's own checkout is between "PR merged" and worktree cleanup).
 */
const squashMergeOwnWork = async (
  dir: string,
  { subject = 'feat: ship it (#1)', file = 'feature.txt', content = 'shipped\n' } = {},
): Promise<string> => {
  await writeFile(path.join(dir, file), content);
  await git(['add', file], dir);
  await git(['commit', '-q', '-m', `feat: add ${file}`], dir);
  await git(['checkout', '-q', 'master'], dir);
  await git(['merge', '-q', '--squash', 'feat/revalidation-close'], dir);
  await git(['commit', '-q', '-m', subject], dir);
  const mergeSha = await git(['rev-parse', 'HEAD'], dir);
  await git(['checkout', '-q', 'feat/revalidation-close'], dir);
  return mergeSha;
};

const revalidateClose = (
  p: Pick<CloseProject, 'dir' | 'configPath' | 'env'>,
  extra: string[] = [],
) =>
  run(
    process.execPath,
    [
      revalidateScript,
      '--point',
      'BEFORE_CLOSE',
      '--ticket',
      'AR-1',
      '--config',
      p.configPath,
      ...extra,
    ],
    p.dir,
    p.env,
  );

const revalidateCloseJson = async (
  p: Pick<CloseProject, 'dir' | 'configPath' | 'env'>,
  extra: string[] = [],
): Promise<{ code: number; result: CloseResult; out: string }> => {
  const { code, stdout, out } = await revalidateClose(p, [...extra, '--json']);
  expect(stdout, out).not.toBe('');
  return { code, result: JSON.parse(stdout) as CloseResult, out };
};

/** The BEFORE_PR event the run wrote earlier: its `task.to` is the last validation. */
const recordBeforePr = (runDir: string, to: string) =>
  (journal as unknown as { recordEvent: (input: unknown) => unknown }).recordEvent({
    runDir,
    kind: 'revalidation',
    data: { ticket: 'AR-1', point: 'BEFORE_PR', task: { to } },
    now: NOW,
  });

describe('revalidate.mjs knows BEFORE_CLOSE', () => {
  it('names BEFORE_PR and BEFORE_CLOSE as its points, frozen', async () => {
    const { POINTS } = await loadScript('revalidate.mjs');
    expect(POINTS).toEqual(['BEFORE_PR', 'BEFORE_CLOSE']);
    expect(Object.isFrozen(POINTS)).toBe(true);
  });

  it('needs no remote target ref at close and ignores --base there', async () => {
    const p = await closeProject();
    expect(existsSync(path.join(p.dir, '.git'))).toBe(true);
    const { code, result, out } = await revalidateCloseJson(p, ['--base', 'no-such-ref']);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({ ticket: 'AR-1', point: 'BEFORE_CLOSE', action: 'continue' });
    expect(result).not.toHaveProperty('main');
  });
});

describe('BEFORE_CLOSE — markers remain evidence beside the durable claim', () => {
  it('continues when the marker equals the last BEFORE_PR event, even though take-up is older', async () => {
    const p = await closeProject({ updated: T2, snapshot: T1 });
    recordBeforePr(p.runDir, T2);
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({
      changed: false,
      action: 'continue',
      source: [],
      task: { changed: false, from: T2, to: T2 },
    });
  });

  it('continues when only the marker moved past the last validation', async () => {
    const p = await closeProject({ updated: T3, snapshot: T1 });
    recordBeforePr(p.runDir, T2);
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({
      changed: false,
      action: 'continue',
      source: [],
      task: { changed: true, from: T2, to: T3 },
    });
  });

  it('falls back to the take-up snapshot when no revalidation event exists', async () => {
    const p = await closeProject({ updated: T1, snapshot: T1 });
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({
      action: 'continue',
      task: { changed: false, from: T1, to: T1 },
    });
  });

  it('uses the tracked claim when there is neither an event nor a take-up snapshot', async () => {
    const p = await closeProject({ snapshot: null });
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(0);
    expect(result).toMatchObject({
      changed: false,
      action: 'continue',
      source: [],
      task: { changed: null, from: null, to: T1 },
    });
  });
});

describe('BEFORE_CLOSE — workflow state remains part of claim:scope', () => {
  it('is unverifiable when the tracker no longer offers the item or its claim', async () => {
    const p = await closeProject();
    const { code, stdout, out } = await run(
      process.execPath,
      [
        revalidateScript,
        '--point',
        'BEFORE_CLOSE',
        '--ticket',
        'AR-9',
        '--config',
        p.configPath,
        '--json',
      ],
      p.dir,
      p.env,
    );
    expect(code, out).toBe(2);
    const result = JSON.parse(stdout) as CloseResult;
    expect(result.state).toEqual({ expected: 'in-progress', actual: 'missing' });
    expect(result).toMatchObject({ result: 'UNVERIFIABLE', action: 'unverifiable' });
    expect(result.source).toEqual([]);
    expect(result.task.changed).toBeNull();
  });

  it('holds on claim:scope when someone already closed the item', async () => {
    const p = await closeProject({ status: DONE });
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(2);
    expect(result).toMatchObject({
      changed: true,
      action: 'hold',
      source: ['claim:scope'],
      state: { expected: 'in-progress', actual: 'closed' },
    });
  });

  it('holds on claim:scope when the item was moved back to open', async () => {
    const p = await closeProject({ status: TO_DO });
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(2);
    expect(result.source).toEqual(['claim:scope']);
    expect(result.state).toEqual({ expected: 'in-progress', actual: 'open' });
  });

  it('reports the expected state on continue too', async () => {
    const p = await closeProject();
    const { result } = await revalidateCloseJson(p);
    expect(result.state).toEqual({ expected: 'in-progress', actual: 'in-progress' });
  });
});

// RP-175: at BEFORE_CLOSE, `targetSha` is resolved AFTER this item's own PR was
// just squash-merged — so it almost always differs from what was recorded at
// take-up even when nothing besides the item's own merge landed on `master`.
// The exemption is by SHA IDENTITY, never commit-message text: the caller (the
// loop, via `revalidate.mjs --merge-commit <sha>`) vouches for the exact SHA of
// this item's own merge, and the exemption fires only when that SHA is the
// target's new tip, an ancestor-respecting advance from the recorded baseline,
// and the only commit in the range. Any other shape — no `--merge-commit` at
// all, a mismatched SHA, more than one commit in range (whether or not one of
// them carries an empty message), or a target that moved backward off the
// baseline — holds exactly as it did before this exemption existed.
describe("BEFORE_CLOSE — the item's own squash merge advancing targetSha is not scope drift (SHA identity, not commit text)", () => {
  const ownMergeSubject = 'feat: ship it (#1)';
  const foreignSubject = 'chore: unrelated housekeeping';

  type Setup = (p: CloseProject) => Promise<string | null>;

  const rows: Array<[string, Setup, boolean]> = [
    [
      "the item's own REAL squash merge (actual file content, not an empty commit), nothing foreign, correctly named by --merge-commit",
      async (p) => squashMergeOwnWork(p.dir, { subject: ownMergeSubject }),
      false,
    ],
    [
      'no --merge-commit supplied at all, even though the target moved by exactly one commit that would otherwise exempt it',
      async (p) => {
        await advanceMaster(p.dir, [ownMergeSubject]);
        return null;
      },
      true,
    ],
    [
      "a --merge-commit that does not match the target's new tip (the old recorded baseline sha)",
      async (p) => {
        const fromSha = await git(['rev-parse', 'master'], p.dir);
        await advanceMaster(p.dir, [ownMergeSubject]);
        return fromSha;
      },
      true,
    ],
    [
      'a foreign commit plus the real merge in the same range, --merge-commit correctly naming the real one',
      async (p) => {
        const shas = await advanceMaster(p.dir, [foreignSubject, ownMergeSubject]);
        return shas[1] ?? null;
      },
      true,
    ],
    [
      'an empty-message commit landing before the real merge, --merge-commit correctly naming the real one (a commit COUNT still catches it even though its subject line is blank)',
      async (p) => {
        await git(['checkout', '-q', 'master'], p.dir);
        await git(['commit', '-q', '--allow-empty', '--allow-empty-message', '-m', ''], p.dir);
        await git(['commit', '-q', '--allow-empty', '-m', ownMergeSubject], p.dir);
        const realSha = await git(['rev-parse', 'HEAD'], p.dir);
        await git(['checkout', '-q', 'feat/revalidation-close'], p.dir);
        return realSha;
      },
      true,
    ],
  ];

  it.each(rows)('%s', async (_name, setup, expectHold) => {
    const p = await closeProject();
    const mergeCommit = await setup(p);
    const extra = mergeCommit === null ? [] : ['--merge-commit', mergeCommit];
    const { code, result, out } = await revalidateCloseJson(p, extra);
    if (expectHold) {
      expect(code, out).toBe(2);
      expect(result.action).toBe('hold');
      expect(result.source).toContain('claim:scope');
    } else {
      expect(code, out).toBe(0);
      expect(result.action).toBe('continue');
      expect(result.changed).toBe(false);
      expect(result.source).not.toContain('claim:scope');
      expect(result.movedFingerprintSet ?? []).not.toContain('scope');
    }
  });

  it('holds when content also drifted even though --merge-commit correctly identifies the target advance', async () => {
    // Same tracker fixture shape as "holds on claim:scope when the item was
    // moved back to open" above, but ALSO advances the target by the item's
    // own (correctly identified) merge commit — proving the exemption only
    // ever widens the targetSha component of scope, never the content half.
    const p = await closeProject({ status: TO_DO });
    const shas = await advanceMaster(p.dir, [ownMergeSubject]);
    const mergeSha = shas[0];
    if (!mergeSha) throw new Error('fixture: advanceMaster did not return a sha');
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('rejects a target that moved backward off the recorded baseline, even though the final commit alone would look like a correct single-commit identity match', async () => {
    const p = await closeProject();
    // Build a commit with NO ancestry relationship to the recorded baseline
    // (an orphan branch), then force `master` onto it. `rev-list --count` from
    // the baseline to this tip reads 1 — the orphan has no parents of its own
    // reachable from the baseline either — so only the ancestry check catches
    // this; a naive "one commit and the SHA matches" rule would wrongly exempt
    // it.
    await git(['checkout', '-q', '--orphan', 'rp175-rewind'], p.dir);
    await git(
      ['commit', '-q', '--allow-empty', '-m', 'orphaned history, not a descendant of the baseline'],
      p.dir,
    );
    const rewindSha = await git(['rev-parse', 'HEAD'], p.dir);
    await git(['checkout', '-q', 'feat/revalidation-close'], p.dir);
    await git(['branch', '-f', 'master', rewindSha], p.dir);
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', rewindSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('only exempts at BEFORE_CLOSE — the identical own-merge shape still holds on claim:scope at BEFORE_PR', async () => {
    const p = await closeProject();
    const shas = await advanceMaster(p.dir, [ownMergeSubject]);
    const toSha = shas[0];
    if (!toSha) throw new Error('fixture: advanceMaster did not return a sha');
    const jira = (await loadQueue('jira.mjs')) as {
      find: (
        id: string,
        options: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | null>;
    };
    const claims = (await loadScript('lib/claim-records.mjs')) as {
      revalidateClaim: (input: Record<string, unknown>) => {
        action: string;
        movedFingerprintSet?: string[];
      };
    };
    const config = JSON.parse(await readFile(p.configPath, 'utf8')) as {
      options: Record<string, unknown>;
    };
    const ticket = await jira.find('AR-1', config.options);
    if (!ticket) throw new Error('fixture: could not re-resolve AR-1 for the confinement check');
    // Same fromSha (recorded baseline) -> toSha single-commit own-merge shape
    // that continues cleanly at BEFORE_CLOSE (row 1 above) — called directly
    // against `revalidateClaim` at BEFORE_PR instead, where the exemption must
    // never fire. This is the test that fails loudly if the
    // `point === 'BEFORE_CLOSE' &&` guard is ever dropped from the conjunction.
    const result = claims.revalidateClaim({
      projectRoot: p.dir,
      ticket,
      point: 'BEFORE_PR',
      targetSha: toSha,
      mergeCommit: toSha,
    });
    expect(result.action).not.toBe('continue');
    expect(result.movedFingerprintSet ?? []).toContain('scope');
  });
});

// RP-175 gate hold (round 2, security): `mergeCommit` above is pure caller
// attestation — the only prior check was `toSha === mergeCommit`, which a
// lazy or hostile `--merge-commit "$(git rev-parse origin/master)"` satisfies
// trivially. These tests hold the line at the actual reproduced attack (a
// single foreign commit advances the target by exactly one commit and gets
// NAMED as the own merge) and at the vacuity a naive "checkout tree == merge
// tree" comparison would fall into once the loop's own checkout has already
// fast-forwarded past the merge. The fix adds a non-attestable LOCAL binding:
// the exempted commit's tree must equal `HEAD`'s tree in `projectRoot`, HEAD
// must NOT already be at-or-past that commit (or the comparison is vacuous),
// and HEAD must still descend from the recorded baseline (or a tree match is
// coincidence, not identity). See `isOwnMergeAdvance` in claim-records.mjs.
describe("BEFORE_CLOSE — the own-merge exemption also binds to the checkout's tree, not just the tracker's say-so", () => {
  const ownMergeSubject = 'feat: ship it (#1)';

  it('a single FOREIGN commit named as --merge-commit does not exempt it — reproduces the gate-hold attack and proves it now holds', async () => {
    const p = await closeProject();
    // The task's real, unmerged work stays on the branch...
    await writeFile(path.join(p.dir, 'feature.txt'), 'shipped\n');
    await git(['add', 'feature.txt'], p.dir);
    await git(['commit', '-q', '-m', 'feat: add feature.txt'], p.dir);
    // ...while a single, wholly unrelated commit lands on master and is named
    // as if it were the own merge — SHA identity, ancestry and commit COUNT
    // all look exactly like a legitimate one-commit squash merge.
    const foreignShas = await advanceMaster(p.dir, ['chore: unrelated housekeeping']);
    const foreignSha = foreignShas[0];
    if (!foreignSha) throw new Error('fixture: advanceMaster did not return a sha');
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', foreignSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it("a FABRICATED --merge-commit sharing HEAD's tree, correctly rooted at the baseline, but naming a commit the target never actually advanced to, still holds (condition 2 is load-bearing on its own)", async () => {
    const p = await closeProject();
    // The recorded baseline, captured before anything below moves master.
    const fromSha = await git(['rev-parse', 'master'], p.dir);
    // The task's real, unmerged work stays on the branch...
    await writeFile(path.join(p.dir, 'feature.txt'), 'shipped\n');
    await git(['add', 'feature.txt'], p.dir);
    await git(['commit', '-q', '-m', 'feat: add feature.txt'], p.dir);
    const headTree = await git(['rev-parse', 'HEAD^{tree}'], p.dir);
    // ...while the target advances by exactly ONE, wholly unrelated commit —
    // satisfying conditions 3 (ancestor) and 4 (count) on its own terms, using
    // the REAL target advance, not the fabricated commit below.
    const foreignShas = await advanceMaster(p.dir, ['chore: unrelated housekeeping']);
    const foreignSha = foreignShas[0];
    if (!foreignSha) throw new Error('fixture: advanceMaster did not return a sha');
    // A FABRICATED commit that is neither the target's new tip nor anywhere
    // in its history: same tree as HEAD (would satisfy condition 7), rooted
    // at the recorded baseline so it is not an ancestor of HEAD and the
    // baseline IS an ancestor of HEAD (would satisfy conditions 5 and 6) —
    // but it never actually landed anywhere. Only condition 2
    // (`toSha === mergeCommit`) refuses this; nothing else in the function
    // ever compares `mergeCommit` against the real target advance at all.
    const fabricated = await git(
      [
        'commit-tree',
        headTree,
        '-p',
        fromSha,
        '-m',
        'fabricated: HEAD tree, baseline parent, never actually merged',
      ],
      p.dir,
    );
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', fabricated]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('HEAD already at the merge commit is vacuous, and still holds (a fast-forwarded checkout must not self-satisfy the exemption)', async () => {
    const p = await closeProject();
    const mergeSha = await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    // Unlike the passing case, leave the checkout ON master — HEAD now IS the
    // merge commit, so a bare tree-equality check would trivially pass.
    await git(['checkout', '-q', 'master'], p.dir);
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('a squash merge of a branch that was NOT up to date still holds, even with a correctly-named --merge-commit (acceptable: the safe side)', async () => {
    const p = await closeProject();
    // master moves with REAL, unrelated content BEFORE the squash merge
    // lands, so the squash carries that unrelated file too. This is held
    // TWICE over, independently: the range is now two commits, not one
    // (condition 4), and the squash's tree — which includes the unrelated
    // file HEAD never had — no longer equals HEAD's tree (condition 7).
    // (An earlier version of this fixture advanced master with an EMPTY
    // commit, which leaves the tree unchanged and is held by condition 4
    // alone — the comment here previously, and wrongly, attributed the hold
    // to a tree mismatch that never happened.)
    await git(['checkout', '-q', 'master'], p.dir);
    await writeFile(path.join(p.dir, 'unrelated.txt'), 'master moved before the merge landed\n');
    await git(['add', 'unrelated.txt'], p.dir);
    await git(['commit', '-q', '-m', 'chore: master moved before the merge landed'], p.dir);
    await git(['checkout', '-q', 'feat/revalidation-close'], p.dir);
    const mergeSha = await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('a tree that matches by coincidence but shares no ancestry with the recorded baseline still holds (lineage, not just content)', async () => {
    const p = await closeProject();
    const mergeSha = await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    const mergeTree = await git(['rev-parse', `${mergeSha}^{tree}`], p.dir);
    // A brand-new, parentless commit carrying the SAME tree as the merge, with
    // no history connecting it to the recorded baseline at all.
    const decoy = await git(
      ['commit-tree', mergeTree, '-m', 'decoy: same tree, unrelated history'],
      p.dir,
    );
    await git(['checkout', '-q', decoy], p.dir);
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('a --merge-commit that is well-formed but names no object this repository has holds (git failure is the safe side, not a crash)', async () => {
    const p = await closeProject();
    await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    const phantom = '1'.repeat(40);
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', phantom]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it("a foreign commit landed by another route is exempted when its tree is byte-identical to HEAD's (condition 7 judges content, not provenance)", async () => {
    const p = await closeProject();
    const fromSha = await git(['rev-parse', 'master'], p.dir);
    // The task's real work, exactly as a legitimate squash would carry it.
    await writeFile(path.join(p.dir, 'feature.txt'), 'shipped\n');
    await git(['add', 'feature.txt'], p.dir);
    await git(['commit', '-q', '-m', 'feat: add feature.txt'], p.dir);
    const headTree = await git(['rev-parse', 'HEAD^{tree}'], p.dir);
    // Built by an entirely different route than `squashMergeOwnWork` (no
    // `git merge --squash` in sight) but carrying the exact same tree, and
    // it IS the real target advance: toSha === mergeCommit, exactly one
    // commit, correctly rooted at the baseline. Conditions 2-6 pass on their
    // own merits; only condition 7 could tell this apart from a genuine
    // squash merge, and it correctly cannot — the target's content really is
    // exactly what this run's own merge would have produced.
    const landedByAnotherRoute = await git(
      ['commit-tree', headTree, '-p', fromSha, '-m', 'chore: landed by another route entirely'],
      p.dir,
    );
    await git(['branch', '-f', 'master', landedByAnotherRoute], p.dir);
    const { code, result, out } = await revalidateCloseJson(p, [
      '--merge-commit',
      landedByAnotherRoute,
    ]);
    expect(code, out).toBe(0);
    expect(result.action).toBe('continue');
    expect(result.changed).toBe(false);
  });

  it('a foreign EMPTY commit ahead of the genuine squash still holds — only the commit COUNT refuses it (conditions 2, 3, 5, 6 and 7 all pass on their own)', async () => {
    const p = await closeProject();
    const fromSha = await git(['rev-parse', 'master'], p.dir);
    // A foreign commit that changes NO content lands on master first...
    const foreignShas = await advanceMaster(p.dir, ['chore: foreign empty commit, no content']);
    const foreignSha = foreignShas[0];
    if (!foreignSha) throw new Error('fixture: advanceMaster did not return a sha');
    // ...then the item's OWN, genuine, up-to-date squash merge lands right
    // after it. `--merge-commit` correctly names this real squash.
    const mergeSha = await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    const headSha = await git(['rev-parse', 'HEAD'], p.dir);
    const headTree = await git(['rev-parse', 'HEAD^{tree}'], p.dir);
    const mergeTree = await git(['rev-parse', `${mergeSha}^{tree}`], p.dir);

    // Verify every OTHER condition actually holds in this fixture, with git
    // itself, before trusting that condition 4 is the only thing standing
    // between this and a false CURRENT.
    expect(mergeSha).not.toBe(foreignSha); // toSha === mergeCommit (2) — real squash is master's tip
    expect(await isAncestor(fromSha, mergeSha, p.dir)).toBe(true); // (3)
    expect(await isAncestor(mergeSha, headSha, p.dir)).toBe(false); // (5) — not vacuous
    expect(headSha).not.toBe(mergeSha); // (5)
    expect(await isAncestor(fromSha, headSha, p.dir)).toBe(true); // (6)
    expect(mergeTree).toBe(headTree); // (7) — the empty commit contributed nothing
    const count = await git(['rev-list', '--count', `${fromSha}..${mergeSha}`], p.dir);
    expect(count).toBe('2'); // the foreign empty commit AND the squash — only (4) refuses this

    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.source).toContain('claim:scope');
  });

  it('pins evidence.ownMergeAdvance on the genuine own-merge case', async () => {
    const p = await closeProject();
    const fromSha = await git(['rev-parse', 'master'], p.dir);
    const mergeSha = await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(0);
    expect(
      (result as unknown as { evidence?: { ownMergeAdvance?: { from: string; to: string } } })
        .evidence?.ownMergeAdvance,
    ).toEqual({ from: fromSha, to: mergeSha });
  });

  it('carries no evidence.ownMergeAdvance when content also drifted (the `!scopeContentMoved &&` conjunct only ever governs whether this evidence is emitted, never the verdict — content drift already holds on its own)', async () => {
    const p = await closeProject({ status: TO_DO });
    const mergeSha = await squashMergeOwnWork(p.dir, { subject: ownMergeSubject });
    const { code, result, out } = await revalidateCloseJson(p, ['--merge-commit', mergeSha]);
    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(
      (result as unknown as { evidence?: { ownMergeAdvance?: unknown } }).evidence?.ownMergeAdvance,
    ).toBeUndefined();
  });
});

// RP-190: `windows-e2e` was red on every master push since RP-175 landed. The
// tracked claim record's committed blob is LF (Node writes it with `\n`), but
// a Windows checkout with the platform's default `core.autocrlf=true` smudges
// it back to CRLF in the working tree on any checkout that re-materializes the
// file — a branch switch away and back is enough, and `advanceMaster` /
// `squashMergeOwnWork` do exactly that. `readClaim`'s integrity check hashed
// the raw worktree bytes with a bare `git hash-object --stdin`, which applies
// no filter, so the CRLF bytes hashed to a different object than the LF blob
// `HEAD:<path>` names — reported as "tracked claim worktree content diverges
// from its committed Git version" even though nothing about the claim's
// CONTENT changed. This is reproducible on Linux by setting
// `core.autocrlf=true` directly; the defect is in the comparison, not the
// platform.
describe('claim record integrity survives a CRLF-converting checkout (RP-190, Windows core.autocrlf=true)', () => {
  it('does not report UNVERIFIABLE when a checkout re-materializes the tracked claim as CRLF', async () => {
    const p = await closeProject();
    await git(['config', 'core.autocrlf', 'true'], p.dir);
    // Round-trip through master (which never carries .rig/claims/AR-1.json)
    // and back — the same shape advanceMaster/squashMergeOwnWork produce —
    // so git re-materializes the claim file from its LF blob under autocrlf.
    await git(['checkout', '-q', 'master'], p.dir);
    await git(['checkout', '-q', '-f', 'feat/revalidation-close'], p.dir);
    const claimPath = path.join(p.dir, '.rig', 'claims', 'AR-1.json');
    const materialized = await readFile(claimPath);
    expect(materialized.includes('\r\n'), 'fixture did not reproduce a CRLF-smudged checkout').toBe(
      true,
    );
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(0);
    expect(result.action).toBe('continue');
    expect(result.changed).toBe(false);
  });

  it('still holds on a genuine content change to the tracked claim under core.autocrlf=true', async () => {
    const p = await closeProject();
    await git(['config', 'core.autocrlf', 'true'], p.dir);
    await git(['checkout', '-q', 'master'], p.dir);
    await git(['checkout', '-q', '-f', 'feat/revalidation-close'], p.dir);
    const claimPath = path.join(p.dir, '.rig', 'claims', 'AR-1.json');
    const original = await readFile(claimPath, 'utf8');
    expect(original.includes('\r\n'), 'fixture did not reproduce a CRLF-smudged checkout').toBe(
      true,
    );
    // The edit keeps the record a VALID claim that parses to the same object —
    // one added space — so only the blob comparison can refuse it; a tamper
    // that broke the shape would be refused by the parser and prove nothing
    // about the integrity check this fix touched.
    const edited = original.replace('{', '{ ');
    expect(JSON.parse(edited)).toEqual(JSON.parse(original));
    await writeFile(claimPath, edited);
    const { code, result, out } = await revalidateCloseJson(p);
    expect(code, out).toBe(2);
    expect(result.action).toBe('unverifiable');
    expect(out).toContain('diverges from its committed Git version');
  });
});

describe('BEFORE_CLOSE — the dependants the close would release', () => {
  it('lists the keys this item blocks', async () => {
    const p = await closeProject({ issuelinks: [blocksLink('AR-7'), blocksLink('AR-9')] });
    const { result } = await revalidateCloseJson(p);
    expect(result.dependants).toEqual(['AR-7', 'AR-9']);
  });

  it('is an empty list when nothing waits on it', async () => {
    const p = await closeProject();
    const { result } = await revalidateCloseJson(p);
    expect(result.dependants).toEqual([]);
    expect(result.dependantState).toEqual({});
  });

  it("re-reads each dependant's state, and names one the tracker no longer offers", async () => {
    const done = { name: 'Done', statusCategory: { key: 'done' } };
    const p = await closeProject({
      issuelinks: [blocksLink('AR-7'), blocksLink('AR-9'), blocksLink('AR-11')],
      others: [
        { ...jiraIssue({ status: done }), key: 'AR-7' },
        { ...jiraIssue(), key: 'AR-9' },
      ],
    });
    const { code, result } = await revalidateCloseJson(p);
    // a dependant already closed, or gone, is reported — it is not a hold
    expect(code).toBe(0);
    expect(result.dependantState).toEqual({
      'AR-7': 'closed',
      'AR-9': 'in-progress',
      'AR-11': 'missing',
    });
  });
});

describe('BEFORE_CLOSE — what it prints and what it journals', () => {
  it('text mode on hold names the authoritative scope source on one line', async () => {
    const p = await closeProject({ updated: T3, snapshot: T1, status: DONE });
    const { code, stdout } = await revalidateClose(p);
    expect(code).toBe(2);
    expect(stdout).toMatch(/^revalidate BEFORE_CLOSE: AR-1 hold — claim:scope/m);
    expect(stdout).not.toContain('task:updatedAt');
  });

  it('text mode on continue says so', async () => {
    const p = await closeProject();
    const { code, stdout } = await revalidateClose(p);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^revalidate BEFORE_CLOSE: AR-1 continue/m);
  });

  it('appends exactly one BEFORE_CLOSE revalidation event after the BEFORE_PR one, and does not end the run', async () => {
    const p = await closeProject({ updated: T3, snapshot: T1 });
    recordBeforePr(p.runDir, T2);
    const { result } = await revalidateCloseJson(p);
    const events = revalidationEvents(p.runDir);
    expect(events).toHaveLength(2);
    expect(events[1]!.data).toEqual(result);
    expect(events[1]!.data).toMatchObject({ point: 'BEFORE_CLOSE', action: 'continue' });
    expect(journal.readRun({ runDir: p.runDir }).ended).toBe(false);
  });

  it('uses the tracked claim without a run dir, and writes nothing', async () => {
    const p = await closeProject();
    const env = { ...p.env };
    delete env.RIG_RUN_DIR;
    const { code, result, out } = await revalidateCloseJson({ ...p, env });
    expect(code, out).toBe(0);
    expect(result).toMatchObject({ action: 'continue', task: { changed: null } });
    expect(existsSync(path.join(p.runDir, 'events.jsonl'))).toBe(false);
  });
});

describe('takeUpEvidenceOf cannot make a BEFORE_CLOSE decision', () => {
  const load = async () =>
    (await loadQueue('core.mjs')) as {
      takeUpEvidenceOf: (input: { ticket: unknown; snapshot?: string | null }) => {
        changed: boolean | null;
        task: { from: string | null; to: string | null };
      };
    };

  it('keeps the last marker comparison as evidence without action or sources', async () => {
    const { takeUpEvidenceOf } = await load();
    const evidence = takeUpEvidenceOf({ ticket: { id: 'AR-1', updatedAt: T3 }, snapshot: T2 });
    expect(evidence).toEqual({
      changed: true,
      task: { from: T2, to: T3 },
    });
    expect(evidence).not.toHaveProperty('action');
    expect(evidence).not.toHaveProperty('source');
  });
});

describe('the loop skill closes through the BEFORE_CLOSE check', () => {
  const closingSection = async (): Promise<string> => {
    const skill = await read(skillsDir, 'loop', 'SKILL.md');
    const start = skill.indexOf('## 9.');
    expect(start, 'section 9 is missing').toBeGreaterThan(-1);
    return skill.slice(start);
  };

  it('runs the BEFORE_CLOSE revalidation before the close call and reads a hold as a stop', async () => {
    const section = await closingSection();
    const check = section.indexOf('node .claude/scripts/revalidate.mjs --point BEFORE_CLOSE');
    expect(check, 'no BEFORE_CLOSE command in the closing section').toBeGreaterThan(-1);
    const closeCall = section.indexOf('close(', check);
    expect(closeCall, 'the close call is not after the check').toBeGreaterThan(check);
    expect(section.slice(check)).toMatch(
      /hold[^\n]*(stops|halts|blocks)[^\n]*close|(stops|halts|blocks)[^\n]*close[^\n]*hold/i,
    );
  });

  it('says the close result’s `transitioned` is what proves the close', async () => {
    const section = await closingSection();
    expect(section).toMatch(/transitioned/);
    expect(section).toMatch(/close[\s\S]{0,400}`transitioned`|`transitioned`[\s\S]{0,400}close/);
  });
});

// Test-support seam for RP-650's child-Vitest ownership regression. These are
// existing suite entry points; exporting them does not alter the suite's setup.
export { fixtureStage, run };
