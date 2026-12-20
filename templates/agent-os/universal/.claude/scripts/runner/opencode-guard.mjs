#!/usr/bin/env node
// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "Shape.") — the
// pure decision module behind the OpenCode `rig-guard` plugin. Carries no
// OpenCode dependency (`node:` builtins only) so it stays importable under
// plain Node/vitest; the thin plugin shell at
// `.opencode/plugins/rig-guard/index.js` is the only thing that touches the
// OpenCode plugin SDK.
//
// There is no second guard implementation here: `judgeToolCall` translates an
// OpenCode tool call into the input the rig's EXISTING `.claude/hooks/*.mjs`
// guards already read, under the tool name Claude Code would give it, and
// dispatches to whichever guards the checkout's own `.claude/settings.json`
// wires for that name — never a second, hard-coded copy of that wiring
// (`.claude/rules/invariants.md`, "one mechanism, one implementation").
//
// Verdict rule (Decision 8): a guard passes a call only when it exits 0 and
// prints either nothing or a decision that allows the call — and only a
// top-level `decision: 'allow'` on the printed object is ever read as allow;
// any other value, a missing field, or output this plugin cannot parse as
// JSON refuses. Anything else — a printed decision that asks or cannot be
// read, a spawn error, a timeout, a guard that never reads its own payload,
// any other exit — refuses the call. See
// `test/template/runner-opencode-guard-interpreter.test.ts` (absent in a
// generated rig) › "refuses the call as a spawn failure when PATH holds no
// node binary" for the cannot-be-started case. This is the second
// fail-closed availability exception `.claude/rules/invariants.md` names
// beside Probity's: the record of a judged call is what the attempt is
// trusted on.
//
// Wiring this plugin trusts: `loadChain` runs every `PreToolUse` entry whose
// matcher names the call's own Claude Code tool word, in array order,
// concatenated into one chain — never only the first matching entry — and
// distrusts the WHOLE wiring (refuses, with no guard run) the moment any one
// entry's matcher cannot be read as names joined by `|`, a matching entry's
// hooks are not an array, or any hook command cannot be parsed into exactly
// `node "$CLAUDE_PROJECT_DIR/.claude/hooks/<name>.mjs" [args…]` with every
// trailing argument a literal token drawn from `[A-Za-z0-9_=.,:/-]`. See
// `test/template/runner-opencode-guard-tools.test.ts` (absent in a generated
// rig) › "runs both guards of two Bash-matching entries, in entry order, for
// a shell call".
//
// `read` and `subagent`, the two tools that pass with no guard chain, are
// accepted only with exactly the input fields this plugin has measured for
// them (`read` = `{path}`, `subagent` = `{agent, description, prompt}`). See
// `test/template/runner-opencode-guard-tools.test.ts` (absent in a generated
// rig) › "refuses a `read` call carrying any field beyond path, without
// running any guard".
//
// The attestation record `judgeToolCall` persists never carries a guard's
// own reason or any part of the tool's input — only the guard script's path
// and its verdict; the verdict RETURNED to the caller still carries the
// reason, because the session has to see why. See
// `test/template/runner-opencode-guard-attestation.test.ts` (absent in a
// generated rig) › "does not carry a real guard's own refusal text —
// including the input path it quotes — in the attestation record, even
// though the returned verdict still does".
//
// A guard that never reads its own payload fails the write asynchronously as
// an `error` event, not a synchronous throw; `defaultRunGuard` keeps a
// permanent listener on that event so it resolves as a refusal instead of an
// uncaught exception in this process, including one arriving after the
// call's own promise has already settled. See
// `test/template/runner-opencode-guard-wiring.test.ts` (absent in a
// generated rig) › "refuses, with no uncaughtException in this process, a
// guard that exits immediately without ever reading stdin".

import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

/** One JSON line per load/call record, under the attempt directory (`runDir`). */
export const ATTESTATION_FILE = 'opencode-guard.jsonl';
/** Written into `runDir` by the dispatcher once it has accepted the load record. */
export const ACCEPTANCE_FILE = 'opencode-guard.accepted';

