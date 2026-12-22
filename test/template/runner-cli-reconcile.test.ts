import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-619 G16 — startup reconciliation belongs to the native runner CLI, before
 * the empty queue can end the run. This fixture copies the real template and
 * uses the native attempt store, so injected reconcileRunner unit tests cannot
 * satisfy it. A preload observes only a forbidden `claude` spawn; it never
 * substitutes the runner or its Git/attempt/journal behavior.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const attemptsUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'attempts.mjs'),
).href;
const unattendedFlagUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const loadAttempts = () => import(attemptsUrl);
const run = promisify(execFile);

const roots: string[] = [];

const nativeUnattended = async (
  action: 'clear' | 'read' | 'write',
  { env, item, runDir }: { env: NodeJS.ProcessEnv; item?: string; runDir?: string },
) => {
  const source =
    action === 'write'
      ? `import { readUnattended, unattendedFlags, writeUnattended } from ${JSON.stringify(unattendedFlagUrl)}; const written = writeUnattended(${JSON.stringify({ item, runDir })}, process.env); process.stdout.write(JSON.stringify({ written, paths: unattendedFlags(process.env), state: readUnattended(process.env) }));`
      : action === 'clear'
        ? `import { clearUnattended, readUnattended, unattendedFlags } from ${JSON.stringify(unattendedFlagUrl)}; const paths = unattendedFlags(process.env); const removed = clearUnattended(process.env); process.stdout.write(JSON.stringify({ paths, removed, state: readUnattended(process.env) }));`
        : `import { readUnattended, unattendedFlags } from ${JSON.stringify(unattendedFlagUrl)}; process.stdout.write(JSON.stringify({ paths: unattendedFlags(process.env), state: readUnattended(process.env) }));`;
  const { stdout } = await run(process.execPath, ['--input-type=module', '--eval', source], {
    env,
  });
  return JSON.parse(stdout) as {
    paths: string[];
    removed?: string[];
    written?: string[];
    state: { on: boolean; item?: string; runDir?: string };
  };
};

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

