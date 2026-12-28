/**
 * RP-620 slice 3 — `runner/gate-round.mjs`, one gate round.
 *
 * `run(file, args, opts)` is the only way the module starts a process; the
 * fake one here records each call. The last two tests run the real scripts.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
// @ts-expect-error — plain .mjs script, no type declarations
import { GIT_CHILD_TIMEOUT_MS } from '../../templates/agent-os/universal/.claude/scripts/git-env.mjs';
// @ts-expect-error — plain .mjs script, no type declarations
import { BLOCKING_VERDICTS } from '../../templates/agent-os/universal/.claude/scripts/lib/verdict.mjs';
// @ts-expect-error — plain .mjs script, no type declarations
import { recordEvent } from '../../templates/agent-os/universal/.claude/scripts/run-journal.mjs';
import {
  gateRoundsFor,
  gateRoundsPathFor,
  recordGateRound,
  // @ts-expect-error — plain .mjs script, no type declarations
} from '../../templates/agent-os/universal/.claude/scripts/queue/gate-rounds.mjs';
// @ts-expect-error — plain .mjs script, no type declarations
import { runGateRound } from '../../templates/agent-os/universal/.claude/scripts/runner/gate-round.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const verdictScript = path.join(scriptsDir, 'verdict.mjs');
const journalModule = path.join(scriptsDir, 'run-journal.mjs');
const claimRecordsModule = path.join(scriptsDir, 'lib', 'claim-records.mjs');
const planMdModule = path.join(scriptsDir, 'queue', 'plan-md.mjs');
const attemptsModule = path.join(scriptsDir, 'runner', 'attempts.mjs');

const HEAD = 'c'.repeat(40);

// --- generic test plumbing --------------------------------------------------

interface RunCall {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onSpawn?: (pid: number) => void;
  label: string;
}
type RunResult = { code: number; stdout: string; stderr: string; timedOut?: boolean };
type Handler = (call: RunCall, occurrence: number) => RunResult | Promise<RunResult>;
type RunFn = (
  file: string,
  args: string[],
  opts?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    onSpawn?: (pid: number) => void;
  },
) => Promise<RunResult>;

/** The flag's value, or undefined when the flag is absent. */
const flagValue = (args: string[], flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
};

/** The git subcommand and its arguments, after any leading `-c <value>` pairs. */
const gitSubcommandArgs = (args: string[]): string[] => {
  let i = 0;
  while (args[i] === '-c' && i + 1 < args.length) i += 2;
  return args.slice(i);
};

/** The value of the first leading `-c core.hooksPath=<value>` pair, if any. */
const hooksPathOverrideOf = (args: string[]): string | undefined => {
  let i = 0;
  while (args[i] === '-c' && i + 1 < args.length) {
    const value = args[i + 1];
    if (value?.startsWith('core.hooksPath=')) return value.slice('core.hooksPath='.length);
    i += 2;
  }
  return undefined;
};

/**
 * Classifies one `run()` call by the script/command it names, from args alone
 * — never from exact flag order, so the module is free to order its own
 * flags. Unknown calls get a label that still names what was seen, so a
 * missing handler's error is diagnosable.
 */
const classifyCall = (file: string, args: string[]): string => {
  const joined = args.join('\u0001');
  if (/queue[\\/]index\.mjs/.test(joined)) {
    if (args.includes('--check')) return 'gate-round-check';
    if (args.includes('--release')) return 'gate-round-release';
    if (args.includes('--reservation')) return 'gate-round-consume';
    if (args.includes('--reserve')) return 'gate-round-reserve';
    return 'gate-round-other';
  }
  if (/duplicate-work\.mjs/.test(joined)) return 'duplicate-work';
  if (/revalidate\.mjs/.test(joined)) return 'revalidate';
  if (/decision-router\.mjs/.test(joined)) return 'decision-router';
  if (/check-run\.mjs/.test(joined)) return 'reviewer-launch';
  if (/verdict\.mjs/.test(joined))
    return args.includes('coverage') ? 'verdict-coverage' : 'verdict-check';
  if (file === 'git' || /[\\/]?git(\.exe)?$/.test(file)) {
    const sub = gitSubcommandArgs(args);
    if (sub[0] === 'worktree' && sub[1] === 'add') return 'git-worktree-add';
    if (sub[0] === 'worktree' && sub[1] === 'remove') return 'git-worktree-remove';
    if (sub[0] === 'ls-remote') return 'git-ls-remote';
    if (sub[0] === 'diff') return 'git-diff';
    if (sub[0] === 'rev-parse' && sub[1] === 'HEAD') return 'git-rev-parse-head';
    if (sub[0] === 'status') return 'git-status';
    return `git-other:${sub[0] ?? ''}`;
  }
  return `unknown:${file}`;
};

/** Every label this file classifies as a `git` call (for a blanket safe-flags/timeout sweep). */
const GIT_LABELS = [
  'git-worktree-add',
  'git-worktree-remove',
  'git-ls-remote',
  'git-diff',
  'git-rev-parse-head',
  'git-status',
];

const makeFakeRun = (handlers: Record<string, Handler>) => {
  const calls: RunCall[] = [];
  const counts = new Map<string, number>();
  const run: RunFn = async (file, args, opts = {}) => {
    const label = classifyCall(file, args);
    const occurrence = (counts.get(label) ?? 0) + 1;
    counts.set(label, occurrence);
    const call: RunCall = {
      file,
      args: [...args],
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      onSpawn: opts.onSpawn,
      label,
    };
    calls.push(call);
    const handler = handlers[label];
    if (!handler) {
      throw new Error(`fake run: no handler registered for "${label}" (${file} ${args.join(' ')})`);
    }
    return handler(call, occurrence);
  };
  return {
    run,
    calls,
    countOf: (label: string) => counts.get(label) ?? 0,
    callsFor: (label: string) => calls.filter((c) => c.label === label),
  };
};

/** A deterministic, monotonically increasing clock — never the system one. */
const makeClock = (startIso = '2026-12-26T00:00:00.000Z') => {
  const start = Date.parse(startIso);
  let tick = 0;
  return () => new Date(start + (tick += 1) * 1000).toISOString();
};

type ReviewerPlan = {
  kind: 'ship' | 'hold' | 'incomplete';
  blockers?: Array<Record<string, unknown>>;
  headSha?: string;
  usage?: { input: number; output: number; cacheRead: number; cacheCreation: number } | null;
  reason?: string;
};

const DEFAULT_USAGE = { input: 11, output: 22, cacheRead: 3, cacheCreation: 4 };

/**
 * The clean `survivors` shape the real `check-run.mjs` writes for an
 * ordinary launch: no pid proven alive, the process group positively
 * confirmed empty, the output scan positively confirmed complete.
 * `stop-class.mjs`'s own ALLOW-list reads this as `clean-unknown` — continue.
 */
const CLEAN_SURVIVORS = {
  status: 'unknown',
  remaining: [],
  processGroupEmpty: true,
  outputFileScan: 'complete',
};

const recordCleanCheckResult = (call: RunCall, now: string) => {
  const runDir = call.env?.RIG_RUN_DIR;
  if (!runDir) return;
  recordEvent({ runDir, kind: 'check-result', data: { survivors: CLEAN_SURVIVORS }, now });
};

/**
 * The fake reviewer launch: writes the `--out` record `reviewer-dispatch.mjs`
 * would have written, from `planFor(role, attempt)`. `dirExistedBeforeWrite`
 * records whether the `--out` directory already existed when the handler ran
 * — i.e., whether the MODULE created it — before this fake writes into it.
 * It also writes a clean `check-result` event into the launch's own
 * `RIG_RUN_DIR`, as the real `check-run.mjs` does for a normal pass — point
 * 1: without this, every ship test below ran through the `no-report` class
 * instead of `clean-unknown`, and pinned the wrong class as "clean".
 */
const makeReviewerHandler = (
  fixture: { head: string; now: () => string },
  planFor: (role: string, attempt: number) => ReviewerPlan = () => ({ kind: 'ship' }),
) => {
  const attempts = new Map<string, number>();
  const outPaths: string[] = [];
  const dirExistedBeforeWrite: boolean[] = [];
  const handler: Handler = async (call) => {
    const role = flagValue(call.args, '--role');
    const outPath = flagValue(call.args, '--out');
    if (!role || !outPath) {
      throw new Error('fake reviewer launch: missing --role or --out');
    }
    const attempt = (attempts.get(role) ?? 0) + 1;
    attempts.set(role, attempt);
    const plan = planFor(role, attempt);
    outPaths.push(outPath);
    dirExistedBeforeWrite.push(existsSync(path.dirname(outPath)));
    await mkdir(path.dirname(outPath), { recursive: true });
    if (plan.kind === 'incomplete') {
      await writeFile(
        outPath,
        JSON.stringify({
          role,
          headSha: fixture.head,
          result: 'incomplete',
          reason: plan.reason ?? 'no-answer',
          usage: plan.usage === undefined ? null : plan.usage,
        }),
      );
    } else {
      const verdict = {
        gate: role,
        verdict: plan.kind === 'hold' ? 'HOLD' : 'SHIP',
        blockers:
          plan.kind === 'hold'
            ? (plan.blockers ?? [{ rule: 'fixture-rule', note: 'held by fixture' }])
            : [],
        advisories: [],
        evidence: [],
        headSha: plan.headSha ?? fixture.head,
      };
      const text = `prose for a human\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`;
      await writeFile(
        outPath,
        JSON.stringify({
          role,
          headSha: fixture.head,
          text,
          model: 'fixture-model',
          usage: plan.usage === undefined ? DEFAULT_USAGE : plan.usage,
        }),
      );
    }
    recordCleanCheckResult(call, fixture.now());
    return { code: 0, stdout: '', stderr: '' };
  };
  return { handler, outPaths, dirExistedBeforeWrite };
};

/** Mirrors `verdict.mjs check <report> <role>` closely enough to prove the
 * wiring: reads the report file the module wrote, extracts the fenced block
 * reviewer-dispatch's own `text` carried, and echoes it back parsed. */
const extractVerdictFromReport = (text: string): Record<string, unknown> | null => {
  const match = text.match(/```json\n([\s\S]*?)\n```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1] ?? '') as Record<string, unknown>;
  } catch {
    return null;
  }
};

const verdictCheckHandler = (): Handler => async (call) => {
  const idx = call.args.indexOf('check');
  const reportFile = idx === -1 ? undefined : call.args[idx + 1];
  const role = idx === -1 ? undefined : call.args[idx + 2];
  if (!reportFile) return { code: 1, stdout: '', stderr: 'verdict: no report file given\n' };
  let text: string;
  try {
    text = await readFile(reportFile, 'utf8');
  } catch {
    return { code: 1, stdout: '', stderr: `verdict: could not read ${reportFile}\n` };
  }
  const parsed = extractVerdictFromReport(text);
  if (!parsed) return { code: 1, stdout: '', stderr: 'verdict: no fenced json block\n' };
  if (role !== undefined && parsed.gate !== role) {
    return { code: 1, stdout: '', stderr: 'verdict: the block names a different gate\n' };
  }
  return { code: 0, stdout: `${JSON.stringify(parsed, null, 2)}\n`, stderr: '' };
};

type Fixture = {
  repoRoot: string;
  item: string;
  itemText: string;
  branch: string;
  base: string;
  head: string;
  gateRunDir: string;
  config: Record<string, unknown>;
  configPath: string;
  now: () => string;
};

const defaultHandlers = (
  fixture: Fixture,
  opts: {
    reviewers?: string[];
    reviewerPlan?: (role: string, attempt: number) => ReviewerPlan;
    gitDiffChangedPaths?: string[];
  } = {},
) => {
  const reviewers = opts.reviewers ?? ['code-reviewer'];
  const reviewerFixture = { handler: makeReviewerHandler(fixture, opts.reviewerPlan) };
  const handlers: Record<string, Handler> = {
    'gate-round-check': async () => ({
      code: 0,
      stdout: `gate round precheck on ${fixture.branch}: 0 of 3 spent.\n`,
      stderr: '',
    }),
    'duplicate-work': async () => ({
      code: 0,
      stdout: `${JSON.stringify({ ticket: fixture.item, verdict: 'clean', matches: [], sources: [] })}\n`,
      stderr: '',
    }),
    revalidate: async () => ({
      code: 0,
      stdout: `${JSON.stringify({ action: 'continue' })}\n`,
      stderr: '',
    }),
    'decision-router': async () => ({
      code: 0,
      stdout: `${JSON.stringify({ lane: 'model', reviewers, risks: [], why: 'fixture', gates: [] })}\n`,
      stderr: '',
    }),
    'git-diff': async () => ({
      code: 0,
      stdout: (opts.gitDiffChangedPaths ?? []).map((p) => `${p}\0`).join(''),
      stderr: '',
    }),
    // A clean checkout by default (point 6): empty porcelain output.
    'git-status': async () => ({ code: 0, stdout: '', stderr: '' }),
    'gate-round-reserve': async () => ({
      code: 0,
      stdout: 'gate round reservation TKN-1 created.\n',
      stderr: '',
    }),
    'git-worktree-add': async () => ({ code: 0, stdout: '', stderr: '' }),
    'reviewer-launch': reviewerFixture.handler.handler,
    'verdict-check': verdictCheckHandler(),
    'git-ls-remote': async () => ({
      code: 0,
      stdout: `${fixture.head}\trefs/heads/${fixture.branch}\n`,
      stderr: '',
    }),
    'git-rev-parse-head': async () => ({ code: 0, stdout: `${fixture.head}\n`, stderr: '' }),
    'git-worktree-remove': async () => ({ code: 0, stdout: '', stderr: '' }),
    'gate-round-consume': async () => ({
      code: 0,
      stdout: 'gate round reservation TKN-1 consumed as round 1.\n',
      stderr: '',
    }),
    'gate-round-release': async () => ({
      code: 0,
      stdout: 'gate round reservation TKN-1 released.\n',
      stderr: '',
    }),
    'verdict-coverage': async () => ({
      code: 0,
      stdout: 'verdict: coverage complete\n',
      stderr: '',
    }),
  };
  return { handlers, reviewer: reviewerFixture.handler };
};

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await removeFixture(dir);
});

