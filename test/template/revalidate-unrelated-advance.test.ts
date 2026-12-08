import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// RP-558 (narrowed, c25511) — BEFORE_PR's ticketed path does not hold merely
// because the default branch's target SHA advanced, when that advance
// touches none of the paths this item cites. The owner-directed BEFORE_PR
// mode (`owner-directed-revalidation.test.ts` › "does not hold when the
// default branch moved under an unrelated path") already behaves this way
// for its own mode.
//
// The tests below pin cases where the ticketed path must still HOLD even
// though the advance looks, on its face, unrelated: the branch already
// absorbed it, the comparison base is not the default branch, the new
// target does not descend from the recorded one, the claim recorded no
// target at all, a cited path was renamed away, or the cited set itself may
// be incomplete.
//
// `test/template/revalidate.test.ts` › "does not hold on target-SHA drift
// when main changed only an uncited path" and › "ignores non-premise
// blocker paths; target-SHA drift alone does not hold" pin this item's
// acceptance criteria for the simple case; see the Red-step report for the
// rest of the survey (which other BEFORE_PR tests were checked and found
// compatible, and why).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const revalidateScript = path.join(scriptsDir, 'revalidate.mjs');

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'preflight.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };

const journal = (await import(pathToFileURL(path.join(scriptsDir, 'run-journal.mjs')).href)) as {
  recordDecision: (input: {
    runDir: string;
    gate: string;
    verdict: string;
    blockers?: Array<{ file: string; rule: string; note: string }>;
    now: string;
  }) => unknown;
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
    // RP-558: the exemption needs a recorded cited set (controller decision, round 1)
    journal.recordDecision({
      runDir: f.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: '2026-01-01T00:00:00.000Z',
    });
    await f.moveMain(['b.txt']);

    const { code, result, out } = await beforePrJson(f);

    // Acceptance 1/2: an advance under an uncited path is not a hold, and
    // spends no round. Before this narrowing, `claim-records.mjs`'s
    // `scopeTargetMoved` alone made this `code: 2, action: 'hold'` regardless
    // of which paths moved — `test/template/revalidate.test.ts` › "does not
    // hold on target-SHA drift when main changed only an uncited path" now
    // pins the narrowed behaviour instead.
    expect(code, out).toBe(0);
    expect(result.action).toBe('continue');
    expect(result.result).toBe('CURRENT');
    expect(result.changed).toBe(false);
    expect(result.main.changed).toEqual([]);
    expect(result.main.cited).not.toContain('b.txt');
  });

  it('records the new target SHA the advance moved to, in the result and the journal', async () => {
    const f = await fixture();
    // RP-558: the exemption needs a recorded cited set (controller decision, round 1)
    journal.recordDecision({
      runDir: f.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: '2026-01-01T00:00:00.000Z',
    });
    await f.moveMain(['b.txt']);
    const newMainSha = await git(['rev-parse', 'origin/master'], f.clone);

    const { result, out } = await beforePrJson(f);

    // Acceptance "the advance is recorded": the new target SHA is named in
    // the result's `evidence.scopeTargetAdvance.to` and in the matching
    // journalled event — not merely silently absorbed as a non-event.
    expect(JSON.stringify(result), out).toContain(newMainSha);
    const events = revalidationEvents(f.runDir);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]?.data ?? {}), out).toContain(newMainSha);
  });

  it('latches no revalidation-hold for an unrelated-path advance', async () => {
    const f = await fixture();
    // RP-558: the exemption needs a recorded cited set (controller decision, round 1)
    journal.recordDecision({
      runDir: f.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: '2026-01-01T00:00:00.000Z',
    });
    await f.moveMain(['b.txt']);

    const { out } = await beforePrJson(f);

    // The mechanism an unrelated-advance HOLD actually spends is the
    // run-level `revalidationHold` latch (`run-state.mjs`'s
    // `recordRevalidationHold`, read by `queue/index.mjs next` via
    // `stopConditionOf` in `queue/core.mjs`) — a HOLD here stops the ENTIRE
    // run from selecting further work until resolved, not merely one round.
    // Before this narrowing, any target-SHA move held and would have
    // latched a revalidation hold here; this pins that it stays empty once
    // the advance is genuinely unrelated.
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
    // RP-558: the exemption needs a recorded cited set (controller decision, round 1)
    journal.recordDecision({
      runDir: f.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
      now: '2026-01-01T00:00:00.000Z',
    });
    await f.moveMain(['b.txt']);

    const { out } = await beforePrJson(f);

    expect(existsSync(roundsPath), out).toBe(false);
    const after = gateRoundsFor({ branch, projectRoot: f.clone, roundsPath });
    expect(after, out).toBe(before);
  });
});

