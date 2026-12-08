// PreToolUse hook: the pre-commit gate may not be bypassed. A red check is a
// signal to fix, never to silence — so `--no-verify` (and `git commit -n`) is
// refused at the tool layer.
//
// Contract (Claude Code): JSON on stdin; exit 0 = allow, exit 2 = block, and
// stderr is shown to the agent as the reason.
//
// See test/template/no-verify-precision.test.ts (absent in a generated rig) ›
// "documents and retains the static-scope limits for aliases and runtime-assembled commands";
// "documents and retains the shared 32-heredoc tokenizer budget".
// Aliases, dynamically assembled commands, and general shell expansion remain
// outside this parser; the shared tokenizer has a 32-heredoc budget.
// Literal Git `-C`, `--git-dir`, and `--work-tree` values reach the bounded configuration preflight: see › "reads persistent hooksPath from literal -C targets, including a repeated relative target".
// A `GIT_DIR`/`GIT_WORK_TREE` assignment and a literal `cd <dir>` reach the
// same preflight instead of being stripped: see › "preflights the
// repository a GIT_DIR/GIT_WORK_TREE override or a literal cd actually
// targets".
// A usable hook path is only a preflight: see › "uses a usable hooksPath only as a preflight and does not execute the proposed commit".
// Literal shell-state bounds are covered by › "keeps HUSKY state isolated between sibling and nested subshells";
// "carries an existing HUSKY value when export names it among literal operands";
// "carries exported HUSKY into substitutions at their lexical execution point"; and
// "keeps env-local HUSKY changes and literal prose out of the parent shell state".
// The same state reaches evaluated substitutions: see ›
// "carries bare and multioperand exported HUSKY=0 into evaluated substitutions";
// "uses restored or unset HUSKY state at the later substitution";
// "keeps single-quoted export prose out of later substitution state";
// "does not apply a post-header export before an unquoted heredoc body expands".
// Ordered env operations: see › "applies env unsets and assignments to Git in their literal order".
// Prefix boundary: see › "stops env assignments at the command instead of reading a commit message as one".
// Only `-i`/`--ignore-environment`, `-u NAME`, `-v`/`--debug` (including a
// GNU-style boolean cluster such as `-iv`), `-C DIR`, and `-S STRING`
// (unwrapped recursively, fail CLOSED rather than allowed once a chain
// nests deeper than 16 layers) are modelled `env` options; any other
// option, and any wrapper (nohup, nice, time, exec, …) other than `command`
// standing ahead of `env`, is refused by default rather than skipped past —
// as is an option left dangling where a command belongs after an `env -S`
// split string is unwrapped. See ›
// "refuses an ordinary commit behind a genuinely unrecognised env option, with no bypass present";
// "allows env -v/-i clusters that still clear inherited HUSKY, instead of refusing them";
// "keeps refusing inherited HUSKY behind a lone -v, and always refuses env -P";
// "refuses env -S commands hidden behind an unrecognised or combined env option";
// "refuses env -S commands hidden behind a wrapper preceding env";
// "refuses env options written inside an env -S split string instead of before it"; and
// "refuses a commit bypass chained through 17 env -S unwraps, not only up to 16".
// A call needing more `commit` preflights than a bounded cap fails closed
// instead of spawning more subprocesses, but only once every segment's
// static bypass check has already run — so an actual bypass anywhere in a
// large call is still found before the cap is ever consulted: see ›
// "refuses many benign commit segments fail-closed within a bounded time" and
// "finds a trailing commit bypass behind many benign segments within a bounded time".
import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  commandOf,
  evaluatedSubstitutions,
  shellScript,
  tokenize,
  WRAPPERS,
  WRAPPER_VALUE_FLAGS,
} from './guard-bash.mjs';
import { readHookInput, refusalText, shellCommandOf } from './lib/hook-input.mjs';
import { withoutGitLocation } from '../scripts/git-env.mjs';
import { SHELL_TOOLS } from '../scripts/lib/shell-tools.mjs';