const baseParams = async (overrides: Partial<Fixture> = {}): Promise<Fixture> => {
  const root = await mkdtemp(path.join(tmpdir(), 'gate-round-unit-'));
  roots.push(root);
  const gateRunDir = path.join(root, 'run');
  await mkdir(gateRunDir, { recursive: true });
  return {
    repoRoot: path.join(root, 'repo'),
    item: 'RP-1',
    itemText: 'RP-1: do the thing',
    branch: 'runner/RP-1-abc',
    base: 'origin/master',
    head: HEAD,
    gateRunDir,
    config: { permissionMode: 'auto', maxTurns: 5, timeoutS: 30, graceS: 17 },
    configPath: path.join(root, 'runner.json'),
    now: makeClock(),
    ...overrides,
  };
};

const readJournal = async (runDir: string) => {
  const mod = (await import(pathToFileURL(journalModule).href)) as {
    readRun: (input: { runDir: string }) => {
      decisions: Array<Record<string, unknown>>;
      events: Array<Record<string, unknown>>;
    };
  };
  return mod.readRun({ runDir });
};

// =============================================================================
// 1. Order
// =============================================================================

describe('RP-620 gate-round: order', () => {
  it('runs gate-round --check, duplicate-work, revalidate, router, --reserve, consumes the reservation, THEN the reviewer, then checks coverage — the round is counted before any reviewer starts', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    const order = calls
      .map((c) => c.label)
      .filter((label) =>
        [
          'gate-round-check',
          'duplicate-work',
          'revalidate',
          'decision-router',
          'gate-round-reserve',
          'gate-round-consume',
          'reviewer-launch',
          'verdict-coverage',
        ].includes(label),
      );
    expect(order).toEqual([
      'gate-round-check',
      'duplicate-work',
      'revalidate',
      'decision-router',
      'gate-round-reserve',
      'gate-round-consume',
      'reviewer-launch',
      'verdict-coverage',
    ]);

    const consumeIndex = calls.findIndex((c) => c.label === 'gate-round-consume');
    const launchIndex = calls.findIndex((c) => c.label === 'reviewer-launch');
    expect(consumeIndex).toBeGreaterThanOrEqual(0);
    expect(launchIndex).toBeGreaterThan(consumeIndex);
  });

  it('a failed consume is a hold naming gate-round-failed, with no reviewer started', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const message = 'the reservation vanished underneath this run';
    handlers['gate-round-consume'] = async () => ({ code: 1, stdout: '', stderr: `${message}\n` });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('gate-round-failed');
    expect(JSON.stringify(result)).toContain(message);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('a reviewer launch that throws never releases the reservation — the round stays counted', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['reviewer-launch'] = async () => {
      throw new Error('boom: the launcher process could not even start');
    };
    const { run, countOf } = makeFakeRun(handlers);

    await expect(runGateRound({ ...fixture, run })).rejects.toThrow('boom');
    expect(countOf('gate-round-release')).toBe(0);
  });

  it('starts every rig script from the reviewed checkout, and never passes --config to queue/index.mjs', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const gateRoundCalls = calls.filter((c) => c.label.startsWith('gate-round-'));
    expect(gateRoundCalls.length).toBeGreaterThan(0);
    for (const call of gateRoundCalls) {
      expect(flagValue(call.args, '--config')).toBeUndefined();
    }

    const scriptsPrefix = path.join(fixture.repoRoot, '.claude', 'scripts') + path.sep;
    const ownScriptLabels = [
      'gate-round-check',
      'gate-round-reserve',
      'gate-round-consume',
      'duplicate-work',
      'revalidate',
      'decision-router',
      'reviewer-launch',
      'verdict-check',
      'verdict-coverage',
    ];
    for (const label of ownScriptLabels) {
      for (const call of calls.filter((c) => c.label === label)) {
        expect(call.args[0]?.startsWith(scriptsPrefix)).toBe(true);
      }
    }

    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    const dispatchIndex = launch.args.findIndex((a) => a.endsWith('reviewer-dispatch.mjs'));
    expect(dispatchIndex).toBeGreaterThan(-1);
    expect(launch.args[dispatchIndex]!.startsWith(scriptsPrefix)).toBe(true);
    // reviewer-dispatch keeps its own --config: the RUNNER config, not queue.json.
    expect(flagValue(launch.args, '--config')).toBe(fixture.configPath);
  });

  it('never passes --authorized to any call, on the ordinary success path', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    for (const call of calls) expect(call.args).not.toContain('--authorized');
  });

  it('journals the launched set (reviewer-fan-out) and the parsed verdict, in the real run journal', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });
    expect(result.result).toBe('ship');

    const { decisions } = await readJournal(fixture.gateRunDir);
    const fanOut = decisions.find((d) => d.gate === 'reviewer-fan-out');
    expect(fanOut).toBeDefined();
    expect(fanOut).toMatchObject({ verdict: 'launched', headSha: fixture.head });
    expect(fanOut!.reviewers).toContain('code-reviewer');

    const reviewerVerdict = decisions.find((d) => d.gate === 'code-reviewer');
    expect(reviewerVerdict).toBeDefined();
    expect(reviewerVerdict).toMatchObject({ verdict: 'SHIP', headSha: fixture.head });
  });
});

// =============================================================================
// 1a. point 1 — the default fake launcher writes a clean check-result
// =============================================================================

describe('RP-620 gate-round: the default fake launcher writes a clean check-result, like the real check-run', () => {
  it("writes a clean check-result event into the launch's own RIG_RUN_DIR before resolving", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });
    expect(result.result).toBe('ship');

    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    const launchRunDir = launch.env?.RIG_RUN_DIR;
    expect(launchRunDir).toBeDefined();
    const { events } = await readJournal(launchRunDir!);
    const checkResult = events.find((e) => e.kind === 'check-result');
    expect(checkResult).toBeDefined();
    expect((checkResult as { data: unknown }).data).toEqual({
      survivors: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });
  });
});

// =============================================================================
// 1b. the checkout bound (repoRoot must already be at `head`)
// =============================================================================

describe('RP-620 gate-round: the checkout must already be at head', () => {
  it.each([
    ['a different HEAD', { code: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' }],
    ['a failed rev-parse', { code: 128, stdout: '', stderr: 'not a git repository\n' }],
  ])('%s is a hold naming checkout-mismatch, before any reservation', async (_name, answer) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-rev-parse-head'] = async () => answer;
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-mismatch');
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });
});

// =============================================================================
// 2. gate-round --check / --reserve exit codes
// =============================================================================

describe('RP-620 gate-round: the round-cap precheck and reservation', () => {
  it.each<['--check' | '--reserve', string]>([
    ['--check', 'gate-round-check'],
    ['--reserve', 'gate-round-reserve'],
  ])(
    'exit 2 from %s is a hold naming gate-round-cap, with no reviewer started',
    async (_flag, label) => {
      const fixture = await baseParams();
      const { handlers } = defaultHandlers(fixture);
      handlers[label] = async () => ({ code: 2, stdout: '', stderr: 'GATE ROUNDS EXHAUSTED\n' });
      const { run, countOf } = makeFakeRun(handlers);

      const result = await runGateRound({ ...fixture, run });

      expect(result.result).toBe('hold');
      expect(result.reason).toBe('gate-round-cap');
      expect(countOf('reviewer-launch')).toBe(0);
    },
  );

  it.each<['--check' | '--reserve', string]>([
    ['--check', 'gate-round-check'],
    ['--reserve', 'gate-round-reserve'],
  ])(
    'exit 1 from %s is a hold naming gate-round-failed, carrying the message',
    async (_flag, label) => {
      const fixture = await baseParams();
      const { handlers } = defaultHandlers(fixture);
      const message = 'a bad .claude/queue.json for this fixture';
      handlers[label] = async () => ({ code: 1, stdout: '', stderr: `${message}\n` });
      const { run, countOf } = makeFakeRun(handlers);

      const result = await runGateRound({ ...fixture, run });

      expect(result.result).toBe('hold');
      expect(result.reason).toBe('gate-round-failed');
      expect(JSON.stringify(result)).toContain(message);
      expect(countOf('reviewer-launch')).toBe(0);
    },
  );
});

// =============================================================================
// 3. duplicate-work / revalidate / router / empty reviewer list
// =============================================================================

describe('RP-620 gate-round: the precondition chain before any reservation', () => {
  it('duplicate-work non-zero is a hold naming duplicate-work, and nothing after it runs', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['duplicate-work'] = async () => ({ code: 2, stdout: '', stderr: 'duplicate\n' });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('duplicate-work');
    expect(countOf('revalidate')).toBe(0);
    expect(countOf('decision-router')).toBe(0);
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('revalidate non-zero is a hold naming revalidation, and routing/reservation never run', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers.revalidate = async () => ({ code: 2, stdout: '', stderr: 'revalidation held\n' });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('revalidation');
    expect(countOf('decision-router')).toBe(0);
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('a router exit 1 is a hold naming route-failed, and reservation never runs', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['decision-router'] = async () => ({
      code: 1,
      stdout: '',
      stderr: 'could not route\n',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('route-failed');
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('unreadable router output (exit 0, unparseable stdout) is a hold naming route-failed', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['decision-router'] = async () => ({
      code: 0,
      stdout: 'not json at all {{{',
      stderr: '',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('route-failed');
    expect(countOf('gate-round-reserve')).toBe(0);
  });

  it('an empty routed reviewer list is a hold naming no-reviewers — this slice never ships an unreviewed diff', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['decision-router'] = async () => ({
      code: 0,
      stdout: `${JSON.stringify({ lane: 'deterministic', reviewers: [], risks: [], why: 'fixture', gates: [] })}\n`,
      stderr: '',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('no-reviewers');
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });
});

// =============================================================================
// 4. gate-config-changed, before any reservation
// =============================================================================

describe('RP-620 gate-round: a changed gate configuration refuses before reservation', () => {
  it.each([
    ['.claude/settings.json'],
    ['.claude/settings.local.json'],
    ['.claude/hooks/new-hook.mjs'],
    ['.claude/scripts/new-script.mjs'],
    ['.claude/agents/new-agent.md'],
    ['.claude/queue.json'],
    ['.claude/runner.json'],
    ['.claude/subagent-routing.json'],
    ['.claude/hooks/quo"ted.mjs'],
    ['.Claude/Settings.json'],
  ])(
    'a base..head diff touching %s holds as gate-config-changed before any reservation',
    async (changedPath) => {
      const fixture = await baseParams();
      const { handlers } = defaultHandlers(fixture, { gitDiffChangedPaths: [changedPath] });
      const { run, countOf } = makeFakeRun(handlers);

      const result = await runGateRound({ ...fixture, run });

      expect(result.result).toBe('hold');
      expect(result.reason).toBe('gate-config-changed');
      expect(countOf('gate-round-reserve')).toBe(0);
      expect(countOf('reviewer-launch')).toBe(0);
    },
  );

  it('holds as gate-config-changed before any rig script starts', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      gitDiffChangedPaths: ['.claude/hooks/new-hook.mjs'],
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('gate-config-changed');
    expect(countOf('gate-round-check')).toBe(0);
    expect(countOf('duplicate-work')).toBe(0);
    expect(countOf('revalidate')).toBe(0);
    expect(countOf('decision-router')).toBe(0);
  });

  it('reads the changed paths NUL-separated and without rename folding', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const diff = calls.find((c) => c.label === 'git-diff')!;
    expect(diff.args).toContain('-z');
    expect(diff.args).toContain('--no-renames');
  });

  it('a failed diff is a hold naming diff-failed, before any rig script starts', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-diff'] = async () => ({ code: 128, stdout: '', stderr: 'bad revision\n' });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('diff-failed');
    expect(countOf('gate-round-check')).toBe(0);
    expect(countOf('gate-round-reserve')).toBe(0);
  });

  it('a diff touching an ordinary source path does not trip this refusal', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { gitDiffChangedPaths: ['src/app.js'] });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
  });
});

// =============================================================================
// 4b. point 6 — the checkout must be clean before any rig script runs
// =============================================================================

describe('RP-620 gate-round: the checkout must be clean before any rig script runs', () => {
  it('a modified tracked .claude/scripts file holds as checkout-dirty, with no rig script spawned (real git)', async () => {
    const fixture = await baseParams();
    const dir = fixture.repoRoot;
    await mkdir(dir, { recursive: true });
    const realGit = (args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@example.invalid',
          '-c',
          'user.name=t',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
    realGit(['init', '-q', '-b', 'master']);
    await mkdir(path.join(dir, '.claude', 'scripts'), { recursive: true });
    await writeFile(path.join(dir, '.claude', 'scripts', 'queue-index.mjs'), 'export default 1;\n');
    realGit(['add', '-A']);
    realGit(['commit', '-q', '-m', 'seed']);
    const head = realGit(['rev-parse', 'HEAD']);
    // Dirty a tracked rig script, without committing.
    await writeFile(path.join(dir, '.claude', 'scripts', 'queue-index.mjs'), 'export default 2;\n');

    const { handlers } = defaultHandlers({ ...fixture, head, base: head });
    const fake = makeFakeRun(handlers);
    // Only the checks this test actually needs real git for (diff,
    // rev-parse, status) go to real git; every other call — including
    // ls-remote and worktree-add, for which this scratch repo has no
    // remote and no second commit — stays faked, same as every other test
    // in this file.
    const REAL_GIT_LABELS = new Set(['git-diff', 'git-rev-parse-head', 'git-status']);
    const run: RunFn = async (file, args, opts = {}) => {
      if (file === 'git' && REAL_GIT_LABELS.has(classifyCall(file, args))) {
        try {
          const stdout = execFileSync(file, args, {
            cwd: opts.cwd,
            env: opts.env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          return { code: 0, stdout, stderr: '' };
        } catch (error) {
          const err = error as {
            status?: number | null;
            stdout?: Buffer | string;
            stderr?: Buffer | string;
          };
          return {
            code: err.status ?? 1,
            stdout: (err.stdout ?? '').toString(),
            stderr: (err.stderr ?? '').toString(),
          };
        }
      }
      return fake.run(file, args, opts);
    };

    const result = await runGateRound({ ...fixture, head, base: head, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-dirty');
    expect(fake.countOf('gate-round-check')).toBe(0);
    expect(fake.countOf('duplicate-work')).toBe(0);
    expect(fake.countOf('decision-router')).toBe(0);
    expect(fake.countOf('reviewer-launch')).toBe(0);
  });

  it('a new untracked file under .claude/scripts holds as checkout-dirty, with no rig script spawned', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-status'] = async () => ({
      code: 0,
      stdout: '?? .claude/scripts/new.mjs\0',
      stderr: '',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-dirty');
    expect(countOf('gate-round-check')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('a modified ordinary (non-script) tracked file also holds as checkout-dirty — not scoped to gate-config paths', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-status'] = async () => ({ code: 0, stdout: ' M src/app.js\0', stderr: '' });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-dirty');
    expect(countOf('gate-round-check')).toBe(0);
  });

  it('a failed git status holds as checkout-dirty, naming what it printed', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const message = 'fatal: not a git repository';
    handlers['git-status'] = async () => ({ code: 128, stdout: '', stderr: `${message}\n` });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-dirty');
    expect(JSON.stringify(result.blockers)).toContain(message);
    expect(countOf('gate-round-check')).toBe(0);
  });

  it('a timed-out git status holds as checkout-dirty too', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-status'] = async () => ({ code: 0, stdout: '', stderr: '', timedOut: true });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-dirty');
    expect(countOf('gate-round-check')).toBe(0);
  });

  it('reads the status NUL-separated, every tracked and untracked change', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const status = calls.find((c) => c.label === 'git-status');
    expect(status).toBeDefined();
    expect(status!.args).toContain('--porcelain=v1');
    expect(status!.args).toContain('-z');
    expect(status!.args).toContain('--untracked-files=all');
  });
});

// =============================================================================
// 5. the detached review worktree
// =============================================================================

describe('RP-620 gate-round: the detached review worktree', () => {
  it('creates a detached worktree at head, outside repoRoot, before launching any reviewer', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const add = calls.find((c) => c.label === 'git-worktree-add');
    expect(add).toBeDefined();
    expect(add!.args).toContain('--detach');
    expect(add!.args).toContain(fixture.head);
    const targetPath = add!.args[add!.args.indexOf('--detach') + 1];
    expect(targetPath!.startsWith(fixture.repoRoot)).toBe(false);

    const addIndex = calls.indexOf(add!);
    const launchIndex = calls.findIndex((c) => c.label === 'reviewer-launch');
    expect(launchIndex).toBeGreaterThan(addIndex);
  });

  it('removes the worktree once the round finishes, on the ship path', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls, countOf } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    expect(countOf('git-worktree-remove')).toBe(1);
    const add = calls.find((c) => c.label === 'git-worktree-add')!;
    const remove = calls.find((c) => c.label === 'git-worktree-remove')!;
    const addedPath = add.args[add.args.indexOf('--detach') + 1];
    expect(remove.args).toContain(addedPath);
  });

  it('still removes the worktree when a reviewer launch throws', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['reviewer-launch'] = async () => {
      throw new Error('boom: the launcher process could not even start');
    };
    const { run, countOf } = makeFakeRun(handlers);

    await expect(runGateRound({ ...fixture, run })).rejects.toThrow('boom');
    expect(countOf('git-worktree-remove')).toBe(1);
  });

  it('starts each reviewer through check-run.mjs around reviewer-dispatch.mjs, with config.timeoutS, config.graceS (not a constant), the repoRoot agents dir, and a fresh --out directory', async () => {
    const fixture = await baseParams({
      config: { permissionMode: 'auto', maxTurns: 5, timeoutS: 42, graceS: 29 },
    });
    const { handlers, reviewer } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    expect(launch.args).toContain('--timeout');
    expect(launch.args[launch.args.indexOf('--timeout') + 1]).toBe('42');
    expect(launch.args).toContain('--grace');
    expect(launch.args[launch.args.indexOf('--grace') + 1]).toBe('29');
    expect(launch.args).toContain('--agents-dir');
    expect(launch.args[launch.args.indexOf('--agents-dir') + 1]).toBe(
      path.join(fixture.repoRoot, '.claude', 'agents'),
    );
    expect(reviewer.dirExistedBeforeWrite).toEqual([true]);
  });
});

