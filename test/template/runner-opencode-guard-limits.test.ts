import { chmod, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';
import { modeBitsDeny, skipUnless } from '../helpers/env.js';

/**
 * RP-680 round 2 (code review, "resolveGuardedPaths fail-closed untested")
 * — `resolveGuardedPaths` in `opencode-guard.mjs` has three fail-closed
 * bounds (more than `MAX_GUARDED_IMPORT_FILES` files, a guard script over
 * `MAX_GUARDED_IMPORT_FILE_BYTES`, an unreadable/missing wired script) with
 * no test of its own — the review's own mutation probe found all three
 * mutated away together still leaves the whole suite green. Each test below
 * mutates a FRESH copy of the real `.claude` tree (never the repository's
 * own `templates/agent-os/universal`) so the real `settings.json` wiring
 * this module reads is exercised, not a hand-built stand-in.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const moduleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs'),
).href;
const load = () => import(moduleUrl);

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const buildCheckout = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'rig-opencode-guarded-paths-'));
  roots.push(root);
  const checkoutDir = path.join(root, 'checkout');
  await cp(path.join(universal, '.claude'), path.join(checkoutDir, '.claude'), { recursive: true });
  return checkoutDir;
};

const settingsPath = (checkoutDir: string) => path.join(checkoutDir, '.claude', 'settings.json');

const addBashHook = async (checkoutDir: string, command: string): Promise<void> => {
  const settings = JSON.parse(await readFile(settingsPath(checkoutDir), 'utf8'));
  const bashEntry = settings.hooks.PreToolUse.find((entry: { matcher?: string }) =>
    (entry.matcher ?? '').split('|').includes('Bash'),
  );
  bashEntry.hooks.push({ type: 'command', command });
  await writeFile(settingsPath(checkoutDir), JSON.stringify(settings, null, 2), 'utf8');
};

describe('RP-680 — resolveGuardedPaths refuses, returning null, past the file-count bound', () => {
  it('a guard script statically importing more than the file cap worth of sibling modules returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    // 70 trivial sibling modules — comfortably past MAX_GUARDED_IMPORT_FILES
    // (64) however many files the shipped guard chain already visits on its
    // own.
    const importLines: string[] = [];
    for (let i = 0; i < 70; i += 1) {
      await writeFile(
        path.join(hooksDir, `fixture-dep-${i}.mjs`),
        '// trivial fixture dep\n',
        'utf8',
      );
      importLines.push(`import './fixture-dep-${i}.mjs';`);
    }
    await writeFile(
      path.join(hooksDir, 'fixture-many-imports.mjs'),
      `${importLines.join('\n')}\n`,
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-many-imports.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });
});

describe('RP-680 — resolveGuardedPaths refuses, returning null, past the per-file size bound', () => {
  it('a wired guard script whose own file is over the size cap returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    // 256 * 1024 is the production cap (MAX_GUARDED_IMPORT_FILE_BYTES); one
    // byte over it, as a single padding comment line, never executed.
    const padding = `// ${'x'.repeat(256 * 1024 + 1)}\n`;
    await writeFile(path.join(hooksDir, 'fixture-huge-guard.mjs'), padding, 'utf8');
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-huge-guard.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });
});

describe('RP-680 — resolveGuardedPaths refuses, returning null, when a wired script cannot be read', () => {
  it('a wired guard script with no file on disk returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    // `fixture-missing-guard.mjs` is parseable as a hook command, but no
    // such file is ever created under .claude/hooks — statSync fails and
    // the whole resolution must fail closed rather than silently omit it.
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-missing-guard.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });

  // A file that EXISTS (statSync succeeds) but cannot be opened for
  // reading isolates the `readFileSync` catch alone — a missing file, by
  // contrast, fails `statSync` first and never even reaches this one, so
  // disabling only this catch would leave a missing-file test green by
  // coincidence (the `statSync` catch right above it still answers null).
  it('a wired guard script that exists but cannot be read (permission denied) returns null', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hookPath = path.join(checkoutDir, '.claude', 'hooks', 'fixture-unreadable-guard.mjs');
    await writeFile(hookPath, '// unreadable fixture guard\n', 'utf8');
    await chmod(hookPath, 0o000);
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-unreadable-guard.mjs"',
    );

    try {
      expect(resolveGuardedPaths(checkoutDir)).toBeNull();
    } finally {
      // Restored before the fixture's own cleanup removes the directory —
      // an unreadable-by-everyone file left behind is otherwise a nuisance
      // for whatever deletes this temp tree afterward.
      await chmod(hookPath, 0o644);
    }
  });
});
