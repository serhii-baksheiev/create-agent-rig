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
 * RP-680 (Decision 8, `docs/decisions/runner-layer.md`) adds the OPTIONAL
 * `harness` key: `"claude"` (the default, when the key is absent) or
 * `"opencode"`. `harness: "opencode"` requires `opencodeModel`, a
 * `provider/model` string whose provider is `opencode`, or `opencode-go`
 * when `opencodeKeyFile` is also configured, whose model
 * name never contains `claude` in any letter case under any provider — the
 * defence Decision 8 names against a provider alias that fronts a Claude
 * model — and whose characters are limited to `[A-Za-z0-9._/-]`. It also
 * refuses `claudeTokenFile` alongside harness: "opencode", and refuses
 * `opencodeModel` under any other harness. Pinned by
 * `test/template/runner-opencode-config.test.ts` (absent in a generated rig)
 * › "a model string containing a space, a newline, or any other character
 * outside that set is refused".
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
 * runs: a path component, once split on `/`, that is empty, `.`, or `..`, or
 * that ends in a dot or a space, or starts with a space. (Round 1 also
 * refused a backslash and a control character here, and round 2 below folded
 * both into one wider rule.) See `test/template/runner-config.test.ts`
 * (absent in a generated rig) › "refuses an allow entry with %s" (the
 * non-exact-spelling table).
 *
 * RP-685 round 2 — code review finding (contract drift) and security review
 * finding (broken authorization): round 1's own `allow` rule, by both this
 * header's and the amendment's own words, is a POSITIVE set — "names a
 * rulebook DOCUMENT, never a script" — but round 1's actual check was a
 * six-extension DENY list (`.mjs`, `.cjs`, `.js`, `.ts`, `.sh`, `.py`,
 * case-insensitively), which let through every spelling outside those six:
 * `.bash`, `.zsh`, `.ps1`, `.mts`, `.cts`, `.jsx`, `.rb`, `.pl`, an
 * extensionless file, and a directory entry with its trailing slash
 * stripped. The rule is now genuinely positive and decided from the file
 * name alone — it reads nothing about what a `.md` file actually contains:
 * an entry is eligible only if its final `/`-split component ends in the
 * literal, lowercase, three characters `.md` (so `.MD`, `.mdx` and `.md.mjs`
 * are all refused), AND every character in the whole entry is printable
 * ASCII (U+0020–U+007E) — which refuses a backslash, every control character
 * (U+0000–U+001F, U+007F) round 1 already refused, and every other
 * non-ASCII or non-printable character (a non-breaking space, a zero-width
 * space, a line separator, a fullwidth solidus, APFS's own U+017F fold
 * target, and the rest) in the same one forward pass over the entry's
 * character codes, never a second regular expression. An entry is therefore
 * one Markdown document inside one of the three allow-eligible directory
 * families, or exactly `AGENTS.md` or `CLAUDE.md` — never a script, never an
 * extensionless file, never a directory, whatever that file's own content
 * happens to be. See `test/template/runner-config.test.ts` (absent in a
 * generated rig) › "refuses an allow entry with %s" (round 1's
 * non-exact-spelling table, round 2's non-markdown table, and round 2's
 * non-printable-ASCII table all share this title), ›
 * "refuses %s, a script file name, even though its family is otherwise
 * allow-eligible", › "still accepts a plain document in each allow-eligible
 * family", › "still accepts a plain, lowercase-.md document in each
 * allow-eligible family (unchanged by this rule)", › "refuses a backslash
 * inside the final component, and a backslash used as the family
 * separator", and › "refuses a leading space inside a later component, and a
 * leading space on the whole entry".
 *
 * RP-603 — the executor may come from the role file beside `runner.json`:
 * `test/template/runner-executor-route.test.ts` (absent in a generated rig) ›
 * "an ordinary subagent-routing.json beside runner.json merges its executor
 * route".
 */

import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isWidening, MAX_ALLOW_ENTRIES } from '../unattended-flag.mjs';
import { parseRoleRouting } from './role-routing.mjs';

export const ALLOWED_PERMISSION_MODES = Object.freeze(['acceptEdits', 'auto']);

/** RP-680: the closed set `harness` accepts. */
export const ALLOWED_HARNESSES = Object.freeze(['claude', 'opencode']);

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

// Not in `RUNNER_CONFIG_DEFAULTS`: that object is merged straight into the
// returned `config`, and `test/template/runner-config.test.ts` (the
// regression oracle this module never edits — see this file's header)
// deep-equals the exact key set a harness-less config fills. `harness`'s
// own default is applied separately, below, after that merge.
const DEFAULT_HARNESS = 'claude';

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
  'harness',
  'opencodeModel',
  'opencodeKeyFile',
  'gate',
]);

