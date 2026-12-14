import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-619 round 2 recovery is native: a dead check-run parent alone does not
 * prove that a detached checked child left no survivor.
 */

/** The opposite of `onlyOnWindows()` — see check-run-graceful.test.ts's own
 * copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    "the runner refuses to run on win32 (macOS/POSIX only — runner.mjs's own configuration " +
    'gate rejects it before dispatch), and these two tests drive a real runner session ' +
    'end-to-end rather than exercising the unsupported-platform refusal itself',
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const attemptsUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'attempts.mjs'),
).href;
const unattendedUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const loadAttempts = () => import(attemptsUrl);
const loadUnattended = () => import(unattendedUrl);
const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const routingFailureDetails = async ({
  stderr,
  dispatchMarker,
  runDir,
}: {
  stderr: string;
  dispatchMarker: string;
  runDir: string;
}) => {
  const stderrTail = stderr.trim().slice(-2_000) || '<empty>';
  try {
    await readFile(dispatchMarker, 'utf8');
    return `native runner stderr (last 2000 chars): ${stderrTail}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return `native runner stderr (last 2000 chars): ${stderrTail}; dispatch marker unreadable`;
    }
  }

  try {
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .slice(-12)
      .map((line) => {
        try {
          const event = JSON.parse(line);
          const data = event.data ?? {};
          return {
            kind: typeof event.kind === 'string' ? event.kind : null,
            reason: typeof data.reason === 'string' ? data.reason.slice(0, 160) : null,
            outcome: typeof data.outcome === 'string' ? data.outcome.slice(0, 160) : null,
            stop: typeof event.stop === 'string' ? event.stop.slice(0, 160) : null,
          };
        } catch {
          return { kind: 'unparseable-event', reason: null, outcome: null, stop: null };
        }
      });
    return `native runner stderr (last 2000 chars): ${stderrTail}; no dispatch marker; last selected journal fields: ${JSON.stringify(events)}`;
  } catch {
    return `native runner stderr (last 2000 chars): ${stderrTail}; no dispatch marker; journal unavailable`;
  }
};

const readDispatchMarker = async ({
  dispatchMarker,
  runDir,
  stderr,
}: {
  dispatchMarker: string;
  runDir: string;
  stderr: string;
}) => {
  const details = await routingFailureDetails({ stderr, dispatchMarker, runDir });
  const marker = readFile(dispatchMarker, 'utf8');
  await expect(marker, details).resolves.toBeTypeOf('string');
  return marker;
};

describe('RP-619 round 2 — native startup recovery ownership', () => {
  it('retains the owned flag and dead attempt when its valid empty attempt journal has no survivor receipt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-round2-recovery-missing-receipt-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const attemptId = ['missing', 'receipt', 'recovery'].join('-');
    const item = 'RP-619-missing-receipt-recovery';
    const priorAttemptDir = path.join(runDir, 'attempts', attemptId);
    const home = path.join(root, 'home');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- must not dispatch without a recovery receipt [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await mkdir(priorAttemptDir, { recursive: true });
    await writeFile(path.join(priorAttemptDir, 'events.jsonl'), '', 'utf8');

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    const completedParent = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const checkRunPid = completedParent.pid;
    await new Promise<void>((resolve, reject) => {
      completedParent.once('error', reject);
      completedParent.once('close', () => resolve());
    });
    expect(Number.isInteger(checkRunPid)).toBe(true);

    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-11T00:00:00.000Z',
    });
    attempts.recordEffectStarted({
      commonDir,
      item,
      effectStarted: {
        token: attemptId,
        harness: 'claude',
        permissionMode: 'acceptEdits',
        argvDigest: 'fixture',
        maxTurns: 1,
      },
    });
    attempts.register({
      commonDir,
      item,
      token: attemptId,
      checkRunPid: checkRunPid as number,
      startTime: '2026-12-11T00:00:01.000Z',
    });
    attempts.recordFlagIntent({
      commonDir,
      item,
      token: attemptId,
      flagIntent: { item, runDir: priorAttemptDir },
    });

    const env = { ...gitEnv(), HOME: home, USERPROFILE: home, RIG_RUN_DIR: runDir };
    const flagEnv = { ...env, CLAUDE_PROJECT_DIR: root };
    const { writeUnattended, readUnattended, clearUnattended } = await loadUnattended();
    writeUnattended({ item, runDir: priorAttemptDir }, flagEnv);

    try {
      const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['.claude/scripts/runner/runner.mjs'],
          { cwd: root, env },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });

      if (process.platform === 'win32') {
        expect(result.code).not.toBe(0);
        return;
      }

      expect(result.code).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item,
          token: attemptId,
          registration: expect.objectContaining({ checkRunPid }),
        }),
      ]);
      expect(readUnattended(flagEnv)).toMatchObject({ on: true, item, runDir: priorAttemptDir });
      const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(events.filter((event) => event.kind === 'item-selection')).toEqual([]);
      expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-hold' });
    } finally {
      clearUnattended(flagEnv);
    }
  });

  it('reconciles a dead check-run after its owned attempt journal records a complete clean receipt', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const root = await mkdtemp(path.join(tmpdir(), 'runner-round2-recovery-clean-receipt-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const attemptId = ['clean', 'receipt', 'recovery'].join('-');
    const item = 'RP-619-clean-receipt-recovery';
    const priorAttemptDir = path.join(runDir, 'attempts', attemptId);
    const home = path.join(root, 'home');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await mkdir(priorAttemptDir, { recursive: true });

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-11T00:00:00.000Z',
    });
    attempts.recordEffectStarted({
      commonDir,
      item,
      effectStarted: {
        token: attemptId,
        harness: 'claude',
        permissionMode: 'acceptEdits',
        argvDigest: 'fixture',
        maxTurns: 1,
      },
    });

    const env = { ...gitEnv(), HOME: home, USERPROFILE: home, RIG_RUN_DIR: runDir };
    const checkRun = spawn(
      process.execPath,
      [
        path.join(root, '.claude', 'scripts', 'check-run.mjs'),
        '--name',
        `runner-${attemptId}`,
        '--timeout',
        '30',
        '--grace',
        '1',
        '--',
        process.execPath,
        '-e',
        '',
      ],
      { cwd: root, env: { ...env, RIG_RUN_DIR: priorAttemptDir }, stdio: 'ignore' },
    );
    const checkRunPid = checkRun.pid;
    expect(Number.isInteger(checkRunPid)).toBe(true);
    attempts.register({
      commonDir,
      item,
      token: attemptId,
      checkRunPid: checkRunPid as number,
      startTime: '2026-12-11T00:00:01.000Z',
    });
    await new Promise<void>((resolve, reject) => {
      checkRun.once('error', reject);
      checkRun.once('close', (status) => {
        if (status === 0) resolve();
        else reject(new Error(`clean check-run exited ${status}`));
      });
    });
    const receiptEvents = (await readFile(path.join(priorAttemptDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(receiptEvents).toEqual([
      expect.objectContaining({
        kind: 'check-result',
        data: expect.objectContaining({
          name: `runner-${attemptId}`,
          survivors: expect.objectContaining({
            remaining: [],
            processGroupEmpty: true,
            outputFileScan: 'complete',
          }),
        }),
      }),
    ]);

    attempts.recordFlagIntent({
      commonDir,
      item,
      token: attemptId,
      flagIntent: { item, runDir: priorAttemptDir },
    });
    const flagEnv = { ...env, CLAUDE_PROJECT_DIR: root };
    const { writeUnattended, readUnattended, clearUnattended } = await loadUnattended();
    writeUnattended({ item, runDir: priorAttemptDir }, flagEnv);

    try {
      const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['.claude/scripts/runner/runner.mjs'],
          { cwd: root, env },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });

      if (process.platform === 'win32') {
        expect(result.code).not.toBe(0);
        return;
      }

      expect(result.code).toBe(0);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
      expect(readUnattended(flagEnv)).toEqual({ on: false });
      const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'attempt-terminal',
          data: expect.objectContaining({ item, token: attemptId, outcome: 'interrupted' }),
        }),
      );
      expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-complete' });
    } finally {
      clearUnattended(flagEnv);
    }
  });

  it('leaves a found-reaped hold without a branch untouched while dispatching the next eligible item', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-round2-found-reaped-routing-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const bin = path.join(root, 'bin');
    const dispatchMarker = path.join(root, 'claude-prompts');
    const item = '1';
    const attemptId = ['found', 'reaped', 'held'].join('-');
    const origin = path.join(root, 'origin.git');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- held first item [runner-owned]\n- second eligible item [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1, maxAttemptsPerRun: 1 }),
      'utf8',
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner routing fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-routing@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(dispatchMarker)}, readFileSync(0, 'utf8'));\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\\n');\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: '',
      worktree: root,
      now: '2026-12-11T00:00:00.000Z',
    });
    attempts.recordTerminal({
      commonDir,
      item,
      token: attemptId,
      outcome: { outcome: 'hold', reason: 'found-reaped', stopClass: 'found-reaped' },
      now: '2026-12-11T00:00:01.000Z',
    });

    const gh = await stubCommand(
      'gh',
      "if (args[0] === 'api') return { stdout: '[]\\n' }; process.stderr.write('unexpected gh invocation\\n'); return { exitCode: 1 };",
    );
    let result: { code: number; stderr: string };
    try {
      result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['.claude/scripts/runner/runner.mjs'],
          {
            cwd: root,
            env: {
              ...gitEnv(),
              ...gh.env,
              HOME: path.join(root, 'home'),
              USERPROFILE: path.join(root, 'home'),
              PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
              RIG_RUN_DIR: runDir,
            },
          },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });
    } finally {
      gh.restore();
    }

    if (process.platform === 'win32') {
      expect(result!.code).not.toBe(0);
      return;
    }

    expect(
      result!.code,
      await routingFailureDetails({ stderr: result!.stderr, dispatchMarker, runDir }),
    ).toBe(0);
    expect(attempts.listRecords({ commonDir })).toEqual([
      expect.objectContaining({
        item,
        token: attemptId,
        branch: '',
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ reason: 'found-reaped' }),
        }),
      }),
    ]);
    const dispatchedPrompt = await readDispatchMarker({
      dispatchMarker,
      runDir,
      stderr: result!.stderr,
    });
    expect(dispatchedPrompt).toContain('second eligible item');
    expect(dispatchedPrompt).not.toContain('held first item');
  });

  it('keeps a journaled completed item awaiting owner hand-back while dispatching the next eligible item once', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-round2-completed-routing-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const bin = path.join(root, 'bin');
    const dispatchMarker = path.join(root, 'claude-prompts');
    const item = '1';
    const attemptId = ['completed', 'awaiting', 'handback'].join('-');
    const origin = path.join(root, 'origin.git');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- awaiting owner hand-back [runner-owned]\n- second eligible item [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1, maxAttemptsPerRun: 1 }),
      'utf8',
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner routing fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-routing@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(dispatchMarker)}, readFileSync(0, 'utf8'));\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\\n');\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}-completed`,
      worktree: root,
      now: '2026-12-12T00:00:00.000Z',
    });
    attempts.recordTerminal({
      commonDir,
      item,
      token: attemptId,
      outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
      now: '2026-12-12T00:01:00.000Z',
    });
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    const completedRecord = JSON.parse(await readFile(recordPath, 'utf8'));
    await writeFile(
      recordPath,
      JSON.stringify({ ...completedRecord, terminalJournaled: true }),
      'utf8',
    );

    const gh = await stubCommand(
      'gh',
      "if (args[0] === 'api') return { stdout: '[]\\n' }; process.stderr.write('unexpected gh invocation\\n'); return { exitCode: 1 };",
    );
    let result: { code: number; stderr: string };
    try {
      result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['.claude/scripts/runner/runner.mjs'],
          {
            cwd: root,
            env: {
              ...gitEnv(),
              ...gh.env,
              HOME: path.join(root, 'home'),
              USERPROFILE: path.join(root, 'home'),
              PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
              RIG_RUN_DIR: runDir,
            },
          },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });
    } finally {
      gh.restore();
    }

    if (process.platform === 'win32') {
      expect(result!.code).not.toBe(0);
      return;
    }

    expect(
      result!.code,
      await routingFailureDetails({ stderr: result!.stderr, dispatchMarker, runDir }),
    ).toBe(0);
    expect(attempts.listRecords({ commonDir })).toEqual([
      expect.objectContaining({
        item,
        token: attemptId,
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ outcome: 'completed' }),
        }),
        terminalJournaled: true,
      }),
    ]);
    const dispatchedPrompt = await readDispatchMarker({
      dispatchMarker,
      runDir,
      stderr: result!.stderr,
    });
    expect(dispatchedPrompt).toContain('second eligible item');
    expect(dispatchedPrompt).not.toContain('awaiting owner hand-back');
  });
});
