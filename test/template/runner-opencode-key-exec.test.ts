import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-683 — `opencode-dispatch.mjs exec` reads `config.opencodeKeyFile` under
 * the same rules `readClaudeToken` already enforces (regular file, owner-only
 * mode, a size bound, exactly one non-empty line), before any `opencode`
 * call; and holds `opencode-key-in-stream` if the configured value ever
 * appears in the live session stream.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');

const onlyOnDarwinArm64 = (): { ok: boolean; reason: string } => ({
  ok: process.platform === 'darwin' && process.arch === 'arm64',
  reason:
    "Decision 8 pins the OpenCode executor to macOS on Apple silicon, and the exec CLI's own host check holds everywhere else before reaching the behaviour pinned here",
});

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const git = (args: string[], cwd: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: gitEnv(), stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} exited ${String(code)}`)),
    );
  });

const sha256Hex = async (file: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

const PLUGIN_REL_PATH = '.opencode/plugins/rig-guard/index.js';

// RP-683 — the real `opencode auth list --standalone` answer once
// `OPENCODE_API_KEY` is configured, measured byte-for-byte from the real
// 2.5.1 client: two spaces after "OpenCode Go", five after "OpenCode",
// twelve before "environment" either way — built from parts rather than
// typed as one literal, so the padding counts stay legible.
const sp = (n: number) => ' '.repeat(n);
const MEASURED_KEY_AUTH_STDOUT =
  `OpenCode Go${sp(2)}OPENCODE_API_KEY${sp(12)}environment\n` +
  `OpenCode${sp(5)}OPENCODE_API_KEY${sp(12)}environment\n`;

// A minimal fake `opencode` binary: enough of the before-start handshake to
// start a session, and the two behaviours this file needs from `run` —
// accept cleanly, or leak OPENCODE_API_KEY into its own stdout stream.
const fakeOpencodeScript = (leakKeyInStream: boolean): string =>
  [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    '',
    'const args = process.argv.slice(2);',
    "const runDir = process.env.RIG_OPENCODE_ATTEMPT_DIR ?? '';",
    'let info = {};',
    'try {',
    "  info = JSON.parse(readFileSync(path.join(path.dirname(path.dirname(process.argv[1])), 'attempt', '.fixture-info.json'), 'utf8'));",
    '} catch {}',
    "const joined = args.join(' ');",
    'if (info.callLogFile) appendFileSync(info.callLogFile, `${joined}\\n`);',
    "if (runDir && args[0] !== 'run') {",
    '  appendFileSync(',
    "    path.join(runDir, 'opencode-guard.jsonl'),",
    '    `${JSON.stringify({ kind: "load", pluginFile: info.pluginFile, digest: info.pluginDigest, cwd: process.cwd(), pid: process.pid })}\\n`,',
    '  );',
    '}',
    "if (joined === '--version --standalone') { process.stdout.write('opencode v2.5.1\\n'); process.exit(0); }",
    "const hasKey = typeof process.env.OPENCODE_API_KEY === 'string' && process.env.OPENCODE_API_KEY !== '';",
    "if (joined === 'auth list --standalone') {",
    '  process.stdout.write(',
    '    hasKey',
    `      ? ${JSON.stringify(MEASURED_KEY_AUTH_STDOUT)}`,
    "      : 'No authenticated integrations\\n',",
    '  );',
    '  process.exit(0);',
    '}',
    "if (joined === 'models --standalone') {",
    "  process.stdout.write(hasKey ? 'opencode/test-model\\nopencode-go/test-model\\n' : 'opencode/test-model\\n');",
    '  process.exit(0);',
    '}',
    "if (joined === 'debug config --standalone') {",
    '  const entries = [',
    "    { type: 'directory', path: `${process.env.XDG_CONFIG_HOME}/opencode` },",
    "    { type: 'directory', path: `${info.checkoutDir}/.opencode` },",
    "    { type: 'directory', path: `${process.cwd()}/.opencode` },",
    '  ];',
    '  process.stdout.write(`${JSON.stringify(entries)}\\n`);',
    '  process.exit(0);',
    '}',
    "if (args[0] === 'run') {",
    '  appendFileSync(',
    "    path.join(runDir, 'opencode-guard.jsonl'),",
    '    `${JSON.stringify({ kind: "load", pluginFile: info.pluginFile, digest: info.pluginDigest, cwd: process.cwd(), pid: process.pid })}\\n`,',
    '  );',
    leakKeyInStream
      ? "  process.stdout.write(`${JSON.stringify({ type: 'probe', note: `leaked:${process.env.OPENCODE_API_KEY ?? ''}` })}\\n`);"
      : '',
    "  process.stdout.write(`${JSON.stringify({ type: 'probe', note: 'clean' })}\\n`);",
    '  process.exit(0);',
    '}',
    '',
  ].join('\n');

type KeyFixtureOptions = {
  opencodeKeyFile?: string;
  leakKeyInStream?: boolean;
};

const buildKeyFixture = async ({ opencodeKeyFile, leakKeyInStream = false }: KeyFixtureOptions) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-exec-'));
  roots.push(root);

  const checkoutDir = path.join(root, 'checkout');
  await mkdir(checkoutDir, { recursive: true });
  await cp(path.join(universal, '.claude'), path.join(checkoutDir, '.claude'), { recursive: true });
  await cp(path.join(universal, '.opencode'), path.join(checkoutDir, '.opencode'), {
    recursive: true,
  });
  const pluginFile = path.join(checkoutDir, PLUGIN_REL_PATH);
  const pluginDigest = await sha256Hex(pluginFile);
  await writeFile(
    path.join(checkoutDir, '.claude', '.rig-manifest.json'),
    JSON.stringify({ files: { [PLUGIN_REL_PATH]: pluginDigest } }),
    'utf8',
  );

  await git(['init', '-q', checkoutDir], checkoutDir);
  await git(['config', 'user.name', 'Opencode Key Fixture'], checkoutDir);
  await git(['config', 'user.email', 'opencode-key-fixture@example.invalid'], checkoutDir);
  await git(['add', '-A'], checkoutDir);
  await git(['commit', '-qm', 'baseline'], checkoutDir);

  const worktreeDir = path.join(root, 'worktree');
  await git(['worktree', 'add', '-q', '-b', 'attempt-branch', worktreeDir, 'HEAD'], checkoutDir);

  const attemptDir = path.join(root, 'attempt');
  await mkdir(attemptDir, { recursive: true });
  const promptFile = path.join(attemptDir, 'prompt.txt');
  await writeFile(promptFile, 'do the queued task', { encoding: 'utf8', mode: 0o600 });

  const callLogFile = path.join(attemptDir, 'opencode-call-log.jsonl');
  const fixtureInfo = { checkoutDir, pluginFile, pluginDigest, callLogFile };
  await writeFile(path.join(attemptDir, '.fixture-info.json'), JSON.stringify(fixtureInfo), 'utf8');

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const fakeBinPath = path.join(bin, 'opencode');
  await writeFile(fakeBinPath, fakeOpencodeScript(leakKeyInStream), 'utf8');
  await chmod(fakeBinPath, 0o755);

  const configPath = path.join(root, 'runner.json');
  await writeFile(
    configPath,
    JSON.stringify({
      permissionMode: 'auto',
      maxTurns: 5,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
      timeoutS: 600,
      ...(opencodeKeyFile ? { opencodeKeyFile } : {}),
    }),
    'utf8',
  );

  const scratchHome = path.join(root, 'scratch-home');
  await mkdir(scratchHome, { recursive: true });

  return {
    root,
    checkoutDir,
    worktreeDir,
    attemptDir,
    configPath,
    promptFile,
    callLogFile,
    dispatchScript: path.join(checkoutDir, '.claude', 'scripts', 'runner', 'opencode-dispatch.mjs'),
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: scratchHome,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      USER: process.env.USER ?? 'runner',
    },
  };
};

type Run = { code: number; stdout: string; stderr: string };
const invokeExec = (fx: Awaited<ReturnType<typeof buildKeyFixture>>): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        fx.dispatchScript,
        'exec',
        '--attempt-dir',
        fx.attemptDir,
        '--config',
        fx.configPath,
        '--prompt-file',
        fx.promptFile,
      ],
      { cwd: fx.worktreeDir, env: fx.env, maxBuffer: 256 * 1024, timeout: 20_000 },
      (error, stdout, stderr) => {
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      },
    );
  });

const NOT_WRITTEN = Symbol('not-written');
const readIfWritten = async (file: string): Promise<string | typeof NOT_WRITTEN> => {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return NOT_WRITTEN;
  }
};

describe('RP-683 — opencode-dispatch.mjs exec reads opencodeKeyFile under the claudeTokenFile rules, before any opencode call', () => {
  it('a symlinked key file holds opencode-key-file-invalid, and the fake opencode binary is never invoked at all', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-'));
    roots.push(keyRoot);
    const keyValue = ['fixture', 'opencode', 'key', 'value'].join('-');
    const realKeyFile = path.join(keyRoot, 'opencode-key-real');
    const linkedKeyFile = path.join(keyRoot, 'opencode-key-link');
    await writeFile(realKeyFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    await symlink(realKeyFile, linkedKeyFile);
    const fx = await buildKeyFixture({ opencodeKeyFile: linkedKeyFile });

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-key-file-invalid');
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);
  });

  it('a group-readable key file holds opencode-key-file-invalid, and the fake opencode binary is never invoked at all', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-'));
    roots.push(keyRoot);
    const keyValue = ['fixture', 'opencode', 'key', 'value'].join('-');
    const groupReadableFile = path.join(keyRoot, 'opencode-key');
    await writeFile(groupReadableFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    await chmod(groupReadableFile, 0o640);
    const fx = await buildKeyFixture({ opencodeKeyFile: groupReadableFile });

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-key-file-invalid');
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
  });

  it('a zero-byte or multi-line key file holds opencode-key-file-invalid, and the fake opencode binary is never invoked at all', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-'));
    roots.push(keyRoot);
    const emptyFile = path.join(keyRoot, 'opencode-key-empty');
    await writeFile(emptyFile, '', { encoding: 'utf8', mode: 0o600 });
    const emptyFx = await buildKeyFixture({ opencodeKeyFile: emptyFile });
    const emptyResult = await invokeExec(emptyFx);
    expect.soft(emptyResult.code).toBe(3);
    expect.soft(emptyResult.stderr).toContain('opencode-key-file-invalid');
    expect.soft(await readIfWritten(emptyFx.callLogFile)).toBe(NOT_WRITTEN);

    const multiLineFile = path.join(keyRoot, 'opencode-key-multiline');
    const line1 = ['fixture', 'opencode', 'key', 'one'].join('-');
    const line2 = ['fixture', 'opencode', 'key', 'two'].join('-');
    await writeFile(multiLineFile, `${line1}\n${line2}\n`, { encoding: 'utf8', mode: 0o600 });
    const multiLineFx = await buildKeyFixture({ opencodeKeyFile: multiLineFile });
    const multiLineResult = await invokeExec(multiLineFx);
    expect.soft(multiLineResult.code).toBe(3);
    expect.soft(multiLineResult.stderr).toContain('opencode-key-file-invalid');
    expect.soft(await readIfWritten(multiLineFx.callLogFile)).toBe(NOT_WRITTEN);
  });

  it('a key file well past a reasonable size bound holds opencode-key-file-invalid, and the fake opencode binary is never invoked at all', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-'));
    roots.push(keyRoot);
    const oversizedFile = path.join(keyRoot, 'opencode-key-oversized');
    await writeFile(oversizedFile, 'x'.repeat(256 * 1024), { encoding: 'utf8', mode: 0o600 });
    const fx = await buildKeyFixture({ opencodeKeyFile: oversizedFile });

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-key-file-invalid');
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
  });

  it('control: a valid key file (regular, mode 0600, one non-empty line) lets the attempt reach the fake opencode binary', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-'));
    roots.push(keyRoot);
    const keyValue = ['fixture', 'opencode', 'key', 'value'].join('-');
    const validKeyFile = path.join(keyRoot, 'opencode-key-valid');
    await writeFile(validKeyFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    const fx = await buildKeyFixture({ opencodeKeyFile: validKeyFile });

    const result = await invokeExec(fx);

    expect(result.code, result.stderr).toBe(0);
    expect(await readIfWritten(fx.callLogFile)).not.toBe(NOT_WRITTEN);
  });
});

describe('RP-683 — opencode-dispatch.mjs exec holds opencode-key-in-stream when the configured key value appears in the live session stream', () => {
  it('a fake opencode run that echoes OPENCODE_API_KEY into its own stdout holds, and no attempt-dir file carries the value', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-'));
    roots.push(keyRoot);
    const keyValue = ['fixture', 'opencode', 'key', 'leak', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    const fx = await buildKeyFixture({ opencodeKeyFile: keyFile, leakKeyInStream: true });

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-key-in-stream');
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);

    const entries = await readdir(fx.attemptDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const text = await readFile(path.join(fx.attemptDir, entry.name), 'utf8').catch(() => '');
      expect(text.includes(keyValue), entry.name).toBe(false);
    }
  });
});
