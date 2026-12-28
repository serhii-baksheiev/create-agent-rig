import { existsSync } from 'node:fs';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { fifosAvailable, modeBitsDeny, skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-680, Decision 8 (`docs/decisions/runner-layer.md`) — `opencode-dispatch.mjs`'s
 * CLI `exec` entry. Decided contract pinned here: the SAME argv shape as
 * `claude-dispatch.mjs exec` (`--attempt-dir`, `--config`, `--prompt-file`, no
 * `--token-stdin` — OpenCode reads no credential), exit 0 with a trusted
 * `session-digest.json` on success, exit 3 with the Decision 8 reason string
 * on stderr on a hold (mirroring the Claude entry's 0/2/3 convention), never
 * invoking the real `opencode` binary.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const dispatchModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'opencode-dispatch.mjs'),
).href;
const loadDispatchModule = () => import(dispatchModuleUrl);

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

// RP-689 — the last non-empty line of a hold's stderr, independent of the
// production module's own parsing (`runner.mjs`'s `dispatcherReasonFrom`):
// a plain split-and-trim, never an import of that regex.
const lastNonEmptyLine = (text: string): string | null => {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (trimmed !== '') return trimmed;
  }
  return null;
};
const OPENCODE_REASON_PATTERN = /^opencode-[a-z0-9-]+$/;

