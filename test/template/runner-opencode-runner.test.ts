import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

// The run journal's own `attempt-terminal` event, never the attempt record
// file `effectStartedHarness` reads above — `reconcileTerminal` deletes
// that record once the terminal is journaled, which races this poll; the
// journal is append-only and carries no such race.
const runJournalUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'run-journal.mjs'),
).href;
const waitForAttemptTerminal = async (
  root: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 10000,
): Promise<Record<string, unknown>> => {
  const { readRun } = await import(runJournalUrl);
  const runDir = path.join(root, '.claude', 'runs', 'cli');
  const child = spawn(process.execPath, ['.claude/scripts/runner/runner.mjs'], { cwd: root, env });
  const STDERR_TAIL_LIMIT = 2000;
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_LIMIT);
  });
  let exitCode: number | null = null;
  await new Promise<void>((resolve) =>
    child.once('exit', (code) => {
      exitCode = code;
      resolve();
    }),
  );
  const deadline = Date.now() + timeoutMs;
  let found: Record<string, unknown> | undefined;
  while (!found && Date.now() < deadline) {
    try {
      found = readRun({ runDir }).events.find(
        (event: { kind: string }) => event.kind === 'attempt-terminal',
      )?.data;
    } catch {
      // the run directory, or its events file, is not there yet
    }
    if (!found) await new Promise((resolve) => setTimeout(resolve, 15));
  }
  if (!found) {
    throw new Error(
      `attempt-terminal was never recorded within the bound (child exit code: ${exitCode}, stderr tail: ${stderrTail})`,
    );
  }
  return found;
};

const onlyOnDarwinArm64 = (): { ok: boolean; reason: string } => ({
  ok: process.platform === 'darwin' && process.arch === 'arm64',
  reason: 'Decision 8 pins the OpenCode executor to macOS on Apple silicon',
});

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
    await writeFile(
      path.join(fakeBin, 'opencode'),
      `#!${process.execPath}\nprocess.exit(1);\n`,
      'utf8',
    );
    await chmod(path.join(fakeBin, 'opencode'), 0o755);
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

describe("RP-680 — an OpenCode dispatcher hold is recorded as opencode-hold, carrying the dispatcher's own reason", () => {
  it('a checkout with no .opencode tree holds the attempt as opencode-hold, with dispatcherReason: "opencode-checkout-tree-mismatch"', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    const fakeBin = path.join(rig.root, 'fake-bin-for-opencode-hold-test');
    await mkdir(fakeBin);
    await writeFile(
      path.join(fakeBin, 'opencode'),
      `#!${process.execPath}\nprocess.exit(1);\n`,
      'utf8',
    );
    await chmod(path.join(fakeBin, 'opencode'), 0o755);
    const env = {
      ...rig.env,
      ...gh.env,
      PATH: `${fakeBin}${path.delimiter}${gh.env['PATH'] ?? rig.env.PATH ?? process.env.PATH ?? ''}`,
    };

    let terminal: Record<string, unknown>;
    try {
      terminal = await waitForAttemptTerminal(rig.root, env);
    } finally {
      gh.restore();
    }

    expect(terminal.reason).toBe('opencode-hold');
    expect(terminal.dispatcherReason).toBe('opencode-checkout-tree-mismatch');
  });
});