/**
 * Bounded work: a guard child gets this long to exit before it is killed and
 * the call is refused. Overridable only through `defaultRunGuard`'s own
 * `options.timeoutMs` parameter — never through the environment, which the
 * guard child's own `CLAUDE_PROJECT_DIR` already uses for something else.
 *
 * Why 60 seconds: `probity-gate.mjs`, one guard this chain can dispatch to
 * (Write/Edit), has its own internal bound of 50 seconds
 * (`DEFAULT_TIMEOUT_MS`) before it gives up on the Probity launcher it
 * spawns. A shorter bound here would have killed that guard's own child
 * before it could finish and refused what the same guard allows under
 * Claude Code — so this module's own timeout must outlast the slowest guard
 * it is known to dispatch to. See
 * `test/template/runner-opencode-guard-verdict.test.ts` (absent in a generated rig) ›
 * "GUARD_TIMEOUT_MS is strictly greater than probity-gate's own default timeout".
 *
 * Limit: the kill (`SIGKILL`) reaches only the guard's own direct child
 * process — a guard that has itself spawned a grandchild can leave that
 * process running past the timeout. `probity-gate.mjs` starts the Probity
 * launcher detached, and `hooks/lib/edit-input.mjs` runs git; either one's
 * own child can outlive this kill.
 */
export const GUARD_TIMEOUT_MS = 60_000;

/**
 * A guard's stdout/stderr is capped at this many bytes. Past the cap the
 * stream is not silently truncated and read as if it were the whole answer —
 * it is treated the same as output this plugin cannot parse, which refuses
 * the call.
 */
export const MAX_GUARD_OUTPUT_BYTES = 64 * 1024;

const HOOKS_DIR = path.posix.join('.claude', 'hooks');

/**
 * One `.claude/hooks/<name>.mjs` wiring line, parsed into a bare hook name
 * and its literal extra arguments — never by shell-expanding
 * `$CLAUDE_PROJECT_DIR` from an environment (the plugin's own worktree
 * environment is not the checkout `.claude/settings.json` wiring describes).
 * A command this cannot parse into that exact shape returns `null`, and the
 * caller fails the whole chain closed rather than guess at it.
 *
 * A trailing argument is trusted only as a literal token drawn from
 * `[A-Za-z0-9_=.,:/-]` — no quote, `$` expansion or variable, `;`, `&&`, or
 * backtick. These tokens are forwarded as literal argv, never through a
 * shell (`defaultRunGuard` spawns with `shell: false`), so none of those
 * characters could ever run anything even if they slipped through — this
 * check is not about preventing execution, it is about distrusting wiring
 * this plugin cannot read as a closed set of literal tokens on its own
 * terms. One unreadable token fails the whole command, the same way an
 * unreadable interpreter or path does.
 */
const HOOK_COMMAND_RE =
  /^node\s+"\$CLAUDE_PROJECT_DIR\/(\.claude\/hooks\/([A-Za-z0-9_-]+)\.mjs)"(?:\s+(.+))?$/;
const ARG_TOKEN_RE = /^[A-Za-z0-9_=.,:/-]+$/;

function parseHookCommand(command) {
  if (typeof command !== 'string') return null;
  const match = HOOK_COMMAND_RE.exec(command.trim());
  if (!match) return null;
  const [, , hookName, argsText] = match;
  const args = typeof argsText === 'string' ? argsText.trim().split(/\s+/).filter(Boolean) : [];
  if (args.some((token) => !ARG_TOKEN_RE.test(token))) return null;
  return { hookName, args };
}

/**
 * A `PreToolUse` matcher word-list, parsed only when it is readable as
 * names joined by `|` — every word matching `[A-Za-z][A-Za-z0-9_]*`, no
 * empty segment, no wildcard, no regex-like fragment, no space-separated
 * form. Returns `null` otherwise, which `loadChain` treats as a reason to
 * distrust the WHOLE wiring, not only the entry that carries it — Claude
 * Code itself runs every `PreToolUse` entry whose matcher names the tool,
 * so a matcher this plugin cannot parse is exactly the kind of wiring it
 * should not guess at.
 */
const MATCHER_WORD_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function parseMatcher(matcher) {
  if (typeof matcher !== 'string' || matcher === '') return null;
  const words = matcher.split('|');
  if (words.some((word) => !MATCHER_WORD_RE.test(word))) return null;
  return words;
}