// The fake `opencode` binary: every subcommand Decision 8's before-start
// checks and the final `run` invocation use, driven by `.fixture-info.json`
// (found beside the fake binary's own bin directory: <root>/attempt)
// rather than any extra, non-closed-list environment variable.
const FAKE_OPENCODE = [
  '#!/usr/bin/env node',
  "import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';",
  "import { execFileSync } from 'node:child_process';",
  "import path from 'node:path';",
  '',
  // Renamed into place, so a waiting reader never sees an empty file.
  'const publish = (file, text) => {',
  '  writeFileSync(`${file}.tmp`, text);',
  '  renameSync(`${file}.tmp`, file);',
  '};',
  'const args = process.argv.slice(2);',
  "const runDir = process.env.RIG_OPENCODE_ATTEMPT_DIR ?? '';",
  'let info = {};',
  'try {',
  "  info = JSON.parse(readFileSync(path.join(path.dirname(path.dirname(process.argv[1])), 'attempt', '.fixture-info.json'), 'utf8'));",
  '} catch {',
  '  // left empty — every branch below falls back to a safe default',
  '}',
  "const joined = args.join(' ');",
  '',
  // Every invocation of this fake binary, logged before anything else —
  // so a test can assert no opencode exec happened at all before a given
  // before-start hold.
  'if (info.callLogFile) {',
  '  appendFileSync(info.callLogFile, `${joined}\\n`);',
  '}',
  '',
  // The real plugin host loads into ANY opencode subcommand, not only
  // `run`, as long as the environment carries RIG_OPENCODE_ATTEMPT_DIR — and
  // it does so before the subcommand's own output is produced. `run` keeps its own
  // write below (guarded by info.writeLoadRecord, so the no-load-record
  // scenario still sees none) — this universal write is for every OTHER
  // subcommand only, so a clean attempt never gets two load records for
  // the one `run` process.
  "if (runDir && args[0] !== 'run') {",
  '  appendFileSync(',
  "    path.join(runDir, 'opencode-guard.jsonl'),",
  '    `${JSON.stringify({',
  "      kind: 'load',",
  '      pluginFile: info.pluginFile,',
  '      digest: info.pluginDigest,',
  '      cwd: process.cwd(),',
  '      pid: process.pid,',
  '    })}\\n`,',
  '  );',
  '}',
  '',
  "if (joined === '--version --standalone') {",
  // Measured: the real 2.5.1 binary prints exactly `opencode v2.5.1\n`
  // (bytes confirmed with `od -c`), never the bare version number.
  "  process.stdout.write(`opencode v${info.version ?? '2.5.1'}\\n`);",
  '  process.exit(0);',
  '}',
  '',
  "if (joined === 'auth list --standalone') {",
  "  process.stdout.write('No authenticated integrations\\n');",
  '  process.exit(0);',
  '}',
  '',
  "if (joined === 'models --standalone') {",
  // RP-689 — signals readiness (its own pid and HOME) by a file, then
  // blocks until a stop file appears, bounded so a test that fails to
  // intervene still unblocks rather than hanging forever.
  '  if (info.modelsBlockReadyFile) {',
  '    publish(',
  '      info.modelsBlockReadyFile,',
  '      JSON.stringify({ pid: process.pid, home: process.env.HOME }),',
  '    );',
  '    const blockUntil = Date.now() + 5000;',
  '    while (Date.now() < blockUntil && !existsSync(info.modelsBlockStopFile)) {}',
  '  }',
  '  if (info.modelsSleepMs) {',
  '    const until = Date.now() + info.modelsSleepMs;',
  '    while (Date.now() < until) {}',
  '  }',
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
  '  if (info.exitImmediately) {',
  '    process.exit(0);',
  '  }',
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
  '        PATH: process.env.PATH, HOME: process.env.HOME ?? null,',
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
  '    if (info.lateFileCheckoutPath) {',
  '      mkdirSync(path.dirname(info.lateFileCheckoutPath), { recursive: true });',
  "      writeFileSync(info.lateFileCheckoutPath, '// written during the session, after the load record');",
  '    }',
  // RP-689 — overwrites an EXISTING checkout file (never a new one), after
  // the load record, so this exercises the post-session DRIFT comparison on
  // an already-guarded-or-not path, never the separate "a file was added
  // under .opencode/" check `lateFileCheckoutPath` above exercises.
  '    if (info.lateMutateFile) {',
  '      mkdirSync(path.dirname(info.lateMutateFile), { recursive: true });',
  "      writeFileSync(info.lateMutateFile, info.lateMutateContent ?? 'mutated-during-session');",
  '    }',
  '    if (info.postSessionFifoDir) {',
  '      mkdirSync(info.postSessionFifoDir, { recursive: true });',
  "      execFileSync('mkfifo', [path.join(info.postSessionFifoDir, 'pipe')]);",
  '    }',
  '    if (info.sleepAfterAcceptanceMs) {',
  "      const acceptancePath = path.join(runDir, 'opencode-guard.accepted');",
  '      const deadline = Date.now() + 10000;',
  '      while (!existsSync(acceptancePath) && Date.now() < deadline) {}',
  '      const sleepUntil = Date.now() + info.sleepAfterAcceptanceMs;',
  '      while (Date.now() < sleepUntil) {}',
  '    }',
  // RP-689 — stays alive, past acceptance, signalling readiness by a file
  // (never a sleep): the dispatcher's own SIGTERM handling is what is
  // under test here, not this fake child's own timing.
  '    if (info.runHangReadyFile) {',
  "      const acceptancePath2 = path.join(runDir, 'opencode-guard.accepted');",
  '      const acceptedDeadline = Date.now() + 10000;',
  '      while (!existsSync(acceptancePath2) && Date.now() < acceptedDeadline) {}',
  '      publish(',
  '        info.runHangReadyFile,',
  '        JSON.stringify({ pid: process.pid, home: process.env.HOME }),',
  '      );',
  '      const hangUntil = Date.now() + 10000;',
  '      while (Date.now() < hangUntil && !existsSync(info.runHangStopFile)) {}',
  '    }',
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
  | 'extra-provider-model'
  | 'slow-after-acceptance'
  | 'epipe-immediate-exit'
  | 'worktree-opencode-extra-file'
  | 'worktree-opencode-plugin-diff'
  | 'no-manifest-clean'
  | 'no-manifest-extra-file'
  | 'checkout-symlink-file'
  | 'checkout-symlink-dir'
  | 'worktree-symlink-file'
  | 'worktree-symlink-dir'
  | 'checkout-top-opencode-symlink'
  | 'worktree-top-opencode-symlink'
  | 'guarded-paths-unresolved'
  | 'late-added-checkout-file'
  | 'timeout-too-short'
  | 'timeout-exhausted-by-slow-before-start'
  | 'checkout-unreadable-nested-dir'
  | 'checkout-fifo'
  | 'corrupted-manifest'
  | 'post-session-checkout-fifo'
  | 'checkout-git-identity-name-missing'
  | 'worktree-probity-declaration-diff'
  | 'worktree-probity-launcher-diff'
  | 'worktree-without-node-modules'
  | 'late-mutated-probity-declaration'
  | 'late-mutated-probity-launcher'
  | 'late-mutated-worktree-declaration'
  | 'late-foreign-worktree-launcher'
  | 'late-installed-worktree-launcher';

const PLUGIN_REL_PATH = '.opencode/plugins/rig-guard/index.js';
const GUARD_SCRIPT_REL_PATH = '.claude/hooks/guard-bash.mjs';
// RP-689 — the Probity declaration `probity-gate.mjs` reads
// (`.rig/integrations.json`) and the launcher it resolves and spawns
// (`node_modules/@nizos/probity/dist/bin.js`, per that hook's own header) —
// neither is a static import of an already-wired guard script, so
// `resolveGuardedPaths`'s transitive-import scan never reaches them on its
// own. Fixture-only stand-ins: content never has to be a real Probity
// declaration or a real launcher binary for the drift check under test here.
const PROBITY_DECLARATION_REL_PATH = '.rig/integrations.json';
const PROBITY_LAUNCHER_REL_PATH = 'node_modules/@nizos/probity/dist/bin.js';
const PROBITY_LAUNCHER_CONTENT = '#!/usr/bin/env node\n// fixture-only Probity launcher stand-in\n';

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
  const writesManifest = !scenario.startsWith('no-manifest');
  if (writesManifest) {
    await writeFile(
      path.join(checkoutDir, '.claude', '.rig-manifest.json'),
      JSON.stringify({ files: { [PLUGIN_REL_PATH]: pluginDigest } }),
      'utf8',
    );
  }
  if (scenario === 'corrupted-manifest') {
    // A manifest that EXISTS but cannot be parsed — never the no-manifest
    // fallback.
    await writeFile(path.join(checkoutDir, '.claude', '.rig-manifest.json'), '{not json', 'utf8');
  }

  if (scenario === 'guarded-paths-unresolved') {
    // An unreadable PreToolUse wiring (not an array) — the same shape
    // `loadChain`/`resolveGuardedPaths` both refuse closed on, read live
    // from this checkout's own settings.json, never a second hard-coded
    // copy of it.
    const settingsPath = path.join(checkoutDir, '.claude', 'settings.json');
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    settings.hooks.PreToolUse = 'not-an-array';
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
  }

  // Present, and identical on both sides once the worktree is created below,
  // for every scenario — only the scenario-specific mutations further down
  // ever make them differ.
  await mkdir(path.join(checkoutDir, '.rig'), { recursive: true });
  await writeFile(
    path.join(checkoutDir, PROBITY_DECLARATION_REL_PATH),
    JSON.stringify({ 'claude-code': { probity: false } }),
    'utf8',
  );
  await mkdir(path.dirname(path.join(checkoutDir, PROBITY_LAUNCHER_REL_PATH)), { recursive: true });
  await writeFile(
    path.join(checkoutDir, PROBITY_LAUNCHER_REL_PATH),
    PROBITY_LAUNCHER_CONTENT,
    'utf8',
  );

  await git(['init', '-q', checkoutDir], checkoutDir);
  await git(['config', 'user.name', 'Opencode Exec Fixture'], checkoutDir);
  await git(['config', 'user.email', 'opencode-exec-fixture@example.invalid'], checkoutDir);
  await git(['add', '-A'], checkoutDir);
  await git(['commit', '-qm', 'baseline'], checkoutDir);

  const worktreeDir = path.join(root, 'worktree');
  await git(['worktree', 'add', '-q', '-b', 'attempt-branch', worktreeDir, 'HEAD'], checkoutDir);

  // RP-689 — unset AFTER the init commit/worktree add above (both still
  // need an identity to run): the checkout's own `user.name`, local to this
  // repo's `.git/config`, is gone by the time `runOpencodeExec` reads it,
  // with no global config in the fixture's own scratch HOME to fall back
  // to — `readCheckoutGitIdentity` reads a status-0, empty-trim result.
  if (scenario === 'checkout-git-identity-name-missing') {
    await git(['config', '--unset', 'user.name'], checkoutDir);
  }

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

  // RP-689 — mutate ONLY the worktree's own copy, after both start
  // byte-identical (committed together above).
  if (scenario === 'worktree-probity-declaration-diff') {
    const worktreeDeclaration = path.join(worktreeDir, PROBITY_DECLARATION_REL_PATH);
    await writeFile(
      worktreeDeclaration,
      JSON.stringify({ 'claude-code': { probity: true } }),
      'utf8',
    );
  }
  if (
    scenario === 'worktree-without-node-modules' ||
    scenario === 'late-foreign-worktree-launcher' ||
    scenario === 'late-installed-worktree-launcher'
  ) {
    await removeFixture(path.join(worktreeDir, 'node_modules'));
  }
  if (scenario === 'worktree-probity-launcher-diff') {
    const worktreeLauncher = path.join(worktreeDir, PROBITY_LAUNCHER_REL_PATH);
    const original = await readFile(worktreeLauncher, 'utf8');
    await writeFile(worktreeLauncher, `${original}// test-mutated-in-worktree-only\n`, 'utf8');
  }

  if (scenario === 'no-manifest-extra-file') {
    await mkdir(path.join(checkoutDir, '.opencode', 'tool'), { recursive: true });
    await writeFile(path.join(checkoutDir, '.opencode', 'tool', 'stray.js'), 'stray', 'utf8');
  }

  // listFilesUnder's own refusal branches, each exercised through the real
  // CLI entry.
  if (scenario === 'checkout-unreadable-nested-dir') {
    const lockedDir = path.join(checkoutDir, '.opencode', 'plugins', 'locked');
    await mkdir(lockedDir, { recursive: true });
    await writeFile(path.join(lockedDir, 'inner.js'), '// never read', 'utf8');
    await chmod(lockedDir, 0o000);
  }
  if (scenario === 'checkout-fifo') {
    const fifoDir = path.join(checkoutDir, '.opencode', 'plugins', 'fifo-holder');
    await mkdir(fifoDir, { recursive: true });
    execFileSync('mkfifo', [path.join(fifoDir, 'pipe')]);
  }

  // Decision 8 ("Before the start") requires the worktree's own `.opencode/`
  // tree to be byte-equal to the checkout's — both scenarios below leave
  // the checkout untouched and mutate only the worktree's own working copy.
  if (scenario === 'worktree-opencode-extra-file') {
    const extraDir = path.join(worktreeDir, '.opencode', 'plugins', 'extra');
    await mkdir(extraDir, { recursive: true });
    await writeFile(path.join(extraDir, 'index.js'), '// worktree-only extra plugin file', 'utf8');
  }

  if (scenario === 'worktree-opencode-plugin-diff') {
    const worktreePlugin = path.join(worktreeDir, PLUGIN_REL_PATH);
    const original = await readFile(worktreePlugin, 'utf8');
    await writeFile(worktreePlugin, `${original}\n// worktree-only plugin mutation\n`, 'utf8');
  }

  if (scenario === 'checkout-symlink-file') {
    await symlink(pluginFile, path.join(checkoutDir, '.opencode', 'plugins', 'symlinked-file.js'));
  }
  if (scenario === 'checkout-symlink-dir') {
    const target = path.join(root, 'symlink-target-dir');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'inner.js'), '// outside the walk', 'utf8');
    await symlink(target, path.join(checkoutDir, '.opencode', 'plugins', 'symlinked-dir'));
  }
  if (scenario === 'worktree-symlink-file') {
    await symlink(
      path.join(worktreeDir, PLUGIN_REL_PATH),
      path.join(worktreeDir, '.opencode', 'plugins', 'symlinked-file.js'),
    );
  }
  if (scenario === 'worktree-symlink-dir') {
    const target = path.join(root, 'symlink-target-dir');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'inner.js'), '// outside the walk', 'utf8');
    await symlink(target, path.join(worktreeDir, '.opencode', 'plugins', 'symlinked-dir'));
  }

  // RP-689 — the TOP-LEVEL `.opencode` directory itself becomes a symlink
  // (never a nested entry under it, already covered above) to a directory
  // moved from its original location, so the byte content reached by
  // following it is identical to what the manifest/worktree comparison
  // already expects — isolating the one thing under test: whether the walk
  // ever notices `.opencode` itself is a symlink, as opposed to a mismatch
  // in what it leads to.
  if (scenario === 'checkout-top-opencode-symlink') {
    const realOpencodeDir = path.join(checkoutDir, '.opencode');
    const movedTarget = path.join(root, 'checkout-opencode-symlink-target');
    await rename(realOpencodeDir, movedTarget);
    await symlink(movedTarget, realOpencodeDir);
  }
  if (scenario === 'worktree-top-opencode-symlink') {
    const realOpencodeDir = path.join(worktreeDir, '.opencode');
    const movedTarget = path.join(root, 'worktree-opencode-symlink-target');
    await rename(realOpencodeDir, movedTarget);
    await symlink(movedTarget, realOpencodeDir);
  }

  const attemptDir = path.join(root, 'attempt');
  await mkdir(attemptDir, { recursive: true });
  const promptFile = path.join(attemptDir, 'prompt.txt');
  // Several MiB for the EPIPE scenario (`epipe-immediate-exit`) — large
  // enough that writing it to the child's stdin pipe, after the child has
  // already exited without ever reading it, overruns the kernel pipe
  // buffer and fails asynchronously.
  const promptContent =
    scenario === 'epipe-immediate-exit' ? 'x'.repeat(8 * 1024 * 1024) : 'do the queued task';
  await writeFile(promptFile, promptContent, { encoding: 'utf8', mode: 0o600 });

  const runInvokedMarker = path.join(root, 'opencode-run-invoked');
  const envDumpFile = path.join(root, 'opencode-run-env-dump.json');
  const callLogFile = path.join(attemptDir, 'opencode-call-log.jsonl');
  const lateFileCheckoutPath =
    scenario === 'late-added-checkout-file'
      ? path.join(checkoutDir, '.opencode', 'plugins', 'late', 'index.js')
      : null;
  const postSessionFifoDir =
    scenario === 'post-session-checkout-fifo'
      ? path.join(checkoutDir, '.opencode', 'plugins', 'post-session-fifo')
      : null;
  const lateMutateFile =
    scenario === 'late-mutated-probity-declaration'
      ? path.join(checkoutDir, PROBITY_DECLARATION_REL_PATH)
      : scenario === 'late-mutated-probity-launcher'
        ? path.join(checkoutDir, PROBITY_LAUNCHER_REL_PATH)
        : scenario === 'late-mutated-worktree-declaration'
          ? path.join(worktreeDir, PROBITY_DECLARATION_REL_PATH)
          : scenario === 'late-foreign-worktree-launcher' ||
              scenario === 'late-installed-worktree-launcher'
            ? path.join(worktreeDir, PROBITY_LAUNCHER_REL_PATH)
            : null;

  const fixtureInfo = {
    checkoutDir,
    worktreeDir,
    runInvokedMarker,
    envDumpFile,
    callLogFile,
    pluginFile,
    pluginDigest,
    version: scenario === 'bad-version' ? '1.0.0' : '2.5.1',
    extraModelsLine: scenario === 'extra-provider-model' ? 'anthropic-other/some-model' : null,
    extraConfigSource:
      scenario === 'extra-config-source' ? path.join(root, 'unexpected-extra-config-dir') : null,
    writeLoadRecord: scenario !== 'no-load-record',
    sleepAfterAcceptanceMs: scenario === 'slow-after-acceptance' ? 600 : null,
    exitImmediately: scenario === 'epipe-immediate-exit',
    lateFileCheckoutPath,
    postSessionFifoDir,
    lateMutateFile,
    lateMutateContent:
      scenario === 'late-installed-worktree-launcher'
        ? PROBITY_LAUNCHER_CONTENT
        : lateMutateFile
          ? '// mutated during the session, after the load record'
          : null,
    modelsSleepMs: scenario === 'timeout-exhausted-by-slow-before-start' ? 2000 : null,
  };
  await writeFile(path.join(attemptDir, '.fixture-info.json'), JSON.stringify(fixtureInfo), 'utf8');

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const fakeBinPath = path.join(bin, 'opencode');
  await writeFile(fakeBinPath, FAKE_OPENCODE, 'utf8');
  await chmod(fakeBinPath, 0o755);

  const configPath = path.join(root, 'runner.json');
  const timeoutS =
    scenario === 'timeout-too-short'
      ? 1
      : scenario === 'timeout-exhausted-by-slow-before-start'
        ? 6
        : 600;
  await writeFile(
    configPath,
    JSON.stringify({
      permissionMode: 'auto',
      maxTurns: 5,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
      // Below the dispatcher's own OPENCODE_SESSION_TIMEOUT_MARGIN_MS
      // (5s) for 'timeout-too-short' and 'timeout-exhausted-by-slow-before-start'
      // — every other scenario keeps the existing 600s default.
      timeoutS,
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

const invokeExec = (
  fx: Awaited<ReturnType<typeof buildFixture>>,
  envOverrides: Record<string, string> = {},
): Promise<Run> =>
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
      {
        cwd: fx.worktreeDir,
        env: { ...fx.env, ...envOverrides },
        maxBuffer: 256 * 1024,
        timeout: 20_000,
      },
      (error, stdout, stderr) => {
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      },
    );
  });

