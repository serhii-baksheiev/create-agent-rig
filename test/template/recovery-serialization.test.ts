// RP-553 transport slice: competing recovery attempts must consume one
// same-host, per-ticket staging identity across linked worktrees. This is not
// a WORK-admission test: PENDING_TRANSPORT is deliberately unusable until a
// later committed-receipt and full-evidence phase.
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnless, symlinksAvailable } from '../helpers/env.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const recoveryAdmissionUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'lib',
    'recovery-admission.mjs',
  ),
).href;
const CHILD_TIMEOUT_MS = 5_000;
const RESULT_BEFORE_REQUESTED_SIGNAL = 'result-before-requested-signal';

type Attempt = { id: string; branch: string; sourceHead: string };
type StageOutcome =
  | {
      status: 'PENDING_TRANSPORT';
      candidate: {
        ticket: string;
        verdict: 'RECOVERY_STAGED';
        capability: 'work-only';
        sourceIdentitySha256: string;
        immutableClaimSha256: string;
        oldStop: { runId: string; stopSeq: number; sourceHead: string };
        attempt: Attempt;
      };
    }
  | { status: 'CONFLICT' };

type StageChild = {
  waitFor: (signals: string[]) => Promise<string>;
  outcome: Promise<StageOutcome>;
};

const gitEnvironment = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
};

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, env: gitEnvironment(), encoding: 'utf8' });

const newStagingFixture = async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-stage-fixture-'));
  const ticket = 'RP-553';
  const immutableClaim = Buffer.from('{"fixture":"opaque-immutable-claim"}\n', 'utf8');
  const oldStop = { runId: '20261127-rp553-stopped', stopSeq: 19, sourceHead: 'a'.repeat(40) };
  const claimPath = path.join(projectRoot, '.rig', 'claims', `${ticket}.json`);
  const sourceStopPath = path.join(
    projectRoot,
    '.claude',
    'runs',
    oldStop.runId,
    'source-stop.json',
  );
  await mkdir(path.dirname(claimPath), { recursive: true });
  await mkdir(path.dirname(sourceStopPath), { recursive: true });
  await writeFile(claimPath, immutableClaim);
  await writeFile(sourceStopPath, `${JSON.stringify(oldStop)}\n`);
  await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
  git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
  git(projectRoot, ['add', '-A']);
  git(projectRoot, [
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'user.name=t',
    'commit',
    '-q',
    '-m',
    'seed',
  ]);
  const { stageRecoveryCandidate } = await import(`${recoveryAdmissionUrl}?fixture=${Date.now()}`);
  return {
    projectRoot,
    ticket,
    oldStop,
    claimPath,
    sourceStopPath,
    recordPath: path.join(projectRoot, '.rig', 'recoveries', `${ticket}.jsonl`),
    stage: (
      attempt: Attempt,
      selectedTicket = ticket,
      selectedSourceStopPath = sourceStopPath,
      selectedClaimPath = claimPath,
    ) =>
      stageRecoveryCandidate({
        projectRoot,
        ticket: selectedTicket,
        claimPath: selectedClaimPath,
        sourceStopPath: selectedSourceStopPath,
        attempt,
      }) as StageOutcome,
  };
};

