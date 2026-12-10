import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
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
const loadAttempts = () => import(attemptsUrl);
const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

describe('RP-619 G16 — native runner CLI startup reconciliation', () => {
  it('reconciles a persisted terminal before an empty queue exit, journals it once, releases it, and never spawns Claude', async () => {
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
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1 }),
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

    const preloadForOptions = preload.replace(/\\\\/g, '/');
    const nodeOptions = [process.env.NODE_OPTIONS, `--import "${preloadForOptions}"`]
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

    if (process.platform === 'win32') {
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
      events.findIndex((event) => event.kind === 'run-end' && event.stop === 'queue-empty'),
    );
    expect(attempts.listRecords({ commonDir })).toEqual([]);
    await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('records a confirmed-dead registered check-run as interrupted before an empty queue exit, releases it, and never spawns Claude', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-reconcile-dead-'));
    roots.push(root);
    const runDir = path.join(root, 'fresh-run');
    const claudeSpawnMarker = path.join(root, 'claude-spawned');
    const preload = path.join(root, 'claude-spawn-observer.mjs');
    const item = 'RP-619-startup-dead';
    const attemptId = 'startup-dead-id';

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nimport { createRequire, syncBuiltinESMExports } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst childProcess = require('node:child_process');\nconst originalSpawn = childProcess.spawn;\nchildProcess.spawn = (command, ...rest) => { if (command === 'claude') appendFileSync(process.env.RUNNER_CLAUDE_SPAWN_MARKER, 'claude\\n'); return originalSpawn(command, ...rest); };\nsyncBuiltinESMExports();\n`,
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
      worktree: path.join(root, 'unused-worktree'),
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

    const preloadForOptions = preload.replace(/\\\\/g, '/');
    const nodeOptions = [process.env.NODE_OPTIONS, `--import "${preloadForOptions}"`]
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

    if (process.platform === 'win32') {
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
    expect(events.findIndex((event) => event === terminalEvents[0])).toBeLessThan(
      events.findIndex((event) => event.kind === 'run-end' && event.stop === 'queue-empty'),
    );
    expect(attempts.listRecords({ commonDir })).toEqual([]);
    await expect(readFile(claudeSpawnMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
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
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1 }),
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

    if (process.platform === 'win32') {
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