describe('RP-680 — a dispatcher reason outside the opencode- prefix pattern is never surfaced as dispatcherReason', () => {
  // `runner.mjs` statically imports `buildOpencodeArgv`/`exceedsOpencodeCeiling`
  // from this module at its own startup — a replacement that unconditionally
  // ran its hold instead of exporting them would exit the runner itself on
  // import. Guarded the same way the real file's own CLI entry is: only when
  // this file is run directly (`node opencode-dispatch.mjs exec ...`), never
  // on import.
  const writeFakeDispatcher = (root: string, stderrText: string): Promise<void> =>
    writeFile(
      path.join(root, '.claude', 'scripts', 'runner', 'opencode-dispatch.mjs'),
      "import { pathToFileURL } from 'node:url';\n" +
        'export const buildOpencodeArgv = () => [];\n' +
        'export const exceedsOpencodeCeiling = () => ({ exceeded: false, reason: null });\n' +
        'export const buildOpencodePrompt = (item) => item;\n' +
        'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {\n' +
        `  process.stderr.write(${JSON.stringify(stderrText)});\n` +
        '  process.exit(3);\n' +
        '}\n',
      'utf8',
    );

  it('a 40-char lowercase hex string holds opencode-hold with dispatcherReason: null', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    const hex = `a${randomBytes(20).toString('hex').slice(1)}`;
    await writeFakeDispatcher(rig.root, `${hex}\n`);

    let terminal: Record<string, unknown>;
    try {
      terminal = await waitForAttemptTerminal(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }

    expect(terminal.reason).toBe('opencode-hold');
    expect(terminal.dispatcherReason).toBeNull();
  });

  it('a reason-shaped line carrying trailing punctuation and text holds opencode-hold with dispatcherReason: null', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    await writeFakeDispatcher(rig.root, 'opencode-spawn-port-failed: boom\n');

    let terminal: Record<string, unknown>;
    try {
      terminal = await waitForAttemptTerminal(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }

    expect(terminal.reason).toBe('opencode-hold');
    expect(terminal.dispatcherReason).toBeNull();
  });

  it('a fake dispatcher writing three stderr lines, the last followed by a blank line, surfaces the LAST non-empty line as dispatcherReason', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    await writeFakeDispatcher(
      rig.root,
      'opencode-first-line\nsome other text line\nopencode-last-line\n\n',
    );

    let terminal: Record<string, unknown>;
    try {
      terminal = await waitForAttemptTerminal(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }

    expect(terminal.reason).toBe('opencode-hold');
    expect(terminal.dispatcherReason).toBe('opencode-last-line');
  });

  const outsidePatternCases: Array<[string, string]> = [
    ['text before the word, no opencode- at the start', 'some text opencode-last-word'],
    ['a bare opencode- prefix with nothing after it', 'opencode-'],
    ['an uppercase letter and an underscore after the prefix', 'opencode-Some_Thing'],
    ['a dot and a slash after the prefix', 'opencode-a.b/c'],
  ];

  it.for(outsidePatternCases)(
    '%s holds opencode-hold with dispatcherReason: null',
    async ([, lastLine], ctx) => {
      skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
      const rig = await fixture({
        permissionMode: 'auto',
        maxTurns: 1,
        harness: 'opencode',
        opencodeModel: 'opencode/test-model',
      });
      const gh = await stubCommand('gh', NOT_GITHUB_HOST);
      await writeFakeDispatcher(rig.root, `${lastLine}\n`);

      let terminal: Record<string, unknown>;
      try {
        terminal = await waitForAttemptTerminal(rig.root, { ...rig.env, ...gh.env });
      } finally {
        gh.restore();
      }

      expect(terminal.reason).toBe('opencode-hold');
      expect(terminal.dispatcherReason).toBeNull();
    },
  );
});

describe("RP-689 — an opencode hold's terminal record carries the usage held-session.json wrote", () => {
  // Same shape as the fake dispatcher above, plus a write of held-session.json
  // into the attempt directory the real CLI entry passes via --attempt-dir —
  // standing in for what `runOpencodeExec` itself writes on a real hold.
  const writeFakeDispatcherWithHeldSession = (
    root: string,
    stderrText: string,
    usage: unknown,
  ): Promise<void> =>
    writeFile(
      path.join(root, '.claude', 'scripts', 'runner', 'opencode-dispatch.mjs'),
      "import { pathToFileURL } from 'node:url';\n" +
        "import { writeFileSync } from 'node:fs';\n" +
        "import path from 'node:path';\n" +
        'export const buildOpencodeArgv = () => [];\n' +
        'export const exceedsOpencodeCeiling = () => ({ exceeded: false, reason: null });\n' +
        'export const buildOpencodePrompt = (item) => item;\n' +
        'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {\n' +
        '  const idx = process.argv.indexOf("--attempt-dir");\n' +
        '  const dir = process.argv[idx + 1];\n' +
        `  writeFileSync(path.join(dir, 'held-session.json'), ${JSON.stringify(
          JSON.stringify({ reason: 'opencode-held-session-test-reason', usage }),
        )});\n` +
        `  process.stderr.write(${JSON.stringify(stderrText)});\n` +
        '  process.exit(3);\n' +
        '}\n',
      'utf8',
    );

  it('a hold whose dispatcher wrote held-session.json carries that usage on the attempt-terminal record', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    const usage = {
      source: 'steps',
      input: 7,
      output: 3,
      reasoning: 0,
      cacheRead: 0,
      cacheCreation: 0,
      costUsd: 0.25,
      numTurns: 2,
    };
    await writeFakeDispatcherWithHeldSession(
      rig.root,
      'opencode-held-session-test-reason\n',
      usage,
    );

    let terminal: Record<string, unknown>;
    try {
      terminal = await waitForAttemptTerminal(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }

    expect(terminal.reason).toBe('opencode-hold');
    expect(terminal.dispatcherReason).toBe('opencode-held-session-test-reason');
    expect(terminal.usage).toEqual(usage);
  });
});