const refusal =
  'BLOCKED — bypassing pre-commit checks is never allowed. ' +
  'If a check fails, fix the failure (or stop and report why it cannot be fixed); ' +
  'see .claude/rules/workflow.md.';

// `env -S` is unwrapped recursively, one layer per nested split string,
// under the same depth-16 bound as the rest of this parser — and fails
// CLOSED, not open, once a chain goes deeper than that bound still carries
// an unresolved split. See ›
// "refuses a commit bypass chained through 17 env -S unwraps, not only up
// to 16".
const refusalEnvSplitDepth =
  'BLOCKED — this command nests more `env -S` indirection than this check ' +
  'can unwrap, so it cannot prove no pre-commit bypass is hidden behind it. ' +
  'Flatten the command, or run it in fewer `env -S` layers, and retry.';

// A `git commit` preflight spawns a real `git config` subprocess per commit
// operation seen. One such spawn for the handful an honest call actually
// has is fine; one per commit in a call built from hundreds is a
// resource-exhaustion vector, so past this cap the call fails closed
// instead of spawning more — but only once every segment's cheap STATIC
// bypass check has already run, so an actual bypass anywhere in the call is
// still found before this cap is ever consulted. See
// › "refuses many benign commit
// segments fail-closed within a bounded time" and › "finds a trailing
// commit bypass behind many benign segments within a bounded time".
const MAX_PREFLIGHT_CALLS = 64;
const refusalTooManyPreflights =
  'BLOCKED — too many commits in one call need a pre-commit configuration ' +
  'check to verify safely. Split the change into fewer commands and retry.';

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--config-env', '--git-dir', '--namespace', '--work-tree']);
const isGitConfigEnvironmentKey = (key) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key);

const cloneGitConfig = (configuration) =>
  Object.fromEntries(Object.entries(configuration).map(([key, value]) => [key, { ...value }]));

const inheritedGitConfig = () =>
  Object.fromEntries(
    Object.entries(process.env)
      .filter(([key]) => isGitConfigEnvironmentKey(key))
      .map(([key, value]) => [key, { exported: true, value }]),
  );

const exportedGitConfig = (configuration) =>
  Object.fromEntries(
    Object.entries(configuration)
      .filter(([, { exported, value }]) => exported && value !== undefined)
      .map(([key, { value }]) => [key, value]),
  );

const childGitConfig = (configuration) =>
  Object.fromEntries(
    Object.entries(configuration)
      .filter(([, { exported }]) => exported)
      .map(([key, value]) => [key, { ...value }]),
  );

const environmentWithoutGitConfig = (environment) => {
  const withoutConfiguration = { ...environment };
  for (const key of Object.keys(withoutConfiguration)) {
    if (isGitConfigEnvironmentKey(key)) delete withoutConfiguration[key];
  }
  return withoutConfiguration;
};

const assignmentEntries = (segment) =>
  segment
    .map(({ value }) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(value))
    .filter(Boolean)
    .map(([, key, value]) => [key, value]);

const operationOf = (args) => {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index].value;
    if (value === '--') return null;
    if (GIT_GLOBAL_VALUE_FLAGS.has(value)) {
      index += 1;
      continue;
    }
    if (value.startsWith('-C') || value.startsWith('--git-dir=')) continue;
    if (value.startsWith('-')) continue;
    return value === 'commit' || value === 'push' ? { index, value } : null;
  }
  return null;
};

const contextOptions = (args, operation) => {
  const context = [];
  for (let index = 0; index < operation.index; index += 1) {
    const value = args[index].value;
    if (value === '-C' && args[index + 1]) {
      context.push('-C', args[index + 1].value);
      index += 1;
    } else if (value.startsWith('-C') && value.length > 2) {
      context.push('-C', value.slice(2));
    } else if ((value === '--git-dir' || value === '--work-tree') && args[index + 1]) {
      context.push(value, args[index + 1].value);
      index += 1;
    } else if (value.startsWith('--git-dir=') || value.startsWith('--work-tree=')) {
      context.push(value);
    }
  }
  return context;
};