// `/bin/sh`, not `env node`: the stub must be able to run with no real PATH entry.
const writeWorktreeStubOpencode = async (
  fx: Awaited<ReturnType<typeof buildFixture>>,
  binDirName: string,
  markerFile: string,
): Promise<string> => {
  const binDir = path.join(fx.worktreeDir, binDirName);
  await mkdir(binDir, { recursive: true });
  const stubPath = path.join(binDir, 'opencode');
  await writeFile(
    stubPath,
    ['#!/bin/sh', `echo invoked > ${JSON.stringify(markerFile)}`, 'exit 1', ''].join('\n'),
    'utf8',
  );
  await chmod(stubPath, 0o755);
  return binDir;
};

// Literal, independent of the production module's own export (which this
// file never imports) — Decision 8's closed, twelve-name session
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
  'RIG_OPENCODE_ATTEMPT_DIR',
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

  it('RP-603 — an invalid subagent-routing.json beside --config exits 2 before the fake opencode binary is ever invoked', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    await writeFile(
      path.join(path.dirname(fx.configPath), 'subagent-routing.json'),
      '{not json',
      'utf8',
    );

    const result = await invokeExec(fx);

    expect(result.code).toBe(2);
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it("RP-603 — the --model argument for opencode run is the role file's own executor model, with no opencodeModel in runner.json at all", async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    // Replace runner.json with one that declares no harness/opencodeModel —
    // the role file beside it must supply both on its own.
    await writeFile(
      fx.configPath,
      JSON.stringify({ permissionMode: 'auto', maxTurns: 5, timeoutS: 600 }),
      'utf8',
    );
    await writeFile(
      path.join(path.dirname(fx.configPath), 'subagent-routing.json'),
      JSON.stringify({
        schemaVersion: 2,
        roles: { executor: { opencode: { model: 'opencode/test-model' } } },
      }),
      'utf8',
    );

    const result = await invokeExec(fx);

    expect(result.code).toBe(0);
    const callLogLines = (await readFile(fx.callLogFile, 'utf8')).trim().split('\n');
    const runLine = callLogLines.find((line) => line.startsWith('run '));
    expect(runLine).toBeDefined();
    expect(runLine).toContain('--model opencode/test-model');
  });

  const expectUnlistedModelHeld = async (runnerKeys: object, roles: object | null) => {
    const fx = await buildFixture('clean');
    const config = { permissionMode: 'auto', maxTurns: 5, timeoutS: 600, ...runnerKeys };
    await writeFile(fx.configPath, JSON.stringify(config), 'utf8');
    if (roles !== null) {
      const file = path.join(path.dirname(fx.configPath), 'subagent-routing.json');
      await writeFile(file, JSON.stringify({ schemaVersion: 2, roles }), 'utf8');
    }

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-model-not-listed');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  };

  it('a role-file model that opencode does not list holds the dispatch before opencode run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    await expectUnlistedModelHeld({}, { executor: { opencode: { model: 'opencode/unlisted' } } });
  });

  it('a runner.json model that opencode does not list holds the dispatch before opencode run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keys = { harness: 'opencode', opencodeModel: 'opencode/unlisted' };
    await expectUnlistedModelHeld(keys, null);
  });

  it("RP-603 — a different subagent-routing.json inside the attempt's own worktree (the exec call's cwd) changes nothing; only the file beside --config is read", async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    await writeFile(
      fx.configPath,
      JSON.stringify({ permissionMode: 'auto', maxTurns: 5, timeoutS: 600 }),
      'utf8',
    );
    await writeFile(
      path.join(path.dirname(fx.configPath), 'subagent-routing.json'),
      JSON.stringify({
        schemaVersion: 2,
        roles: { executor: { opencode: { model: 'opencode/test-model' } } },
      }),
      'utf8',
    );
    // A conflicting role file placed where the exec call's own cwd is
    // (`fx.worktreeDir` — see `invokeExec` above), naming a different
    // executor model. If this were ever consulted instead of the file
    // beside --config, the run would either hold or spawn with the wrong
    // --model.
    await writeFile(
      path.join(fx.worktreeDir, '.claude', 'subagent-routing.json'),
      JSON.stringify({
        schemaVersion: 2,
        roles: { executor: { opencode: { model: 'opencode/not-the-real-model' } } },
      }),
      'utf8',
    );

    const result = await invokeExec(fx);

    expect(result.code).toBe(0);
    const callLogLines = (await readFile(fx.callLogFile, 'utf8')).trim().split('\n');
    const runLine = callLogLines.find((line) => line.startsWith('run '));
    expect(runLine).toContain('--model opencode/test-model');
    expect(runLine).not.toContain('not-the-real-model');
  });

  it('RP-680 — session-digest.json names the before-start checks that ran, matching the exec call log', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');

    const result = await invokeExec(fx);
    expect(result.code).toBe(0);

    // Independent oracle: the fake binary's own invocation log, never the
    // production module's check list. The four exec-based before-start
    // checks run in this exact order, immediately followed by exactly one
    // `run` invocation for the session itself — proving no extra or
    // reordered exec-based check happened between them.
    const callLogLines = (await readFile(fx.callLogFile, 'utf8')).trim().split('\n');
    expect(callLogLines.slice(0, 4)).toEqual([
      '--version --standalone',
      'auth list --standalone',
      'models --standalone',
      'debug config --standalone',
    ]);
    expect(callLogLines.length).toBe(5);
    expect(callLogLines[4]).toMatch(/^run /);

    const digestText = await readIfWritten(path.join(fx.attemptDir, 'session-digest.json'));
    if (digestText === NOT_WRITTEN) {
      throw new Error(
        expectMissingMessage(path.join(fx.attemptDir, 'session-digest.json'), 'the session digest'),
      );
    }
    const digest = JSON.parse(digestText) as { beforeStartChecks?: string[] };

    // Independent, hardcoded expectation — never imported from production —
    // of every before-start check this attempt ran, in execution order. The
    // last four names are the ones tied, above, to the real call log.
    expect(digest.beforeStartChecks).toEqual([
      'host',
      'system-wide-paths',
      'checkout-opencode-tree',
      'worktree-matches-checkout',
      'session-env-names',
      'opencode-version',
      'opencode-auth',
      'opencode-models',
      'config-sources',
    ]);
  });

  it('a client version other than 2.5.1 holds with the version reason, and the fake opencode run is never invoked', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('bad-version');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-version-unexpected');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  // The plugin host loads in every opencode subcommand that sees RIG_OPENCODE_ATTEMPT_DIR.
  it('the version check alone — the first before-start call — must never write a load record into the attempt directory before run is ever spawned', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('bad-version');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toBe('opencode-version-unexpected\n');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
    expect(await readIfWritten(path.join(fx.attemptDir, 'opencode-guard.jsonl'))).toBe(NOT_WRITTEN);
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

describe('RP-689 — a hold reason with no opencode- prefix still ends its stderr with the prefixed form, through the real CLI entry', () => {
  it('a checkout with no git user.name holds with "opencode-checkout-git-identity-name-missing" as the last stderr line', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('checkout-git-identity-name-missing');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(lastNonEmptyLine(result.stderr)).toBe('opencode-checkout-git-identity-name-missing');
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

// probity-gate.mjs reads both files through plain fs calls, which the import scan cannot see.
describe('RP-689 — the Probity declaration and launcher belong to the guarded set, same as any other guard-read file', () => {
  it('the Probity declaration (.rig/integrations.json) differing between checkout and worktree holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-probity-declaration-diff');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('the Probity launcher (node_modules/@nizos/probity/dist/bin.js) differing between checkout and worktree holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-probity-launcher-diff');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a fresh worktree without node_modules still runs when the checkout has the launcher', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-without-node-modules');

    const result = await invokeExec(fx);

    expect(result.stderr).not.toContain('opencode-worktree-mismatch');
    expect(result.code).toBe(0);
  });

  it.for([
    ['rewrites the declaration', 'late-mutated-worktree-declaration'],
    ['puts another launcher in place', 'late-foreign-worktree-launcher'],
  ] as const)('a session that %s in its own worktree holds', async ([, scenario], ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture(scenario);
    const result = await invokeExec(fx);
    expect(result.stderr).toContain('opencode-guard-files-changed');
    expect(result.code).toBe(3);
    expect(await readIfWritten(fx.runInvokedMarker)).not.toBe(NOT_WRITTEN);
  });

  it('a session that installs the same launcher in its worktree passes', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const result = await invokeExec(await buildFixture('late-installed-worktree-launcher'));
    expect(result.stderr).not.toContain('opencode-guard-files-changed');
    expect(result.code).toBe(0);
  });

  it('names the same two paths probity-gate.mjs joins', async () => {
    const dir = path.join(universal, '.claude');
    const gate = await readFile(path.join(dir, 'hooks/probity-gate.mjs'), 'utf8');
    const dispatch = await readFile(path.join(dir, 'scripts/runner/opencode-dispatch.mjs'), 'utf8');
    const joined = [...gate.matchAll(/path\.join\(root, ('[^)]+')\)/g)].map((match) =>
      match[1]!.replaceAll("'", '').split(', ').join('/'),
    );
    expect(joined.sort()).toEqual([PROBITY_DECLARATION_REL_PATH, PROBITY_LAUNCHER_REL_PATH].sort());
    for (const rel of joined) expect(dispatch).toContain(`'${rel}'`);
  });

  it('the checkout Probity declaration changed during the session (after acceptance) holds, same as any other guarded-path drift', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('late-mutated-probity-declaration');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-guard-files-changed');
    // The run DID start (the mutation happens after the load record is
    // accepted) — this is a post-session drift hold, never a before-start one.
    expect(await readIfWritten(fx.runInvokedMarker)).not.toBe(NOT_WRITTEN);
  });

  it('the checkout Probity launcher changed during the session (after acceptance) holds, same as any other guarded-path drift', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('late-mutated-probity-launcher');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-guard-files-changed');
    expect(await readIfWritten(fx.runInvokedMarker)).not.toBe(NOT_WRITTEN);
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

describe('RP-680 — a session that keeps working well past acceptance still exits 0 through the real CLI entry', () => {
  it('a fake opencode that waits for the acceptance file then keeps running 600ms before exiting 0 still exits 0', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('slow-after-acceptance');

    const result = await invokeExec(fx);

    expect(result.code).toBe(0);
  });
});

describe('RP-680 — the worktree .opencode/ tree is compared with the checkout one, through the real CLI entry', () => {
  it('a worktree-only extra plugin file under .opencode/ holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-opencode-extra-file');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a worktree copy of the rig-guard plugin file whose bytes differ from the checkout one holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-opencode-plugin-diff');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

describe('RP-680 — a symlink under .opencode/plugins/ is never silently excluded from the tree it is planted in', () => {
  it('a symlinked file under the checkout .opencode/plugins/ holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok && symlinksAvailable().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('checkout-symlink-file');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a symlinked directory under the checkout .opencode/plugins/ holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok && symlinksAvailable().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('checkout-symlink-dir');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a symlinked file under the worktree .opencode/plugins/ holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok && symlinksAvailable().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-symlink-file');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a symlinked directory under the worktree .opencode/plugins/ holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok && symlinksAvailable().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-symlink-dir');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

describe('RP-689 — a top-level .opencode symlink is refused exactly like a nested one, through the real CLI entry', () => {
  it('the checkout .opencode directory itself being a symlink holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok && symlinksAvailable().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('checkout-top-opencode-symlink');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('the worktree .opencode directory itself being a symlink holds before run', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok && symlinksAvailable().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-top-opencode-symlink');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

// `os.tmpdir()` reads `process.env.TMPDIR` on POSIX.
describe('RP-689 — a session HOME root inside the checkout or the worktree is refused, through the real CLI entry', () => {
  it('TMPDIR pointing inside the checkout holds before any opencode spawn', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    const insideCheckout = path.join(fx.checkoutDir, 'tmp-inside-checkout');
    await mkdir(insideCheckout, { recursive: true });

    const result = await invokeExec({ ...fx, env: { ...fx.env, TMPDIR: insideCheckout } });

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-session-home-inside-checkout');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('TMPDIR pointing inside the worktree holds before any opencode spawn', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    const insideWorktree = path.join(fx.worktreeDir, 'tmp-inside-worktree');
    await mkdir(insideWorktree, { recursive: true });

    const result = await invokeExec({ ...fx, env: { ...fx.env, TMPDIR: insideWorktree } });

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-session-home-inside-worktree');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('TMPDIR inside the checkout spelled in another letter case still holds', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    const name = path.basename(fx.checkoutDir);
    const respelled = path.join(path.dirname(fx.checkoutDir), name.toUpperCase());
    skipUnless(
      ctx,
      respelled !== fx.checkoutDir && existsSync(respelled),
      'needs a case-insensitive volume',
    );
    await mkdir(path.join(fx.checkoutDir, 'tmp-inside-checkout'), { recursive: true });

    const result = await invokeExec({
      ...fx,
      env: { ...fx.env, TMPDIR: path.join(respelled, 'tmp-inside-checkout') },
    });

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-session-home-inside-checkout');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

describe('RP-680 — a checkout with no install manifest compares against the shipped .opencode/ file list, through the real CLI entry', () => {
  it('no manifest and the .opencode/ tree exactly matching the shipped file list starts the attempt', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('no-manifest-clean');

    const result = await invokeExec(fx);

    expect(result.code).toBe(0);
  });

  it('no manifest and a stray extra file under the checkout .opencode/ tree still holds', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('no-manifest-extra-file');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

describe('RP-680 — a child that exits before reading stdin never crashes the dispatcher, through the real CLI entry', () => {
  it('an 8 MiB prompt, with the fake opencode run exiting immediately, holds rather than crashing, and leaves no session HOME root behind', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('epipe-immediate-exit');
    const ownTmp = path.join(fx.root, 'own-tmp');
    await mkdir(ownTmp);

    const result = await invokeExec({ ...fx, env: { ...fx.env, TMPDIR: ownTmp } });

    const leaked = await readdir(ownTmp);

    expect(result.code).toBe(3);
    expect(result.stderr.trim().split('\n').length).toBe(1);
    expect(result.stderr).toContain('opencode-stdin-epipe');
    expect(result.stderr).not.toMatch(/\bat\s+\S+\s*\(/);
    expect(leaked).toEqual([]);
  });
});

describe('RP-680 — an unresolvable guarded-path wiring holds before any before-start check, through the real CLI entry', () => {
  it('a non-array PreToolUse wiring in settings.json holds as opencode-guarded-paths-unresolved', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('guarded-paths-unresolved');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-guarded-paths-unresolved');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

describe('RP-680 — a file added under the checkout .opencode/ tree during the session holds, through the real CLI entry', () => {
  it('a plugin file the fake opencode run writes into checkout .opencode/ after accepting holds opencode-guard-files-changed', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('late-added-checkout-file');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-guard-files-changed');
  });

  it('a FIFO planted under the checkout .opencode/ tree after accepting holds opencode-guard-files-changed', async (ctx) => {
    skipUnless(
      ctx,
      onlyOnDarwinArm64().ok && fifosAvailable().ok,
      `${onlyOnDarwinArm64().reason} / ${fifosAvailable().reason}`,
    );
    const fx = await buildFixture('post-session-checkout-fifo');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-guard-files-changed');
  });
});

describe('RP-680 — every filesystem-only before-start check runs before the first opencode exec, through the real CLI entry', () => {
  it('a worktree-only extra plugin file holds with the fake opencode binary never invoked at all', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('worktree-opencode-extra-file');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-worktree-mismatch');
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
  });
});

// `check-run.mjs` kills this whole process tree at `config.timeoutS`,
// unconditionally — a session timer computed without leaving its own
// margin for THAT kill, from the moment this CLI entry itself started
// (not from the moment `opencode run` is spawned), can end up negative or
// zero. That must hold before any spawn, never silently clamp to zero and
// let the real session timeout fire instead.
describe('RP-680 — a configured timeout too small to leave the dispatcher its own margin holds before any spawn, through the real CLI entry', () => {
  it("timeoutS: 1 (below the dispatcher's own margin) holds opencode-timeout-too-short, and opencode run is never invoked", async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('timeout-too-short');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-timeout-too-short');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('timeoutS: 6 with a models check that sleeps 2s holds opencode-timeout-too-short, and opencode run is never invoked', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('timeout-exhausted-by-slow-before-start');
    const ownTmp = path.join(fx.root, 'own-tmp');
    await mkdir(ownTmp);

    const result = await invokeExec({ ...fx, env: { ...fx.env, TMPDIR: ownTmp } });

    const leaked = (await readdir(ownTmp)).filter((name) =>
      name.startsWith('rig-opencode-session-'),
    );

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-timeout-too-short');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
    expect(leaked).toEqual([]);
  });
});

// listFilesUnder's own refusal branches (unreadable nested directory, a
// non-file/non-directory entry), each reached only through the real CLI
// entry.
describe('RP-680 — listFilesUnder refuses an unreadable nested directory and a FIFO entry, through the real CLI entry', () => {
  it('an unreadable nested directory under the checkout .opencode/ tree holds before run', async (ctx) => {
    skipUnless(
      ctx,
      onlyOnDarwinArm64().ok && modeBitsDeny().ok,
      `${onlyOnDarwinArm64().reason} / ${modeBitsDeny().reason}`,
    );
    const fx = await buildFixture('checkout-unreadable-nested-dir');
    const lockedDir = path.join(fx.checkoutDir, '.opencode', 'plugins', 'locked');

    let result: Run;
    try {
      result = await invokeExec(fx);
    } finally {
      // Restored before the fixture directory is removed in afterEach — a
      // mode-0 directory left behind would make the recursive cleanup
      // itself fail with EACCES.
      await chmod(lockedDir, 0o700);
    }

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });

  it('a FIFO entry under the checkout .opencode/ tree holds before run', async (ctx) => {
    skipUnless(
      ctx,
      onlyOnDarwinArm64().ok && fifosAvailable().ok,
      `${onlyOnDarwinArm64().reason} / ${fifosAvailable().reason}`,
    );
    const fx = await buildFixture('checkout-fifo');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);
  });
});

describe('RP-680 — a manifest that exists but cannot be parsed holds before any opencode call, through the real CLI entry', () => {
  it('invalid JSON in .rig-manifest.json holds opencode-checkout-tree-mismatch, never falling back to the no-manifest comparison', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('corrupted-manifest');

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
  });
});

describe('RP-689 — a manifest missing from only one side of the checkout/worktree pair, through the real CLI entry', () => {
  it('the checkout manifest deleted, with the worktree still holding its own copy, holds opencode-checkout-tree-mismatch before any opencode call', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    await rm(path.join(fx.checkoutDir, '.claude', '.rig-manifest.json'));

    const result = await invokeExec(fx);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('opencode-checkout-tree-mismatch');
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
  });

  it('the worktree manifest deleted, with the checkout manifest intact, still starts the attempt', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    await rm(path.join(fx.worktreeDir, '.claude', '.rig-manifest.json'));

    const result = await invokeExec(fx);

    expect(result.code).toBe(0);
  });
});

describe('RP-689 — a SIGTERM to the dispatcher during the before-start phase', () => {
  // `process.kill(-pid, ...)` (negative pid = the whole process group) only
  // means "every process check-run.mjs's own --grace path would reach" on
  // POSIX; onlyOnDarwinArm64 already implies POSIX (darwin always is), but
  // this test's own signalling mechanism is POSIX-specific independently of
  // that host check, so it states its own reason too.
  const onlyOnPosixGroupSignal = (): { ok: boolean; reason: string } => ({
    ok: process.platform !== 'win32',
    reason: 'negative-pid (process-group) signalling is POSIX-only; Windows has no equivalent',
  });

  it('ends non-zero with the session home removed and the blocked before-start child no longer alive, never a stack trace', async (ctx) => {
    skipUnless(
      ctx,
      onlyOnDarwinArm64().ok && onlyOnPosixGroupSignal().ok,
      `${onlyOnDarwinArm64().reason} / ${onlyOnPosixGroupSignal().reason}`,
    );
    const fx = await buildFixture('clean');

    // Readiness is signalled by a file the blocked fake-opencode `models`
    // call writes itself — never a sleep: this test waits on that file,
    // not on a fixed delay guessed to be "long enough".
    const readyFile = path.join(fx.root, 'models-blocked-ready.json');
    const stopFile = path.join(fx.root, 'models-blocked-stop');
    const infoPath = path.join(fx.attemptDir, '.fixture-info.json');
    const info = JSON.parse(await readFile(infoPath, 'utf8')) as Record<string, unknown>;
    info.modelsBlockReadyFile = readyFile;
    info.modelsBlockStopFile = stopFile;
    await writeFile(infoPath, JSON.stringify(info), 'utf8');

    // `detached: true`, the same spawn option check-run.mjs itself uses for
    // the command it runs, so the dispatcher is its own process-group
    // leader and a group-targeted SIGTERM reaches it exactly the way
    // check-run.mjs's own --grace path would reach it, never through a
    // literal shell `kill` command.
    const child = spawn(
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
      { cwd: fx.worktreeDir, env: fx.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    let readyText: string | typeof NOT_WRITTEN = NOT_WRITTEN;
    for (let i = 0; i < 250 && readyText === NOT_WRITTEN; i += 1) {
      readyText = await readIfWritten(readyFile);
      if (readyText === NOT_WRITTEN) await new Promise((r) => setTimeout(r, 20));
    }
    if (readyText === NOT_WRITTEN) {
      child.kill('SIGKILL');
      throw new Error(
        expectMissingMessage(readyFile, 'the blocked before-start child readiness marker'),
      );
    }
    const readyInfo = JSON.parse(readyText) as { pid: number; home: string };

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
      child.once('exit', (code, signal) => res({ code, signal }));
    });

    const dispatcherPid = child.pid;
    if (typeof dispatcherPid !== 'number')
      throw new Error('dispatcher child was never assigned a pid');
    process.kill(-dispatcherPid, 'SIGTERM');

    const { code, signal } = await exited;

    // The blocked before-start child must no longer be alive — killed by
    // the group signal, not left as an orphan.
    let childAlive: boolean;
    try {
      process.kill(readyInfo.pid, 0);
      childAlive = true;
    } catch {
      childAlive = false;
    }
    expect(childAlive).toBe(false);

    // A raw, unhandled SIGTERM (today's behaviour) kills the dispatcher
    // with signal !== null and code === null — never reaching its own
    // stderr-reason-plus-exit-code path. This is the one assertion that
    // distinguishes a graceful, named hold from the default kill.
    expect(signal).toBeNull();
    expect(code).not.toBeNull();
    expect(code).not.toBe(0);
    // Never a Node stack trace on stderr — a held attempt reports a reason,
    // not an uncaught exception.
    expect(stderr).not.toContain(' at ');
    // The last non-empty stderr line is a named opencode- reason, not a
    // stack trace line or anything else.
    expect(lastNonEmptyLine(stderr)).toMatch(OPENCODE_REASON_PATTERN);

    // The session HOME/XDG root (this attempt's own, created by
    // runOpencodeExec, never the test's own HOME) must be removed.
    const homeRoot = path.dirname(readyInfo.home);
    expect(existsSync(homeRoot)).toBe(false);
  });
});

describe("RP-689 — a SIGTERM to only the dispatcher's own pid during the run phase, after acceptance", () => {
  it('stops the already-running child itself, ends non-zero well before the session timeout, with the session home gone and a named reason as the last stderr line', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');

    // Readiness is signalled by a file the fake `opencode run` child writes
    // itself, only once the plugin's own acceptance file already exists —
    // never a sleep.
    const runReadyFile = path.join(fx.root, 'run-hang-ready.json');
    const runStopFile = path.join(fx.root, 'run-hang-stop');
    const infoPath = path.join(fx.attemptDir, '.fixture-info.json');
    const info = JSON.parse(await readFile(infoPath, 'utf8')) as Record<string, unknown>;
    info.runHangReadyFile = runReadyFile;
    info.runHangStopFile = runStopFile;
    await writeFile(infoPath, JSON.stringify(info), 'utf8');

    // No `detached: true` here, and the signal below targets `child.pid`
    // directly (never a negative pid) — only the dispatcher's own process
    // receives it, unlike the before-start test above.
    const child = spawn(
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
      { cwd: fx.worktreeDir, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    let readyText: string | typeof NOT_WRITTEN = NOT_WRITTEN;
    for (let i = 0; i < 250 && readyText === NOT_WRITTEN; i += 1) {
      readyText = await readIfWritten(runReadyFile);
      if (readyText === NOT_WRITTEN) await new Promise((r) => setTimeout(r, 20));
    }
    if (readyText === NOT_WRITTEN) {
      child.kill('SIGKILL');
      throw new Error(
        expectMissingMessage(
          runReadyFile,
          'the accepted, still-running fake opencode run readiness marker',
        ),
      );
    }
    const readyInfo = JSON.parse(readyText) as { pid: number; home: string };

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
      child.once('exit', (code, signal) => res({ code, signal }));
    });

    const dispatcherPid = child.pid;
    if (typeof dispatcherPid !== 'number')
      throw new Error('dispatcher child was never assigned a pid');
    const started = Date.now();
    process.kill(dispatcherPid, 'SIGTERM');

    const { code, signal } = await exited;
    const elapsedMs = Date.now() - started;

    // The already-accepted, still-running fake opencode child must no
    // longer be alive — nothing propagates this signal to it (it is not in
    // the dispatcher's process group here), so only the dispatcher's own,
    // explicit handling can have stopped it.
    let childAlive: boolean;
    try {
      process.kill(readyInfo.pid, 0);
      childAlive = true;
    } catch {
      childAlive = false;
    }
    if (childAlive) {
      try {
        process.kill(readyInfo.pid, 'SIGKILL');
      } catch {
        // best-effort cleanup of a child this run left behind.
      }
    }
    expect(childAlive).toBe(false);

    expect(signal).toBeNull();
    expect(code).not.toBeNull();
    expect(code).not.toBe(0);
    // Config timeoutS is 600s for the 'clean' fixture — this is nowhere
    // near that, proving the dispatcher ended on its own, not on the
    // session timeout.
    expect(elapsedMs).toBeLessThan(5000);
    expect(lastNonEmptyLine(stderr)).toMatch(OPENCODE_REASON_PATTERN);

    const homeRoot = path.dirname(readyInfo.home);
    expect(existsSync(homeRoot)).toBe(false);
  });
});

describe("RP-689 — a SIGTERM to only the dispatcher's own pid during before-start, released afterward", () => {
  it('never starts opencode run, and still ends non-zero with the session home gone, even though the blocked check goes on to finish successfully', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');

    const readyFile = path.join(fx.root, 'models-blocked-ready-c.json');
    const stopFile = path.join(fx.root, 'models-blocked-stop-c');
    const infoPath = path.join(fx.attemptDir, '.fixture-info.json');
    const info = JSON.parse(await readFile(infoPath, 'utf8')) as Record<string, unknown>;
    info.modelsBlockReadyFile = readyFile;
    info.modelsBlockStopFile = stopFile;
    await writeFile(infoPath, JSON.stringify(info), 'utf8');

    // No `detached: true`; the signal below targets `child.pid` directly.
    const child = spawn(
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
      { cwd: fx.worktreeDir, env: fx.env, stdio: ['ignore', 'pipe', 'ignore'] },
    );

    let readyText: string | typeof NOT_WRITTEN = NOT_WRITTEN;
    for (let i = 0; i < 250 && readyText === NOT_WRITTEN; i += 1) {
      readyText = await readIfWritten(readyFile);
      if (readyText === NOT_WRITTEN) await new Promise((r) => setTimeout(r, 20));
    }
    if (readyText === NOT_WRITTEN) {
      child.kill('SIGKILL');
      throw new Error(
        expectMissingMessage(readyFile, 'the blocked before-start child readiness marker'),
      );
    }
    const readyInfo = JSON.parse(readyText) as { pid: number; home: string };

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
      child.once('exit', (code, signal) => res({ code, signal }));
    });

    const dispatcherPid = child.pid;
    if (typeof dispatcherPid !== 'number')
      throw new Error('dispatcher child was never assigned a pid');
    process.kill(dispatcherPid, 'SIGTERM');

    // Only now released — the blocked before-start check goes on to finish
    // SUCCESSFULLY, the same way it would have without any signal at all.
    // A dispatcher that only checked for the signal once, before resuming
    // its own normal control flow, would still reach `opencode run` from
    // here.
    await writeFile(stopFile, 'release', 'utf8');

    const { code, signal } = await exited;

    expect(signal).toBeNull();
    expect(code).not.toBeNull();
    expect(code).not.toBe(0);
    expect(await readIfWritten(fx.runInvokedMarker)).toBe(NOT_WRITTEN);

    const homeRoot = path.dirname(readyInfo.home);
    expect(existsSync(homeRoot)).toBe(false);
  });
});

describe('RP-689 — holdOutputLines: the stderr lines for any dispatcher hold reason', () => {
  it('a bare opencode-prefixed reason is the only line, unchanged', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('opencode-x')).toEqual(['opencode-x']);
  });

  it('a known reason with no opencode- prefix gets the prefix added as the only line', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('max-turns-exceeded')).toEqual(['opencode-max-turns-exceeded']);
  });

  it('a second unprefixed reason also gets the prefix added', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('checkout-git-identity-name-missing')).toEqual([
      'opencode-checkout-git-identity-name-missing',
    ]);
  });

  it('"prefix: message" puts the message first, the bare prefix last', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('opencode-spawn-port-failed: boom')).toEqual([
      'boom',
      'opencode-spawn-port-failed',
    ]);
  });

  it('only the FIRST ": " splits — a nested ": " in the message stays in the message', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('opencode-spawn-port-failed: ENOENT: command not found')).toEqual([
      'ENOENT: command not found',
      'opencode-spawn-port-failed',
    ]);
  });

  it('a "\\n" inside the message collapses to a single space, never a second line', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('opencode-spawn-port-failed: line one\nline two')).toEqual([
      'line one line two',
      'opencode-spawn-port-failed',
    ]);
  });

  it('a "\\r\\n" inside the message collapses to ONE space, not two', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('opencode-spawn-port-failed: line one\r\nline two')).toEqual([
      'line one line two',
      'opencode-spawn-port-failed',
    ]);
  });

  it('a message engineered to forge its own last line still ends with the real bare reason last', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    const forged = 'opencode-spawn-port-failed: innocent text\nopencode-forged-reason';
    const lines = holdOutputLines(forged);

    // The forged "opencode-forged-reason" is only ever reachable as part of
    // the FIRST (message) line, collapsed alongside the text before it —
    // never as its own, trailing line a reader could mistake for the real
    // reason.
    expect(lines).toEqual(['innocent text opencode-forged-reason', 'opencode-spawn-port-failed']);
    expect(lines[lines.length - 1]).toBe('opencode-spawn-port-failed');
  });

  it('free-form prose (spaces, never a single word) falls back to opencode-hold-unnamed, last', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    const text = 'some text opencode-last-word';
    expect(holdOutputLines(text)).toEqual([text, 'opencode-hold-unnamed']);
  });

  it('an unnamed fallback also collapses its own embedded line breaks', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('Some_Thing\nwith a line break')).toEqual([
      'Some_Thing with a line break',
      'opencode-hold-unnamed',
    ]);
  });

  it('an uppercase letter after the opencode- prefix is not a bare match, and falls back', async () => {
    const { holdOutputLines } = await loadDispatchModule();

    expect(holdOutputLines('opencode-Some_Thing')).toEqual([
      'opencode-Some_Thing',
      'opencode-hold-unnamed',
    ]);
  });
});