// =============================================================================
// 5b. every git call: the safe-flags prefix and the git child timeout
// =============================================================================

describe('RP-620 gate-round: git calls carry the session-safe flags and a bounded timeout', () => {
  it('every git call carries a leading -c core.hooksPath=<value> override, before its subcommand', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const gitCalls = calls.filter((c) => GIT_LABELS.includes(c.label));
    expect(gitCalls.length).toBeGreaterThan(0);
    for (const call of gitCalls) {
      expect(hooksPathOverrideOf(call.args)).toBeDefined();
    }
  });

  it("the worktree add carries a core.hooksPath override, so it never runs the checkout's own post-checkout hook", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const add = calls.find((c) => c.label === 'git-worktree-add')!;
    const hooksPath = hooksPathOverrideOf(add.args);
    expect(hooksPath).toBeDefined();
    expect(hooksPath).not.toBe(path.join(fixture.repoRoot, '.git', 'hooks'));
  });

  it('every git call receives opts.timeoutMs equal to the real GIT_CHILD_TIMEOUT_MS', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const gitCalls = calls.filter((c) => GIT_LABELS.includes(c.label));
    expect(gitCalls.length).toBeGreaterThan(0);
    for (const call of gitCalls) {
      expect(call.timeoutMs).toBe(GIT_CHILD_TIMEOUT_MS);
    }
  });

  it('a timed-out ls-remote (timedOut: true) is a hold naming head-unreadable, even when its stdout looks like a match', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-ls-remote'] = async () => ({
      code: 0,
      stdout: `${fixture.head}\trefs/heads/${fixture.branch}\n`,
      stderr: '',
      timedOut: true,
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-unreadable');
  });
});

// =============================================================================
// 6. the reviewer's environment
// =============================================================================

describe('RP-620 gate-round: the reviewer never receives the gate run directory or the reservation token', () => {
  it("gives the launch its own run directory, never the round's, and no reservation token", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    const env = launch.env ?? {};
    expect(env.RIG_RUN_DIR).toBeDefined();
    expect(env.RIG_RUN_DIR).not.toBe(fixture.gateRunDir);
    for (const value of Object.values(env)) {
      expect(value).not.toBe('TKN-1');
    }
  });
});

// =============================================================================
// 7. the prompt
// =============================================================================

describe('RP-620 gate-round: the reviewer prompt', () => {
  it('is exactly the item text, the change to review and the verdict shape', async () => {
    const fixture = await baseParams({ itemText: 'RP-1: a distinctive item description' });
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    const promptFile = flagValue(launch.args, '--prompt-file');
    expect(promptFile).toBeDefined();
    const prompt = await readFile(promptFile!, 'utf8');

    expect(prompt).toBe(
      [
        fixture.itemText,
        `Review, as the code-reviewer gate, what ${fixture.head} adds since its merge base with ${fixture.base} in this checkout.`,
        'End your report with exactly one fenced ```json code block naming your gate and a verdict of SHIP or HOLD, every blocker with a rule and a note, and the headSha you reviewed:',
        `{"gate": "code-reviewer", "verdict": "SHIP|HOLD", "blockers": [], "advisories": [], "evidence": [], "headSha": "${fixture.head}"}`,
      ].join('\n\n'),
    );
  });
});

// =============================================================================
// 8. incomplete answers are relaunched once, then terminal
// =============================================================================

describe('RP-620 gate-round: an incomplete reviewer answer is relaunched once', () => {
  it('relaunches the same reviewer once, and ships if the retry answers', async () => {
    const fixture = await baseParams();
    const { handlers, reviewer } = defaultHandlers(fixture, {
      reviewerPlan: (_role, attempt) => (attempt === 1 ? { kind: 'incomplete' } : { kind: 'ship' }),
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect(countOf('reviewer-launch')).toBe(2);
    // the round is counted once, despite two launches of the same reviewer
    expect(countOf('gate-round-reserve')).toBe(1);
    expect(countOf('gate-round-consume')).toBe(1);
    expect(new Set(reviewer.outPaths).size).toBe(2); // a fresh --out directory per launch
  });

  it('is terminal when the retry is also incomplete: result incomplete, reason reviewer-incomplete, naming the role', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: () => ({ kind: 'incomplete' }),
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('incomplete');
    expect(result.reason).toBe('reviewer-incomplete');
    expect(JSON.stringify(result)).toContain('code-reviewer');
    expect(countOf('reviewer-launch')).toBe(2); // never a third attempt
  });
});

// =============================================================================
// 8b. points 2–3 — an unclean check-result holds, even beside a complete SHIP
// =============================================================================

/** Writes the `--out` SHIP record `reviewer-dispatch.mjs` would, with no
 * `check-result` write of its own — the caller decides what (if anything)
 * check-run reports for this launch. */
const writeShipRecordOnly = async (fixture: Fixture, call: RunCall) => {
  const role = flagValue(call.args, '--role')!;
  const outPath = flagValue(call.args, '--out')!;
  await mkdir(path.dirname(outPath), { recursive: true });
  const verdict = {
    gate: role,
    verdict: 'SHIP',
    blockers: [],
    advisories: [],
    evidence: [],
    headSha: fixture.head,
  };
  const text = `prose for a human\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`;
  await writeFile(
    outPath,
    JSON.stringify({
      role,
      headSha: fixture.head,
      text,
      model: 'fixture-model',
      usage: DEFAULT_USAGE,
    }),
  );
};

describe('RP-620 gate-round: an unclean check-result holds, even beside a complete SHIP', () => {
  it('no check-result at all holds as reviewer-unclean, naming no-report — with no retry and no later reviewer', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    handlers['reviewer-launch'] = async (call) => {
      await writeShipRecordOnly(fixture, call);
      // Deliberately no check-result event: simulates check-run writing none.
      return { code: 0, stdout: '', stderr: '' };
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-unclean');
    expect(result.stop).not.toBe(true);
    expect(result.blockers).toHaveLength(1);
    expect(result.blockers[0]).toMatchObject({ rule: 'reviewer', role: 'code-reviewer' });
    expect(result.blockers[0].note).toMatch(/no-report/);
    expect(countOf('reviewer-launch')).toBe(1); // no retry, no second reviewer
    expect(result.usage).toHaveLength(1);
    expect(result.usage[0]).toMatchObject({ role: 'code-reviewer' });
  });

  it('a found-reaped check-result holds as reviewer-unclean too, naming found-reaped', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    handlers['reviewer-launch'] = async (call) => {
      await writeShipRecordOnly(fixture, call);
      const runDir = call.env?.RIG_RUN_DIR;
      if (!runDir) throw new Error('fixture: this test needs a launch-private RIG_RUN_DIR');
      recordEvent({
        runDir,
        kind: 'check-result',
        data: {
          survivors: {
            status: 'found',
            pids: ['123'],
            reaped: ['123'],
            remaining: [],
            processGroupEmpty: true,
            outputFileScan: 'complete',
          },
        },
        now: fixture.now(),
      });
      return { code: 0, stdout: '', stderr: '' };
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-unclean');
    expect(result.stop).not.toBe(true);
    expect(result.blockers).toHaveLength(1);
    expect(result.blockers[0]).toMatchObject({ rule: 'reviewer', role: 'code-reviewer' });
    expect(result.blockers[0].note).toMatch(/found-reaped/);
    expect(countOf('reviewer-launch')).toBe(1);
  });
});

// =============================================================================
// 8c. point 5 — a clean check-result but a non-zero check-run exit is incomplete
// =============================================================================

describe('RP-620 gate-round: a non-zero check-run exit is incomplete, even beside a complete SHIP', () => {
  it('retries once, and ships when the retry exits 0', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewerPlan: () => ({ kind: 'ship' }) });
    const base = handlers['reviewer-launch']!;
    handlers['reviewer-launch'] = async (call, occurrence) => {
      const result = await base(call, occurrence);
      return occurrence === 1
        ? { ...result, code: 1, stderr: 'check-run: child exited 1\n' }
        : result;
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect(countOf('reviewer-launch')).toBe(2);
  });

  it('is terminal when both attempts exit non-zero: result incomplete, naming launch-exit', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewerPlan: () => ({ kind: 'ship' }) });
    const base = handlers['reviewer-launch']!;
    handlers['reviewer-launch'] = async (call, occurrence) => {
      const result = await base(call, occurrence);
      return { ...result, code: 1, stderr: 'check-run: child exited 1\n' };
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('incomplete');
    expect(result.reason).toBe('reviewer-incomplete');
    expect(JSON.stringify(result.blockers)).toMatch(/launch-exit/);
    expect(countOf('reviewer-launch')).toBe(2); // never a third attempt
  });
});

// =============================================================================
// 9. the remote head is re-read after each reviewer
// =============================================================================

describe('RP-620 gate-round: the remote head is checked after every reviewer', () => {
  // Point 7 adds a THIRD, earlier ls-remote check, before the reservation
  // (its own describe block below). Occurrence 1 here is that pre-reservation
  // check, so it is given a match — this block pins the per-reviewer checks
  // that come after it, unchanged in kind, just shifted by one occurrence.
  it("holds as head-moved once the second reviewer's post-check sees a different head, after both reviewers ran", async () => {
    const fixture = await baseParams();
    let lsRemoteCalls = 0;
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    handlers['git-ls-remote'] = async () => {
      lsRemoteCalls += 1;
      return {
        code: 0,
        stdout:
          lsRemoteCalls <= 2
            ? `${fixture.head}\trefs/heads/${fixture.branch}\n`
            : `${'d'.repeat(40)}\trefs/heads/${fixture.branch}\n`,
        stderr: '',
      };
    };
    const { run, calls, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-moved');
    expect(countOf('reviewer-launch')).toBe(2);
    expect(countOf('git-ls-remote')).toBe(3);

    const relevant = calls
      .map((c) => c.label)
      .filter((label) => label === 'reviewer-launch' || label === 'git-ls-remote');
    expect(relevant).toEqual([
      'git-ls-remote', // point 7: before the reservation
      'reviewer-launch',
      'git-ls-remote',
      'reviewer-launch',
      'git-ls-remote',
    ]);
  });

  it('stopping on head-moved before a later reviewer starts leaves no usage entry for it, and the result is never ship', async () => {
    const fixture = await baseParams();
    let lsRemoteCalls = 0;
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    handlers['git-ls-remote'] = async () => {
      lsRemoteCalls += 1;
      return {
        code: 0,
        stdout:
          lsRemoteCalls === 1
            ? `${fixture.head}\trefs/heads/${fixture.branch}\n` // point 7's pre-reservation check
            : `${'d'.repeat(40)}\trefs/heads/${fixture.branch}\n`,
        stderr: '',
      };
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.result).not.toBe('ship');
    expect(result.reason).toBe('head-moved');
    expect(countOf('reviewer-launch')).toBe(1);
    expect(result.usage).toHaveLength(1);
    expect(result.usage.some((u: { role: string }) => u.role === 'prose-reviewer')).toBe(false);
  });
});

// =============================================================================
// 8d. point 7 — the remote head is also checked before the reservation
// =============================================================================

describe('RP-620 gate-round: the remote head is checked before the reservation too', () => {
  it('a remote head that has already moved holds as head-moved, before --reserve and before any launch', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-ls-remote'] = async () => ({
      code: 0,
      stdout: `${'d'.repeat(40)}\trefs/heads/${fixture.branch}\n`,
      stderr: '',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-moved');
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('an unreadable remote head holds as head-unreadable, before --reserve and before any launch', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-ls-remote'] = async () => ({ code: 128, stdout: '', stderr: 'no remote\n' });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-unreadable');
    expect(countOf('gate-round-reserve')).toBe(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });
});

describe('RP-620 gate-round: a remote head that cannot be read', () => {
  it.each([
    ['a failed ls-remote', { code: 128, stdout: '', stderr: 'no remote\n' }],
    ['a branch the remote no longer has', { code: 0, stdout: '', stderr: '' }],
  ])('%s is a hold naming head-unreadable, never a ship', async (_name, answer) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-ls-remote'] = async () => answer;
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-unreadable');
  });
});