const bypassesOperation = (args, operation) => {
  const shortValueFlags = new Set(['m', 'F', 'C', 'c', 't']);
  const requiredValueOptions = new Set([
    '--message',
    '--file',
    '--author',
    '--date',
    '--reedit-message',
    '--reuse-message',
    '--template',
    '--cleanup',
    '--trailer',
    '--fixup',
    '--squash',
    '--pathspec-from-file',
  ]);
  const attachedOnlyValueFlags = new Set(['u', 'S']);
  for (let index = operation.index + 1; index < args.length; index += 1) {
    const value = args[index].value;
    if (value === '--') return false;
    if (value === '--no-verify') return true;
    if (
      requiredValueOptions.has(value) ||
      value === '-m' ||
      value === '-F' ||
      value === '-C' ||
      value === '-c' ||
      value === '-t'
    ) {
      index += 1;
      continue;
    }
    if (operation.value !== 'commit' || !/^-[A-Za-z]/.test(value)) continue;
    for (let flagIndex = 0; flagIndex < value.length - 1; flagIndex += 1) {
      const flag = value[flagIndex + 1];
      if (shortValueFlags.has(flag)) break;
      if (attachedOnlyValueFlags.has(flag) && flagIndex + 2 < value.length) break;
      if (flag === 'n') return true;
    }
  }
  return false;
};

// A bounded, single forward pass: at most WRAPPER_HOP_LIMIT wrapper layers
// (the same vocabulary and value-flags `commandOf` uses) are skipped while
// looking for a literal `env` beyond them. Returns true only when `env` is
// reached THROUGH at least one wrapper — a bare `env` already at
// `startIndex` is not "before" anything, and a chain that never reaches
// `env` reports nothing, leaving the generic command dispatch responsible
// for that case. See › "refuses
// env -S commands hidden behind a wrapper preceding env".
const WRAPPER_HOP_LIMIT = 8;
const wrapperPrecedesEnv = (segment, startIndex) => {
  let index = startIndex;
  for (let hops = 0; hops < WRAPPER_HOP_LIMIT; hops += 1) {
    const name = segment[index]?.value?.split('/').pop();
    if (name === 'env') return index > startIndex;
    if (name === undefined || !WRAPPERS.has(name)) return false;
    index += 1;
    while (segment[index]?.value?.startsWith('-') && segment[index]?.value !== '--') {
      const takesValue = WRAPPER_VALUE_FLAGS[name]?.has(segment[index].value) ?? false;
      index += takesValue && segment[index + 1] ? 2 : 1;
    }
  }
  return false;
};

