// RP-680 round-2 security review (blocker:
// "spawn(process.execPath) is the opencode binary in the plugin host") —
// `defaultRunGuard` must start a guard child with the command `node`
// resolved on the session's own PATH, never `process.execPath`. Measured
// directly in real OpenCode 2.5.1, after the round-2 reviews
// (`/private/tmp/claude-501/.../scratchpad/probe14/plugin.log`, named in
// this task's own brief): inside the OpenCode plugin host,
// `process.execPath` IS the `opencode` binary itself — a guard script
// started with it exits 1 printing OpenCode's own usage text, so every
// guard a plugin spawned that way would fail to run, and (per the module's
// own verdict rule) every call would read as refused. The same probe showed
// the bare command `node`, found on PATH and started asynchronously with
// `spawn`, exits 0 with the guard's own answer.
//
// This file never starts a real OpenCode host (that stays out of vitest,
// per every other file in this `runner-opencode-guard-*` family) — it
// reproduces the one fact the probe measured by swapping THIS process's own
// `process.execPath` for a real, unrelated binary that exits non-zero: if
// `defaultRunGuard` ever read `process.execPath` to build its `spawn()`
// call, swapping it makes every guard fail to run, exactly the way probe14
// showed inside the real plugin host. The swap is restored in every test's
// own `finally`, so a failed assertion never leaves `process.execPath`
// mutated for a later test in this same worker.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { accessSync, constants, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const templateModulePath = path.join(
  universal,
  '.claude',
  'scripts',
  'runner',
  'opencode-guard.mjs',
);
const rootModulePath = path.join(repoRoot, '.claude', 'scripts', 'runner', 'opencode-guard.mjs');
const moduleUrl = pathToFileURL(templateModulePath).href;
const load = () => import(moduleUrl);

const pending: string[] = [];
afterEach(async () => {
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir) await removeFixture(dir);
  }
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), prefix)));
  pending.push(dir);
  return dir;
}

async function writeHook(dir: string, name: string, source: string): Promise<void> {
  const hooksDir = path.join(dir, '.claude', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  await writeFile(path.join(hooksDir, `${name}.mjs`), source, 'utf8');
}

/** A real, non-node executable present on every macOS/Linux CI box this suite runs on, that exits non-zero with no arguments. Skipped on win32, which has neither this path nor the POSIX exec semantics this file's `spawn(process.execPath, ...)` regression depends on. */
const NON_NODE_BINARY = '/usr/bin/false';

function nonNodeBinaryAvailable(): boolean {
  try {
    accessSync(NON_NODE_BINARY, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Swaps `process.execPath` for `value` for the duration of `run`, restoring
 * the ORIGINAL property descriptor (not just the original value) in
 * `finally` — so a thrown assertion inside `run` never leaves this
 * process's own `process.execPath` mutated for whatever test runs next in
 * this same worker.
 */
async function withExecPath<T>(value: string, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'execPath');
  Object.defineProperty(process, 'execPath', {
    value,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  try {
    return await run();
  } finally {
    if (original) Object.defineProperty(process, 'execPath', original);
  }
}

const canRunThisFile = process.platform !== 'win32' && nonNodeBinaryAvailable();

describe.skipIf(!canRunThisFile)(
  'RP-680 round-2 security review — a guard child is started with node on PATH, never process.execPath',
  () => {
    it('defaultRunGuard still runs the guard and allows it, even when process.execPath names a real binary that exits non-zero', async () => {
      const checkoutDir = await scratchDir('rig-opencode-checkout-');
      const worktreeDir = await scratchDir('rig-opencode-worktree-');
      await writeHook(checkoutDir, 'fixture-guard', 'process.exit(0);\n');
      const { defaultRunGuard } = await load();
      const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

      const result = (await withExecPath(NON_NODE_BINARY, () => runGuard('fixture-guard', {}))) as {
        decision: string;
      };

      // Today, `defaultRunGuard` spawns `process.execPath` — swapped above to
      // a binary that exits non-zero with no arguments — so this reads as a
      // refusal (`guard exited with code 1`) instead of the allow a `node`
      // interpreter resolved from PATH would give the same exit(0) fixture.
      expect(result.decision).toBe('allow');
    });

    it(
      'judgeToolCall through the real shipped guards still allows an ordinary shell call, even with ' +
        'process.execPath swapped to a non-node binary',
      async () => {
        const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
        const worktreeDir = await scratchDir('rig-opencode-worktree-');
        const runDir = await scratchDir('rig-opencode-rundir-');
        await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
        const ctx = {
          checkoutDir: universal,
          worktreeDir,
          runDir,
          runGuard: defaultRunGuard({ checkoutDir: universal, worktreeDir }),
        };

        const verdict = (await withExecPath(NON_NODE_BINARY, () =>
          judgeToolCall({ tool: 'shell', input: { command: 'echo hi' } }, ctx),
        )) as { decision: string };

        // Both real shell guards (`block-no-verify`, `guard-bash`) are
        // spawned through the same `defaultRunGuard`; with the interpreter
        // bug, swapping process.execPath refuses this harmless command the
        // same way the real OpenCode host refused every call in probe14.
        expect(verdict.decision).toBe('allow');
      },
    );
  },
);

describe('RP-680 round-2 security review — no node resolvable on PATH', () => {
  it('refuses the call as a spawn failure when PATH holds no node binary', async () => {
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', 'process.exit(0);\n');
    const emptyPathDir = await scratchDir('rig-opencode-empty-path-');
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const originalPath = process.env.PATH;
    process.env.PATH = emptyPathDir;
    try {
      const result = await runGuard('fixture-guard', {});

      expect(result.decision).toBe('refuse');
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});

describe('RP-680 round-2 security review — source check: no spawn() call forwards process.execPath', () => {
  it.each([
    ['template', templateModulePath],
    ['synced root copy', rootModulePath],
  ])(
    'the %s copy of opencode-guard.mjs never spawns process.execPath',
    async (_label, modulePath) => {
      const source = await readFile(modulePath, 'utf8');

      expect(source).not.toMatch(/spawn\(\s*process\.execPath/);
    },
  );
});
