import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G15 — live Claude stream gate, run only against a test-owned fake
 * executable. The CLI contract deliberately has a small surface:
 *
 *   node claude-dispatch.mjs exec --attempt-dir <dir> --config <runner.json>
 *     --prompt <text>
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

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

type Run = { code: number; stdout: string; stderr: string };
const invoke = (args: string[], env: NodeJS.ProcessEnv, timeout?: number): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [dispatch, ...args],
      { env, maxBuffer: 128 * 1024, timeout },
      (error, stdout, stderr) => {
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      },
    );
  });

const SUCCESS_CONFIG = { permissionMode: 'acceptEdits', maxTurns: 1, allowedMcpServers: [] };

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
    `import { readFileSync, writeFileSync } from 'node:fs';\nif (process.env.RUNNER_EXEC_MARKER) writeFileSync(process.env.RUNNER_EXEC_MARKER, 'spawned');\nif (process.env.RUNNER_EXEC_PID_MARKER) writeFileSync(process.env.RUNNER_EXEC_PID_MARKER, String(process.pid));\nif (process.env.RUNNER_EXEC_ARGV) writeFileSync(process.env.RUNNER_EXEC_ARGV, JSON.stringify(process.argv.slice(2)));\nif (process.env.RUNNER_EXEC_ENV) writeFileSync(process.env.RUNNER_EXEC_ENV, JSON.stringify({ CLAUDECODE: process.env.CLAUDECODE ?? null, CLAUDE_TEST_SENTINEL: process.env.CLAUDE_TEST_SENTINEL ?? null, RIG_FOREIGN_SENTINEL: process.env.RIG_FOREIGN_SENTINEL ?? null, RIG_RUN_DIR: process.env.RIG_RUN_DIR ?? null }));\nprocess.stdout.write(readFileSync(process.env.RUNNER_EXEC_EVENTS_FILE, 'utf8'));${hold ? 'setInterval(() => {}, 1000);' : ''}`,
    'utf8',
  );
  await writeFile(
    preload,
    `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst childProcess = require('node:child_process');\nconst originalSpawn = childProcess.spawn;\nconst fixtureScript = process.env.RUNNER_EXEC_FIXTURE_SCRIPT;\nchildProcess.spawn = (command, args, options) => command === 'claude' ? originalSpawn(process.execPath, [fixtureScript, ...args], options) : originalSpawn(command, args, options);\nsyncBuiltinESMExports();\n`,
    'utf8',
  );
  // Forward slashes and quotes are required in NODE_OPTIONS on Windows.
  const preloadForOptions = preload.replace(/\\/g, '/');
  const nodeOptions = [process.env.NODE_OPTIONS, `--import "${preloadForOptions}"`]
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
  it('invalid CLI arguments exit 2 and leave the test-owned Claude executable unspawned', async () => {
    const { root, attemptDir, env } = await fixture('');
    const marker = path.join(root, 'claude-spawned');

    const result = await invoke(['exec', '--attempt-dir', attemptDir], {
      ...env,
      RUNNER_EXEC_MARKER: marker,
    });

    expect(result.code).toBe(2);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an invalid runner config exits 2 and leaves the test-owned Claude executable unspawned', async () => {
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
});

describe('RP-619 G15 — exec mode uses the hardened builder argv', () => {
  it('the spawned Claude process receives the configured ceiling, permission mode, allowlist and strict empty MCP configuration', async () => {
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
  it('a malformed first line returns the untrusted exit, writes a bounded refusal digest and never relays the raw line', async () => {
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
  it('a newline-less line over 64 KiB kills a held producer before it can keep the attempt open', async () => {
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

  it('a watchdog-bounded newline-less producer returns refusal before the caller must terminate it', async () => {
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

  it('a finite line over 64 KiB returns the untrusted exit and leaves only a bounded refusal digest', async () => {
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

  it('a line over 64 KiB returns the untrusted exit and leaves only a bounded refusal digest', async () => {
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
  it('more than 10,000 small events refuse rather than accepting a late result beyond the retention cap', async () => {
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
  it('an unexpected init kills the fake Claude child, returns the distinct untrusted exit and records names without account data', async () => {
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
  it('a non-init stream is stopped, returns the same untrusted exit and records no invented clean init', async () => {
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
  it('accepts known hook lifecycle events before a trusted init while retaining only the trusted init and result usage', async () => {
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

  it('refuses an unknown system subtype before a later trusted init', async () => {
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
  it('a clean init and result write a bounded digest with usage and subtype while raw stream data never reaches stdout', async () => {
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
  it('does not inherit Claude or foreign Rig variables, while assigning the attempt run directory', async () => {
    const events = `${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] })}\n`;
    const { root, attemptDir, configPath, env } = await fixture(events);
    const environmentPath = path.join(root, 'claude-environment.json');

    const result = await invoke(
      ['exec', '--attempt-dir', attemptDir, '--config', configPath, '--prompt', 'x'],
      {
        ...env,
        CLAUDECODE: 'synthetic-claudecode',
        CLAUDE_TEST_SENTINEL: 'synthetic-claude-variable',
        RIG_FOREIGN_SENTINEL: 'synthetic-rig-variable',
        RIG_RUN_DIR: '/synthetic/foreign-run',
        RUNNER_EXEC_ENV: environmentPath,
      },
    );

    expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(environmentPath, 'utf8'))).toEqual({
      CLAUDECODE: null,
      CLAUDE_TEST_SENTINEL: null,
      RIG_FOREIGN_SENTINEL: null,
      RIG_RUN_DIR: attemptDir,
    });
  });
});