/**
 * The guard chain the checkout's real `.claude/settings.json` wires for a
 * Claude Code tool-name matcher (`Bash`, `Write`, `Edit`) — read live, every
 * call, never cached and never duplicated here as a second list. Every
 * `PreToolUse` entry whose matcher names the word runs, in array order,
 * concatenated into one chain — the same rule Claude Code itself follows —
 * never only the first matching entry. Returns `null` when the file cannot
 * be read, when ANY entry's matcher cannot be parsed (even one that does
 * not itself name this word — an unreadable matcher distrusts the whole
 * wiring, not just its own entry), when a matching entry's hooks are not an
 * array, or when any one of those hooks' commands cannot be parsed. `null`
 * is also returned when no entry names the word at all, so the caller
 * cannot tell "distrusted" from "nothing wired" apart — both refuse the
 * call rather than guess at a guard chain.
 */
function loadChain(checkoutDir, matcherWord) {
  let settings;
  try {
    settings = JSON.parse(
      readFileSync(path.join(checkoutDir, '.claude', 'settings.json'), 'utf8'),
    );
  } catch {
    return null;
  }
  const preToolUse = settings?.hooks?.PreToolUse;
  if (!Array.isArray(preToolUse)) return null;
  const chain = [];
  for (const entry of preToolUse) {
    const words = parseMatcher(entry?.matcher);
    if (!words) return null;
    if (!words.includes(matcherWord)) continue;
    if (!Array.isArray(entry.hooks)) return null;
    for (const hook of entry.hooks) {
      const parsed = parseHookCommand(hook?.command);
      if (!parsed) return null;
      chain.push(parsed);
    }
  }
  return chain.length > 0 ? chain : null;
}

/** Repo-relative, POSIX-style guard path for a bare hook name — the spelling attestation records persist. */
const guardPathOf = (hookName) => `${HOOKS_DIR}/${hookName}.mjs`;

/** The three Claude Code tool words `planCall` ever dispatches a chain for. */
const PLUGIN_MATCHER_WORDS = Object.freeze(['Bash', 'Write', 'Edit']);

const MAX_GUARDED_IMPORT_FILES = 64;
const MAX_GUARDED_IMPORT_FILE_BYTES = 256 * 1024;

// One forward scan per file, no backtracking across the excluded-char
// classes (`invariants.md`, "no recursion over input... one forward
// pass"). Matches both `import {…} from '…'` (including a specifier spread
// over several lines, since the negated class also matches `\n`) and the
// bare side-effect form `import '…'`; never `import.meta` (no whitespace
// follows `import`) or a dynamic `import(…)` call (same reason).
const STATIC_IMPORT_RE = /\bimport\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g;

