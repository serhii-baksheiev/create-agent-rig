/**
 * Claude Code dispatch argv, digest, init-event inspection and usage/ceiling
 * checks (RP-619 plan section 1, groups G2-G4). This module only assembles
 * the argv and interprets streamed events; it does not spawn anything itself.
 *
 * Pinned by `test/template/runner-dispatch.test.ts` (absent in a generated
 * rig):
 *   › "argv carries -p, stream-json --verbose, --max-turns, the permission
 *     mode, the allowlist and the empty MCP config"
 *   › "argv never contains bypassPermissions or a dangerously-skip flag,
 *     whatever the config says"
 *   › "argv omits --allowedTools when the allowlist is empty, and never
 *     lets the next flag become its value"
 *   › "argv carries --max-budget-usd only when maxBudgetUsd is set to a
 *     positive number"
 *   › "argvDigest is stable for one argv and differs for another"
 *   › "an init event with an unexpected MCP server is untrusted and names it"
 *   › "an init event with no MCP server passes"
 *   › "a missing init event, a non-init event, or a missing mcp_servers
 *     field is untrusted"
 *   › "an mcp_servers entry without a string name makes the init event
 *     untrusted"
 *   › "the result carries server names and a count, never tools or account
 *     fields"
 *   › "usage comes from the result event when there is one"
 *   › "with no result event, duplicate assistant message ids count once,
 *     tagged stream-partial, output marked as a lower bound"
 *   › "an assistant event with an id but no usage is skipped, not thrown on"
 *   › "no events at all is source none, never zero usage that looks
 *     measured"
 *   › "missing token fields count as absent, never NaN"
 *   › "a turn count over maxTurns or a cost over maxBudgetUsd is reported
 *     exceeded; a stream-partial lower bound under the ceiling is
 *     ceiling-unverified, not exceeded"
 *   › "usage with source none is never read as within the ceiling"
 */

import { createHash } from 'node:crypto';
import { ALLOWED_PERMISSION_MODES } from './config.mjs';

const MAX_EVENTS_READ = 10000;

/**
 * @param {{ permissionMode: string, maxTurns: number, allowedTools: string[], maxBudgetUsd: number | null }} config
 * @param {{ prompt: string, mcpConfigPath: string }} options
 * @returns {string[]}
 */
export function buildClaudeArgv(config, { prompt, mcpConfigPath }) {
  if (!ALLOWED_PERMISSION_MODES.includes(config.permissionMode)) {
    throw new Error('invalid-permission-mode');
  }

  const argv = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    String(config.maxTurns),
    '--permission-mode',
    config.permissionMode,
  ];

  // An empty allowlist omits the flag entirely.
  if (config.allowedTools.length > 0) {
    argv.push('--allowedTools', ...config.allowedTools);
  }

  argv.push(
    '--setting-sources',
    'project,local',
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfigPath,
  );

  if (typeof config.maxBudgetUsd === 'number' && config.maxBudgetUsd > 0) {
    argv.push('--max-budget-usd', String(config.maxBudgetUsd));
  }

  return argv;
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

  const entries = event.mcp_servers;
  const servers = [];
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null && typeof entry.name === 'string') {
      servers.push(entry.name);
    }
  }

  return {
    trusted:
      servers.length === entries.length && servers.every((name) => allowedServers.includes(name)),
    servers,
    count: entries.length,
  };
}

const finiteOrZero = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * @param {Record<string, number>} usage
 * @returns {{ input: number, cacheCreation: number, cacheRead: number, output: number }}
 */
function tokenCounts(usage) {
  return {
    input: finiteOrZero(usage.input_tokens),
    cacheCreation: finiteOrZero(usage.cache_creation_input_tokens),
    cacheRead: finiteOrZero(usage.cache_read_input_tokens),
    output: finiteOrZero(usage.output_tokens),
  };
}

/**
 * Prefers the `result` event's own usage; with no result event, de-duplicates
 * `assistant` events by `message.id` and sums what is left, tagged as a
 * stream-partial lower bound.
 *
 * @param {unknown[]} events
 * @returns {{ source: 'result' | 'stream-partial' | 'none', input?: number,
 *   cacheCreation?: number, cacheRead?: number, output?: number,
 *   outputIsLowerBound?: boolean, costUsd?: number, numTurns?: number,
 *   subtype?: string }}
 */
export function usageOf(events) {
  const capped = events.length > MAX_EVENTS_READ ? events.slice(-MAX_EVENTS_READ) : events;

  let resultEvent;
  const assistantUsageById = new Map();

  for (const event of capped) {
    if (typeof event !== 'object' || event === null) continue;
    if (event.type === 'result' && !resultEvent) {
      resultEvent = event;
    } else if (
      event.type === 'assistant' &&
      typeof event.message === 'object' &&
      event.message !== null &&
      typeof event.message.id === 'string' &&
      typeof event.message.usage === 'object' &&
      event.message.usage !== null
    ) {
      assistantUsageById.set(event.message.id, event.message.usage);
    }
  }

  if (resultEvent) {
    const usage = resultEvent.usage ?? {};
    return {
      source: 'result',
      ...tokenCounts(usage),
      outputIsLowerBound: false,
      costUsd: resultEvent.total_cost_usd,
      numTurns: resultEvent.num_turns,
      subtype: resultEvent.subtype,
    };
  }

  if (assistantUsageById.size === 0) {
    return { source: 'none' };
  }

  let input = 0;
  let cacheCreation = 0;
  let cacheRead = 0;
  let output = 0;
  for (const usage of assistantUsageById.values()) {
    const counts = tokenCounts(usage);
    input += counts.input;
    cacheCreation += counts.cacheCreation;
    cacheRead += counts.cacheRead;
    output += counts.output;
  }

  return { source: 'stream-partial', input, cacheCreation, cacheRead, output, outputIsLowerBound: true };
}

/**
 * Controller decision 9 (Jira c25567): a stream-partial lower bound under
 * the ceiling is reported `ceiling-unverified`, not exceeded; `usageOf`'s
 * `source: 'none'` is reported `usage-unknown`, never read as within it.
 *
 * @param {{ source: string, outputIsLowerBound?: boolean, numTurns?: number, costUsd?: number }} usage
 * @param {{ maxTurns: number, maxBudgetUsd: number | null }} config
 * @returns {{ exceeded: boolean, reason: string | null }}
 */
export function exceedsCeiling(usage, config) {
  if (usage.source === 'none') {
    return { exceeded: true, reason: 'usage-unknown' };
  }

  if (typeof usage.numTurns === 'number' && usage.numTurns > config.maxTurns) {
    return { exceeded: true, reason: 'max-turns-exceeded' };
  }

  if (
    typeof config.maxBudgetUsd === 'number' &&
    config.maxBudgetUsd > 0 &&
    typeof usage.costUsd === 'number' &&
    usage.costUsd > config.maxBudgetUsd
  ) {
    return { exceeded: true, reason: 'budget-exceeded' };
  }

  if (usage.outputIsLowerBound) {
    return { exceeded: false, reason: 'ceiling-unverified' };
  }

  return { exceeded: false, reason: null };
}
