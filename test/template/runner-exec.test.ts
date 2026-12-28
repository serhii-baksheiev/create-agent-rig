import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G15 — live Claude stream gate, run only against a test-owned fake
 * executable. The CLI contract deliberately has a small surface:
 *
 *   node claude-dispatch.mjs exec --attempt-dir <dir> --config <runner.json>
 *     --prompt-file <attempt-local path>
 *
 * A fixture-owned Node preload redirects only the dispatcher's `claude`
 * child to a test script. It preserves the real child PID, kill behavior,
 * streams and original argv without relying on a POSIX shebang/PATH wrapper.
 * Exit 3 means an untrusted or missing init event; the command writes
 * `session-digest.json` in the attempt directory and never relays child
 * stdout. The digest contains only `init` (trusted, servers, count), `usage`
 * and `subtype`; it is capped at 64 KiB. See this file › "an unexpected init
 * kills the fake Claude child, returns the distinct untrusted exit and
 * records names without account data".
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dispatch = path.join(
  repoRoot,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'scripts',
  'runner',
  'claude-dispatch.mjs',
);

/** The opposite of `onlyOnWindows()` — see check-run-graceful.test.ts's own
 * copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    "the runner refuses to run on win32 (macOS/POSIX only — runner.mjs's own configuration " +
    'gate rejects it before dispatch), and these two tests drive a real runner session ' +
    'end-to-end rather than exercising the unsupported-platform refusal itself',
});

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

type Run = { code: number; stdout: string; stderr: string };
const invoke = async (args: string[], env: NodeJS.ProcessEnv, timeout?: number): Promise<Run> => {
  const promptIndex = args.indexOf('--prompt');
  const effectiveArgs = [...args];
  if (promptIndex >= 0) {
    const attemptIndex = args.indexOf('--attempt-dir');
    const attemptDir = attemptIndex >= 0 ? args[attemptIndex + 1] : undefined;
    const prompt = args[promptIndex + 1];
    if (!attemptDir || prompt === undefined)
      throw new Error('fixture prompt requires an attempt directory and text');
    const promptFile = path.join(attemptDir, '.fixture-prompt.txt');
    await mkdir(attemptDir, { recursive: true });
    await writeFile(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
    effectiveArgs.splice(promptIndex, 2, '--prompt-file', promptFile);
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [dispatch, ...effectiveArgs],
      { env, maxBuffer: 128 * 1024, timeout },
      (error, stdout, stderr) => {
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      },
    );
  });
};

const invokeWithStdin = (args: string[], env: NodeJS.ProcessEnv, input: string): Promise<Run> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [dispatch, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', () => resolve({ code: 1, stdout, stderr }));
    child.once('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });

const SUCCESS_CONFIG = { permissionMode: 'auto', maxTurns: 1, allowedMcpServers: [] };

const fixture = async (
  events: string,
  {
    hold = false,
    config = SUCCESS_CONFIG,
  }: { hold?: boolean; config?: Record<string, unknown> } = {},
) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-exec-'));
  roots.push(root);
  const attemptDir = path.join(root, 'attempt');
  const configPath = path.join(root, 'runner.json');
  const eventsPath = path.join(root, 'events.jsonl');
  const fixtureScript = path.join(root, 'claude-source.mjs');
  const preload = path.join(root, 'claude-spawn-preload.mjs');
  await writeFile(configPath, JSON.stringify(config), 'utf8');
  await writeFile(eventsPath, events, 'utf8');
  await writeFile(
    fixtureScript,
    // `RUNNER_EXEC_OAUTH_PROBE` records only whether `CLAUDE_CODE_OAUTH_TOKEN`
    // is set and a sha256 of its value — never the raw value itself, inside
    // this fixture or in any test that reads the probe file. This keeps the
    // probe compliant with the same "never logged/printed" rule the
    // production dispatcher is held to.
    `import { createHash } from 'node:crypto';\nimport { readFileSync, writeFileSync } from 'node:fs';\nif (process.env.RUNNER_EXEC_MARKER) writeFileSync(process.env.RUNNER_EXEC_MARKER, 'spawned');\nif (process.env.RUNNER_EXEC_PID_MARKER) writeFileSync(process.env.RUNNER_EXEC_PID_MARKER, String(process.pid));\nif (process.env.RUNNER_EXEC_ARGV) writeFileSync(process.env.RUNNER_EXEC_ARGV, JSON.stringify(process.argv.slice(2)));\nif (process.env.RUNNER_EXEC_STDIN) writeFileSync(process.env.RUNNER_EXEC_STDIN, readFileSync(0, 'utf8'));\nif (process.env.RUNNER_EXEC_USER) writeFileSync(process.env.RUNNER_EXEC_USER, process.env.USER ?? '');\nif (process.env.RUNNER_EXEC_ENV) writeFileSync(process.env.RUNNER_EXEC_ENV, JSON.stringify({ CLAUDECODE: process.env.CLAUDECODE ?? null, CLAUDE_TEST_SENTINEL: process.env.CLAUDE_TEST_SENTINEL ?? null, RIG_FOREIGN_SENTINEL: process.env.RIG_FOREIGN_SENTINEL ?? null, RIG_RUN_DIR: process.env.RIG_RUN_DIR ?? null, PATH: process.env.PATH ?? null, HOME: process.env.HOME ?? null, TMPDIR: process.env.TMPDIR ?? null, LANG: process.env.LANG ?? null, GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null, JIRA_API_TOKEN: process.env.JIRA_API_TOKEN ?? null, AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? null }));\nif (process.env.RUNNER_EXEC_OAUTH_PROBE) { const value = process.env.CLAUDE_CODE_OAUTH_TOKEN; writeFileSync(process.env.RUNNER_EXEC_OAUTH_PROBE, JSON.stringify({ set: typeof value === 'string', sha256: typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null })); }\nprocess.stdout.write(readFileSync(process.env.RUNNER_EXEC_EVENTS_FILE, 'utf8'));${hold ? 'setInterval(() => {}, 1000);' : ''}`,
    'utf8',
  );
  await writeFile(
    preload,
    `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst childProcess = require('node:child_process');\nconst originalSpawn = childProcess.spawn;\nconst fixtureScript = process.env.RUNNER_EXEC_FIXTURE_SCRIPT;\nconst fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('RUNNER_EXEC_')));\nchildProcess.spawn = (command, args, options) => command === 'claude' ? originalSpawn(process.execPath, [fixtureScript, ...args], { ...options, env: { ...options.env, ...fixtureEnv } }) : originalSpawn(command, args, options);\nsyncBuiltinESMExports();\n`,
    'utf8',
  );
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`]
    .filter(Boolean)
    .join(' ');
  return {
    root,
    attemptDir,
    configPath,
    env: {
      ...process.env,
      NODE_OPTIONS: nodeOptions,
      RUNNER_EXEC_EVENTS_FILE: eventsPath,
      RUNNER_EXEC_FIXTURE_SCRIPT: fixtureScript,
    },
  };
};

describe('RP-619 G15 — exec mode validates its CLI before spawning Claude', () => {
  it('invalid CLI arguments exit 2 and leave the test-owned Claude executable unspawned', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const { root, attemptDir, env } = await fixture('');
    const marker = path.join(root, 'claude-spawned');

    const result = await invoke(['exec', '--attempt-dir', attemptDir], {
      ...env,
      RUNNER_EXEC_MARKER: marker,
    });

    expect(result.code).toBe(2);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an invalid runner config exits 2 and leaves the test-owned Claude executable unspawned', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events, {
      config: { ...SUCCESS_CONFIG, allowedTools: ['--max-turns'] },
    });
    const marker = path.join(root, 'claude-spawned');

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      { ...env, RUNNER_EXEC_MARKER: marker },
    );

    expect(result.code).toBe(2);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('RP-603 — an invalid subagent-routing.json beside --config exits 2 and leaves the test-owned Claude executable unspawned', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    await writeFile(
      path.join(path.dirname(configPath), 'subagent-routing.json'),
      '{not json',
      'utf8',
    );
    const marker = path.join(root, 'claude-spawned');

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      { ...env, RUNNER_EXEC_MARKER: marker },
    );

    expect(result.code).toBe(2);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('RP-619 G15 — exec mode uses the hardened builder argv', () => {
  it('the spawned Claude process receives the configured ceiling, permission mode, allowlist and strict empty MCP configuration', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const rootConfig = {
      permissionMode: 'acceptEdits',
      allowedTools: ['Edit', 'Write'],
      maxTurns: 7,
      maxBudgetUsd: 2.5,
      allowedMcpServers: [],
    };
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events, { config: rootConfig });
    const argvPath = path.join(root, 'claude-argv.json');

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'fixed prompt'],
      { ...env, RUNNER_EXEC_ARGV: argvPath },
    );

    expect(result.code).toBe(0);
    const argv = JSON.parse(await readFile(argvPath, 'utf8')) as string[];
    expect(argv).toContain('--max-turns');
    expect(argv[argv.indexOf('--max-turns') + 1]).toBe('7');
    expect(argv).toEqual(
      expect.arrayContaining([
        '--permission-mode',
        'acceptEdits',
        '--allowedTools',
        'Edit',
        'Write',
      ]),
    );
    expect(argv).toEqual(expect.arrayContaining(['--max-budget-usd', '2.5']));
    expect(argv).toEqual(
      expect.arrayContaining(['--setting-sources', 'project,local', '--strict-mcp-config']),
    );
    const mcpIndex = argv.indexOf('--mcp-config');
    expect(mcpIndex).not.toBe(-1);
    const mcpConfigPath = argv[mcpIndex + 1];
    if (!mcpConfigPath) throw new Error('expected --mcp-config to have a path argument');
    await expect(readFile(mcpConfigPath, 'utf8')).resolves.toBe(JSON.stringify({ mcpServers: {} }));
  });
});

describe('RP-619 G15 — exec mode fails closed on malformed stream JSON', () => {
  it('a malformed first line returns the untrusted exit, writes a bounded refusal digest and never relays the raw line', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const malformed = '{not-json-and-not-safe-to-relay}';
    const { attemptDir, configPath, env } = await fixture(`${malformed}\n`, { hold: true });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain(malformed);
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(Buffer.byteLength(rawDigest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(rawDigest).init).toEqual({ trusted: false, servers: [], count: 0 });
    expect(rawDigest).not.toContain(malformed);
  });
});

describe('RP-619 G15 — exec mode bounds one stream line before parsing it', () => {
  it('a newline-less line over 64 KiB kills a held producer before it can keep the attempt open', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const oversized = `unterminated-stream-${'x'.repeat(64 * 1024 + 1)}`;
    const { attemptDir, configPath, env } = await fixture(oversized, { hold: true });
    const started = Date.now();

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain('unterminated-stream');
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(Buffer.byteLength(rawDigest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(rawDigest).init).toEqual({ trusted: false, servers: [], count: 0 });
  });

  it('a watchdog-bounded newline-less producer returns refusal before the caller must terminate it', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const oversized = `unterminated-watchdog-${'x'.repeat(64 * 1024 + 1)}`;
    const { root, attemptDir, configPath, env } = await fixture(oversized, { hold: true });
    const pidMarker = path.join(root, 'claude.pid');
    let pid: number | undefined;

    try {
      const result = await invoke(
        ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
        { ...env, RUNNER_EXEC_PID_MARKER: pidMarker },
        1_000,
      );
      pid = Number(await readFile(pidMarker, 'utf8'));
      expect(Number.isInteger(pid)).toBe(true);
      expect(result.code).toBe(3);
    } finally {
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // The expected early-refusal path has already killed the fixture child.
        }
      }
    }
  });

  it('a finite line over 64 KiB returns the untrusted exit and leaves only a bounded refusal digest', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const oversized = JSON.stringify({
      type: 'system',
      subtype: 'init',
      mcp_servers: [],
      padding: 'x'.repeat(64 * 1024 + 1),
    });
    const { attemptDir, configPath, env } = await fixture(`${oversized}\n`);

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain(oversized);
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(Buffer.byteLength(rawDigest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(rawDigest).init).toEqual({ trusted: false, servers: [], count: 0 });
    expect(rawDigest).not.toContain('padding');
  });

  it('a line over 64 KiB returns the untrusted exit and leaves only a bounded refusal digest', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const oversized = JSON.stringify({
      type: 'system',
      subtype: 'init',
      mcp_servers: [],
      padding: 'x'.repeat(64 * 1024 + 1),
    });
    const { attemptDir, configPath, env } = await fixture(`${oversized}\n`, { hold: true });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain(oversized);
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(Buffer.byteLength(rawDigest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(rawDigest).init).toEqual({ trusted: false, servers: [], count: 0 });
    expect(rawDigest).not.toContain('padding');
  });
});

describe('RP-619 G15 — exec mode bounds retained stream events', () => {
  it('more than 10,000 small events refuse rather than accepting a late result beyond the retention cap', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const lateSubtype = 'late-result-must-not-be-accepted';
    const events = [
      { type: 'system', subtype: 'init', mcp_servers: [] },
      ...Array.from({ length: 10_001 }, (_, index) => ({
        type: 'assistant',
        message: { id: `small-${index}`, usage: { input_tokens: 1, output_tokens: 1 } },
      })),
      {
        type: 'result',
        subtype: lateSubtype,
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0.01,
        num_turns: 1,
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const { attemptDir, configPath, env } = await fixture(`${events}\n`);

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(Buffer.byteLength(rawDigest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(rawDigest).not.toContain(lateSubtype);
  });
});

describe('RP-619 G15 — exec mode rejects an unexpected live init event', () => {
  it('an unexpected init kills the fake Claude child, returns the distinct untrusted exit and records names without account data', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const account = 'x';
    const events = `${JSON.stringify({
      type: 'system',
      subtype: 'init',
      mcp_servers: [{ name: 'unexpected-mcp', account }],
      tools: [`mcp__private__${account}`],
    })}\n`;
    const { attemptDir, configPath, env } = await fixture(events, { hold: true });
    const started = Date.now();
    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );
    const elapsedMs = Date.now() - started;

    expect(result.code).toBe(3);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(result.stdout).not.toContain(account);
    expect(result.stdout).not.toContain('unexpected-mcp');

    const digest = JSON.parse(await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8'));
    expect(digest).toEqual(
      expect.objectContaining({ init: { trusted: false, servers: ['unexpected-mcp'], count: 1 } }),
    );
    expect(JSON.stringify(digest)).not.toContain('"account"');
  });
});

describe('RP-619 G15 — exec mode refuses a stream with no init event', () => {
  it('a non-init stream is stopped, returns the same untrusted exit and records no invented clean init', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({
      type: 'assistant',
      message: { id: 'first-message', usage: { input_tokens: 1, output_tokens: 1 } },
    })}\n`;
    const { attemptDir, configPath, env } = await fixture(events, { hold: true });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    const digest = JSON.parse(await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8'));
    expect(digest.init).toEqual({ trusted: false, servers: [], count: 0 });
  });
});

describe('RP-619 G15 — exec mode recognizes known hook lifecycle events before init', () => {
  it('accepts known hook lifecycle events before a trusted init while retaining only the trusted init and result usage', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const hookStartedSentinel = 'hook-started-detail-must-not-escape';
    const hookResponseSentinel = 'hook-response-detail-must-not-escape';
    const events = [
      {
        type: 'system',
        subtype: 'hook_started',
        hook_name: 'SessionStart',
        input: hookStartedSentinel,
      },
      {
        type: 'system',
        subtype: 'hook_response',
        hook_name: 'SessionStart',
        output: hookResponseSentinel,
      },
      { type: 'system', subtype: 'init', mcp_servers: [] },
      {
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 7, output_tokens: 10 },
        total_cost_usd: 0.01,
        num_turns: 1,
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const { attemptDir, configPath, env } = await fixture(`${events}\n`);

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(JSON.parse(rawDigest)).toEqual(
      expect.objectContaining({
        init: { trusted: true, servers: [], count: 0 },
        usage: expect.objectContaining({ source: 'result', input: 7, output: 10 }),
        subtype: 'success',
      }),
    );
    expect(rawDigest).not.toContain(hookStartedSentinel);
    expect(rawDigest).not.toContain(hookResponseSentinel);
    expect(rawDigest).not.toContain('hook_name');
  });

  it('refuses an unknown system subtype before a later trusted init', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const unknownSentinel = 'unknown-system-detail-must-not-escape';
    const events = [
      { type: 'system', subtype: 'hook_unrecognized', detail: unknownSentinel },
      { type: 'system', subtype: 'init', mcp_servers: [] },
      {
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 7, output_tokens: 10 },
        total_cost_usd: 0.01,
        num_turns: 1,
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const { attemptDir, configPath, env } = await fixture(`${events}\n`, { hold: true });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(JSON.parse(rawDigest).init).toEqual({ trusted: false, servers: [], count: 0 });
    expect(rawDigest).not.toContain(unknownSentinel);
  });
});

describe('RP-619 G15 — exec mode reduces a trusted completed stream', () => {
  it('a clean init and result write a bounded digest with usage and subtype while raw stream data never reaches stdout', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const rawSentinel = 'raw-stream-detail-must-not-escape';
    const rawFirst = `${rawSentinel}${'x'.repeat(35 * 1024)}`;
    const rawSecond = 'y'.repeat(35 * 1024);
    const events = [
      { type: 'system', subtype: 'init', mcp_servers: [], tools: ['mcp__not-for-digest'] },
      { type: 'assistant', message: { id: 'message-1', text: rawFirst } },
      { type: 'assistant', message: { id: 'message-2', text: rawSecond } },
      {
        type: 'result',
        subtype: 'success',
        usage: {
          input_tokens: 7,
          cache_creation_input_tokens: 8,
          cache_read_input_tokens: 9,
          output_tokens: 10,
        },
        total_cost_usd: 0.01,
        num_turns: 1,
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const { attemptDir, configPath, env } = await fixture(`${events}\n`);

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      env,
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stdout).not.toContain(rawSentinel);
    const rawDigest = await readFile(path.join(attemptDir, 'session-digest.json'), 'utf8');
    expect(Buffer.byteLength(rawDigest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(rawDigest)).toEqual(
      expect.objectContaining({
        init: { trusted: true, servers: [], count: 0 },
        usage: expect.objectContaining({
          source: 'result',
          input: 7,
          cacheCreation: 8,
          cacheRead: 9,
          output: 10,
        }),
        subtype: 'success',
      }),
    );
    expect(rawDigest).not.toContain(rawSentinel);
    expect(rawDigest).not.toContain('mcp__not-for-digest');
  });
});

describe('RP-619 G15 — exec mode gives Claude an isolated runner environment', () => {
  it('does not inherit ambient credentials, Claude or foreign Rig variables, while preserving the minimal execution context', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const environmentPath = path.join(root, 'claude-environment.json');
    const essentialPath = path.join(root, 'fake-bin');
    const essentialHome = path.join(root, 'fake-home');
    const essentialTmp = path.join(root, 'fake-tmp');

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      {
        ...env,
        CLAUDECODE: 'synthetic-claudecode',
        CLAUDE_TEST_SENTINEL: 'synthetic-claude-variable',
        RIG_FOREIGN_SENTINEL: 'synthetic-rig-variable',
        RIG_RUN_DIR: '/synthetic/foreign-run',
        PATH: essentialPath,
        HOME: essentialHome,
        TMPDIR: essentialTmp,
        LANG: 'C',
        GITHUB_TOKEN: ['synthetic', 'github', 'credential'].join('-'),
        JIRA_API_TOKEN: ['synthetic', 'jira', 'credential'].join('-'),
        AWS_SECRET_ACCESS_KEY: ['synthetic', 'aws', 'credential'].join('-'),
        RUNNER_EXEC_ENV: environmentPath,
      },
    );

    expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(environmentPath, 'utf8'))).toEqual({
      CLAUDECODE: null,
      CLAUDE_TEST_SENTINEL: null,
      RIG_FOREIGN_SENTINEL: null,
      RIG_RUN_DIR: attemptDir,
      PATH: essentialPath,
      HOME: essentialHome,
      TMPDIR: essentialTmp,
      LANG: 'C',
      GITHUB_TOKEN: null,
      JIRA_API_TOKEN: null,
      AWS_SECRET_ACCESS_KEY: null,
    });
  });

  it('preserves USER as the native authentication locator without inheriting the ambient environment', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const userPath = path.join(root, 'claude-user');
    const nativeAuthLocator = 'runner-exec-native-auth-locator';

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      {
        ...env,
        USER: nativeAuthLocator,
        RUNNER_EXEC_USER: userPath,
      },
    );

    expect(result.code).toBe(0);
    await expect(readFile(userPath, 'utf8')).resolves.toBe(nativeAuthLocator);
  });
});

describe('RP-619 P5 — exec mode reads claudeTokenFile at spawn time', () => {
  it('only the claude child receives the token from claudeTokenFile; an ambient CLAUDE_CODE_OAUTH_TOKEN never passes', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const tokenRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(tokenRoot);
    const tokenFile = path.join(tokenRoot, 'claude-oauth');
    // Assembled at runtime, and deliberately not a credential shape the
    // scanner recognises: a synthetic value the fake claude never prints,
    // only hashes (RUNNER_EXEC_OAUTH_PROBE above), and this test compares
    // by hash rather than asserting on the raw value anywhere.
    const fileToken = ['rp619', 'fake', 'claude', 'token', 'value'].join('-');
    const ambientToken = ['rp619', 'fake', 'ambient', 'token', 'value'].join('-');
    const fileTokenHash = createHash('sha256').update(fileToken).digest('hex');
    await writeFile(tokenFile, fileToken, { encoding: 'utf8', mode: 0o600 });
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;

    // Control, run first: no claudeTokenFile configured at all. An ambient
    // CLAUDE_CODE_OAUTH_TOKEN must never reach the child. This half already
    // passes today (`minimalChildEnv`'s allowlist has no such entry yet) —
    // it proves the probe mechanism itself works before the token-file half
    // below, which is the one this test is red for.
    const withoutTokenFile = await fixture(events, { config: SUCCESS_CONFIG });
    const ambientOnlyProbePath = path.join(withoutTokenFile.root, 'claude-oauth-probe.json');
    const ambientOnlyResult = await invoke(
      [
        'exec',
        '--attempt-dir',
        withoutTokenFile.attemptDir,
        '--config',
        withoutTokenFile.configPath,
        '--prompt',
        'x',
      ],
      {
        ...withoutTokenFile.env,
        CLAUDE_CODE_OAUTH_TOKEN: ambientToken,
        RUNNER_EXEC_OAUTH_PROBE: ambientOnlyProbePath,
      },
    );
    expect(ambientOnlyResult.code).toBe(0);
    expect(JSON.parse(await readFile(ambientOnlyProbePath, 'utf8'))).toEqual({
      set: false,
      sha256: null,
    });

    // A configured claudeTokenFile. Its content, and only its content, must
    // reach the claude child — never the ambient value.
    const withTokenFile = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: tokenFile },
    });
    const probePath = path.join(withTokenFile.root, 'claude-oauth-probe.json');
    const result = await invoke(
      [
        'exec',
        '--attempt-dir',
        withTokenFile.attemptDir,
        '--config',
        withTokenFile.configPath,
        '--prompt',
        'x',
      ],
      {
        ...withTokenFile.env,
        CLAUDE_CODE_OAUTH_TOKEN: ambientToken,
        RUNNER_EXEC_OAUTH_PROBE: probePath,
      },
    );
    expect(result.code).toBe(0);
    const probe = JSON.parse(await readFile(probePath, 'utf8'));
    expect(probe).toEqual({ set: true, sha256: fileTokenHash });
    // Never logged or printed, in either direction: neither value appears
    // anywhere the dispatcher or the fixture wrote.
    expect(result.stdout.includes(fileToken) || result.stdout.includes(ambientToken)).toBe(false);
    expect(result.stderr.includes(fileToken) || result.stderr.includes(ambientToken)).toBe(false);
    const digest = await readFile(
      path.join(withTokenFile.attemptDir, 'session-digest.json'),
      'utf8',
    );
    expect(digest.includes(fileToken) || digest.includes(ambientToken)).toBe(false);
  });

  it('refuses a group-readable or symlinked token file before spawning claude', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const tokenValue = ['rp619', 'fake', 'claude', 'token', 'value'].join('-');

    const groupReadableRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(groupReadableRoot);
    const groupReadableFile = path.join(groupReadableRoot, 'claude-oauth');
    await writeFile(groupReadableFile, tokenValue, { encoding: 'utf8', mode: 0o600 });
    await chmod(groupReadableFile, 0o640);
    const groupReadableMarker = path.join(groupReadableRoot, 'claude-spawned');
    const groupReadableFixture = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: groupReadableFile },
    });
    const groupReadableResult = await invoke(
      [
        'exec',
        '--attempt-dir',
        groupReadableFixture.attemptDir,
        '--config',
        groupReadableFixture.configPath,
        '--prompt',
        'x',
      ],
      { ...groupReadableFixture.env, RUNNER_EXEC_MARKER: groupReadableMarker },
    );
    expect.soft(groupReadableResult.code).toBe(2);
    // Scoped to the permission rule itself, not merely "exit 2" — an exit 2
    // from an unrelated cause (e.g. the config being otherwise rejected)
    // must not satisfy this test. `expect.soft` so this half's failure
    // never hides the symlink half's own failure below.
    expect.soft(groupReadableResult.stderr).toMatch(/mode|permission|0600/i);
    expect.soft(groupReadableResult.stdout.includes(tokenValue)).toBe(false);
    expect.soft(groupReadableResult.stderr.includes(tokenValue)).toBe(false);
    await expect(readFile(groupReadableMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const symlinkRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(symlinkRoot);
    const realTokenFile = path.join(symlinkRoot, 'claude-oauth-real');
    const linkedTokenFile = path.join(symlinkRoot, 'claude-oauth-link');
    await writeFile(realTokenFile, tokenValue, { encoding: 'utf8', mode: 0o600 });
    await symlink(realTokenFile, linkedTokenFile);
    const symlinkMarker = path.join(symlinkRoot, 'claude-spawned');
    const symlinkFixture = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: linkedTokenFile },
    });
    const symlinkResult = await invoke(
      [
        'exec',
        '--attempt-dir',
        symlinkFixture.attemptDir,
        '--config',
        symlinkFixture.configPath,
        '--prompt',
        'x',
      ],
      { ...symlinkFixture.env, RUNNER_EXEC_MARKER: symlinkMarker },
    );
    expect.soft(symlinkResult.code).toBe(2);
    // Scoped to the symlink rule itself, for the same reason as the
    // group-readable case above.
    expect.soft(symlinkResult.stderr).toMatch(/symlink|regular/i);
    expect.soft(symlinkResult.stdout.includes(tokenValue)).toBe(false);
    expect.soft(symlinkResult.stderr.includes(tokenValue)).toBe(false);
    await expect(readFile(symlinkMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a zero-byte or multi-line claudeTokenFile before spawning claude', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const tokenValue = ['rp619', 'fake', 'claude', 'token', 'value'].join('-');

    const emptyRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(emptyRoot);
    const emptyFile = path.join(emptyRoot, 'claude-oauth');
    await writeFile(emptyFile, '', { encoding: 'utf8', mode: 0o600 });
    const emptyMarker = path.join(emptyRoot, 'claude-spawned');
    const emptyFixture = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: emptyFile },
    });
    const emptyResult = await invoke(
      [
        'exec',
        '--attempt-dir',
        emptyFixture.attemptDir,
        '--config',
        emptyFixture.configPath,
        '--prompt',
        'x',
      ],
      { ...emptyFixture.env, RUNNER_EXEC_MARKER: emptyMarker },
    );
    expect.soft(emptyResult.code).toBe(2);
    expect.soft(emptyResult.stderr).toMatch(/empty|non-empty|line/i);
    await expect(readFile(emptyMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const multiLineRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(multiLineRoot);
    const multiLineFile = path.join(multiLineRoot, 'claude-oauth');
    await writeFile(multiLineFile, `${tokenValue}\n${tokenValue}`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    const multiLineMarker = path.join(multiLineRoot, 'claude-spawned');
    const multiLineFixture = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: multiLineFile },
    });
    const multiLineResult = await invoke(
      [
        'exec',
        '--attempt-dir',
        multiLineFixture.attemptDir,
        '--config',
        multiLineFixture.configPath,
        '--prompt',
        'x',
      ],
      { ...multiLineFixture.env, RUNNER_EXEC_MARKER: multiLineMarker },
    );
    expect.soft(multiLineResult.code).toBe(2);
    expect.soft(multiLineResult.stderr).toMatch(/single|line/i);
    expect.soft(multiLineResult.stdout.includes(tokenValue)).toBe(false);
    expect.soft(multiLineResult.stderr.includes(tokenValue)).toBe(false);
    await expect(readFile(multiLineMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a claudeTokenFile containing a NUL byte before spawning claude, without echoing it', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const nulRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(nulRoot);
    const nulTokenFile = path.join(nulRoot, 'claude-oauth');
    // Assembled at runtime, harmless synthetic text with an embedded NUL byte
    // in the middle — never logged, only checked for absence below.
    const base = ['rp619', 'fake', 'claude', 'nul', 'token', 'value'].join('-');
    const tokenValue = `${base.slice(0, 10)}\u0000${base.slice(10)}`;
    await writeFile(nulTokenFile, tokenValue, { encoding: 'utf8', mode: 0o600 });
    const nulFixture = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: nulTokenFile },
    });
    const nulMarker = path.join(nulRoot, 'claude-spawned');

    const nulResult = await invoke(
      [
        'exec',
        '--attempt-dir',
        nulFixture.attemptDir,
        '--config',
        nulFixture.configPath,
        '--prompt',
        'x',
      ],
      { ...nulFixture.env, RUNNER_EXEC_MARKER: nulMarker },
    );

    expect(nulResult.code).toBe(2);
    await expect(readFile(nulMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    // No substring of the synthetic value longer than 3 characters may reach
    // stderr — a fragment that straddles the embedded NUL is skipped: a raw
    // NUL never appears verbatim in printed text, so it could never match
    // anyway and would only produce a false pass.
    for (let i = 0; i + 4 <= tokenValue.length; i += 1) {
      const fragment = tokenValue.slice(i, i + 4);
      if (fragment.includes('\u0000')) continue;
      expect(nulResult.stderr).not.toContain(fragment);
    }
  });

  it('refuses invalid private token stdin before spawning Claude, without echoing it', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] }) + '\n';
    const base = ['rp619', 'fake', 'stdin', 'token', 'value'].join('-');
    const nul = base.slice(0, 9) + '\u0000' + base.slice(9);
    const cases = [
      { name: 'empty', value: '' },
      { name: 'multi-line', value: base + '\n' + base },
      { name: 'NUL control byte', value: nul },
      { name: 'over 8 KiB', value: 'x'.repeat(8 * 1024 + 1) },
    ];

    for (const testCase of cases) {
      const tokenFixture = await fixture(events);
      const marker = path.join(tokenFixture.root, 'claude-' + testCase.name + '-spawned');
      const promptFile = path.join(tokenFixture.attemptDir, 'runner-prompt.txt');
      await mkdir(tokenFixture.attemptDir, { recursive: true });
      await writeFile(promptFile, 'x', { encoding: 'utf8', mode: 0o600 });

      const result = await invokeWithStdin(
        [
          'exec',
          '--token-stdin',
          '--attempt-dir',
          tokenFixture.attemptDir,
          '--config',
          tokenFixture.configPath,
          '--prompt-file',
          promptFile,
        ],
        { ...tokenFixture.env, RUNNER_EXEC_MARKER: marker },
        testCase.value,
      );

      expect.soft(result.code, testCase.name).toBe(2);
      expect.soft(result.stderr, testCase.name).toContain('refusing invalid Claude token input');
      if (testCase.value !== '') {
        expect.soft(result.stdout, testCase.name).not.toContain(testCase.value);
        expect.soft(result.stderr, testCase.name).not.toContain(testCase.value);
      }
      await expect(readFile(marker, 'utf8'), testCase.name).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  });

  it('refuses private token stdin when the runner config does not opt into claudeTokenFile', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] }) + '\n';
    const token = ['rp619', 'fake', 'stdin', 'opt-in', 'token'].join('-');
    const tokenFixture = await fixture(events);
    const marker = path.join(tokenFixture.root, 'claude-spawned');
    const promptFile = path.join(tokenFixture.attemptDir, 'runner-prompt.txt');
    await mkdir(tokenFixture.attemptDir, { recursive: true });
    await writeFile(promptFile, 'x', { encoding: 'utf8', mode: 0o600 });

    const result = await invokeWithStdin(
      [
        'exec',
        '--token-stdin',
        '--attempt-dir',
        tokenFixture.attemptDir,
        '--config',
        tokenFixture.configPath,
        '--prompt-file',
        promptFile,
      ],
      { ...tokenFixture.env, RUNNER_EXEC_MARKER: marker },
      token,
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('refusing invalid Claude token input');
    expect(result.stdout).not.toContain(token);
    expect(result.stderr).not.toContain(token);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(path.join(tokenFixture.attemptDir, 'session-digest.json'), 'utf8'),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('passes a CRLF-terminated token without the carriage return', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const crlfRoot = await mkdtemp(path.join(tmpdir(), 'runner-exec-token-'));
    roots.push(crlfRoot);
    const crlfTokenFile = path.join(crlfRoot, 'claude-oauth');
    const fileToken = ['rp619', 'fake', 'claude', 'crlf', 'token'].join('-');
    const expectedHash = createHash('sha256').update(fileToken).digest('hex');
    await writeFile(crlfTokenFile, `${fileToken}\r\n`, { encoding: 'utf8', mode: 0o600 });
    const crlfFixture = await fixture(events, {
      config: { ...SUCCESS_CONFIG, claudeTokenFile: crlfTokenFile },
    });
    const probePath = path.join(crlfRoot, 'claude-oauth-probe.json');

    const result = await invoke(
      [
        'exec',
        '--attempt-dir',
        crlfFixture.attemptDir,
        '--config',
        crlfFixture.configPath,
        '--prompt',
        'x',
      ],
      { ...crlfFixture.env, RUNNER_EXEC_OAUTH_PROBE: probePath },
    );

    expect(result.code).toBe(0);
    const probe = JSON.parse(await readFile(probePath, 'utf8'));
    expect(probe).toEqual({ set: true, sha256: expectedHash });
  });
});

describe('RP-619 security — exec mode carries private prompts outside argv', () => {
  it('passes the exact private prompt over stdin while neither the spawned Claude argv nor the dispatcher command line contains it', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const privatePrompt = 'private tracker body: account notes that must not enter argv';
    const promptFile = path.join(attemptDir, 'runner-prompt.txt');
    const argvPath = path.join(root, 'claude-argv.json');
    const stdinPath = path.join(root, 'claude-stdin.txt');
    await mkdir(attemptDir, { recursive: true });
    await writeFile(promptFile, privatePrompt, { encoding: 'utf8', mode: 0o600 });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt-file', promptFile],
      { ...env, RUNNER_EXEC_ARGV: argvPath, RUNNER_EXEC_STDIN: stdinPath },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(privatePrompt);
    const argv = JSON.parse(await readFile(argvPath, 'utf8')) as string[];
    expect(argv).not.toContain(privatePrompt);
    expect(argv.join('\u0000')).not.toContain(privatePrompt);
    await expect(readFile(stdinPath, 'utf8')).resolves.toBe(privatePrompt);
  });
});

describe('RP-619 security — exec mode confines private prompt files to the owned attempt', () => {
  it('refuses a prompt file outside the attempt directory before spawning Claude and names the containment failure', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const outsidePrompt = path.join(root, 'outside-prompt.txt');
    const marker = path.join(root, 'claude-spawned');
    await writeFile(outsidePrompt, 'private prompt outside the attempt', {
      encoding: 'utf8',
      mode: 0o600,
    });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt-file', outsidePrompt],
      { ...env, RUNNER_EXEC_MARKER: marker },
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/prompt.*attempt|attempt.*prompt/i);
    expect(result.stdout).not.toContain('private prompt outside the attempt');
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses an attempt-local symlink before spawning Claude and names the regular-file failure', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const outsidePrompt = path.join(root, 'outside-prompt.txt');
    const linkedPrompt = path.join(attemptDir, 'linked-prompt.txt');
    const marker = path.join(root, 'claude-spawned');
    await mkdir(attemptDir, { recursive: true });
    await writeFile(outsidePrompt, 'private prompt through symlink', {
      encoding: 'utf8',
      mode: 0o600,
    });
    await symlink(outsidePrompt, linkedPrompt);

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt-file', linkedPrompt],
      { ...env, RUNNER_EXEC_MARKER: marker },
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/prompt.*regular|regular.*prompt/i);
    expect(result.stdout).not.toContain('private prompt through symlink');
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a prompt file over 64 KiB before spawning Claude without relaying its contents', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const promptFile = path.join(attemptDir, 'oversized-prompt.txt');
    const marker = path.join(root, 'claude-spawned');
    const privatePrefix = 'private-prompt-over-bound';
    await mkdir(attemptDir, { recursive: true });
    await writeFile(promptFile, `${privatePrefix}${'x'.repeat(64 * 1024)}`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt-file', promptFile],
      { ...env, RUNNER_EXEC_MARKER: marker },
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/prompt.*(?:64|size|bound)|(?:64|size|bound).*prompt/i);
    expect(result.stdout).not.toContain(privatePrefix);
    expect(result.stderr).not.toContain(privatePrefix);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
