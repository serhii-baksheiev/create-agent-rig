import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 group G2 (argv) and G3 (init check) — `runner/claude-dispatch.mjs`
 * (plan section 1, "scripts/runner/claude-dispatch.mjs"). This module does
 * not exist yet; every test here imports it fresh, inside the test body, so
 * one missing-module failure never hides the others.
 *
 * Pinned surface this file requires:
 *   buildClaudeArgv(config, { prompt, mcpConfigPath }) -> string[]
 *     (throws an Error whose message is 'invalid-permission-mode' when
 *     config.permissionMode is anything other than 'acceptEdits' or 'auto' —
 *     this is the dispatch builder's own defence in depth, independent of
 *     `loadRunnerConfig`'s refusal of the same shape)
 *   argvDigest(argv: string[]) -> string
 *   inspectInit(event, allowedServers: string[]) ->
 *     { trusted: boolean, servers: string[], count: number }
 *
 * MCP isolation (controller decision, Jira RP-619 c25567): the dispatch argv
 * carries `--setting-sources project,local --strict-mcp-config --mcp-config
 * <path to a file containing {"mcpServers":{}}>` as defence in depth; the
 * init-event check below is the mechanism that actually decides trust.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const dispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'claude-dispatch.mjs')).href;
const load = () => import(dispatchModuleUrl);

/** A validated runner.json shape (loadRunnerConfig's own output shape, G1). */
const CONFIG = {
  permissionMode: 'acceptEdits' as const,
  allowedTools: ['Edit', 'Write', 'Bash(git status:*)'],
  timeoutS: 600,
  graceS: 20,
  maxTurns: 10,
  maxBudgetUsd: null,
  checkTimeoutS: 300,
  maxAttemptsPerRun: 1,
  allowedMcpServers: [] as string[],
  allow: [] as string[],
};

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

/** A real file holding the empty MCP server set the controller's decision names. */
const emptyMcpConfigPath = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rig-runner-dispatch-'));
  tempRoots.push(dir);
  const file = path.join(dir, 'mcp-empty.json');
  await writeFile(file, JSON.stringify({ mcpServers: {} }), 'utf8');
  return file;
};

describe('RP-619 G2 — buildClaudeArgv assembles the dispatch argv by hand-written contract', () => {
  it('argv carries -p, stream-json --verbose, --max-turns, the permission mode, the allowlist and the empty MCP config', async () => {
    const { buildClaudeArgv } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    const argv = buildClaudeArgv(CONFIG, { prompt: 'do the thing', mcpConfigPath });

    expect(argv).toEqual([
      '-p',
      'do the thing',
      '--output-format',
      'stream-json',
      '--verbose',
      '--max-turns',
      '10',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Edit',
      'Write',
      'Bash(git status:*)',
      '--setting-sources',
      'project,local',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfigPath,
    ]);
  });
});

describe('RP-619 G2 — buildClaudeArgv refuses an unsafe permission mode, whatever the config says', () => {
  it('argv never contains bypassPermissions or a dangerously-skip flag, whatever the config says', async () => {
    const { buildClaudeArgv } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    // 1. the mode the spec names as forbidden
    expect(() =>
      buildClaudeArgv(
        { ...CONFIG, permissionMode: 'bypassPermissions' },
        {
          prompt: 'x',
          mcpConfigPath,
        },
      ),
    ).toThrow('invalid-permission-mode');

    // 2. a nonsense value shaped like a flag rather than a mode name
    expect(() =>
      buildClaudeArgv(
        { ...CONFIG, permissionMode: '--dangerously-skip-permissions' },
        {
          prompt: 'x',
          mcpConfigPath,
        },
      ),
    ).toThrow('invalid-permission-mode');

    // 3. a valid mode alongside an extra field trying to smuggle the same
    // intent in under a different key — buildClaudeArgv reads only the
    // closed set of config keys, so this key is never consulted and the
    // resulting argv is the same as if it had not been present at all.
    const argv = buildClaudeArgv(
      { ...CONFIG, permissionMode: 'acceptEdits', dangerouslySkipPermissions: true },
      { prompt: 'x', mcpConfigPath },
    );
    const joined = argv.join(' ');
    expect(joined).not.toContain('bypassPermissions');
    expect(joined).not.toContain('dangerously-skip');
  });
});