// Measured in a real runner attempt: a session under harness: "opencode"
// not told which tools exist calls `glob`/`skill`, which `rig-guard`
// refuses and which then holds the attempt. Told in its prompt that only
// `OPENCODE_CLOSED_TOOLS` exist, the same model completes — so the runner's
// own `runner-prompt.txt` for an OpenCode attempt must carry that sentence.
// The attempt here holds on the dispatcher's very first exec call (a fake
// `opencode` exiting 1) — irrelevant to this test, since
// `runner.mjs` writes `runner-prompt.txt` before ever reaching the
// dispatcher, the same way the harness-recording tests above read
// `effectStarted` off a dispatcher that never gets past its own first call.
describe('RP-683 — runner-prompt.txt for an OpenCode attempt names every allowed tool', () => {
  it('contains every OPENCODE_CLOSED_TOOLS name', async (ctx) => {
    if (process.platform !== 'darwin') {
      ctx.skip('runner gate is macOS-only');
      return;
    }
    const opencodeDispatchUrl = pathToFileURL(
      path.join(universal, '.claude', 'scripts', 'runner', 'opencode-dispatch.mjs'),
    ).href;
    const { OPENCODE_CLOSED_TOOLS } = (await import(opencodeDispatchUrl)) as {
      OPENCODE_CLOSED_TOOLS: string[];
    };

    const rig = await fixture({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
    });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);
    const fakeBin = path.join(rig.root, 'fake-bin-for-opencode-prompt-test');
    await mkdir(fakeBin);
    await writeFile(
      path.join(fakeBin, 'opencode'),
      `#!${process.execPath}\nprocess.exit(1);\n`,
      'utf8',
    );
    await chmod(path.join(fakeBin, 'opencode'), 0o755);
    const env = {
      ...rig.env,
      ...gh.env,
      PATH: `${fakeBin}${path.delimiter}${gh.env['PATH'] ?? rig.env.PATH ?? process.env.PATH ?? ''}`,
    };

    let harness: unknown;
    try {
      harness = await effectStartedHarness(rig.root, env);
    } finally {
      gh.restore();
    }
    expect(harness).toBe('opencode');

    const attemptsDir = path.join(rig.root, '.claude', 'runs', 'cli', 'attempts');
    const tokens = await readdir(attemptsDir);
    expect(tokens).toHaveLength(1);
    const promptText = await readFile(
      path.join(attemptsDir, tokens[0] ?? '', 'runner-prompt.txt'),
      'utf8',
    );

    expect(promptText).toContain(TITLE);
    for (const tool of OPENCODE_CLOSED_TOOLS) {
      expect(promptText).toContain(tool);
    }
  });
});

describe('RP-683 — the Claude-harness prompt in runner-prompt.txt stays exactly buildPrompt(item, branch)', () => {
  it('runner-prompt.txt for a claude-harness attempt equals buildPrompt(TITLE, branch), byte-for-byte', async (ctx) => {
    if (process.platform !== 'darwin') {
      ctx.skip('runner gate is macOS-only');
      return;
    }
    const claudeDispatchUrl = pathToFileURL(
      path.join(universal, '.claude', 'scripts', 'runner', 'claude-dispatch.mjs'),
    ).href;
    const { buildPrompt } = (await import(claudeDispatchUrl)) as {
      buildPrompt: (item: string, branch: string) => string;
    };

    const rig = await fixture({ permissionMode: 'auto', maxTurns: 1 });
    const gh = await stubCommand('gh', NOT_GITHUB_HOST);

    let harness: unknown;
    try {
      harness = await effectStartedHarness(rig.root, { ...rig.env, ...gh.env });
    } finally {
      gh.restore();
    }
    expect(harness).toBe('claude');

    const attemptsDir = path.join(rig.root, '.claude', 'runs', 'cli', 'attempts');
    const tokens = await readdir(attemptsDir);
    expect(tokens).toHaveLength(1);
    const promptText = await readFile(
      path.join(attemptsDir, tokens[0] ?? '', 'runner-prompt.txt'),
      'utf8',
    );

    // The branch name carries a random token prefix (`runner.mjs`'s own
    // `randomUUID().slice(0, 8)`) this test cannot predict — read back out
    // of the prompt text itself, then reassembled through the SAME
    // `buildPrompt` production uses, so the byte-for-byte comparison below
    // is independent of the branch name's own randomness.
    const branchMatch = promptText.match(/owned current branch (\S+)\./);
    expect(branchMatch).not.toBeNull();
    expect(promptText).toBe(buildPrompt(TITLE, branchMatch?.[1] ?? ''));
  });
});
