// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "Shape.") — the
// OpenCode guard plugin's closed tool list, input-field acceptance and the
// guard chain each tool dispatches to. This file pins `judgeToolCall` alone,
// through a hand-written `runGuard` stub that records what it was asked to
// run and always answers `allow`, so every case here is about DISPATCH
// (which guards, in what order, with what payload) and never about a real
// guard's own verdict (`runner-opencode-guard-verdict.test.ts` owns that) or
// about which copy of a guard script runs (`runner-opencode-guard-wiring.test.ts`
// owns that).
//
// `opencode-guard.mjs` does not exist yet
// (`templates/agent-os/universal/.claude/scripts/runner/opencode-guard.mjs`).
// Every test below is RED for that reason — importing it throws
// `ERR_MODULE_NOT_FOUND` — not for a mistake in the test itself.
//
// The guard CHAIN a tool dispatches to is read from the checkout's real
// `.claude/settings.json` (Decision 8: "the guards it runs are the ones the
// checkout's `.claude/settings.json` wires for that name"), so `checkoutDir`
// below is this repository's own `templates/agent-os/universal` — not a
// fixture copy. That is deliberate: if `settings.json`'s wiring ever
// changes, this test's expectations have to change with it, which is the
// point of reading it live instead of — as the round-2 code review
// corrected this paragraph to say — DUPLICATING its guard-chain-per-tool
// WIRING in a second place `opencode-guard.mjs` would have to keep in sync
// by hand (`.claude/rules/invariants.md`, "one mechanism, one
// implementation"). The per-tool EXPECTATIONS below are still hard-coded,
// on purpose: a test that re-derived its own expectation from the same
// `loadChain` it is testing would be the "same computation run twice"
// defect `invariants.md`'s "independent-oracle invariant" names — this file
// hard-codes what `templates/agent-os/universal/.claude/settings.json`
// wires TODAY and goes red the day that wiring changes without this file
// changing too, which is the point.
//
// Pinned surface this file requires of `opencode-guard.mjs`:
//   judgeToolCall(call: {tool, input, id?, session?}, ctx: {
//     checkoutDir: string, worktreeDir: string, runDir: string,
//     runGuard: (hookName: string, payload: unknown, args: string[]) =>
//       Promise<{decision: 'allow' | 'refuse', reason?: string, guard?: string}>,
//   }) => Promise<{decision: 'allow' | 'refuse', reason?: string, guard?: string}>
//   ACCEPTANCE_FILE: string  — written into `runDir` to open the acceptance gate
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const moduleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs'),
).href;
const load = () => import(moduleUrl);

const pending: string[] = [];
afterEach(async () => {
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir) await removeFixture(dir);
  }
});

/** A fresh worktree-shaped and runDir-shaped pair of scratch directories, acceptance already open. */
async function scratch(): Promise<{ worktreeDir: string; runDir: string }> {
  const worktreeDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-worktree-'));
  const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
  pending.push(worktreeDir, runDir);
  const { ACCEPTANCE_FILE } = await load();
  await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
  return { worktreeDir, runDir };
}

interface StubCall {
  hookName: string;
  payload: unknown;
  args: string[];
}

/** Records every call it is asked to judge, and always answers allow. */
function recordingStub(): {
  runGuard: (hookName: string, payload: unknown, args: string[]) => Promise<{ decision: 'allow' }>;
  calls: StubCall[];
} {
  const calls: StubCall[] = [];
  return {
    calls,
    runGuard: async (hookName, payload, args) => {
      calls.push({ hookName, payload, args: args ?? [] });
      return { decision: 'allow' };
    },
  };
}

async function ctxWith(overrides: Partial<Record<string, unknown>> = {}) {
  const { worktreeDir, runDir } = await scratch();
  const { runGuard, calls } = recordingStub();
  return {
    calls,
    ctx: { checkoutDir: universal, worktreeDir, runDir, runGuard, ...overrides },
  };
}

/**
 * A scratch checkout whose `.claude/settings.json` is exactly `settingsText`
 * — or has no such file at all when `settingsText` is `null`. Used only by
 * the "wiring that cannot be read fails closed" cases below: every other
 * describe block in this file reads the real, valid `.claude/settings.json`
 * under `universal` on purpose (see this file's header comment).
 */