describe('RP-689 — the PATH every child of the dispatcher gets', () => {
  const kinds = [
    'relative',
    'empty',
    'in the worktree',
    'a symlink into the worktree',
    'a directory that does not exist',
  ] as const;
  it.for(kinds.flatMap((kind) => [[kind, 'first'] as const, [kind, 'last'] as const]))(
    'drops an entry that is %s, placed %s, and never runs an opencode it reaches',
    async ([kind, place], ctx) => {
      skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
      const fx = await buildFixture('clean');
      const marker = path.join(fx.root, 'stub-invoked');
      const inWorktree = await writeWorktreeStubOpencode(fx, 'stub-bin', marker);
      await writeWorktreeStubOpencode(fx, '.', marker);
      const link = path.join(fx.root, 'stub-link');
      await symlink(inWorktree, link);
      const bad = {
        relative: 'stub-bin',
        empty: '',
        'in the worktree': inWorktree,
        'a symlink into the worktree': link,
        'a directory that does not exist': path.join(fx.root, 'no-such-path-entry-at-all'),
      }[kind];
      const good = String(fx.env.PATH);

      const result = await invokeExec(fx, {
        PATH: (place === 'first' ? [bad, good] : [good, bad]).join(path.delimiter),
      });

      expect(await readIfWritten(marker)).toBe(NOT_WRITTEN);
      expect(result.code, result.stderr).toBe(0);
      const dumped = JSON.parse(await readFile(fx.envDumpFile, 'utf8')) as { PATH: string };
      expect(dumped.PATH.split(path.delimiter)).toEqual(
        good.split(path.delimiter).filter((entry) => path.isAbsolute(entry) && existsSync(entry)),
      );
    },
  );

  // An empty PATH makes the OS look in the current directory, the worktree.
  it('holds before any opencode start when no entry is left', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    const marker = path.join(fx.root, 'stub-invoked');
    const inWorktree = await writeWorktreeStubOpencode(fx, 'stub-bin', marker);
    await writeWorktreeStubOpencode(fx, '.', marker);

    const result = await invokeExec(fx, {
      PATH: ['stub-bin', '', inWorktree].join(path.delimiter),
    });

    expect(result.code).toBe(3);
    expect(lastNonEmptyLine(result.stderr)).toBe('opencode-path-empty');
    expect(await readIfWritten(marker)).toBe(NOT_WRITTEN);
    expect(await readIfWritten(fx.callLogFile)).toBe(NOT_WRITTEN);
  });

  it('more than 256 raw PATH entries still succeeds, but names on stderr how many were cut', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const fx = await buildFixture('clean');
    const good = String(fx.env.PATH);
    const goodCount = good.split(path.delimiter).length;
    const paddingCount = 300;
    const padding = Array.from(
      { length: paddingCount },
      (_, i) => `/rig-fixture-path-padding-entry-${i}`,
    );
    const totalCount = goodCount + paddingCount;
    const cutCount = totalCount - 256;

    const result = await invokeExec(fx, { PATH: [good, ...padding].join(path.delimiter) });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr.toLowerCase()).toContain('cut');
    expect(result.stderr).toContain(String(cutCount));
    expect(await readIfWritten(fx.runInvokedMarker)).not.toBe(NOT_WRITTEN);
  });
});