// RP-680 round 1 (680b-r1-security): restricted to this character set —
// `opencodeModel` had no character-class check at all beyond the "claude"
// substring and the provider-prefix split, so it accepted whitespace,
// newlines and shell metacharacters. See
// `test/template/runner-opencode-config.test.ts` (absent in a generated
// rig) › "a model string containing a space, a newline, or any other
// character outside that set is refused".
export const OPENCODE_MODEL_CHARSET = /^[A-Za-z0-9._/-]+$/;

// RP-680: `opencodeModel` must be a non-empty `provider/model` string whose
// provider is exactly `opencode`, and whose model name never contains
// `claude` (any letter case) — on ANY provider, so a provider alias that
// fronts a Claude model under a different name is refused by the same rule,
// not only the `opencode` one.
//
// RP-683: provider `opencode-go` is also accepted, but only when
// `opencodeKeyFile` is configured — the subscription login the item's
// probes measured needs that one environment credential to resolve to any
// `opencode-go/*` model at all (Decision 8 amendment). `opencode` itself
// never requires it.
const isValidOpencodeModel = (value, { hasOpencodeKeyFile = false } = {}) => {
  if (typeof value !== 'string' || value === '') return false;
  if (!OPENCODE_MODEL_CHARSET.test(value)) return false;
  if (/claude/i.test(value)) return false;
  const slashIndex = value.indexOf('/');
  if (slashIndex <= 0 || slashIndex === value.length - 1) return false;
  const provider = value.slice(0, slashIndex);
  if (provider === 'opencode') return true;
  return provider === 'opencode-go' && hasOpencodeKeyFile;
};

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

// RP-685 round 2 — one forward pass over `entry` by character code, no
// regular expression (a regular expression matching a control character is
// linter-refused): a backslash, or any character outside the printable
// ASCII range (U+0020–U+007E). That range excludes every control character
// (U+0000–U+001F, U+007F — round 1's own check) and every other non-ASCII or
// non-printable character in the same pass, so this single function replaces
// round 1's narrower `hasControlOrBackslashCharacter`.
function hasBackslashOrNonPrintableAsciiCharacter(entry) {
  for (let i = 0; i < entry.length; i += 1) {
    const code = entry.charCodeAt(i);
    if (code === 0x5c || code < 0x20 || code > 0x7e) return true;
  }
  return false;
}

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

/**
 * RP-685 round 2 — is the final `/`-split component NOT exactly a Markdown
 * document: case-sensitive, so only a literal lowercase `.md` suffix
 * qualifies (`.MD`, `.mdx` and `.md.mjs` do not). See this file's header.
 */
const isNotMarkdownDocument = (finalComponent) => !finalComponent.endsWith('.md');

/** Shape + family check for one `items[].allow` entry — see this file's header. */
const isAllowEligiblePath = (entry) => {
  if (typeof entry !== 'string' || entry === '') return false;
  if (entry.endsWith('/') || GLOB_CHARACTERS.test(entry)) return false;
  if (hasBackslashOrNonPrintableAsciiCharacter(entry)) return false;
  const components = entry.split('/');
  if (hasIneligibleComponent(components)) return false;
  if (isNotMarkdownDocument(components[components.length - 1])) return false;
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

const GATE_KEYS = Object.freeze(['claudeTokenFile', 'enabled', 'requiredChecks', 'checkWaitS']);
const DEFAULT_GATE_CHECK_WAIT_S = 3600;
const isNonEmptyStringList = (value) =>
  isStringList(value) && value.every((entry) => entry !== '');
const hasDuplicate = (value) => new Set(value).size !== value.length;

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
      if (entry.allow.length > MAX_ALLOW_ENTRIES) return false;
      if (entry.allow.some((path) => !isValidAllowEntry(path))) return false;
    }
  }
  return true;
};

/**
 * @param {string} text
 * @param {string | null} [routingText] the role file's text; `null` when there is none
 * @returns {{ ok: true, config: Record<string, unknown> } | { ok: false, reason: string }}
 */
