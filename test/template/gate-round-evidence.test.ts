import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

// RP-521 — review rounds are evidence of work that was actually launched, not
// attempts to enter a gate. The counter must consume one budget unit only for
// a non-empty `reviewer-fan-out` decision at this checkout's exact HEAD. The
// tests exercise the public queue CLI and the public run-journal writer, so
// they do not prescribe how the counter remembers consumed decision identities.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const queueCli = path.join(scriptsDir, 'queue', 'index.mjs');
const journalModule = path.join(scriptsDir, 'run-journal.mjs');
const prShipSkill = path.join(universal, '.claude', 'skills', 'pr-ship', 'SKILL.md');

type Exit = { code: number; stdout: string; stderr: string };

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  }).trim();

const run = (args: string[], env: NodeJS.ProcessEnv): Promise<Exit> =>
  new Promise((resolve) => {
    execFile(process.execPath, [queueCli, ...args], { env }, (error, stdout, stderr) => {
      resolve({
        code: error && typeof error.code === 'number' ? error.code : 0,
        stdout: String(stdout),
        stderr: String(stderr),
      });
    });
  });

const runUntilExit = (args: string[], env: NodeJS.ProcessEnv): Promise<Exit> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [queueCli, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

const waitForFile = async (file: string) => {
  const deadline = Date.now() + 5_000;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const counterAt = async (configPath: string, branch: string) => {
  const pathForCounter = configPath.replace(/(\.json)?$/, '.gate-rounds.json');
  if (!existsSync(pathForCounter)) return 0;
  return (
    (JSON.parse(await readFile(pathForCounter, 'utf8')) as Record<string, number>)[branch] ?? 0
  );
};

type Fixture = { configPath: string; branch: string; head: string; root: string };

const fixture = async (maxGateRounds?: number): Promise<Fixture> => {
  const root = await mkdtemp(path.join(tmpdir(), 'gate-round-evidence-'));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote');
  await mkdir(repo);
  await mkdir(remote);
  git(remote, ['init', '--bare', '-q']);
  git(repo, ['init', '-q', '-b', 'main']);
  await mkdir(path.join(repo, '.claude'), { recursive: true });
  await writeFile(path.join(repo, '.gitignore'), '.claude/*.gate-rounds.json\n');
  await writeFile(path.join(repo, 'README.md'), 'x\n');
  await writeFile(
    path.join(repo, '.claude', 'queue.json'),
    JSON.stringify({
      adapter: 'plan-md',
      ...(maxGateRounds === undefined ? {} : { options: { maxGateRounds } }),
    }),
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  const branch = 'fix/rp-521';
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['push', '-q', '-u', 'origin', branch]);
  return {
    configPath: path.join(repo, '.claude', 'queue.json'),
    branch,
    head: git(repo, ['rev-parse', 'HEAD']),
    root,
  };
};

const journal = async () =>
  import(pathToFileURL(journalModule).href) as Promise<{
    LOCK_MAX_ATTEMPTS: number;
    recordDecision: (input: Record<string, unknown>) => unknown;
  }>;

const fanOut = async ({
  runDir,
  headSha,
  reviewers,
  why,
}: {
  runDir: string;
  headSha: string;
  reviewers: string[];
  why?: string;
}) => {
  const { recordDecision } = await journal();
  recordDecision({
    runDir,
    gate: 'reviewer-fan-out',
    verdict: 'launched',
    headSha,
    reviewers,
    why,
    now: '2026-10-18T00:00:00.000Z',
  });
};

const reserve = async (args: string[], env: NodeJS.ProcessEnv): Promise<string> => {
  const result = await run([...args, '--reserve'], env);
  if (result.code !== 0) throw new Error(`gate-round --reserve failed: ${result.stderr}`);
  const token = result.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
  if (!token)
    throw new Error(`gate-round --reserve did not emit a reservation token: ${result.stdout}`);
  return token;
};

// RP-656: a fixed, bounded vocabulary — never the raw stderr text, which can
// carry a local path or other detail a diagnostic must not repeat.
const classifyStderrCategory = (stderr: string): string => {
  const text = String(stderr ?? '');
  if (text.trim() === '') return 'none';
  if (/ebusy|resource busy|remained held/i.test(text)) return 'busy';
  if (/enoent|no such file/i.test(text)) return 'not-found';
  if (/eacces|eperm|permission denied/i.test(text)) return 'permission';
  if (/etimedout|timed out|timeout/i.test(text)) return 'timeout';
  return 'other';
};

const describeConsumerOutcome = (outcome: Pick<Exit, 'code' | 'stderr'>) => ({
  exitCode: outcome.code,
  stderrCategory: classifyStderrCategory(outcome.stderr),
});

// RP-656: when the two-consumer outcome diverges from the expected [0, 0] /
// single-count shape (observed on windows-e2e-node-22 as [0, 1]), the
// assertion failure must carry each consumer's exit code and a safe
// classified stderr category, plus the counter read once both consumers had
// completed — never the raw stderr text.
const concurrentConsumptionDiagnostic = (
  outcomes: [Pick<Exit, 'code' | 'stderr'>, Pick<Exit, 'code' | 'stderr'>],
  counterAfterCompletion: number,
): string => {
  const [first, second] = outcomes;
  return JSON.stringify({
    first: describeConsumerOutcome(first),
    second: describeConsumerOutcome(second),
    counterAfterCompletion,
  });
};

describe('RP-521 — gate-round consumes only recorded reviewer fan-out evidence', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => removeFixture(root)));
  });

  const newFixture = async (maxGateRounds?: number) => {
    const value = await fixture(maxGateRounds);
    roots.push(value.root);
    return value;
  };

  const startCounterWriteBarrier = async ({
    value,
    actionArgs,
    env,
    inactivityDeadlineMs,
    maxJournalWaits,
  }: {
    value: Fixture;
    actionArgs: string[];
    env: NodeJS.ProcessEnv;
    inactivityDeadlineMs: number;
    maxJournalWaits: number;
  }) => {
    const marker = path.join(value.root, 'counter-write-paused');
    const resume = path.join(value.root, 'counter-write-resume');
    const throwLog = path.join(value.root, 'counter-write-throw');
    const progress = path.join(value.root, 'journal-lock-progress');
    // RP-656: the child's own view of the bound it parsed and its progress
    // count at the moment of its own throw, so a contradicting busy-failure
    // assertion can be decided from these files without rerunning.
    const childBoundFile = path.join(value.root, 'counter-write-child-bound');
    const progressAtThrowFile = path.join(value.root, 'counter-write-progress-at-throw');
    const preload = path.join(value.root, 'pause-counter-write.mjs');
    await writeFile(
      preload,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.writeFileSync;
let paused = false;
fs.writeFileSync = function(file, ...args) {
  if (!paused && String(file).startsWith(process.env.RP521_ROUNDS + '.') && String(file).endsWith('.tmp')) {
    paused = true;
    original.call(this, process.env.RP521_MARKER, 'before counter persistence');
    const maxJournalWaits = Number(process.env.RP521_MAX_JOURNAL_WAITS ?? '0');
    let observedJournalWaits = 0;
    try {
      const progress = process.env.RP521_PROGRESS;
      // Counted in polls, not clock time, so a stall of the whole machine
      // costs one poll rather than the window.
      const pollMs = 10;
      let idleMs = 0;
      while (!fs.existsSync(process.env.RP521_RESUME) && idleMs < ${inactivityDeadlineMs}) {
        // One positional read: readFileSync reads to EOF and can join the old
        // value with the rewritten one ("9" then "0" parsed as 90).
        let journalWaits = 0;
        if (progress && fs.existsSync(progress)) {
          const fd = fs.openSync(progress, 'r');
          try {
            const buffer = Buffer.alloc(32);
            journalWaits = Number(buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, 32, 0)));
          } finally {
            fs.closeSync(fd);
          }
        }
        if (Number.isSafeInteger(journalWaits) && journalWaits > observedJournalWaits) {
          observedJournalWaits = journalWaits;
          if (maxJournalWaits === 0 || journalWaits > maxJournalWaits) {
            throw new Error('counter write barrier exceeded journal lock bound');
          }
          idleMs = 0;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
        idleMs += pollMs;
      }
      if (!fs.existsSync(process.env.RP521_RESUME)) throw new Error('counter write barrier timed out');
    } catch (error) {
      // RP-596: written only on the throw path, after the measured interval.
      original.call(this, process.env.RP521_THROWLOG, String(error?.message ?? error));
      // RP-656: guarded separately so a write failure here never masks the
      // original throw above.
      try {
        original.call(this, process.env.RP521_CHILD_BOUND, String(maxJournalWaits));
        original.call(this, process.env.RP521_PROGRESS_AT_THROW, String(observedJournalWaits));
      } catch {}
      throw error;
    }
  }
  return original.call(this, file, ...args);
};
syncBuiltinESMExports();
`,
    );
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(preload).href, queueCli, ...actionArgs],
      {
        cwd: path.join(value.root, 'repo'),
        env: {
          ...env,
          RP521_ROUNDS: value.configPath.replace(/(\.json)?$/, '.gate-rounds.json'),
          RP521_MARKER: marker,
          RP521_RESUME: resume,
          RP521_PROGRESS: progress,
          RP521_MAX_JOURNAL_WAITS: String(maxJournalWaits),
          RP521_THROWLOG: throwLog,
          RP521_CHILD_BOUND: childBoundFile,
          RP521_PROGRESS_AT_THROW: progressAtThrowFile,
        },
      },
    );
    const stderr: string[] = [];
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)));
    const exit = new Promise<number | null>((resolve) => child.once('close', resolve));

    return {
      child,
      marker,
      progress,
      resume,
      stderr,
      exit,
      throwLog,
      childBoundFile,
      progressAtThrowFile,
    };
  };

  // RP-596: the facts a failing barrier case needs to tell its candidate
  // mechanisms apart (lock lost while parked, a non-journal error escaping the
  // append, a child throw). Read only after the measured interval.
  // RP-656: reads the child-owned bound/progress files defensively — absence
  // (the normal passing path) is reported as `null`, never thrown.
  const readChildNumber = async (file: string | undefined): Promise<number | null> => {
    if (!file) return null;
    try {
      const value = Number(await readFile(file, 'utf8'));
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  };

  const barrierDiagnostic = async (
    barrier: {
      stderr: string[];
      throwLog: string;
      childBoundFile?: string;
      progressAtThrowFile?: string;
    },
    facts: Record<string, unknown>,
    appendFailure: unknown,
    evidenceChanged: boolean,
  ): Promise<string> => {
    const failure = appendFailure as
      | { name?: string; message?: string; failure?: string; attempts?: number; code?: string }
      | undefined;
    let childThrew: string | null;
    try {
      childThrew = await readFile(barrier.throwLog, 'utf8');
    } catch {
      childThrew = null;
    }
    const childParsedBound = await readChildNumber(barrier.childBoundFile);
    const childProgressAtThrow = await readChildNumber(barrier.progressAtThrowFile);
    return JSON.stringify({
      ...facts,
      childStderr: barrier.stderr.join('').slice(-2000),
      childThrew,
      childParsedBound,
      childProgressAtThrow,
      appendFailure:
        failure === undefined
          ? null
          : {
              name: failure.name,
              failure: failure.failure,
              attempts: failure.attempts,
              code: failure.code,
              message: String(failure.message ?? '').slice(0, 300),
            },
      evidenceChanged,
    });
  };

  it('does not consume a round when the declared run has no reviewer fan-out record', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-no-fanout-'));
    roots.push(runDir);

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/fan-out|evidence|reservation|launch/i);
    const checked = await run(
      ['gate-round', '--check', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );
    expect(checked.code, checked.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses a post-launch call when no run directory is declared', async () => {
    const value = await newFixture();

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: undefined },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/run|evidence|reservation|fan-out/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses reconciliation when no declared run can scope the historic evidence', async () => {
    const value = await newFixture();

    const result = await run(
      ['gate-round', '--reconcile', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: undefined },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/run|reconcile|evidence/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('makes pr-ship reserve a durable slot before launch and fail when its fan-out cannot be recorded', async () => {
    const skill = await readFile(prShipSkill, 'utf8');

    expect(skill).toMatch(/gate-round\s+--reserve/);
    expect(skill).toMatch(/fan-out[^\n]*(fail|refus)|(?:fail|refus)[^\n]*fan-out/i);
    expect(skill).not.toMatch(
      /catch\s*\([^)]*isTraceExhausted[^)]*\)[\s\S]{0,300}?(?:return|continue)/,
    );
  });

  it('reserves an unspent slot with an opaque token without regranting it to a shared run', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-shared-run-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];

    const created = await run([...args, '--reserve'], env);
    expect(created.code, created.stderr).toBe(0);
    const token = created.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    const resumed = await run([...args, '--reserve', '--reservation', token!], env);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stdout).toMatch(/reservation.*resum|resum.*reservation/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    const duplicate = await run([...args, '--reserve'], env);
    expect(duplicate.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('requires a post-reservation fan-out bound to the reservation token instead of reusing an older event', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-seq-floor-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });

    const reserved = await run([...args, '--reserve'], env);
    expect(reserved.code, reserved.stderr).toBe(0);
    const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();

    const oldEvent = await run([...args, '--reservation', token!], env);
    expect(oldEvent.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token!}`,
    });
    const counted = await run([...args, '--reservation', token!], env);
    expect(counted.code, counted.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('accounts for every launch under a duplicated reservation token before refusing further use', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-double-fanout-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const reserved = await run([...args, '--reserve'], env);
    expect(reserved.code, reserved.stderr).toBe(0);
    const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token!}`,
    });
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${token!}`,
    });

    const consumed = await run([...args, '--reservation', token!], env);

    expect(consumed.code).toBe(1);
    expect(consumed.stderr).toMatch(/fan-out|evidence|reservation|reconcile/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
    const replay = await run([...args, '--reservation', token!], env);
    expect(replay.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('acknowledges a replayed consumed reservation token without recounting its fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-replay-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const reserved = await run([...args, '--reserve'], env);
    expect(reserved.code, reserved.stderr).toBe(0);
    const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token!}`,
    });
    const consumed = await run([...args, '--reservation', token!], env);
    expect(consumed.code, consumed.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    const replay = await run([...args, '--reservation', token!], env);

    expect(replay.code, replay.stderr).toBe(0);
    expect(replay.stdout).toMatch(/reservation|already|consumed/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('accounts for a later fan-out under a completed reservation token before refusing reuse', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-completed-late-fanout-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${token}`,
    });
    const late = await run([...args, '--reservation', token], env);

    expect(late.code).toBe(1);
    expect(late.stderr).toMatch(/fan-out|evidence|reservation|reuse/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
    const replay = await run([...args, '--reservation', token], env);
    expect(replay.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('acknowledges concurrent consumption of one reservation token without recounting its fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-concurrent-replay-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const reserved = await run([...args, '--reserve'], env);
    expect(reserved.code, reserved.stderr).toBe(0);
    const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token!}`,
    });

    const results = await Promise.all([
      run([...args, '--reservation', token!], env),
      run([...args, '--reservation', token!], env),
    ]);
    // RP-656: guarded so an unparseable counter file fails this assertion with
    // the diagnostic below, never a JSON.parse error that replaces it.
    let counterAfterCompletion: number;
    try {
      counterAfterCompletion = await counterAt(value.configPath, value.branch);
    } catch {
      counterAfterCompletion = Number.NaN;
    }
    const diagnostic = concurrentConsumptionDiagnostic(results, counterAfterCompletion);

    expect(results.map(({ code }) => code).sort(), diagnostic).toEqual([0, 0]);
    expect(counterAfterCompletion, diagnostic).toBe(1);
  });

  // RP-656: when the two-child outcome diverges from [0, 0] (observed on
  // windows-e2e-node-22 as [0, 1]), the assertion failure must carry each
  // consumer's exit code plus a safe classified stderr category — never the
  // raw stderr text — and the counter state as it stood once both consumers
  // had completed, since the counter assertion below it is never reached.
  it('builds a failure-only diagnostic naming each consumer outcome and the post-completion counter, without raw stderr text', () => {
    const first = { code: 0, stderr: '' };
    const second = {
      code: 1,
      stderr: "Error: EBUSY: resource busy or locked, open '/Users/secret/queue.json'",
    };
    const diagnostic = concurrentConsumptionDiagnostic([first, second], 2);
    const parsed = JSON.parse(diagnostic) as Record<string, unknown>;
    expect(parsed.first, diagnostic).toMatchObject({ exitCode: 0 });
    expect(parsed.second, diagnostic).toMatchObject({ exitCode: 1 });
    expect((parsed.second as { stderrCategory: string }).stderrCategory, diagnostic).toBe('busy');
    expect(diagnostic).not.toContain('secret');
    expect(parsed.counterAfterCompletion, diagnostic).toBe(2);
  });

  it('refuses a post-launch call without the durable fan-out bound to its reservation', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-no-fanout-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const reserved = await run([...args, '--reserve'], env);
    expect(reserved.code, reserved.stderr).toBe(0);
    const token = reserved.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();

    const postLaunch = await run([...args, '--reservation', token!], env);

    expect(postLaunch.code).toBe(1);
    expect(postLaunch.stderr).toMatch(/fan-out|evidence|reservation|launch/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('releases an unused reservation so a different declared run can reserve the slot', async () => {
    const value = await newFixture();
    const firstRun = await mkdtemp(path.join(tmpdir(), 'rp521-release-first-'));
    const secondRun = await mkdtemp(path.join(tmpdir(), 'rp521-release-second-'));
    roots.push(firstRun, secondRun);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const created = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: firstRun });
    expect(created.code, created.stderr).toBe(0);
    const token = created.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();

    const released = await run([...args, '--release', '--reservation', token!], {
      ...process.env,
      RIG_RUN_DIR: firstRun,
    });
    expect(released.code, released.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    const next = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: secondRun });
    expect(next.code, next.stderr).toBe(0);
    expect(next.stdout).toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses to release a reservation once its token-bound fan-out was launched', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-release-launched-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });

    const released = await run([...args, '--release', '--reservation', token], env);

    expect(released.code).toBe(1);
    expect(released.stderr).toMatch(/fan-out|evidence|reservation|launch/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses a completed reservation token from a different declared run', async () => {
    const value = await newFixture();
    const ownerRun = await mkdtemp(path.join(tmpdir(), 'rp521-completed-owner-'));
    const otherRun = await mkdtemp(path.join(tmpdir(), 'rp521-completed-other-'));
    roots.push(ownerRun, otherRun);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const ownerEnv = { ...process.env, RIG_RUN_DIR: ownerRun };
    const token = await reserve(args, ownerEnv);
    await fanOut({
      runDir: ownerRun,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], ownerEnv)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    const foreign = await run([...args, '--reservation', token], {
      ...process.env,
      RIG_RUN_DIR: otherRun,
    });

    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toMatch(/reservation|branch|head|run/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('refuses a second reservation when spent rounds and an active reservation fill the base cap', async () => {
    const value = await newFixture();
    const firstRun = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-cap-first-'));
    const secondRun = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-cap-second-'));
    roots.push(firstRun, secondRun);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    await writeFile(counterPath, JSON.stringify({ [value.branch]: 2 }));
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];

    const first = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: firstRun });
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);

    const blocked = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: secondRun });
    expect(blocked.code).toBe(2);
    expect(blocked.stdout).not.toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('admits only one simultaneous final-slot reservation across declared runs', async () => {
    const value = await newFixture();
    const firstRun = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-race-first-'));
    const secondRun = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-race-second-'));
    roots.push(firstRun, secondRun);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    await writeFile(counterPath, JSON.stringify({ [value.branch]: 2 }));
    const args = [
      'gate-round',
      '--branch',
      value.branch,
      '--config',
      value.configPath,
      '--reserve',
    ];

    const results = await Promise.all([
      run(args, { ...process.env, RIG_RUN_DIR: firstRun }),
      run(args, { ...process.env, RIG_RUN_DIR: secondRun }),
    ]);

    expect(results.map((result) => result.code).sort()).toEqual([0, 2]);
    expect(results.filter((result) => /\breservation\s+[^\s]+/i.test(result.stdout))).toHaveLength(
      1,
    );
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('treats the counter lock held by another reservation as internal state, while still refusing source dirt', async () => {
    const value = await newFixture();
    const firstRun = await mkdtemp(path.join(tmpdir(), 'rp521-lock-holder-first-'));
    const secondRun = await mkdtemp(path.join(tmpdir(), 'rp521-lock-holder-second-'));
    const dirtyRun = await mkdtemp(path.join(tmpdir(), 'rp521-lock-holder-dirty-'));
    roots.push(firstRun, secondRun, dirtyRun);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${counterPath}.lock`;
    const preload = path.join(value.root, 'hold-gate-round-lock.cjs');
    const observerPreload = path.join(value.root, 'observe-git-status.cjs');
    const marker = path.join(value.root, 'gate-round-lock-held');
    const observedStatus = path.join(value.root, 'git-status-observed');
    const release = path.join(value.root, 'release-gate-round-lock');
    await writeFile(counterPath, JSON.stringify({ [value.branch]: 2 }));
    await writeFile(
      preload,
      [
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const openSync = fs.openSync;',
        'fs.openSync = (file, flags, ...rest) => {',
        '  const descriptor = openSync(file, flags, ...rest);',
        "  if (file === process.env.RP521_LOCK_PATH && flags === 'wx') {",
        "    fs.writeFileSync(process.env.RP521_LOCK_MARKER, 'held\\n');",
        '    const started = Date.now();',
        '    while (!fs.existsSync(process.env.RP521_LOCK_RELEASE)) {',
        "      if (Date.now() - started > 5_000) throw new Error('timed out holding the gate-round lock');",
        '      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);',
        '    }',
        '  }',
        '  return descriptor;',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );
    await writeFile(
      observerPreload,
      [
        "const childProcess = require('node:child_process');",
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const execFileSync = childProcess.execFileSync;',
        'childProcess.execFileSync = (command, args, ...rest) => {',
        '  const output = execFileSync(command, args, ...rest);',
        "  if (command === 'git' && Array.isArray(args) && args[0] === 'status') {",
        "    fs.writeFileSync(process.env.RP521_STATUS_MARKER, 'observed\\n');",
        '  }',
        '  return output;',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );
    const args = [
      'gate-round',
      '--branch',
      value.branch,
      '--config',
      value.configPath,
      '--reserve',
    ];
    const first = runUntilExit(args, {
      ...process.env,
      NODE_OPTIONS: `--require=${preload}`,
      RIG_RUN_DIR: firstRun,
      RP521_LOCK_PATH: lockPath,
      RP521_LOCK_MARKER: marker,
      RP521_LOCK_RELEASE: release,
    });
    await waitForFile(marker);
    expect(
      git(path.dirname(path.dirname(value.configPath)), [
        'status',
        '--porcelain',
        '--untracked-files=all',
      ]),
    ).toBe('?? .claude/queue.gate-rounds.json.lock');

    let firstResult: Exit;
    let secondResult: Exit;
    try {
      const second = runUntilExit(args, {
        ...process.env,
        NODE_OPTIONS: `--require=${observerPreload}`,
        RIG_RUN_DIR: secondRun,
        RP521_STATUS_MARKER: observedStatus,
      });
      await waitForFile(observedStatus);
      await writeFile(release, 'release\n');
      [firstResult, secondResult] = await Promise.all([first, second]);
    } finally {
      if (!existsSync(release)) await writeFile(release, 'release\n');
      await first;
    }

    expect(firstResult.code, firstResult.stderr).toBe(0);
    expect(secondResult.code, secondResult.stderr).toBe(2);
    expect(secondResult.stderr).not.toMatch(/working tree is dirty/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);

    await writeFile(
      path.join(path.dirname(path.dirname(value.configPath)), 'README.md'),
      'changed\n',
    );
    const dirty = await run(args, { ...process.env, RIG_RUN_DIR: dirtyRun });
    expect(dirty.code).toBe(1);
    expect(dirty.stderr).toMatch(/working tree is dirty/i);
  });

  it('treats the current counter temp write as internal state, while refusing other dirty paths', async () => {
    const value = await newFixture();
    const firstRun = await mkdtemp(path.join(tmpdir(), 'rp521-temp-holder-first-'));
    const secondRun = await mkdtemp(path.join(tmpdir(), 'rp521-temp-holder-second-'));
    const dirtyRun = await mkdtemp(path.join(tmpdir(), 'rp521-temp-holder-dirty-'));
    roots.push(firstRun, secondRun, dirtyRun);
    const repo = path.dirname(path.dirname(value.configPath));
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${counterPath}.lock`;
    const otherLockPath = path.join(repo, '.claude', 'other.gate-rounds.json.lock');
    const preload = path.join(value.root, 'hold-gate-round-temp.cjs');
    const observerPreload = path.join(value.root, 'observe-git-status.cjs');
    const marker = path.join(value.root, 'gate-round-temp-written');
    const observedStatus = path.join(value.root, 'git-status-observed');
    const release = path.join(value.root, 'release-gate-round-temp');
    await writeFile(counterPath, JSON.stringify({ [value.branch]: 2 }));
    await writeFile(
      preload,
      [
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const writeFileSync = fs.writeFileSync;',
        'fs.writeFileSync = (file, ...rest) => {',
        '  const result = writeFileSync(file, ...rest);',
        "  if (typeof file === 'string' && file.startsWith(`${process.env.RP521_COUNTER_PATH}.`) && file.endsWith('.tmp')) {",
        "    fs.writeFileSync(process.env.RP521_TEMP_MARKER, 'written\\n');",
        '    const started = Date.now();',
        '    while (!fs.existsSync(process.env.RP521_TEMP_RELEASE)) {',
        "      if (Date.now() - started > 5_000) throw new Error('timed out holding the gate-round temp');",
        '      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);',
        '    }',
        '  }',
        '  return result;',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );
    await writeFile(
      observerPreload,
      [
        "const childProcess = require('node:child_process');",
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const execFileSync = childProcess.execFileSync;',
        'childProcess.execFileSync = (command, args, ...rest) => {',
        '  const output = execFileSync(command, args, ...rest);',
        "  if (command === 'git' && Array.isArray(args) && args[0] === 'status') {",
        "    fs.writeFileSync(process.env.RP521_STATUS_MARKER, 'observed\\n');",
        '  }',
        '  return output;',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );
    const args = [
      'gate-round',
      '--branch',
      value.branch,
      '--config',
      value.configPath,
      '--reserve',
    ];
    const first = runUntilExit(args, {
      ...process.env,
      NODE_OPTIONS: `--require=${preload}`,
      RIG_RUN_DIR: firstRun,
      RP521_COUNTER_PATH: counterPath,
      RP521_TEMP_MARKER: marker,
      RP521_TEMP_RELEASE: release,
    });
    await waitForFile(marker);
    const status = git(repo, ['status', '--porcelain', '--untracked-files=all']);
    expect(status).toContain('?? .claude/queue.gate-rounds.json.lock');
    expect(status).toMatch(/\?\? \.claude\/queue\.gate-rounds\.json\.\d+\.tmp/);

    let firstResult: Exit;
    let secondResult: Exit;
    try {
      const second = runUntilExit(args, {
        ...process.env,
        NODE_OPTIONS: `--require=${observerPreload}`,
        RIG_RUN_DIR: secondRun,
        RP521_STATUS_MARKER: observedStatus,
      });
      await waitForFile(observedStatus);
      await writeFile(release, 'release\n');
      [firstResult, secondResult] = await Promise.all([first, second]);
    } finally {
      if (!existsSync(release)) await writeFile(release, 'release\n');
      await first;
    }

    expect(firstResult.code, firstResult.stderr).toBe(0);
    expect(secondResult.code, secondResult.stderr).toBe(2);
    expect(secondResult.stderr).not.toMatch(/working tree is dirty/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);

    await writeFile(lockPath, 'tracked lock\n');
    git(repo, ['add', lockPath]);
    git(repo, ['commit', '-q', '-m', 'track current counter lock']);
    git(repo, ['push', '-q']);
    await writeFile(lockPath, 'changed tracked lock\n');
    const trackedLock = await run(args, { ...process.env, RIG_RUN_DIR: dirtyRun });
    expect(trackedLock.code).toBe(1);
    expect(trackedLock.stderr).toMatch(/working tree is dirty/i);

    await writeFile(lockPath, 'tracked lock\n');
    await writeFile(otherLockPath, 'other lock\n');
    const otherLock = await run(args, { ...process.env, RIG_RUN_DIR: dirtyRun });
    expect(otherLock.code).toBe(1);
    expect(otherLock.stderr).toMatch(/working tree is dirty/i);

    await unlink(otherLockPath);
    await writeFile(path.join(repo, 'unrelated-source.txt'), 'source dirt\n');
    const arbitraryDirt = await run(args, { ...process.env, RIG_RUN_DIR: dirtyRun });
    expect(arbitraryDirt.code).toBe(1);
    expect(arbitraryDirt.stderr).toMatch(/working tree is dirty/i);
    await unlink(path.join(repo, 'unrelated-source.txt'));

    for (const invalidPid of ['0', '01']) {
      const invalidTemp = `${counterPath}.${invalidPid}.tmp`;
      await writeFile(invalidTemp, 'not a process temp\n');
      const invalidPidTemp = await run(args, { ...process.env, RIG_RUN_DIR: dirtyRun });
      expect(invalidPidTemp.code).toBe(1);
      expect(invalidPidTemp.stderr).toMatch(/working tree is dirty/i);
      await unlink(invalidTemp);
    }
  });

  it('treats only the current untracked counter reclaim marker as internal state', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp544-current-reclaim-marker-'));
    roots.push(runDir);
    const repo = path.dirname(path.dirname(value.configPath));
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const reclaimPath = `${counterPath}.lock.reclaim`;
    const foreignReclaimPath = path.join(repo, '.claude', 'foreign.gate-rounds.json.lock.reclaim');
    const lookalikeReclaimPath = `${reclaimPath}.tmp`;
    const receiptKey = `\u0000rig:gate-round-evidence:${JSON.stringify([value.branch, 'retained-receipt'])}`;
    const counterContents = JSON.stringify({ [value.branch]: 2, [receiptKey]: 1 });
    const args = ['gate-round', '--check', '--branch', value.branch, '--config', value.configPath];
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const check = () => run(args, env);

    await writeFile(counterPath, counterContents);
    const baseline = await check();

    await writeFile(reclaimPath, 'reclaiming\n');
    const reclaimStatus = git(repo, ['status', '--porcelain', '--untracked-files=all']);
    const currentReclaim = await check();
    await unlink(reclaimPath);

    await writeFile(foreignReclaimPath, 'foreign reclaim\n');
    const foreignReclaim = await check();
    await unlink(foreignReclaimPath);

    await writeFile(lookalikeReclaimPath, 'lookalike reclaim\n');
    const lookalikeReclaim = await check();
    await unlink(lookalikeReclaimPath);

    await writeFile(reclaimPath, 'tracked reclaim\n');
    git(repo, ['add', reclaimPath]);
    git(repo, ['commit', '-q', '-m', 'track current counter reclaim marker']);
    git(repo, ['push', '-q']);
    await writeFile(reclaimPath, 'changed tracked reclaim\n');
    const trackedReclaim = await check();
    await writeFile(reclaimPath, 'tracked reclaim\n');

    await writeFile(path.join(repo, 'unrelated-source.txt'), 'source dirt\n');
    const sourceDirt = await check();
    await unlink(path.join(repo, 'unrelated-source.txt'));

    expect(baseline.code, baseline.stderr).toBe(0);
    expect(reclaimStatus).toBe('?? .claude/queue.gate-rounds.json.lock.reclaim');
    expect(currentReclaim.code, currentReclaim.stderr).toBe(0);
    for (const result of [foreignReclaim, lookalikeReclaim, trackedReclaim, sourceDirt]) {
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/working tree is dirty/i);
    }
    expect(await readFile(counterPath, 'utf8')).toBe(counterContents);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('refuses to resume a reservation token from a different declared run', async () => {
    const value = await newFixture();
    const ownerRun = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-owner-'));
    const otherRun = await mkdtemp(path.join(tmpdir(), 'rp521-reservation-other-'));
    roots.push(ownerRun, otherRun);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const created = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: ownerRun });
    expect(created.code, created.stderr).toBe(0);
    const token = created.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();

    const foreign = await run([...args, '--reserve', '--reservation', token!], {
      ...process.env,
      RIG_RUN_DIR: otherRun,
    });

    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toMatch(/reservation|branch|head|run/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    const foreignRelease = await run([...args, '--release', '--reservation', token!], {
      ...process.env,
      RIG_RUN_DIR: otherRun,
    });
    expect(foreignRelease.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    const ownerResume = await run([...args, '--reserve', '--reservation', token!], {
      ...process.env,
      RIG_RUN_DIR: ownerRun,
    });
    expect(ownerResume.code, ownerResume.stderr).toBe(0);
  });

  it('keeps --check read-only so another run can reserve the final available slot', async () => {
    const value = await newFixture();
    const checkedRun = await mkdtemp(path.join(tmpdir(), 'rp521-check-read-only-'));
    const reservingRun = await mkdtemp(path.join(tmpdir(), 'rp521-check-reserve-after-'));
    roots.push(checkedRun, reservingRun);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    await writeFile(counterPath, JSON.stringify({ [value.branch]: 2 }));
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];

    const checked = await run([...args, '--check'], { ...process.env, RIG_RUN_DIR: checkedRun });
    expect(checked.code, checked.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);

    const reserved = await run([...args, '--reserve'], {
      ...process.env,
      RIG_RUN_DIR: reservingRun,
    });
    expect(reserved.code, reserved.stderr).toBe(0);
    expect(reserved.stdout).toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('refuses conflicting --check --reserve flags without creating a held slot', async () => {
    const value = await newFixture();
    const checkedRun = await mkdtemp(path.join(tmpdir(), 'rp521-check-reserve-conflict-'));
    const reservingRun = await mkdtemp(path.join(tmpdir(), 'rp521-check-reserve-next-'));
    const reconcileRun = await mkdtemp(path.join(tmpdir(), 'rp521-check-reconcile-conflict-'));
    roots.push(checkedRun, reservingRun, reconcileRun);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];

    const conflicting = await run([...args, '--check', '--reserve'], {
      ...process.env,
      RIG_RUN_DIR: checkedRun,
    });

    expect(conflicting.code).toBe(1);
    expect(conflicting.stdout).not.toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    const next = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: reservingRun });
    expect(next.code, next.stderr).toBe(0);
    expect(next.stdout).toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    const token = next.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();
    const checkRelease = await run([...args, '--check', '--release', '--reservation', token!], {
      ...process.env,
      RIG_RUN_DIR: reservingRun,
    });
    expect(checkRelease.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect(
      (
        await run([...args, '--reserve', '--reservation', token!], {
          ...process.env,
          RIG_RUN_DIR: reservingRun,
        })
      ).code,
    ).toBe(0);

    await fanOut({ runDir: reconcileRun, headSha: value.head, reviewers: ['code-reviewer'] });
    const checkReconcile = await run([...args, '--check', '--reconcile'], {
      ...process.env,
      RIG_RUN_DIR: reconcileRun,
    });
    expect(checkReconcile.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses --reserve --release without creating a held slot', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-release-conflict-'));
    roots.push(runDir);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');

    const result = await run(
      [
        'gate-round',
        '--branch',
        value.branch,
        '--config',
        value.configPath,
        '--reserve',
        '--release',
      ],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(existsSync(counterPath)).toBe(false);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses --reserve --reconcile without creating a held slot', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reserve-reconcile-conflict-'));
    roots.push(runDir);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');

    const result = await run(
      [
        'gate-round',
        '--branch',
        value.branch,
        '--config',
        value.configPath,
        '--reserve',
        '--reconcile',
      ],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(existsSync(counterPath)).toBe(false);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses --release --reconcile without changing counter state', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-release-reconcile-conflict-'));
    roots.push(runDir);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');

    const result = await run(
      [
        'gate-round',
        '--branch',
        value.branch,
        '--config',
        value.configPath,
        '--release',
        '--reconcile',
      ],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(existsSync(counterPath)).toBe(false);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses --reconcile with a reservation token without consuming tokenless evidence', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-reconcile-reservation-conflict-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');

    const result = await run(
      [
        'gate-round',
        '--branch',
        value.branch,
        '--config',
        value.configPath,
        '--reconcile',
        '--reservation',
        'not-a-reservation',
      ],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(existsSync(counterPath)).toBe(false);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses a pre-existing counter lock without removing it or changing rounds', async () => {
    const value = await newFixture();
    const roundsPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${roundsPath}.lock`;
    const reservationToken = `${process.pid}-${Date.now()}`;
    await writeFile(roundsPath, JSON.stringify({ [value.branch]: 1 }));
    await writeFile(lockPath, 'held\n');
    const beforeRounds = await readFile(roundsPath, 'utf8');
    const beforeLock = await readFile(lockPath, 'utf8');
    const { reserveGateRound } = await import(
      pathToFileURL(path.join(scriptsDir, 'queue', 'gate-rounds.mjs')).href
    );

    expect(() =>
      reserveGateRound({
        branch: value.branch,
        roundsPath,
        max: 3,
        reservation: {
          branch: value.branch,
          head: value.head,
          runDir: value.root,
          seqFloor: 0,
          token: reservationToken,
          ticket: null,
          authorizationHead: null,
        },
      }),
    ).toThrow(/remained held/);
    expect(await readFile(roundsPath, 'utf8')).toBe(beforeRounds);
    expect(await readFile(lockPath, 'utf8')).toBe(beforeLock);
  });

  it('reports persisted counter state when owned lock cleanup fails after consuming a fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp544-cli-owned-lock-removal-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const reservation = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${reservation}`,
    });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${counterPath}.lock`;
    const preload = path.join(value.root, 'fail-owned-counter-lock-removal.cjs');
    await writeFile(
      preload,
      [
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const rmSync = fs.rmSync;',
        'fs.rmSync = (target, options) => {',
        "  if (target === process.env.RP544_LOCK_PATH) throw Object.assign(new Error('injected owned lock removal failure'), { code: 'EPERM' });",
        '  return rmSync(target, options);',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );

    const result = await run([...args, '--reservation', reservation], {
      ...env,
      NODE_OPTIONS: `--require=${preload}`,
      RP544_LOCK_PATH: lockPath,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/persist|uncertain|may.*count/i);
    expect(result.stderr).toMatch(/inspect.*(?:counter|receipt)|(?:counter|receipt).*inspect/i);
    expect(result.stderr).not.toMatch(/retrying costs nothing|before any round is counted/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    expect(
      Object.entries(stored).some(
        ([key, count]) =>
          key.startsWith('\u0000rig:gate-round-evidence:') &&
          key.includes(value.branch) &&
          count === 1,
      ),
    ).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('reports a persisted reservation when owned lock cleanup fails after reserving', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp544-cli-owned-lock-reserve-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${counterPath}.lock`;
    const preload = path.join(value.root, 'fail-owned-reservation-lock-removal.cjs');
    await writeFile(
      preload,
      [
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const rmSync = fs.rmSync;',
        'fs.rmSync = (target, options) => {',
        "  if (target === process.env.RP544_LOCK_PATH) throw Object.assign(new Error('injected owned lock removal failure'), { code: 'EPERM' });",
        '  return rmSync(target, options);',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );

    const result = await run([...args, '--reserve'], {
      ...env,
      NODE_OPTIONS: `--require=${preload}`,
      RP544_LOCK_PATH: lockPath,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/persist|uncertain|may.*count/i);
    expect(result.stderr).toMatch(
      /inspect.*(?:counter|reservation)|(?:counter|reservation).*inspect/i,
    );
    expect(result.stderr).not.toMatch(/retrying costs nothing|before any round is counted/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    expect(
      Object.entries(stored).some(
        ([key, count]) => key.startsWith('\u0000rig:gate-round-reservation:') && count === 1,
      ),
    ).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('reports a persisted released reservation when owned lock cleanup fails after releasing', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp544-cli-owned-lock-release-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const reservation = await reserve(args, env);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${counterPath}.lock`;
    const preload = path.join(value.root, 'fail-owned-release-lock-removal.cjs');
    await writeFile(
      preload,
      [
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const rmSync = fs.rmSync;',
        'fs.rmSync = (target, options) => {',
        "  if (target === process.env.RP544_LOCK_PATH) throw Object.assign(new Error('injected owned lock removal failure'), { code: 'EPERM' });",
        '  return rmSync(target, options);',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );

    const result = await run([...args, '--release', '--reservation', reservation], {
      ...env,
      NODE_OPTIONS: `--require=${preload}`,
      RP544_LOCK_PATH: lockPath,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/persist|uncertain|may.*count/i);
    expect(result.stderr).toMatch(
      /inspect.*(?:counter|reservation)|(?:counter|reservation).*inspect/i,
    );
    expect(result.stderr).not.toMatch(/retrying costs nothing|before any round is counted/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    expect(
      Object.entries(stored).some(
        ([key, count]) =>
          key.startsWith('\u0000rig:gate-round-reservation-released:') && count === 1,
      ),
    ).toBe(true);
    expect(
      Object.keys(stored).some((key) => key.startsWith('\u0000rig:gate-round-evidence:')),
    ).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('reports persisted tokenless fan-out reconciliation when owned lock cleanup fails', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp544-cli-owned-lock-reconcile-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const lockPath = `${counterPath}.lock`;
    const preload = path.join(value.root, 'fail-owned-reconcile-lock-removal.cjs');
    await writeFile(
      preload,
      [
        "const fs = require('node:fs');",
        "const { syncBuiltinESMExports } = require('node:module');",
        'const rmSync = fs.rmSync;',
        'fs.rmSync = (target, options) => {',
        "  if (target === process.env.RP544_LOCK_PATH) throw Object.assign(new Error('injected owned lock removal failure'), { code: 'EPERM' });",
        '  return rmSync(target, options);',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
    );

    const result = await run([...args, '--reconcile'], {
      ...env,
      NODE_OPTIONS: `--require=${preload}`,
      RP544_LOCK_PATH: lockPath,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/persist|uncertain|may.*count/i);
    expect(result.stderr).toMatch(/inspect.*(?:counter|receipt)|(?:counter|receipt).*inspect/i);
    expect(result.stderr).not.toMatch(/retrying costs nothing|before any round is counted/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    expect(
      Object.entries(stored).some(
        ([key, count]) =>
          key.startsWith('\u0000rig:gate-round-evidence:') &&
          key.includes(value.branch) &&
          count === 1,
      ),
    ).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('shares the default counter path across linked worktrees but not independent clones', async () => {
    const value = await newFixture();
    const projectRoot = path.join(value.root, 'repo');
    const linked = path.join(value.root, 'linked-worktree');
    const clone = await mkdtemp(path.join(tmpdir(), 'rp521-independent-clone-'));
    roots.push(clone);
    git(projectRoot, ['worktree', 'add', '-q', '-b', 'fix/rp-521-linked', linked]);
    git(projectRoot, ['clone', '-q', path.join(value.root, 'remote'), clone]);
    const { gateRoundsPathFor } = await import(
      pathToFileURL(path.join(scriptsDir, 'queue', 'gate-rounds.mjs')).href
    );

    expect(gateRoundsPathFor(linked)).toBe(
      path.join(await realpath(projectRoot), '.claude', 'gate-rounds.json'),
    );
    expect(gateRoundsPathFor(clone)).toBe(
      path.join(await realpath(clone), '.claude', 'gate-rounds.json'),
    );
  });

  it('lets --check pass below the cap without consuming a valid pending fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-check-under-cap-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });

    const result = await run(
      ['gate-round', '--check', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code, result.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses --check with a valid reservation token without mutating its evidence', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-check-reservation-token-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const before = await readFile(counterPath, 'utf8');

    const checked = await run([...args, '--check', '--reservation', token], env);

    expect(checked.code).toBe(1);
    expect(await readFile(counterPath, 'utf8')).toBe(before);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('refuses --check --reservation --authorized below the base cap without mutating its evidence', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-check-authorized-reservation-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const before = await readFile(counterPath, 'utf8');

    const checked = await run(
      [...args, '--check', '--reservation', token, '--authorized', '--ticket', 'RP-521'],
      env,
    );

    expect(checked.code).toBe(1);
    expect(await readFile(counterPath, 'utf8')).toBe(before);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('makes --check refuse at the base cap even when its declared run only has consumed evidence', async () => {
    const value = await newFixture();
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    let latestEnv: NodeJS.ProcessEnv | null = null;

    for (let round = 0; round < 3; round += 1) {
      const runDir = await mkdtemp(path.join(tmpdir(), `rp521-check-cap-${round}-`));
      roots.push(runDir);
      latestEnv = { ...process.env, RIG_RUN_DIR: runDir };
      const token = await reserve(args, latestEnv);
      await fanOut({
        runDir,
        headSha: value.head,
        reviewers: ['code-reviewer'],
        why: `gate-round reservation: ${token}`,
      });
      expect((await run([...args, '--reservation', token], latestEnv)).code).toBe(0);
    }
    expect(await counterAt(value.configPath, value.branch)).toBe(3);

    const checked = await run(
      ['gate-round', '--check', '--branch', value.branch, '--config', value.configPath],
      latestEnv!,
    );
    expect(checked.code).toBe(2);
    expect(await counterAt(value.configPath, value.branch)).toBe(3);
  });

  it('lets a default replay acknowledge already-consumed evidence at the cap without changing it', async () => {
    const value = await newFixture();
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const consumed: Array<{ env: NodeJS.ProcessEnv; token: string }> = [];

    for (let round = 0; round < 3; round += 1) {
      const runDir = await mkdtemp(path.join(tmpdir(), `rp521-replay-cap-${round}-`));
      roots.push(runDir);
      const env = { ...process.env, RIG_RUN_DIR: runDir };
      const token = await reserve(args, env);
      await fanOut({
        runDir,
        headSha: value.head,
        reviewers: ['code-reviewer'],
        why: `gate-round reservation: ${token}`,
      });
      expect((await run([...args, '--reservation', token], env)).code).toBe(0);
      consumed.push({ env, token });
    }
    expect(await counterAt(value.configPath, value.branch)).toBe(3);

    const replay = await run([...args, '--reservation', consumed[0]!.token], consumed[0]!.env);
    expect(replay.code, replay.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(3);
  });

  it('does not consume a round for an empty fan-out that launched no reviewer', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-empty-fanout-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: [] });

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code, result.stderr).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('refuses a tokenless exact-head fan-out until explicit reconciliation', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-tokenless-valid-fanout-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/reservation|reconcile|fan-out|evidence/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('does not consume a round for a fan-out whose only reviewer name is blank', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-blank-reviewer-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['   '] });

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code, result.stderr).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('does not consume a round for a non-empty fan-out recorded against a different exact head', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-other-head-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: 'f'.repeat(40), reviewers: ['code-reviewer'] });

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code, result.stderr).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
  });

  it('consumes one recorded non-empty fan-out once when a resumed invocation sees the same evidence again', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-repeat-evidence-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });

    const first = await run([...args, '--reservation', token], env);
    expect(first.code, first.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    const resumed = await run([...args, '--reservation', token], env);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('does not recount the same fan-out when a resumed run names its directory through a symlink', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-symlink-evidence-'));
    const aliasRoot = await mkdtemp(path.join(tmpdir(), 'rp521-symlink-alias-'));
    const alias = path.join(aliasRoot, 'run');
    roots.push(runDir, aliasRoot);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, { ...process.env, RIG_RUN_DIR: runDir });
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });

    expect(
      (await run([...args, '--reservation', token], { ...process.env, RIG_RUN_DIR: runDir })).code,
    ).toBe(0);
    await symlink(runDir, alias, process.platform === 'win32' ? 'junction' : 'dir');

    const resumed = await run([...args, '--reservation', token], {
      ...process.env,
      RIG_RUN_DIR: alias,
    });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('never recounts a fan-out after an older numeric-only writer drops receipt metadata', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-legacy-writer-'));
    roots.push(runDir);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });

    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const modern = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    const legacyProjection = Object.fromEntries(
      Object.entries(modern).filter(([, entry]) => typeof entry === 'number'),
    ) as Record<string, number>;
    legacyProjection['fix/another-controller'] = 1;
    await writeFile(counterPath, JSON.stringify(legacyProjection));

    const replay = await run([...args, '--reservation', token], env);
    expect([0, 1]).toContain(replay.code);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('consumes a separately recorded later fan-out for the same head as another round', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-second-fanout-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const firstToken = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${firstToken}`,
    });

    expect((await run([...args, '--reservation', firstToken], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    const secondToken = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${secondToken}`,
    });
    const second = await run([...args, '--reservation', secondToken], env);
    expect(second.code, second.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('reconciles every tokenless historic fan-out at one head exactly once without creating a new admission', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-ambiguous-fanout-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });
    await fanOut({ runDir, headSha: value.head, reviewers: ['security-scanner'] });

    const args = [
      'gate-round',
      '--reconcile',
      '--branch',
      value.branch,
      '--config',
      value.configPath,
    ];
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const result = await run(args, env);

    expect(result.code, result.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
    const replay = await run(args, env);
    expect(replay.code, replay.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('refuses ambiguous numeric-only legacy reconciliation without recounting its tokenless fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-legacy-continuity-'));
    roots.push(runDir);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const args = [
      'gate-round',
      '--reconcile',
      '--branch',
      value.branch,
      '--config',
      value.configPath,
    ];
    const env = { ...process.env, RIG_RUN_DIR: runDir };

    // The pre-evidence CLI persisted only this numeric count. Its journal then
    // recorded the same completed fan-out without a reservation token.
    await writeFile(counterPath, JSON.stringify({ [value.branch]: 1 }));
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });
    const before = await readFile(counterPath, 'utf8');

    const first = await run(args, env);

    expect(first.code).toBe(1);
    expect(first.stderr).toMatch(/ambiguous|legacy|reconcile|evidence|receipt/i);
    expect(await readFile(counterPath, 'utf8')).toBe(before);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    const replay = await run(args, env);

    expect(replay.code).toBe(1);
    expect(replay.stderr).toMatch(/ambiguous|legacy|reconcile|evidence|receipt/i);
    expect(await readFile(counterPath, 'utf8')).toBe(before);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('reconciles a new tokenless fan-out after a fully receipted modern round', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-modern-continuity-'));
    roots.push(runDir);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);

    await fanOut({ runDir, headSha: value.head, reviewers: ['security-scanner'] });
    const reconciled = await run([...args, '--reconcile'], env);

    expect(reconciled.code, reconciled.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
    const replay = await run([...args, '--reconcile'], env);
    expect(replay.code, replay.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('reconciles every over-cap tokenless historic fan-out before refusing further rounds', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-over-cap-reconcile-'));
    roots.push(runDir);
    for (const reviewer of [
      'code-reviewer',
      'security-scanner',
      'prose-reviewer',
      'architecture-reviewer',
    ]) {
      await fanOut({ runDir, headSha: value.head, reviewers: [reviewer] });
    }
    const args = [
      'gate-round',
      '--reconcile',
      '--branch',
      value.branch,
      '--config',
      value.configPath,
    ];
    const env = { ...process.env, RIG_RUN_DIR: runDir };

    const reconciled = await run(args, env);

    expect(reconciled.code).toBe(2);
    expect(await counterAt(value.configPath, value.branch)).toBe(4);
    const replay = await run(args, env);
    expect(replay.code).toBe(2);
    expect(await counterAt(value.configPath, value.branch)).toBe(4);
  });

  it('refuses corrupt evidence receipts without resetting the branch count', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-corrupt-receipt-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    await writeFile(
      counterPath,
      JSON.stringify({
        [value.branch]: 1,
        '\u0000rig:gate-round-evidence': { [value.branch]: 'not a receipt list' },
      }),
    );

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/evidence|receipt|counter|round/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('refuses an unsupported intermediate receipt object without discarding its evidence', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-intermediate-receipt-'));
    roots.push(runDir);
    await fanOut({ runDir, headSha: value.head, reviewers: ['code-reviewer'] });
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    await writeFile(
      counterPath,
      JSON.stringify({
        [value.branch]: 1,
        '\u0000rig:gate-round-evidence': { [value.branch]: ['["/prior-run",1]'] },
      }),
    );

    const result = await run(
      ['gate-round', '--branch', value.branch, '--config', value.configPath],
      { ...process.env, RIG_RUN_DIR: runDir },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/unsupported|evidence|receipt|counter|round/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('refuses a zero-valued current receipt without forgetting a counted fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-zero-current-receipt-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    const receiptKey = Object.keys(stored).find((key) =>
      key.startsWith('\u0000rig:gate-round-evidence:'),
    );
    expect(receiptKey).toBeDefined();
    stored[receiptKey!] = 0;
    await writeFile(counterPath, JSON.stringify(stored));

    const replay = await run([...args, '--reservation', token], env);

    expect(replay.code).toBe(1);
    expect(replay.stderr).toMatch(/evidence|receipt|counter|round/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('refuses a string-valued current receipt without forgetting a counted fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-string-current-receipt-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    const receiptKey = Object.keys(stored).find((key) =>
      key.startsWith('\u0000rig:gate-round-evidence:'),
    );
    expect(receiptKey).toBeDefined();
    stored[receiptKey!] = 'one';
    await writeFile(counterPath, JSON.stringify(stored));

    const replay = await run([...args, '--reservation', token], env);

    expect(replay.code).toBe(1);
    expect(replay.stderr).toMatch(/evidence|receipt|counter|round/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('refuses a current receipt key with malformed identity JSON without forgetting a counted fan-out', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-malformed-current-receipt-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    const counterPath = value.configPath.replace(/(\.json)?$/, '.gate-rounds.json');
    const stored = JSON.parse(await readFile(counterPath, 'utf8')) as Record<string, unknown>;
    const receiptKey = Object.keys(stored).find((key) =>
      key.startsWith('\u0000rig:gate-round-evidence:'),
    );
    expect(receiptKey).toBeDefined();
    delete stored[receiptKey!];
    stored['\u0000rig:gate-round-evidence:[not-json'] = 1;
    await writeFile(counterPath, JSON.stringify(stored));

    const replay = await run([...args, '--reservation', token], env);

    expect(replay.code).toBe(1);
    expect(replay.stderr).toMatch(/evidence|receipt|counter|round/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('records concurrent attempts to consume the same fan-out exactly once', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-concurrent-replay-'));
    roots.push(runDir);
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });

    const results = await Promise.all([
      run([...args, '--reservation', token], env),
      run([...args, '--reservation', token], env),
    ]);

    expect(
      results.map((result) => result.code),
      results.map((result) => result.stderr).join('\n'),
    ).toEqual([0, 0]);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('lets only one concurrent distinct fan-out spend the final base-cap slot', async () => {
    const value = await newFixture();
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const nextRun = async (name: string) => {
      const runDir = await mkdtemp(path.join(tmpdir(), name));
      roots.push(runDir);
      const env = { ...process.env, RIG_RUN_DIR: runDir };
      return { runDir, env };
    };

    const first = await nextRun('rp521-concurrent-cap-first-');
    const second = await nextRun('rp521-concurrent-cap-second-');
    const firstToken = await reserve(args, first.env);
    const secondToken = await reserve(args, second.env);
    await fanOut({
      runDir: first.runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${firstToken}`,
    });
    await fanOut({
      runDir: second.runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${secondToken}`,
    });
    expect((await run([...args, '--reservation', firstToken], first.env)).code).toBe(0);
    expect((await run([...args, '--reservation', secondToken], second.env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);

    const [left, right] = await Promise.all([
      nextRun('rp521-concurrent-cap-left-'),
      nextRun('rp521-concurrent-cap-right-'),
    ]);
    const results = await Promise.all([
      run([...args, '--reserve'], left.env),
      run([...args, '--reserve'], right.env),
    ]);

    expect(results.map((result) => result.code).sort()).toEqual([0, 2]);
    const winner =
      results[0].code === 0 ? { result: results[0], ...left } : { result: results[1], ...right };
    const token = winner.result.stdout.match(/\breservation\s+([^\s]+)/i)?.[1];
    expect(token).toBeDefined();
    await fanOut({
      runDir: winner.runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token!], winner.env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(3);
  });

  it('preserves the cap after three distinct recorded fan-outs', async () => {
    const value = await newFixture();
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-cap-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];

    for (const reviewer of ['code-reviewer', 'security-scanner', 'prose-reviewer']) {
      const token = await reserve(args, env);
      await fanOut({
        runDir,
        headSha: value.head,
        reviewers: [reviewer],
        why: `gate-round reservation: ${token}`,
      });
      expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    }
    expect(await counterAt(value.configPath, value.branch)).toBe(3);

    const exhausted = await run([...args, '--reserve'], env);
    expect(exhausted.code).toBe(2);
    expect(await counterAt(value.configPath, value.branch)).toBe(3);
  });

  it('keeps a reservation when its token-bound fan-out appears after release reads the journal', async () => {
    const value = await newFixture(1);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-r3-release-red-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-r3-release-next-red-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    const decisionsPath = path.join(runDir, 'decisions.jsonl');
    const marker = path.join(value.root, 'release-read');
    const resume = path.join(value.root, 'release-resume');
    const preload = path.join(value.root, 'pause-release-after-journal-read.mjs');
    await writeFile(decisionsPath, '');
    await writeFile(
      preload,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const original = fs.readFileSync;
let paused = false;
fs.readFileSync = function(file, ...args) {
  const result = original.call(this, file, ...args);
  if (!paused && path.basename(String(file)) === 'decisions.jsonl') {
    paused = true;
    fs.writeFileSync(process.env.RP521_MARKER, 'read');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(process.env.RP521_RESUME) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    if (!fs.existsSync(process.env.RP521_RESUME)) throw new Error('release journal barrier timed out');
  }
  return result;
};
syncBuiltinESMExports();
`,
    );
    const release = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preload).href,
        queueCli,
        ...args,
        '--release',
        '--reservation',
        token,
      ],
      {
        cwd: path.dirname(path.dirname(value.configPath)),
        env: {
          ...env,
          RP521_DECISIONS: decisionsPath,
          RP521_MARKER: marker,
          RP521_RESUME: resume,
        },
      },
    );
    const releaseStderr: string[] = [];
    release.stderr.on('data', (chunk) => releaseStderr.push(String(chunk)));
    let observedReleaseExit: number | null | undefined;
    const exit = new Promise<number | null>((resolve) =>
      release.once('close', (code) => {
        observedReleaseExit = code;
        resolve(code);
      }),
    );
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(
      existsSync(marker),
      `release journal preload did not reach ${marker}; child exit: ${observedReleaseExit ?? 'not observed'}; ` +
        `stderr: ${releaseStderr.join('')}`,
    ).toBe(true);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    await writeFile(resume, 'continue');

    const releaseExit = await exit;
    expect(releaseStderr.join('')).not.toMatch(/release journal barrier timed out/);
    expect(releaseExit).toBe(1);
    const consumed = await run([...args, '--reservation', token], env);
    expect(consumed.code, consumed.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    const replay = await run([...args, '--reservation', token], env);
    expect(replay.code, replay.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    const exhausted = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });
    expect(exhausted.code).toBe(2);
  });

  it('holds and accounts for a second token-bound fan-out appended after consumption reads the journal', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-r3-consume-red-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-r3-consume-next-red-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const marker = path.join(value.root, 'consume-read');
    const resume = path.join(value.root, 'consume-resume');
    const preload = path.join(value.root, 'pause-consume-after-journal-read.mjs');
    await writeFile(
      preload,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const original = fs.readFileSync;
let paused = false;
fs.readFileSync = function(file, ...args) {
  const result = original.call(this, file, ...args);
  if (!paused && path.basename(String(file)) === 'decisions.jsonl') {
    paused = true;
    fs.writeFileSync(process.env.RP521_MARKER, 'read');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(process.env.RP521_RESUME) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    if (!fs.existsSync(process.env.RP521_RESUME)) throw new Error('consume journal barrier timed out');
  }
  return result;
};
syncBuiltinESMExports();
`,
    );
    const consuming = spawn(
      process.execPath,
      ['--import', pathToFileURL(preload).href, queueCli, ...args, '--reservation', token],
      {
        cwd: path.dirname(path.dirname(value.configPath)),
        env: { ...env, RP521_MARKER: marker, RP521_RESUME: resume },
      },
    );
    const consumeStderr: string[] = [];
    consuming.stderr.on('data', (chunk) => consumeStderr.push(String(chunk)));
    let observedConsumeExit: number | null | undefined;
    const exit = new Promise<number | null>((resolve) =>
      consuming.once('close', (code) => {
        observedConsumeExit = code;
        resolve(code);
      }),
    );
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(
      existsSync(marker),
      `consume journal preload did not reach ${marker}; child exit: ${observedConsumeExit ?? 'not observed'}; ` +
        `stderr: ${consumeStderr.join('')}`,
    ).toBe(true);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${token}`,
    });
    await writeFile(resume, 'continue');

    const consumeExit = await exit;
    expect(consumeStderr.join('')).not.toMatch(/consume journal barrier timed out/);
    expect(consumeExit).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
    const exhausted = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });
    expect(exhausted.code).toBe(2);
    const replay = await run([...args, '--reservation', token], env);
    expect(replay.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('does not admit a replacement reservation before a completed token accounts for its late fan-out', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-r3-completed-late-red-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${token}`,
    });

    const replacement = await run([...args, '--reserve'], env);

    expect(replacement.code).toBe(1);
    expect(replacement.stdout).not.toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    const replay = await run([...args, '--reservation', token], env);
    expect(replay.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
    const exhausted = await run([...args, '--reserve'], env);
    expect(exhausted.code).toBe(2);
  });

  it.each([
    ['consumption', 'consumption', 8_000, false],
    ['release', 'release', 8_000, false],
    ['admission', 'admission', 8_000, false],
    ['admission after a bounded journal refusal', 'admission', 1_000, true],
  ] as const)(
    'serializes a fan-out append through the final counter write during %s',
    async (_title, mode, inactivityDeadlineMs, boundedInactivityWindow) => {
      const value = await newFixture(2);
      const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-counter-write-'));
      roots.push(runDir);
      const env = { ...process.env, RIG_RUN_DIR: runDir };
      const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
      const token = await reserve(args, env);
      if (mode === 'release') {
        await writeFile(path.join(runDir, 'decisions.jsonl'), '');
      } else {
        await fanOut({
          runDir,
          headSha: value.head,
          reviewers: ['code-reviewer'],
          why: `gate-round reservation: ${token}`,
        });
        if (mode === 'admission') {
          expect((await run([...args, '--reservation', token], env)).code).toBe(0);
        }
      }
      const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-counter-write-next-'));
      roots.push(nextRun);
      const actionArgs =
        mode === 'admission'
          ? [...args, '--reserve']
          : [...args, ...(mode === 'release' ? ['--release'] : []), '--reservation', token];
      const evidenceBefore = await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8');
      const { LOCK_MAX_ATTEMPTS } = await journal();
      const barrier = await startCounterWriteBarrier({
        value,
        actionArgs,
        env: { ...env, ...(mode === 'admission' ? { RIG_RUN_DIR: nextRun } : {}) },
        inactivityDeadlineMs,
        maxJournalWaits: LOCK_MAX_ATTEMPTS,
      });
      let appendFailure: unknown;
      let slowJournalWaits = 0;
      const originalWait = Atomics.wait;
      try {
        await waitForFile(barrier.marker);
        // This is an inert journal probe, not a reviewer launch. A bounded busy
        // refusal must leave the trace unchanged while consumption persists.
        try {
          Atomics.wait = ((...input: Parameters<typeof Atomics.wait>) => {
            const [typedArray, index, value, timeout] = input;
            if (timeout === 25) {
              slowJournalWaits += 1;
              writeFileSync(barrier.progress, String(slowJournalWaits));
              return originalWait(typedArray, index, value, timeout);
            }
            return originalWait(...input);
          }) as typeof Atomics.wait;
          await fanOut({
            runDir,
            headSha: value.head,
            reviewers: ['security-scanner'],
            why: `gate-round reservation: ${token}`,
          });
        } catch (error) {
          appendFailure = error;
        }
      } finally {
        Atomics.wait = originalWait;
        await writeFile(barrier.resume, 'continue');
      }
      const consumedExit = await barrier.exit;
      // RP-596: build the diagnostic before the first assertion below, so a
      // failure of that very assertion (observed on windows-e2e-node-26)
      // still prints it. The progress read here is defensive and separate
      // from the assertions' own read further down — it never throws, and
      // reports the wait count as absent instead.
      const diagnosticObservedJournalWaits = existsSync(barrier.progress)
        ? Number(await readFile(barrier.progress, 'utf8'))
        : 'absent';
      const diagnostic = await barrierDiagnostic(
        barrier,
        {
          mode,
          observedJournalWaits: diagnosticObservedJournalWaits,
          slowJournalWaits,
          consumedExit,
        },
        appendFailure,
        (await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8')) !== evidenceBefore,
      );
      expect(barrier.stderr.join(''), diagnostic).not.toMatch(/counter write barrier timed out/);
      expect(existsSync(barrier.progress), diagnostic).toBe(true);
      const observedJournalWaits = Number(await readFile(barrier.progress, 'utf8'));
      expect(Number.isSafeInteger(observedJournalWaits), diagnostic).toBe(true);
      expect(observedJournalWaits, diagnostic).toBeGreaterThan(0);
      expect(observedJournalWaits, diagnostic).toBeLessThanOrEqual(LOCK_MAX_ATTEMPTS);
      if (boundedInactivityWindow) expect(slowJournalWaits, diagnostic).toBeGreaterThan(0);
      expect((appendFailure as { failure?: string } | undefined)?.failure, diagnostic).toBe('busy');
      expect(consumedExit, barrier.stderr.join('')).toBe(0);
      expect(await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8')).toBe(evidenceBefore);
      expect(await counterAt(value.configPath, value.branch)).toBe(mode === 'release' ? 0 : 1);

      await fanOut({
        runDir,
        headSha: value.head,
        reviewers: ['security-scanner'],
        why: `gate-round reservation: ${token}`,
      });
      expect((await run([...args, '--reservation', token], env)).code).toBe(1);
      expect(await counterAt(value.configPath, value.branch)).toBe(mode === 'release' ? 1 : 2);
    },
  );

  it('keeps an admission barrier alive through bounded journal progress beyond its fixture-local inactivity window', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-short-progress-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-short-progress-next-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    const evidenceBefore = await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8');
    const { LOCK_MAX_ATTEMPTS } = await journal();
    const barrier = await startCounterWriteBarrier({
      value,
      actionArgs: [...args, '--reserve'],
      env: { ...env, RIG_RUN_DIR: nextRun },
      inactivityDeadlineMs: 1_000,
      maxJournalWaits: LOCK_MAX_ATTEMPTS,
    });
    await waitForFile(barrier.marker);

    const originalWait = Atomics.wait;
    let journalWaits = 0;
    let appendFailure: unknown;
    const startedAt = Date.now();
    try {
      Atomics.wait = ((...input: Parameters<typeof Atomics.wait>) => {
        const [typedArray, index, waitedOn, timeout] = input;
        if (timeout === 25) {
          journalWaits += 1;
          writeFileSync(barrier.progress, String(journalWaits));
        }
        return originalWait(typedArray, index, waitedOn, timeout);
      }) as typeof Atomics.wait;
      try {
        await fanOut({
          runDir,
          headSha: value.head,
          reviewers: ['security-scanner'],
          why: `gate-round reservation: ${token}`,
        });
      } catch (error) {
        appendFailure = error;
      }
    } finally {
      Atomics.wait = originalWait;
      await writeFile(barrier.resume, 'continue');
    }

    // Frozen where it was always measured; the diagnostic reads come after it.
    const elapsed = Date.now() - startedAt;
    const childExit = await barrier.exit;
    const evidenceAfter = await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8');
    const diagnostic = await barrierDiagnostic(
      barrier,
      { elapsed, journalWaits, childExit },
      appendFailure,
      evidenceAfter !== evidenceBefore,
    );
    expect(elapsed, diagnostic).toBeGreaterThanOrEqual(1_000);
    expect(journalWaits, diagnostic).toBeGreaterThan(0);
    expect(journalWaits, diagnostic).toBeLessThanOrEqual(LOCK_MAX_ATTEMPTS);
    expect((appendFailure as { failure?: string } | undefined)?.failure, diagnostic).toBe('busy');
    expect(childExit, barrier.stderr.join('')).toBe(0);
    expect(Atomics.wait).toBe(originalWait);
    expect(evidenceAfter).toBe(evidenceBefore);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('a pause of the barrier process longer than its inactivity window does not time it out', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', 'win32 has no SIGSTOP');
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp688-barrier-pause-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const barrier = await startCounterWriteBarrier({
      value,
      actionArgs: [...args, '--reserve'],
      env,
      inactivityDeadlineMs: 1_000,
      maxJournalWaits: 0,
    });
    await waitForFile(barrier.marker);

    barrier.child.kill('SIGSTOP');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    barrier.child.kill('SIGCONT');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(barrier.resume, 'continue');

    expect(await barrier.exit, barrier.stderr.join('')).toBe(0);
  });

  it('times out without progress or resume and leaves its token and counter lock reusable', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-counter-inactivity-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const evidenceBefore = await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8');
    const { LOCK_MAX_ATTEMPTS } = await journal();
    const originalWait = Atomics.wait;
    const barrier = await startCounterWriteBarrier({
      value,
      actionArgs: [...args, '--reservation', token],
      env,
      inactivityDeadlineMs: 1_000,
      maxJournalWaits: LOCK_MAX_ATTEMPTS,
    });
    await waitForFile(barrier.marker);

    const exited = await barrier.exit;

    expect(exited).toBe(1);
    expect(barrier.stderr.join('')).toMatch(/counter write barrier timed out/);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect(await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8')).toBe(evidenceBefore);
    expect(existsSync(`${value.configPath.replace(/(\.json)?$/, '.gate-rounds.json')}.lock`)).toBe(
      false,
    );
    expect(Atomics.wait).toBe(originalWait);
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('rejects a journal progress pulse beyond the lock bound without manufacturing consumption', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-counter-over-bound-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const evidenceBefore = await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8');
    const { LOCK_MAX_ATTEMPTS } = await journal();
    const originalWait = Atomics.wait;
    const barrier = await startCounterWriteBarrier({
      value,
      actionArgs: [...args, '--reservation', token],
      env,
      inactivityDeadlineMs: 1_000,
      maxJournalWaits: LOCK_MAX_ATTEMPTS,
    });
    await waitForFile(barrier.marker);
    await writeFile(barrier.progress, String(LOCK_MAX_ATTEMPTS + 1));

    const exited = await barrier.exit;

    expect(exited).toBe(1);
    expect(barrier.stderr.join('')).toMatch(/counter write barrier exceeded journal lock bound/);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect(await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8')).toBe(evidenceBefore);
    expect(existsSync(`${value.configPath.replace(/(\.json)?$/, '.gate-rounds.json')}.lock`)).toBe(
      false,
    );
    expect(Atomics.wait).toBe(originalWait);
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  // RP-656: drives the real over-bound throw (not a hand-written fixture) and
  // reads the child-owned bound/progress files through barrierDiagnostic, the
  // same path a contradicting busy-failure assertion reads them through.
  it('writes the child-owned bound and the progress it read at its own over-bound throw', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-counter-over-bound-progress-'));
    roots.push(runDir);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const { LOCK_MAX_ATTEMPTS } = await journal();
    const barrier = await startCounterWriteBarrier({
      value,
      actionArgs: [...args, '--reservation', token],
      env,
      inactivityDeadlineMs: 1_000,
      maxJournalWaits: LOCK_MAX_ATTEMPTS,
    });
    await waitForFile(barrier.marker);
    const overBoundProgress = LOCK_MAX_ATTEMPTS + 1;
    await writeFile(barrier.progress, String(overBoundProgress));

    const exited = await barrier.exit;
    const diagnostic = await barrierDiagnostic(
      barrier,
      { overBoundProgress, LOCK_MAX_ATTEMPTS, exited },
      undefined,
      false,
    );
    const parsed = JSON.parse(diagnostic) as {
      childThrew: string | null;
      childParsedBound: number | null;
      childProgressAtThrow: number | null;
    };

    expect(exited, diagnostic).toBe(1);
    expect(String(parsed.childThrew), diagnostic).toMatch(
      /counter write barrier exceeded journal lock bound/,
    );
    expect(parsed.childParsedBound, diagnostic).toBe(LOCK_MAX_ATTEMPTS);
    expect(parsed.childProgressAtThrow, diagnostic).toBe(overBoundProgress);
  });

  it('keeps another branch available when this branch has an unconsumed fan-out', async () => {
    const value = await newFixture(1);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-branch-pending-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-other-branch-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    const otherBranch = 'fix/rp-521-independent';
    const repo = path.join(value.root, 'repo');
    git(repo, ['checkout', '-q', '-b', otherBranch]);
    git(repo, ['push', '-q', '-u', 'origin', otherBranch]);

    const independent = await run(
      ['gate-round', '--branch', otherBranch, '--config', value.configPath, '--reserve'],
      { ...process.env, RIG_RUN_DIR: nextRun },
    );

    expect(independent.code, independent.stderr).toBe(0);
    expect(independent.stdout).toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect(await counterAt(value.configPath, otherBranch)).toBe(0);
  });

  it('keeps unused capacity available while one recorded fan-out is covered by an active slot', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-active-covered-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-active-covered-next-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });

    const available = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });

    expect(available.code, available.stderr).toBe(0);
    expect(available.stdout).toMatch(/\breservation\s+[^\s]+/i);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
  });

  it('does not grant capacity to another run while an active token has multiple unaccounted fan-outs', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-active-extra-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-active-extra-next-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    for (const reviewer of ['code-reviewer', 'security-scanner']) {
      await fanOut({
        runDir,
        headSha: value.head,
        reviewers: [reviewer],
        why: `gate-round reservation: ${token}`,
      });
    }

    const replacement = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });

    expect([1, 2]).toContain(replacement.code);
    expect(replacement.stdout).not.toMatch(/\breservation\s+[^\s]+/i);
    const consumed = await run([...args, '--reservation', token], env);
    expect(consumed.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(2);
  });

  it('does not grant a different declared run after a released token receives late fan-out evidence', async () => {
    const value = await newFixture(1);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-released-late-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-released-late-next-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    const released = await run([...args, '--release', '--reservation', token], env);
    expect(released.code, released.stderr).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(0);

    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${token}`,
    });
    const evidenceBefore = await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8');
    expect(evidenceBefore).toContain(`gate-round reservation: ${token}`);

    const replacement = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });

    expect([1, 2]).toContain(replacement.code);
    expect(replacement.stdout).not.toMatch(/\breservation\s+[^\s]+/i);
    expect(await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8')).toBe(evidenceBefore);
    const accounted = await run([...args, '--reservation', token], env);
    expect(accounted.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    const replay = await run([...args, '--reservation', token], env);
    expect(replay.code).toBe(1);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    expect(await readFile(path.join(runDir, 'decisions.jsonl'), 'utf8')).toBe(evidenceBefore);
    const exhausted = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });
    expect(exhausted.code).toBe(2);
  });

  it('does not grant a different declared run before a completed token accounts for late evidence', async () => {
    const value = await newFixture(2);
    const runDir = await mkdtemp(path.join(tmpdir(), 'rp521-r3-completed-late-cross-run-'));
    const nextRun = await mkdtemp(path.join(tmpdir(), 'rp521-r3-completed-late-cross-next-'));
    roots.push(runDir, nextRun);
    const env = { ...process.env, RIG_RUN_DIR: runDir };
    const args = ['gate-round', '--branch', value.branch, '--config', value.configPath];
    const token = await reserve(args, env);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['code-reviewer'],
      why: `gate-round reservation: ${token}`,
    });
    expect((await run([...args, '--reservation', token], env)).code).toBe(0);
    expect(await counterAt(value.configPath, value.branch)).toBe(1);
    await fanOut({
      runDir,
      headSha: value.head,
      reviewers: ['security-scanner'],
      why: `gate-round reservation: ${token}`,
    });

    const replacement = await run([...args, '--reserve'], { ...process.env, RIG_RUN_DIR: nextRun });

    expect([1, 2]).toContain(replacement.code);
    expect(replacement.stdout).not.toMatch(/\breservation\s+[^\s]+/i);
    if (replacement.code === 1) {
      expect(await counterAt(value.configPath, value.branch)).toBe(1);
      const replay = await run([...args, '--reservation', token], env);
      expect(replay.code).toBe(1);
      expect(await counterAt(value.configPath, value.branch)).toBe(2);
    } else {
      expect(await counterAt(value.configPath, value.branch)).toBe(2);
    }
  });
});
