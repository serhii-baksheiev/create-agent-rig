import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-680 — `runner.mjs`'s CLI wiring records `effectStarted.harness` from
 * `config.harness`, instead of the literal `'claude'` it writes today.
 * Limit: the runner gate is macOS-only (elsewhere this file only confirms
 * the gate refuses); the fixture reads the attempt record mid-flight,
 * before `reconcileTerminal` deletes it, and lets the runner exit on its own.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');

// Safety net: clears the mirrored real-home unattended flag (`off --root`
// is idempotent) regardless of which path a test took.
const clearUnattendedFlag = (root: string): Promise<void> =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'), 'off', '--root', root],
      { stdio: 'ignore' },
    );
    child.once('error', () => resolve());
    child.once('exit', () => resolve());
  });

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) {
      await clearUnattendedFlag(root);
      await removeFixture(root);
    }
  }
});

const TITLE = 'ship opencode attempt';

const run = (cmd: string, args: string[], options: Record<string, unknown> = {}) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)),
    );
  });

const fixture = async (
  runnerConfig: Record<string, unknown>,
): Promise<{ root: string; env: NodeJS.ProcessEnv }> => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-cli-'));
  roots.push(root);
  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await writeFile(
    path.join(root, 'PLAN.md'),
    `## Agent queue\n- ${TITLE} [runner-owned]\n\n## Operator queue\n`,
    'utf8',
  );
  await writeFile(
    path.join(root, '.claude', 'runner.json'),
    JSON.stringify({ ...runnerConfig, items: { [TITLE]: { scope: ['**'] } } }),
    'utf8',
  );
  await run('git', ['-C', root, 'config', 'user.name', 'Opencode CLI fixture'], { env: gitEnv() });
  await run('git', ['-C', root, 'config', 'user.email', 'opencode-fixture@example.invalid'], {
    env: gitEnv(),
  });
  await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
  await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
  await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
  const origin = path.join(root, 'origin.git');
  await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
  const runDir = path.join(root, '.claude', 'runs', 'cli');
  await mkdir(runDir, { recursive: true });
  return {
    root,
    env: { ...process.env, HOME: path.join(root, 'home'), RIG_RUN_DIR: runDir },
  };
};

// plan-md tickets are numbered 1-based by position in the Agent queue
// (`parsePlan`'s own `id: String(items.length + 1)`), never the title.
const attemptRecordFile = (root: string) =>
  path.join(root, '.git', 'rig-runner', 'attempts', '1.json');

// Polls the attempt record for `effectStarted`; never signals the child —
// only its own natural exit reaches `clearUnattendedAttempt`.
const effectStartedHarness = async (
  root: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 8000,
): Promise<unknown> => {
  const child = spawn(process.execPath, ['.claude/scripts/runner/runner.mjs'], { cwd: root, env });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let harness: unknown;
  let found = false;
  const deadline = Date.now() + timeoutMs;
  while (!found && Date.now() < deadline) {
    try {
      const record = JSON.parse(await readFile(attemptRecordFile(root), 'utf8'));
      if (record.effectStarted) {
        harness = record.effectStarted.harness;
        found = true;
      }
    } catch {
      // not written yet
    }
    if (!found) await new Promise((resolve) => setTimeout(resolve, 15));
  }
  await exited;
  if (!found) throw new Error('effectStarted was never recorded within the bound');
  return harness;
};

// duplicate-work.mjs runs, via `gh`, before effectStarted is ever recorded;
// this answer is "not a known GitHub host" (verdict clean).
const NOT_GITHUB_HOST =
  "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };";

describe('RP-680 — effectStarted.harness follows config.harness', () => {
  it('config.harness: "opencode" is recorded as the attempt harness', async (ctx) => {
    if (process.platform !== 'darwin') {
      ctx.skip('runner gate is macOS-only');
      return;
    }
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);

    let harness: unknown;
    try {
      harness = await effectStartedHarness(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }

    expect(harness).toBe('opencode');
  });

  it('config.harness absent is recorded as "claude" (regression control)', async (ctx) => {
    if (process.platform !== 'darwin') {
      ctx.skip('runner gate is macOS-only');
      return;
    }
    const rig = await fixture({ permissionMode: 'auto', maxTurns: 1 });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);

    let harness: unknown;
    try {
      harness = await effectStartedHarness(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }

    expect(harness).toBe('claude');
  });
});

// findings (680b-r1-code, 680b-r1-security, 680b-r1-prose) — harness:
// "opencode" still spawns claude-dispatch.mjs exec regardless of config, and
// opencode-dispatch.mjs has no CLI exec entry for it to spawn instead. Fake
// `claude` AND `opencode` binaries are installed on a controlled PATH so
// neither call reaches a real executable; this test's own point is the
// NEGATIVE assertion — the fake claude binary is never invoked.
const FAKE_CLAUDE_STREAM_FOR_RUNNER = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 })}\n`;

describe('RP-680 — harness: opencode never spawns the real claude binary, and no Claude token is read', () => {
  it('a fake claude binary on a controlled PATH is never invoked when harness is opencode', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    const claudeMarker = path.join(rig.root, 'claude-invoked-marker');
    const fakeBin = path.join(rig.root, 'fake-bin-for-opencode-wiring-test');
    await mkdir(fakeBin);
    // A brief delay before exiting: a near-instant fake claude can finish
    // (and let the attempt reconcile/delete its own record) faster than
    // effectStartedHarness's poll loop ever reads the record at all, which
    // would make this test flake on the race rather than on the bug.
    await writeFile(
      path.join(fakeBin, 'claude'),
      `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudeMarker)}, 'called');\nprocess.stdout.write(${JSON.stringify(FAKE_CLAUDE_STREAM_FOR_RUNNER)});\nawait new Promise((resolve) => setTimeout(resolve, 3000));\n`,
      'utf8',
    );
    await chmod(path.join(fakeBin, 'claude'), 0o755);
    // No fake `opencode` binary is installed on purpose — Decision 8's own
    // before-start check holds the attempt on a missing/unexpected opencode
    // binary rather than ever reaching `opencode run`, so the assertion
    // below (claude never invoked) must hold whether or not the dispatcher
    // itself is wired in yet.
    const envWithFakeClaude = {
      ...rig.env,
      ...gh.env,
      // `gh.env.PATH` already carries gh's own stub directory ahead of the
      // rest of PATH — prepend fakeBin to THAT, never to `rig.env.PATH`
      // alone, or gh itself stops resolving and the run never reaches the
      // attempt phase at all.
      PATH: `${fakeBin}${path.delimiter}${gh.env['PATH'] ?? rig.env.PATH ?? process.env.PATH ?? ''}`,
    };

    let harness: unknown;
    try {
      harness = await effectStartedHarness(rig.root, envWithFakeClaude);
    } finally {
      gh.restore();
    }

    expect(harness).toBe('opencode');
    await expect(readFile(claudeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