function staticImportSpecifiers(source) {
  const specifiers = [];
  STATIC_IMPORT_RE.lastIndex = 0;
  let match;
  while ((match = STATIC_IMPORT_RE.exec(source))) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Every guard script `checkoutDir`'s own `.claude/settings.json` wires for
 * the tools `planCall` ever dispatches to (Bash, Write, Edit), plus every
 * module each of those scripts statically imports, transitively —
 * repo-relative, POSIX-style paths under `checkoutDir`, always including
 * `.claude/settings.json` itself. Reuses `loadChain`'s own settings parsing
 * rather than a second one (`.claude/rules/invariants.md`, "one mechanism,
 * one implementation"): any matcher word `loadChain` cannot resolve fails
 * this closed (`null`) the same way it fails `planCall`.
 *
 * Only a RELATIVE specifier (`./x`, `../x`) is followed; a bare or `node:`
 * specifier is left alone — it is not a file this checkout owns. Bounded:
 * at most `MAX_GUARDED_IMPORT_FILES` files, each capped at
 * `MAX_GUARDED_IMPORT_FILE_BYTES` — a cap hit, or a file that cannot be
 * read, also fails this closed rather than returning a partial set. See
 * `test/template/runner-opencode-exec.test.ts` (absent in a generated rig)
 * › "an extra hook wired in settings.json for Write holds when only the
 * worktree copy of its script changes" and › "a module an already-wired
 * guard script imports (shell-tools.mjs, used by guard-bash.mjs) holds when
 * only the worktree copy changes".
 * @param {string} checkoutDir
 * @returns {string[] | null}
 */
export function resolveGuardedPaths(checkoutDir) {
  const seedScripts = new Set();
  for (const word of PLUGIN_MATCHER_WORDS) {
    const chain = loadChain(checkoutDir, word);
    if (!chain) return null;
    for (const step of chain) seedScripts.add(guardPathOf(step.hookName));
  }

  const result = new Set(['.claude/settings.json']);
  const visited = new Set();
  const queue = [...seedScripts];
  while (queue.length > 0) {
    const relPath = queue.shift();
    if (visited.has(relPath)) continue;
    if (visited.size >= MAX_GUARDED_IMPORT_FILES) return null;
    visited.add(relPath);
    result.add(relPath);

    const absPath = path.join(checkoutDir, ...relPath.split('/'));
    let size;
    try {
      size = statSync(absPath).size;
    } catch {
      return null;
    }
    if (size > MAX_GUARDED_IMPORT_FILE_BYTES) return null;
    let text;
    try {
      text = readFileSync(absPath, 'utf8');
    } catch {
      return null;
    }

    for (const specifier of staticImportSpecifiers(text)) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const importedAbs = path.resolve(path.dirname(absPath), specifier);
      const importedRel = path.relative(checkoutDir, importedAbs).split(path.sep).join('/');
      if (!visited.has(importedRel)) queue.push(importedRel);
    }
  }
  return [...result].sort();
}

const resolveAgainstWorktree = (worktreeDir, candidate) =>
  path.isAbsolute(candidate) ? candidate : path.join(worktreeDir, candidate);

const MAX_PATH_ENTRIES = 256;

/** The real path of `candidate`, or null when it does not exist. */
function realPathOrNull(candidate) {
  try {
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
}

/** Keeps only absolute PATH entries whose real path is neither the worktree nor inside it. */
function filterGuardPath(rawPath, worktreeDir) {
  const realWorktree = realPathOrNull(worktreeDir) ?? path.resolve(worktreeDir);
  return rawPath
    .split(path.delimiter, MAX_PATH_ENTRIES)
    .filter((entry) => {
      if (!entry || !path.isAbsolute(entry)) return false;
      const realEntry = realPathOrNull(entry);
      return (
        realEntry !== null &&
        realEntry !== realWorktree &&
        !realEntry.startsWith(realWorktree + path.sep)
      );
    })
    .join(path.delimiter);
}

/** Does `obj` carry no own key outside `allowed`, and is it a plain-ish object at all? */
function hasOnlyKeys(obj, allowed) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowed.includes(key));
}

/**
 * Decides, with no side effects, what `judgeToolCall` should do with one
 * call: allow outright (the closed list's two no-guard tools), refuse
 * outright (every input-shape check this file enforces, and every tool
 * outside the closed list), or dispatch through a guard chain. Never reads
 * acceptance or writes attestation — `judgeToolCall` owns both.
 */
