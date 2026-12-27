/**
 * RP-603 — reads the text of a project's optional
 * `.claude/subagent-routing.json`. `parseRoleRouting(text, opts?)` returns
 * `{ ok: true, routing, unknownModels }` or `{ ok: false, problems }`.
 */

import { OPENCODE_MODEL_CHARSET } from './config.mjs';
import { safeForDiagnosis } from '../lib/verdict.mjs';

export const ROUTED_ROLES = Object.freeze([
  'test-writer',
  'implementation-agent',
  'prose-reviewer',
  'code-reviewer',
  'security-scanner',
  'failure-diagnostician',
]);

// A second copy of a generator-only list this shipped file cannot import.
export const CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const NOT_SUPPORTED_ROLE_NAMES = Object.freeze(['controller', 'decider', 'advisor', 'orchestrator']);
const CODEX_EFFORT_CHARSET = /^[a-z]+$/;
const VENDOR_CHARSET = /^[a-z0-9.-]+$/;
const MAX_VENDOR_LENGTH = 32;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_PROBLEMS = 50;

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isModelNameValid = (value) =>
  typeof value === 'string' && value !== '' && OPENCODE_MODEL_CHARSET.test(value);

// Which providers are allowed is config.mjs's rule, not repeated here.
function isWellFormedProviderModel(value) {
  if (typeof value !== 'string' || value === '') return false;
  if (!OPENCODE_MODEL_CHARSET.test(value)) return false;
  const slashIndex = value.indexOf('/');
  return slashIndex > 0 && slashIndex < value.length - 1;
}

function effortsKnownFor(model, fileModels, releaseModels) {
  // The release wins: a project adds models, it does not widen a known one.
  if (releaseModels && Object.hasOwn(releaseModels, model) && Array.isArray(releaseModels[model])) {
    return releaseModels[model];
  }
  if (Object.hasOwn(fileModels, model) && Array.isArray(fileModels[model])) return fileModels[model];
  return undefined;
}

/**
 * @param {string} text
 * @param {{ releaseClaudeModels?: Record<string, string[]> }} [options]
 */
