/**
 * What differs between the clients the runner can start. The runner reads a
 * client from here and never compares `config.harness` itself.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import {
  argvDigest,
  buildClaudeArgv,
  buildPrompt,
  exceedsCeiling,
} from './claude-dispatch.mjs';
import { buildOpencodeArgv, buildOpencodePrompt, exceedsOpencodeCeiling } from './opencode-dispatch.mjs';

const OPENCODE_REASON = /^opencode-[a-z0-9-]+$/;

/** The dispatcher's own reason: the last non-empty line it printed, if it is one. */
const opencodeReasonFrom = (checkResult) => {
  const tail = typeof checkResult?.tail === 'string' ? checkResult.tail : '';
  const lastLine = tail.trimEnd().split('\n').at(-1).trim();
  return OPENCODE_REASON.test(lastLine) ? lastLine : null;
};

const MAX_HELD_SESSION_FILE_BYTES = 64 * 1024;
const FINITE_USAGE_FIELDS = Object.freeze([
  'input',
  'output',
  'reasoning',
  'cacheRead',
  'cacheCreation',
  'costUsd',
  'numTurns',
]);

/**
 * The known usage fields of the dispatcher's `held-session.json`, or
 * `undefined` when there is no such file this can trust. An absent field
 * stays absent.
 * @param {string} attemptDir
 * @returns {Record<string, unknown> | undefined}
 */
const usageFromHeldSession = (attemptDir) => {
  const path = join(attemptDir, 'held-session.json');
  let fd;
  try {
    // Windows has no O_NOFOLLOW, so the link check comes first.
    if (!lstatSync(path).isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_HELD_SESSION_FILE_BYTES) return undefined;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const parsed = JSON.parse(buffer.subarray(0, offset).toString('utf8'));
    const usage = parsed?.usage;
    if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return undefined;
    if (usage.source === 'none') return { source: 'none' };
    if (usage.source !== 'steps') return undefined;
    const copied = { source: 'steps' };
    for (const field of FINITE_USAGE_FIELDS) {
      if (typeof usage[field] === 'number' && Number.isFinite(usage[field])) {
        copied[field] = usage[field];
      }
    }
    return copied;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
};

const CLIENTS = new Map([
  [
    'claude',
    Object.freeze({
      harness: 'claude',
      dispatchScript: './claude-dispatch.mjs',
      buildPrompt,
      effectStarted: (config, attemptDir) => ({
        harness: 'claude',
        permissionMode: config.permissionMode,
        argvDigest: argvDigest(
          buildClaudeArgv(config, { mcpConfigPath: join(attemptDir, 'empty-mcp.json') }),
        ),
        maxTurns: config.maxTurns,
      }),
      ceilingCheck: exceedsCeiling,
      digestMissing: () => ({ outcome: 'hold', reason: 'digest-unreadable' }),
    }),
  ],
  [
    'opencode',
    Object.freeze({
      harness: 'opencode',
      dispatchScript: './opencode-dispatch.mjs',
      buildPrompt: buildOpencodePrompt,
      effectStarted: (config) => ({
        harness: 'opencode',
        argvDigest: argvDigest(buildOpencodeArgv(config)),
        maxTurns: config.maxTurns,
      }),
      ceilingCheck: exceedsOpencodeCeiling,
      digestMissing: (checkResult, attemptDir) => {
        const usage = typeof attemptDir === 'string' ? usageFromHeldSession(attemptDir) : undefined;
        return {
          outcome: 'hold',
          reason: 'opencode-hold',
          dispatcherReason: opencodeReasonFrom(checkResult),
          ...(usage !== undefined ? { usage } : {}),
        };
      },
    }),
  ],
]);

/** The client `config.harness` names; claude when it names none. */
export const clientOf = (config) => {
  const harness = config?.harness ?? 'claude';
  const client = CLIENTS.get(harness);
  if (!client) throw new Error(`unknown runner harness: ${String(harness)}`);
  return client;
};