function planCall(call, checkoutDir, worktreeDir) {
  const tool = call?.tool;
  const input = call?.input;

  // The two no-guard tools in the closed list still accept only the input
  // fields this plugin has ever measured for them (RP-680 round-1 review —
  // Decision 8's "Shape" bullet states the input-field rule once, as a
  // general rule, before spelling out `shell`'s own fields as the example):
  // `read` = `{path}`, `subagent` = `{agent, description, prompt}`.
  if (tool === 'read') {
    if (!hasOnlyKeys(input, ['path'])) {
      return { tool, kind: 'refuse', reason: 'read call carries a field beyond path' };
    }
    if (typeof input.path !== 'string') {
      return { tool, kind: 'refuse', reason: 'read call is missing a string path' };
    }
    return { tool, kind: 'allow' };
  }
  // A subagent's own calls reach this same hook under its own tool name; the
  // guard `.claude/settings.json` wires for Claude Code's subagent tool
  // (`guard-subagent-model`) is not run here (Decision 8, last bullet before
  // "The plugin attests").
  if (tool === 'subagent') {
    if (!hasOnlyKeys(input, ['agent', 'description', 'prompt'])) {
      return {
        tool,
        kind: 'refuse',
        reason: 'subagent call carries a field beyond agent/description/prompt',
      };
    }
    const { agent, description, prompt } = input;
    if (typeof agent !== 'string' || typeof description !== 'string' || typeof prompt !== 'string') {
      return {
        tool,
        kind: 'refuse',
        reason: 'subagent call is missing a string agent/description/prompt',
      };
    }
    return { tool, kind: 'allow' };
  }

  if (tool === 'shell') {
    if (!hasOnlyKeys(input, ['command', 'workdir'])) {
      return { tool, kind: 'refuse', reason: 'shell call carries a field beyond command/workdir' };
    }
    const { command, workdir } = input;
    if (typeof command !== 'string') {
      return { tool, kind: 'refuse', reason: 'shell call has no string command' };
    }
    let finalCommand = command;
    if (workdir !== undefined) {
      if (typeof workdir !== 'string' || workdir.includes("'") || workdir.includes('\n')) {
        return { tool, kind: 'refuse', reason: 'shell workdir is unreadable' };
      }
      const resolved = resolveAgainstWorktree(worktreeDir, workdir);
      finalCommand = `cd '${resolved}' && ${command}`;
    }
    const chain = loadChain(checkoutDir, 'Bash');
    if (!chain) {
      return { tool, kind: 'refuse', reason: 'could not resolve the shell guard chain from settings.json' };
    }
    return {
      tool,
      kind: 'dispatch',
      chain,
      payload: {
        tool_name: 'Bash',
        tool_input: { command: finalCommand },
        hook_event_name: 'PreToolUse',
        cwd: worktreeDir,
      },
    };
  }

  if (tool === 'write') {
    if (!hasOnlyKeys(input, ['path', 'content'])) {
      return { tool, kind: 'refuse', reason: 'write call carries a field beyond path/content' };
    }
    const { path: inputPath, content } = input;
    if (typeof inputPath !== 'string' || typeof content !== 'string') {
      return { tool, kind: 'refuse', reason: 'write call is missing a string path/content' };
    }
    const chain = loadChain(checkoutDir, 'Write');
    if (!chain) {
      return { tool, kind: 'refuse', reason: 'could not resolve the write guard chain from settings.json' };
    }
    return {
      tool,
      kind: 'dispatch',
      chain,
      payload: {
        tool_name: 'Write',
        tool_input: { file_path: resolveAgainstWorktree(worktreeDir, inputPath), content },
        hook_event_name: 'PreToolUse',
        cwd: worktreeDir,
      },
    };
  }

  if (tool === 'edit') {
    if (!hasOnlyKeys(input, ['path', 'oldString', 'newString'])) {
      return { tool, kind: 'refuse', reason: 'edit call carries a field beyond path/oldString/newString' };
    }
    const { path: inputPath, oldString, newString } = input;
    if (
      typeof inputPath !== 'string' ||
      typeof oldString !== 'string' ||
      typeof newString !== 'string'
    ) {
      return {
        tool,
        kind: 'refuse',
        reason: 'edit call is missing a string path/oldString/newString',
      };
    }
    const chain = loadChain(checkoutDir, 'Edit');
    if (!chain) {
      return { tool, kind: 'refuse', reason: 'could not resolve the edit guard chain from settings.json' };
    }
    return {
      tool,
      kind: 'dispatch',
      chain,
      payload: {
        tool_name: 'Edit',
        tool_input: {
          file_path: resolveAgainstWorktree(worktreeDir, inputPath),
          old_string: oldString,
          new_string: newString,
        },
        hook_event_name: 'PreToolUse',
        cwd: worktreeDir,
      },
    };
  }

  // Every tool not named above is outside the closed list (Decision 8): no
  // probe ever saw `glob`, `grep`, `list`, `skill`, `webfetch`, `websearch`,
  // an MCP reader, or `execute` dispatch through a guard, and a tool name
  // that is not even a string is refused the same way.
  const toolName = typeof tool === 'string' ? tool : null;
  return { tool: toolName, kind: 'refuse', reason: `tool is outside the closed list: ${String(tool)}` };
}

/** `{kind:'load', pluginFile, digest, cwd, pid}` — exactly these five fields. */
export function loadRecord({ pluginFile, digest, cwd, pid }) {
  return { kind: 'load', pluginFile, digest, cwd, pid };
}

/**
 * `{kind:'call', id, tool, session, verdict, guards}`, plus `reason` only
 * when given — never a tool's own input, which this file never threads into
 * a record in the first place.
 */
export function callRecord({ id, tool, session, verdict, guards, reason }) {
  const record = { kind: 'call', id, tool, session, verdict, guards };
  if (reason !== undefined) record.reason = reason;
  return record;
}

/** One `appendFileSync` of one JSON line. A failed append throws — the caller decides what that means. */
export async function appendRecord(runDir, record) {
  appendFileSync(path.join(runDir, ATTESTATION_FILE), `${JSON.stringify(record)}\n`);
}

