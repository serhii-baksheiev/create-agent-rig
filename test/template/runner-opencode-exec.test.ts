import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-680, Decision 8 (`docs/decisions/runner-layer.md`) — `opencode-dispatch.mjs`
 * has no CLI `exec` entry yet (only the injectable `runOpencodeExec`), so every
 * invocation below currently loads the module, does nothing, and exits 0 with
 * empty output. Decided contract pinned here: the SAME argv shape as
 * `claude-dispatch.mjs exec` (`--attempt-dir`, `--config`, `--prompt-file`, no
 * `--token-stdin` — OpenCode reads no credential), exit 0 with a trusted
 * `session-digest.json` on success, exit 3 with the Decision 8 reason string
 * on stderr on a hold (mirroring the Claude entry's 0/2/3 convention), never
 * invoking the real `opencode` binary.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');

const onlyOnDarwinArm64 = (): { ok: boolean; reason: string } => ({
  ok: process.platform === 'darwin' && process.arch === 'arm64',
  reason:
    "Decision 8 pins the OpenCode executor to macOS on Apple silicon, and the exec CLI's own " +
    'host check reads the real process.platform/process.arch with no injected port — every ' +
    'scenario below, including the clean-attempt success case, would hold on that check alone ' +
    'anywhere else, never reaching the behaviour each test means to pin',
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

type Run = { code: number; stdout: string; stderr: string };
const NOT_WRITTEN = Symbol('not-written');
const readIfWritten = async (file: string): Promise<string | typeof NOT_WRITTEN> => {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return NOT_WRITTEN;
  }
};
const expectMissingMessage = (file: string, what: string) =>
  `expected ${what} at ${file} — the opencode-dispatch.mjs "exec" CLI entry does not exist yet`;

// The fake `opencode` binary: every subcommand Decision 8's before-start
// checks and the final `run` invocation use, driven by `.fixture-info.json`
// (read via RIG_RUN_DIR, the one session-env name every invocation carries)
// rather than any extra, non-closed-list environment variable.
const FAKE_OPENCODE = [
  '#!/usr/bin/env node',
  "import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';",
  "import path from 'node:path';",
  '',
  'const args = process.argv.slice(2);',
  "const runDir = process.env.RIG_RUN_DIR ?? '';",
  'let info = {};',
  'try {',
  "  info = JSON.parse(readFileSync(path.join(runDir, '.fixture-info.json'), 'utf8'));",
  '} catch {',
  '  // left empty — every branch below falls back to a safe default',
  '}',
  "const joined = args.join(' ');",
  '',
  "if (joined === '--version --standalone') {",
  "  process.stdout.write(`${info.version ?? '2.5.1'}\\n`);",
  '  process.exit(0);',
  '}',
  '',
  "if (joined === 'auth list --standalone') {",
  "  process.stdout.write('No authenticated integrations\\n');",
  '  process.exit(0);',
  '}',
  '',
  "if (joined === 'models --standalone') {",
  "  const lines = ['opencode/test-model'];",
  '  if (info.extraModelsLine) lines.push(info.extraModelsLine);',
  "  process.stdout.write(`${lines.join('\\n')}\\n`);",
  '  process.exit(0);',
  '}',
  '',
  "if (joined === 'debug config --standalone') {",
  '  const entries = [',
  "    { type: 'directory', path: `${process.env.XDG_CONFIG_HOME}/opencode` },",
  "    { type: 'directory', path: `${info.checkoutDir}/.opencode` },",
  "    { type: 'directory', path: `${info.worktreeDir}/.opencode` },",
  '  ];',
  "  if (info.extraConfigSource) entries.push({ type: 'directory', path: info.extraConfigSource });",
  '  process.stdout.write(`${JSON.stringify(entries)}\\n`);',
  '  process.exit(0);',
  '}',
  '',
  "if (args[0] === 'run') {",
  "  if (info.runInvokedMarker) writeFileSync(info.runInvokedMarker, 'invoked');",
  '  if (info.envDumpFile) {',
  '    let homeMode = null;',
  '    try { homeMode = statSync(process.env.HOME).mode & 0o777; } catch {}',
  '    writeFileSync(',
  '      info.envDumpFile,',
  '      JSON.stringify({',
  // macOS Node adds __CF_USER_TEXT_ENCODING to its own process.env on
  // start regardless of what the parent passed (verified with
  // `node -e "spawn(process.execPath, ..., {env:{PATH:...}})"`) — dropped
  // here so the closed-session-env assertion reflects what the dispatcher
  // actually passed, not what this fake child's own Node runtime adds.
  "        names: Object.keys(process.env).filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort(),",
  '        cwd: process.cwd(),',
  '        HOME: process.env.HOME ?? null,',
  '        homeMode,',
  "        model: args[args.indexOf('--model') + 1] ?? null,",
  '      }),',
  '    );',
  '  }',
  '  if (info.writeLoadRecord) {',
  '    const record = {',
  "      kind: 'load',",
  '      pluginFile: info.pluginFile,',
  '      digest: info.pluginDigest,',
  '      cwd: process.cwd(),',
  '      pid: process.pid,',
  '    };',
  "    appendFileSync(path.join(runDir, 'opencode-guard.jsonl'), `${JSON.stringify(record)}\\n`);",
  "    process.stdout.write(`${JSON.stringify({ type: 'probe', note: 'clean' })}\\n`);",
  '    process.exit(0);',
  '  }',
  '  // No load record at all: print one line (so the dispatcher ends the',
  '  // session immediately rather than waiting out its acceptance timeout)',
  '  // and then hang — the dispatcher is expected to kill this child itself.',
  "  process.stdout.write(`${JSON.stringify({ type: 'probe', note: 'no-load-record' })}\\n`);",
  '  setInterval(() => {}, 1000);',
  '}',
  '',
].join('\n');

type Scenario =
  | 'clean'
  | 'bad-version'
  | 'mutated-checkout-plugin'
  | 'worktree-guard-drift'
  | 'no-load-record'
  | 'extra-config-source'
  | 'extra-provider-model';

const PLUGIN_REL_PATH = '.opencode/plugins/rig-guard/index.js';
const GUARD_SCRIPT_REL_PATH = '.claude/hooks/guard-bash.mjs';

const buildFixture = async (scenario: Scenario) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-exec-'));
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
  await git(['config', 'user.name', 'Opencode Exec Fixture'], checkoutDir);
  await git(['config', 'user.email', 'opencode-exec-fixture@example.invalid'], checkoutDir);
  await git(['add', '-A'], checkoutDir);
  await git(['commit', '-qm', 'baseline'], checkoutDir);

  const worktreeDir = path.join(root, 'worktree');
  await git(['worktree', 'add', '-q', '-b', 'attempt-branch', worktreeDir, 'HEAD'], checkoutDir);

  if (scenario === 'mutated-checkout-plugin') {
    // One byte flipped in the CHECKOUT's plugin file, after the manifest
    // above was already written from its original content.
    const bytes = await readFile(pluginFile);
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    await writeFile(pluginFile, bytes);
  }

  if (scenario === 'worktree-guard-drift') {
    const worktreeGuard = path.join(worktreeDir, GUARD_SCRIPT_REL_PATH);
    const original = await readFile(worktreeGuard, 'utf8');
    await writeFile(worktreeGuard, `${original}\n// test-mutated-in-worktree-only\n`, 'utf8');
  }

  const attemptDir = path.join(root, 'attempt');
  await mkdir(attemptDir, { recursive: true });
  const promptFile = path.join(attemptDir, 'prompt.txt');
  await writeFile(promptFile, 'do the queued task', { encoding: 'utf8', mode: 0o600 });

  const runInvokedMarker = path.join(root, 'opencode-run-invoked');
  const envDumpFile = path.join(root, 'opencode-run-env-dump.json');

  const fixtureInfo = {
    checkoutDir,
    worktreeDir,
    runInvokedMarker,
    envDumpFile,
    pluginFile,
    pluginDigest,
    version: scenario === 'bad-version' ? '1.0.0' : '2.5.1',
    extraModelsLine: scenario === 'extra-provider-model' ? 'anthropic-other/some-model' : null,
    extraConfigSource:
      scenario === 'extra-config-source' ? path.join(root, 'unexpected-extra-config-dir') : null,
    writeLoadRecord: scenario !== 'no-load-record',
  };
  await writeFile(path.join(attemptDir, '.fixture-info.json'), JSON.stringify(fixtureInfo), 'utf8');

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const fakeBinPath = path.join(bin, 'opencode');
  await writeFile(fakeBinPath, FAKE_OPENCODE, 'utf8');
  await chmod(fakeBinPath, 0o755);

  const configPath = path.join(root, 'runner.json');
  await writeFile(
    configPath,
    JSON.stringify({
      permissionMode: 'auto',
      maxTurns: 5,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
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
    runInvokedMarker,
    envDumpFile,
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

const invokeExec = (fx: Awaited<ReturnType<typeof buildFixture>>): Promise<Run> =>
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

// Literal, independent of the production module's own export (which this
// file never imports) — Decision 8's closed, eleven-name session
// environment, spelled out here so a mutation of the production list alone
// cannot make this test agree with it by construction.
const OPENCODE_SESSION_ENV_NAMES_FOR_ASSERTION = [
  'PATH',
  'TMPDIR',
  'LANG',
  'USER',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'RIG_RUN_DIR',
  'GIT_CONFIG_GLOBAL',
];

describe('RP-680 — opencode-dispatch.mjs "exec" CLI entry (Decision 8)', () => {
  it('a clean attempt exits 0, writes a trusted digest, and invokes the fake opencode run once with the closed session environment', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');

    const result = await invokeExec(fx);

    const envDumpText = await readIfWritten(fx.envDumpFile);
    if (envDumpText === NOT_WRITTEN) {
      throw new Error(
        expectMissingMessage(fx.envDumpFile, 'the fake opencode run invocation record'),
      );
    }
    const envDump = JSON.parse(envDumpText) as {
      names: string[];
      cwd: string;
      HOME: string | null;
    };
    expect(envDump.names).toEqual([...OPENCODE_SESSION_ENV_NAMES_FOR_ASSERTION].sort());
    const [actualCwd, expectedCwd] = await Promise.all([
      realpath(envDump.cwd),
      realpath(fx.worktreeDir),
    ]);
    expect(actualCwd).toBe(expectedCwd);
    expect(envDump.HOME).not.toBeNull();
    expect((envDump.HOME as string).startsWith(fx.checkoutDir)).toBe(false);

    const digestText = await readIfWritten(path.join(fx.attemptDir, 'session-digest.json'));
    if (digestText === NOT_WRITTEN) {
      throw new Error(
        expectMissingMessage(path.join(fx.attemptDir, 'session-digest.json'), 'the session digest'),
      );
    }
    const digest = JSON.parse(digestText) as { init: { trusted: boolean } };
    expect(digest.init.trusted).toBe(true);

    expect(result.code).toBe(0);
  });

  it('a client version other than 2.5.1 holds with the version reason, and the fake opencode run is never invoked', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('bad-version');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-version-unexpected');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('one byte changed in the checkout plugin file after the manifest was written holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('mutated-checkout-plugin');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a guard script differing between checkout and worktree holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-guard-drift');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('the fake run writing no load record ends the session and the attempt holds', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('no-load-record');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-load-record-count-invalid');
    expect(await readIfWritten(fx.runInvokedMarker)).not.toBe(NOT_WRITTEN);
  });

  it('debug config reporting an extra source holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('extra-config-source');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-config-sources-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a model line under a provider other than opencode holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('extra-provider-model');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-models-unverified');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

// the checkout/worktree guarded-path comparison is hardcoded to
// three paths (OPENCODE_CLI_GUARDED_PATHS) rather than derived from what
// `.claude/settings.json` actually wires for the tool matchers the plugin
// maps (Bash/Write/Edit) plus the modules those guard scripts import — the
// same derivation `opencode-guard.mjs`'s own `loadChain` already performs
// for its own dispatch. Independent oracle: each test below names the
// mutated file literally, as a fixture choice, and never reads
// OPENCODE_CLI_GUARDED_PATHS or any other production list to decide what to
// mutate.
describe('RP-680 — the checkout/worktree guarded-path comparison covers every guard settings.json wires, and what those guards import', () => {
  it('an extra hook wired in settings.json for Write holds when only the worktree copy of its script changes', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');

    const settingsRelPath = path.join('.claude', 'settings.json');
    const settings = JSON.parse(await readFile(path.join(fx.checkoutDir, settingsRelPath), 'utf8'));
    settings.hooks.PreToolUse.push({
      matcher: 'Write|Edit|MultiEdit|NotebookEdit|apply_patch',
      hooks: [
        {
          type: 'command',
          command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-extra-guard.mjs"',
        },
      ],
    });
    const settingsJson = JSON.stringify(settings, null, 2);
    // settings.json itself is already one of the compared guarded paths —
    // both copies start IDENTICAL (including this added wiring), so this
    // edit alone never trips the drift check; only the later worktree-only
    // mutation below is meant to.
    await writeFile(path.join(fx.checkoutDir, settingsRelPath), settingsJson, 'utf8');
    await writeFile(path.join(fx.worktreeDir, settingsRelPath), settingsJson, 'utf8');

    const extraGuardRelPath = path.join('.claude', 'hooks', 'fixture-extra-guard.mjs');
    const extraGuardContent = '// fixture-only guard script, never shipped by the template\n';
    await writeFile(path.join(fx.checkoutDir, extraGuardRelPath), extraGuardContent, 'utf8');
    await writeFile(path.join(fx.worktreeDir, extraGuardRelPath), extraGuardContent, 'utf8');

    // Mutate ONLY the worktree's own copy, after both start identical.
    await writeFile(
      path.join(fx.worktreeDir, extraGuardRelPath),
      `${extraGuardContent}// test-mutated-in-worktree-only\n`,
      'utf8',
    );

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a module an already-wired guard script imports (shell-tools.mjs, used by guard-bash.mjs) holds when only the worktree copy changes', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');

    const importedModuleRelPath = path.join('.claude', 'scripts', 'lib', 'shell-tools.mjs');
    const original = await readFile(path.join(fx.worktreeDir, importedModuleRelPath), 'utf8');
    await writeFile(
      path.join(fx.worktreeDir, importedModuleRelPath),
      `${original}\n// test-mutated-in-worktree-only\n`,
      'utf8',
    );

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

// the checkout's own `.opencode/` tree check (`checkCheckoutOpencodeTree`
// over `listFilesUnder(checkoutDir, '.opencode')` and the real
// `.rig-manifest.json`), exercised through the real CLI entry rather than
// the hand-built manifest/actual pair `runner-opencode-tree-snapshot.test.ts`
// already covers at the primitive level.
describe('RP-680 — the checkout .opencode/ tree check covers a stray file and a missing one, through the real CLI entry', () => {
  it('a stray file under the checkout .opencode/ tree, absent from the manifest, holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    await mkdir(path.join(fx.checkoutDir, '.opencode', 'tool'), { recursive: true });
    await writeFile(path.join(fx.checkoutDir, '.opencode', 'tool', 'stray.js'), 'stray', 'utf8');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('the one manifest-named .opencode/ file, missing from the checkout, holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    await rm(path.join(fx.checkoutDir, PLUGIN_REL_PATH));

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});