const startStageChild = (
  runner: string,
  preload: string,
  projectRoot: string,
  recordPath: string,
  attempt: Attempt,
  role: 'first' | 'second',
  releasePath: string,
): StageChild => {
  const child = fork(runner, [projectRoot, JSON.stringify(attempt)], {
    execArgv: ['--import', preload],
    env: {
      ...gitEnvironment(),
      RP553_RECOVERY_DIR: path.dirname(recordPath),
      RP553_SERIALIZATION_ROLE: role,
      RP553_RELEASE_PATH: releasePath,
    },
    silent: true,
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const seen = new Set<string>();
  const waiters: Array<{
    signals: string[];
    resolve: (signal: string) => void;
    reject: (error: Error) => void;
  }> = [];
  let settled = false;
  let rejectOutcome: (error: Error) => void = () => undefined;
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    rejectOutcome(error);
    for (const waiter of waiters) waiter.reject(error);
  };
  const timeout = setTimeout(() => {
    child.kill('SIGKILL');
    fail(new Error(`staging child ${role} exceeded ${CHILD_TIMEOUT_MS}ms: ${stderr}`));
  }, CHILD_TIMEOUT_MS);
  const outcome = new Promise<StageOutcome>((resolve, reject) => {
    rejectOutcome = reject;
    child.on('message', (message: unknown) => {
      const data = message as { type?: unknown; result?: unknown; error?: unknown };
      if (typeof data.type !== 'string') return;
      if (data.type === 'result') {
        clearTimeout(timeout);
        settled = true;
        for (const waiter of waiters.splice(0)) waiter.resolve(RESULT_BEFORE_REQUESTED_SIGNAL);
        resolve(data.result as StageOutcome);
        return;
      }
      if (data.type === 'error') {
        clearTimeout(timeout);
        fail(new Error(String(data.error)));
        return;
      }
      seen.add(data.type);
      for (const waiter of [...waiters]) {
        if (waiter.signals.includes(data.type)) {
          waiter.resolve(data.type);
          waiters.splice(waiters.indexOf(waiter), 1);
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      if (!settled) {
        fail(new Error(`staging child ${role} exited ${code ?? 'without a code'}: ${stderr}`));
      }
    });
  });
  // Observe early child failure without replacing the promise returned to the
  // test, which still awaits it after its barrier/cleanup path.
  void outcome.catch(() => undefined);
  return {
    outcome,
    waitFor: (signals) => {
      const seenSignal = signals.find((signal) => seen.has(signal));
      if (seenSignal) return Promise.resolve(seenSignal);
      return new Promise<string>((resolve, reject) => waiters.push({ signals, resolve, reject }));
    },
  };
};

describe('recovery-admission.mjs — same-host staging serialization', () => {
  it('refuses a path-shaped ticket before creating a shared Git lock directory or an escape directory', async () => {
    const fixture = await newStagingFixture();
    const commonGitDir = git(fixture.projectRoot, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]).trim();
    const lockRoot = path.join(commonGitDir, 'recovery-admission-locks');
    const escapedDirectory = path.join(commonGitDir, 'escape');

    expect(() =>
      fixture.stage({ id: 'unsafe', branch: 'unsafe', sourceHead: 'a'.repeat(40) }, '../escape'),
    ).toThrow();
    await expect(lstat(lockRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(escapedDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses an immutable-claim locator symlink to an outside fixture without writing a candidate', async (ctx) => {
    const links = symlinksAvailable();
    skipUnless(ctx, links.ok, links.reason);
    const fixture = await newStagingFixture();
    const outside = await mkdtemp(path.join(tmpdir(), 'recovery-claim-outside-'));
    const outsideClaim = path.join(outside, 'claim.json');
    const outsideBytes = Buffer.from('{"fixture":"outside-claim"}\n', 'utf8');
    await writeFile(outsideClaim, outsideBytes);
    await unlink(fixture.claimPath);
    await symlink(outsideClaim, fixture.claimPath);

    expect(() =>
      fixture.stage({ id: 'symlink-claim', branch: 'symlink-claim', sourceHead: '1'.repeat(40) }),
    ).toThrow();
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(outsideClaim)).toEqual(outsideBytes);
  });

  it('refuses a plain immutable-claim locator outside the project before writing a candidate', async () => {
    const fixture = await newStagingFixture();
    const outside = await mkdtemp(path.join(tmpdir(), 'recovery-claim-outside-'));
    const outsideClaim = path.join(outside, 'claim.json');
    const outsideBytes = Buffer.from('{"fixture":"outside-claim"}\n', 'utf8');
    await writeFile(outsideClaim, outsideBytes);

    expect(() =>
      fixture.stage(
        { id: 'outside-claim', branch: 'outside-claim', sourceHead: '2'.repeat(40) },
        fixture.ticket,
        fixture.sourceStopPath,
        outsideClaim,
      ),
    ).toThrow();
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(outsideClaim)).toEqual(outsideBytes);
  });

  it('refuses an opaque immutable claim larger than 262144 bytes without writing a candidate', async () => {
    const fixture = await newStagingFixture();
    const oversizedClaim = Buffer.alloc(256 * 1024 + 1, 'c');
    await writeFile(fixture.claimPath, oversizedClaim);

    expect(() =>
      fixture.stage({
        id: 'oversized-claim',
        branch: 'oversized-claim',
        sourceHead: '3'.repeat(40),
      }),
    ).toThrow(/exceeds 262144 bytes/);
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(fixture.claimPath)).toEqual(oversizedClaim);
  });

  it('refuses a valid source-stop descriptor larger than 262144 bytes without writing a candidate', async () => {
    const fixture = await newStagingFixture();
    const oversizedStop = Buffer.from(
      `${JSON.stringify({ ...fixture.oldStop, padding: 'p'.repeat(256 * 1024) })}\n`,
      'utf8',
    );
    expect(oversizedStop.byteLength).toBeGreaterThan(256 * 1024);
    await writeFile(fixture.sourceStopPath, oversizedStop);

    expect(() =>
      fixture.stage({ id: 'oversized-stop', branch: 'oversized-stop', sourceHead: '4'.repeat(40) }),
    ).toThrow(/exceeds 262144 bytes/);
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(fixture.sourceStopPath)).toEqual(oversizedStop);
  });

  it('refuses a source-stop locator symlink to an outside fixture without changing that fixture', async (ctx) => {
    const links = symlinksAvailable();
    skipUnless(ctx, links.ok, links.reason);
    const fixture = await newStagingFixture();
    const outside = await mkdtemp(path.join(tmpdir(), 'recovery-stop-outside-'));
    const outsideStop = path.join(outside, 'source-stop.json');
    const outsideBytes = Buffer.from(
      `${JSON.stringify({ ...fixture.oldStop, runId: 'outside-stop' })}\n`,
      'utf8',
    );
    await writeFile(outsideStop, outsideBytes);
    await unlink(fixture.sourceStopPath);
    await symlink(outsideStop, fixture.sourceStopPath);

    expect(() =>
      fixture.stage({ id: 'symlink-stop', branch: 'symlink-stop', sourceHead: 'b'.repeat(40) }),
    ).toThrow();
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(outsideStop)).toEqual(outsideBytes);
  });

  it('refuses a plain source-stop locator outside the project before writing a candidate', async () => {
    const fixture = await newStagingFixture();
    const outside = await mkdtemp(path.join(tmpdir(), 'recovery-stop-outside-'));
    const outsideStop = path.join(outside, 'source-stop.json');
    const outsideBytes = Buffer.from(`${JSON.stringify(fixture.oldStop)}\n`, 'utf8');
    await writeFile(outsideStop, outsideBytes);

    expect(() =>
      fixture.stage(
        { id: 'outside-stop', branch: 'outside-stop', sourceHead: 'c'.repeat(40) },
        fixture.ticket,
        outsideStop,
      ),
    ).toThrow();
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(outsideStop)).toEqual(outsideBytes);
  });

  it('ignores inherited Git location variables instead of creating recovery locks in foreign metadata', async () => {
    const fixture = await newStagingFixture();
    const foreignRoot = await mkdtemp(path.join(tmpdir(), 'recovery-foreign-git-'));
    git(path.dirname(foreignRoot), ['init', '-q', '-b', 'main', foreignRoot]);
    await writeFile(path.join(foreignRoot, 'seed.txt'), 'seed\n');
    git(foreignRoot, ['add', '-A']);
    git(foreignRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '-m',
      'seed',
    ]);
    const foreignGitDir = git(foreignRoot, [
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
    ]).trim();
    const inherited = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'] as const;
    const original = new Map(inherited.map((name) => [name, process.env[name]]));

    let result: StageOutcome;
    try {
      process.env.GIT_DIR = foreignGitDir;
      process.env.GIT_WORK_TREE = foreignRoot;
      process.env.GIT_INDEX_FILE = path.join(foreignGitDir, 'index');
      process.env.GIT_COMMON_DIR = foreignGitDir;
      result = fixture.stage({ id: 'git-env', branch: 'git-env', sourceHead: 'd'.repeat(40) });
    } finally {
      for (const name of inherited) {
        const value = original.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    expect(result!.status).toBe('PENDING_TRANSPORT');
    expect(await readFile(fixture.recordPath, 'utf8')).toContain('"git-env"');
    await expect(lstat(path.join(foreignGitDir, 'recovery-admission-locks'))).rejects.toMatchObject(
      {
        code: 'ENOENT',
      },
    );
  });

  it('refuses a JSONL record that is not a recovery candidate without appending or repairing it', async () => {
    const fixture = await newStagingFixture();
    const malformedCandidate = Buffer.from('{}\n', 'utf8');
    await mkdir(path.dirname(fixture.recordPath), { recursive: true });
    await writeFile(fixture.recordPath, malformedCandidate);

    expect(() =>
      fixture.stage({ id: 'malformed', branch: 'malformed', sourceHead: 'e'.repeat(40) }),
    ).toThrow();
    expect(await readFile(fixture.recordPath)).toEqual(malformedCandidate);
  });

  it('refuses an attempt with an unknown free-form field before appending a recovery candidate', async () => {
    const fixture = await newStagingFixture();
    const ownerInstruction = 'fixture instruction must never be persisted';
    const attempt = {
      id: 'unknown-attempt-field',
      branch: 'unknown-attempt-field',
      sourceHead: '5'.repeat(40),
      ownerInstruction,
    } as Attempt & { ownerInstruction: string };
    let thrown: unknown;

    try {
      fixture.stage(attempt);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toMatch(/attempt.*unknown|unknown.*attempt/i);
    expect(String(thrown)).not.toContain(ownerInstruction);
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a path-shaped attempt id before appending a recovery candidate', async () => {
    const fixture = await newStagingFixture();
    const attempt = { id: '../escape', branch: 'safe-branch', sourceHead: '6'.repeat(40) };
    let thrown: unknown;

    try {
      fixture.stage(attempt);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toMatch(/attempt.*id|id.*attempt/i);
    expect(String(thrown)).not.toContain(attempt.id);
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a source-stop descriptor with an unknown free-form field before appending a candidate', async () => {
    const fixture = await newStagingFixture();
    const ownerInstruction = 'source descriptor text must never be persisted';
    await writeFile(
      fixture.sourceStopPath,
      `${JSON.stringify({ ...fixture.oldStop, ownerInstruction })}\n`,
    );
    let thrown: unknown;

    try {
      fixture.stage({
        id: 'unknown-stop-field',
        branch: 'unknown-stop-field',
        sourceHead: '7'.repeat(40),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toMatch(/source stop.*unknown|unknown.*source stop/i);
    expect(String(thrown)).not.toContain(ownerInstruction);
    await expect(readFile(fixture.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a replay against a matching recovery record with an unknown free-form field without rewriting it', async () => {
    const fixture = await newStagingFixture();
    const attempt = {
      id: 'tampered-record',
      branch: 'tampered-record',
      sourceHead: '8'.repeat(40),
    };
    const ownerInstruction = 'tampered record text must never be persisted';
    const first = fixture.stage(attempt);
    expect(first.status).toBe('PENDING_TRANSPORT');
    if (first.status !== 'PENDING_TRANSPORT')
      throw new Error('expected an initial pending candidate');
    const tamperedBytes = Buffer.from(
      `${JSON.stringify({ ...first.candidate, ownerInstruction })}\n`,
      'utf8',
    );
    await writeFile(fixture.recordPath, tamperedBytes);
    let thrown: unknown;

    try {
      fixture.stage(attempt);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toMatch(/recovery record.*unknown|unknown.*recovery record/i);
    expect(String(thrown)).not.toContain(ownerInstruction);
    expect(await readFile(fixture.recordPath)).toEqual(tamperedBytes);
  });

  it('returns the original pending candidate for an exact replay without appending a second row', async () => {
    const fixture = await newStagingFixture();
    const attempt = { id: 'replay-a', branch: 'replay-a', sourceHead: 'b'.repeat(40) };

    const first = fixture.stage(attempt);
    expect(first.status).toBe('PENDING_TRANSPORT');
    const beforeReplay = await readFile(fixture.recordPath);

    expect(fixture.stage(attempt)).toEqual(first);
    expect(await readFile(fixture.recordPath)).toEqual(beforeReplay);
    expect(beforeReplay.toString('utf8').split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('stages a valid candidate as nonauthorizing RECOVERY_STAGED while transport remains pending', async () => {
    const fixture = await newStagingFixture();
    const attempt = { id: 'staged-only', branch: 'staged-only', sourceHead: 'b'.repeat(40) };
    const claimBefore = await readFile(fixture.claimPath);
    const stopBefore = await readFile(fixture.sourceStopPath);

    const staged = fixture.stage(attempt);

    expect(staged).toMatchObject({
      status: 'PENDING_TRANSPORT',
      candidate: { verdict: 'RECOVERY_STAGED' },
    });
    expect(JSON.parse(await readFile(fixture.recordPath, 'utf8'))).toMatchObject({
      verdict: 'RECOVERY_STAGED',
    });
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(stopBefore);
  });

  it('refuses a distinct stopped tuple when its existing history is forged as RECOVERY_ADMITTED', async () => {
    const fixture = await newStagingFixture();
    const attemptA = {
      id: 'forged-marker-a',
      branch: 'forged-marker-a',
      sourceHead: 'a'.repeat(40),
    };
    const attemptB = {
      id: 'forged-marker-b',
      branch: 'forged-marker-b',
      sourceHead: 'b'.repeat(40),
    };
    expect(fixture.stage(attemptA).status).toBe('PENDING_TRANSPORT');
    const forged = Buffer.from(
      `${JSON.stringify({ ...JSON.parse(await readFile(fixture.recordPath, 'utf8')), verdict: 'RECOVERY_ADMITTED' })}\n`,
      'utf8',
    );
    await writeFile(fixture.recordPath, forged);
    const claimBefore = await readFile(fixture.claimPath);
    const oldStopBefore = await readFile(fixture.sourceStopPath);
    const stopB = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'forged-marker-b',
      'source-stop.json',
    );
    await mkdir(path.dirname(stopB), { recursive: true });
    await writeFile(
      stopB,
      `${JSON.stringify({ runId: 'forged-marker-b', stopSeq: 20, sourceHead: 'c'.repeat(40) })}\n`,
    );

    expect(() => fixture.stage(attemptB, fixture.ticket, stopB)).toThrow(
      /recovery|record|history|refus/i,
    );
    expect(await readFile(fixture.recordPath)).toEqual(forged);
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(oldStopBefore);
  });

  it('refuses an existing recovery record whose valid JSON row lacks its final newline without repairing it', async () => {
    const fixture = await newStagingFixture();
    const attempt = { id: 'partial-tail', branch: 'partial-tail', sourceHead: 'c'.repeat(40) };

    expect(fixture.stage(attempt).status).toBe('PENDING_TRANSPORT');
    const complete = await readFile(fixture.recordPath);
    const missingFinalNewline = complete.subarray(0, complete.length - 1);
    await writeFile(fixture.recordPath, missingFinalNewline);

    expect(() => fixture.stage(attempt)).toThrow();
    expect(await readFile(fixture.recordPath)).toEqual(missingFinalNewline);
  });

  it('preserves a complete recovery prefix when a distinct stopped tuple hits ENOSPC after a positive short append, then permits its later stage', async () => {
    const fixture = await newStagingFixture();
    const attemptA = {
      id: 'interrupted-prefix-a',
      branch: 'interrupted-prefix-a',
      sourceHead: 'd'.repeat(40),
    };
    const attemptB = {
      id: 'interrupted-prefix-b',
      branch: 'interrupted-prefix-b',
      sourceHead: 'e'.repeat(40),
    };
    const first = fixture.stage(attemptA);
    expect(first.status).toBe('PENDING_TRANSPORT');
    const prefixA = await readFile(fixture.recordPath);
    const claimBefore = await readFile(fixture.claimPath);
    const oldStopBefore = await readFile(fixture.sourceStopPath);
    const secondStopPath = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      '20261128-rp553-stopped-b',
      'source-stop.json',
    );
    await mkdir(path.dirname(secondStopPath), { recursive: true });
    await writeFile(
      secondStopPath,
      `${JSON.stringify({
        runId: '20261128-rp553-stopped-b',
        stopSeq: 20,
        sourceHead: 'f'.repeat(40),
      })}\n`,
    );
    const faultRoot = await mkdtemp(path.join(tmpdir(), 'recovery-interrupted-stage-'));
    const preload = path.join(faultRoot, 'positive-short-enospc.mjs');
    await writeFile(
      preload,
      [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "import path from 'node:path';",
        'const recoveryDir = path.resolve(process.env.RP553_RECOVERY_DIR);',
        'const recordFds = new Map();',
        'let injected = false;',
        'const originalOpenSync = fs.openSync;',
        'const originalCloseSync = fs.closeSync;',
        'const originalWriteSync = fs.writeSync;',
        'const isRecoveryPath = (candidate) => {',
        '  if (typeof candidate !== "string") return false;',
        '  const relative = path.relative(recoveryDir, path.resolve(candidate));',
        '  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);',
        '};',
        'fs.openSync = (...args) => {',
        '  const fd = originalOpenSync(...args);',
        '  recordFds.delete(fd);',
        '  if (isRecoveryPath(args[0])) recordFds.set(fd, path.resolve(args[0]));',
        '  return fd;',
        '};',
        'fs.closeSync = (fd) => {',
        '  try { return originalCloseSync(fd); } finally { recordFds.delete(fd); }',
        '};',
        'fs.writeSync = (...args) => {',
        '  const [fd, buffer, offset, length, position] = args;',
        '  const openedPath = recordFds.get(fd);',
        '  if (!injected && openedPath && Buffer.isBuffer(buffer) && typeof length === "number" && length > 1) {',
        '    const written = originalWriteSync(fd, buffer, offset, 1, position);',
        '    injected = true;',
        '    process.send?.({ type: "positive-short-write", written, requested: length, path: openedPath });',
        '    const error = new Error("synthetic ENOSPC after positive short write");',
        '    error.code = "ENOSPC";',
        '    throw error;',
        '  }',
        '  return originalWriteSync(...args);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    const runner = path.join(faultRoot, 'stage-distinct-stop.mjs');
    await writeFile(
      runner,
      [
        `import { stageRecoveryCandidate } from ${JSON.stringify(recoveryAdmissionUrl)};`,
        'const [projectRoot, claimPath, sourceStopPath, attemptJson] = process.argv.slice(2);',
        'try {',
        '  const result = stageRecoveryCandidate({',
        '    projectRoot,',
        `    ticket: ${JSON.stringify(fixture.ticket)},`,
        '    claimPath,',
        '    sourceStopPath,',
        '    attempt: JSON.parse(attemptJson),',
        '  });',
        '  process.send?.({ type: "result", result });',
        '} catch (error) {',
        '  process.send?.({ type: "error", code: error?.code, message: error?.message });',
        '  process.exitCode = 1;',
        '}',
      ].join('\n'),
    );
    const child = fork(
      runner,
      [fixture.projectRoot, fixture.claimPath, secondStopPath, JSON.stringify(attemptB)],
      {
        execArgv: ['--import', preload],
        env: { ...gitEnvironment(), RP553_RECOVERY_DIR: path.dirname(fixture.recordPath) },
        silent: true,
      },
    );
    const messages: Array<{
      type?: string;
      written?: number;
      requested?: number;
      path?: string;
      code?: string;
      message?: string;
    }> = [];
    child.on('message', (message: unknown) => messages.push(message as (typeof messages)[number]));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });

    expect(exitCode).toBe(1);
    expect(messages).toContainEqual({
      type: 'positive-short-write',
      written: 1,
      requested: expect.any(Number),
      path: expect.any(String),
    });
    const partialWrite = messages.find((message) => message.type === 'positive-short-write');
    expect(partialWrite?.path).toBeDefined();
    expect(path.dirname(partialWrite!.path!)).toBe(path.dirname(fixture.recordPath));
    expect(messages).toContainEqual({
      type: 'error',
      code: 'ENOSPC',
      message: 'synthetic ENOSPC after positive short write',
    });
    expect(await readFile(fixture.recordPath)).toEqual(prefixA);
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(oldStopBefore);

    const resumed = fixture.stage(attemptB, fixture.ticket, secondStopPath);
    expect(resumed.status).toBe('PENDING_TRANSPORT');
    expect((await readFile(fixture.recordPath)).subarray(0, prefixA.length)).toEqual(prefixA);
    expect((await readFile(fixture.recordPath, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      2,
    );
  });

  it('leaves a third-party temporary sentinel untouched when exclusive recovery publication loses its create race', async () => {
    const fixture = await newStagingFixture();
    const attemptA = {
      id: 'exclusive-prefix-a',
      branch: 'exclusive-prefix-a',
      sourceHead: 'a'.repeat(40),
    };
    const attemptB = {
      id: 'exclusive-race-b',
      branch: 'exclusive-race-b',
      sourceHead: 'b'.repeat(40),
    };
    expect(fixture.stage(attemptA).status).toBe('PENDING_TRANSPORT');
    const prefixA = await readFile(fixture.recordPath);
    const claimBefore = await readFile(fixture.claimPath);
    const oldStopBefore = await readFile(fixture.sourceStopPath);
    const secondStopPath = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      '20261128-rp553-exclusive-race',
      'source-stop.json',
    );
    await mkdir(path.dirname(secondStopPath), { recursive: true });
    await writeFile(
      secondStopPath,
      `${JSON.stringify({
        runId: '20261128-rp553-exclusive-race',
        stopSeq: 20,
        sourceHead: 'c'.repeat(40),
      })}\n`,
    );
    const faultRoot = await mkdtemp(path.join(tmpdir(), 'recovery-exclusive-race-'));
    const sentinel = Buffer.from('third-party recovery publication sentinel\n', 'utf8');
    const preload = path.join(faultRoot, 'create-third-party-sentinel.mjs');
    await writeFile(
      preload,
      [
        "import { createRequire, syncBuiltinESMExports } from 'node:module';",
        "import path from 'node:path';",
        "const fs = createRequire(import.meta.url)('node:fs');",
        'const recoveryDir = path.resolve(process.env.RP553_RECOVERY_DIR);',
        'const originalOpenSync = fs.openSync;',
        'const originalWriteSync = fs.writeSync;',
        'let raced = false;',
        'const isRecoveryPath = (candidate) => {',
        '  if (typeof candidate !== "string") return false;',
        '  const relative = path.relative(recoveryDir, path.resolve(candidate));',
        '  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);',
        '};',
        'fs.openSync = (...args) => {',
        '  const [candidate, flags] = args;',
        '  if (!raced && isRecoveryPath(candidate) && typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0) {',
        '    const fd = originalOpenSync(candidate, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);',
        '    try { originalWriteSync(fd, Buffer.from(process.env.RP553_SENTINEL, "utf8")); } finally { fs.closeSync(fd); }',
        '    raced = true;',
        '    process.send?.({ type: "third-party-sentinel", path: candidate });',
        '  }',
        '  return originalOpenSync(...args);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    const runner = path.join(faultRoot, 'stage-exclusive-race.mjs');
    await writeFile(
      runner,
      [
        `import { stageRecoveryCandidate } from ${JSON.stringify(recoveryAdmissionUrl)};`,
        'const [projectRoot, claimPath, sourceStopPath, attemptJson] = process.argv.slice(2);',
        'try {',
        '  stageRecoveryCandidate({',
        '    projectRoot,',
        `    ticket: ${JSON.stringify(fixture.ticket)},`,
        '    claimPath,',
        '    sourceStopPath,',
        '    attempt: JSON.parse(attemptJson),',
        '  });',
        '  process.send?.({ type: "result" });',
        '} catch (error) {',
        '  process.send?.({ type: "error", code: error?.code, message: error?.message });',
        '  process.exitCode = 1;',
        '}',
      ].join('\n'),
    );
    const child = fork(
      runner,
      [fixture.projectRoot, fixture.claimPath, secondStopPath, JSON.stringify(attemptB)],
      {
        execArgv: ['--import', preload],
        env: {
          ...gitEnvironment(),
          RP553_RECOVERY_DIR: path.dirname(fixture.recordPath),
          RP553_SENTINEL: sentinel.toString('utf8'),
        },
        silent: true,
      },
    );
    const messages: Array<{ type?: string; path?: string; code?: string }> = [];
    child.on('message', (message: unknown) => messages.push(message as (typeof messages)[number]));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });

    expect(exitCode).toBe(1);
    const race = messages.find((message) => message.type === 'third-party-sentinel');
    expect(race?.path).toBeDefined();
    expect(path.dirname(race!.path!)).toBe(path.dirname(fixture.recordPath));
    expect(messages).toContainEqual({
      type: 'error',
      code: 'EEXIST',
      message: expect.any(String),
    });
    await expect(readFile(race!.path!)).resolves.toEqual(sentinel);
    expect(await readFile(fixture.recordPath)).toEqual(prefixA);
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(oldStopBefore);
  });

  it('preserves ENOSPC when recovery temporary cleanup itself is denied after a positive short write', async () => {
    const fixture = await newStagingFixture();
    const attemptA = {
      id: 'cleanup-prefix-a',
      branch: 'cleanup-prefix-a',
      sourceHead: 'd'.repeat(40),
    };
    const attemptB = {
      id: 'cleanup-enospc-b',
      branch: 'cleanup-enospc-b',
      sourceHead: 'e'.repeat(40),
    };
    expect(fixture.stage(attemptA).status).toBe('PENDING_TRANSPORT');
    const prefixA = await readFile(fixture.recordPath);
    const claimBefore = await readFile(fixture.claimPath);
    const oldStopBefore = await readFile(fixture.sourceStopPath);
    const stopB = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'cleanup-enospc-b',
      'source-stop.json',
    );
    await mkdir(path.dirname(stopB), { recursive: true });
    await writeFile(
      stopB,
      `${JSON.stringify({ runId: 'cleanup-enospc-b', stopSeq: 20, sourceHead: 'f'.repeat(40) })}\n`,
    );
    const faultRoot = await mkdtemp(path.join(tmpdir(), 'recovery-cleanup-enospc-'));
    const preload = path.join(faultRoot, 'short-write-cleanup-denied.mjs');
    await writeFile(
      preload,
      [
        "import { createRequire, syncBuiltinESMExports } from 'node:module';",
        "import path from 'node:path';",
        "const fs = createRequire(import.meta.url)('node:fs');",
        'const recoveryDir = path.resolve(process.env.RP553_RECOVERY_DIR);',
        'const originalOpenSync = fs.openSync;',
        'const originalCloseSync = fs.closeSync;',
        'const originalWriteSync = fs.writeSync;',
        'const originalUnlinkSync = fs.unlinkSync;',
        'const paths = new Map();',
        'let injected = false;',
        'const isRecoveryPath = (candidate) => typeof candidate === "string" && (() => { const relative = path.relative(recoveryDir, path.resolve(candidate)); return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); })();',
        'fs.openSync = (...args) => { const fd = originalOpenSync(...args); paths.delete(fd); if (isRecoveryPath(args[0])) paths.set(fd, path.resolve(args[0])); return fd; };',
        'fs.closeSync = (fd) => { try { return originalCloseSync(fd); } finally { paths.delete(fd); } };',
        'fs.writeSync = (...args) => {',
        '  const [fd, buffer, offset, length, position] = args;',
        '  if (!injected && paths.has(fd) && Buffer.isBuffer(buffer) && typeof length === "number" && length > 1) {',
        '    const written = originalWriteSync(fd, buffer, offset, 1, position);',
        '    injected = true;',
        '    process.send?.({ type: "positive-short-write", written, requested: length });',
        '    const error = new Error("synthetic ENOSPC after positive short write"); error.code = "ENOSPC"; throw error;',
        '  }',
        '  return originalWriteSync(...args);',
        '};',
        'fs.unlinkSync = (candidate) => {',
        '  if (injected && isRecoveryPath(candidate)) { const error = new Error("synthetic cleanup EACCES"); error.code = "EACCES"; throw error; }',
        '  return originalUnlinkSync(candidate);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    const runner = path.join(faultRoot, 'stage-cleanup-enospc.mjs');
    await writeFile(
      runner,
      [
        `import { stageRecoveryCandidate } from ${JSON.stringify(recoveryAdmissionUrl)};`,
        'const [projectRoot, claimPath, sourceStopPath, attemptJson] = process.argv.slice(2);',
        'try { stageRecoveryCandidate({ projectRoot, ticket: "RP-553", claimPath, sourceStopPath, attempt: JSON.parse(attemptJson) }); }',
        'catch (error) { process.send?.({ type: "error", code: error?.code, message: error?.message }); process.exitCode = 1; }',
      ].join('\n'),
    );
    const child = fork(
      runner,
      [fixture.projectRoot, fixture.claimPath, stopB, JSON.stringify(attemptB)],
      {
        execArgv: ['--import', preload],
        env: { ...gitEnvironment(), RP553_RECOVERY_DIR: path.dirname(fixture.recordPath) },
        silent: true,
      },
    );
    const messages: Array<{ type?: string; written?: number; requested?: number; code?: string }> =
      [];
    child.on('message', (message: unknown) => messages.push(message as (typeof messages)[number]));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });

    expect(exitCode).toBe(1);
    expect(messages).toContainEqual({
      type: 'positive-short-write',
      written: 1,
      requested: expect.any(Number),
    });
    expect(messages).toContainEqual({
      type: 'error',
      code: 'ENOSPC',
      message: 'synthetic ENOSPC after positive short write',
    });
    expect(await readFile(fixture.recordPath)).toEqual(prefixA);
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(oldStopBefore);
  });

  it('refuses externally invalid UTF-8 within a complete recovery row without re-encoding the bytes', async () => {
    const fixture = await newStagingFixture();
    const attemptA = { id: 'utf8-prefix-a', branch: 'utf8-prefix-a', sourceHead: '1'.repeat(40) };
    const attemptB = { id: 'utf8-refusal-b', branch: 'utf8-refusal-b', sourceHead: '2'.repeat(40) };
    expect(fixture.stage(attemptA).status).toBe('PENDING_TRANSPORT');
    const prefixA = await readFile(fixture.recordPath);
    const claimBefore = await readFile(fixture.claimPath);
    const oldStopBefore = await readFile(fixture.sourceStopPath);
    const nextStopPath = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'utf8-refusal-b',
      'source-stop.json',
    );
    await mkdir(path.dirname(nextStopPath), { recursive: true });
    await writeFile(
      nextStopPath,
      `${JSON.stringify({ runId: 'utf8-refusal-b', stopSeq: 20, sourceHead: '3'.repeat(40) })}\n`,
    );
    const corrupted = Buffer.from(prefixA);
    const ticketOffset = corrupted.indexOf(Buffer.from(fixture.ticket, 'utf8'));
    expect(ticketOffset).toBeGreaterThanOrEqual(0);
    corrupted[ticketOffset] = 0xff;
    await writeFile(fixture.recordPath, corrupted);
    let thrown: unknown;
    try {
      fixture.stage(attemptB, fixture.ticket, nextStopPath);
    } catch (error) {
      thrown = error;
    }

    expect(await readFile(fixture.recordPath)).toEqual(corrupted);
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(oldStopBefore);
    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toMatch(/utf-8|recovery|record|refus/i);
  });

  it('refuses a valid next recovery candidate that would push a readable history past its total bound', async () => {
    const fixture = await newStagingFixture();
    let index = 0;
    let historyBytes = Buffer.alloc(0);
    while (historyBytes.length < 15_800) {
      const identity = index.toString(16).padStart(40, '0');
      await writeFile(
        fixture.sourceStopPath,
        `${JSON.stringify({ runId: `capacity-stop-${index}`, stopSeq: index + 10, sourceHead: identity })}\n`,
      );
      const staged = fixture.stage({
        id: `capacity-attempt-${index}`,
        branch: `capacity-attempt-${index}`,
        sourceHead: identity,
      });
      expect(staged.status).toBe('PENDING_TRANSPORT');
      historyBytes = await readFile(fixture.recordPath);
      index += 1;
      if (index > 40)
        throw new Error('expected bounded recovery history fixture to reach its capacity');
    }
    expect(historyBytes.length).toBeLessThan(16 * 1024);
    const claimBefore = await readFile(fixture.claimPath);
    const attempt = {
      id: 'capacity-overflow-next',
      branch: 'capacity-overflow-next',
      sourceHead: 'f'.repeat(40),
    };
    await writeFile(
      fixture.sourceStopPath,
      `${JSON.stringify({ runId: 'capacity-overflow-stop', stopSeq: 99, sourceHead: 'e'.repeat(40) })}\n`,
    );
    const nextStopBytes = await readFile(fixture.sourceStopPath);

    expect(() => fixture.stage(attempt)).toThrow(/exceeds|bound|recovery|refus/i);
    expect(await readFile(fixture.recordPath)).toEqual(historyBytes);
    expect(await readFile(fixture.claimPath)).toEqual(claimBefore);
    expect(await readFile(fixture.sourceStopPath)).toEqual(nextStopBytes);
  });

  it('stages a distinct source-stop tuple under the same ticket without rewriting the first candidate', async () => {
    const fixture = await newStagingFixture();
    const firstAttempt = { id: 'first-tuple', branch: 'first-tuple', sourceHead: 'd'.repeat(40) };
    const secondAttempt = {
      id: 'second-tuple',
      branch: 'second-tuple',
      sourceHead: 'e'.repeat(40),
    };

    const first = fixture.stage(firstAttempt);
    expect(first.status).toBe('PENDING_TRANSPORT');
    const firstRow = (await readFile(fixture.recordPath, 'utf8')).trimEnd();
    await writeFile(
      fixture.sourceStopPath,
      `${JSON.stringify({ ...fixture.oldStop, runId: '20261128-rp553-stopped', stopSeq: 20, sourceHead: 'f'.repeat(40) })}\n`,
    );

    const second = fixture.stage(secondAttempt);
    expect(second.status).toBe('PENDING_TRANSPORT');
    if (second.status !== 'PENDING_TRANSPORT')
      throw new Error('expected a pending second candidate');
    const rows = (await readFile(fixture.recordPath, 'utf8')).split('\n').filter(Boolean);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toBe(firstRow);
    const secondRow = rows[1];
    if (secondRow === undefined) throw new Error('expected a second recovery row');
    expect(JSON.parse(secondRow)).toEqual(second.candidate);
  });

  it('stages exactly one competing recovery attempt across two linked worktrees and preserves their immutable claims', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'recovery-serialization-'));
    const main = path.join(base, 'main');
    const worktreeA = path.join(base, 'attempt-a');
    const worktreeB = path.join(base, 'attempt-b');
    const ticket = 'RP-553';
    // Transport hashes opaque immutable bytes only; full admission later must
    // derive and validate an actual native claim and STOP.
    const immutableClaim = Buffer.from('{"fixture":"opaque-immutable-claim"}\n', 'utf8');
    const oldStop = {
      runId: '20261127-rp553-stopped',
      stopSeq: 19,
      sourceHead: 'a'.repeat(40),
    };

    await mkdir(main, { recursive: true });
    git(base, ['init', '-q', '-b', 'main', main]);
    await mkdir(path.join(main, '.rig', 'claims'), { recursive: true });
    const sourceRunDir = path.join(main, '.claude', 'runs', oldStop.runId);
    await mkdir(sourceRunDir, { recursive: true });
    await writeFile(path.join(main, '.rig', 'claims', `${ticket}.json`), immutableClaim);
    await writeFile(path.join(sourceRunDir, 'source-stop.json'), `${JSON.stringify(oldStop)}\n`);
    await writeFile(path.join(main, 'seed.txt'), 'seed\n');
    git(main, ['add', '-A']);
    git(main, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '-m',
      'seed',
    ]);
    git(main, ['worktree', 'add', '-q', '-b', 'attempt-a', worktreeA]);
    git(main, ['worktree', 'add', '-q', '-b', 'attempt-b', worktreeB]);

    for (const [worktree, marker] of [
      [worktreeA, 'a'],
      [worktreeB, 'b'],
    ] as const) {
      await writeFile(path.join(worktree, `attempt-${marker}.txt`), `${marker}\n`);
      git(worktree, ['add', '-A']);
      git(worktree, [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        'commit',
        '-q',
        '-m',
        `attempt ${marker}`,
      ]);
    }
    const attempts: [Attempt, Attempt] = [
      {
        id: 'attempt-a',
        branch: 'attempt-a',
        sourceHead: git(worktreeA, ['rev-parse', 'HEAD']).trim(),
      },
      {
        id: 'attempt-b',
        branch: 'attempt-b',
        sourceHead: git(worktreeB, ['rev-parse', 'HEAD']).trim(),
      },
    ];
    expect(attempts[0].sourceHead).not.toBe(attempts[1].sourceHead);

    const preload = path.join(base, 'observe-recovery-append.mjs');
    await writeFile(
      preload,
      [
        "import { createRequire, syncBuiltinESMExports } from 'node:module';",
        "import path from 'node:path';",
        "const fs = createRequire(import.meta.url)('node:fs');",
        'const originalOpenSync = fs.openSync;',
        'const originalCloseSync = fs.closeSync;',
        'const originalWriteSync = fs.writeSync;',
        'const recoveryDir = path.resolve(process.env.RP553_RECOVERY_DIR);',
        'const role = process.env.RP553_SERIALIZATION_ROLE;',
        'const releasePath = process.env.RP553_RELEASE_PATH;',
        'const recordFds = new Map();',
        'const waitCell = new Int32Array(new SharedArrayBuffer(4));',
        'const isRecoveryPath = (candidate) => {',
        '  if (typeof candidate !== "string") return false;',
        '  const relative = path.relative(recoveryDir, path.resolve(candidate));',
        '  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);',
        '};',
        'fs.openSync = (...args) => {',
        '  try {',
        '    const fd = originalOpenSync(...args);',
        '    recordFds.delete(fd);',
        '    if (isRecoveryPath(args[0])) recordFds.set(fd, path.resolve(args[0]));',
        '    return fd;',
        '  } catch (error) {',
        '    const exclusive = (typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) !== 0) || (typeof args[1] === "string" && args[1].includes("x"));',
        '    if (exclusive && error?.code === "EEXIST") {',
        '      process.send?.({ type: "lock-contended" });',
        '    }',
        '    throw error;',
        '  }',
        '};',
        'fs.closeSync = (fd) => {',
        '  try { return originalCloseSync(fd); } finally { recordFds.delete(fd); }',
        '};',
        'fs.writeSync = (...args) => {',
        '  if (!recordFds.has(args[0])) return originalWriteSync(...args);',
        '  if (role === "first") {',
        '    process.send?.({ type: "first-record-write-paused" });',
        '    while (!fs.existsSync(releasePath)) Atomics.wait(waitCell, 0, 0, 10);',
        '  } else {',
        '    process.send?.({ type: "second-record-write-reached" });',
        '  }',
        '  return originalWriteSync(...args);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    const runner = path.join(base, 'stage-recovery.mjs');
    await writeFile(
      runner,
      [
        "import path from 'node:path';",
        `import { stageRecoveryCandidate } from ${JSON.stringify(recoveryAdmissionUrl)};`,
        'const [projectRoot, attemptJson] = process.argv.slice(2);',
        'try {',
        '  const result = stageRecoveryCandidate({',
        '  projectRoot,',
        `  ticket: ${JSON.stringify(ticket)},`,
        "  claimPath: path.join(projectRoot, '.rig', 'claims', 'RP-553.json'),",
        `  sourceStopPath: path.join(projectRoot, '.claude', 'runs', ${JSON.stringify(oldStop.runId)}, 'source-stop.json'),`,
        '  attempt: JSON.parse(attemptJson),',
        '  });',
        '  process.send?.({ type: "result", result });',
        '} catch (error) {',
        '  process.send?.({ type: "error", error: error?.stack ?? String(error) });',
        '  process.exitCode = 1;',
        '}',
      ].join('\n'),
    );

    const releasePath = path.join(base, 'release-first-append');
    const recordA = path.join(worktreeA, '.rig', 'recoveries', `${ticket}.jsonl`);
    const recordB = path.join(worktreeB, '.rig', 'recoveries', `${ticket}.jsonl`);
    const first = startStageChild(
      runner,
      preload,
      worktreeA,
      recordA,
      attempts[0],
      'first',
      releasePath,
    );
    expect(await first.waitFor(['first-record-write-paused'])).toBe('first-record-write-paused');
    const second = startStageChild(
      runner,
      preload,
      worktreeB,
      recordB,
      attempts[1],
      'second',
      releasePath,
    );
    let released = false;
    try {
      const secondSignal = await second.waitFor(['lock-contended', 'second-record-write-reached']);
      // A no-lock implementation reaches its append while the first append is
      // blocked; only shared same-host serialization yields lock contention.
      expect(secondSignal).toBe('lock-contended');
      await writeFile(releasePath, 'release\n');
      released = true;
      const outcomes = await Promise.all([first.outcome, second.outcome]);
      const pending = outcomes.filter(
        (outcome): outcome is Extract<StageOutcome, { status: 'PENDING_TRANSPORT' }> =>
          outcome.status === 'PENDING_TRANSPORT',
      );
      const conflicts = outcomes.filter((outcome) => outcome.status === 'CONFLICT');
      expect(pending).toHaveLength(1);
      expect(conflicts).toHaveLength(1);
      const pendingCandidate = pending[0];
      if (pendingCandidate === undefined)
        throw new Error('expected one pending recovery candidate');

      const expectedClaimSha256 = createHash('sha256').update(immutableClaim).digest('hex');
      const expectedSourceIdentity = createHash('sha256')
        .update(immutableClaim)
        .update('\0')
        .update(oldStop.runId)
        .update('\0')
        .update(String(oldStop.stopSeq))
        .update('\0')
        .update(oldStop.sourceHead)
        .digest('hex');
      const winnerAttempt = attempts.find(
        (attempt) => attempt.id === pendingCandidate.candidate.attempt.id,
      );
      expect(winnerAttempt).toBeDefined();
      expect(pendingCandidate.candidate).toEqual({
        ticket,
        verdict: 'RECOVERY_STAGED',
        capability: 'work-only',
        sourceIdentitySha256: expectedSourceIdentity,
        immutableClaimSha256: expectedClaimSha256,
        oldStop,
        attempt: winnerAttempt,
      });

      const recoveryLines = (
        await Promise.all(
          [recordA, recordB].map(async (recordPath) => {
            try {
              return (await readFile(recordPath, 'utf8')).split('\n').filter(Boolean);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
              throw error;
            }
          }),
        )
      ).flat();
      expect(recoveryLines).toHaveLength(1);
      const recoveryLine = recoveryLines[0];
      if (recoveryLine === undefined) throw new Error('expected one recovery row');
      expect(JSON.parse(recoveryLine)).toEqual(pendingCandidate.candidate);
    } finally {
      if (!released) await writeFile(releasePath, 'release\n');
      await Promise.allSettled([first.outcome, second.outcome]);
    }
    await expect(
      readFile(path.join(worktreeA, '.rig', 'claims', `${ticket}.json`)),
    ).resolves.toEqual(immutableClaim);
    await expect(
      readFile(path.join(worktreeB, '.rig', 'claims', `${ticket}.json`)),
    ).resolves.toEqual(immutableClaim);
  });
});