const literalEnvPrefixOf = (segment) => {
  let index = 0;
  const operations = [];
  while (true) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(segment[index]?.value ?? '');
    if (!assignment) break;
    operations.push({ kind: 'assignment', key: assignment[1], value: assignment[2] });
    index += 1;
  }
  while (segment[index]?.value === 'command') index += 1;
  if (segment[index]?.value.split('/').pop() !== 'env') {
    return wrapperPrecedesEnv(segment, index) ? { refuse: true } : null;
  }
  for (index += 1; index < segment.length; index += 1) {
    const value = segment[index].value;
    if (value === '-i' || value === '--ignore-environment') {
      operations.push({ kind: 'clear' });
      continue;
    }
    if (value === '-v' || value === '--debug') {
      continue;
    }
    if (value === '-u' && segment[index + 1]) {
      operations.push({ kind: 'unset', key: segment[index + 1].value });
      index += 1;
      continue;
    }
    if (value.startsWith('-u') && value.length > 2) {
      operations.push({ kind: 'unset', key: value.slice(2) });
      continue;
    }
    if (value === '-C' && segment[index + 1]) {
      operations.push({ kind: 'chdir', value: segment[index + 1].value });
      index += 1;
      continue;
    }
    if (value.startsWith('-C') && value.length > 2) {
      operations.push({ kind: 'chdir', value: value.slice(2) });
      continue;
    }
    if (value === '-S' && segment[index + 1]) {
      return { operations, split: segment[index + 1].value, trailing: segment.slice(index + 2) };
    }
    if (value.startsWith('-S') && value.length > 2) {
      return { operations, split: value.slice(2), trailing: segment.slice(index + 1) };
    }
    if (/^-[iv]+$/.test(value)) {
      // A cluster of boolean flags only (`-iv`, `-vi`, …); a value-taking
      // flag combined with `i`/`v` is a later group's concern. See ›
      // "allows env -v/-i
      // clusters that still clear inherited HUSKY, instead of refusing them".
      for (const flag of value.slice(1)) {
        if (flag === 'i') operations.push({ kind: 'clear' });
      }
      continue;
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(value);
    if (assignment) {
      operations.push({ kind: 'assignment', key: assignment[1], value: assignment[2] });
      continue;
    }
    // Any other token that still looks like an option (`-P`, an
    // unrecognised long flag, …) is an `env` option this parser does not
    // model, so it is refused — by the ONE caller below that acts on
    // `refuse` — rather than skipped past. See ›
    // "refuses an ordinary commit behind a genuinely unrecognised env option, with no bypass present"
    // and › "keeps refusing inherited HUSKY behind a lone -v, and always refuses env -P".
    if (value.startsWith('-')) return { refuse: true };
    return { operations, split: null, trailing: segment.slice(index) };
  }
  return { operations, split: null, trailing: [] };
};

const environmentFromOperations = (operations, inheritedState) => {
  const effectiveEnv = {
    ...environmentWithoutGitConfig(process.env),
    ...exportedGitConfig(inheritedState.configuration),
  };
  const baselineEnv = { ...effectiveEnv };
  const configuration = childGitConfig(inheritedState.configuration);
  const context = [...inheritedState.context];
  let hasLocalGitConfiguration = false;
  for (const operation of operations) {
    if (operation.kind === 'clear') {
      for (const key of Object.keys(effectiveEnv)) delete effectiveEnv[key];
      for (const key of Object.keys(baselineEnv)) delete baselineEnv[key];
      for (const key of Object.keys(configuration)) delete configuration[key];
      continue;
    }
    if (operation.kind === 'unset') {
      const { key } = operation;
      delete effectiveEnv[key];
      delete baselineEnv[key];
      if (isGitConfigEnvironmentKey(key)) delete configuration[key];
      continue;
    }
    if (operation.kind === 'chdir') {
      context.push('-C', operation.value);
      continue;
    }
    if (operation.kind === 'assignment') {
      effectiveEnv[operation.key] = operation.value;
      // `GIT_DIR`/`GIT_WORK_TREE` select which repository a bare `git`
      // invocation targets exactly as `-C` does, so the bounded preflight
      // below needs them as explicit context — not as environment, which
      // `withoutGitLocation` strips before every preflight spawn precisely
      // so the GUARD's own inherited location never leaks into it. See ›
      // "preflights the
      // repository a GIT_DIR/GIT_WORK_TREE override or a literal cd
      // actually targets".
      if (operation.key === 'GIT_DIR') context.push('--git-dir', operation.value);
      else if (operation.key === 'GIT_WORK_TREE') context.push('--work-tree', operation.value);
      if (isGitConfigEnvironmentKey(operation.key)) {
        hasLocalGitConfiguration = true;
        configuration[operation.key] = { exported: true, value: operation.value };
      } else {
        baselineEnv[operation.key] = operation.value;
      }
    }
  }
  return { effectiveEnv, baselineEnv, hasLocalGitConfiguration, configuration, context };
};