/**
 * Judges one OpenCode tool call. `ctx.runGuard` is the only thing this
 * function calls to run a guard — production code passes `defaultRunGuard`'s
 * returned function; tests pass a stub. Reads the acceptance file on every
 * call (no caching): Decision 8, "The plugin refuses every call until the
 * dispatcher has accepted its load record and written an acceptance file".
 */
export async function judgeToolCall(call, ctx) {
  const { checkoutDir, worktreeDir, runDir, runGuard } = ctx;

  if (!existsSync(path.join(runDir, ACCEPTANCE_FILE))) {
    return { decision: 'refuse', reason: 'no acceptance file in the attempt directory' };
  }

  const plan = planCall(call, checkoutDir, worktreeDir);
  const guards = [];
  let verdict;

  if (plan.kind === 'allow') {
    verdict = { decision: 'allow' };
  } else if (plan.kind === 'refuse') {
    verdict = { decision: 'refuse', reason: plan.reason };
  } else {
    verdict = { decision: 'allow' };
    for (const step of plan.chain) {
      const guardPath = guardPathOf(step.hookName);
      // Sequential by design: each guard must see the previous one's verdict
      // before the next one runs at all (Decision 8: "stops the chain at the
      // first refusal").
      const result = await runGuard(step.hookName, plan.payload, step.args ?? []);
      const decision = result?.decision === 'allow' ? 'allow' : 'refuse';
      guards.push({ guard: guardPath, verdict: decision });
      if (decision !== 'allow') {
        verdict = { decision: 'refuse', reason: result?.reason, guard: result?.guard ?? guardPath };
        break;
      }
    }
  }

  // The attestation record never carries a guard's own reason or any part
  // of the tool's input (`.claude/rules/invariants.md`'s remedy-belongs-to-
  // the-refusal shape, applied to this file's own record: the RETURNED
  // verdict above keeps `reason` for the session to read; the PERSISTED
  // record below names only the guard script and its verdict).
  const record = callRecord({
    id: call?.id,
    tool: plan.tool,
    session: call?.session,
    verdict: verdict.decision,
    guards,
  });

  try {
    await appendRecord(runDir, record);
  } catch (error) {
    // The record of a judged call is what the attempt is trusted on — a call
    // that could not be recorded is refused, even if every guard allowed it.
    return { decision: 'refuse', reason: `attestation could not be written: ${error?.message ?? error}` };
  }

  return verdict;
}

/**
 * Builds the `runGuard` function `judgeToolCall` dispatches to in
 * production: one guard, one child process, one verdict.
 *
 * - Resolves the guard script under the CHECKOUT, never the worktree
 *   (Decision 8: "the plugin runs the checkout's copy of that file, not the
 *   worktree's").
 * - No shell: `spawn('node', [script, ...args], { shell: false })` — the bare
 *   command `node`, resolved on the PATH this same function already passes
 *   to the child, never `process.execPath`. Measured directly
 *   (`tools/experiments/rp680/REPORT.md`, result 31): inside the OpenCode
 *   plugin host, `process.execPath` IS the `opencode` binary itself, so a
 *   guard spawned with it exits 1 printing OpenCode's own usage text and
 *   never runs at all — every call would then read as refused, by this same
 *   module's own verdict rule. The bare command `node`, found on PATH,
 *   exits 0 with the guard's own answer. Limit: the first remaining PATH
 *   entry that holds a `node` decides the interpreter, and nothing checks
 *   that it is Node. An entry that is relative, empty, missing, or — by
 *   real path — the worktree or inside it is dropped first. See
 *   `test/template/runner-opencode-guard-interpreter.test.ts` (absent in a generated rig) ›
 *   "refuses, never running the stub node, with PATH holding %s ahead of a real node",
 *   › "refuses as a start failure when every PATH entry is relative, empty or inside the worktree" and
 *   › "refuses, never running the stub node, with PATH holding a symlink to the worktree ahead of a real node".
 * - The guard child's environment is exactly `PATH`, `TMPDIR`, `LANG`,
 *   `USER`, this process's own `HOME`, and `CLAUDE_PROJECT_DIR` set to the
 *   worktree — nothing ambient. Its working directory is the worktree.
 * - The payload reaches it as JSON on stdin; any extra `args` are forwarded
 *   as literal argv, after the script path.
 * - Bounded: stdout/stderr are capped at `MAX_GUARD_OUTPUT_BYTES`, and the
 *   child is killed and the call refused once `GUARD_TIMEOUT_MS` elapses
 *   with no exit.
 */
