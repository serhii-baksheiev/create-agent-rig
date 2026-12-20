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
 *
 * RP-619 P6 adds the OPTIONAL `items` key: a map of item key -> { scope:
 * string[] } that `runner/scope.mjs` later compiles per item. This module
 * validates only the shape — a non-empty, all-string `scope` array under a
 * closed per-entry key set (`scope`, and RP-685's `allow` below) — never the
 * globs themselves; compiling and checking a glob is `compileScope`'s job
 * (`runner/scope.mjs`), pinned separately in `runner-scope.test.ts`. Every
 * shape violation is the one fixed reason `invalid-items`, pinned by
 * `test/template/runner-config.test.ts` (absent in a generated rig) ›
 * "refuses an items entry with an empty scope or an unknown key".
 *
 * RP-685 — "Per-item allow-list: let a runner item name the rulebook paths
 * its session may edit." `allow` is the one sibling key `scope` gets inside
 * an items entry (never a top-level key — a config that still sets a
 * top-level `allow` is refused `unknown-key`, same as any other unrecognised
 * key). Each entry must be one exact file under `.claude/rules/`,
 * `.claude/skills/` or `.claude/agents/`, or exactly `AGENTS.md` or
 * `CLAUDE.md` — a POSITIVE set of the five allow-eligible families, never a
 * deny list: no directory (a trailing slash), no glob, and never a path that
 * `isWidening` (`unattended-flag.mjs`) would refuse the flag itself for — see
 * `test/template/runner-config.test.ts` (absent in a generated rig), the
 * `RP-685` describe blocks, for every refused and accepted shape. Every
 * violation here is the same `invalid-items` reason every other `items`
 * shape violation already uses.
 *
 * RP-685 round 1 — "one exact file" is enforced, not just claimed.
 * `isAllowEligiblePath` below refuses, before the family-prefix test ever
 * runs: a backslash or a control character (U+0000–U+001F, U+007F) anywhere
 * in the entry; a path component, once split on `/`, that is empty, `.`, or
 * `..`, or that ends in a dot or a space, or starts with a space; and a final
 * component whose name ends — case-insensitively — in `.mjs`, `.cjs`, `.js`,
 * `.ts`, `.sh` or `.py`. The last rule means `allow` names a rulebook
 * DOCUMENT, never a script, even one that otherwise sits in an
 * allow-eligible family (a skill's own `.mjs` helper, a hook-shaped `.sh`).
 * See `test/template/runner-config.test.ts` (absent in a generated rig) ›
 * "refuses an allow entry with %s" (the non-exact-spelling table) and ›
 * "refuses %s, a script file name, even though its family is otherwise
 * allow-eligible", and › "still accepts a plain document in each
 * allow-eligible family".
 */

import { isAbsolute } from 'node:path';
import { isWidening } from '../unattended-flag.mjs';

export const ALLOWED_PERMISSION_MODES = Object.freeze(['acceptEdits', 'auto']);

/** The one spelling of each default — nothing else in this module repeats them. */
export const RUNNER_CONFIG_DEFAULTS = Object.freeze({
  allowedTools: [],
  allowedMcpServers: [],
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
  'claudeTokenFile',
  'items',
]);

const ITEM_ENTRY_KEYS = Object.freeze(['scope', 'allow']);

// RP-685 — the five families an items[].allow entry may name, named by the
// design (not derived from `RULEBOOK_PREFIXES`, which protects a wider set
// than this one narrower, allow-eligible subset). A directory entry (ends
// with `/`) and a glob (any of the characters below) are refused outright —
// `allow` names exact files only, never a subtree or a pattern.
const ALLOW_ELIGIBLE_DIR_PREFIXES = Object.freeze([
  '.claude/rules/',
  '.claude/skills/',
  '.claude/agents/',
]);
const ALLOW_ELIGIBLE_FILES = Object.freeze(['AGENTS.md', 'CLAUDE.md']);
const GLOB_CHARACTERS = /[*?[\]{}]/;

// RP-685 round 1 — one forward pass over `entry` by character code, no
// regular expression: a backslash, or a control character (U+0000–U+001F,
// U+007F).
function hasControlOrBackslashCharacter(entry) {
  for (let i = 0; i < entry.length; i += 1) {
    const code = entry.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

// RP-685 round 1 finding (D) — `allow` names a document, never a script.
const SCRIPT_EXTENSIONS = Object.freeze(['.mjs', '.cjs', '.js', '.ts', '.sh', '.py']);

/**
 * RP-685 round 1 finding (C) — is any `/`-split component of the entry NOT
 * "one exact file name": empty (a doubled slash), `.` or `..`, or a
 * component ending in a dot or a space, or starting with a space. One
 * bounded pass over an already-bounded array (`entry.split('/')`), never a
 * second regex over the whole string.
 */
const hasIneligibleComponent = (components) =>
  components.some((component) => {
    if (component === '' || component === '.' || component === '..') return true;
    if (component.endsWith('.') || component.endsWith(' ')) return true;
    return component.startsWith(' ');
  });

/** Case-insensitive, final-component-only — see finding (D) above. */
const endsWithScriptExtension = (finalComponent) => {
  const folded = finalComponent.toLowerCase();
  return SCRIPT_EXTENSIONS.some((extension) => folded.endsWith(extension));
};

/** Shape + family check for one `items[].allow` entry — see this file's header. */
const isAllowEligiblePath = (entry) => {
  if (typeof entry !== 'string' || entry === '') return false;
  if (entry.endsWith('/') || GLOB_CHARACTERS.test(entry)) return false;
  if (hasControlOrBackslashCharacter(entry)) return false;
  const components = entry.split('/');
  if (hasIneligibleComponent(components)) return false;
  if (endsWithScriptExtension(components[components.length - 1])) return false;
  if (ALLOW_ELIGIBLE_FILES.includes(entry)) return true;
  return ALLOW_ELIGIBLE_DIR_PREFIXES.some(
    (prefix) => entry.startsWith(prefix) && entry.length > prefix.length,
  );
};

/**
 * `isWidening` (`unattended-flag.mjs`) is reused here even though every
 * fixture it alone can refuse is already outside the allow-eligible families
 * above — see `test/template/runner-config.test.ts` (absent in a generated
 * rig), the "widens the rulebook" describe block, for why the two rules
 * cannot be isolated from each other with the primitives available. Calling
 * it anyway keeps this module and the flag writer agreeing on what widens
 * the rulebook, per `invariants.md`'s "one mechanism, one implementation".
 */
const isValidAllowEntry = (entry) => isAllowEligiblePath(entry) && !isWidening(entry);

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPositiveInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isNonNegativeInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isStringList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/** Shape-only check for the optional `items` map — see this file's header. */
const isValidItems = (value) => {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  for (const entry of Object.values(value)) {
    if (!isPlainObject(entry)) return false;
    if (Object.keys(entry).some((key) => !ITEM_ENTRY_KEYS.includes(key))) return false;
    if (!isStringList(entry.scope) || entry.scope.length === 0) return false;
    if (entry.allow !== undefined) {
      if (!isStringList(entry.allow)) return false;
      if (entry.allow.some((path) => !isValidAllowEntry(path))) return false;
    }
  }
  return true;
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

  if (!isValidItems(parsed.items)) {
    return { ok: false, reason: 'invalid-items' };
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
