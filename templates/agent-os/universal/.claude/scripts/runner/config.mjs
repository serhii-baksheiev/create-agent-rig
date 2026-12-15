/**
 * `.claude/runner.json` validation (RP-619 plan section 1, read from the
 * MAIN checkout only, per the controller's decision — this module only
 * validates text handed to it; it does not read the file itself).
 *
 * Closed key set and refusal reasons, pinned by
 * `test/template/runner-config.test.ts` (absent in a generated rig):
 *   › "refuses permissionMode bypassPermissions, and any mode other than
 *     acceptEdits or auto, while accepting both of those"
 *   › "refuses an unknown key, and leaves the minimal valid config unaffected"
 *   › "refuses a missing maxTurns, and every non-positive-integer shape,
 *     while a positive integer passes"
 *   › "refuses absent or empty allowedTools for acceptEdits while allowing auto
 *     with its empty default"
 *   › "refuses invalid JSON and every valid-JSON shape that is not a plain
 *     object"
 *   › "refuses a relative or empty claudeTokenFile"
 *
 * `claudeTokenFile`, RP-619 P5 (owner decision c25903): an optional absolute
 * path to a `claude setup-token` token file. This module only validates the
 * path shape above; `claude-dispatch.mjs` is where it is read and used —
 * see that file's header for what happens with its content. It has no
 * default — an absent key means no token file is configured.
 */

import { isAbsolute } from 'node:path';

export const ALLOWED_PERMISSION_MODES = Object.freeze(['acceptEdits', 'auto']);

/** The one spelling of each default — nothing else in this module repeats them. */
export const RUNNER_CONFIG_DEFAULTS = Object.freeze({
  allowedTools: [],
  allowedMcpServers: [],
  allow: [],
  timeoutS: 600,
  graceS: 20,
  checkTimeoutS: 300,
  maxBudgetUsd: null,
  maxAttemptsPerRun: 1,
});

const CLOSED_KEYS = Object.freeze([
  'permissionMode',
  'allowedTools',
  'timeoutS',
  'graceS',
  'maxTurns',
  'maxBudgetUsd',
  'checkTimeoutS',
  'maxAttemptsPerRun',
  'allowedMcpServers',
  'allow',
  'claudeTokenFile',
]);

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPositiveInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isNonNegativeInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isStringList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/**
 * @param {string} text
 * @returns {{ ok: true, config: Record<string, unknown> } | { ok: false, reason: string }}
 */
export function loadRunnerConfig(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'not-an-object' };
  }

  for (const key of Object.keys(parsed)) {
    if (!CLOSED_KEYS.includes(key)) {
      return { ok: false, reason: 'unknown-key' };
    }
  }

  if (!ALLOWED_PERMISSION_MODES.includes(parsed.permissionMode)) {
    return { ok: false, reason: 'invalid-permission-mode' };
  }

  if (!isPositiveInteger(parsed.maxTurns)) {
    return { ok: false, reason: 'invalid-max-turns' };
  }

  const config = { ...RUNNER_CONFIG_DEFAULTS, ...parsed };

  if (!isPositiveInteger(config.timeoutS)) {
    return { ok: false, reason: 'invalid-timeout-s' };
  }

  if (!isNonNegativeInteger(config.graceS)) {
    return { ok: false, reason: 'invalid-grace-s' };
  }

  if (!isPositiveInteger(config.checkTimeoutS)) {
    return { ok: false, reason: 'invalid-check-timeout-s' };
  }

  if (!isPositiveInteger(config.maxAttemptsPerRun)) {
    return { ok: false, reason: 'invalid-max-attempts-per-run' };
  }

  if (
    config.maxBudgetUsd !== null &&
    !(typeof config.maxBudgetUsd === 'number' && Number.isFinite(config.maxBudgetUsd) && config.maxBudgetUsd > 0)
  ) {
    return { ok: false, reason: 'invalid-max-budget-usd' };
  }

  if (
    !isStringList(config.allowedTools) ||
    config.allowedTools.some((tool) => tool.startsWith('-')) ||
    (config.permissionMode === 'acceptEdits' && config.allowedTools.length === 0)
  ) {
    return { ok: false, reason: 'invalid-allowed-tools' };
  }

  if (!isStringList(config.allowedMcpServers)) {
    return { ok: false, reason: 'invalid-allowed-mcp-servers' };
  }

  if (!isStringList(config.allow)) {
    return { ok: false, reason: 'invalid-allow' };
  }

  if (
    Object.hasOwn(parsed, 'claudeTokenFile') &&
    (typeof config.claudeTokenFile !== 'string' ||
      config.claudeTokenFile === '' ||
      !isAbsolute(config.claudeTokenFile))
  ) {
    return { ok: false, reason: 'invalid-claude-token-file' };
  }

  return { ok: true, config };
}