export function defaultRunGuard({ checkoutDir, worktreeDir }, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : GUARD_TIMEOUT_MS;

  return function runGuard(hookName, payload, args = []) {
    const guardPath = guardPathOf(hookName);
    const scriptPath = path.join(checkoutDir, '.claude', 'hooks', `${hookName}.mjs`);

    const env = { HOME: process.env.HOME, CLAUDE_PROJECT_DIR: worktreeDir };
    for (const key of ['TMPDIR', 'LANG', 'USER']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    if (process.env.PATH !== undefined) env.PATH = filterGuardPath(process.env.PATH, worktreeDir);

    if (env.PATH === '') {
      return Promise.resolve({
        decision: 'refuse',
        reason: 'guard failed to start: PATH holds no entry after dropping relative, empty and in-worktree ones',
        guard: guardPath,
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ ...result, guard: guardPath });
      };

      let child;
      try {
        child = spawn('node', [scriptPath, ...args], {
          cwd: worktreeDir,
          env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ decision: 'refuse', reason: `guard failed to start: ${error?.message ?? error}` });
        return;
      }

      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // best-effort: the close/error handler below still settles this promise
        }
        finish({ decision: 'refuse', reason: `guard timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      // RP-680 round-1 review — a guard that never reads its own stdin (exits
      // immediately, or is killed by the timeout above before it ever reads)
      // makes the write fail ASYNCHRONOUSLY as an `error` event on this
      // stream — not as a synchronous throw the try/catch below could catch.
      // With no listener here, that `error` event has no handler and becomes
      // an uncaughtException in THIS process, not a refused call. The
      // listener stays attached for the stream's whole lifetime (never
      // removed once `finish` has settled), because the error can land on a
      // later tick than the child's own `close` event — measured directly:
      // this file's own test fixtures. `finish` is already idempotent, so an
      // error arriving after the promise has settled is swallowed here
      // instead of escaping uncaught.
      child.stdin.on('error', (error) => {
        finish({ decision: 'refuse', reason: `guard did not take its input: ${error?.message ?? error}` });
      });

      let stdoutBytes = 0;
      let stdoutTruncated = false;
      const stdoutChunks = [];
      child.stdout.on('data', (chunk) => {
        if (stdoutTruncated) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_GUARD_OUTPUT_BYTES) {
          stdoutTruncated = true;
          stdoutChunks.length = 0;
          return;
        }
        stdoutChunks.push(chunk);
      });

      let stderrBytes = 0;
      let stderrTruncated = false;
      const stderrChunks = [];
      child.stderr.on('data', (chunk) => {
        if (stderrTruncated) return;
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_GUARD_OUTPUT_BYTES) {
          stderrTruncated = true;
          stderrChunks.length = 0;
          return;
        }
        stderrChunks.push(chunk);
      });

      child.on('error', (error) => {
        finish({ decision: 'refuse', reason: `guard failed to start: ${error?.message ?? error}` });
      });

      child.on('close', (code) => {
        if (stdoutTruncated || stderrTruncated) {
          finish({ decision: 'refuse', reason: `guard output exceeded ${MAX_GUARD_OUTPUT_BYTES} bytes` });
          return;
        }
        const outText = Buffer.concat(stdoutChunks).toString('utf8').trim();
        const errText = Buffer.concat(stderrChunks).toString('utf8').trim();

        if (code === 0) {
          if (outText === '') {
            finish({ decision: 'allow' });
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(outText);
          } catch {
            parsed = undefined;
          }
          if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
            finish({ decision: 'refuse', reason: 'guard printed output this plugin cannot read' });
            return;
          }
          if (parsed.decision === 'allow') {
            finish({ decision: 'allow' });
            return;
          }
          finish({
            decision: 'refuse',
            reason:
              typeof parsed.reason === 'string'
                ? parsed.reason
                : `guard printed a ${String(parsed.decision)} decision`,
          });
          return;
        }

        if (code === 2) {
          finish({ decision: 'refuse', reason: errText || 'guard refused (exit 2)' });
          return;
        }

        finish({ decision: 'refuse', reason: `guard exited with code ${String(code)}` });
      });

      try {
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      } catch {
        // The close/error handler above still settles this promise either way.
      }
    });
  };
}