describe('BEFORE_PR (ticketed) — advances that must still HOLD', () => {
  it('already HOLDs when the advance mixes a cited path with an unrelated one', async () => {
    const f = await fixture();
    await f.moveMain(['a.txt', 'b.txt']);

    const { code, result, out } = await beforePrJson(f);

    expect(code, out).toBe(2);
    expect(result.action).toBe('hold');
    expect(result.main.changed).toEqual(['a.txt']);
    expect(result.source).toContain('main:a.txt');
  });

  it('already HOLDs on a real scope change, even though the only branch advance is unrelated', async () => {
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

// The tests below each isolate one way the ticketed path's exemption must
// still not fire: removing any single one of these checks would make that
// test's row regress from HOLD to continue.
//
// Independent oracle: every expectation below is the literal `hold`/`2` this
// suite already uses before RP-558 existed, written by hand — never computed
// by calling `revalidateClaim`, `targetShaOf`, or any other production
// function to derive what the "right" answer is.
describe('BEFORE_PR (ticketed) — security: the exemption must not fire on doubt', () => {
  /** A fresh clone of `origin.git`, for git surgery the shared `moveMain` helper cannot do. */
  const sideClone = async (f: Fixture): Promise<string> => {
    const root = path.dirname(f.clone);
    const origin = path.join(root, 'origin.git');
    const dir = await mkdtemp(path.join(tmpdir(), 'rp558-side-'));
    const side = path.join(dir, 'side');
    await git(['clone', '-q', origin, side], dir);
    return side;
  };

  const claimPath = (f: Fixture) => path.join(f.clone, '.rig', 'claims', 'RP-558.json');

  /**
   * Records a check-premises citation for `path` in `f.runDir`, satisfying
   * the exemption's own non-empty-cited-set precondition so a test's HOLD
   * cannot pass merely because no citation was recorded at all — the row's
   * targeted condition has to be what causes it instead.
   */
  const citePremise = (f: Fixture, path: string): void => {
    journal.recordDecision({
      runDir: f.runDir,
      gate: 'check-premises',
      verdict: 'UNVERIFIABLE',
      blockers: [{ file: path, rule: 'r', note: 'n' }],
      now: '2026-01-01T00:00:00.000Z',
    });
  };

  /** Overwrites the tracked claim's recorded baseline target SHA and commits it. */
  const forgeRecordedTarget = async (f: Fixture, targetSha: string | null): Promise<void> => {
    const file = claimPath(f);
    const claim = JSON.parse(await readFile(file, 'utf8'));
    claim.fingerprints.scope.targetSha = targetSha;
    await writeFile(file, `${JSON.stringify(claim, null, 2)}\n`);
    await git(['add', '.rig/claims/RP-558.json'], f.clone);
    await git(['commit', '-q', '-m', 'forge recorded baseline target'], f.clone);
  };

  /**
   * Runs every row to completion before asserting anything, and compares the
   * whole set in one `expect`: one row throwing must never hide whether the
   * rows after it were even git-plumbed correctly, let alone what they held.
   */
  const expectEveryRowToHold = async (
    rows: Array<[string, (f: Fixture) => Promise<void>, string[]?]>,
  ): Promise<void> => {
    const outcomes: Array<{ label: string; code: number; action: string; out: string }> = [];
    for (const [label, setup, extraArgs = []] of rows) {
      const f = await fixture();
      await setup(f);
      const r = await beforePr(f, [...extraArgs, '--json']);
      expect(r.stdout, `${label}:\n${r.out}`).not.toBe('');
      const result = JSON.parse(r.stdout) as Result;
      outcomes.push({ label, code: r.code, action: result.action, out: r.out });
    }
    expect(
      outcomes.map(({ label, code, action }) => ({ label, code, action })),
      outcomes.map(({ label, out }) => `${label}:\n${out}`).join('\n\n'),
    ).toEqual(rows.map(([label]) => ({ label, code: 2, action: 'hold' })));
  };

  it('holds when the recorded-to-new target range touches a cited path even though the branch already contains it', async () => {
    await expectEveryRowToHold([
      [
        'branch merged main after main changed the cited a.txt',
        async (f) => {
          citePremise(f, 'a.txt'); // a recorded citation, not an empty cited set
          await f.moveMain(['a.txt']);
          // `-X ours` keeps the branch's own a.txt edit in the merge result, so
          // the branch's net diff still carries it (unlike `-X theirs`, which
          // would let main's conflicting edit win and drop a.txt from branchPaths).
          await git(['merge', '-q', '-X', 'ours', '--no-edit', 'origin/master'], f.clone);
        },
      ],
      [
        'branch rebased onto main after main changed the cited a.txt',
        async (f) => {
          citePremise(f, 'a.txt'); // a recorded citation, not an empty cited set
          await f.moveMain(['a.txt']);
          await git(['rebase', '-X', 'theirs', 'origin/master'], f.clone);
        },
      ],
    ]);
  });

  it('holds when the base is not the default branch', async () => {
    const branch = 'feat/rp558';
    await expectEveryRowToHold([
      [
        '--base HEAD',
        async (f) => {
          // Disjoint from everything this row changes, so only the wrong
          // base can be the reason to hold.
          citePremise(f, 'c.txt');
          await f.moveMain(['a.txt']);
        },
        ['--base', 'HEAD'],
      ],
      [
        `--base ${branch}`,
        async (f) => {
          citePremise(f, 'c.txt'); // same reasoning as the --base HEAD row above
          await f.moveMain(['a.txt']);
        },
        ['--base', branch],
      ],
    ]);
  });

  it('holds when the new target does not descend from the recorded target', async () => {
    await expectEveryRowToHold([
      [
        'main force-pushed to a sibling of the recorded target',
        async (f) => {
          // Disjoint from everything this row changes, so only the broken
          // ancestry can be the reason to hold.
          citePremise(f, 'a.txt');
          await f.moveMain(['b.txt']); // origin/master: T0 -> T1
          const t1 = await git(['rev-parse', 'origin/master'], f.clone);
          await forgeRecordedTarget(f, t1);

          // a sibling of T1: forks from T1's own parent (T0), never merges T1
          const side = await sideClone(f);
          await git(['checkout', '-q', '-B', 'sibling', `${t1}~1`], side);
          await writeFile(path.join(side, 'c.txt'), 'sibling advance\n');
          await git(['commit', '-q', '-a', '-m', 'sibling advance'], side);
          await git(['push', '-q', '-f', 'origin', 'HEAD:master'], side);
          await git(['fetch', '-q', 'origin'], f.clone);
        },
      ],
      [
        'main reset backward off the recorded target',
        async (f) => {
          citePremise(f, 'a.txt'); // same reasoning as the force-pushed row above
          await f.moveMain(['b.txt']); // origin/master: T0 -> T1
          const t1 = await git(['rev-parse', 'origin/master'], f.clone);
          await forgeRecordedTarget(f, t1);

          const side = await sideClone(f);
          await git(['reset', '-q', '--hard', `${t1}~1`], side); // back to T0
          await git(['push', '-q', '-f', 'origin', 'HEAD:master'], side);
          await git(['fetch', '-q', 'origin'], f.clone);
        },
      ],
    ]);
  });

  it('holds when the claim recorded no target sha', async () => {
    const f = await fixture();
    citePremise(f, 'a.txt'); // a recorded citation, not an empty cited set
    await forgeRecordedTarget(f, null);
    await f.moveMain(['b.txt']); // an uncited advance — exempt only once a real range is measured

    const { code, result, out } = await beforePrJson(f);

    expect(code, out).toBe(2);
    expect(result.action, out).toBe('hold');
  });

  it('holds when the default branch renamed a cited path away', async () => {
    const renameTo = async (f: Fixture, dest: string): Promise<void> => {
      citePremise(f, 'a.txt'); // a recorded citation, not an empty cited set
      const side = await sideClone(f);
      if (dest.toLowerCase() === 'a.txt') {
        // Two hops through a throwaway name: a direct `git mv a.txt A.txt`
        // can collide on a case-insensitive filesystem before git ever sees it.
        await git(['mv', 'a.txt', '__rp558_tmp__'], side);
        await git(['mv', '__rp558_tmp__', dest], side);
      } else {
        await git(['mv', 'a.txt', dest], side);
      }
      await git(['commit', '-q', '-m', `rename the cited a.txt to ${dest}`], side);
      await git(['push', '-q', 'origin', 'HEAD:master'], side);
      await git(['fetch', '-q', 'origin'], f.clone);
    };
    await expectEveryRowToHold([
      ['plain rename (a.txt -> z.txt)', (f) => renameTo(f, 'z.txt')],
      ['case-only rename (a.txt -> A.txt)', (f) => renameTo(f, 'A.txt')],
    ]);
  });

  it('holds when the cited set may be incomplete', async () => {
    const outcomes: Array<{ label: string; code: number; action: string; out: string }> = [];

    // Row: no RIG_RUN_DIR at all — a check-premises citation for c.txt was
    // genuinely recorded, but this call declares no run for it to be read from.
    {
      const f = await fixture();
      journal.recordDecision({
        runDir: f.runDir,
        gate: 'check-premises',
        verdict: 'UNVERIFIABLE',
        blockers: [{ file: 'c.txt', rule: 'r', note: 'n' }],
        now: '2026-01-01T00:00:00.000Z',
      });
      await f.moveMain(['c.txt']);
      const envWithoutRunDir = { ...f.env };
      delete envWithoutRunDir.RIG_RUN_DIR;
      const r = await run(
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
          '--json',
        ],
        f.clone,
        envWithoutRunDir,
      );
      expect(r.stdout, `no RIG_RUN_DIR:\n${r.out}`).not.toBe('');
      const result = JSON.parse(r.stdout) as Result;
      outcomes.push({ label: 'no RIG_RUN_DIR', code: r.code, action: result.action, out: r.out });
    }

    // Row: a run dir without the premise record — the controller's decision
    // (round 1) requires a recorded, non-empty cited set for the exemption;
    // a declared run that never recorded a check-premises citation is doubt.
    {
      const f = await fixture();
      await f.moveMain(['c.txt']);
      const { code, result, out } = await beforePrJson(f);
      outcomes.push({
        label: 'a run dir without the premise record',
        code,
        action: result.action,
        out,
      });
    }

    // Row: the premise names the cited path as './c.txt'; main changes 'c.txt'.
    {
      const f = await fixture();
      journal.recordDecision({
        runDir: f.runDir,
        gate: 'check-premises',
        verdict: 'UNVERIFIABLE',
        blockers: [{ file: './c.txt', rule: 'r', note: 'n' }],
        now: '2026-01-01T00:00:00.000Z',
      });
      await f.moveMain(['c.txt']);
      const { code, result, out } = await beforePrJson(f);
      outcomes.push({ label: "premise cited as './c.txt'", code, action: result.action, out });
    }

    // Row: the premise names a directory 'sub/'; main changes 'sub/x.txt'.
    {
      const f = await fixture();
      journal.recordDecision({
        runDir: f.runDir,
        gate: 'check-premises',
        verdict: 'UNVERIFIABLE',
        blockers: [{ file: 'sub/', rule: 'r', note: 'n' }],
        now: '2026-01-01T00:00:00.000Z',
      });
      const side = await sideClone(f);
      await mkdir(path.join(side, 'sub'), { recursive: true });
      await writeFile(path.join(side, 'sub', 'x.txt'), 'sub content\n');
      await git(['add', '-A'], side);
      await git(['commit', '-q', '-m', 'main touches sub/x.txt'], side);
      await git(['push', '-q', 'origin', 'HEAD:master'], side);
      await git(['fetch', '-q', 'origin'], f.clone);
      const { code, result, out } = await beforePrJson(f);
      outcomes.push({
        label: "premise cited as directory 'sub/'",
        code,
        action: result.action,
        out,
      });
    }

    expect(
      outcomes.map(({ label, code, action }) => ({ label, code, action })),
      outcomes.map(({ label, out }) => `${label}:\n${out}`).join('\n\n'),
    ).toEqual(outcomes.map(({ label }) => ({ label, code: 2, action: 'hold' })));
  });
});
