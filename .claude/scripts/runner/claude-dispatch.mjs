/**
 * Claude Code dispatch argv, digest and init-event inspection (RP-619 plan
 * section 1, groups G2+G3). This module only assembles the argv and reads
 * one streamed event; it does not spawn anything itself.
 *
 * Pinned by `test/template/runner-dispatch.test.ts` (absent in a generated
 * rig):
 *   › "argv carries -p, stream-json --verbose, --max-turns, the permission
 *     mode, the allowlist and the empty MCP config"
 *   › "argv never contains bypassPermissions or a dangerously-skip flag,
 *     whatever the config says"
 *   › "argvDigest is stable for one argv and differs for another"
 *   › "an init event with an unexpected MCP server is untrusted and names it"
 *   › "an init event with no MCP server passes"
 *   › "a missing init event, a non-init event, or a missing mcp_servers
 *     field is untrusted"
 *   › "the result carries server names and a count, never tools or account
 *     fields"
 */

import { createHash } from 'node:crypto';
import { ALLOWED_PERMISSION_MODES } from './config.mjs';

/**
 * @param {{ permissionMode: string, maxTurns: number, allowedTools: string[] }} config
 * @param {{ prompt: string, mcpConfigPath: string }} options
 * @returns {string[]}
 */
export function buildClaudeArgv(config, { prompt, mcpConfigPath }) {
  if (!ALLOWED_PERMISSION_MODES.includes(config.permissionMode)) {
    throw new Error('invalid-permission-mode');
  }

  return [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    String(config.maxTurns),
    '--permission-mode',
    config.permissionMode,
    '--allowedTools',
    ...config.allowedTools,
    '--setting-sources',
    'project,local',
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfigPath,
  ];
}

/**
 * @param {string[]} argv
 * @returns {string}
 */
export function argvDigest(argv) {
  return createHash('sha256').update(JSON.stringify(argv)).digest('hex');
}

/**
 * @param {unknown} event
 * @param {string[]} allowedServers
 * @returns {{ trusted: boolean, servers: string[], count: number }}
 */
export function inspectInit(event, allowedServers) {
  const untrusted = { trusted: false, servers: [], count: 0 };

  if (
    typeof event !== 'object' ||
    event === null ||
    event.type !== 'system' ||
    event.subtype !== 'init' ||
    !Array.isArray(event.mcp_servers)
  ) {
    return untrusted;
  }

  const servers = event.mcp_servers
    .filter((entry) => typeof entry === 'object' && entry !== null && typeof entry.name === 'string')
    .map((entry) => entry.name);

  return {
    trusted: servers.every((name) => allowedServers.includes(name)),
    servers,
    count: servers.length,
  };
}
