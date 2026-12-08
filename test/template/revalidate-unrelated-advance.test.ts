import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// RP-558 (narrowed, c25511) — BEFORE_PR's ticketed path treats ANY advance of
// the default branch's target SHA as scope drift
// (`claim-records.mjs`'s `revalidateClaim`: `scopeTargetMoved =
// claim.fingerprints.scope.targetSha !== current.scope.targetSha`), even when
// none of the paths the default branch actually changed overlaps the paths
// this item cites (`branchPaths` ∪ `citedByPremises`). `revalidate.mjs`
// already computes that overlap-aware `mainChanged` at BEFORE_PR
// (`mainPaths.filter((path) => cited.includes(path))`) but only ever uses it
// to ADD drift on top of the claim result (`withAdditionalDrift`), never to
// suppress the claim-level false positive. The owner-directed BEFORE_PR mode
// (`owner-directed-revalidation.test.ts` › "does not hold when the default
// branch moved under an unrelated path") already has the behaviour these
// tests want for the ticketed mode — it never goes through
// `revalidateClaim`'s scope-target comparison at all.
//
// ⚠ CONFLICT TO SURFACE, NOT TO RESOLVE HERE (test-only scope; the tests
// below must not edit any existing test file):
// `test/template/revalidate.test.ts` › "holds on target-SHA drift even when
// main changed only an uncited path" and › "ignores non-premise blocker
// paths while target-SHA drift still holds" both currently PIN the exact
// opposite of this item's acceptance criteria 1/2 for the ticketed BEFORE_PR
// path with no other scope change. Implementing RP-558 makes both of those
// existing tests fail; whoever does the Green step must update or retitle
// them as part of the same change, not as a surprise regression. This file
// does not touch them. See the Red-step report for the rest of this
// conflict survey (which other BEFORE_PR tests were checked and found
// compatible, and why).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const revalidateScript = path.join(scriptsDir, 'revalidate.mjs');

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'preflight.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };

const journal = (await import(pathToFileURL(path.join(scriptsDir, 'run-journal.mjs')).href)) as {
  readRun: (input: { runDir: string }) => {
    events: Array<{ kind: string; data: Record<string, unknown> | null }>;
  };
};

const claims = (await import(
  pathToFileURL(path.join(scriptsDir, 'lib', 'claim-records.mjs')).href
)) as {
  revalidateClaim: (input: Record<string, unknown>) => { result: string };
  recordClaimTransition: (input: Record<string, unknown>) => unknown;
  targetShaOf: (projectRoot: string, ref?: string | null) => string | null;
};

const jira = (await import(pathToFileURL(path.join(scriptsDir, 'queue', 'jira.mjs')).href)) as {
  find: (id: string, options: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
};

const { stopConditionOf } = (await import(
  pathToFileURL(path.join(scriptsDir, 'queue', 'core.mjs')).href
)) as { stopConditionOf: (input: Record<string, unknown>) => { kind: string } | null };

const { readState } = (await import(
  pathToFileURL(path.join(scriptsDir, 'run-state.mjs')).href
)) as { readState: (runDir: string) => Record<string, unknown> };

const { gateRoundsFor, gateRoundsPathFor } = (await import(
  pathToFileURL(path.join(scriptsDir, 'queue', 'gate-rounds.mjs')).href
)) as {
  gateRoundsFor: (input: { branch: string; projectRoot: string; roundsPath?: string }) => number;
  gateRoundsPathFor: (projectRoot: string) => string;
};

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  out: string;
}