async function scratchCheckoutWithSettings(settingsText: string | null): Promise<string> {
  const checkoutDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-checkout-'));
  pending.push(checkoutDir);
  if (settingsText !== null) {
    await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
    await writeFile(path.join(checkoutDir, '.claude', 'settings.json'), settingsText, 'utf8');
  }
  return checkoutDir;
}

async function ctxWithCheckout(checkoutDir: string) {
  const { worktreeDir, runDir } = await scratch();
  const { runGuard, calls } = recordingStub();
  return { calls, ctx: { checkoutDir, worktreeDir, runDir, runGuard } };
}

const VALID_HOOK_LINE = (name: string): unknown => ({
  type: 'command',
  command: `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${name}.mjs"`,
});

/** A minimal but otherwise well-formed settings.json, wiring `hookLine` for `matcher`. */
function settingsWiring(matcher: string, hookLine: unknown): string {
  return JSON.stringify({
    hooks: { PreToolUse: [{ matcher, hooks: [hookLine] }] },
  });
}

const CALLS_BY_TOOL: Record<'shell' | 'write', { tool: string; input: unknown; matcher: string }> =
  {
    shell: { tool: 'shell', input: { command: 'echo hi' }, matcher: 'Bash' },
    write: { tool: 'write', input: { path: 'a.txt', content: 'hi' }, matcher: 'Write' },
  };

