// RP-680 — `defaultRunGuard` spawns the guard child as `node` resolved on
// PATH, never `process.execPath` (measured against real OpenCode:
// `tools/experiments/rp680/raw/probe14-async-hook-and-interpreter.plugin.log`),
// and that PATH drops relative, empty and in-worktree entries before the
// child ever sees them.
import { access, chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { accessSync, constants, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shellScriptStubsAvailable, skipUnless, symlinksAvailable } from '../helpers/env.js';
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

// Reads stdin to EOF first, so the parent's write cannot fail.
const DRAIN_STDIN = "import { readFileSync } from 'node:fs';\ntry { readFileSync(0); } catch {}\n";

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
  'RP-680 — a guard child is started with node on PATH, never process.execPath',
  () => {
    it('defaultRunGuard still runs the guard and allows it, even when process.execPath names a real binary that exits non-zero', async () => {
      const checkoutDir = await scratchDir('rig-opencode-checkout-');
      const worktreeDir = await scratchDir('rig-opencode-worktree-');
      await writeHook(checkoutDir, 'fixture-guard', DRAIN_STDIN + 'process.exit(0);\n');
      const { defaultRunGuard } = await load();
      const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

      const result = (await withExecPath(NON_NODE_BINARY, () => runGuard('fixture-guard', {}))) as {
        decision: string;
      };

      // Resolved via PATH, so the swap above has no effect here.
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

        // Resolved via PATH, so the swap above has no effect here either.
        expect(verdict.decision).toBe('allow');
      },
    );
  },
);

describe('RP-680 — no node resolvable on PATH', () => {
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
      const result = (await runGuard('fixture-guard', {})) as { decision: string; reason?: string };

      expect(result.decision).toBe('refuse');
      expect(result.reason).toMatch(/failed to start/);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});