export function loadRunnerConfig(text, routingText) {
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

  // Merged before the harness rules, so each of them judges the merged values.
  if (routingText !== undefined && routingText !== null) {
    const parsedRouting = parseRoleRouting(routingText);
    if (!parsedRouting.ok) {
      return { ok: false, reason: 'role-routing-invalid' };
    }
    const executor = parsedRouting.routing.roles.executor;
    if (executor) {
      if (Object.hasOwn(parsed, 'harness') || Object.hasOwn(parsed, 'opencodeModel')) {
        return { ok: false, reason: 'executor-declared-twice' };
      }
      parsed = { ...parsed, harness: 'opencode', opencodeModel: executor.opencode.model };
    }
  }

  const harness = parsed.harness ?? DEFAULT_HARNESS;
  if (!ALLOWED_HARNESSES.includes(harness)) {
    return { ok: false, reason: 'invalid-harness' };
  }
  if (harness === 'opencode') {
    // RP-683: opencodeKeyFile is an absolute path, shape-checked here —
    // `opencode-dispatch.mjs` is where it is read and used, under the same
    // rules `claudeTokenFile` already has (see that file's own reader).
    const hasOpencodeKeyFile = Object.hasOwn(parsed, 'opencodeKeyFile');
    if (
      hasOpencodeKeyFile &&
      (typeof parsed.opencodeKeyFile !== 'string' ||
        parsed.opencodeKeyFile === '' ||
        !isAbsolute(parsed.opencodeKeyFile))
    ) {
      return { ok: false, reason: 'invalid-opencode-key-file' };
    }
    if (!isValidOpencodeModel(parsed.opencodeModel, { hasOpencodeKeyFile })) {
      return { ok: false, reason: 'invalid-opencode-model' };
    }
    // RP-680 round 1 (680b-r1-code): no Claude credential reaches an
    // OpenCode session (Decision 8) — a configured claudeTokenFile alongside
    // harness: "opencode" is dead configuration that contradicts that, not
    // merely unused.
    if (Object.hasOwn(parsed, 'claudeTokenFile')) {
      return { ok: false, reason: 'invalid-claude-token-file' };
    }
    // The measured session reported costUsd 0, so the ceiling would be inert.
    if (Object.hasOwn(parsed, 'maxBudgetUsd')) {
      return { ok: false, reason: 'opencode-budget-unsupported' };
    }
  } else {
    if (Object.hasOwn(parsed, 'opencodeModel')) {
      // Never silently ignored under harness: "claude" (or absent).
      return { ok: false, reason: 'invalid-opencode-model' };
    }
    if (Object.hasOwn(parsed, 'opencodeKeyFile')) {
      return { ok: false, reason: 'invalid-opencode-key-file' };
    }
  }

  // RP-620: settings for reviewer processes only, under either harness.
  let gate;
  if (Object.hasOwn(parsed, 'gate')) {
    if (!isPlainObject(parsed.gate)) return { ok: false, reason: 'invalid-gate' };
    if (Object.keys(parsed.gate).some((key) => !GATE_KEYS.includes(key))) {
      return { ok: false, reason: 'unknown-gate-key' };
    }
    const file = parsed.gate.claudeTokenFile;
    if (file !== undefined && (typeof file !== 'string' || !isAbsolute(file))) {
      return { ok: false, reason: 'invalid-gate-claude-token-file' };
    }
    const enabled = parsed.gate.enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return { ok: false, reason: 'invalid-gate-enabled' };
    }
    const requiredChecks = parsed.gate.requiredChecks;
    if (
      requiredChecks !== undefined &&
      (!isNonEmptyStringList(requiredChecks) || hasDuplicate(requiredChecks))
    ) {
      return { ok: false, reason: 'invalid-gate-required-checks' };
    }
    const checkWaitS = parsed.gate.checkWaitS;
    if (checkWaitS !== undefined && !isPositiveInteger(checkWaitS)) {
      return { ok: false, reason: 'invalid-gate-check-wait-s' };
    }
    gate = {
      ...(file !== undefined ? { claudeTokenFile: file } : {}),
      enabled: enabled ?? false,
      requiredChecks: requiredChecks ?? [],
      checkWaitS: checkWaitS ?? DEFAULT_GATE_CHECK_WAIT_S,
    };
  }

  const config = { ...RUNNER_CONFIG_DEFAULTS, ...parsed, ...(gate !== undefined ? { gate } : {}) };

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

const MAX_ROLE_FILE_BYTES = 64 * 1024;

/** The role file's text, `null` when there is none, `undefined` when it cannot be trusted. */
async function readRoleRoutingText(routingPath) {
  let handle;
  try {
    // Windows has no O_NOFOLLOW, so the link check comes first.
    if (!(await lstat(routingPath)).isFile()) return undefined;
    handle = await open(routingPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return error?.code === 'ENOENT' ? null : undefined;
  }
  try {
    const stat = await handle.stat();
    return stat.isFile() && stat.size <= MAX_ROLE_FILE_BYTES ? await handle.readFile('utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** `runner.json` at `configPath`, with the role file from the same directory. */
export async function readRunnerConfig(configPath) {
  const text = await readFile(configPath, 'utf8');
  const routingText = await readRoleRoutingText(join(dirname(configPath), 'subagent-routing.json'));
  if (routingText === undefined) return { ok: false, reason: 'role-routing-invalid' };
  return loadRunnerConfig(text, routingText);
}
