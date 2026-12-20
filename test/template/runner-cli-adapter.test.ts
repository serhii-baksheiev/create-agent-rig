import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-619 — the runner CLI selects through the configured queue adapter, not a
 * convenient PLAN.md fallback. The copied rig has a runner-owned PLAN entry,
 * but its configured github-issues adapter returns no eligible issues. The
 * finite fake Claude is evidence only for the forbidden fallback path.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const run = promisify(execFile);
const roots: string[] = [];
const fakeStream = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\n${JSON.stringify(
  {
    type: 'result',
    subtype: 'success',
    usage: { input_tokens: 1, output_tokens: 1 },
    num_turns: 1,
  },
)}\n`;

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

type Result = { code: number; stdout: string; stderr: string };
const invoke = (cwd: string, env: NodeJS.ProcessEnv): Promise<Result> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs'],
      { cwd, env, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

const fileText = async (file: string) => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const attemptEntries = async (root: string) => {
  try {
    return await readdir(path.join(root, '.git', 'rig-runner', 'attempts'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};

describe('RP-619 — runner CLI respects the configured queue adapter', () => {
  it('ends an empty configured github-issues queue without selecting the runner-owned PLAN entry or spawning Claude', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-adapter-'));
    roots.push(root);
    const runDir = path.join(root, '.claude', 'runs', 'adapter');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-invoked');
    const ghCalls = path.join(root, 'gh-calls.jsonl');
    const origin = path.join(root, 'origin.git');

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- must remain unread by github-issues [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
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
    await run('git', ['-C', root, 'config', 'user.name', 'Runner adapter fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-adapter@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { execFileSync } from 'node:child_process';\nimport { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write(${JSON.stringify(fakeStream)});\nconst plan = readFileSync('PLAN.md', 'utf8').split('\\n');\nconst selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));\nif (selected >= 0) plan.splice(selected, 1);\nwriteFileSync('PLAN.md', plan.join('\\n'));\nwriteFileSync('runner-change.txt', 'completed\\n');\nexecFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\nexecFileSync('git', ['commit', '-m', 'runner adapter fixture']);\nexecFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      `require('node:fs').appendFileSync(process.env.RUNNER_GH_CALLS, JSON.stringify(args) + '\\n');
       if (args[0] === 'issue' && args[1] === 'list') return { stdout: '[]\\n' };
       process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');
       return { exitCode: 1 };`,
    );
    let result: Result;
    try {
      result = await invoke(root, {
        ...process.env,
        ...gh.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
        RUNNER_GH_CALLS: ghCalls,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(claudeMarker)).toBeNull();
      expect(await fileText(path.join(runDir, 'events.jsonl'))).toBeNull();
      expect(await attemptEntries(root)).toEqual([]);
      return;
    }

    expect(result!.code).toBe(0);
    expect(await fileText(claudeMarker)).toBeNull();
    expect(await attemptEntries(root)).toEqual([]);
    const calls = (await readFile(ghCalls, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(['issue', 'list', '--state', 'open']),
        expect.arrayContaining(['issue', 'list', '--state', 'closed']),
      ]),
    );
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; stop?: string });
    expect(events.filter((event) => event.kind === 'attempt-terminal')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'queue-empty' });
  });

  it('applies persisted elevated spacing before creating an attempt for a runner-owned issue', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-adapter-native-scope-'));
    roots.push(root);
    const runDir = path.join(root, '.claude', 'runs', 'native-scope');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-invoked');
    const ghCalls = path.join(root, 'gh-calls.jsonl');
    const origin = path.join(root, 'origin.git');
    const issue = {
      number: 8,
      title: 'spaced elevated runner issue',
      body: 'This issue must wait for a normal item after an elevated completion.',
      state: 'OPEN',
      labels: [{ name: 'runner-owned' }, { name: 'human-review' }],
      url: 'https://example.invalid/issues/8',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      comments: [],
      assignees: [],
    };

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
    await writeFile(
      path.join(root, '.claude', 'hooks', 'dod-checks.json'),
      JSON.stringify(['node -e "process.exit(0)"']),
      'utf8',
    );
    await run('git', ['-C', root, 'config', 'user.name', 'Runner scope fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-scope@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(root, '.claude', 'queue.state.json'),
      JSON.stringify({ lastCompletedTier: 'elevated' }),
      'utf8',
    );
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { execFileSync } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write(${JSON.stringify(fakeStream)});\nwriteFileSync('runner-change.txt', 'completed\\n');\nexecFileSync('git', ['add', 'runner-change.txt']);\nexecFileSync('git', ['commit', '-m', 'runner scope fixture']);\nexecFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      `require('node:fs').appendFileSync(process.env.RUNNER_GH_CALLS, JSON.stringify(args) + '\\n');
       const issue = ${JSON.stringify(issue)};
       if (args[0] === 'issue' && args[1] === 'list') {
         const state = args[args.indexOf('--state') + 1];
         return { stdout: JSON.stringify(state === 'open' ? [issue] : []) + '\\n' };
       }
       if (args[0] === 'issue' && args[1] === 'comment' && args[2] === '8') return {};
       if (args[0] === 'issue' && args[1] === 'view' && args[2] === '8' && args.includes('updatedAt')) {
         return { stdout: JSON.stringify({ updatedAt: issue.updatedAt }) + '\\n' };
       }
       if (args[0] === 'api') {
         process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');
         return { exitCode: 1 };
       }
       process.stderr.write('unexpected gh invocation\\n');
       return { exitCode: 1 };`,
    );
    let result: Result;
    try {
      result = await invoke(root, {
        ...process.env,
        ...gh.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
        RUNNER_GH_CALLS: ghCalls,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      return;
    }

    expect(result!.code, output).toBe(0);
    expect(await fileText(claudeMarker)).toBeNull();
    expect(await attemptEntries(root)).toEqual([]);
    await expect(readdir(path.join(root, '.claude', 'worktrees'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string });
    expect(events.filter((event) => event.kind === 'attempt-terminal')).toEqual([]);
  });

  it('applies a fired auto trigger before selecting an otherwise unrestricted runner-owned issue', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-adapter-trigger-'));
    roots.push(root);
    const runDir = path.join(root, '.claude', 'runs', 'trigger');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-invoked');
    const origin = path.join(root, 'origin.git');
    const issue = {
      number: 12,
      title: 'triggered runner issue',
      body: 'Dispatch is authorized by this run state only.',
      state: 'OPEN',
      labels: [{ name: 'runner-owned' }, { name: 'trigger-auto' }],
      comments: [],
      assignees: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    };

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1, items: { '12': { scope: ['**'] } } }),
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'queue.json'),
      JSON.stringify({ adapter: 'github-issues' }),
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'hooks', 'dod-checks.json'),
      JSON.stringify(['node -e "process.exit(0)"']),
      'utf8',
    );
    await run('git', ['-C', root, 'config', 'user.name', 'Runner trigger fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-trigger@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(runDir, 'state.json'),
      JSON.stringify({ triggersFired: { '12': true } }),
      'utf8',
    );
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { execFileSync } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write(${JSON.stringify(fakeStream)});\nwriteFileSync('runner-change.txt', 'completed\\n');\nexecFileSync('git', ['add', 'runner-change.txt']);\nexecFileSync('git', ['commit', '-m', 'runner trigger fixture']);\nexecFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);
    const gh = await stubCommand(
      'gh',
      `const issue = ${JSON.stringify(issue)};
       if (args[0] === 'issue' && args[1] === 'list') {
         const state = args[args.indexOf('--state') + 1];
         return { stdout: JSON.stringify(state === 'open' ? [issue] : []) + '\\n' };
       }
       if (args[0] === 'issue' && args[1] === 'comment' && args[2] === '12') return {};
       if (args[0] === 'issue' && args[1] === 'view' && args[2] === '12') {
         return { stdout: JSON.stringify({ updatedAt: issue.updatedAt }) + '\\n' };
       }
       if (args[0] === 'api') { process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 }; }
       return { exitCode: 1 };`,
    );
    let result: Result;
    try {
      result = await invoke(root, {
        ...process.env,
        ...gh.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
      });
    } finally {
      gh.restore();
    }

    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      return;
    }
    expect(result!.code).toBe(0);
    expect(await fileText(claudeMarker)).toBe('called');
  });

  it('refuses a scoped plan-md configuration before selecting its runner-owned PLAN item or changing the root', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-adapter-scope-'));
    roots.push(root);
    const runDir = path.join(root, '.claude', 'runs', 'adapter-scope');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-invoked');
    const origin = path.join(root, 'origin.git');
    const plan =
      '## Agent queue\n- scoped plan entry must never dispatch [runner-owned]\n\n## Operator queue\n';

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), plan, 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'queue.json'),
      JSON.stringify({ adapter: 'plan-md', options: { scope: { labels: ['release-x'] } } }),
      'utf8',
    );
    await run('git', ['-C', root, 'config', 'user.name', 'Runner adapter fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-adapter@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { execFileSync } from 'node:child_process';\nimport { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write(${JSON.stringify(fakeStream)});\nconst lines = readFileSync('PLAN.md', 'utf8').split('\\n');\nconst selected = lines.findIndex((line) => /\\[runner-owned\\]/i.test(line));\nif (selected >= 0) lines.splice(selected, 1);\nwriteFileSync('PLAN.md', lines.join('\\n'));\nwriteFileSync('runner-change.txt', 'completed\\n');\nexecFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);\nexecFileSync('git', ['commit', '-m', 'runner scope fixture']);\nexecFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const result = await invoke(root, {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
    });
    const output = `${result.stdout}\n${result.stderr}`;

    if (process.platform !== 'darwin') {
      expect(result.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(claudeMarker)).toBeNull();
      expect(await fileText(path.join(runDir, 'events.jsonl'))).toBeNull();
      expect(await attemptEntries(root)).toEqual([]);
      return;
    }

    expect(result.code).not.toBe(0);
    expect(output).toMatch(/plan-md.*options\.scope|options\.scope.*plan-md/i);
    expect(await fileText(claudeMarker)).toBeNull();
    expect(await fileText(path.join(root, 'PLAN.md'))).toBe(plan);
    expect(await attemptEntries(root)).toEqual([]);
    expect(await fileText(path.join(runDir, 'events.jsonl'))).toBeNull();
    const refs = (
      await run(
        'git',
        ['--git-dir', origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    expect(refs.some((ref) => ref.startsWith('runner/'))).toBe(false);
  });

  it('uses configured GitHub owner, actor, and scope policy before attempting an eligible runner-owned issue', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-adapter-issue-'));
    roots.push(root);
    const runDir = path.join(root, '.claude', 'runs', 'adapter-issue');
    const bin = path.join(root, 'bin');
    const claudeMarker = path.join(root, 'claude-invoked');
    const ghCalls = path.join(root, 'gh-calls.jsonl');
    const origin = path.join(root, 'origin.git');
    const plan =
      '## Agent queue\n- a plan item the GitHub attempt must not close [normal]\n\n## Operator queue\n';
    const issue = {
      number: 7,
      title: 'configured GitHub runner item',
      body: 'Use the configured adapter.',
      state: 'OPEN',
      labels: [
        { name: 'runner-owned' },
        { name: 'owner-create-agent-rig' },
        { name: 'rel-1.8.0' },
        { name: 'trigger-auto' },
      ],
      url: 'https://example.invalid/issues/7',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      comments: [],
      assignees: [{ login: 'runner-account' }],
    };

    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), plan, 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1, items: { '7': { scope: ['**'] } } }),
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'queue.json'),
      JSON.stringify({
        adapter: 'github-issues',
        options: { owner: 'create-agent-rig', scope: { labels: ['rel-1.8.0'] } },
      }),
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'hooks', 'dod-checks.json'),
      JSON.stringify(['node -e "process.exit(0)"']),
      'utf8',
    );
    await run('git', ['-C', root, 'config', 'user.name', 'Runner adapter fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-adapter@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(runDir, 'state.json'),
      JSON.stringify({ triggersFired: { '7': true } }),
      'utf8',
    );
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nimport { execFileSync } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write(${JSON.stringify(fakeStream)});\nwriteFileSync('runner-change.txt', 'completed\\n');\nexecFileSync('git', ['add', 'runner-change.txt']);\nexecFileSync('git', ['commit', '-m', 'runner adapter issue fixture']);\nexecFileSync('git', ['push', 'origin', 'HEAD']);\n`,
      'utf8',
    );
    await chmod(path.join(bin, 'claude'), 0o755);

    const gh = await stubCommand(
      'gh',
      // RP-619 D1: the duplicate-work child gets a minimal env allowlist
      // (PATH, HOME, TMPDIR, LANG, USER) — RUNNER_GH_CALLS never reaches a
      // \`gh\` invoked from inside it. Bake the log path into the generated
      // stub script itself, as a literal, so the stub does not depend on any
      // harness-carried environment variable reaching the process it runs in.
      `require('node:fs').appendFileSync(${JSON.stringify(ghCalls)}, JSON.stringify(args) + '\\n');
       const issue = ${JSON.stringify(issue)};
       if (args[0] === 'issue' && args[1] === 'list') {
         const state = args[args.indexOf('--state') + 1];
         return { stdout: JSON.stringify(state === 'open' ? [issue] : []) + '\\n' };
       }
       if (args[0] === 'issue' && args[1] === 'comment' && args[2] === '7') return {};
       if (args[0] === 'issue' && args[1] === 'view' && args[2] === '7' && args.includes('updatedAt')) {
         return { stdout: JSON.stringify({ updatedAt: issue.updatedAt }) + '\\n' };
       }
       if (args[0] === 'api' && args[1] === 'user') return { stdout: 'runner-account\\n' };
       if (args[0] === 'api') {
         process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');
         return { exitCode: 1 };
       }
       process.stderr.write('unexpected gh invocation\\n');
       return { exitCode: 1 };`,
    );
    let result: Result;
    try {
      result = await invoke(root, {
        ...process.env,
        ...gh.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
      });
    } finally {
      gh.restore();
    }

    const output = `${result!.stdout}\n${result!.stderr}`;
    if (process.platform !== 'darwin') {
      expect(result!.code).not.toBe(0);
      expect(output).toMatch(/macOS|win32|unsupported/i);
      expect(await fileText(claudeMarker)).toBeNull();
      expect(await fileText(path.join(runDir, 'events.jsonl'))).toBeNull();
      expect(await attemptEntries(root)).toEqual([]);
      return;
    }

    expect(result!.code).toBe(0);
    expect(await fileText(claudeMarker)).toBe('called');
    const calls = ((await fileText(ghCalls)) ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    const commentCalls = calls.filter((args) => args[0] === 'issue' && args[1] === 'comment');
    expect(commentCalls).toEqual([
      ['issue', 'comment', '7', '--body', 'acquired'],
      ['issue', 'comment', '7', '--body', 'terminal: completed'],
    ]);
    expect(
      calls.filter((args) => args[0] === 'issue' && ['edit', 'close'].includes(args[1] ?? '')),
    ).toEqual([]);

    const refs = (
      await run(
        'git',
        ['--git-dir', origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
        { env: gitEnv() },
      )
    ).stdout
      .split('\n')
      .filter(Boolean);
    const runnerBranch = refs.find((ref) => ref.startsWith('runner/7-'));
    expect(runnerBranch).toBeDefined();
    expect(
      (
        await run('git', ['--git-dir', origin, 'show', `${runnerBranch}:PLAN.md`], {
          env: gitEnv(),
        })
      ).stdout,
    ).toBe(plan);

    const baseSha = (
      await run('git', ['-C', root, 'rev-parse', 'HEAD'], { env: gitEnv() })
    ).stdout.trim();
    expect(await attemptEntries(root)).toEqual(['7.json']);
    const completedAttempt = JSON.parse(
      await readFile(path.join(root, '.git', 'rig-runner', 'attempts', '7.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(typeof completedAttempt.token).toBe('string');
    const token = completedAttempt.token as string;
    expect(completedAttempt.item).toBe('7');
    expect(completedAttempt.baseSha).toBe(baseSha);
    expect(completedAttempt.branch).toBe(runnerBranch);
    expect(typeof completedAttempt.worktree).toBe('string');
    const expectedWorktree = path.join(
      root,
      '.claude',
      'worktrees',
      `runner-7-${token.slice(0, 8)}`,
    );
    expect(await realpath(completedAttempt.worktree as string)).toBe(
      await realpath(expectedWorktree),
    );

    expect(completedAttempt.effectStarted).toBeTypeOf('object');
    expect(completedAttempt.effectStarted).not.toBeNull();
    const effectStarted = completedAttempt.effectStarted as Record<string, unknown>;
    expect(effectStarted.token).toBe(token);
    expect(effectStarted.harness).toBe('claude');
    expect(effectStarted.permissionMode).toBe('auto');
    expect(effectStarted.argvDigest).toBeTypeOf('string');
    expect(effectStarted.maxTurns).toBe(1);

    expect(completedAttempt.registration).toBeTypeOf('object');
    expect(completedAttempt.registration).not.toBeNull();
    const registration = completedAttempt.registration as Record<string, unknown>;
    expect(registration.checkRunPid).toBeTypeOf('number');
    expect(registration.checkRunPid as number).toBeGreaterThan(0);
    expect(registration.startTime).toBeTypeOf('string');

    expect(completedAttempt.flagIntent).toBeTypeOf('object');
    expect(completedAttempt.flagIntent).not.toBeNull();
    const flagIntent = completedAttempt.flagIntent as Record<string, unknown>;
    expect(flagIntent.item).toBe('7');
    expect(typeof flagIntent.runDir).toBe('string');
    expect(await realpath(flagIntent.runDir as string)).toBe(
      await realpath(path.join(runDir, 'attempts', token)),
    );

    expect(completedAttempt.terminal).toBeTypeOf('object');
    expect(completedAttempt.terminal).not.toBeNull();
    const terminal = completedAttempt.terminal as Record<string, unknown>;
    expect(terminal.outcome).toBeTypeOf('object');
    expect(terminal.outcome).not.toBeNull();
    expect((terminal.outcome as Record<string, unknown>).outcome).toBe('completed');
    expect(completedAttempt.terminalJournaled).toBe(true);

    const events = (await readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; data?: Record<string, unknown> });
    expect(events.filter((event) => event.kind === 'attempt-terminal')).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ item: '7', outcome: 'completed' }),
      }),
    ]);
  });
});