const run = (file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Run> =>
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
  const result = await run(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
    cwd,
    withoutGitLocation(),
  );
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.out}`);
  return result.stdout.trim();
};

/**
 * A bare `origin`, a feature-branch clone that touches `a.txt`, and `b.txt`/
 * `c.txt` left untouched by the branch — minimal copy of the equivalent
 * fixture in `revalidate.test.ts` (not imported from there: importing that
 * file would register its own suites a second time).
 */
let templateRoot: Promise<string> | null = null;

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

const buildTemplate = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'rp558-template-'));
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
  await git(['checkout', '-q', '-b', 'feat/rp558'], clone);
  await writeFile(path.join(clone, 'a.txt'), 'a.txt on the branch\n');
  await git(['commit', '-q', '-a', '-m', 'branch touches a.txt'], clone);
  return root;
};

interface Fixture {
  clone: string;
  configPath: string;
  runDir: string;
  env: NodeJS.ProcessEnv;
  moveMain: (files: string[]) => Promise<void>;
  setIssue: (over: Record<string, unknown>) => Promise<void>;
}

const jiraIssue = (over: Record<string, unknown> = {}) => ({
  key: 'RP-558',
  fields: {
    summary: 'narrow the false-positive scope hold',
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    labels: ['in-progress'],
    priority: null,
    created: '2026-07-01T00:00:00.000+0000',
    issuelinks: [],
    ...over,
  },
});

const trackClaimBaseline = async (root: string) => {
  const selectedIssue = jiraIssue({ status: { name: 'To Do', statusCategory: { key: 'new' } } });
  const ticket = await jira.find('RP-558', { project: 'RP', issues: [selectedIssue] });
  if (!ticket) throw new Error('claim fixture could not map its Jira issue');
  const result = claims.revalidateClaim({
    projectRoot: root,
    ticket,
    point: 'SELECT',
    targetSha: claims.targetShaOf(root, 'origin/master'),
    allowCreate: true,
  });
  if (result.result !== 'BASELINE_CREATED') throw new Error(`claim fixture: ${result.result}`);
  claims.recordClaimTransition({ projectRoot: root, ticket, claimedState: 'in-progress' });
  await git(['add', '.rig/claims/RP-558.json'], root);
  await git(['commit', '-q', '-m', 'track RP-558 claim baseline'], root);
};

const fixture = async (): Promise<Fixture> => {
  if (!templateRoot) templateRoot = buildTemplate();
  const template = await templateRoot;
  const root = await mkdtemp(path.join(tmpdir(), 'rp558-'));
  await cp(template, root, { recursive: true });
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  const other = path.join(root, 'other');
  await git(['remote', 'set-url', 'origin', origin], clone);

  await mkdir(path.join(clone, '.claude'), { recursive: true });
  const configPath = path.join(clone, '.claude', 'queue.json');
  const setIssue = (over: Record<string, unknown>) =>
    writeFile(
      configPath,
      JSON.stringify({ adapter: 'jira', options: { project: 'RP', issues: [jiraIssue(over)] } }),
    );
  await setIssue({});
  await trackClaimBaseline(clone);

  const moveMain = async (files: string[]): Promise<void> => {
    const { existsSync } = await import('node:fs');
    if (!existsSync(other)) await git(['clone', '-q', origin, other], root);
    await git(['pull', '-q', 'origin', 'master'], other);
    for (const name of files) {
      await writeFile(path.join(other, name), `${name} moved on main ${Date.now()}\n`);
    }
    await git(['add', '-A'], other);
    await git(['commit', '-q', '-m', `main touches ${files.join(',')}`], other);
    await git(['push', '-q', 'origin', 'HEAD:master'], other);
    await git(['fetch', '-q', 'origin'], clone);
  };

  const runDir = await mkdtemp(path.join(tmpdir(), 'rp558-run-'));
  return {
    clone,
    configPath,
    runDir,
    env: { ...withoutGitLocation(), RIG_RUN_DIR: runDir },
    moveMain,
    setIssue,
  };
};

const beforePr = (f: Fixture, extra: string[] = []) =>
  run(
    process.execPath,
    [
      revalidateScript,
      '--point',
      'BEFORE_PR',
      '--ticket',
      'RP-558',
      '--base',
      'origin/master',
      '--config',
      f.configPath,
      ...extra,
    ],
    f.clone,
    f.env,
  );

interface Result {
  ticket: string;
  point: string;
  result: string;
  changed: boolean | null;
  action: 'hold' | 'continue' | 'unverifiable';
  source: string[];
  movedFingerprintSet: string[];
  main: { base: string; mergeBase: string; cited: string[]; changed: string[] };
}

const beforePrJson = async (f: Fixture): Promise<{ code: number; result: Result; out: string }> => {
  const r = await beforePr(f, ['--json']);
  expect(r.stdout, r.out).not.toBe('');
  return { code: r.code, result: JSON.parse(r.stdout) as Result, out: r.out };
};

const revalidationEvents = (runDir: string) =>
  journal.readRun({ runDir }).events.filter((e) => e.kind === 'revalidation');

describe('BEFORE_PR (ticketed) — the default branch advancing under no path this item cites', () => {
  it('does not HOLD when the only advance is under an uncited path', async () => {
    const f = await fixture();
    await f.moveMain(['b.txt']);

    const { code, result, out } = await beforePrJson(f);

    // Acceptance 1/2: an advance under an uncited path is not a hold, and
    // spends no round. Today `claim-records.mjs`'s `scopeTargetMoved` makes
    // this `code: 2, action: 'hold'` purely because the target SHA moved —
    // the same shape `revalidate.test.ts:605` pins as current behaviour.
    expect(code, out).toBe(0);
    expect(result.action).toBe('continue');
    expect(result.result).toBe('CURRENT');
    expect(result.changed).toBe(false);
    expect(result.main.changed).toEqual([]);
    expect(result.main.cited).not.toContain('b.txt');
  });

  it('records the new target SHA the advance moved to, in the result and the journal', async () => {
    const f = await fixture();
    await f.moveMain(['b.txt']);
    const newMainSha = await git(['rev-parse', 'origin/master'], f.clone);

    const { result, out } = await beforePrJson(f);

    // Acceptance "the advance is recorded": the new target SHA is named
    // somewhere in the outcome and in what was journalled — not merely
    // silently absorbed as a non-event. Neither the JSON result nor the
    // journalled event names the raw target SHA anywhere today (only a
    // scope-fingerprint digest and the unrelated `main.mergeBase` are
    // present).
    expect(JSON.stringify(result), out).toContain(newMainSha);
    const events = revalidationEvents(f.runDir);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]?.data ?? {}), out).toContain(newMainSha);
  });

  it('latches no revalidation-hold for an unrelated-path advance', async () => {
    const f = await fixture();
    await f.moveMain(['b.txt']);

    const { out } = await beforePrJson(f);

    // The mechanism an unrelated-advance HOLD actually spends is the
    // run-level `revalidationHold` latch (`run-state.mjs`'s
    // `recordRevalidationHold`, read by `queue/index.mjs next` via
    // `stopConditionOf` in `queue/core.mjs`) — a HOLD here stops the ENTIRE
    // run from selecting further work until resolved, not merely one round.
    // Today's bug latches it for a false positive; this must stay empty.
    const state = readState(f.runDir);
    expect(state.revalidationHold, out).toBeUndefined();

    // And, read through the real stop-decision function rather than by
    // re-deriving the rule here: whatever (if anything) is in state must not
    // make selection stop on this item.
    // `stopConditionOf` returns `null` (not an object) when nothing in its
    // inputs stops the run — `candidates: 1` plus no revalidation hold reads
    // that way once this is fixed, so the kind must be read optionally.
    const stop = stopConditionOf({
      candidates: 1,
      revalidationHold: state.revalidationHold ?? null,
    });
    expect(stop?.kind, out).not.toBe('revalidation-hold');
  });

  it('leaves the gate-round counter untouched, because it is unreachable from here either way', async () => {
    const { existsSync } = await import('node:fs');
    const f = await fixture();
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], f.clone);
    // The REAL path the counter lives at for this checkout — resolved the
    // same way `pr-ship`'s own reservation step would, not an isolated path
    // nothing in production ever writes.
    const roundsPath = gateRoundsPathFor(f.clone);
    expect(existsSync(roundsPath)).toBe(false);
    const before = gateRoundsFor({ branch, projectRoot: f.clone, roundsPath });
    await f.moveMain(['b.txt']);

    const { out } = await beforePrJson(f);

    expect(existsSync(roundsPath), out).toBe(false);
    const after = gateRoundsFor({ branch, projectRoot: f.clone, roundsPath });
    expect(after, out).toBe(before);
  });
});

describe('BEFORE_PR (ticketed) — advances that must still HOLD', () => {
  it('already HOLDs today when the advance mixes a cited path with an unrelated one', async () => {
    const f = await fixture();
    await f.moveMain(['a.txt', 'b.txt']);

    const { code, result, out } = await beforePrJson(f);

    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.main.changed).toEqual(['a.txt']);
    expect(result.source).toContain('main:a.txt');
  });

  it('already HOLDs today on a real scope change, even though the only branch advance is unrelated', async () => {
    const f = await fixture();
    await f.moveMain(['b.txt']);
    await f.setIssue({ summary: 'narrow the false-positive scope hold — rescoped' });

    const { code, result, out } = await beforePrJson(f);

    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.movedFingerprintSet).toContain('scope');
    expect(result.source).toContain('claim:scope');
    expect(result.source).not.toContain('main:b.txt');
  });
});

describe('BEFORE_PR (ticketed) — regression: no advance at all', () => {
  it('behaves exactly as before: CURRENT/continue with nothing to report', async () => {
    const f = await fixture();

    const { code, result, out } = await beforePrJson(f);

    expect(code, out).toBe(0);
    expect(result.action).toBe('continue');
    expect(result.result).toBe('CURRENT');
    expect(result.main.changed).toEqual([]);
    expect(result.source).toEqual([]);
  });
});
