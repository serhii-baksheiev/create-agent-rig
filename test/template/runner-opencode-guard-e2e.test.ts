// RP-680 round-1 review — one end-to-end case through `judgeToolCall` +
// `defaultRunGuard` with the REAL shipped guards, not a fixture guard and
// not a stub `runGuard`. Every other file in this `runner-opencode-guard-*`
// family deliberately isolates one concern (dispatch, wiring, the verdict
// rule, attestation, the plugin shell) behind a stub or a hand-written
// fixture script — this file is the one place that proves the whole chain
// still works when the checkout is the project's actual
// `.claude/hooks/*.mjs` scripts and the actual `.claude/settings.json`
// wiring, copied into a hermetic scratch checkout.
//
// Probity (`probity-gate.mjs`, the third hook on the Write/Edit matcher) is
// NOT stubbed out and nothing here was impossible to set up hermetically:
// its own `main()` reads `.rig/integrations.json` and returns 0 (inert, "no
// declaration: nothing to judge") on `ENOENT` — see
// `templates/agent-os/universal/.claude/hooks/probity-gate.mjs` around its
// `main()` function and this file's own run for confirmation — so a scratch
// checkout that ships no `.rig/integrations.json` at all never spawns
// `@nizos/probity`, never touches the network, and needs no declaration
// file written for this test to be hermetic.
//
// `opencode-guard.mjs` does not exist yet. Every test below is RED for that
// reason.
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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

/**
 * A hermetic scratch checkout holding copies of the real
 * `.claude/hooks/` tree (every script it imports lives under `.claude/hooks/lib/`
 * or `.claude/scripts/`, both copied whole) and the real `.claude/settings.json` —
 * never the live `templates/agent-os/universal` directory itself, so this
 * test proves the chain works from a copy, not from path coupling to this
 * repository's own checkout.
 */
async function scratchRealCheckout(): Promise<string> {
  const checkoutDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-e2e-checkout-'));
  pending.push(checkoutDir);
  await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
  await cp(path.join(universal, '.claude', 'hooks'), path.join(checkoutDir, '.claude', 'hooks'), {
    recursive: true,
  });
  await cp(
    path.join(universal, '.claude', 'scripts'),
    path.join(checkoutDir, '.claude', 'scripts'),
    { recursive: true },
  );
  await cp(
    path.join(universal, '.claude', 'settings.json'),
    path.join(checkoutDir, '.claude', 'settings.json'),
  );
  return checkoutDir;
}

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  pending.push(dir);
  return dir;
}

describe('RP-680 round-1 review — end to end, through the REAL shipped guards and the REAL settings.json', () => {
  it('refuses a shell call that tries to bypass pre-commit with --no-verify', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchRealCheckout();
    const worktreeDir = await scratchDir('rig-opencode-e2e-worktree-');
    const runDir = await scratchDir('rig-opencode-e2e-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: 'git commit --no-verify -m x' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
  });

  it('allows a harmless shell call', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchRealCheckout();
    const worktreeDir = await scratchDir('rig-opencode-e2e-worktree-');
    const runDir = await scratchDir('rig-opencode-e2e-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall({ tool: 'shell', input: { command: 'echo ok' } }, ctx);

    expect(verdict.decision).toBe('allow');
  });

  it('refuses a write of a file named .env', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchRealCheckout();
    const worktreeDir = await scratchDir('rig-opencode-e2e-worktree-');
    const runDir = await scratchDir('rig-opencode-e2e-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: '.env', content: 'ok' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
  });

  it('allows a write of an ordinary, harmless file', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchRealCheckout();
    const worktreeDir = await scratchDir('rig-opencode-e2e-worktree-');
    const runDir = await scratchDir('rig-opencode-e2e-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'notes.txt', content: 'hello there' } },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
  });

  // RP-680 round-2 code review advisory — "no e2e test of the edit tool
  // through the real chain". Every case above exercises `shell` and
  // `write`; `edit` dispatches to the identical real guard chain
  // (`guard-secret-file`, `guard-rulebook`, `probity-gate`) but had no
  // end-to-end case of its own.
  it('allows an ordinary edit', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchRealCheckout();
    const worktreeDir = await scratchDir('rig-opencode-e2e-worktree-');
    const runDir = await scratchDir('rig-opencode-e2e-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall(
      { tool: 'edit', input: { path: 'notes.txt', oldString: 'one', newString: 'two' } },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
  });

  it('refuses an edit of a file named .env', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchRealCheckout();
    const worktreeDir = await scratchDir('rig-opencode-e2e-worktree-');
    const runDir = await scratchDir('rig-opencode-e2e-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall(
      { tool: 'edit', input: { path: '.env', oldString: 'one', newString: 'two' } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
  });
});

// A plain sanity read, independent of `judgeToolCall`, that the fixture this
// file builds really does carry the files the dispatch above depends on —
// if this ever fails, the four tests above are not exercising what they
// claim to.
describe('RP-680 round-1 review — the hermetic scratch checkout fixture itself', () => {
  it('copies real settings.json wiring and the real hook scripts it names', async () => {
    const checkoutDir = await scratchRealCheckout();

    const settings = JSON.parse(
      await readFile(path.join(checkoutDir, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: { PreToolUse: Array<{ matcher: string }> } };
    const matchers = settings.hooks.PreToolUse.map((entry) => entry.matcher);
    expect(matchers.some((matcher) => matcher.split('|').includes('Bash'))).toBe(true);
    expect(matchers.some((matcher) => matcher.split('|').includes('Write'))).toBe(true);

    for (const hookName of [
      'block-no-verify',
      'guard-bash',
      'guard-secret-file',
      'guard-rulebook',
      'probity-gate',
    ]) {
      await expect(
        readFile(path.join(checkoutDir, '.claude', 'hooks', `${hookName}.mjs`), 'utf8'),
      ).resolves.toBeTruthy();
    }
  });
});
