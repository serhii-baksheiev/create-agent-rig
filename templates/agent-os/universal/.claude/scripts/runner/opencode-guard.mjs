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
// prints either nothing or a decision that allows the call. Anything else —
// a printed decision that asks or cannot be read, a spawn error, a timeout,
// any other exit — refuses the call. This is the second fail-closed
// availability exception `.claude/rules/invariants.md` names beside Probity's:
// the record of a judged call is what the attempt is trusted on.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

/** One JSON line per load/call record, under the attempt directory (`runDir`). */
export const ATTESTATION_FILE = 'opencode-guard.jsonl';
/** Written into `runDir` by the dispatcher once it has accepted the load record. */
export const ACCEPTANCE_FILE = 'opencode-guard.accepted';

/**
 * Bounded work: a guard child gets this long to exit before it is killed and
 * the call is refused — well under the ten-second mark
 * `.claude/rules/invariants.md` ("A guard that fails open must do provably
 * bounded work") asks every guard here to respect, even though this plugin
 * fails CLOSED on the bound, not open. Overridable only through
 * `defaultRunGuard`'s own `options.timeoutMs` parameter — never through the
 * environment, which the guard child's own `CLAUDE_PROJECT_DIR` already uses
 * for something else.
 */
export const GUARD_TIMEOUT_MS = 5_000;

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
 */
const HOOK_COMMAND_RE =
  /^node\s+"\$CLAUDE_PROJECT_DIR\/(\.claude\/hooks\/([A-Za-z0-9_-]+)\.mjs)"(?:\s+(.+))?$/;

function parseHookCommand(command) {
  if (typeof command !== 'string') return null;
  const match = HOOK_COMMAND_RE.exec(command.trim());
  if (!match) return null;
  const [, , hookName, argsText] = match;
  const args = typeof argsText === 'string' ? argsText.trim().split(/\s+/).filter(Boolean) : [];
  return { hookName, args };
}

/**
 * The guard chain the checkout's real `.claude/settings.json` wires for a
 * Claude Code tool-name matcher (`Bash`, `Write`) — read live, every call,
 * never cached and never duplicated here as a second list. Returns `null`
 * when the file, the matcher or any one of its hook lines cannot be read,
 * which the caller treats as a reason to refuse the whole call rather than
 * guess at a guard chain.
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
  const entry = preToolUse.find(
    (candidate) =>
      typeof candidate?.matcher === 'string' && candidate.matcher.split('|').includes(matcherWord),
  );
  if (!entry || !Array.isArray(entry.hooks)) return null;
  const chain = [];
  for (const hook of entry.hooks) {
    const parsed = parseHookCommand(hook?.command);
    if (!parsed) return null;
    chain.push(parsed);
  }
  return chain;
}

/** Repo-relative, POSIX-style guard path for a bare hook name — the spelling attestation records persist. */
const guardPathOf = (hookName) => `${HOOKS_DIR}/${hookName}.mjs`;

const resolveAgainstWorktree = (worktreeDir, candidate) =>
  path.isAbsolute(candidate) ? candidate : path.join(worktreeDir, candidate);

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

  if (tool === 'read') return { tool, kind: 'allow' };
  // A subagent's own calls reach this same hook under its own tool name; the
  // guard `.claude/settings.json` wires for Claude Code's subagent tool
  // (`guard-subagent-model`) is not run here (Decision 8, last bullet before
  // "The plugin attests").
  if (tool === 'subagent') return { tool, kind: 'allow' };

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
      payload: { tool_name: 'Bash', tool_input: { command: finalCommand } },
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
    const chain = loadChain(checkoutDir, 'Write');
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

  const record = callRecord({
    id: call?.id,
    tool: plan.tool,
    session: call?.session,
    verdict: verdict.decision,
    guards,
    ...(verdict.decision === 'refuse' && verdict.reason !== undefined ? { reason: verdict.reason } : {}),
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
 * - No shell: `spawn(process.execPath, [script, ...args], { shell: false })`.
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
    for (const key of ['PATH', 'TMPDIR', 'LANG', 'USER']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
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
        child = spawn(process.execPath, [scriptPath, ...args], {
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
