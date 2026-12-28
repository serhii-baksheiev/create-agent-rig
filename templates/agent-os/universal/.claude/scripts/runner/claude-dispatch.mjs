/**
 * Claude Code dispatch argv, digest, init-event inspection and usage/ceiling
 * checks (RP-619 plan section 1, groups G2-G4). The exported helpers assemble
 * argv and interpret streamed events; the `exec` CLI below spawns the Claude
 * child only after validating its small CLI surface. Its live-stream behavior
 * is pinned by `test/template/runner-exec.test.ts` (G15).
 *
 * RP-619 P5 (owner decision c25903): when `config.claudeTokenFile` is set,
 * `exec` reads it (regular file, mode 0600 or stricter, exactly one
 * non-empty line) and passes its content as `CLAUDE_CODE_OAUTH_TOKEN` to the
 * `claude` child only — never via `MINIMAL_CHILD_ENV_ALLOWLIST`, so an
 * ambient value on the runner's own process never reaches that child either.
 * A refusal prints an error naming the violated rule, without the token
 * value, and exits 2 before `claude` is spawned. Pinned by
 * `test/template/runner-exec.test.ts` (absent in a generated rig) ›
 * "only the claude child receives the token from claudeTokenFile; an
 * ambient CLAUDE_CODE_OAUTH_TOKEN never passes", ›
 * "refuses a group-readable or symlinked token file before spawning claude",
 * and › "refuses a zero-byte or multi-line claudeTokenFile before spawning
 * claude".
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
export const MAX_STREAM_LINE_BYTES = 64 * 1024;
export const MAX_PROMPT_BYTES = 64 * 1024;
const UNTRUSTED_INIT = { trusted: false, servers: [], count: 0 };
// Matches any Unicode control character (including NUL and DEL) in a
// claudeTokenFile's content, to refuse them.
const CONTROL_CHARACTER = /\p{Cc}/u;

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

export const readAttemptPrompt = async (attemptDir, promptFile) => {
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

const oneLine = (value) => String(value).replace(/\p{Cc}+/gu, ' ');

/** One reviewer finding, in full, on one line. */
const fixBlockerLine = (blocker) =>
  `- ${['role', 'rule', 'file', 'line', 'note']
    .filter((name) => blocker[name] !== undefined)
    .map((name) => `${name}: ${oneLine(blocker[name])}`)
    .join(', ')}`;

const fixBlockersParagraph = (branch, blockers) =>
  [
    `These are review findings on the current branch ${branch} to fix within the item, not a new task:`,
    blockers.map(fixBlockerLine).join('\n'),
  ].join('\n');

/**
 * The runner has already selected the item and created its owned attempt
 * branch. The session's job ends with a pushed branch; PR, review, merge and
 * tracker lifecycle remain outside this runner slice.
 *
 * `blockers`, when there are any, replace the PLAN.md paragraph.
 *
 * @param {string} item
 * @param {string} branch
 * @param {unknown[]} [blockers]
 * @returns {string}
 */
