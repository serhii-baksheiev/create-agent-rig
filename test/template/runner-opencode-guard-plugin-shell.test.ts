// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "Shape.") — the
// thin OpenCode plugin shell at
// `templates/agent-os/universal/.opencode/plugins/rig-guard/index.js`.
// `@opencode/plugin` is not importable under vitest (it is not a project
// dependency and only resolves inside an OpenCode session), so this file
// never imports the plugin — it reads its SOURCE TEXT and asserts the few
// things that are mechanically checkable from that: it imports the plugin
// SDK, it imports the decision-bearing module from the exact relative path
// the measured layout needs, and it registers `execute.before` once. It
// does not assert "holds no decision logic of its own" — the task brief for
// this file says plainly that is not mechanically testable, and a text
// assertion standing in for it would be brittle rather than meaningful.
//
// Neither the plugin file nor the module it delegates to exists yet. Every
// test below is RED for that reason (`readFile` rejects with `ENOENT`).
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const pluginPath = path.join(universal, '.opencode', 'plugins', 'rig-guard', 'index.js');
const modulePath = path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs');

describe('RP-680 Decision 8 — the rig-guard plugin shell', () => {
  it('imports the OpenCode plugin SDK', async () => {
    const source = await readFile(pluginPath, 'utf8');

    expect(source).toMatch(/from\s+['"]@opencode\/plugin['"]/);
  });

  it('delegates to opencode-guard.mjs at the exact relative path a checkout-rooted import resolves from .opencode/plugins/rig-guard/', async () => {
    const source = await readFile(pluginPath, 'utf8');

    // .opencode/plugins/rig-guard/index.js -> ../../../ reaches the checkout
    // root, where .claude/scripts/runner/opencode-guard.mjs lives — measured
    // directly (the coordinator's probe): this is the specifier that
    // resolved to the checkout's copy when the session ran from a worktree.
    expect(source).toMatch(
      /from\s+['"]\.\.\/\.\.\/\.\.\/\.claude\/scripts\/runner\/opencode-guard\.mjs['"]/,
    );
  });

  it('imports judgeToolCall, defaultRunGuard, loadRecord and appendRecord from that module', async () => {
    const source = await readFile(pluginPath, 'utf8');
    const importBlock = source.match(
      /import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/\.claude\/scripts\/runner\/opencode-guard\.mjs['"]/,
    );
    expect(importBlock, 'no import from opencode-guard.mjs found').not.toBeNull();
    const imported = (importBlock?.[1] ?? '').split(',').map((s) => s.trim().split(/\s+as\s+/)[0]);

    for (const name of ['judgeToolCall', 'defaultRunGuard', 'loadRecord', 'appendRecord']) {
      expect(imported, `${name} not imported`).toContain(name);
    }
  });

  it('registers execute.before exactly once', async () => {
    const source = await readFile(pluginPath, 'utf8');
    const matches = source.match(/execute\.before/g) ?? [];

    expect(matches.length).toBe(1);
  });

  it('calls ctx.tool.hook to register execute.before', async () => {
    const source = await readFile(pluginPath, 'utf8');

    expect(source).toMatch(/ctx\.tool\.hook\(\s*['"]execute\.before['"]/);
  });
});

describe('RP-680 Decision 8 — opencode-guard.mjs carries no OpenCode dependency', () => {
  it('never imports @opencode/plugin, so it stays importable under plain Node/vitest', async () => {
    const source = await readFile(modulePath, 'utf8');

    expect(source).not.toMatch(/@opencode\/plugin/);
  });
});

describe('RP-680 Decision 8 — the plugin refuses every call when RIG_RUN_DIR is unset', () => {
  // The real `@opencode/plugin` package is not installed, so an ordinary
  // import of the production plugin throws `ERR_MODULE_NOT_FOUND` before
  // this behaviour could ever be exercised — that is this file's header
  // comment, and it still holds for the real package. What follows is NOT
  // that import: it copies the plugin's and the module's own source text,
  // byte for byte, into a scratch checkout, laid out at the exact same
  // relative paths the real one uses, and resolves the bare `@opencode/plugin`
  // specifier against a small hand-written stub package planted in that
  // scratch checkout's own `node_modules/` — a structural stub against the
  // one shape the plugin calls (`Plugin.define`), never a mock of the
  // module under test and never a patch of Node's module internals
  // (`.claude/rules/node-ts.md`: "hand-written structural stubs ... no
  // mocking framework, no patching of module internals"). The real
  // `@opencode/plugin` is never resolved, installed, or imported anywhere
  // in this process.
  const pending: string[] = [];
  afterEach(async () => {
    while (pending.length > 0) {
      const dir = pending.pop();
      if (dir) await removeFixture(dir);
    }
  });

  interface FakeCtx {
    tool: { hook: (name: string, cb: (event: unknown) => Promise<void>) => Promise<void> };
  }

  /**
   * Builds the same scratch checkout `loadLivePluginDefinition` loads from,
   * but also hands back where the fixture's own copy of the plugin file
   * landed — `loadLivePluginDefinition` below is a thin wrapper that throws
   * that path away, for the one existing test that never needed it; the
   * round-1 review tests need it to compute an independent digest and to
   * know which process cwd/pid the loaded module will report.
   */
  async function setupFixtureCheckout(): Promise<{ checkoutDir: string; pluginFilePath: string }> {
    const checkoutDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-checkout-'));
    pending.push(checkoutDir);

    const pluginDir = path.join(checkoutDir, '.opencode', 'plugins', 'rig-guard');
    const moduleDir = path.join(checkoutDir, '.claude', 'scripts', 'runner');
    const stubPkgDir = path.join(checkoutDir, 'node_modules', '@opencode', 'plugin');
    await mkdir(pluginDir, { recursive: true });
    await mkdir(moduleDir, { recursive: true });
    await mkdir(stubPkgDir, { recursive: true });

    const [pluginSource, moduleSource] = await Promise.all([
      readFile(pluginPath, 'utf8'),
      readFile(modulePath, 'utf8'),
    ]);
    const pluginFilePath = path.join(pluginDir, 'index.js');
    await writeFile(pluginFilePath, pluginSource, 'utf8');
    await writeFile(path.join(moduleDir, 'opencode-guard.mjs'), moduleSource, 'utf8');

    // The one shape the production plugin calls on the SDK: `Plugin.define`.
    // This stub returns the definition object unchanged, so the production
    // plugin's own `setup` is exactly what this test calls.
    await writeFile(
      path.join(stubPkgDir, 'package.json'),
      JSON.stringify({
        name: '@opencode/plugin',
        version: '0.0.0',
        type: 'module',
        main: 'index.mjs',
      }),
      'utf8',
    );
    await writeFile(
      path.join(stubPkgDir, 'index.mjs'),
      'export const Plugin = { define: (definition) => definition };\n',
      'utf8',
    );

    return { checkoutDir, pluginFilePath };
  }

  async function loadLivePluginDefinition(): Promise<{
    id: string;
    setup: (ctx: FakeCtx) => Promise<void>;
  }> {
    const { pluginFilePath } = await setupFixtureCheckout();
    const mod = (await import(pathToFileURL(pluginFilePath).href)) as {
      default: { id: string; setup: (ctx: FakeCtx) => Promise<void> };
    };
    return mod.default;
  }

  /** A hand-written stub of `ctx.tool.hook`, recording the one registration the plugin makes. */
  function recordingFakeCtx(): {
    ctx: FakeCtx;
    registeredName: () => string | undefined;
    hook: () => ((event: unknown) => Promise<void>) | undefined;
  } {
    let registeredName: string | undefined;
    let registeredHook: ((event: unknown) => Promise<void>) | undefined;
    return {
      ctx: {
        tool: {
          hook: async (name, cb) => {
            registeredName = name;
            registeredHook = cb;
          },
        },
      },
      registeredName: () => registeredName,
      hook: () => registeredHook,
    };
  }

  /** Saves/restores RIG_RUN_DIR around `run`, the way the existing test above does. */
  async function withRigRunDir<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const hadRunDir = Object.prototype.hasOwnProperty.call(process.env, 'RIG_RUN_DIR');
    const previousRunDir = process.env.RIG_RUN_DIR;
    if (value === undefined) delete process.env.RIG_RUN_DIR;
    else process.env.RIG_RUN_DIR = value;
    try {
      return await run();
    } finally {
      if (hadRunDir) process.env.RIG_RUN_DIR = previousRunDir;
      else delete process.env.RIG_RUN_DIR;
    }
  }

  it('throws naming RIG_RUN_DIR from execute.before when the variable is unset, without writing a load record', async () => {
    const hadRunDir = Object.prototype.hasOwnProperty.call(process.env, 'RIG_RUN_DIR');
    const previousRunDir = process.env.RIG_RUN_DIR;
    delete process.env.RIG_RUN_DIR;
    try {
      const definition = await loadLivePluginDefinition();
      expect(definition.id).toBe('rig-guard');

      let registeredName: string | undefined;
      let registeredHook: ((event: unknown) => Promise<void>) | undefined;
      const ctx: FakeCtx = {
        tool: {
          hook: async (name, cb) => {
            registeredName = name;
            registeredHook = cb;
          },
        },
      };

      await definition.setup(ctx);
      expect(registeredName).toBe('execute.before');

      await expect(
        registeredHook?.({ tool: 'read', input: { path: 'a.txt' }, id: 'c1', sessionID: 's1' }),
      ).rejects.toThrow(/RIG_RUN_DIR/);
    } finally {
      if (hadRunDir) process.env.RIG_RUN_DIR = previousRunDir;
      else delete process.env.RIG_RUN_DIR;
    }
  });

  // RP-680 round-1 review — a run directory that is present as a string but
  // missing or unwritable on disk. `setup` currently writes the load record
  // BEFORE it registers `execute.before`; `appendRecord`'s `appendFileSync`
  // throws on a directory that does not exist, and that throw propagates out
  // of `setup` before `ctx.tool.hook(...)` is ever called — so the hook is
  // never registered at all. Decision 8 (results 16/17): a plugin whose
  // `setup` throws does not stop the session, and OpenCode does not hold the
  // prompt back until the plugin has loaded — so a thrown `setup` here does
  // not fail the session closed, it leaves every subsequent tool call
  // UNGUARDED. This pins the opposite: the hook is registered regardless,
  // and every call it is then asked to judge is refused (because no
  // acceptance file was ever written into a run directory that cannot hold
  // one).
  describe('RP-680 round-1 review — a run directory that cannot be written to still gets a registered, refusing hook', () => {
    it('registers execute.before even when RIG_RUN_DIR names a directory that does not exist, and every call is then refused', async () => {
      const outerDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-missing-rundir-'));
      pending.push(outerDir);
      const missingRunDir = path.join(outerDir, 'does-not-exist');

      await withRigRunDir(missingRunDir, async () => {
        const definition = await loadLivePluginDefinition();
        const { ctx, registeredName, hook } = recordingFakeCtx();

        await definition.setup(ctx);
        expect(registeredName()).toBe('execute.before');

        await expect(
          hook()?.({ tool: 'read', input: { path: 'a.txt' }, id: 'c1', sessionID: 's1' }),
        ).rejects.toThrow();
      });
    });

    it('registers execute.before even when RIG_RUN_DIR names a directory that cannot accept the load record, and every call is then refused', async () => {
      // Same EISDIR trick `runner-opencode-guard-attestation.test.ts` uses:
      // portable across this process's own uid, unlike a permission-bit
      // fixture.
      const { ATTESTATION_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ATTESTATION_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-unwritable-rundir-'));
      pending.push(runDir);
      await mkdir(path.join(runDir, ATTESTATION_FILE), { recursive: true });

      await withRigRunDir(runDir, async () => {
        const definition = await loadLivePluginDefinition();
        const { ctx, registeredName, hook } = recordingFakeCtx();

        await definition.setup(ctx);
        expect(registeredName()).toBe('execute.before');

        await expect(
          hook()?.({ tool: 'read', input: { path: 'a.txt' }, id: 'c1', sessionID: 's1' }),
        ).rejects.toThrow();
      });
    });
  });

  describe('RP-680 round-1 review — setup appends exactly one load record, with the measured shape', () => {
    it('writes one load record whose digest, cwd and pid match independent measurements, and whose pluginFile is the loaded copy', async () => {
      const { ATTESTATION_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ATTESTATION_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);

      const { pluginFilePath } = await setupFixtureCheckout();
      await withRigRunDir(runDir, async () => {
        const mod = (await import(pathToFileURL(pluginFilePath).href)) as {
          default: { id: string; setup: (ctx: FakeCtx) => Promise<void> };
        };
        const definition = mod.default;
        const { ctx } = recordingFakeCtx();

        await definition.setup(ctx);

        const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
        const lines = raw
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const loadRecords = lines.filter((line) => line.kind === 'load');
        expect(loadRecords).toHaveLength(1);

        // Independent oracle: hashed here with `node:crypto` over the
        // fixture's own copy of the plugin file, never by importing or
        // re-running the production digest logic.
        const expectedDigest = createHash('sha256')
          .update(await readFile(pluginFilePath))
          .digest('hex');
        expect(loadRecords[0]).toEqual({
          kind: 'load',
          pluginFile: pluginFilePath,
          digest: expectedDigest,
          cwd: process.cwd(),
          pid: process.pid,
        });
      });
    });
  });

  describe("RP-680 round-1 review — a call's session and verdict reach the hook correctly", () => {
    it("maps event.sessionID to the call record's session, for an allow verdict that needs no guard", async () => {
      const { ACCEPTANCE_FILE, ATTESTATION_FILE } = (await import(
        pathToFileURL(modulePath).href
      )) as { ACCEPTANCE_FILE: string; ATTESTATION_FILE: string };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');

      await withRigRunDir(runDir, async () => {
        const definition = await loadLivePluginDefinition();
        const { ctx, hook } = recordingFakeCtx();
        await definition.setup(ctx);

        await hook()?.({
          tool: 'read',
          input: { path: 'a.txt' },
          id: 'call-xyz',
          sessionID: 'ses-xyz',
        });

        const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
        const lines = raw
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const callRecords = lines.filter((line) => line.kind === 'call');
        expect(callRecords).toHaveLength(1);
        expect(callRecords[0]).toMatchObject({
          id: 'call-xyz',
          session: 'ses-xyz',
          verdict: 'allow',
        });
      });
    });

    it('resolves the hook on an allow verdict, and rejects/throws with the reason on a refuse verdict', async () => {
      const { ACCEPTANCE_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ACCEPTANCE_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');

      await withRigRunDir(runDir, async () => {
        const definition = await loadLivePluginDefinition();
        const { ctx, hook } = recordingFakeCtx();
        await definition.setup(ctx);

        // `read` passes with no guard — the allow case.
        await expect(
          hook()?.({ tool: 'read', input: { path: 'a.txt' }, id: 'c-allow', sessionID: 's1' }),
        ).resolves.toBeUndefined();

        // `glob` is outside the closed list — refused with no guard, by the
        // SAME dispatch logic the dispatch-focused test files already pin;
        // this is only asking what the HOOK does with that verdict.
        const rejection = hook()?.({
          tool: 'glob',
          input: { pattern: '*' },
          id: 'c-refuse',
          sessionID: 's1',
        });
        await expect(rejection).rejects.toThrow();
        await expect(rejection).rejects.toThrow(/rig-guard: refused/);
      });
    });
  });
});
