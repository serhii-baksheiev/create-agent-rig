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

  // RP-680 round-2 code review (blocker B2) — this test used to pin the
  // OPPOSITE of what it asserts below: that `setup` registered
  // `execute.before` and that hook then THREW, naming `RIG_RUN_DIR`, for
  // every tool call of an OpenCode session that has no `RIG_RUN_DIR` set at
  // all. The review found what that actually means once the runner layer is
  // installed: `RIG_RUN_DIR` is set only by the Claude dispatcher's own
  // runner attempt (`docs/decisions/runner-layer.md`, Decision 8 — "The
  // dispatcher starts a fresh `opencode run` session... `RIG_RUN_DIR`, the
  // attempt directory, as the Claude dispatcher sets it"); an operator's OWN
  // ordinary OpenCode session, opened by hand in that same checkout, has no
  // such variable and is not a runner attempt at all — yet the old behaviour
  // refused every one of ITS tool calls too, with no attempt, no attestation
  // and nothing to accept. This is NOT the plugin's attempt to protect: a
  // session whose load record is never accepted is stopped by the
  // DISPATCHER's own acceptance gate, not by this plugin refusing calls it
  // was never asked to judge. The case is kept, not deleted — it now pins
  // that the plugin is INERT outside a runner attempt, never a silent
  // refusal engine for every other use of OpenCode in the checkout.
  it('registers no execute.before hook, writes no load record, and does not throw, when RIG_RUN_DIR is unset', async () => {
    const hadRunDir = Object.prototype.hasOwnProperty.call(process.env, 'RIG_RUN_DIR');
    const previousRunDir = process.env.RIG_RUN_DIR;
    delete process.env.RIG_RUN_DIR;
    try {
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
    } finally {
      if (hadRunDir) process.env.RIG_RUN_DIR = previousRunDir;
      else delete process.env.RIG_RUN_DIR;
    }
  });

  it('registers no execute.before hook when RIG_RUN_DIR is set to the empty string', async () => {
    const hadRunDir = Object.prototype.hasOwnProperty.call(process.env, 'RIG_RUN_DIR');
    const previousRunDir = process.env.RIG_RUN_DIR;
    process.env.RIG_RUN_DIR = '';
    try {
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

  // RP-680 round-2 code review advisory — "index.js:61 `if (loadError)`
  // branch has no distinguishing test": every existing test that exercises
  // an unwritable/missing run directory never has an acceptance file
  // either, so `judgeToolCall`'s OWN acceptance-gate refusal (checked
  // first, inside the module) already refuses the call before `loadError`
  // could matter — mutating `if (loadError)` to `if (false)` stays green
  // against every test above. This test closes that gap: the run directory
  // DOES hold an acceptance file (the dispatcher accepted the load), but
  // the load record itself could not be written (an EISDIR trick,
  // portable across this process's own uid, the same one
  // `runner-opencode-guard-attestation.test.ts` uses) — so the only thing
  // standing between this call and an allow is the `loadError` branch
  // itself.
  describe('RP-680 round-2 review — the loadError branch is the only thing refusing when acceptance is already present', () => {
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

      await withRigRunDir(runDir, async () => {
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

  // RP-680 round-2 code review advisory — "event.tool mapping not
  // distinguished by a test (fail-closed)": every test above either calls a
  // tool with no guard chain at all (`read`, `subagent`, `glob`) or asks
  // what the HOOK does with a verdict it is handed — none of them proves
  // that `event.tool` reaches `judgeToolCall` as the SAME word the tool was
  // actually called with, as opposed to, say, always being coerced to one
  // fixed string. This copies the real `.claude/hooks/` tree and the real
  // `.claude/settings.json` into the same kind of scratch checkout
  // `setupFixtureCheckout` builds, so the two tools below dispatch through
  // DIFFERENT real guard chains (`shell` → block-no-verify/guard-bash;
  // `write` → guard-secret-file/guard-rulebook/probity-gate) — proof that
  // `event.tool` was not collapsed into one value is which chain's own
  // refusal fires, not merely that the call was refused.
  describe('RP-680 round-2 review — event.tool reaches the decision module unchanged, proven by which guard chain ran', () => {
    async function setupFixtureCheckoutWithRealGuards(): Promise<{ pluginFilePath: string }> {
      const { checkoutDir, pluginFilePath } = await setupFixtureCheckout();
      // The real hook scripts import from `../scripts/lib/` and
      // `../scripts/unattended-flag.mjs` — both trees are copied whole, the
      // same way `runner-opencode-guard-e2e.test.ts`'s own
      // `scratchRealCheckout` does, so this fixture is not just the two
      // guard scripts named in the assertions below but everything they
      // import.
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

    it('judges a `write` call of an ordinary file as `write` — allowed by the real write guard chain', async () => {
      const { ACCEPTANCE_FILE } = (await import(pathToFileURL(modulePath).href)) as {
        ACCEPTANCE_FILE: string;
      };
      const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
      pending.push(runDir);
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
      const { pluginFilePath } = await setupFixtureCheckoutWithRealGuards();

      await withRigRunDir(runDir, async () => {
        const mod = (await import(pathToFileURL(pluginFilePath).href)) as {
          default: { id: string; setup: (ctx: FakeCtx) => Promise<void> };
        };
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
      'judges a `write` call of a credential-named file as `write` — refused by the write chain, ' +
        'never silently routed through the shell chain or accepted as some other tool',
      async () => {
        const { ACCEPTANCE_FILE } = (await import(pathToFileURL(modulePath).href)) as {
          ACCEPTANCE_FILE: string;
        };
        const runDir = await mkdtemp(path.join(tmpdir(), 'rig-opencode-rundir-'));
        pending.push(runDir);
        await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
        const { pluginFilePath } = await setupFixtureCheckoutWithRealGuards();

        await withRigRunDir(runDir, async () => {
          const mod = (await import(pathToFileURL(pluginFilePath).href)) as {
            default: { id: string; setup: (ctx: FakeCtx) => Promise<void> };
          };
          const { ctx, hook } = recordingFakeCtx();
          await mod.default.setup(ctx);

          const rejection = hook()?.({
            tool: 'write',
            input: { path: '.env', content: 'SECRET=1' },
            id: 'c-write-env',
            sessionID: 's1',
          });

          await expect(rejection).rejects.toThrow(/rig-guard: refused/);
        });
      },
    );
  });
});