// =============================================================================
// 10. HOLD verdicts
// =============================================================================

describe('RP-620 gate-round: a HOLD verdict from one reviewer does not stop the others', () => {
  it('launches every reviewer, holds as reviewer-hold, and collects blockers from every reviewer that held', async () => {
    const fixture = await baseParams();
    const { handlers, reviewer } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
      reviewerPlan: (role) =>
        role === 'code-reviewer'
          ? { kind: 'hold', blockers: [{ rule: 'x', note: 'code-reviewer held this' }] }
          : { kind: 'ship' },
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(countOf('reviewer-launch')).toBe(2); // the SHIP reviewer still ran
    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-hold');
    expect(JSON.stringify(result.blockers)).toContain('code-reviewer held this');
    void reviewer;
  });

  it('a verdict naming another commit is never read as a SHIP', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: () => ({ kind: 'ship', headSha: 'd'.repeat(40) }),
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).not.toBe('ship');
  });

  it('an abbreviated headSha of the same commit (a valid short prefix) is not stale', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: () => ({ kind: 'ship', headSha: fixture.head.slice(0, 10) }),
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
  });

  it('a BLOCKING_VERDICTS word other than HOLD still holds, for a role the shared GATE_VOCABULARY does not name', async () => {
    expect(BLOCKING_VERDICTS).toContain('UNVERIFIABLE');
    const role = 'budget-reviewer'; // not a key in lib/verdict.mjs GATE_VOCABULARY
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewers: [role] });
    handlers['reviewer-launch'] = async (call) => {
      const outPath = flagValue(call.args, '--out')!;
      const verdict = {
        gate: role,
        verdict: 'UNVERIFIABLE',
        blockers: [{ rule: 'x', note: 'budget could not be confirmed' }],
        advisories: [],
        evidence: [],
        headSha: fixture.head,
      };
      const text = `prose\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`;
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify({ role, headSha: fixture.head, text, usage: null }));
      return { code: 0, stdout: '', stderr: '' };
    };
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
  });

  it('a verdict with no headSha at all is a hold naming the role', async () => {
    const role = 'code-reviewer';
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewers: [role] });
    // A SHIP with no headSha is not flagged by the per-reviewer loop itself
    // (only `headSha !== head` is checked, and that requires headSha to be
    // present) — it is the real `verdict.mjs coverage` that classifies an
    // unattributed reviewer. This stands in for that script's refusal.
    handlers['reviewer-launch'] = async (call) => {
      const outPath = flagValue(call.args, '--out')!;
      const verdict = { gate: role, verdict: 'SHIP', blockers: [], advisories: [], evidence: [] };
      const text = `prose\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`;
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify({ role, headSha: fixture.head, text, usage: null }));
      return { code: 0, stdout: '', stderr: '' };
    };
    handlers['verdict-coverage'] = async () => ({
      code: 1,
      stdout: '',
      stderr: `verdict: ${role} never recorded a headSha for this run (unattributed)\n`,
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(JSON.stringify(result.blockers)).toContain(role);
  });
});

// =============================================================================
// 11. coverage
// =============================================================================

describe('RP-620 gate-round: coverage is checked even when every parsed verdict was SHIP', () => {
  it('a non-zero coverage exit is a hold naming not-covered, and runs with the gate run directory set', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['verdict-coverage'] = async () => ({
      code: 1,
      stdout: '',
      stderr: 'verdict: the fan-out is not covered\n',
    });
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('not-covered');
    const coverage = calls.find((c) => c.label === 'verdict-coverage')!;
    expect(coverage.env?.RIG_RUN_DIR).toBe(fixture.gateRunDir);
  });
});

// =============================================================================
// 12. ship only when everything passed; usage per launch
// =============================================================================

describe('RP-620 gate-round: ship only when every step passed, and usage is returned per launch', () => {
  it('ships, naming the routed reviewer and its usage', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect(result.reviewers).toContain('code-reviewer');
    expect(Array.isArray(result.usage)).toBe(true);
    const entry = result.usage.find((u: { role?: string }) => u.role === 'code-reviewer');
    expect(entry).toBeDefined();
    expect((entry as { usage: unknown }).usage).toEqual(DEFAULT_USAGE);
  });

  it('keeps a usage entry for a failed launch (usage null), alongside the successful retry', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: (_role, attempt) =>
        attempt === 1
          ? { kind: 'incomplete', reason: 'claude-not-started', usage: null }
          : { kind: 'ship' },
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect(result.usage).toHaveLength(2);
    expect(result.usage.some((u: { usage: unknown }) => u.usage === null)).toBe(true);
    expect(
      result.usage.some(
        (u: { usage: unknown }) => JSON.stringify(u.usage) === JSON.stringify(DEFAULT_USAGE),
      ),
    ).toBe(true);
    for (const entry of result.usage)
      expect((entry as { role: string }).role).toBe('code-reviewer');
  });
});

describe('RP-620 gate-round: one reviewer cannot affect the next', () => {
  it('gives every launch its own worktree and removes each of them', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
      reviewerPlan: (role, attempt) =>
        role === 'code-reviewer' && attempt === 1 ? { kind: 'incomplete' } : { kind: 'ship' },
    });
    const { run, callsFor } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    const cwds = callsFor('reviewer-launch').map((c) => c.cwd);
    expect(cwds).toHaveLength(3);
    expect(new Set(cwds).size).toBe(3);
    const removed = callsFor('git-worktree-remove').map((c) => c.args.at(-1));
    expect(removed.sort()).toEqual([...cwds].sort());
  });

  it('a worktree that cannot be made after a launch holds and never releases the reservation', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    handlers['git-worktree-add'] = async (_call, occurrence) => ({
      code: occurrence === 1 ? 0 : 128,
      stdout: '',
      stderr: occurrence === 1 ? '' : 'no space left\n',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result).toMatchObject({ result: 'hold', reason: 'worktree-failed' });
    expect(countOf('reviewer-launch')).toBe(1);
    expect(countOf('gate-round-release')).toBe(0);
  });

  it('releases the reservation when the first worktree cannot be made, before any launch', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-add'] = async () => ({ code: 128, stdout: '', stderr: 'no space\n' });
    const { run, calls, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result).toMatchObject({ result: 'hold', reason: 'worktree-failed' });
    expect(countOf('gate-round-release')).toBe(1);
    expect(calls.find((c) => c.label === 'gate-round-release')!.timeoutMs).toBeGreaterThan(0);
    expect(countOf('reviewer-launch')).toBe(0);
  });

  // Point 8: when the release that follows a lost first worktree itself
  // fails, the hold must say the reservation may still be held — today it
  // is a silent `.catch(() => {})`, so neither blocker exists.
  it('a non-zero --release after a lost first worktree also says the reservation may still be held', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-add'] = async () => ({ code: 128, stdout: '', stderr: 'no space\n' });
    handlers['gate-round-release'] = async () => ({
      code: 1,
      stdout: '',
      stderr: 'release failed\n',
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result).toMatchObject({ result: 'hold', reason: 'worktree-failed' });
    const text = JSON.stringify(result.blockers);
    expect(text).toContain('review worktree');
    expect(text).toMatch(/reservation/i);
    expect(text).toMatch(/held/i);
  });

  it('a --release that rejects after a lost first worktree also says the reservation may still be held', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-add'] = async () => ({ code: 128, stdout: '', stderr: 'no space\n' });
    handlers['gate-round-release'] = async () => {
      throw new Error('release: ECONNRESET');
    };
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result).toMatchObject({ result: 'hold', reason: 'worktree-failed' });
    const text = JSON.stringify(result.blockers);
    expect(text).toMatch(/reservation/i);
    expect(text).toMatch(/held/i);
  });

  it('keeps the blockers already found when a later reviewer never answers', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
      reviewerPlan: (role) =>
        role === 'code-reviewer'
          ? { kind: 'hold', blockers: [{ rule: 'x', note: 'found first' }] }
          : { kind: 'incomplete' },
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.reason).toBe('reviewer-incomplete');
    expect(JSON.stringify(result.blockers)).toContain('found first');
    expect(JSON.stringify(result.blockers)).toContain('prose-reviewer');
  });

  it('git reads ignore replace refs', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const gitCalls = calls.filter((c) => c.label.startsWith('git-'));
    expect(gitCalls.length).toBeGreaterThan(0);
    for (const call of gitCalls) expect(call.env?.GIT_NO_REPLACE_OBJECTS).toBe('1');
  });
});

// =============================================================================
// 13. a stale or unattributed verdict is reviewer-stale, not reviewer-hold
// =============================================================================

describe('RP-620 gate-round: a stale or unattributed verdict is reviewer-stale, not reviewer-hold', () => {
  it('a verdict for another commit holds as reviewer-stale, naming the role', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: () => ({ kind: 'ship', headSha: 'd'.repeat(40) }),
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-stale');
    expect(JSON.stringify(result.blockers)).toContain('code-reviewer');
  });

  it('a verdict with no headSha at all holds as reviewer-stale, naming the role, before the coverage check ever runs', async () => {
    const role = 'code-reviewer';
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewers: [role] });
    handlers['reviewer-launch'] = async (call) => {
      const outPath = flagValue(call.args, '--out')!;
      const verdict = { gate: role, verdict: 'SHIP', blockers: [], advisories: [], evidence: [] };
      const text = `prose\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`;
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify({ role, headSha: fixture.head, text, usage: null }));
      recordCleanCheckResult(call, fixture.now());
      return { code: 0, stdout: '', stderr: '' };
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-stale');
    expect(JSON.stringify(result.blockers)).toContain(role);
    expect(countOf('verdict-coverage')).toBe(0);
  });

  it('a HOLD about another commit is stale too, and keeps its findings', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewers: ['code-reviewer'] });
    handlers['reviewer-launch'] = async (call) => {
      const verdict = {
        gate: 'code-reviewer',
        verdict: 'HOLD',
        blockers: [{ rule: 'x', note: 'found elsewhere' }],
        advisories: [],
        evidence: [],
        headSha: 'd'.repeat(40),
      };
      const text = `prose\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`;
      await writeFile(
        flagValue(call.args, '--out')!,
        JSON.stringify({ role: 'code-reviewer', headSha: fixture.head, text, usage: null }),
      );
      recordCleanCheckResult(call, fixture.now());
      return { code: 0, stdout: '', stderr: '' };
    };
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.reason).toBe('reviewer-stale');
    expect(JSON.stringify(result.blockers)).toContain('found elsewhere');
  });

  it('a genuine HOLD on this commit wins the reason over a stale sibling, and keeps both blockers', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['stale-reviewer', 'code-reviewer'],
      reviewerPlan: (role) =>
        role === 'stale-reviewer'
          ? { kind: 'ship', headSha: 'd'.repeat(40) }
          : { kind: 'hold', blockers: [{ rule: 'x', note: 'a genuine finding' }] },
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-hold');
    expect(JSON.stringify(result.blockers)).toContain('a genuine finding');
    expect(JSON.stringify(result.blockers)).toContain('stale-reviewer');
  });
});

// =============================================================================
// 14. the result carries the consumed round number and cap
// =============================================================================

describe('RP-620 gate-round: the result carries the consumed round number and cap', () => {
  it('round is { number, max } read from the consume output, on the ship path', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['gate-round-consume'] = async () => ({
      code: 0,
      stdout:
        'gate round reservation TKN-1 consumed as round 2.\n' +
        `gate round 2 of 3 on ${fixture.branch}.\n`,
      stderr: '',
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect(result.round).toEqual({ number: 2, max: 3 });
  });

  it('reads every digit of the round number and the cap, for any digits', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['gate-round-consume'] = async () => ({
      code: 0,
      stdout: `round 9 of 9\ngate round 1023456789 of 9876543210 on ${fixture.branch}.\n`,
      stderr: '',
    });
    const { run } = makeFakeRun(handlers);

    expect((await runGateRound({ ...fixture, run })).round).toEqual({
      number: 1023456789,
      max: 9876543210,
    });
  });

  it('round is null before any round is consumed (an early hold)', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['gate-round-check'] = async () => ({ code: 2, stdout: '', stderr: 'exhausted\n' });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.round).toBeNull();
  });

  it('round stays { number, max } on a later hold (reviewer-hold), after the round is consumed', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: () => ({ kind: 'hold' }),
    });
    handlers['gate-round-consume'] = async () => ({
      code: 0,
      stdout:
        'gate round reservation TKN-1 consumed as round 1.\n' +
        `gate round 1 of 3 on ${fixture.branch}.\n`,
      stderr: '',
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.round).toEqual({ number: 1, max: 3 });
  });
});

// =============================================================================
// 15. check-run surviving processes stop the round
// =============================================================================

