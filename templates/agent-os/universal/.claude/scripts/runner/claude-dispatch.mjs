/**
 * Claude Code dispatch argv, digest, init-event inspection and usage/ceiling
 * checks (RP-619 plan section 1, groups G2-G4). The exported helpers assemble
 * argv and interpret streamed events; the `exec` CLI below spawns the Claude
 * child only after validating its small CLI surface. Its live-stream behavior
 * is pinned by `test/template/runner-exec.test.ts` (G15).
 *
 * Pinned by `test/template/runner-dispatch.test.ts` (absent in a generated
 * rig):
 *   › "argv carries print-mode -p without raw prompt text, stream-json
 *     --verbose, --max-turns, the permission mode, the allowlist and the empty
 *     MCP config"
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
import { spawn } from 'node:child_process';
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_PERMISSION_MODES, loadRunnerConfig } from './config.mjs';

const MAX_EVENTS_READ = 10000;
const MAX_STREAM_LINE_BYTES = 64 * 1024;
const MAX_PROMPT_BYTES = 64 * 1024;
const UNTRUSTED_INIT = { trusted: false, servers: [], count: 0 };

/**
 * @param {{ permissionMode: string, maxTurns: number, allowedTools: string[], maxBudgetUsd: number | null }} config
 * @param {{ mcpConfigPath: string }} options
 * @returns {string[]}
 */
export function buildClaudeArgv(config, { mcpConfigPath }) {
  if (!ALLOWED_PERMISSION_MODES.includes(config.permissionMode)) {
    throw new Error('invalid-permission-mode');
  }

  const argv = [
    '-p',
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

const readAttemptPrompt = async (attemptDir, promptFile) => {
  const promptStat = await lstat(promptFile);
  if (!promptStat.isFile() || promptStat.isSymbolicLink()) {
    throw new Error('prompt-must-be-regular-file');
  }

  const [attemptPath, promptPath] = await Promise.all([realpath(attemptDir), realpath(promptFile)]);
  const promptRelative = relative(attemptPath, promptPath);
  if (
    promptRelative === '' ||
    promptRelative === '..' ||
    promptRelative.startsWith(`..${sep}`) ||
    isAbsolute(promptRelative)
  ) {
    throw new Error('prompt-must-be-within-attempt');
  }

  const handle = await open(promptPath, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('prompt-must-be-regular-file');
    if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > MAX_PROMPT_BYTES) {
      throw new Error('prompt-exceeds-64KiB-bound');
    }
    const bytes = Buffer.alloc(info.size);
    await handle.read(bytes, 0, bytes.length, 0);
    return bytes.toString('utf8');
  } finally {
    await handle.close();
  }
};

/**
 * The runner has already selected the item and created its owned attempt
 * branch. The session's job ends with a pushed branch; PR, review, merge and
 * tracker lifecycle remain outside this runner slice.
 *
 * @param {string} item
 * @param {string} branch
 * @returns {string}
 */
export function buildPrompt(item, branch) {
  return [
    item,
    `You are already working in the owned current branch ${branch}. Work only in this checkout.`,
    'Follow the project TDD workflow and run the relevant checks. After checks pass, commit the task changes and push the current branch to origin, then stop.',
    'For a selected Agent queue item, remove only its selected line from PLAN.md on the attempt branch. Preserve other Agent queue items and the main PLAN.md in the main checkout.',
    'Do not open a pull request, run a review gate, merge, claim, relabel, or close the item. Do not modify the default branch or the main checkout.',
  ].join('\n\n');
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

const runExec = async (attemptDir, configPath, promptFile) => {
  const loaded = loadRunnerConfig(await readFile(configPath, 'utf8'));
  if (!loaded.ok) return 2;
  const { config } = loaded;
  await mkdir(attemptDir, { recursive: true });
  let prompt;
  try {
    prompt = await readAttemptPrompt(attemptDir, promptFile);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const mcpConfigPath = `${attemptDir}/empty-mcp.json`;
  await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const childEnv = Object.fromEntries(
    ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER']
      .filter((name) => typeof process.env[name] === 'string')
      .map((name) => [name, process.env[name]]),
  );
  childEnv.RIG_RUN_DIR = attemptDir;
  const child = spawn('claude', buildClaudeArgv(config, { mcpConfigPath }), {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: childEnv,
  });
  child.stdin.end(prompt);
  const events = [];
  let init = null;
  let refused = false;
  let pendingLine = Buffer.alloc(0);

  const refuse = () => {
    if (refused) return;
    events.length = 0;
    refused = true;
    init = null;
    child.kill();
  };

  const readLine = (rawLine) => {
    if (refused) return;
    const line = rawLine.at(-1) === 0x0d ? rawLine.subarray(0, -1) : rawLine;
    if (line.length > MAX_STREAM_LINE_BYTES) {
      refuse();
      return;
    }
    let event;
    try {
      event = JSON.parse(line.toString('utf8'));
    } catch {
      refuse();
      return;
    }
    if (events.length >= MAX_EVENTS_READ) {
      refuse();
      return;
    }
    events.push(event);
    if (init === null) {
      const isKnownHookLifecycle =
        event.type === 'system' && (event.subtype === 'hook_started' || event.subtype === 'hook_response');
      if (isKnownHookLifecycle) return;
      init = inspectInit(event, config.allowedMcpServers);
      if (!init.trusted) {
        refused = true;
        child.kill();
      }
    }
  };

  child.stdout.on('data', (chunk) => {
    if (refused) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        const remainder = chunk.subarray(start);
        if (pendingLine.length + remainder.length > MAX_STREAM_LINE_BYTES) {
          refuse();
        } else {
          pendingLine = Buffer.concat([pendingLine, remainder]);
        }
        return;
      }

      const segment = chunk.subarray(start, newline);
      const lineLength = pendingLine.length + segment.length;
      const endsWithCarriageReturn =
        segment.length > 0 ? segment.at(-1) === 0x0d : pendingLine.at(-1) === 0x0d;
      if (lineLength - (endsWithCarriageReturn ? 1 : 0) > MAX_STREAM_LINE_BYTES) {
        refuse();
        return;
      }
      readLine(pendingLine.length === 0 ? segment : Buffer.concat([pendingLine, segment]));
      pendingLine = Buffer.alloc(0);
      if (refused) return;
      start = newline + 1;
    }
  });

  await new Promise((resolve) => child.once('close', resolve));
  if (!refused && pendingLine.length > 0) readLine(pendingLine);
  const digestInit = init ?? UNTRUSTED_INIT;
  const usage = usageOf(events);
  await writeFile(
    `${attemptDir}/session-digest.json`,
    JSON.stringify({ init: digestInit, usage, subtype: usage.subtype ?? null }),
    'utf8',
  );
  return !refused && digestInit.trusted ? 0 : 3;
};

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === 'exec') {
  const args = process.argv.slice(3);
  const validArgs =
    args.length === 6 &&
    args[0] === '--attempt-dir' &&
    args[2] === '--config' &&
    args[4] === '--prompt-file';
  process.exitCode = validArgs ? await runExec(args[1], args[3], args[5]) : 2;
}