export function buildPrompt(item, branch, blockers) {
  const hasBlockers = Array.isArray(blockers) && blockers.length > 0;
  return [
    item,
    `You are already working in the owned current branch ${branch}. Work only in this checkout.`,
    'Follow the project TDD workflow for your change, running only your own focused checks in the foreground. Never start a background task and never end a turn waiting on one: in this print-mode session nothing resumes you. Do not run the full test suite — the runner runs the outside checks itself once you have pushed, when the project configures them; without a configured list the attempt is reported unchecked, never passed. After your focused checks pass, commit the task changes and push the current branch to origin in the foreground, then stop.',
    hasBlockers
      ? fixBlockersParagraph(branch, blockers)
      : 'For a selected Agent queue item, remove only its selected line from PLAN.md on the attempt branch. Preserve other Agent queue items and the main PLAN.md in the main checkout.',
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
// RP-619 r4 C5: the recognised `usageOf` sources. Anything else — a typo, a
// future source nobody taught this function about — is unverifiable, never
// silently read as within the ceiling.
const KNOWN_USAGE_SOURCES = ['result', 'stream-partial', 'none'];

export function exceedsCeiling(usage, config) {
  if (!KNOWN_USAGE_SOURCES.includes(usage.source) || usage.source === 'none') {
    return { exceeded: true, reason: 'usage-unknown' };
  }

  // A `result` event is expected to always carry its own `numTurns` — absent
  // entirely, NaN, or a string there is malformed, never "no turn count to
  // compare". Scoped to `source === 'result'`: a `stream-partial` usage
  // never carries `numTurns` at all by construction (`usageOf` does not
  // track it for that source), so the same absence there is the expected
  // shape, not a malformed one.
  const isResult = usage.source === 'result';
  const numTurnsIsFinite = typeof usage.numTurns === 'number' && Number.isFinite(usage.numTurns);
  if (isResult && !numTurnsIsFinite) {
    return { exceeded: true, reason: 'usage-unknown' };
  }
  if (numTurnsIsFinite && usage.numTurns > config.maxTurns) {
    return { exceeded: true, reason: 'max-turns-exceeded' };
  }

  const budgetIsSet = typeof config.maxBudgetUsd === 'number' && config.maxBudgetUsd > 0;
  const costIsFinite = typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd);
  if (budgetIsSet && costIsFinite && usage.costUsd > config.maxBudgetUsd) {
    return { exceeded: true, reason: 'budget-exceeded' };
  }

  // Controller decision 9 (Jira c25567): a stream-partial lower bound is
  // ceiling-unverified UNCONDITIONALLY — even when a budget ceiling is also
  // configured and this usage carries no verifiable cost to check against
  // it. This must be checked before the "budget set but unverifiable cost"
  // fallback below, or a stream-partial attempt under a budget-limited
  // config would read as usage-unknown on every single attempt, which is
  // exactly the "not exceeded" case decision 9 reserves for
  // ceiling-unverified.
  if (usage.outputIsLowerBound) {
    return { exceeded: false, reason: 'ceiling-unverified' };
  }

  // A budget is configured but this (non-lower-bound) usage carries no
  // verifiable cost — never read as "under budget" merely because nothing
  // says otherwise.
  if (budgetIsSet && !costIsFinite) {
    return { exceeded: true, reason: 'usage-unknown' };
  }

  return { exceeded: false, reason: null };
}

/**
 * The one allowlist a session-authored child ever inherits from the runner's
 * own environment (RP-619 r4 S1) — never `{...process.env}`, which would hand
 * a DoD check or the Claude dispatch itself every ambient secret the runner
 * process carries (`JIRA_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `CLAUDE*`, any other
 * `RIG_*`). `runner/checks.mjs` imports this rather than keeping a second
 * list, per `invariants.md`'s "one mechanism, one implementation".
 */
export const MINIMAL_CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER'];

/**
 * @param {Record<string, string>} extra merged in after the allowlisted
 *   ambient variables, so a caller-supplied value (e.g. `RIG_RUN_DIR`) always
 *   wins over an ambient one of the same name.
 * @param {Record<string, string | undefined>} source the environment to read
 *   the allowlisted names from — defaults to `process.env`, but a caller
 *   that already carries its own env source (e.g. `runAttempt`'s injected
 *   `ports.env`, RP-619 r5 K1(a)) passes it here rather than this module
 *   reading `process.env` regardless of what the caller was handed. One
 *   allowlist, reused with a different source, not a second list.
 * @returns {Record<string, string>}
 */
export function minimalChildEnv(extra = {}, source = process.env) {
  const env = Object.fromEntries(
    MINIMAL_CHILD_ENV_ALLOWLIST.filter((name) => typeof source[name] === 'string').map((name) => [
      name,
      source[name],
    ]),
  );
  return { ...env, ...extra };
}

const MAX_CLAUDE_TOKEN_FILE_BYTES = 8 * 1024;

const parseClaudeToken = (text, { invalid, control }) => {
  const lines = text.split('\n');
  if (lines.length === 2 && lines[1] === '') lines.pop();
  if (lines.length !== 1) throw new Error(invalid);
  const token = lines[0].endsWith('\r') ? lines[0].slice(0, -1) : lines[0];
  if (token === '') throw new Error(invalid);
  if (CONTROL_CHARACTER.test(token)) throw new Error(control);
  return token;
};

/**
 * Reads a one-line credential file under the `claudeTokenFile` rules (RP-619
 * P5, owner decision c25903): a regular file, not a symlink (lstat, never a
 * followed `stat`), mode `& 0o077 === 0` (no group/other access), containing
 * exactly one non-empty line (a single trailing newline is tolerated), within
 * `maxBytes`. Shared by `readClaudeToken` below and, via RP-683,
 * `opencode-dispatch.mjs`'s own key reader — one rule set, not a second copy
 * (`invariants.md`, "one mechanism, one implementation"). The four messages
 * are overridable so each caller can name its own credential in its own
 * refusal text; `readClaudeToken` keeps the original `claudeTokenFile`
 * wording by leaving them at their defaults.
 *
 * `minLength` (default 0, no floor) refuses a value shorter than that many
 * characters, named by `shortMessage` — RP-683 round 2: `opencodeKeyFile`
 * sets this to 16, so a trivially short value is refused at attempt start,
 * before `opencode` is ever invoked, rather than accepted by every other
 * rule here and only ever caught (or not) by a later sweep.
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number, minLength?: number, notRegularMessage?: string, modeMessage?: string, sizeMessage?: string, invalidLineMessage?: string, controlMessage?: string, shortMessage?: string }} [options]
 * @returns {Promise<string>}
 */
export const readCredentialFile = async (
  filePath,
  {
    maxBytes = MAX_CLAUDE_TOKEN_FILE_BYTES,
    minLength = 0,
    notRegularMessage = 'claudeTokenFile must be a regular file, not a symlink',
    modeMessage = 'claudeTokenFile must be readable by its owner only (mode 0600 or stricter)',
    sizeMessage = 'claudeTokenFile exceeds its size bound',
    invalidLineMessage = 'claudeTokenFile must contain exactly one non-empty line',
    controlMessage = 'refusing a credential file containing a disallowed control byte',
    shortMessage = `claudeTokenFile must be at least ${minLength} characters`,
  } = {},
) => {
  const fileStat = await lstat(filePath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error(notRegularMessage);
  }
  if ((fileStat.mode & 0o077) !== 0) {
    throw new Error(modeMessage);
  }
  if (!Number.isSafeInteger(fileStat.size) || fileStat.size < 0 || fileStat.size > maxBytes) {
    throw new Error(sizeMessage);
  }
  const handle = await open(filePath, 'r');
  let text;
  try {
    const bytes = Buffer.alloc(fileStat.size);
    await handle.read(bytes, 0, bytes.length, 0);
    text = bytes.toString('utf8');
  } finally {
    await handle.close();
  }
  const token = parseClaudeToken(text, { invalid: invalidLineMessage, control: controlMessage });
  if (token.length < minLength) throw new Error(shortMessage);
  return token;
};

/**
 * Reads `config.claudeTokenFile` under `readCredentialFile`'s rules. The
 * caller (`runExec` below) is the only place the returned value is used.
 *
 * @param {string} tokenFilePath
 * @returns {Promise<string>}
 */
export const readClaudeToken = (tokenFilePath) => readCredentialFile(tokenFilePath);

const readClaudeTokenFromStdin = async () => {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_CLAUDE_TOKEN_FILE_BYTES) throw new Error('refusing invalid Claude token input');
    chunks.push(chunk);
  }
  return parseClaudeToken(Buffer.concat(chunks).toString('utf8'), {
    invalid: 'refusing invalid Claude token input',
    control: 'refusing invalid Claude token input',
  });
};

