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
 *
 * RP-619 S7 adds five OPTIONAL keys — `originUrl`, `items`,
 * `isolation.{cli,image,proxyImage,claudeTokenFile}`,
 * `ci.{workflows,requiredJobs}`, `committer` — each validated for shape only
 * when present; this module never reads the checkout or runs git, and never
 * defaults or requires any of the five. Pinned by the same test file ›
 * "refuses an invalid value for originUrl, items, isolation.*, ci.* and
 * committer with a named reason, while FULL (every new key valid) is
 * accepted" and › "refuses an unexpected key nested inside isolation or
 * inside one items entry, while the unmodified FULL still passes".
 *
 * `isolation.cli` pins an absolute path to the container CLI binary
 * directly, rather than an enum naming a vendor: `test/template/composition.test.ts`
 * (absent in a generated rig) › "mentions no provider, no infrastructure
 * vendor, no cloud SDK" refuses a vendor name as a standalone word anywhere
 * under the generated surface.
 */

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
  'originUrl',
  'items',
  'isolation',
  'ci',
  'committer',
]);

const ISOLATION_KEYS = Object.freeze(['cli', 'image', 'proxyImage', 'claudeTokenFile']);
const ITEM_KEYS = Object.freeze(['scope', 'allowRulebook']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** `name@sha256:<64 lowercase hex>` — a digest-pinned image reference. */
const DIGEST_IMAGE_RE = /^.+@sha256:[0-9a-f]{64}$/;

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPositiveInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isNonNegativeInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isStringList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

const hasOnlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));

const isValidDigestImage = (value) => typeof value === 'string' && DIGEST_IMAGE_RE.test(value);

const isValidWorkflowName = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  !value.includes('/') &&
  !value.includes('\\') &&
  value.endsWith('.yml');

/** `undefined` passes every one of these (the key stays optional at this
 * layer); a present value is validated for shape only. */
const isValidItems = (value) => {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((entry) => {
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, ITEM_KEYS)) return false;
    if (!isStringList(entry.scope) || entry.scope.length === 0) return false;
    if (entry.allowRulebook !== undefined && !isStringList(entry.allowRulebook)) return false;
    return true;
  });
};

const isValidCommitter = (value) => {
  if (value === undefined) return true;
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['name', 'email'])) return false;
  return isNonEmptyString(value.name) && isNonEmptyString(value.email) && EMAIL_RE.test(value.email);
};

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

  if (parsed.originUrl !== undefined && !isNonEmptyString(parsed.originUrl)) {
    return { ok: false, reason: 'invalid-origin-url' };
  }

  if (!isValidItems(parsed.items)) {
    return { ok: false, reason: 'invalid-items' };
  }

  if (parsed.isolation !== undefined) {
    if (!isPlainObject(parsed.isolation)) {
      return { ok: false, reason: 'invalid-isolation' };
    }
    if (!hasOnlyKeys(parsed.isolation, ISOLATION_KEYS)) {
      return { ok: false, reason: 'unknown-key' };
    }
    if (!(isNonEmptyString(parsed.isolation.cli) && parsed.isolation.cli.startsWith('/'))) {
      return { ok: false, reason: 'invalid-isolation-cli' };
    }
    if (!isValidDigestImage(parsed.isolation.image)) {
      return { ok: false, reason: 'invalid-isolation-image' };
    }
    if (!isValidDigestImage(parsed.isolation.proxyImage)) {
      return { ok: false, reason: 'invalid-isolation-proxy-image' };
    }
    if (
      !(typeof parsed.isolation.claudeTokenFile === 'string' && parsed.isolation.claudeTokenFile.startsWith('/'))
    ) {
      return { ok: false, reason: 'invalid-isolation-claude-token-file' };
    }
  }

  if (parsed.ci !== undefined) {
    if (!isPlainObject(parsed.ci)) {
      return { ok: false, reason: 'invalid-ci-workflows' };
    }
    if (!(Array.isArray(parsed.ci.workflows) && parsed.ci.workflows.every(isValidWorkflowName))) {
      return { ok: false, reason: 'invalid-ci-workflows' };
    }
    if (!(Array.isArray(parsed.ci.requiredJobs) && parsed.ci.requiredJobs.every(isNonEmptyString))) {
      return { ok: false, reason: 'invalid-ci-required-jobs' };
    }
  }

  if (!isValidCommitter(parsed.committer)) {
    return { ok: false, reason: 'invalid-committer' };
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

  return { ok: true, config };
}
