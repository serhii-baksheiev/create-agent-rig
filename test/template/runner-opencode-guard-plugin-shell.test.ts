// RP-680 Decision 8 — the thin OpenCode plugin shell at
// `.opencode/plugins/rig-guard/index.js`: source-text checks (the plugin
// SDK is not importable under vitest), plus a scratch-checkout fixture that
// loads it live to pin its runtime behaviour.
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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

describe('RP-689 — the plugin is inert when RIG_OPENCODE_ATTEMPT_DIR is unset', () => {
  // `@opencode/plugin` is not installed, so loading the plugin live needs a
  // scratch checkout with a hand-written stub of `Plugin.define` — never a
  // mock or a patch of Node's module internals.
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
   * tests below need it to compute an independent digest and to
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

  /** Saves/restores RIG_OPENCODE_ATTEMPT_DIR around `run`, the way the existing test above does. */
  async function withAttemptDir<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const hadAttemptDir = Object.prototype.hasOwnProperty.call(
      process.env,
      'RIG_OPENCODE_ATTEMPT_DIR',
    );
    const previousAttemptDir = process.env.RIG_OPENCODE_ATTEMPT_DIR;
    if (value === undefined) delete process.env.RIG_OPENCODE_ATTEMPT_DIR;
    else process.env.RIG_OPENCODE_ATTEMPT_DIR = value;
    try {
      return await run();
    } finally {
      if (hadAttemptDir) process.env.RIG_OPENCODE_ATTEMPT_DIR = previousAttemptDir;
      else delete process.env.RIG_OPENCODE_ATTEMPT_DIR;
    }
  }

  /** Saves/restores RIG_RUN_DIR, the workflow layer's variable. */
  async function withRunDir<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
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

  // An operator's own OpenCode session, opened by hand, has no
  // RIG_OPENCODE_ATTEMPT_DIR and is not a runner attempt — the plugin stays
  // inert for it.
  it('registers no execute.before hook, writes no load record, and does not throw, when RIG_OPENCODE_ATTEMPT_DIR is unset', async () => {
    await withAttemptDir(undefined, async () => {
      const definition = await loadLivePluginDefinition();
      expect(definition.id).toBe('rig-guard');

      let hookCalls = 0;
      const ctx: FakeCtx = {
        tool: {
          hook: async () => {
            hookCalls += 1;
          },
        },
      };

      await expect(definition.setup(ctx)).resolves.toBeUndefined();
      expect(hookCalls).toBe(0);
    });
  });

  it('registers no execute.before hook when RIG_OPENCODE_ATTEMPT_DIR is set to the empty string', async () => {
    await withAttemptDir('', async () => {
      const definition = await loadLivePluginDefinition();
      let hookCalls = 0;
      const ctx: FakeCtx = {
        tool: {
          hook: async () => {
            hookCalls += 1;
          },
        },
      };

      await expect(definition.setup(ctx)).resolves.toBeUndefined();
      expect(hookCalls).toBe(0);
    });
  });

  it('registers no execute.before hook and writes nothing into RIG_RUN_DIR, even when RIG_RUN_DIR names a real, writable directory, while RIG_OPENCODE_ATTEMPT_DIR is unset', async () => {
    const foreignRunDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-foreign-rundir-'));
    pending.push(foreignRunDir);

    await withRunDir(foreignRunDir, async () => {
      await withAttemptDir(undefined, async () => {
        const definition = await loadLivePluginDefinition();

        let hookCalls = 0;
        const ctx: FakeCtx = {
          tool: {
            hook: async () => {
              hookCalls += 1;
            },
          },
        };

        await expect(definition.setup(ctx)).resolves.toBeUndefined();
        expect(hookCalls).toBe(0);

        const { ATTESTATION_FILE } = (await import(pathToFileURL(modulePath).href)) as {
          ATTESTATION_FILE: string;
        };
        await expect(
          readFile(path.join(foreignRunDir, ATTESTATION_FILE), 'utf8'),
        ).rejects.toThrow();
      });
    });
  });

  // A run directory that does not exist or cannot hold a load record still
  // gets a registered, refusing hook — never a thrown `setup` that leaves
  // every subsequent call unguarded.
  describe('RP-680 — a run directory that cannot be written to still gets a registered, refusing hook', () => {
    it('registers execute.before even when RIG_OPENCODE_ATTEMPT_DIR names a directory that does not exist, and every call is then refused', async () => {
      const outerDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-missing-rundir-'));
      pending.push(outerDir);
      const missingRunDir = path.join(outerDir, 'does-not-exist');

      await withAttemptDir(missingRunDir, async () => {
        const definition = await loadLivePluginDefinition();
        const { ctx, registeredName, hook } = recordingFakeCtx();

        await definition.setup(ctx);
        expect(registeredName()).toBe('execute.before');

        await expect(
          hook()?.({ tool: 'read', input: { path: 'a.txt' }, id: 'c1', sessionID: 's1' }),
        ).rejects.toThrow();
      });
    });

    it('registers execute.before even when RIG_OPENCODE_ATTEMPT_DIR names a directory that cannot accept the load record, and every call is then refused', async () => {
      // Same EISDIR trick `runner-opencode-guard-attestation.test.ts` uses:
      // portable across this process's own uid, unlike a permission-bit
      // fixture.
      const { ATTESTATION_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ATTESTATION_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-unwritable-rundir-'));
      pending.push(runDir);
      await mkdir(path.join(runDir, ATTESTATION_FILE), { recursive: true });

      await withAttemptDir(runDir, async () => {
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

  describe('RP-680 — setup appends exactly one load record, with the measured shape', () => {
    it('writes one load record whose digest, cwd and pid match independent measurements, and whose pluginFile is the loaded copy', async () => {
      const { ATTESTATION_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ATTESTATION_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);

      const { pluginFilePath } = await setupFixtureCheckout();
      await withAttemptDir(runDir, async () => {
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

  describe("RP-680 — a call's session and verdict reach the hook correctly", () => {
    it("maps event.sessionID to the call record's session, for an allow verdict that needs no guard", async () => {
      const { ACCEPTANCE_FILE, ATTESTATION_FILE } = (await import(
        pathToFileURL(modulePath).href
      )) as { ACCEPTANCE_FILE: string; ATTESTATION_FILE: string };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');

      await withAttemptDir(runDir, async () => {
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

      await withAttemptDir(runDir, async () => {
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

  // With an acceptance file already present, the unwritable load record
  // itself is the only thing refusing the call.
  describe('RP-680 — the loadError branch is the only thing refusing when acceptance is already present', () => {
    it('refuses the call and names the load record, even with an acceptance file already in the run directory', async () => {
      const { ATTESTATION_FILE, ACCEPTANCE_FILE } = (await import(
        pathToFileURL(modulePath).href
      )) as { ATTESTATION_FILE: string; ACCEPTANCE_FILE: string };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);
      // The attestation file's own path is a directory, so appendFileSync
      // throws EISDIR when `setup` tries to write the load record.
      await mkdir(path.join(runDir, ATTESTATION_FILE), { recursive: true });
      // The dispatcher's own acceptance — present from the start, unlike
      // every other `loadError`-adjacent test above.
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');

      await withAttemptDir(runDir, async () => {
        const definition = await loadLivePluginDefinition();
        const { ctx, registeredName, hook } = recordingFakeCtx();

        await definition.setup(ctx);
        expect(registeredName()).toBe('execute.before');

        await expect(
          hook()?.({ tool: 'read', input: { path: 'a.txt' }, id: 'c1', sessionID: 's1' }),
        ).rejects.toThrow(/load record/i);
      });
    });
  });

  // `event.tool` must reach `judgeToolCall` as the SAME word the tool was
  // actually called with — proven by which real guard chain ran, over a
  // copy of the real `.claude/hooks/` tree and `.claude/settings.json`.
  describe('RP-680 — event.tool reaches the decision module unchanged, proven by which guard chain ran', () => {
    async function setupFixtureCheckoutWithRealGuards(): Promise<{ pluginFilePath: string }> {
      const { checkoutDir, pluginFilePath } = await setupFixtureCheckout();
      // The real hook scripts import from `../scripts/lib/` and
      // `../scripts/unattended-flag.mjs` — both trees are copied whole, so
      // this fixture is not just the two guard scripts named in the
      // assertions below but everything they import.
      await cp(
        path.join(universal, '.claude', 'hooks'),
        path.join(checkoutDir, '.claude', 'hooks'),
        {
          recursive: true,
        },
      );
      await cp(
        path.join(universal, '.claude', 'scripts'),
        path.join(checkoutDir, '.claude', 'scripts'),
        { recursive: true },
      );
      await cp(
        path.join(universal, '.claude', 'settings.json'),
        path.join(checkoutDir, '.claude', 'settings.json'),
      );
      return { pluginFilePath };
    }

    /**
     * A fresh scratch directory the plugin treats as its worktree — never
     * this process's own cwd, which (at module-eval time, `index.js`'s own
     * `process.cwd()`) would otherwise be this repository's own checkout,
     * making the write-guard chain below read ITS `.rig/integrations.json`
     * rather than a neutral fixture.
     */
    async function freshWorktreeDir(): Promise<string> {
      const dir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-realguard-worktree-'));
      pending.push(dir);
      return dir;
    }

    /**
     * Imports the plugin module with `process.cwd()` set to `worktreeDir`
     * for the evaluation only — `index.js` reads its own worktree from
     * `process.cwd()` once, at module top level, so the chdir must bracket
     * the `import()` call itself, not anything after it.
     */
    async function importPluginWithWorktree(
      pluginFilePath: string,
      worktreeDir: string,
    ): Promise<{ default: { id: string; setup: (ctx: FakeCtx) => Promise<void> } }> {
      const originalCwd = process.cwd();
      process.chdir(worktreeDir);
      try {
        return (await import(pathToFileURL(pluginFilePath).href)) as {
          default: { id: string; setup: (ctx: FakeCtx) => Promise<void> };
        };
      } finally {
        process.chdir(originalCwd);
      }
    }

    it('judges a `write` call of an ordinary file as `write` — allowed by the real write guard chain', async () => {
      const { ACCEPTANCE_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ACCEPTANCE_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
      const { pluginFilePath } = await setupFixtureCheckoutWithRealGuards();
      const worktreeDir = await freshWorktreeDir();

      await withAttemptDir(runDir, async () => {
        const mod = await importPluginWithWorktree(pluginFilePath, worktreeDir);
        const { ctx, hook } = recordingFakeCtx();
        await mod.default.setup(ctx);

        await expect(
          hook()?.({
            tool: 'write',
            input: { path: 'notes.txt', content: 'hello there' },
            id: 'c-write-ok',
            sessionID: 's1',
          }),
        ).resolves.toBeUndefined();
      });
    });

    it(
      'judges a `write` call of a credential-named file as `write` — refused specifically by ' +
        'guard-secret-file, never silently routed through the shell chain or accepted as some other tool',
      async () => {
        const { ACCEPTANCE_FILE } = (await import(pathToFileURL(modulePath).href)) as {
          ACCEPTANCE_FILE: string;
        };
        const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
        pending.push(runDir);
        await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
        const { pluginFilePath } = await setupFixtureCheckoutWithRealGuards();
        const worktreeDir = await freshWorktreeDir();

        await withAttemptDir(runDir, async () => {
          const mod = await importPluginWithWorktree(pluginFilePath, worktreeDir);
          const { ctx, hook } = recordingFakeCtx();
          await mod.default.setup(ctx);

          const rejection = hook()?.({
            tool: 'write',
            input: { path: '.env', content: 'SECRET=1' },
            id: 'c-write-env',
            sessionID: 's1',
          });

          // "credential file" is guard-secret-file's own distinctive text —
          // never printed by guard-rulebook or probity-gate — so this names
          // WHICH guard refused, not merely that something did.
          await expect(rejection).rejects.toThrow(/credential file/i);
        });
      },
    );
  });
});