const runExec = async (attemptDir, configPath, promptFile, tokenFromStdin = false) => {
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
  let claudeToken;
  if (tokenFromStdin) {
    if (typeof config.claudeTokenFile !== 'string') {
      process.stderr.write('refusing invalid Claude token input\n');
      return 2;
    }
    try {
      claudeToken = await readClaudeTokenFromStdin();
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
  } else if (typeof config.claudeTokenFile === 'string') {
    try {
      claudeToken = await readClaudeToken(config.claudeTokenFile);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
  }
  const mcpConfigPath = `${attemptDir}/empty-mcp.json`;
  await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  // `CLAUDE_CODE_OAUTH_TOKEN` is merged in here, never added to
  // `MINIMAL_CHILD_ENV_ALLOWLIST`, so an ambient value on the runner's own
  // process never reaches this child either — see this file's header for
  // the pinning test.
  const childEnv = minimalChildEnv({
    RIG_RUN_DIR: attemptDir,
    ...(typeof claudeToken === 'string' ? { CLAUDE_CODE_OAUTH_TOKEN: claudeToken } : {}),
  });
  let child;
  try {
    child = spawn('claude', buildClaudeArgv(config, { mcpConfigPath }), {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: childEnv,
    });
  } catch {
    process.stderr.write('failed to spawn the claude child process\n');
    return 2;
  }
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
  const tokenFromStdin = args[0] === '--token-stdin';
  const execArgs = tokenFromStdin ? args.slice(1) : args;
  const validArgs =
    execArgs.length === 6 &&
    execArgs[0] === '--attempt-dir' &&
    execArgs[2] === '--config' &&
    execArgs[4] === '--prompt-file';
  process.exitCode = validArgs ? await runExec(execArgs[1], execArgs[3], execArgs[5], tokenFromStdin) : 2;
}