describe('RP-680 Decision 8 — judgeToolCall: the closed tool list', () => {
  it('lets `read` pass without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall({ tool: 'read', input: { path: 'a.txt' } }, ctx);

    expect(verdict.decision).toBe('allow');
    expect(calls).toEqual([]);
  });

  it("lets `subagent` pass without running the guard settings.json wires for Claude Code's Agent matcher", async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'subagent', input: { agent: 'general', description: 'x', prompt: 'y' } },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
    // The repo's own settings.json wires `guard-subagent-model` for the
    // `Agent` matcher — proving it was never run, not merely that SOME guard
    // allowed, is the whole point of this test (Decision 8: "the guard
    // `.claude/settings.json` wires for Claude Code's subagent tool is not
    // run").
    expect(calls).toEqual([]);
  });

  // RP-680 round-1 review — Decision 8's "Shape" bullet states the input-field
  // rule once, as a general rule ("The plugin accepts a call only with the
  // input fields it was measured with, and refuses a call that carries any
  // other"), before spelling out `shell`'s own fields as the example. `read`
  // and `subagent` are the two tools in the closed list that pass with no
  // guard chain, and the measured field sets for them (`tools/experiments/
  // rp680/REPORT.md` result 2; `raw/probe2-guard-refusal.plugin.log` line 4
  // for `read`; `raw/probe5-write-tools-subagent.plugin.log` line 5 for
  // `subagent`) are `read` = `{path}` and `subagent` =
  // `{agent, description, prompt}`. No other field of either tool was
  // measured, so this file reports no shape it could not establish from the
  // raw logs.
  describe('measured input shapes for the no-guard tools (`read`, `subagent`)', () => {
    it('refuses a `read` call carrying any field beyond path, without running any guard', async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall(
        { tool: 'read', input: { path: 'a.txt', extra: 'x' } },
        ctx,
      );

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it('refuses a `read` call missing path, without running any guard', async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall({ tool: 'read', input: {} }, ctx);

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it('refuses a `read` call whose path is not a string, without running any guard', async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall({ tool: 'read', input: { path: 42 } }, ctx);

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it.each([
      ['a string', 'not-an-object'],
      ['null', null],
      ['an array', ['a.txt']],
    ])(
      'refuses a `read` call whose input is %s, not an object, without running any guard',
      async (_label, input) => {
        const { judgeToolCall } = await load();
        const { ctx, calls } = await ctxWith();

        const verdict = await judgeToolCall({ tool: 'read', input }, ctx);

        expect(verdict.decision).toBe('refuse');
        expect(calls).toEqual([]);
      },
    );

    it('refuses a `subagent` call carrying any field beyond agent/description/prompt, without running any guard', async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall(
        {
          tool: 'subagent',
          input: { agent: 'general', description: 'x', prompt: 'y', extra: 'bad' },
        },
        ctx,
      );

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it('refuses a `subagent` call missing prompt, without running any guard', async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall(
        { tool: 'subagent', input: { agent: 'general', description: 'x' } },
        ctx,
      );

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it('refuses a `subagent` call whose prompt is not a string, without running any guard', async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall(
        { tool: 'subagent', input: { agent: 'general', description: 'x', prompt: 7 } },
        ctx,
      );

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it.each([
      ['a string', 'not-an-object'],
      ['null', null],
      ['an array', ['general', 'x', 'y']],
    ])(
      'refuses a `subagent` call whose input is %s, not an object, without running any guard',
      async (_label, input) => {
        const { judgeToolCall } = await load();
        const { ctx, calls } = await ctxWith();

        const verdict = await judgeToolCall({ tool: 'subagent', input }, ctx);

        expect(verdict.decision).toBe('refuse');
        expect(calls).toEqual([]);
      },
    );
  });

  const refusedTools = [
    ['glob', { pattern: '*.ts' }],
    ['grep', { pattern: 'TODO' }],
    ['list', { path: '.' }],
    ['skill', { name: 'worktree-task' }],
    ['webfetch', { url: 'https://example.com' }],
    ['websearch', { query: 'rig' }],
    // a representative MCP-style reader: no probe ever saw one called, and
    // the exact names OpenCode exposes for a declared server are not part of
    // the closed list regardless of their spelling.
    ['contextseven_get-library-docs', { libraryId: 'x' }],
    // the code-execution tool: its own inner calls were never measured
    // (RP-680's probe, result 6/8), so the outer call itself is refused.
    ['execute', { code: 'return 1' }],
  ] as const;

  for (const [tool, input] of refusedTools) {
    it(`refuses the \`${tool}\` tool without running any guard`, async () => {
      const { judgeToolCall } = await load();
      const { ctx, calls } = await ctxWith();

      const verdict = await judgeToolCall({ tool, input }, ctx);

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });
  }

  it('refuses a tool name outside the closed list even when it is not a string', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall({ tool: null, input: {} }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });
});

describe('RP-680 Decision 8 — judgeToolCall: shell dispatch', () => {
  it('runs exactly block-no-verify then guard-bash, in that order, for a plain command', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall({ tool: 'shell', input: { command: 'echo hi' } }, ctx);

    expect(verdict.decision).toBe('allow');
    expect(calls.map((c) => c.hookName)).toEqual(['block-no-verify', 'guard-bash']);
    for (const call of calls) {
      expect(call.payload).toEqual({
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
        hook_event_name: 'PreToolUse',
        cwd: ctx.worktreeDir,
      });
    }
  });

  it('stops the chain at the first refusal and never runs the next shell guard', async () => {
    const { judgeToolCall } = await load();
    const { worktreeDir, runDir } = await scratch();
    const calls: StubCall[] = [];
    const ctx = {
      checkoutDir: universal,
      worktreeDir,
      runDir,
      runGuard: async (hookName: string, payload: unknown, args: string[]) => {
        calls.push({ hookName, payload, args });
        if (hookName === 'block-no-verify') return { decision: 'refuse', reason: 'stub-refusal' };
        return { decision: 'allow' };
      },
    };

    const verdict = await judgeToolCall({ tool: 'shell', input: { command: 'echo hi' } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('stub-refusal');
    expect(calls.map((c) => c.hookName)).toEqual(['block-no-verify']);
  });

  it('prefixes a relative workdir, resolved absolute against the worktree, as a single-quoted leading cd', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    await judgeToolCall({ tool: 'shell', input: { command: 'pwd', workdir: 'sub/dir' } }, ctx);

    const expectedDir = path.join(ctx.worktreeDir, 'sub', 'dir');
    expect(calls[0]?.payload).toEqual({
      tool_name: 'Bash',
      tool_input: { command: `cd '${expectedDir}' && pwd` },
      hook_event_name: 'PreToolUse',
      cwd: ctx.worktreeDir,
    });
  });

  it('leaves an already-absolute workdir unresolved but still single-quoted', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    await judgeToolCall({ tool: 'shell', input: { command: 'pwd', workdir: '/tmp' } }, ctx);

    expect(calls[0]?.payload).toEqual({
      tool_name: 'Bash',
      tool_input: { command: "cd '/tmp' && pwd" },
      hook_event_name: 'PreToolUse',
      cwd: ctx.worktreeDir,
    });
  });

  it('refuses a workdir holding a single quote, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: 'pwd', workdir: "/tmp/o'brien" } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('refuses a workdir holding a line break, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: 'pwd', workdir: '/tmp/a\nb' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('refuses a shell call that asks to run in the background, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: 'sleep 100', background: true } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('refuses a shell call carrying any field beyond command/workdir, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: 'echo hi', description: 'say hi' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('refuses a shell call with no string command, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall({ tool: 'shell', input: { command: 42 } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });
});

describe('RP-680 Decision 8 — judgeToolCall: write/edit dispatch', () => {
  it('runs exactly guard-secret-file, guard-rulebook, then probity-gate --harness=claude for `write`', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'notes.txt', content: 'hello' } },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
    expect(calls.map((c) => c.hookName)).toEqual([
      'guard-secret-file',
      'guard-rulebook',
      'probity-gate',
    ]);
    expect(calls[2]?.args).toEqual(['--harness=claude']);
    const expectedPath = path.join(ctx.worktreeDir, 'notes.txt');
    for (const call of calls) {
      expect(call.payload).toEqual({
        tool_name: 'Write',
        tool_input: { file_path: expectedPath, content: 'hello' },
        hook_event_name: 'PreToolUse',
        cwd: ctx.worktreeDir,
      });
    }
  });

  it('resolves an already-absolute write path unchanged', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();
    const absPath = path.join(ctx.worktreeDir, 'deep', 'notes.txt');

    await judgeToolCall({ tool: 'write', input: { path: absPath, content: 'hi' } }, ctx);

    expect(calls[0]?.payload).toMatchObject({ tool_input: { file_path: absPath } });
  });

  it('refuses a write call carrying any field beyond path/content, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'a.txt', content: 'hi', encoding: 'utf8' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('refuses a write call with no string content, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall({ tool: 'write', input: { path: 'a.txt' } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('runs exactly guard-secret-file, guard-rulebook, then probity-gate --harness=claude for `edit`', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      {
        tool: 'edit',
        input: { path: 'notes.txt', oldString: 'one', newString: 'two' },
      },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
    expect(calls.map((c) => c.hookName)).toEqual([
      'guard-secret-file',
      'guard-rulebook',
      'probity-gate',
    ]);
    expect(calls[2]?.args).toEqual(['--harness=claude']);
    const expectedPath = path.join(ctx.worktreeDir, 'notes.txt');
    for (const call of calls) {
      expect(call.payload).toEqual({
        tool_name: 'Edit',
        tool_input: { file_path: expectedPath, old_string: 'one', new_string: 'two' },
        hook_event_name: 'PreToolUse',
        cwd: ctx.worktreeDir,
      });
    }
  });

  it('refuses an edit call carrying any field beyond path/oldString/newString, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      {
        tool: 'edit',
        input: { path: 'a.txt', oldString: 'one', newString: 'two', replaceAll: true },
      },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('refuses an edit call whose oldString/newString are not both strings, without running any guard', async () => {
    const { judgeToolCall } = await load();
    const { ctx, calls } = await ctxWith();

    const verdict = await judgeToolCall(
      { tool: 'edit', input: { path: 'a.txt', oldString: 'one', newString: 7 } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });
});

describe('RP-680 Decision 8 — wiring that cannot be read fails closed', () => {
  const malformedSettings: Array<[string, string | null]> = [
    ["the checkout's .claude/settings.json is missing entirely", null],
    ['.claude/settings.json is not JSON', '{ not json at all'],
    [
      '.claude/settings.json has no matcher entry for the tool',
      // Valid JSON, valid hook lines — just no PreToolUse entry whose
      // matcher names Bash or Write, so loadChain finds no matching entry.
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Agent', hooks: [VALID_HOOK_LINE('guard-subagent-model')] }],
        },
      }),
    ],
  ];

  for (const [tool, { input, matcher }] of Object.entries(CALLS_BY_TOOL) as Array<
    [keyof typeof CALLS_BY_TOOL, (typeof CALLS_BY_TOOL)[keyof typeof CALLS_BY_TOOL]]
  >) {
    for (const [scenarioName, settingsText] of malformedSettings) {
      it(`refuses a \`${tool}\` call without running any guard when ${scenarioName}`, async () => {
        const { judgeToolCall } = await load();
        const checkoutDir = await scratchCheckoutWithSettings(settingsText);
        const { ctx, calls } = await ctxWithCheckout(checkoutDir);

        const verdict = await judgeToolCall({ tool, input }, ctx);

        expect(verdict.decision).toBe('refuse');
        expect(calls).toEqual([]);
      });
    }

    it(`refuses a \`${tool}\` call without running any guard when its hook command uses a different interpreter`, async () => {
      const { judgeToolCall } = await load();
      const checkoutDir = await scratchCheckoutWithSettings(
        settingsWiring(matcher, {
          type: 'command',
          command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/guard-bash.mjs"',
        }),
      );
      const { ctx, calls } = await ctxWithCheckout(checkoutDir);

      const verdict = await judgeToolCall({ tool, input }, ctx);

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it(`refuses a \`${tool}\` call without running any guard when its hook command names a path outside .claude/hooks/`, async () => {
      const { judgeToolCall } = await load();
      const checkoutDir = await scratchCheckoutWithSettings(
        settingsWiring(matcher, {
          type: 'command',
          command: 'node "$CLAUDE_PROJECT_DIR/scripts/guard-bash.mjs"',
        }),
      );
      const { ctx, calls } = await ctxWithCheckout(checkoutDir);

      const verdict = await judgeToolCall({ tool, input }, ctx);

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    it(`refuses a \`${tool}\` call without running any guard when its hook command's path holds a .. segment`, async () => {
      const { judgeToolCall } = await load();
      const checkoutDir = await scratchCheckoutWithSettings(
        settingsWiring(matcher, {
          type: 'command',
          command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/../../etc/guard-bash.mjs"',
        }),
      );
      const { ctx, calls } = await ctxWithCheckout(checkoutDir);

      const verdict = await judgeToolCall({ tool, input }, ctx);

      expect(verdict.decision).toBe('refuse');
      expect(calls).toEqual([]);
    });

    // RP-680 round-1 review corrects the comment that used to sit here. It
    // read: a hook command's trailing-args group matches everything after
    // the closing quote — `&& rm -rf /` included — and because that text is
    // never handed to a shell (`shell: false`), a shell operator there is
    // inert by construction and not a case worth refusing. The review
    // narrowed that: the wiring is a SECOND thing worth distrusting on its
    // own terms, independent of whether the forwarded text can ever run a
    // shell — a settings.json this plugin cannot read as a closed set of
    // literal tokens is wiring it should not trust at all. See "wiring
    // arguments are literal tokens only" below, which pins the refusal this
    // comment used to rule out.
  }
});

// RP-680 round-1 review — every matching wiring entry runs, not merely the
// first one `Array.prototype.find` would return for a matcher word. Claude
// Code itself runs every `PreToolUse` entry whose matcher names the tool, in
// array order; `loadChain`'s `.find()` stops at the first one, which is
// invisible while a real settings.json only ever wires one entry per word
// and visible the moment it wires two.
describe('RP-680 round-1 review — every matching wiring entry runs', () => {
  /** A settings.json with exactly the given PreToolUse entries, in order. */
  function settingsWithEntries(entries: Array<{ matcher: string; hooks: unknown[] }>): string {
    return JSON.stringify({ hooks: { PreToolUse: entries } });
  }

  const hookLine = (name: string): unknown => ({
    type: 'command',
    command: `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${name}.mjs"`,
  });

  /** A stub runGuard that allows every guard except the ones named `refuseOn`. */
  function discriminatingStub(refuseOn: string[]) {
    const calls: StubCall[] = [];
    return {
      calls,
      runGuard: async (hookName: string, payload: unknown, args: string[]) => {
        calls.push({ hookName, payload, args: args ?? [] });
        return refuseOn.includes(hookName)
          ? { decision: 'refuse' as const, reason: `refused-by-${hookName}` }
          : { decision: 'allow' as const };
      },
    };
  }

  it('runs both guards of two Bash-matching entries, in entry order, for a shell call', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchCheckoutWithSettings(
      settingsWithEntries([
        { matcher: 'Bash', hooks: [hookLine('fixture-guard-a')] },
        { matcher: 'Bash', hooks: [hookLine('fixture-guard-b')] },
      ]),
    );
    const { worktreeDir, runDir } = await scratch();
    const { runGuard, calls } = discriminatingStub(['fixture-guard-b']);
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard };

    const verdict = await judgeToolCall({ tool: 'shell', input: { command: 'echo hi' } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('refused-by-fixture-guard-b');
    expect(calls.map((c) => c.hookName)).toEqual(['fixture-guard-a', 'fixture-guard-b']);
  });

  it('runs both guards of two Write-matching entries, in entry order, for a write call', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchCheckoutWithSettings(
      settingsWithEntries([
        { matcher: 'Write', hooks: [hookLine('fixture-guard-a')] },
        { matcher: 'Write|Edit', hooks: [hookLine('fixture-guard-b')] },
      ]),
    );
    const { worktreeDir, runDir } = await scratch();
    const { runGuard, calls } = discriminatingStub(['fixture-guard-b']);
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'a.txt', content: 'hi' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('refused-by-fixture-guard-b');
    expect(calls.map((c) => c.hookName)).toEqual(['fixture-guard-a', 'fixture-guard-b']);
  });
});

// RP-680 round-1 review — the tool's own Claude Code name selects which
// wiring entry runs: `edit` reads the entry whose matcher names `Edit`,
// never a hard-coded `Write` lookup reused for both tools. The real
// settings.json wires one entry matching both words
// (`Write|Edit|MultiEdit|NotebookEdit|apply_patch`), which hides a lookup
// that reused the wrong word; these fixtures wire each word on its own.
describe("RP-680 round-1 review — the tool's own Claude name selects the wiring entry", () => {
  it('runs an Edit-only entry for an edit call, and refuses it', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchCheckoutWithSettings(
      settingsWiring('Edit', {
        type: 'command',
        command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs"',
      }),
    );
    const { worktreeDir, runDir } = await scratch();
    const calls: StubCall[] = [];
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: async (hookName: string, payload: unknown, args: string[]) => {
        calls.push({ hookName, payload, args: args ?? [] });
        return { decision: 'refuse' as const, reason: 'refused-by-edit-only-entry' };
      },
    };

    const verdict = await judgeToolCall(
      { tool: 'edit', input: { path: 'a.txt', oldString: 'one', newString: 'two' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('refused-by-edit-only-entry');
    expect(calls.map((c) => c.hookName)).toEqual(['fixture-guard']);
  });

  it('does not run an Edit-only entry for a write call — there is no Write-matching entry to find', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchCheckoutWithSettings(
      settingsWiring('Edit', {
        type: 'command',
        command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs"',
      }),
    );
    const { ctx, calls } = await ctxWithCheckout(checkoutDir);

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'a.txt', content: 'hi' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });

  it('runs a Write-only entry for a write call, and refuses it', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchCheckoutWithSettings(
      settingsWiring('Write', {
        type: 'command',
        command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs"',
      }),
    );
    const { worktreeDir, runDir } = await scratch();
    const calls: StubCall[] = [];
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: async (hookName: string, payload: unknown, args: string[]) => {
        calls.push({ hookName, payload, args: args ?? [] });
        return { decision: 'refuse' as const, reason: 'refused-by-write-only-entry' };
      },
    };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'a.txt', content: 'hi' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('refused-by-write-only-entry');
    expect(calls.map((c) => c.hookName)).toEqual(['fixture-guard']);
  });

  it('does not run a Write-only entry for an edit call — there is no Edit-matching entry to find', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchCheckoutWithSettings(
      settingsWiring('Write', {
        type: 'command',
        command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs"',
      }),
    );
    const { ctx, calls } = await ctxWithCheckout(checkoutDir);

    const verdict = await judgeToolCall(
      { tool: 'edit', input: { path: 'a.txt', oldString: 'one', newString: 'two' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(calls).toEqual([]);
  });
});

// RP-680 round-1 review — a matcher the plugin cannot read exactly refuses
// EVERY call, not only calls for the tool whose word the malformed entry was
// supposed to name. `.find()`'s predicate only ever asks "does this one
// entry's matcher include my word", so a malformed entry elsewhere in the
// array was invisible as long as some OTHER entry still matched — this pins
// that the whole wiring is distrusted once any one entry's matcher cannot be
// read as names-joined-by-`|`.
describe('RP-680 round-1 review — an unreadable matcher refuses every call, even beside a well-formed entry', () => {
  const malformedMatchers: Array<[string, unknown]> = [
    ['is absent', undefined],
    ['is empty', ''],
    ['is a bare wildcard', '*'],
    ['holds a regex-like fragment', 'Notebook.*'],
    ['has a trailing empty segment', 'Bash|'],
    ['is space-separated instead of pipe-separated', 'Write Edit'],
  ];

  for (const [tool, { input, matcher }] of Object.entries(CALLS_BY_TOOL) as Array<
    [keyof typeof CALLS_BY_TOOL, (typeof CALLS_BY_TOOL)[keyof typeof CALLS_BY_TOOL]]
  >) {
    for (const [scenarioName, badMatcher] of malformedMatchers) {
      it(`refuses a \`${tool}\` call without running any guard when another entry's matcher ${scenarioName}`, async () => {
        const { judgeToolCall } = await load();
        const malformedEntry: Record<string, unknown> = { hooks: [VALID_HOOK_LINE('unused')] };
        if (badMatcher !== undefined) malformedEntry.matcher = badMatcher;
        const checkoutDir = await scratchCheckoutWithSettings(
          JSON.stringify({
            hooks: {
              PreToolUse: [malformedEntry, { matcher, hooks: [VALID_HOOK_LINE('fixture-guard')] }],
            },
          }),
        );
        const { ctx, calls } = await ctxWithCheckout(checkoutDir);

        const verdict = await judgeToolCall({ tool, input }, ctx);

        expect(verdict.decision).toBe('refuse');
        expect(calls).toEqual([]);
      });
    }
  }
});

// RP-680 round-1 review — wiring arguments are literal tokens only. A hook
// command's trailing args are split on whitespace and forwarded as argv
// (`runner-opencode-guard-wiring.test.ts`'s "no shell ever starts a guard"),
// but that no longer makes every character in them trustworthy wiring: a
// token holding anything outside `[A-Za-z0-9_=.,:/-]` — a quote, a `$`
// expansion or variable, `;`, `&&`, a backtick — makes the WHOLE command
// line unreadable, refusing the call before any guard starts, the same way
// an unreadable matcher or an interpreter other than `node` does.
describe('RP-680 round-1 review — wiring arguments are literal tokens only', () => {
  const badArgCommands: Array<[string, string]> = [
    [
      'a quoted token',
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" "--mode=strict"',
    ],
    [
      "a single-quoted variable expansion ('$HOME')",
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" \'$HOME\'',
    ],
    [
      'a semicolon',
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" --mode=strict ; rm -rf /',
    ],
    [
      'a logical-and operator',
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" && rm -rf /',
    ],
    ['a backtick', 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" `touch x`'],
    [
      'a command substitution',
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" $(touch x)',
    ],
  ];

  for (const [tool, { input, matcher }] of Object.entries(CALLS_BY_TOOL) as Array<
    [keyof typeof CALLS_BY_TOOL, (typeof CALLS_BY_TOOL)[keyof typeof CALLS_BY_TOOL]]
  >) {
    for (const [scenarioName, command] of badArgCommands) {
      it(`refuses a \`${tool}\` call without running any guard when a wired hook command's trailing args hold ${scenarioName}`, async () => {
        const { judgeToolCall } = await load();
        const checkoutDir = await scratchCheckoutWithSettings(
          settingsWiring(matcher, { type: 'command', command }),
        );
        const { ctx, calls } = await ctxWithCheckout(checkoutDir);

        const verdict = await judgeToolCall({ tool, input }, ctx);

        expect(verdict.decision).toBe('refuse');
        expect(calls).toEqual([]);
      });
    }
  }

  it(
    'still dispatches, and forwards --harness=claude and --mode=strict (unquoted) verbatim as argv, when ' +
      'a hook command carries only literal-token trailing args',
    async () => {
      const { judgeToolCall, defaultRunGuard } = await load();
      const checkoutDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-checkout-'));
      pending.push(checkoutDir);
      const hooksDir = path.join(checkoutDir, '.claude', 'hooks');
      await mkdir(hooksDir, { recursive: true });
      const outDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-out-'));
      pending.push(outDir);
      const outFile = path.join(outDir, 'argv.json');
      await writeFile(
        path.join(hooksDir, 'fixture-guard.mjs'),
        `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`,
        'utf8',
      );
      await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
      await writeFile(
        path.join(checkoutDir, '.claude', 'settings.json'),
        settingsWiring('Bash', {
          type: 'command',
          command:
            'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-guard.mjs" --harness=claude --mode=strict',
        }),
        'utf8',
      );
      const { worktreeDir, runDir } = await scratch();
      const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });
      const ctx = { checkoutDir, worktreeDir, runDir, runGuard };

      const verdict = await judgeToolCall({ tool: 'shell', input: { command: 'echo hi' } }, ctx);

      expect(verdict.decision).toBe('allow');
      const argv = JSON.parse(await readFile(outFile, 'utf8')) as string[];
      expect(argv).toEqual(['--harness=claude', '--mode=strict']);
    },
  );
});