describe('RP-620 gate-round: check-run surviving processes stop the round', () => {
  it('a found survivor from check-run holds as reviewer-survivors, stop: true, with no later reviewer and no coverage check', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    const { recordEvent } = (await import(pathToFileURL(journalModule).href)) as {
      recordEvent: (input: Record<string, unknown>) => void;
    };
    handlers['reviewer-launch'] = async (call) => {
      // Point 3: check-run needs its own launch-private RIG_RUN_DIR (never
      // gateRunDir) to have anywhere to write its survivors report.
      const runDir = call.env?.RIG_RUN_DIR;
      if (!runDir) {
        throw new Error(
          'fixture: this test needs a launch-private RIG_RUN_DIR on the check-run env (point 3)',
        );
      }
      recordEvent({
        runDir,
        kind: 'check-result',
        data: {
          survivors: {
            status: 'found',
            pids: ['123'],
            reaped: [],
            remaining: ['123'],
            processGroupEmpty: false,
            outputFileScan: 'complete',
          },
        },
        now: fixture.now(),
      });
      return { code: 0, stdout: '', stderr: '' };
    };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-survivors');
    expect(result.stop).toBe(true);
    expect(countOf('reviewer-launch')).toBe(1);
    expect(countOf('verdict-coverage')).toBe(0);
  });
});

// =============================================================================
// 16. every rig script except the reviewer launch is bounded by checkTimeoutS
// =============================================================================

describe('RP-620 gate-round: an early hold says what the refused step printed', () => {
  it.each([
    ['git-diff', 'diff-failed'],
    ['duplicate-work', 'duplicate-work'],
    ['revalidate', 'revalidation'],
    ['decision-router', 'route-failed'],
  ])('%s', async (label, reason) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers[label] = async () => ({ code: 3, stdout: '', stderr: `why ${label} refused\n` });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.reason).toBe(reason);
    expect(JSON.stringify(result.blockers)).toContain(`why ${label} refused`);
  });
});

describe('RP-620 gate-round: every rig script except the reviewer launch is bounded by config.checkTimeoutS', () => {
  it.each([
    ['83 s when the config says so', { checkTimeoutS: 83 }, 83_000],
    ['300 s when it does not', {}, 300_000],
  ])('bounds every rig script but the reviewer at %s', async (_name, limit, timeoutMs) => {
    const fixture = await baseParams({
      config: { permissionMode: 'auto', maxTurns: 5, timeoutS: 30, graceS: 17, ...limit },
    });
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const boundedLabels = [
      'gate-round-check',
      'gate-round-reserve',
      'gate-round-consume',
      'duplicate-work',
      'revalidate',
      'decision-router',
      'verdict-check',
      'verdict-coverage',
    ];
    const boundedCalls = calls.filter((c) => boundedLabels.includes(c.label));
    expect(boundedCalls.length).toBeGreaterThan(0);
    for (const call of boundedCalls) {
      expect(call.timeoutMs).toBe(timeoutMs);
    }
    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    expect(launch.timeoutMs).toBeUndefined(); // bounded by check-run's own --timeout/--grace
  });

  it('a timed-out duplicate-work is a hold naming duplicate-work, never a pass', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['duplicate-work'] = async () => ({ code: 0, stdout: '', stderr: '', timedOut: true });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('duplicate-work');
  });

  it('a timed-out decision-router (exit 0, parseable stdout) is a hold naming route-failed, never a pass', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['decision-router'] = async () => ({
      code: 0,
      stdout: `${JSON.stringify({ lane: 'model', reviewers: ['code-reviewer'], risks: [], why: 'fixture', gates: [] })}\n`,
      stderr: '',
      timedOut: true,
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('route-failed');
    expect(countOf('gate-round-reserve')).toBe(0);
  });
});

// =============================================================================
// 17. blockers name their role; an incomplete blocker names its last reason
// =============================================================================

describe('RP-620 gate-round: blockers name their role; an incomplete blocker names its last reason', () => {
  it("each held reviewer's blockers are attributed to that role", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['alpha-reviewer', 'beta-reviewer'],
      reviewerPlan: (role) => ({
        kind: 'hold',
        blockers: [{ rule: 'x', note: role === 'alpha-reviewer' ? 'issue A' : 'issue B' }],
      }),
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    const blockerA = result.blockers.find((b: Record<string, unknown>) =>
      JSON.stringify(b).includes('issue A'),
    );
    const blockerB = result.blockers.find((b: Record<string, unknown>) =>
      JSON.stringify(b).includes('issue B'),
    );
    expect(blockerA).toBeDefined();
    expect(blockerB).toBeDefined();
    expect(JSON.stringify(blockerA)).toContain('alpha-reviewer');
    expect(JSON.stringify(blockerB)).toContain('beta-reviewer');
  });

  it("an incomplete reviewer's blocker carries the reason of its last attempt", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: (_role, attempt) => ({
        kind: 'incomplete',
        reason: attempt === 1 ? 'no-answer' : 'claude-not-started',
      }),
    });
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('incomplete');
    expect(JSON.stringify(result.blockers)).toContain('claude-not-started');
  });
});

// =============================================================================
// 18. the prompt names the change relative to the merge base
// =============================================================================

describe('RP-620 gate-round: the reviewer prompt names the change relative to the merge base', () => {
  it('says the change is what head adds since its merge base with base', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    await runGateRound({ ...fixture, run });

    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    const promptFile = flagValue(launch.args, '--prompt-file')!;
    const prompt = await readFile(promptFile, 'utf8');

    expect(prompt.toLowerCase()).toMatch(/merge base/);
  });
});

// =============================================================================
// Exact results
// =============================================================================

describe('RP-620 gate-round: a refused step ends the round with exactly this result', () => {
  const ROUTED = ['code-reviewer'];
  const FAILED = { code: 3, stdout: 'printed', stderr: 'why\n' };
  const steps: Array<[string, string, string | null, string[], object | null]> = [
    ['git-diff', 'diff-failed', 'diff', [], null],
    ['git-rev-parse-head', 'checkout-mismatch', null, [], null],
    ['git-status', 'checkout-dirty', 'checkout', [], null],
    ['gate-round-check', 'gate-round-failed', 'gate-round', [], null],
    ['duplicate-work', 'duplicate-work', 'duplicate-work', [], null],
    ['revalidate', 'revalidation', 'revalidation', [], null],
    ['decision-router', 'route-failed', 'route', [], null],
    ['git-ls-remote', 'head-unreadable', null, ROUTED, null],
    ['gate-round-reserve', 'gate-round-failed', 'gate-round', ROUTED, null],
    ['gate-round-consume', 'gate-round-failed', 'gate-round', ROUTED, null],
  ];

  const HELD = { rule: 'gate-round', note: 'reservation TKN-1 may still be held' };
  const withHeld = (label: string, blockers: object[]) =>
    label === 'gate-round-consume' ? [...blockers, HELD] : blockers;

  const roundWith = async (label: string, change: (usual: RunResult) => RunResult) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const usual = handlers[label]!;
    handlers[label] = async (call, occurrence) => change(await usual(call, occurrence));
    const { run } = makeFakeRun(handlers);
    return runGateRound({ ...fixture, run });
  };

  it('the consume step cannot be started: the whole answer', async () => {
    const result = await roundWith('gate-round-consume', () => {
      throw new Error('spawn failed');
    });
    expect(result).toEqual({
      result: 'hold',
      reason: 'gate-round-failed',
      blockers: [{ rule: 'gate-round', note: 'spawn failed' }, HELD],
      reviewers: ['code-reviewer'],
      usage: [],
      round: null,
    });
  });

  it.each(steps)('%s exits non-zero', async (label, reason, rule, reviewers, round) => {
    const blockers = rule === null ? [] : withHeld(label, [{ rule, note: 'why' }]);
    const expected = { result: 'hold', reason, blockers, reviewers, usage: [], round };
    expect(await roundWith(label, () => FAILED)).toEqual(expected);
    if (rule === null) return;
    expect(await roundWith(label, () => ({ ...FAILED, stderr: '' }))).toEqual({
      ...expected,
      blockers: withHeld(label, [{ rule, note: 'printed' }]),
    });
    expect(await roundWith(label, () => ({ ...FAILED, stdout: '', stderr: '' }))).toEqual({
      ...expected,
      blockers: withHeld(label, [{ rule, note: '' }]),
    });
  });

  it.each(steps)(
    '%s times out, though it printed a good answer',
    async (label, reason, rule, reviewers, round) => {
      const result = await roundWith(label, (usual) => ({
        ...usual,
        stderr: 'late',
        timedOut: true,
      }));
      expect({ ...result, blockers: [] }).toEqual({
        result: 'hold',
        reason,
        blockers: [],
        reviewers,
        usage: [],
        round,
      });
      expect(result.blockers.map((b: { rule: string }) => b.rule)).toEqual(
        rule === null ? [] : withHeld(label, [{ rule }]).map((b) => (b as { rule: string }).rule),
      );
    },
  );

  it.each(steps)('%s exits non-zero, though it printed a good answer', async (label, reason) => {
    const result = await roundWith(label, (usual) => ({ ...usual, code: 3 }));
    expect(result).toMatchObject({ result: 'hold', reason, usage: [] });
  });

  it.each([
    ['exits non-zero', FAILED],
    ['times out', { code: 0, stdout: 'complete', stderr: 'why', timedOut: true }],
  ])('the coverage check %s', async (_name, answer) => {
    expect(await roundWith('verdict-coverage', () => answer)).toEqual({
      result: 'hold',
      reason: 'not-covered',
      blockers: [{ rule: 'gate-round', note: 'why' }],
      reviewers: ROUTED,
      usage: [{ role: 'code-reviewer', attempt: 1, usage: DEFAULT_USAGE }],
      round: { number: 1, max: null },
    });
  });

  it('a clean round returns the consumed round and one usage entry', async () => {
    const consumed = 'gate round reservation TKN-1 consumed as round 2.\ngate round 2 of 3 on b.\n';
    expect(
      await roundWith('gate-round-consume', (usual) => ({ ...usual, stdout: consumed })),
    ).toEqual({
      result: 'ship',
      reason: 'ship',
      blockers: [],
      reviewers: ROUTED,
      usage: [{ role: 'code-reviewer', attempt: 1, usage: DEFAULT_USAGE }],
      round: { number: 2, max: 3 },
    });
  });

  const launchWith = async (launch: (fixture: Fixture, call: RunCall) => Promise<RunResult>) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['reviewer-launch'] = async (call) => launch(fixture, call);
    const { run, callsFor } = makeFakeRun(handlers);
    return { result: await runGateRound({ ...fixture, run }), fixture, callsFor };
  };
  const incomplete = (note: string, usage: object | null) => ({
    result: 'incomplete',
    reason: 'reviewer-incomplete',
    blockers: [{ rule: 'reviewer', note, role: 'code-reviewer' }],
    reviewers: ROUTED,
    usage: [1, 2].map((attempt) => ({ role: 'code-reviewer', attempt, usage })),
    round: { number: 1, max: null },
  });
  const answer = async (fixture: Fixture, call: RunCall, code: number, record?: object) => {
    if (record) await writeFile(flagValue(call.args, '--out')!, JSON.stringify(record));
    recordCleanCheckResult(call, fixture.now());
    return { code, stdout: '', stderr: '' };
  };

  it.each<[string, number, object | undefined, string, object | null]>([
    ['no record', 0, undefined, 'no-record', null],
    ['no record and a failed exit', 1, undefined, 'launch-exit', null],
    [
      'an incomplete record',
      0,
      { result: 'incomplete', reason: 'no-answer', usage: DEFAULT_USAGE },
      'no-answer',
      DEFAULT_USAGE,
    ],
    ['an incomplete record without a reason', 0, { result: 'incomplete' }, 'no-record', null],
    [
      'an incomplete record and a failed exit',
      1,
      { result: 'incomplete', reason: 'timed-out', usage: DEFAULT_USAGE },
      'timed-out',
      DEFAULT_USAGE,
    ],
    [
      'a report with no verdict',
      0,
      { text: 'no block here', usage: DEFAULT_USAGE },
      'verdict-unreadable',
      DEFAULT_USAGE,
    ],
  ])('a launch that leaves %s', async (_name, code, record, note, usage) => {
    const { result } = await launchWith((fixture, call) => answer(fixture, call, code, record));
    expect(result).toEqual(incomplete(note, usage));
  });

  it.each([
    ['exits non-zero', { code: 1 }],
    ['times out', { timedOut: true }],
  ])('a verdict check that %s is no verdict, whatever it printed', async (_name, change) => {
    const result = await roundWith('verdict-check', (usual) => ({ ...usual, ...change }));
    expect(result).toEqual(incomplete('verdict-unreadable', DEFAULT_USAGE));
  });

  it('checks the report from the reviewed checkout', async () => {
    const { callsFor, fixture } = await launchWith(async (f, call) => {
      await writeShipRecordOnly(f, call);
      return answer(f, call, 0);
    });
    expect(callsFor('verdict-check').map((c) => c.cwd)).toEqual([fixture.repoRoot]);
  });

  it.each([['answered for another commit', 'd'.repeat(40)]])(
    'a stale verdict %s',
    async (note, headSha) => {
      const fixture = await baseParams();
      const { handlers } = defaultHandlers(fixture, {
        reviewerPlan: () => ({ kind: 'ship', headSha }),
      });
      const { run } = makeFakeRun(handlers);
      expect(await runGateRound({ ...fixture, run })).toEqual({
        result: 'hold',
        reason: 'reviewer-stale',
        blockers: [{ rule: 'headSha', note: `code-reviewer ${note}`, role: 'code-reviewer' }],
        reviewers: ROUTED,
        usage: [{ role: 'code-reviewer', attempt: 1, usage: DEFAULT_USAGE }],
        round: { number: 1, max: null },
      });
    },
  );

  it("does not pass on the runner's own reservation token or attempt directory", async () => {
    const names = ['RIG_GATE_RESERVATION', 'RIG_OPENCODE_ATTEMPT_DIR'];
    const before = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = 'set-by-the-test';
    try {
      const { callsFor } = await launchWith((f, call) => answer(f, call, 0));
      const env = callsFor('reviewer-launch')[0]!.env!;
      expect(names.filter((name) => name in env)).toEqual([]);
      expect(Object.keys(env).length).toBeGreaterThan(1);
    } finally {
      names.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name];
        else process.env[name] = before[i];
      });
    }
  });
});