const splitState = (state, environment, husky) => ({
  husky: husky ?? (state.husky.exported ? { ...state.husky } : { exported: false, value: false }),
  configuration: environment.configuration,
  context: environment.context,
});

const commandEnvironmentOf = (segment, command, inheritedState) => {
  // `commandOf` preserves the original token objects in `args`, so the token
  // immediately before its first argument is the executable it actually chose.
  // Matching a basename in the whole segment mistakes `TOOL=/usr/bin/git` for
  // that executable and drops later assignments from the child environment.
  const commandIndex = segment.indexOf(command.args[0]) - 1;
  if (commandIndex === -1) return null;
  const prefix = literalEnvPrefixOf(segment);
  const operations =
    prefix && !prefix.refuse
      ? prefix.operations
      : assignmentEntries(segment.slice(0, commandIndex)).map(([key, value]) => ({ kind: 'assignment', key, value }));
  return environmentFromOperations(operations, inheritedState);
};

const hasInlineHooksPath = (args, operation) => {
  const isHooksPath = (value) => value.split('=', 1)[0].toLowerCase() === 'core.hookspath';
  for (let index = 0; index < operation.index; index += 1) {
    const value = args[index].value;
    if (value === '-c' && args[index + 1] && isHooksPath(args[index + 1].value)) return true;
    if (value.startsWith('-c') && isHooksPath(value.slice(2))) return true;
    if (value === '--config-env' && args[index + 1] && isHooksPath(args[index + 1].value)) return true;
    if (value.startsWith('--config-env=') && isHooksPath(value.slice('--config-env='.length))) return true;
  }
  return false;
};

const huskyAssignment = (segment, command) => {
  const commandIndex = command.name
    ? segment.findIndex(({ value }) => value.split('/').pop() === command.name)
    : segment.length;
  const match = segment
    .slice(0, commandIndex)
    .filter(({ value }) => /^HUSKY=([01])$/.test(value))
    .at(-1)?.value.match(/^HUSKY=([01])$/);
  return match ? match[1] === '0' : null;
};

const envHusky = (segment) => {
  const prefix = literalEnvPrefixOf(segment);
  if (!prefix || prefix.refuse) return null;
  let state = null;
  for (const operation of prefix.operations) {
    if (operation.kind === 'clear' || (operation.kind === 'unset' && operation.key === 'HUSKY')) {
      state = { exported: false, value: false };
    } else if (operation.kind === 'assignment' && operation.key === 'HUSKY' && /^(0|1)$/.test(operation.value)) {
      state = { exported: true, value: operation.value === '0' };
    }
  }
  return state;
};

const envSplitArguments = (raw) => {
  const args = [];
  let value = '';
  let quote = null;
  let started = false;
  const push = () => {
    if (started) args.push({ value });
    value = '';
    started = false;
  };
  const escaped = {
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
  };
  const whitespace = new Set([' ', '\t', '\n', '\r', '\v', '\f']);
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    if (character === '\\') {
      const next = raw[index + 1];
      if (next === undefined) return null;
      if (quote === "'") {
        if (next === "'" || next === '\\') {
          value += next;
          index += 1;
        } else {
          value += '\\';
        }
        started = true;
        continue;
      }
      if (next === 'c') {
        if (quote !== null) return null;
        push();
        return args;
      }
      if (next === '_') {
        if (quote === null) push();
        else {
          value += ' ';
          started = true;
        }
        index += 1;
        continue;
      }
      if (Object.hasOwn(escaped, next)) value += escaped[next];
      else if (next === '#' || next === '$' || next === "'" || next === '"' || next === '\\' || whitespace.has(next)) value += next;
      else return null;
      started = true;
      index += 1;
    } else if (quote === null && whitespace.has(character)) {
      push();
    } else if (character === '#' && !started && quote === null) {
      break;
    } else if (character === "'" || character === '"') {
      if (quote === null) quote = character;
      else if (quote === character) quote = null;
      else value += character;
      started = true;
    } else {
      value += character;
      started = true;
    }
  }
  if (quote !== null) return null;
  push();
  return args;
};

