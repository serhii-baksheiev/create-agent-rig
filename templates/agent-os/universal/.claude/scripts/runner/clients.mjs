/**
 * What differs between the clients the runner can start. The runner reads a
 * client from here and never compares `config.harness` itself.
 */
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
      digestMissing: (checkResult) => ({
        outcome: 'hold',
        reason: 'opencode-hold',
        dispatcherReason: opencodeReasonFrom(checkResult),
      }),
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