describe('RP-620 gate-round: exactly these calls', () => {
  const tail = (call: RunCall, names: Array<[string, string]>) => {
    const args = call.file === 'git' ? gitSubcommandArgs(call.args) : call.args;
    return args.map((arg) =>
      names.reduce((text, [from, to]) => text.replace(from, to), arg).replaceAll('\\', '/'),
    );
  };

  it('each with its own arguments, checkout and run directory', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls, callsFor } = makeFakeRun(handlers);
    await runGateRound({ ...fixture, run });

    const launch = callsFor('reviewer-launch')[0]!;
    const launchDir = launch.env!.RIG_RUN_DIR!;
    const review = launch.cwd!;
    const names: Array<[string, string]> = [
      [launchDir, 'LAUNCH'],
      [review, 'REVIEW'],
      [fixture.repoRoot, 'REPO'],
      [path.dirname(fixture.configPath), 'ROOT'],
      [process.execPath, 'NODE'],
    ];
    const S = 'REPO/.claude/scripts';
    const B = fixture.branch;
    expect(calls.map((call) => [call.label, tail(call, names)])).toEqual([
      ['git-diff', ['diff', '--name-only', '-z', '--no-renames', `origin/master...${HEAD}`]],
      ['git-rev-parse-head', ['rev-parse', 'HEAD']],
      ['git-status', ['status', '--porcelain=v1', '-z', '--untracked-files=all']],
      ['gate-round-check', [`${S}/queue/index.mjs`, 'gate-round', '--check', '--branch', B]],
      ['duplicate-work', [`${S}/duplicate-work.mjs`, '--ticket', 'RP-1', '--json']],
      [
        'revalidate',
        [
          `${S}/revalidate.mjs`,
          '--point',
          'BEFORE_PR',
          '--runner-attempt',
          'RP-1',
          '--base',
          'origin/master',
        ],
      ],
      [
        'decision-router',
        [`${S}/decision-router.mjs`, '--base', 'origin/master', '--head', HEAD, '--json'],
      ],
      ['git-ls-remote', ['ls-remote', 'origin', `refs/heads/${B}`]],
      ['gate-round-reserve', [`${S}/queue/index.mjs`, 'gate-round', '--reserve', '--branch', B]],
      ['git-worktree-add', ['worktree', 'add', '--detach', 'REVIEW', HEAD]],
      [
        'gate-round-consume',
        [`${S}/queue/index.mjs`, 'gate-round', '--reservation', 'TKN-1', '--branch', B],
      ],
      [
        'reviewer-launch',
        [
          `${S}/check-run.mjs`,
          ...['--name', 'reviewer-code-reviewer', '--timeout', '30', '--grace', '17', '--', 'NODE'],
          ...[`${S}/runner/reviewer-dispatch.mjs`, 'review', '--role', 'code-reviewer'],
          ...['--agents-dir', 'REPO/.claude/agents', '--config', 'ROOT/runner.json'],
          ...[
            '--prompt-file',
            'LAUNCH/prompt.txt',
            '--head',
            HEAD,
            '--out',
            'LAUNCH/reviewer.json',
          ],
        ],
      ],
      ['verdict-check', [`${S}/verdict.mjs`, 'check', 'LAUNCH/report.txt', 'code-reviewer']],
      ['git-ls-remote', ['ls-remote', 'origin', `refs/heads/${B}`]],
      ['git-rev-parse-head', ['rev-parse', 'HEAD']],
      ['git-status', ['status', '--porcelain=v1', '-z', '--untracked-files=all']],
      ['verdict-coverage', [`${S}/verdict.mjs`, 'coverage', HEAD]],
      ['git-worktree-remove', ['worktree', 'remove', '--force', 'REVIEW']],
    ]);

    const others = calls.filter((c) => c.label !== 'reviewer-launch');
    expect(new Set(others.map((c) => c.cwd))).toEqual(new Set([fixture.repoRoot]));
    const scripts = others.filter((c) => c.file !== 'git' && c.label !== 'verdict-check');
    expect(new Set(scripts.map((c) => c.env?.RIG_RUN_DIR))).toEqual(new Set([fixture.gateRunDir]));
    expect(path.dirname(launchDir)).toBe(path.join(fixture.gateRunDir, 'reviews'));
    expect(existsSync(path.dirname(review))).toBe(false); // its own temp directory is gone
  });

  it('releases the reservation by its token when no review worktree can be made', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-add'] = async () => ({ code: 128, stdout: '', stderr: 'no space\n' });
    const { run, callsFor } = makeFakeRun(handlers);
    expect(await runGateRound({ ...fixture, run })).toEqual({
      result: 'hold',
      reason: 'worktree-failed',
      blockers: [{ rule: 'gate-round', note: 'review worktree: no space' }],
      reviewers: ['code-reviewer'],
      usage: [],
      round: null,
    });
    const [release] = callsFor('gate-round-release');
    expect(release!.args.slice(1)).toEqual([
      'gate-round',
      '--release',
      '--reservation',
      'TKN-1',
      '--branch',
      fixture.branch,
    ]);
    expect(release!.cwd).toBe(fixture.repoRoot);
    expect(release!.env?.RIG_RUN_DIR).toBe(fixture.gateRunDir);
  });

  it('names a reservation whose release timed out, and names the role in the prompt', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, callsFor } = makeFakeRun(handlers);
    await runGateRound({ ...fixture, run });
    const promptFile = flagValue(callsFor('reviewer-launch')[0]!.args, '--prompt-file')!;
    const prompt = await readFile(promptFile, 'utf8');
    expect(prompt).toContain('Review, as the code-reviewer gate,');
    expect(prompt).toContain('"gate": "code-reviewer"');

    handlers['git-worktree-add'] = async () => ({ code: 128, stdout: '', stderr: 'no space\n' });
    handlers['gate-round-release'] = async () => ({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: true,
    });
    expect((await runGateRound({ ...fixture, run })).blockers).toEqual([
      { rule: 'gate-round', note: 'review worktree: no space' },
      { rule: 'gate-round', note: 'the reservation was not released and may still be held' },
    ]);
  });

  it('journals the fan-out with its reservation, and each verdict with its blockers', async () => {
    const fixture = await baseParams();
    const blockers = [{ rule: 'x', note: 'found' }];
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
      reviewerPlan: (role) =>
        role === 'code-reviewer' ? { kind: 'hold', blockers } : { kind: 'ship' },
    });
    const { run } = makeFakeRun(handlers);
    await runGateRound({ ...fixture, run });
    const { decisions } = await readJournal(fixture.gateRunDir);
    expect(decisions).toMatchObject([
      {
        gate: 'reviewer-fan-out',
        verdict: 'launched',
        headSha: HEAD,
        why: 'gate-round reservation: TKN-1',
      },
      { gate: 'code-reviewer', verdict: 'HOLD', headSha: HEAD, blockers },
      { gate: 'prose-reviewer', verdict: 'SHIP', headSha: HEAD, blockers: [] },
    ]);
  });
});

describe('RP-620 gate-round: every other ending, exactly', () => {
  const USED = [{ role: 'code-reviewer', attempt: 1, usage: DEFAULT_USAGE }];
  const HELD = [{ rule: 'x', note: 'found', role: 'code-reviewer' }];
  const TWO = ['code-reviewer', 'prose-reviewer'];
  const ROUND = { number: 1, max: null };

  /** The first reviewer holds; `change` alters what happens around the second. */
  const roundOfTwo = async (
    change: (handlers: Record<string, Handler>, fixture: Fixture) => void,
  ) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: TWO,
      reviewerPlan: (role) =>
        role === 'code-reviewer'
          ? { kind: 'hold', blockers: [{ rule: 'x', note: 'found' }] }
          : { kind: 'ship' },
    });
    change(handlers, fixture);
    const { run } = makeFakeRun(handlers);
    return runGateRound({ ...fixture, run });
  };
  const survivorsOf = (
    handlers: Record<string, Handler>,
    fixture: Fixture,
    survivors: object | null,
  ) => {
    const usual = handlers['reviewer-launch']!;
    handlers['reviewer-launch'] = async (call, occurrence) => {
      if (occurrence === 1) return usual(call, occurrence);
      await writeShipRecordOnly(fixture, call);
      const runDir = call.env!.RIG_RUN_DIR!;
      if (survivors)
        recordEvent({ runDir, kind: 'check-result', data: { survivors }, now: fixture.now() });
      return { code: 0, stdout: '', stderr: '' };
    };
  };
  const both = [...USED, { role: 'prose-reviewer', attempt: 1, usage: DEFAULT_USAGE }];

  it('processes left behind by the second reviewer', async () => {
    const left = {
      ...CLEAN_SURVIVORS,
      status: 'found',
      pids: ['9'],
      reaped: [],
      remaining: ['9'],
      processGroupEmpty: false,
    };
    expect(await roundOfTwo((h, f) => survivorsOf(h, f, left))).toEqual({
      result: 'hold',
      reason: 'reviewer-survivors',
      stop: true,
      blockers: HELD,
      reviewers: TWO,
      usage: both,
      round: ROUND,
    });
  });

  it('no process report from the second reviewer', async () => {
    expect(await roundOfTwo((h, f) => survivorsOf(h, f, null))).toEqual({
      result: 'hold',
      reason: 'reviewer-unclean',
      blockers: [
        ...HELD,
        { rule: 'reviewer', note: 'launch ended no-report', role: 'prose-reviewer' },
      ],
      reviewers: TWO,
      usage: both,
      round: ROUND,
    });
  });

  it.each([
    ['fails', { code: 128, stdout: '', stderr: 'no space\n' }],
    ['times out', { code: 0, stdout: '', stderr: 'no space', timedOut: true }],
  ])('the second review worktree %s', async (_name, answer) => {
    const result = await roundOfTwo((handlers) => {
      const usual = handlers['git-worktree-add']!;
      handlers['git-worktree-add'] = async (call, n) => (n === 1 ? usual(call, n) : answer);
    });
    expect(result).toEqual({
      result: 'hold',
      reason: 'worktree-failed',
      blockers: [...HELD, { rule: 'gate-round', note: 'review worktree: no space' }],
      reviewers: TWO,
      usage: USED,
      round: ROUND,
    });
  });

  it('the remote head moves after the first reviewer', async () => {
    const result = await roundOfTwo((handlers) => {
      const usual = handlers['git-ls-remote']!;
      handlers['git-ls-remote'] = async (call, n) =>
        n === 1
          ? usual(call, n)
          : { code: 0, stdout: `${'e'.repeat(40)}\trefs/heads/runner/RP-1-abc\n`, stderr: '' };
    });
    expect(result).toEqual({
      result: 'hold',
      reason: 'head-moved',
      blockers: HELD,
      reviewers: TWO,
      usage: USED,
      round: ROUND,
    });
  });

  const beforeAnyLaunch = (blockers: object[]) => ({
    result: 'hold',
    reason: 'gate-round-failed',
    blockers,
    reviewers: TWO,
    usage: [],
    round: null,
  });
  it.each<[string, string, RunResult, string]>([
    [
      'a reserve that times out',
      'gate-round-reserve',
      { code: 1, stdout: '', stderr: '', timedOut: true },
      '--reserve timed out; the reservation may exist — check before retrying, do not assume either way',
    ],
    [
      'a reserve that prints no token',
      'gate-round-reserve',
      { code: 0, stdout: 'ok\n', stderr: '' },
      'no reservation token in output',
    ],
    [
      'a consume that prints no round',
      'gate-round-consume',
      { code: 0, stdout: 'ok\n', stderr: '' },
      'could not read the consumed round number from queue/index.mjs output',
    ],
  ])('%s', async (_name, label, answer, note) => {
    const result = await roundOfTwo((handlers) => {
      handlers[label] = async () => answer;
    });
    const held = { rule: 'gate-round', note: 'reservation TKN-1 may still be held' };
    expect(result).toEqual(
      beforeAnyLaunch([
        { rule: 'gate-round', note },
        ...(label === 'gate-round-consume' ? [held] : []),
      ]),
    );
  });

  it.each([
    ['gate-round-check', []],
    ['gate-round-reserve', TWO],
  ])('a spent cap at %s carries no blockers', async (label, reviewers) => {
    const result = await roundOfTwo((handlers) => {
      handlers[label] = async () => ({ code: 2, stdout: '', stderr: '3 of 3 spent\n' });
    });
    expect(result).toEqual({
      result: 'hold',
      reason: 'gate-round-cap',
      blockers: [],
      reviewers,
      usage: [],
      round: null,
    });
  });

  it.each([['null'], ['{"lane":"model"}'], ['not json']])('a route of %s', async (stdout) => {
    const result = await roundOfTwo((handlers) => {
      handlers['decision-router'] = async () => ({ code: 0, stdout, stderr: '' });
    });
    expect(result).toEqual({
      result: 'hold',
      reason: 'route-failed',
      blockers: [{ rule: 'route', note: stdout }],
      reviewers: [],
      usage: [],
      round: null,
    });
  });

  it('a SHIP on this commit does not turn a stale sibling into a hold on this commit', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: TWO,
      reviewerPlan: (role) =>
        role === 'code-reviewer' ? { kind: 'ship' } : { kind: 'ship', headSha: 'd'.repeat(40) },
    });
    const { run } = makeFakeRun(handlers);
    expect((await runGateRound({ ...fixture, run })).reason).toBe('reviewer-stale');
  });

  it('a stale verdict without a headSha says so', async () => {
    const result = await roundOfTwo((handlers) => {
      const usual = handlers['verdict-check']!;
      handlers['verdict-check'] = async (call, n) => {
        const answer = await usual(call, n);
        const verdict = JSON.parse(answer.stdout) as Record<string, unknown>;
        return { ...answer, stdout: JSON.stringify({ ...verdict, headSha: undefined }) };
      };
    });
    expect(result.blockers.map((b: { note: string }) => b.note)).toEqual([
      'code-reviewer answered with no headSha',
      'found',
      'prose-reviewer answered with no headSha',
    ]);
  });
});

// =============================================================================
// RP-620 — a consume that fails, times out, or prints no
// round number says the reservation may still be held, naming its token
// =============================================================================

describe('RP-620 gate-round: a consume that fails, times out, or has no round number says the reservation may still be held, naming its token', () => {
  it.each<[string, RunResult]>([
    [
      'exits non-zero',
      { code: 1, stdout: '', stderr: 'the reservation vanished underneath this run\n' },
    ],
    ['times out', { code: 0, stdout: '', stderr: '', timedOut: true }],
    [
      'prints no round number',
      { code: 0, stdout: 'consumed, but nothing else was printed\n', stderr: '' },
    ],
  ])(
    'a consume that %s names the reservation held and its token, with no reviewer started',
    async (_name, answer) => {
      const fixture = await baseParams();
      const { handlers } = defaultHandlers(fixture);
      handlers['gate-round-consume'] = async () => answer;
      const { run, countOf } = makeFakeRun(handlers);

      const result = await runGateRound({ ...fixture, run });

      expect(result.result).toBe('hold');
      expect(result.reason).toBe('gate-round-failed');
      expect(countOf('reviewer-launch')).toBe(0);
      const text = JSON.stringify(result.blockers);
      expect(text).toMatch(/gate-round/);
      expect(text).toMatch(/reservation/i);
      expect(text).toMatch(/held/i);
      expect(text).toContain('TKN-1');
    },
  );
});