describe('RP-680 — source check: no spawn() call forwards process.execPath', () => {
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

// RP-680 — a stub `node` placed by a relative, empty or
// in-worktree PATH entry must never run instead of the real interpreter.
describe('RP-680 — the guard child PATH drops relative, empty and in-worktree entries', () => {
  beforeEach((ctx) =>
    skipUnless(ctx, shellScriptStubsAvailable().ok, shellScriptStubsAvailable().reason),
  );
  /** First PATH directory, of THIS test run's own PATH, holding an executable named `node` — found independently of anything opencode-guard.mjs does. */
  function findRealNodeDir(): string {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!dir) continue;
      try {
        accessSync(path.join(dir, 'node'), constants.X_OK);
        return dir;
      } catch {
        // keep looking
      }
    }
    throw new Error("no directory on this test run's PATH has an executable named node");
  }

  async function withPath<T>(value: string, run: () => Promise<T>): Promise<T> {
    const original = process.env.PATH;
    process.env.PATH = value;
    try {
      return await run();
    } finally {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
    }
  }

  async function writeExecutable(filePath: string, source: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, source, 'utf8');
    await chmod(filePath, 0o755);
  }

  /**
   * Shell shim standing in for `node`: when given a marker path ($2, since
   * $1 is the resolved guard script), creates it with the shell's own `:`
   * builtin and redirection — no external command, so it needs no PATH
   * lookup of its own. Always exits 0 printing nothing, with or without a
   * marker path, so a run with none never fails for an unrelated reason
   * (an empty redirect target) that would read as a refusal by accident.
   */
  const STUB_NODE_SOURCE = '#!/bin/sh\nif [ -n "$2" ]; then : > "$2"; fi\nexit 0\n';
  const REFUSING_GUARD_SOURCE =
    DRAIN_STDIN + "process.stderr.write('refused: fixture\\n');\nprocess.exit(2);\n";

  it.each<[string, (worktreeDir: string, realNodeDir: string) => string[]]>([
    ['an empty leading entry', (_worktreeDir, realNodeDir) => ['', realNodeDir]],
    ['a "." entry', (_worktreeDir, realNodeDir) => ['.', realNodeDir]],
    [
      'a relative node_modules/.bin entry',
      (_worktreeDir, realNodeDir) => ['node_modules/.bin', realNodeDir],
    ],
    [
      'an absolute in-worktree node_modules/.bin entry',
      (worktreeDir, realNodeDir) => [path.join(worktreeDir, 'node_modules', '.bin'), realNodeDir],
    ],
    [
      'the worktree directory itself, first',
      (worktreeDir, realNodeDir) => [worktreeDir, realNodeDir],
    ],
  ])(
    'refuses, never running the stub node, with PATH holding %s ahead of a real node',
    async (_label, buildPath) => {
      const realNodeDir = findRealNodeDir();
      const checkoutDir = await scratchDir('rig-opencode-checkout-');
      const worktreeDir = await scratchDir('rig-opencode-worktree-');
      const outDir = await scratchDir('rig-opencode-out-');
      const markerPath = path.join(outDir, 'stub-ran');
      await writeHook(checkoutDir, 'fixture-guard', REFUSING_GUARD_SOURCE);
      await writeExecutable(path.join(worktreeDir, 'node'), STUB_NODE_SOURCE);
      await writeExecutable(
        path.join(worktreeDir, 'node_modules', '.bin', 'node'),
        STUB_NODE_SOURCE,
      );
      const { defaultRunGuard } = await load();
      const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

      const result = (await withPath(buildPath(worktreeDir, realNodeDir).join(path.delimiter), () =>
        runGuard('fixture-guard', {}, [markerPath]),
      )) as { decision: string; reason?: string };

      expect(result.decision).toBe('refuse');
      expect(result.reason).toContain('refused: fixture');
      await expect(access(markerPath)).rejects.toThrow();
    },
  );

  it('refuses as a start failure when every PATH entry is relative, empty or inside the worktree', async () => {
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', REFUSING_GUARD_SOURCE);
    await writeExecutable(path.join(worktreeDir, 'node'), STUB_NODE_SOURCE);
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });
    const droppedOnly = [
      '',
      '.',
      'node_modules/.bin',
      path.join(worktreeDir, 'node_modules', '.bin'),
      worktreeDir,
    ].join(path.delimiter);

    const result = (await withPath(droppedOnly, () => runGuard('fixture-guard', {}))) as {
      decision: string;
      reason?: string;
    };

    expect(result.decision).toBe('refuse');
    expect(result.reason).toMatch(/failed to start/);
  });

  it('still allows a guard that exits 0, with an ordinary absolute PATH entry and nothing from the worktree', async () => {
    const realNodeDir = findRealNodeDir();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', DRAIN_STDIN + 'process.exit(0);\n');
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath(realNodeDir, () => runGuard('fixture-guard', {}))) as {
      decision: string;
    };

    expect(result.decision).toBe('allow');
  });

  /** True when stat-ing an upper-cased name reaches a file written in lower case, measured on `dir` itself. */
  async function fsIsCaseInsensitive(dir: string): Promise<boolean> {
    const probe = path.join(dir, 'case-probe');
    await writeFile(probe, '', 'utf8');
    try {
      await access(probe.toUpperCase());
      return true;
    } catch {
      return false;
    }
  }

  it('refuses, never running the stub node, with PATH holding a symlink to the worktree ahead of a real node', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const realNodeDir = findRealNodeDir();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const outDir = await scratchDir('rig-opencode-out-');
    const linkParent = await scratchDir('rig-opencode-link-');
    const markerPath = path.join(outDir, 'stub-ran');
    await writeHook(checkoutDir, 'fixture-guard', REFUSING_GUARD_SOURCE);
    await writeExecutable(path.join(worktreeDir, 'bin', 'node'), STUB_NODE_SOURCE);
    const linkPath = path.join(linkParent, 'wtlink');
    await symlink(worktreeDir, linkPath, 'dir');
    pending.push(linkPath);
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath(
      [path.join(linkPath, 'bin'), realNodeDir].join(path.delimiter),
      () => runGuard('fixture-guard', {}, [markerPath]),
    )) as { decision: string; reason?: string };

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain('refused: fixture');
    await expect(access(markerPath)).rejects.toThrow();
  });

  it('refuses, never running the stub node, with PATH holding a symlinked-prefix spelling of the worktree ahead of a real node', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const realNodeDir = findRealNodeDir();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const outDir = await scratchDir('rig-opencode-out-');
    const base = await scratchDir('rig-opencode-base-');
    const realParent = path.join(base, 'real');
    await mkdir(realParent, { recursive: true });
    const worktreeDir = realpathSync(
      await mkdtemp(path.join(realParent, 'rig-opencode-worktree-')),
    );
    const linkPath = path.join(base, 'link');
    await symlink(realParent, linkPath, 'dir');
    pending.push(linkPath);
    const markerPath = path.join(outDir, 'stub-ran');
    await writeHook(checkoutDir, 'fixture-guard', REFUSING_GUARD_SOURCE);
    await writeExecutable(path.join(worktreeDir, 'bin', 'node'), STUB_NODE_SOURCE);
    const nonCanonicalBin = path.join(linkPath, path.basename(worktreeDir), 'bin');
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath([nonCanonicalBin, realNodeDir].join(path.delimiter), () =>
      runGuard('fixture-guard', {}, [markerPath]),
    )) as { decision: string; reason?: string };

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain('refused: fixture');
    await expect(access(markerPath)).rejects.toThrow();
  });

  it('refuses, never running the stub node, with PATH holding a case-variant spelling of the worktree ahead of a real node', async (ctx) => {
    const probeDir = await scratchDir('rig-opencode-case-probe-');
    skipUnless(
      ctx,
      await fsIsCaseInsensitive(probeDir),
      'this filesystem is case-sensitive; an upper-cased spelling of the worktree path names a different file',
    );
    const realNodeDir = findRealNodeDir();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const outDir = await scratchDir('rig-opencode-out-');
    const markerPath = path.join(outDir, 'stub-ran');
    await writeHook(checkoutDir, 'fixture-guard', REFUSING_GUARD_SOURCE);
    await writeExecutable(path.join(worktreeDir, 'bin', 'node'), STUB_NODE_SOURCE);
    const upperBin = path.join(worktreeDir, 'bin').toUpperCase();
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath([upperBin, realNodeDir].join(path.delimiter), () =>
      runGuard('fixture-guard', {}, [markerPath]),
    )) as { decision: string; reason?: string };

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain('refused: fixture');
    await expect(access(markerPath)).rejects.toThrow();
  });

  it('keeps a PATH entry whose text merely shares the worktree path as a prefix (a sibling "<worktree>-x" directory), real node included', async () => {
    const realNodeDir = findRealNodeDir();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', DRAIN_STDIN + 'process.exit(0);\n');
    const siblingBin = `${worktreeDir}-x`;
    await mkdir(siblingBin, { recursive: true });
    pending.push(siblingBin);
    await symlink(path.join(realNodeDir, 'node'), path.join(siblingBin, 'node'));
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath(siblingBin, () => runGuard('fixture-guard', {}))) as {
      decision: string;
    };

    expect(result.decision).toBe('allow');
  });

  it('skips, never throwing, a PATH entry that does not exist on disk, and uses the real node after it', async () => {
    const realNodeDir = findRealNodeDir();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', DRAIN_STDIN + 'process.exit(0);\n');
    const missingDir = path.join(worktreeDir, '..', 'rig-opencode-does-not-exist');
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath([missingDir, realNodeDir].join(path.delimiter), () =>
      runGuard('fixture-guard', {}),
    )) as { decision: string };

    expect(result.decision).toBe('allow');
  });

  it('refuses once PATH holds 300 absolute, nonexistent entries ahead of the real node directory', async () => {
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', 'process.exit(0);\n');
    const realNodeDir = findRealNodeDir();
    const fillerEntries = Array.from({ length: 300 }, (_, index) =>
      path.join(worktreeDir, '..', `rig-opencode-cap-filler-${index}`),
    );
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = (await withPath([...fillerEntries, realNodeDir].join(path.delimiter), () =>
      runGuard('fixture-guard', {}),
    )) as { decision: string };

    expect(result.decision).toBe('refuse');
  });
});