const unsetNames = (args) => {
  let index = 0;
  let functionOnly = false;
  while (args[index]?.value.startsWith('-')) {
    const option = args[index].value;
    if (option === '-v') {
      index += 1;
      continue;
    }
    if (option === '-f') {
      functionOnly = true;
      index += 1;
      continue;
    }
    return [];
  }
  return functionOnly ? [] : args.slice(index).map(({ value }) => value);
};

const hooksPathOf = (context, env) => {
  const gitOptions = {
    env: withoutGitLocation(env),
    encoding: 'utf8',
    timeout: 2_000,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  try {
    return {
      kind: 'value',
      value: execFileSync('git', [...context, 'config', '--get', 'core.hooksPath'], gitOptions).replace(/\r?\n$/, ''),
    };
  } catch (error) {
    if (error.status === 1) return { kind: 'missing' };
    return { kind: 'unreadable' };
  }
};

const configuredHooksAreUsable = (context, { effectiveEnv, baselineEnv, hasLocalGitConfiguration }) => {
  const effective = hooksPathOf(context, effectiveEnv);
  if (effective.kind === 'unreadable') return 'BLOCKED — Git hook configuration could not be read safely.';
  if (hasLocalGitConfiguration) {
    const baseline = hooksPathOf(context, baselineEnv);
    if (baseline.kind === 'unreadable') return 'BLOCKED — Git hook configuration could not be read safely.';
    if (effective.kind !== baseline.kind || effective.value !== baseline.value) return refusal;
  }
  if (effective.kind === 'missing') return null;
  const gitOptions = {
    env: withoutGitLocation(effectiveEnv),
    encoding: 'utf8',
    timeout: 2_000,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  try {
    const hooksPath = effective.value;
    if (!hooksPath) throw new Error('empty hooks path');
    const root = execFileSync('git', [...context, 'rev-parse', '--show-toplevel'], gitOptions).replace(/\r?\n$/, '');
    const preCommit = resolve(root, hooksPath, 'pre-commit');
    if (!statSync(preCommit).isFile()) throw new Error('pre-commit is not a file');
    accessSync(preCommit, constants.X_OK);
  } catch {
    return 'BLOCKED — Configured Git hooks do not provide a usable pre-commit hook.';
  }
  return null;
};

const inspect = (
  raw,
  depth = 0,
  inheritedState = {
    husky: { exported: Object.hasOwn(process.env, 'HUSKY'), value: process.env.HUSKY === '0' },
    configuration: inheritedGitConfig(),
    context: [],
  },
) => {
  if (depth > 16) return null;
  const substitutions = evaluatedSubstitutions(raw, false, true);
  const substitutionRanges = substitutions
    .filter(({ index }) => raw[index] === '$' || raw[index] === '`')
    .map(({ index, script }) => [index, index + script.length + (raw[index] === '$' ? 3 : 2)]);
  const states = new Map([
    [
      0,
      {
        husky: { ...inheritedState.husky },
        configuration: cloneGitConfig(inheritedState.configuration),
        context: [...inheritedState.context],
      },
    ],
  ]);
  const snapshots = [];
  // Every segment's cheap STATIC checks (flags, HUSKY, inline hooksPath,
  // the env-option model above) run to completion before any of these
  // spawn a real `git config` subprocess — see MAX_PREFLIGHT_CALLS above
  // for why.
  const pendingPreflights = [];
  for (const segment of tokenize(raw, { literalHeredocs: true, scopes: true })) {
    if (substitutionRanges.some(([start, end]) => segment.start >= start && segment.start < end)) continue;
    const scope = segment.subshellScope;
    if (!states.has(scope)) {
      const parent = states.get(segment.subshellParent) ?? states.get(0);
      states.set(scope, {
        husky: { ...parent.husky },
        configuration: cloneGitConfig(parent.configuration),
        context: [...parent.context],
      });
    }
    const state = states.get(scope);
    // Expansions see the owning command's state before that command changes it.
    snapshots.push({
      start: segment.start,
      husky: { ...state.husky },
      configuration: cloneGitConfig(state.configuration),
      context: [...state.context],
    });
    let inspectedSegment = segment;
    let commandState = state;
    let exceededSplitDepth = false;
    for (let layers = 0; layers < 16; layers += 1) {
      const prefix = literalEnvPrefixOf(inspectedSegment);
      // An `env` invocation this parser does not model (an unrecognised
      // option, `-P`, or a wrapper standing ahead of `env`) cannot be proven
      // free of a hidden bypass, so it is refused here rather than falling
      // through to the generic command dispatch below. See ›
      // "refuses an ordinary commit behind a genuinely unrecognised env option, with no bypass present";
      // "keeps refusing inherited HUSKY behind a lone -v, and always refuses env -P"; and
      // "refuses env -S commands hidden behind a wrapper preceding env".
      if (prefix?.refuse) return refusal;
      if (prefix === null || prefix.split === null) break;
      const split = envSplitArguments(prefix.split);
      if (split === null) {
        inspectedSegment = null;
        break;
      }
      const environment = environmentFromOperations(prefix.operations, commandState);
      commandState = splitState(commandState, environment, envHusky(inspectedSegment));
      inspectedSegment = [...split, ...prefix.trailing];
      if (layers === 15) {
        // The loop above allows exactly 16 unwraps. A chain that still
        // carries an unresolved `env -S` beyond that bound must fail CLOSED
        // — never fall through and let the generic dispatch below treat the
        // still-wrapped remainder as an opaque, harmless command. See ›
        // "refuses a commit
        // bypass chained through 17 env -S unwraps, not only up to 16".
        const remaining = literalEnvPrefixOf(inspectedSegment);
        if (remaining?.refuse || (remaining && remaining.split !== null)) exceededSplitDepth = true;
      }
    }
    if (exceededSplitDepth) return refusalEnvSplitDepth;
    if (inspectedSegment === null) continue;
    let command = commandOf(inspectedSegment);
    if (inspectedSegment === segment && command.name === 'if') command = commandOf(command.args);
    // No real command name starts with `-`. Reaching one here means an
    // `env` option was written WHERE a command belongs — typically inside
    // an `env -S` split string instead of ahead of it — and this check
    // cannot tell what was meant, so it refuses rather than guess. See ›
    // "refuses env options
    // written inside an env -S split string instead of before it".
    if (command.name.startsWith('-')) return refusal;
    const environmentHusky = envHusky(inspectedSegment);
    const assignmentHusky = huskyAssignment(inspectedSegment, command);
    if (inspectedSegment === segment && command.name === 'export') {
      for (const { value } of command.args) {
        if (/^HUSKY=([01])$/.test(value)) state.husky.value = value === 'HUSKY=0';
        if (value === 'HUSKY' || /^HUSKY=/.test(value)) state.husky.exported = true;
        const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(value);
        if (assignment && isGitConfigEnvironmentKey(assignment[1])) {
          state.configuration[assignment[1]] = { exported: true, value: assignment[2] };
        } else if (isGitConfigEnvironmentKey(value)) {
          state.configuration[value] = { ...state.configuration[value], exported: true };
        }
      }
      continue;
    }
    if (inspectedSegment === segment && command.name === 'unset') {
      const names = unsetNames(command.args);
      if (names.includes('HUSKY')) {
        state.husky.value = false;
        state.husky.exported = false;
      }
      for (const key of names.filter(isGitConfigEnvironmentKey)) delete state.configuration[key];
      continue;
    }
    // A literal `cd` changes the directory a FOLLOWING bare `git` invocation
    // in the same shell scope runs in — the same repository context `-C`
    // already feeds the preflight below, so it is recorded the same way
    // instead of being invisible to it. See ›
    // "preflights the repository a GIT_DIR/GIT_WORK_TREE override or a
    // literal cd actually targets".
    if (inspectedSegment === segment && command.name === 'cd') {
      const dir = command.args.find(({ value }) => !value.startsWith('-'))?.value;
      if (dir) state.context.push('-C', dir);
      continue;
    }
    if (inspectedSegment === segment && !command.name && assignmentHusky !== null && segment[0]?.value !== 'env') {
      state.husky.value = assignmentHusky;
    }
    if (inspectedSegment === segment && !command.name) {
      for (const [key, value] of assignmentEntries(segment)) {
        if (!isGitConfigEnvironmentKey(key)) continue;
        state.configuration[key] = { exported: state.configuration[key]?.exported ?? false, value };
      }
      continue;
    }
    const environment = commandEnvironmentOf(inspectedSegment, command, commandState);
    if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(command.name)) {
      const script = shellScript(command.args);
      if (script) {
        const nested = inspect(
          script,
          depth + 1,
          {
            ...splitState(
              commandState,
              environment,
              environmentHusky ?? (assignmentHusky === null ? null : { exported: true, value: assignmentHusky }),
            ),
          },
        );
        if (nested) return nested;
      }
      continue;
    }
    if (command.name !== 'git' && command.name !== 'git.exe') continue;
    const operation = operationOf(command.args);
    if (!operation) continue;
    if (
      (environmentHusky?.value ?? assignmentHusky ?? (commandState.husky.exported && commandState.husky.value)) ||
      hasInlineHooksPath(command.args, operation) ||
      bypassesOperation(command.args, operation)
    ) {
      return refusal;
    }
    if (operation.value === 'commit') {
      pendingPreflights.push({
        context: [...environment.context, ...contextOptions(command.args, operation)],
        environment,
      });
    }
  }
  if (pendingPreflights.length > MAX_PREFLIGHT_CALLS) return refusalTooManyPreflights;
  for (const { context, environment } of pendingPreflights) {
    const configuration = configuredHooksAreUsable(context, environment);
    if (configuration) return configuration;
  }
  for (const { index, script } of substitutions) {
    let low = 0;
    let high = snapshots.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (snapshots[middle].start <= index) low = middle + 1;
      else high = middle;
    }
    const substitution = snapshots[low - 1] ?? inheritedState;
    const nested = inspect(script, depth + 1, substitution);
    if (nested) return nested;
  }
  return null;
};