// =============================================================================
// RP-620 — a throw after the reservation exists and before
// it is consumed never escapes: it holds as gate-round-failed with the same
// held-reservation blocker, and no reviewer starts
// =============================================================================

describe('RP-620 gate-round: a throw after the reservation exists and before it is consumed holds, it never escapes', () => {
  it('the fan-out cannot be journaled (its run directory is gone) holds as gate-round-failed, naming the held reservation, with no reviewer started', async () => {
    const fixture = await baseParams();
    await removeFixture(fixture.gateRunDir);
    const { handlers } = defaultHandlers(fixture);
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('gate-round-failed');
    expect(countOf('reviewer-launch')).toBe(0);
    const text = JSON.stringify(result.blockers);
    expect(text).toMatch(/reservation/i);
    expect(text).toMatch(/held/i);
    expect(text).toContain('TKN-1');
  });

  it('the temporary review folder cannot be made (no writable TMPDIR) holds as gate-round-failed, naming the held reservation, with no reviewer started', async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'TMPDIR only drives node:os tmpdir() on POSIX; Windows reads TEMP/TMP instead',
    );
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, countOf } = makeFakeRun(handlers);
    // A guaranteed-nonexistent path: made, then removed, under the real OS
    // temp dir, so the module's own `mkdtemp(path.join(tmpdir(), ...))` finds
    // no parent directory to create its own folder inside.
    const probe = await mkdtemp(path.join(tmpdir(), 'gate-round-rule2-'));
    await removeFixture(probe);
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = probe;
    try {
      const result = await runGateRound({ ...fixture, run });

      expect(result.result).toBe('hold');
      expect(result.reason).toBe('gate-round-failed');
      expect(countOf('reviewer-launch')).toBe(0);
      const text = JSON.stringify(result.blockers);
      expect(text).toMatch(/reservation/i);
      expect(text).toMatch(/held/i);
      expect(text).toContain('TKN-1');
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});

// =============================================================================
// RP-620 — a review worktree that cannot be removed is named
// as leftWorktrees; the result and reason stay what they were, and the key is
// absent once every worktree is removed
// =============================================================================

describe('RP-620 gate-round: a review worktree that cannot be removed is named as leftWorktrees, never changing the result or reason', () => {
  it('a worktree-remove that exits non-zero on the ship path still ships, naming the path in leftWorktrees', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-remove'] = async () => ({ code: 128, stdout: '', stderr: 'in use\n' });
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect(result.reason).toBe('ship');
    const add = calls.find((c) => c.label === 'git-worktree-add')!;
    const addedPath = add.args[add.args.indexOf('--detach') + 1];
    expect(result.leftWorktrees).toEqual([addedPath]);
  });

  it('a worktree-remove that rejects also still ships, naming the path in leftWorktrees', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-remove'] = async () => {
      throw new Error('ENOENT: worktree gone already');
    };
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    const add = calls.find((c) => c.label === 'git-worktree-add')!;
    const addedPath = add.args[add.args.indexOf('--detach') + 1];
    expect(result.leftWorktrees).toEqual([addedPath]);
  });

  it('keeps an unrelated hold reason unchanged, still naming the left worktree', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, { reviewerPlan: () => ({ kind: 'hold' }) });
    handlers['git-worktree-remove'] = async () => ({ code: 1, stdout: '', stderr: 'busy\n' });
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('reviewer-hold');
    const add = calls.find((c) => c.label === 'git-worktree-add')!;
    const addedPath = add.args[add.args.indexOf('--detach') + 1];
    expect(result.leftWorktrees).toEqual([addedPath]);
  });

  it.each([
    ['refused', {}, 0],
    ['timed out', { timedOut: true }, 1],
  ])('a worktree whose creation was %s and cannot be removed: %#', async (_name, extra, left) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-worktree-add'] = async () => ({ code: 1, stdout: '', stderr: 'no', ...extra });
    handlers['git-worktree-remove'] = async () => ({ code: 128, stdout: '', stderr: 'no' });
    const result = await runGateRound({ ...fixture, run: makeFakeRun(handlers).run });
    expect(result.reason).toBe('worktree-failed');
    expect(result.leftWorktrees ?? []).toHaveLength(left);
  });

  it('is absent entirely once every worktree is removed', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    expect('leftWorktrees' in result).toBe(false);
  });
});

// =============================================================================
// RP-620 — ls-remote counts only exactly one line naming this
// branch's full ref; another ref name or a second line is head-unreadable
// =============================================================================

describe("RP-620 gate-round: ls-remote counts only exactly one line naming this branch's full ref", () => {
  it('a second line, even beside a correct first line, is head-unreadable before any reservation', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-ls-remote'] = async () => ({
      code: 0,
      stdout: `${fixture.head}\trefs/heads/${fixture.branch}\n${fixture.head}\trefs/heads/${fixture.branch}\n`,
      stderr: '',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-unreadable');
    expect(countOf('gate-round-reserve')).toBe(0);
  });

  it('a line naming another ref for the very same commit is head-unreadable, not a ship', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['git-ls-remote'] = async () => ({
      code: 0,
      stdout: `${fixture.head}\trefs/heads/some-other-branch\n`,
      stderr: '',
    });
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('head-unreadable');
    expect(countOf('gate-round-reserve')).toBe(0);
  });
});

// =============================================================================
// RP-620 — an answer record that is not incomplete but whose
// text is not a string is reviewer-incomplete, naming no-text; never a throw
// =============================================================================

describe('RP-620 gate-round: an answer record whose text is not a string is reviewer-incomplete, naming no-text, never a throw', () => {
  const writeNonTextRecord =
    (fixture: Fixture, extra: Record<string, unknown>): Handler =>
    async (call) => {
      const outPath = flagValue(call.args, '--out')!;
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(
        outPath,
        JSON.stringify({
          role: flagValue(call.args, '--role'),
          headSha: fixture.head,
          usage: null,
          ...extra,
        }),
      );
      recordCleanCheckResult(call, fixture.now());
      return { code: 0, stdout: '', stderr: '' };
    };

  it.each<[string, Record<string, unknown>]>([
    ['text is missing entirely', {}],
    ['text is a number', { text: 42 }],
    ['text is null', { text: null }],
    ['text is an object', { text: { not: 'a string' } }],
  ])('%s never throws, and is reviewer-incomplete naming no-text', async (_name, extra) => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['reviewer-launch'] = writeNonTextRecord(fixture, extra);
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result).toEqual({
      result: 'incomplete',
      reason: 'reviewer-incomplete',
      blockers: [{ rule: 'reviewer', note: 'no-text', role: 'code-reviewer' }],
      reviewers: ['code-reviewer'],
      usage: [1, 2].map((attempt) => ({ role: 'code-reviewer', attempt, usage: null })),
      round: { number: 1, max: null },
    });
    expect(countOf('reviewer-launch')).toBe(2);
  });
});

// =============================================================================
// RP-620 — after each reviewer, next to the remote head
// check, the reviewed checkout is checked again: a moved HEAD is
// checkout-mismatch, a dirty status is checkout-dirty, and the round stops
// there, keeping whatever verdict was already journaled
// =============================================================================

describe('RP-620 gate-round: the reviewed checkout is rechecked after every reviewer, next to the remote head check', () => {
  it("HEAD moving away from head after a reviewer answers holds as checkout-mismatch, stopping before a second reviewer, and keeps that reviewer's verdict journaled", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    const usual = handlers['git-rev-parse-head']!;
    handlers['git-rev-parse-head'] = async (call, occurrence) =>
      occurrence === 1
        ? usual(call, occurrence)
        : { code: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-mismatch');
    expect(countOf('reviewer-launch')).toBe(1);
    expect(countOf('verdict-coverage')).toBe(0);
    const { decisions } = await readJournal(fixture.gateRunDir);
    expect(decisions.find((d) => d.gate === 'code-reviewer')).toMatchObject({
      verdict: 'SHIP',
      headSha: fixture.head,
    });
  });

  it("a dirty checkout after a reviewer answers holds as checkout-dirty, stopping before a second reviewer, and keeps that reviewer's verdict journaled", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewers: ['code-reviewer', 'prose-reviewer'],
    });
    const usual = handlers['git-status']!;
    handlers['git-status'] = async (call, occurrence) =>
      occurrence === 1
        ? usual(call, occurrence)
        : { code: 0, stdout: ' M src/app.js\0', stderr: '' };
    const { run, countOf } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('checkout-dirty');
    expect(JSON.stringify(result.blockers)).toContain('src/app.js');
    expect(countOf('reviewer-launch')).toBe(1);
    expect(countOf('verdict-coverage')).toBe(0);
    const { decisions } = await readJournal(fixture.gateRunDir);
    expect(decisions.find((d) => d.gate === 'code-reviewer')).toMatchObject({
      verdict: 'SHIP',
      headSha: fixture.head,
    });
  });
});