export function parseRoleRouting(text, options = {}) {
  const releaseClaudeModels = options.releaseClaudeModels ?? undefined;
  const problems = [];
  const addProblem = (code, rawPath, rawMessage) => {
    if (problems.length > MAX_PROBLEMS) return;
    if (problems.length === MAX_PROBLEMS) {
      problems.push({
        code: 'too-many-problems',
        path: '',
        message: `more than ${MAX_PROBLEMS} problems were found; only the first ${MAX_PROBLEMS} are reported`,
      });
      return;
    }
    problems.push({ code, path: safeForDiagnosis(rawPath), message: safeForDiagnosis(rawMessage) });
  };

  if (typeof text !== 'string') {
    return { ok: false, problems: [{ code: 'not-text', path: '', message: 'the file content is not text' }] };
  }
  if (text.length > MAX_TEXT_BYTES || new TextEncoder().encode(text).length > MAX_TEXT_BYTES) {
    return { ok: false, problems: [{ code: 'too-large', path: '', message: 'the file exceeds 64 KiB' }] };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      problems: [{ code: 'not-json', path: '', message: safeForDiagnosis(error?.message ?? 'invalid JSON') }],
    };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, problems: [{ code: 'not-an-object', path: '', message: 'the file is not a JSON object' }] };
  }

  const KNOWN_TOP_KEYS = ['schemaVersion', 'claudeModels', 'roles', 'independence', 'unnamed'];
  for (const key of Object.keys(parsed)) {
    if (!KNOWN_TOP_KEYS.includes(key)) {
      addProblem('unknown-key', key, `unknown top-level key: ${key}`);
    }
  }
  if (Object.hasOwn(parsed, 'unnamed')) {
    addProblem('not-supported', 'unnamed', 'the project file does not carry the release default; edit the release table instead');
  }

  let effectiveVersion = 1;
  if (Object.hasOwn(parsed, 'schemaVersion')) {
    if (parsed.schemaVersion === 2) {
      effectiveVersion = 2;
    } else {
      addProblem('unsupported-version', 'schemaVersion', 'schemaVersion must be 2 or omitted, for version 1');
    }
  }

  const claudeModelsRaw = parsed.claudeModels;
  const fileModels = isPlainObject(claudeModelsRaw) ? claudeModelsRaw : {};
  if (Object.hasOwn(parsed, 'claudeModels') && !isPlainObject(claudeModelsRaw)) {
    addProblem('invalid-model', 'claudeModels', 'claudeModels must be an object of model name to effort list');
  }
  for (const [model, efforts] of Object.entries(fileModels)) {
    if (!isModelNameValid(model)) {
      addProblem('invalid-model', `claudeModels.${model}`, 'a claudeModels name has no whitespace or quotes');
    }
    if (!Array.isArray(efforts) || efforts.length === 0 || efforts.some((effort) => !CLAUDE_EFFORTS.includes(effort))) {
      addProblem('invalid-effort', `claudeModels.${model}`, `efforts must be a list from ${CLAUDE_EFFORTS.join(', ')}`);
    }
  }

  const outputRoles = {};
  const unknownModelsList = releaseClaudeModels !== undefined ? [] : null;

  function validateClaudeRoute(pathPrefix, route, role) {
    for (const key of Object.keys(route)) {
      if (key !== 'model' && key !== 'effort') {
        addProblem('unknown-key', `${pathPrefix}.${key}`, `unknown field on a claude column: ${key}`);
      }
    }
    const model = route.model;
    const modelOk = isModelNameValid(model);
    if (!modelOk) {
      addProblem('invalid-model', `${pathPrefix}.model`, 'claude model must be a non-empty string with no whitespace or quotes');
    }
    const effort = route.effort;
    const effortIsKnownLevel = typeof effort === 'string' && CLAUDE_EFFORTS.includes(effort);
    let effortOk = effortIsKnownLevel;
    if (!effortIsKnownLevel) {
      addProblem('invalid-effort', `${pathPrefix}.effort`, `claude effort must be one of ${CLAUDE_EFFORTS.join(', ')}`);
    } else if (modelOk) {
      const known = effortsKnownFor(model, fileModels, releaseClaudeModels);
      if (known && !known.includes(effort)) {
        addProblem('invalid-effort', `${pathPrefix}.effort`, `model ${model} does not support effort ${effort}`);
        effortOk = false;
      }
    }
    if (modelOk && unknownModelsList !== null) {
      const known = Object.hasOwn(fileModels, model) || Object.hasOwn(releaseClaudeModels, model);
      if (!known) unknownModelsList.push({ role, model });
    }
    if (!modelOk || !effortOk) return null;
    return { model, effort };
  }

  function validateCodexRoute(pathPrefix, route) {
    for (const key of Object.keys(route)) {
      if (key !== 'model' && key !== 'effort') {
        addProblem('unknown-key', `${pathPrefix}.${key}`, `unknown field on a codex column: ${key}`);
      }
    }
    const model = route.model;
    const modelOk = isModelNameValid(model);
    if (!modelOk) {
      addProblem('invalid-model', `${pathPrefix}.model`, 'codex model must be a non-empty string with no whitespace or quotes');
    }
    const effort = route.effort;
    const effortOk = typeof effort === 'string' && CODEX_EFFORT_CHARSET.test(effort);
    if (!effortOk) {
      addProblem('invalid-effort', `${pathPrefix}.effort`, 'codex effort must be a plain lowercase word');
    }
    if (!modelOk || !effortOk) return null;
    return { model, effort };
  }

  function processExecutor(entry) {
    for (const key of Object.keys(entry)) {
      if (key !== 'opencode') {
        addProblem('not-supported', `roles.executor.${key}`, 'executor supports only an opencode column');
      }
    }
    const opencode = Object.hasOwn(entry, 'opencode') && isPlainObject(entry.opencode) ? entry.opencode : null;
    if (opencode === null) {
      addProblem('invalid-model', 'roles.executor.opencode.model', 'executor requires an opencode column with a model');
      return;
    }
    for (const key of Object.keys(opencode)) {
      if (key !== 'model' && key !== 'vendor') {
        addProblem('unknown-key', `roles.executor.opencode.${key}`, `unknown field on the executor opencode column: ${key}`);
      }
    }
    const model = opencode.model;
    const modelOk = isWellFormedProviderModel(model);
    if (!modelOk) {
      addProblem('invalid-model', 'roles.executor.opencode.model', 'executor model must be a well-formed provider/model string');
    }
    let vendorOk = true;
    if (Object.hasOwn(opencode, 'vendor')) {
      const vendor = opencode.vendor;
      vendorOk =
        typeof vendor === 'string' && vendor.length <= MAX_VENDOR_LENGTH && VENDOR_CHARSET.test(vendor);
      if (!vendorOk) {
        addProblem('invalid-vendor', 'roles.executor.opencode.vendor', 'vendor must be a short lowercase token');
      }
    }
    if (modelOk && vendorOk) {
      outputRoles.executor = {
        opencode: Object.hasOwn(opencode, 'vendor') ? { model, vendor: opencode.vendor } : { model },
      };
    }
  }

  function processOrdinaryRole(role, entry) {
    for (const key of Object.keys(entry)) {
      if (key !== 'claude' && key !== 'codex') {
        addProblem('not-supported', `roles.${role}.${key}`, `role ${role} does not support a ${key} column`);
      }
    }
    const outputEntry = {};
    if (Object.hasOwn(entry, 'claude')) {
      const route = isPlainObject(entry.claude) ? entry.claude : {};
      const result = validateClaudeRoute(`roles.${role}.claude`, route, role);
      if (result) outputEntry.claude = result;
    }
    if (Object.hasOwn(entry, 'codex')) {
      const route = isPlainObject(entry.codex) ? entry.codex : {};
      const result = validateCodexRoute(`roles.${role}.codex`, route);
      if (result) outputEntry.codex = result;
    }
    outputRoles[role] = outputEntry;
  }

  const rolesRaw = parsed.roles;
  if (!Object.hasOwn(parsed, 'roles') || !isPlainObject(rolesRaw) || Object.keys(rolesRaw).length === 0) {
    addProblem('empty', 'roles', 'the file declares no roles');
  } else {
    for (const role of Object.keys(rolesRaw)) {
      const entry = isPlainObject(rolesRaw[role]) ? rolesRaw[role] : {};
      if (NOT_SUPPORTED_ROLE_NAMES.includes(role)) {
        addProblem('not-supported', `roles.${role}`, `role ${role} is not supported`);
        continue;
      }
      if (Object.keys(entry).length === 0) {
        addProblem('empty', `roles.${role}`, `role ${role} configures nothing`);
        continue;
      }
      if (role === 'executor') {
        if (effectiveVersion !== 2) {
          addProblem('not-supported', 'roles.executor', 'executor requires schemaVersion 2');
          continue;
        }
        processExecutor(entry);
        continue;
      }
      if (!ROUTED_ROLES.includes(role)) {
        addProblem('unknown-role', `roles.${role}`, `role ${role} is not a routed role`);
        continue;
      }
      processOrdinaryRole(role, entry);
    }
  }

  let independenceOutput;
  if (Object.hasOwn(parsed, 'independence')) {
    if (effectiveVersion !== 2) {
      addProblem('not-supported', 'independence', 'independence requires schemaVersion 2');
    } else if (!Array.isArray(parsed.independence)) {
      addProblem('invalid-independence', 'independence', 'independence must be an array');
    } else {
      independenceOutput = [];
      parsed.independence.forEach((item, index) => {
        if (!isPlainObject(item)) {
          addProblem('invalid-independence', `independence.${index}`, 'each independence entry must be an object');
          return;
        }
        for (const key of Object.keys(item)) {
          if (!['reviewer', 'from', 'differsBy'].includes(key)) {
            addProblem('unknown-key', `independence.${index}.${key}`, `unknown field on an independence entry: ${key}`);
          }
        }
        const { reviewer, from, differsBy } = item;
        const reviewerOk = typeof reviewer === 'string' && ROUTED_ROLES.includes(reviewer);
        const fromOk = typeof from === 'string' && (ROUTED_ROLES.includes(from) || from === 'executor');
        const differsByOk = differsBy === 'model' || differsBy === 'vendor';
        const sameRole = reviewerOk && fromOk && reviewer === from;
        if (!reviewerOk) {
          addProblem('invalid-independence', `independence.${index}.reviewer`, 'reviewer must be one of the six routed roles');
        }
        if (!fromOk) {
          addProblem('invalid-independence', `independence.${index}.from`, 'from must be a routed role or executor');
        }
        if (!differsByOk) {
          addProblem('invalid-independence', `independence.${index}.differsBy`, 'differsBy must be model or vendor');
        }
        if (sameRole) {
          addProblem('invalid-independence', `independence.${index}`, 'reviewer and from must not name the same role');
        }
        if (reviewerOk && fromOk && differsByOk && !sameRole) {
          independenceOutput.push({ reviewer, from, differsBy });
        }
      });
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  const routing = { roles: outputRoles };
  if (independenceOutput !== undefined) routing.independence = independenceOutput;

  return { ok: true, routing, unknownModels: unknownModelsList };
}