describe('RP-619 G16 — native runner CLI startup reconciliation', () => {
  it('reconciles a persisted terminal, then stops before queue selection, journals it once, releases it, and never spawns Claude', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const claudeSpawnMarker = path.join(root, 'claude-spawned');
    const preload = path.join(root, 'claude-spawn-observer.mjs');
    const item = 'RP-619-startup-terminal';
    const attemptId = 'startup-terminal-id';

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nimport { createRequire, syncBuiltinESMExports } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst childProcess = require('node:child_process');\nconst originalSpawn = childProcess.spawn;\nchildProcess.spawn = (command, ...rest) => { if (command === 'claude') appendFileSync(process.env.RUNNER_CLAUDE_SPAWN_MARKER, 'claude\\n'); return originalSpawn(command, ...rest); };\nsyncBuiltinESMExports();\n`,
      'utf8',
    );

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: path.join(root, 'unused-worktree'),
      now: '2026-12-10T00:00:00.000Z',
    });
    attempts.recordTerminal({
      commonDir,
      item,
      token: attemptId,
      outcome: { outcome: 'hold', reason: 'persisted-before-startup' },
      now: '2026-12-10T00:01:00.000Z',
    });

    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`]
      .filter(Boolean)
      .join(' ');
    const env = {
      ...gitEnv(),
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      NODE_OPTIONS: nodeOptions,
      RIG_RUN_DIR: runDir,
      RUNNER_CLAUDE_SPAWN_MARKER: claudeSpawnMarker,
    };
    const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['.claude/scripts/runner/runner.mjs'],
        { cwd: root, env },
        (error, _stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
      );
    });

    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/macOS|win32|unsupported/i);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item, token: attemptId }),
      ]);
      await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }

    expect(result.code).toBe(0);
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const terminalEvents = events.filter(
      (event) => event.kind === 'attempt-terminal' && event.data?.token === attemptId,
    );
    expect(terminalEvents).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ item, token: attemptId, outcome: 'hold' }),
      }),
    ]);
    expect(events.findIndex((event) => event === terminalEvents[0])).toBeLessThan(
      events.findIndex(
        (event) => event.kind === 'run-end' && event.stop === 'reconciliation-complete',
      ),
    );
    expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-complete' });
    expect(attempts.listRecords({ commonDir })).toEqual([]);
    await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retries a pending terminal tracker projection before releasing its record, retaining it when the comment fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-projection-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-spawned');
    const commentCalls = path.join(root, 'terminal-comment-calls.jsonl');
    const item = '8';
    const attemptId = 'startup-pending-projection-id';

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'queue.json'),
      JSON.stringify({ adapter: 'github-issues' }),
      'utf8',
    );
    await mkdir(runDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\n`,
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
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-10T00:00:00.000Z',
    });
    attempts.recordTerminal({
      commonDir,
      item,
      token: attemptId,
      outcome: {
        outcome: 'hold',
        reason: 'terminal-comment-needs-retry',
        trackerProjection: 'pending',
      },
      now: '2026-12-10T00:01:00.000Z',
    });

    const gh = await stubCommand(
      'gh',
      `const fs = require('node:fs');
       if (args[0] === 'issue' && args[1] === 'comment' && args[2] === '8') {
         fs.appendFileSync(process.env.RUNNER_TERMINAL_COMMENT_CALLS, JSON.stringify(args) + '\\n');
         if (process.env.RUNNER_FAIL_TERMINAL_COMMENT === '1') {
           process.stderr.write('terminal comment refused\\n');
           return { exitCode: 1 };
         }
         return {};
       }
       if (args[0] === 'issue' && args[1] === 'view' && args[2] === '8') {
         return { stdout: JSON.stringify({ updatedAt: '2026-12-10T00:00:00.000Z' }) + '\\n' };
       }
       if (args[0] === 'issue' && args[1] === 'list') return { stdout: '[]\\n' };
       process.stderr.write('unexpected gh invocation\\n');
       return { exitCode: 1 };`,
    );
    const invoke = (failComment: boolean) =>
      new Promise<{ code: number; stderr: string }>((resolve) => {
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
              RUNNER_TERMINAL_COMMENT_CALLS: commentCalls,
              RUNNER_FAIL_TERMINAL_COMMENT: failComment ? '1' : '0',
            },
          },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });

    try {
      const failed = await invoke(true);
      if (process.platform !== 'darwin') {
        expect(failed.code).not.toBe(0);
        expect(failed.stderr).toMatch(/macOS|win32|unsupported/i);
        return;
      }

      expect(failed.code).toBe(0);
      expect(await readFile(commentCalls, 'utf8')).toContain('terminal: hold');
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({
          item,
          token: attemptId,
          terminal: expect.objectContaining({
            outcome: expect.objectContaining({ trackerProjection: 'pending' }),
          }),
        }),
      ]);

      const recovered = await invoke(false);
      expect(recovered.code).toBe(0);
      const comments = (await readFile(commentCalls, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      expect(comments).toEqual([
        ['issue', 'comment', '8', '--body', 'terminal: hold'],
        ['issue', 'comment', '8', '--body', 'terminal: hold'],
      ]);
      expect(attempts.listRecords({ commonDir })).toEqual([]);
      const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(events.filter((event) => event.kind === 'item-selection')).toEqual([]);
      expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-complete' });
      await expect(readFile(claudeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      gh.restore();
    }
  });

  it('retains an unresolved detached-liveness terminal across native startup recovery', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-detached-unknown-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const item = 'RP-619-detached-unknown';
    const attemptId = 'startup-detached-unknown-id';

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await mkdir(runDir, { recursive: true });
    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-10T00:00:00.000Z',
    });
    attempts.recordTerminal({
      commonDir,
      item,
      token: attemptId,
      outcome: { outcome: 'hold', reason: 'detached-liveness-unknown' },
      now: '2026-12-10T00:01:00.000Z',
    });
    const env = {
      ...gitEnv(),
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      RIG_RUN_DIR: runDir,
    };
    const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['.claude/scripts/runner/runner.mjs'],
        { cwd: root, env },
        (error, _stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
      );
    });
    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      return;
    }
    expect(result.code).toBe(0);
    expect(attempts.listRecords({ commonDir })).toEqual([
      expect.objectContaining({
        item,
        token: attemptId,
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({ reason: 'detached-liveness-unknown' }),
        }),
      }),
    ]);
  });

  it('retains an unresolved detached-liveness terminal across native startup recovery even when a credential hit replaced its reason', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-detached-credential-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const item = 'RP-683-detached-credential';
    const attemptId = 'startup-detached-credential-id';

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await mkdir(runDir, { recursive: true });
    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-10T00:00:00.000Z',
    });
    attempts.recordTerminal({
      commonDir,
      item,
      token: attemptId,
      outcome: {
        outcome: 'hold',
        reason: 'credential-in-attempt-records',
        detachedLiveness: 'unknown',
      },
      now: '2026-12-10T00:01:00.000Z',
    });
    const env = {
      ...gitEnv(),
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      RIG_RUN_DIR: runDir,
    };
    const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['.claude/scripts/runner/runner.mjs'],
        { cwd: root, env },
        (error, _stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
      );
    });
    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      return;
    }
    expect(result.code).toBe(0);
    expect(attempts.listRecords({ commonDir })).toEqual([
      expect.objectContaining({
        item,
        token: attemptId,
        terminal: expect.objectContaining({
          outcome: expect.objectContaining({
            reason: 'credential-in-attempt-records',
            detachedLiveness: 'unknown',
          }),
        }),
      }),
    ]);
  });

  it('records a confirmed-dead registered check-run as interrupted, clears its owned flag, and stops before a new runner-owned item dispatches', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-dead-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const priorAttemptDir = path.join(runDir, 'attempts', 'startup-dead-id');
    const claudeSpawnMarker = path.join(root, 'claude-spawned');
    const preload = path.join(root, 'claude-spawn-observer.mjs');
    const homePreload = path.join(root, 'controlled-home.mjs');
    const item = 'RP-619-startup-dead';
    const attemptId = 'startup-dead-id';
    const origin = path.join(root, 'origin.git');
    const bin = path.join(root, 'bin');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- must not dispatch after startup recovery [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner reconciliation fixture'], {
      env: gitEnv(),
    });
    await run(
      'git',
      ['-C', root, 'config', 'user.email', 'runner-reconciliation@example.invalid'],
      {
        env: gitEnv(),
      },
    );
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await mkdir(priorAttemptDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\\n');\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nimport { createRequire, syncBuiltinESMExports } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst childProcess = require('node:child_process');\nconst originalSpawn = childProcess.spawn;\nchildProcess.spawn = (command, ...rest) => { if (command === 'claude') appendFileSync(process.env.RUNNER_CLAUDE_SPAWN_MARKER, 'claude\\n'); return originalSpawn(command, ...rest); };\nsyncBuiltinESMExports();\n`,
      'utf8',
    );
    await writeFile(
      homePreload,
      `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst os = createRequire(import.meta.url)('node:os');\nos.userInfo = () => ({ homedir: process.env.RUNNER_TEST_HOME });\nsyncBuiltinESMExports();\n`,
      'utf8',
    );

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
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
      { cwd: root, env: { ...gitEnv(), RIG_RUN_DIR: priorAttemptDir }, stdio: 'ignore' },
    );
    const checkRunPid = checkRun.pid;
    expect(Number.isInteger(checkRunPid)).toBe(true);

    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-10T00:00:00.000Z',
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
      startTime: '2026-12-10T00:00:01.000Z',
    });
    attempts.recordFlagIntent({
      commonDir,
      item,
      token: attemptId,
      flagIntent: { item, runDir: priorAttemptDir },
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

    const nodeOptions = [
      process.env.NODE_OPTIONS,
      `--import=${pathToFileURL(homePreload).href}`,
      `--import=${pathToFileURL(preload).href}`,
    ]
      .filter(Boolean)
      .join(' ');
    const env = {
      ...gitEnv(),
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      RUNNER_TEST_HOME: path.join(root, 'home'),
      NODE_OPTIONS: nodeOptions,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
      RUNNER_CLAUDE_SPAWN_MARKER: claudeSpawnMarker,
    };
    const flagEnv = { ...env, CLAUDE_PROJECT_DIR: root };
    const armedFlag = await nativeUnattended('write', {
      env: flagEnv,
      item,
      runDir: priorAttemptDir,
    });
    expect(armedFlag.written).toEqual(armedFlag.paths);
    expect(armedFlag.paths).toHaveLength(1);
    expect(armedFlag.paths[0]).toMatch(new RegExp(`^${path.join(root, 'home')}`));
    expect(armedFlag.state).toMatchObject({ on: true, item, runDir: priorAttemptDir });
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['.claude/scripts/runner/runner.mjs'],
        {
          cwd: root,
          env: {
            ...env,
            ...gh.env,
            PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          },
        },
        (error, _stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
      );
    });
    gh.restore();
    const flagAfterStartup = await nativeUnattended('read', { env: flagEnv });
    await nativeUnattended('clear', { env: flagEnv });

    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/macOS|win32|unsupported/i);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item, token: attemptId }),
      ]);
      await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }

    expect(result.code).toBe(0);
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const terminalEvents = events.filter(
      (event) => event.kind === 'attempt-terminal' && event.data?.token === attemptId,
    );
    expect(terminalEvents).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ item, token: attemptId, outcome: 'interrupted' }),
      }),
    ]);
    expect(events.filter((event) => event.kind === 'item-selection')).toEqual([]);
    expect(
      events.filter(
        (event) => event.kind === 'attempt-terminal' && event.data?.token !== attemptId,
      ),
    ).toEqual([]);
    expect(attempts.listRecords({ commonDir })).toEqual([]);
    expect(flagAfterStartup.state).toEqual({ on: false });
    await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const worktrees = (
      await run('git', ['-C', root, 'worktree', 'list', '--porcelain'], { env: gitEnv() })
    ).stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(worktrees).toEqual([`worktree ${await realpath(root)}`]);
  });

  it('holds a confirmed-dead record when its scoped unattended flag names another item, retaining it before any next dispatch', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-foreign-flag-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const priorAttemptDir = path.join(runDir, 'attempts', 'startup-foreign-flag-id');
    const claudeSpawnMarker = path.join(root, 'claude-spawned');
    const preload = path.join(root, 'claude-spawn-observer.mjs');
    const homePreload = path.join(root, 'controlled-home.mjs');
    const item = 'RP-619-startup-foreign-flag';
    const foreignItem = 'RP-619-foreign-flag';
    const attemptId = 'startup-foreign-flag-id';
    const origin = path.join(root, 'origin.git');
    const bin = path.join(root, 'bin');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- must not dispatch after mismatched flag recovery [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner reconciliation fixture'], {
      env: gitEnv(),
    });
    await run(
      'git',
      ['-C', root, 'config', 'user.email', 'runner-reconciliation@example.invalid'],
      {
        env: gitEnv(),
      },
    );
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await mkdir(priorAttemptDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\\n');\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nimport { createRequire, syncBuiltinESMExports } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst childProcess = require('node:child_process');\nconst originalSpawn = childProcess.spawn;\nchildProcess.spawn = (command, ...rest) => { if (command === 'claude') appendFileSync(process.env.RUNNER_CLAUDE_SPAWN_MARKER, 'claude\\n'); return originalSpawn(command, ...rest); };\nsyncBuiltinESMExports();\n`,
      'utf8',
    );
    await writeFile(
      homePreload,
      `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst os = createRequire(import.meta.url)('node:os');\nos.userInfo = () => ({ homedir: process.env.RUNNER_TEST_HOME });\nsyncBuiltinESMExports();\n`,
      'utf8',
    );

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    const completedChild = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const checkRunPid = completedChild.pid;
    await new Promise<void>((resolve, reject) => {
      completedChild.once('error', reject);
      completedChild.once('close', () => resolve());
    });
    expect(Number.isInteger(checkRunPid)).toBe(true);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: root,
      now: '2026-12-10T00:00:00.000Z',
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
      startTime: '2026-12-10T00:00:01.000Z',
    });
    attempts.recordFlagIntent({
      commonDir,
      item,
      token: attemptId,
      flagIntent: { item, runDir: priorAttemptDir },
    });

    const nodeOptions = [
      process.env.NODE_OPTIONS,
      `--import=${pathToFileURL(homePreload).href}`,
      `--import=${pathToFileURL(preload).href}`,
    ]
      .filter(Boolean)
      .join(' ');
    const env = {
      ...gitEnv(),
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      RUNNER_TEST_HOME: path.join(root, 'home'),
      NODE_OPTIONS: nodeOptions,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
      RUNNER_CLAUDE_SPAWN_MARKER: claudeSpawnMarker,
    };
    const flagEnv = { ...env, CLAUDE_PROJECT_DIR: root };
    const armedFlag = await nativeUnattended('write', {
      env: flagEnv,
      item: foreignItem,
      runDir: priorAttemptDir,
    });
    expect(armedFlag.written).toEqual(armedFlag.paths);
    expect(armedFlag.paths).toHaveLength(1);
    expect(armedFlag.paths[0]).toMatch(new RegExp(`^${path.join(root, 'home')}`));
    expect(armedFlag.state).toMatchObject({ on: true, item: foreignItem, runDir: priorAttemptDir });
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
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
              ...env,
              ...gh.env,
              PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
            },
          },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });
    } finally {
      gh.restore();
    }
    const flagAfterStartup = await nativeUnattended('read', { env: flagEnv });
    await nativeUnattended('clear', { env: flagEnv });

    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(result!.stderr).toMatch(/macOS|win32|unsupported/i);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item, token: attemptId }),
      ]);
      await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }

    expect(result!.code).toBe(0);
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.kind === 'attempt-terminal')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-hold' });
    const remainingRecords = attempts.listRecords({ commonDir });
    expect(remainingRecords).toEqual([expect.objectContaining({ item, token: attemptId })]);
    expect(remainingRecords[0]).not.toHaveProperty('terminal');
    expect(flagAfterStartup.state).toMatchObject({
      on: true,
      item: foreignItem,
      runDir: priorAttemptDir,
    });
    await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const worktrees = (
      await run('git', ['-C', root, 'worktree', 'list', '--porcelain'], { env: gitEnv() })
    ).stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(worktrees).toEqual([`worktree ${await realpath(root)}`]);
  });

  it('holds a confirmed-dead native attempt with no recorded worktree before a runner-owned item dispatches', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-missing-worktree-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const priorAttemptDir = path.join(runDir, 'attempts', 'startup-missing-worktree-id');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-spawned');
    const item = 'RP-619-startup-missing-worktree';
    const attemptId = 'startup-missing-worktree-id';
    const origin = path.join(root, 'origin.git');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- must not dispatch after unknown attempt scope [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner reconciliation fixture'], {
      env: gitEnv(),
    });
    await run(
      'git',
      ['-C', root, 'config', 'user.email', 'runner-reconciliation@example.invalid'],
      {
        env: gitEnv(),
      },
    );
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await mkdir(priorAttemptDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\\n');\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const attempts = await loadAttempts();
    const commonDir = attempts.commonDirOf(root);
    const completedChild = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const checkRunPid = completedChild.pid;
    await new Promise<void>((resolve, reject) => {
      completedChild.once('error', reject);
      completedChild.once('close', () => resolve());
    });
    expect(Number.isInteger(checkRunPid)).toBe(true);
    attempts.acquire({
      commonDir,
      item,
      token: attemptId,
      baseSha: 'base',
      branch: `runner/${item}`,
      worktree: '',
      now: '2026-12-10T00:00:00.000Z',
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
      startTime: '2026-12-10T00:00:01.000Z',
    });
    attempts.recordFlagIntent({
      commonDir,
      item,
      token: attemptId,
      flagIntent: { item, runDir: priorAttemptDir },
    });

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: { code: number; stderr: string };
    try {
      const env = {
        ...gitEnv(),
        ...gh.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
      };
      result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['.claude/scripts/runner/runner.mjs'],
          { cwd: root, env },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });
    } finally {
      gh.restore();
    }

    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(result!.stderr).toMatch(/macOS|win32|unsupported/i);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item, token: attemptId }),
      ]);
      await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(claudeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }

    expect(result!.code).toBe(0);
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.kind === 'attempt-terminal')).toEqual([]);
    expect(events.filter((event) => event.kind === 'item-selection')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-hold' });
    const remainingRecords = attempts.listRecords({ commonDir });
    expect(remainingRecords).toEqual([expect.objectContaining({ item, token: attemptId })]);
    expect(remainingRecords[0]).not.toHaveProperty('terminal');
    await expect(readFile(claudeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('holds an unregistered native attempt before selecting an eligible runner-owned item or creating a new terminal', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-hold-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-spawned');
    const item = '1';
    const attemptId = 'startup-unregistered-id';
    const origin = path.join(root, 'origin.git');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- retain the unregistered attempt [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
    await run('git', ['-C', root, 'config', 'user.name', 'Runner reconciliation fixture'], {
      env: gitEnv(),
    });
    await run(
      'git',
      ['-C', root, 'config', 'user.email', 'runner-reconciliation@example.invalid'],
      {
        env: gitEnv(),
      },
    );
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\\n');\n`,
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
      branch: `runner/${item}`,
      worktree: path.join(root, 'unregistered-worktree'),
      now: '2026-12-10T00:00:00.000Z',
    });

    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: { code: number; stderr: string };
    try {
      const env = {
        ...gitEnv(),
        ...gh.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
      };
      result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['.claude/scripts/runner/runner.mjs'],
          { cwd: root, env },
          (error, _stdout, stderr) =>
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });
    } finally {
      gh.restore();
    }

    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(result!.stderr).toMatch(/macOS|win32|unsupported/i);
      expect(attempts.listRecords({ commonDir })).toEqual([
        expect.objectContaining({ item, token: attemptId }),
      ]);
      await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(claudeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }

    expect(result!.code).toBe(0);
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.kind === 'attempt-terminal')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'reconciliation-hold' });
    const remainingRecords = attempts.listRecords({ commonDir });
    expect(remainingRecords).toEqual([expect.objectContaining({ item, token: attemptId })]);
    expect(remainingRecords[0]).not.toHaveProperty('terminal');
    await expect(readFile(claudeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