describe('RP-620 gate-round: its own child processes', () => {
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim();

  /** A clean checkout whose round counter is `script`, the first rig script a round runs. */
  const checkoutWith = async (script: string, checkTimeoutS: number) => {
    const fixture = await baseParams();
    await mkdir(path.join(fixture.repoRoot, '.claude', 'scripts', 'queue'), { recursive: true });
    await writeFile(
      path.join(fixture.repoRoot, '.claude', 'scripts', 'queue', 'index.mjs'),
      script,
    );
    gitIn(fixture.repoRoot, 'init', '-q');
    gitIn(fixture.repoRoot, 'add', '-A');
    gitIn(fixture.repoRoot, 'commit', '-q', '-m', 'seed');
    const head = gitIn(fixture.repoRoot, 'rev-parse', 'HEAD');
    return { ...fixture, base: head, head, config: { ...fixture.config, checkTimeoutS } };
  };

  it('keeps both outputs of a failed script, whole characters included', async () => {
    const params = await checkoutWith(
      `process.stderr.write(Buffer.from([0xc3]));
setTimeout(() => { process.stderr.write(Buffer.from([0xa9])); process.exitCode = 3; }, 300);\n`,
      60,
    );
    const result = await runGateRound(params);
    expect(result).toMatchObject({ reason: 'gate-round-failed', blockers: [{ note: '\u00e9' }] });
    const onStdout = await checkoutWith(
      `process.stdout.write(Buffer.from([0xc3]));
setTimeout(() => { process.stdout.write(Buffer.from([0xa9])); process.exitCode = 3; }, 300);\n`,
      60,
    );
    expect(await runGateRound(onStdout)).toMatchObject({ blockers: [{ note: '\u00e9' }] });
  });

  it('kills a script that outlives its bound, and holds with what it printed', async () => {
    const params = await checkoutWith(
      `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../../../../pid', import.meta.url), String(process.pid));
process.stderr.write('started');
setTimeout(() => {}, 60_000);\n`,
      5,
    );
    const result = await runGateRound(params);
    expect(result).toMatchObject({ reason: 'gate-round-failed', blockers: [{ note: 'started' }] });
    const pid = Number(await readFile(path.join(params.repoRoot, '..', 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);

  it('rejects when a program cannot be started at all', async () => {
    const fixture = await baseParams(); // its repoRoot does not exist
    await expect(runGateRound(fixture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves no timer behind that would keep the runner alive', async () => {
    const params = await checkoutWith('process.exitCode = 3;\n', 600);
    const caller = path.join(params.repoRoot, '..', 'caller.mjs');
    const plain = { ...params, now: undefined };
    const modulePath = path.join(scriptsDir, 'runner', 'gate-round.mjs');
    await writeFile(
      caller,
      `import { runGateRound } from ${JSON.stringify(pathToFileURL(modulePath).href)};
console.log((await runGateRound(${JSON.stringify(plain)})).reason);
await runGateRound({ ...${JSON.stringify(plain)}, repoRoot: '/no/such/checkout' }).catch((e) => console.log(e.code));\n`,
    );
    const printed = execFileSync(process.execPath, [caller], { encoding: 'utf8', timeout: 25_000 });
    expect(printed).toBe('gate-round-failed\nENOENT\n');
  }, 30_000);
});

// =============================================================================
// Real scripts, end to end
// =============================================================================

describe('RP-620 gate-round: the real scripts, end to end', () => {
  const git = (cwd: string, args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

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

  const PIN = 'fixture-pin-5';
  const ITEM = '1';

  type Scenario = 'ship' | 'silent';

  const buildRealFixture = async (scenario: Scenario) => {
    const root = await mkdtemp(path.join(tmpdir(), `gate-round-e2e-${scenario}-`));
    roots.push(root);
    const origin = path.join(root, 'origin.git');
    const clone = path.join(root, 'clone');
    await mkdir(origin);
    git(origin, ['init', '--bare', '-q', '-b', 'master']);
    git(root, ['clone', '-q', origin, clone]);

    await writeFile(path.join(clone, 'AGENTS.md'), '# fixture\n\n```elevated-paths\ninfra/\n```\n');
    await mkdir(path.join(clone, 'src'), { recursive: true });
    await writeFile(path.join(clone, 'src', 'app.js'), 'module.exports = 1;\n');
    await writeFile(
      path.join(clone, 'PLAN.md'),
      '## Agent queue\n\n- a fixture item [runner-owned]\n',
    );
    await mkdir(path.join(clone, '.rig'), { recursive: true });
    await writeFile(path.join(clone, '.rig', 'revalidation.json'), JSON.stringify(CONTRACT));
    await mkdir(path.join(clone, '.claude', 'agents'), { recursive: true });
    await writeFile(
      path.join(clone, '.claude', 'agents', 'code-reviewer.md'),
      `---\nname: code-reviewer\nmodel: ${PIN}\neffort: high\n---\n\nreview the diff.\n`,
    );
    const configPath = path.join(clone, '.claude', 'queue.json');
    await writeFile(configPath, JSON.stringify({ adapter: 'plan-md' }));
    const runnerConfig = { permissionMode: 'auto', maxTurns: 5, timeoutS: 20, graceS: 5 };
    const runnerConfigPath = path.join(clone, '.claude', 'runner.json');
    await writeFile(runnerConfigPath, JSON.stringify(runnerConfig));

    // The base's own scripts (point 1): copied and committed BEFORE the
    // branch under review exists, so they are never part of its diff and
    // the fixed module's own-location resolution is exercised against them.
    await cp(scriptsDir, path.join(clone, '.claude', 'scripts'), { recursive: true });
    // The default round counter is the project's own tracked .gitignore
    // concern (AGENTS.md's own install instructions name this exact line) —
    // never something this module adds to .git/info/exclude.
    await writeFile(path.join(clone, '.gitignore'), '.claude/gate-rounds.json\n');

    git(clone, ['add', '-A']);
    git(clone, ['commit', '-q', '-m', 'seed']);
    git(clone, ['push', '-q', '-u', 'origin', 'master']);

    const branch = 'feature/review-me';
    git(clone, ['checkout', '-q', '-b', branch]);
    await writeFile(path.join(clone, 'src', 'app.js'), 'module.exports = 2;\n');
    git(clone, ['commit', '-q', '-a', '-m', 'change the answer']);
    git(clone, ['push', '-q', '-u', 'origin', branch]);
    const head = git(clone, ['rev-parse', 'HEAD']);

    // The scope baseline the runner would have stored at acquisition — computed
    // from the real adapter and the real fingerprint function, never hand-rolled
    // (`invariants.md`'s independent-oracle rule does not apply here — this is
    // fixture setup mirroring production exactly, not the test's own oracle).
    const planMd = (await import(pathToFileURL(planMdModule).href)) as {
      find: (id: string, options: Record<string, unknown>) => unknown;
    };
    const claimRecords = (await import(pathToFileURL(claimRecordsModule).href)) as {
      openScopeFingerprintOf: (input: { projectRoot: string; ticket: unknown }) => unknown;
    };
    const ticket = planMd.find(ITEM, { planPath: path.join(clone, 'PLAN.md') });
    const scopeBaseline = claimRecords.openScopeFingerprintOf({ projectRoot: clone, ticket });

    const attempts = (await import(pathToFileURL(attemptsModule).href)) as {
      acquire: (input: Record<string, unknown>) => { ok: boolean };
      commonDirOf: (cwd: string) => string;
    };
    const commonDir = attempts.commonDirOf(clone);
    const acquired = attempts.acquire({
      commonDir,
      item: ITEM,
      token: 'tok-e2e',
      baseSha: git(clone, ['rev-parse', 'master']),
      branch,
      worktree: path.join(root, 'wt-unused'),
      now: '2026-12-26T00:00:00.000Z',
      scopeBaseline,
    });
    if (!acquired.ok) throw new Error('fixture: attempt record could not be acquired');

    // The fake `claude` — a preload patches `cp.spawn` in whichever process
    // inherits NODE_OPTIONS, which every process in this chain does (ordinary
    // env inheritance; `run()`'s default implementation does not strip it for
    // anything but RIG_RUN_DIR/the reservation token on the reviewer launch).
    const events: Array<Record<string, unknown>> =
      scenario === 'ship'
        ? [
            { type: 'system', subtype: 'init', model: PIN, mcp_servers: [] },
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result:
                'reviewed.\n\n```json\n' +
                JSON.stringify({
                  gate: 'code-reviewer',
                  verdict: 'SHIP',
                  blockers: [],
                  advisories: [],
                  evidence: [],
                  headSha: head,
                }) +
                '\n```\n',
              usage: {
                input_tokens: 11,
                output_tokens: 22,
                cache_read_input_tokens: 3,
                cache_creation_input_tokens: 4,
              },
            },
          ]
        : [{ type: 'system', subtype: 'init', model: PIN, mcp_servers: [] }];
    const eventsPath = path.join(root, 'events.jsonl');
    await writeFile(eventsPath, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    const fakeClaudePath = path.join(root, 'fake-claude.mjs');
    await writeFile(
      fakeClaudePath,
      `import { readFileSync } from 'node:fs';
process.stdout.write(readFileSync(${JSON.stringify(eventsPath)}, 'utf8'));
process.exitCode = 0;
`,
    );
    // Point 3, "pin it end to end": records the env the actual `claude`
    // process would have seen, so the real-script test can independently
    // confirm reviewer-dispatch's own minimal env still keeps RIG_RUN_DIR
    // (the launch-private one check-run now needs) away from it — a
    // property distinct from, and not provable by, the unit-level check on
    // the outer check-run.mjs call's own env.
    const claudeEnvPath = path.join(root, 'claude-env.json');
    const preloadPath = path.join(root, 'preload.mjs');
    await writeFile(
      preloadPath,
      `import { writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const cp = createRequire(import.meta.url)('node:child_process');
const spawn = cp.spawn;
cp.spawn = (command, args, options) => {
  if (command === 'claude') {
    writeFileSync(${JSON.stringify(claudeEnvPath)}, JSON.stringify(options?.env ?? {}));
    return spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(fakeClaudePath)}, ...args], options);
  }
  return spawn(command, args, options);
};
const execFileSync = cp.execFileSync;
cp.execFileSync = (command, ...rest) => (command === 'gh' ? '[]' : execFileSync(command, ...rest));
syncBuiltinESMExports();
`,
    );

    const gateRunDir = path.join(root, 'gate-run');
    await mkdir(gateRunDir, { recursive: true });

    return {
      clone,
      branch,
      head,
      gateRunDir,
      runnerConfig,
      runnerConfigPath,
      claudeEnvPath,
      preloadPath,
    };
  };

  /** Where a `--config` call would keep a separate counter. */
  const queueConfigRoundsPathFor = (clone: string) =>
    path.join(clone, '.claude', 'queue.json').replace(/(\.json)?$/, '.gate-rounds.json');

  const excludePathFor = (clone: string) => path.join(clone, '.git', 'info', 'exclude');

  const coverageExitCode = (clone: string, head: string, gateRunDir: string): number => {
    try {
      execFileSync(process.execPath, [verdictScript, 'coverage', head], {
        cwd: clone,
        env: { ...process.env, RIG_RUN_DIR: gateRunDir },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return 0;
    } catch (error) {
      return (error as { status?: number }).status ?? 1;
    }
  };

  let savedNodeOptions: string | undefined;
  afterEach(() => {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    savedNodeOptions = undefined;
  });

  it('ships end to end against the real scripts, and the real coverage check agrees', async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'drives real git worktrees and a preload-patched spawn; exercised on POSIX only',
    );
    const f = await buildRealFixture('ship');
    savedNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import=${pathToFileURL(f.preloadPath).href}`;

    // A round already spent for this branch, in pr-ship's own counter
    // (point 1): the cap started at one and this run must add to the SAME
    // file, ending at two — not split into a second, --config-derived file.
    const roundsPath = gateRoundsPathFor(f.clone);
    recordGateRound({ branch: f.branch, roundsPath });
    expect(gateRoundsFor({ branch: f.branch, roundsPath })).toBe(1);

    // No `--config` means no reason to touch `.git/info/exclude` at all —
    // the default counter path is the project's own tracked `.gitignore`
    // concern, not this module's. Nothing is pre-written here.
    const excludePath = excludePathFor(f.clone);
    const excludeBefore = existsSync(excludePath) ? await readFile(excludePath, 'utf8') : null;

    const result = await runGateRound({
      repoRoot: f.clone,
      item: ITEM,
      itemText: 'a fixture item for the ship scenario',
      branch: f.branch,
      base: 'origin/master',
      head: f.head,
      gateRunDir: f.gateRunDir,
      config: f.runnerConfig,
      configPath: f.runnerConfigPath,
      now: makeClock(),
    });

    expect(result.result).toBe('ship');
    expect(coverageExitCode(f.clone, f.head, f.gateRunDir)).toBe(0);
    expect(gateRoundsFor({ branch: f.branch, roundsPath })).toBe(2);
    expect(existsSync(queueConfigRoundsPathFor(f.clone))).toBe(false);
    const excludeAfter = existsSync(excludePath) ? await readFile(excludePath, 'utf8') : null;
    expect(excludeAfter).toBe(excludeBefore);

    // Point 3, end to end: whatever check-run's own env carries, the actual
    // `claude` process must still never see RIG_RUN_DIR.
    expect(existsSync(f.claudeEnvPath)).toBe(true);
    const claudeEnv = JSON.parse(await readFile(f.claudeEnvPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(claudeEnv.RIG_RUN_DIR).toBeUndefined();
  }, 60_000);

  it('one silent reviewer gives incomplete, and the real coverage check independently exits 1', async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'drives real git worktrees and a preload-patched spawn; exercised on POSIX only',
    );
    const f = await buildRealFixture('silent');
    savedNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import=${pathToFileURL(f.preloadPath).href}`;

    const result = await runGateRound({
      repoRoot: f.clone,
      item: ITEM,
      itemText: 'a fixture item for the silent-reviewer scenario',
      branch: f.branch,
      base: 'origin/master',
      head: f.head,
      gateRunDir: f.gateRunDir,
      config: f.runnerConfig,
      configPath: f.runnerConfigPath,
      now: makeClock(),
    });

    expect(result.result).toBe('incomplete');
    expect(result.reason).toBe('reviewer-incomplete');
    expect(coverageExitCode(f.clone, f.head, f.gateRunDir)).toBe(1);
  }, 60_000);

  it('onReviewer sees the real spawned pid, bracketed by starting and null, for the one real reviewer launch', async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'drives real git worktrees and a preload-patched spawn; exercised on POSIX only',
    );
    const f = await buildRealFixture('ship');
    savedNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import=${pathToFileURL(f.preloadPath).href}`;
    const seen: Array<string | number | null> = [];

    const result = await runGateRound({
      repoRoot: f.clone,
      item: ITEM,
      itemText: 'a fixture item for the onReviewer-pid scenario',
      branch: f.branch,
      base: 'origin/master',
      head: f.head,
      gateRunDir: f.gateRunDir,
      config: f.runnerConfig,
      configPath: f.runnerConfigPath,
      now: makeClock(),
      onReviewer: (value: string | number | null) => seen.push(value),
    });

    expect(result.result).toBe('ship');
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe('starting');
    expect(typeof seen[1]).toBe('number');
    expect(seen[1]).toBeGreaterThan(0);
    expect(seen[2]).toBeNull();
  }, 60_000);
});

/** Wraps a reviewer-launch handler so the fake run calls `onSpawn`, exactly
 * as a correctly-wired `run()` call for that launch would. */
const withSpawnPid =
  (handler: Handler, pid: number): Handler =>
  async (call, occurrence) => {
    call.onSpawn?.(pid);
    return handler(call, occurrence);
  };

describe('RP-620 gate-round: onReviewer brackets every reviewer launch attempt with starting/pid/null', () => {
  it('wires onSpawn only onto the reviewer-launch call, never any other run call', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    handlers['reviewer-launch'] = withSpawnPid(handlers['reviewer-launch']!, 4321);
    const { run, calls } = makeFakeRun(handlers);
    const seen: Array<string | number | null> = [];

    const result = await runGateRound({
      ...fixture,
      run,
      onReviewer: (v: string | number | null) => seen.push(v),
    });

    expect(result.result).toBe('ship');
    expect(seen).toEqual(['starting', 4321, null]);
    const launch = calls.find((c) => c.label === 'reviewer-launch')!;
    expect(typeof launch.onSpawn).toBe('function');
    const others = calls.filter((c) => c.label !== 'reviewer-launch');
    expect(others.length).toBeGreaterThan(0);
    for (const call of others) expect(call.onSpawn).toBeUndefined();
  });

  it('repeats the starting/pid/null sequence for each retry attempt of the same reviewer', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture, {
      reviewerPlan: (_role, attempt) => (attempt === 1 ? { kind: 'incomplete' } : { kind: 'ship' }),
    });
    handlers['reviewer-launch'] = withSpawnPid(handlers['reviewer-launch']!, 777);
    const { run } = makeFakeRun(handlers);
    const seen: Array<string | number | null> = [];

    const result = await runGateRound({
      ...fixture,
      run,
      onReviewer: (v: string | number | null) => seen.push(v),
    });

    expect(result.result).toBe('ship');
    expect(seen).toEqual(['starting', 777, null, 'starting', 777, null]);
  });

  it('without onReviewer, no run call carries onSpawn and the result is unchanged', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, calls } = makeFakeRun(handlers);

    const result = await runGateRound({ ...fixture, run });

    expect(result.result).toBe('ship');
    for (const call of calls) expect(call.onSpawn).toBeUndefined();
  });
});

describe('RP-620 gate-round: a failed onReviewer record never leaves a reviewer running unnoticed', () => {
  it("onReviewer('starting') throwing holds as gate-record-failed, with no reviewer spawned, never a rejection", async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, countOf } = makeFakeRun(handlers);
    const onReviewer = (value: string | number | null) => {
      if (value === 'starting') throw new Error('disk');
    };

    const result = await runGateRound({ ...fixture, run, onReviewer });

    expect(result.result).toBe('hold');
    expect(result.reason).toBe('gate-record-failed');
    expect(countOf('reviewer-launch')).toBe(0);
  });

  it('a failed onReviewer(null) after a good answer holds, in full', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const { run, countOf } = makeFakeRun(handlers);
    const onReviewer = (value: string | number | null) => {
      if (value === null) throw new Error('disk');
    };
    const result = await runGateRound({ ...fixture, run, onReviewer });
    expect(result).toMatchObject({
      result: 'hold',
      reason: 'gate-record-failed',
      blockers: [{ rule: 'gate-round', note: 'the running reviewer was not recorded: disk' }],
    });
    expect(countOf('reviewer-launch')).toBe(1);
  });

  it('a throw from onReviewer(pid) still lets the launch run to completion, then holds as gate-record-failed', async () => {
    const fixture = await baseParams();
    const { handlers } = defaultHandlers(fixture);
    const base = handlers['reviewer-launch']!;
    let ran = false;
    handlers['reviewer-launch'] = async (call, occurrence) => {
      call.onSpawn?.(4321);
      const out = await base(call, occurrence);
      ran = true; // the launch completed fully — never abandoned mid-flight
      return out;
    };
    const { run, countOf } = makeFakeRun(handlers);
    const seen: Array<string | number | null> = [];
    const onReviewer = (value: string | number | null) => {
      seen.push(value);
      if (typeof value === 'number') throw new Error('disk');
    };

    const result = await runGateRound({ ...fixture, run, onReviewer });

    expect(ran).toBe(true);
    expect(seen).toEqual(['starting', 4321, null]);
    expect(result.result).toBe('hold');
    expect(result.reason).toBe('gate-record-failed');
    expect(countOf('reviewer-launch')).toBe(1); // never retried after a record failure
  });
});