function main() {
  const input = readHookInput();
  if (input === null) return 0;
  // One list, not a literal: this hook was launched for every shell surface
  // and then excused itself from all but Bash, so the pre-commit gate stayed
  // bypassable on the other one.
  if (!SHELL_TOOLS.includes(input.tool_name)) return 0;
  // Three outcomes, from the one shared contract (RP-80). `String(argv)` used
  // to stand here, and it did not merely fail to read an array — it produced a
  // plausible-looking string: `["git","commit","--no-verify"]` became
  // `git,commit,--no-verify`, where the tokeniser below never splits on a comma,
  // so the one flag this hook exists to refuse was silently absent. A guard that
  // converts what it cannot read into something it can is worse than one that
  // refuses, because it reports a check it did not perform.
  const parsed = shellCommandOf(input);
  if (parsed.kind === 'unreadable') {
    process.stderr.write(`${refusalText(parsed)}\n`);
    return 2;
  }
  // Positive test, not a list of the others: a member added later must not
  // reach `raw.replace(…)` below with `undefined`, which throws, exits 1, and
  // is read as allow.
  if (parsed.kind !== 'string') return 0;
  const raw = parsed.command;

  const reason = inspect(raw);
  if (reason) {
    process.stderr.write(`${reason}\n`);
    return 2;
  }
  return 0;
}

process.exit(main());