describe('RP-619 G2 — argvDigest is a stable, independent fingerprint of one argv array', () => {
  it('argvDigest is stable for one argv and differs for another', async () => {
    const { buildClaudeArgv, argvDigest } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    const sameOne = buildClaudeArgv(CONFIG, { prompt: 'do the thing', mcpConfigPath });
    const sameTwo = buildClaudeArgv(CONFIG, { prompt: 'do the thing', mcpConfigPath });
    const different = buildClaudeArgv(CONFIG, { prompt: 'do a different thing', mcpConfigPath });

    expect(argvDigest(sameOne)).toBe(argvDigest(sameTwo));
    expect(argvDigest(sameOne)).not.toBe(argvDigest(different));
  });
});

// Real init-event shape (names, not reduced counts): `mcp_servers` is an
// array of `{ name, status }` objects and `tools` an array of tool-name
// strings — taken from `tools/experiments/rp615/sanitize-check.mjs`'s own
// synthetic fixture, which exercises the same field names a live Claude Code
// `system`/`init` event carries before RP-615's reduction strips them.
const initEvent = (overrides: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'init',
  model: 'claude-opus-5-5',
  permissionMode: 'acceptEdits',
  mcp_servers: [],
  tools: [],
  ...overrides,
});

describe('RP-619 G3 — inspectInit names an MCP server the attempt did not allow', () => {
  it('an init event with an unexpected MCP server is untrusted and names it', async () => {
    const { inspectInit } = await load();

    const event = initEvent({ mcp_servers: [{ name: 'rogue-server', status: 'connected' }] });
    const result = inspectInit(event, []);

    expect(result).toEqual({ trusted: false, servers: ['rogue-server'], count: 1 });
  });
});

describe('RP-619 G3 — inspectInit passes a clean init event', () => {
  it('an init event with no MCP server passes', async () => {
    const { inspectInit } = await load();

    const event = initEvent({ mcp_servers: [] });
    const result = inspectInit(event, []);

    expect(result).toEqual({ trusted: true, servers: [], count: 0 });
  });
});

describe('RP-619 G3 — inspectInit treats an unreadable init signal as untrusted, never as a pass', () => {
  it('a missing init event, a non-init event, or a missing mcp_servers field is untrusted', async () => {
    const { inspectInit } = await load();

    const missing = inspectInit(null, []);
    expect(missing).toEqual({ trusted: false, servers: [], count: 0 });

    const nonInit = inspectInit({ type: 'system', subtype: 'result' }, []);
    expect(nonInit).toEqual({ trusted: false, servers: [], count: 0 });

    const noField = inspectInit({ type: 'system', subtype: 'init' }, []);
    expect(noField).toEqual({ trusted: false, servers: [], count: 0 });
  });
});

describe('RP-619 G3 — inspectInit never carries tool or account fields into the journal', () => {
  it('the result carries server names and a count, never tools or account fields', async () => {
    const { inspectInit } = await load();

    // Deliberately rich fixture (c25547: "the journal stores server names
    // and counts only. Never tool lists or account details.") — tools,
    // an email-like field and model info, alongside the one allowed server.
    const event = initEvent({
      model: 'claude-opus-5-5',
      tools: ['Bash', 'Edit', 'mcp__allowed-server__search'],
      mcp_servers: [{ name: 'allowed-server', status: 'connected' }],
      userEmail: 'operator@example.com',
    });

    const result = inspectInit(event, ['allowed-server']);

    expect(result).toEqual({ trusted: true, servers: ['allowed-server'], count: 1 });
    expect(Object.keys(result).sort()).toEqual(['count', 'servers', 'trusted']);
  });
});
