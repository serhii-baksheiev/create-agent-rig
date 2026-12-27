import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initProject } from '../src/commands/init.js';
import { inspectGuards, type InspectGuardsOptions } from '../src/integrations/doctor-guards.js';
import { agentOsUniversalDir } from '../src/templates.js';
import type { ProviderProcessOptions, ProviderProcessResult } from '../src/integrations/spawn.js';
import { removeFixture } from '../../../test/helpers/remove-fixture.js';

vi.mock('node:fs/promises', { spy: true });

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), 'caf-doctor-guards-'));
  await initProject(repo, {});
});

afterEach(async () => {
  await removeFixture(repo);
});

const claudeSettings = () => path.join(repo, '.claude', 'settings.json');
const codexHooks = () => path.join(repo, '.codex', 'hooks.json');
const blockNoVerify = () => path.join(repo, '.claude', 'hooks', 'block-no-verify.mjs');

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

// Independent oracle for RP-238: reads and parses the candidate flag files
// itself rather than importing unattended-flag.mjs/stop-flag.mjs to ask them
// whether a fixture flag is armed, AND identifies this call's own fixture
// without asking production's own cleanup whether it ran. The fixture run
// root is `mkdtemp(path.join(os.tmpdir(), 'rig-guard-fixtures-'))`, made by
// `inspectGuards` itself in this process — RP-310 moved root ownership from
// the spawned child to the parent, so there is no longer a second process
// that could make it instead. The test intercepts only that exact mkdtemp
// prefix and redirects it below a directory this call created and named. No
// process environment value changes, so sibling mkdtemp calls retain their
// ordinary root. A flag whose
// `runDir`
// starts with that exact directory is therefore this call's fixture, full
// stop: no runDir-existence heuristic, no dependence on a "before" snapshot,
// no dependence on sibling timing.
async function fixtureFlagsUnderRoot(rootPrefix: string): Promise<string[]> {
  const dir = path.join(userInfo().homedir, '.claude');
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const matches: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('-loop-UNATTENDED')) continue;
    const full = path.join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(full, 'utf8'));
    } catch {
      continue;
    }
    const record = parsed as { item?: unknown; runDir?: unknown } | null;
    if (
      record !== null &&
      typeof record === 'object' &&
      record.item === 'fixture' &&
      typeof record.runDir === 'string' &&
      record.runDir.startsWith(rootPrefix)
    ) {
      matches.push(full);
    }
  }
  return matches;
}

// Independent oracle for RP-310: a tiny exact-match scan, distinct from
// fixtureFlagsUnderRoot's prefix match above. Here the simulated child writes
// `runDir` as exactly this test's own fixture root (never a path nested under
// it), so the right comparison is equality, not a prefix — and this reads the
// flag files on disk itself rather than asking unattended-flag.mjs's own
// readUnattended/clearUnattended whether anything is armed.
async function fixtureFlagsForExactRoot(root: string): Promise<string[]> {
  const dir = path.join(userInfo().homedir, '.claude');
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const matches: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('-loop-UNATTENDED')) continue;
    const full = path.join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(full, 'utf8'));
    } catch {
      continue;
    }
    const record = parsed as { item?: unknown; runDir?: unknown } | null;
    if (
      record !== null &&
      typeof record === 'object' &&
      record.item === 'fixture' &&
      record.runDir === root
    ) {
      matches.push(full);
    }
  }
  return matches;
}

function batchResult(
  status: ProviderProcessResult['status'],
  exitCode: number | null,
): ProviderProcessResult {
  return { status, exitCode, stdout: 'private batch stdout', stderr: 'private batch stderr' };
}

type GuardRunner = NonNullable<InspectGuardsOptions['runner']>;

// The RP-238 oracle deliberately directs the fixture's real guard batch into
// a root that this test can identify independently. This helper retains the
// original fixture mechanics so the isolation regression below can hold that
// inspection at a deterministic boundary.
async function inspectRp238Fixture(runner?: GuardRunner): Promise<{
  uniqueRoot: string;
  rootPrefix: string;
  sawFixtureRunDir: boolean;
  result: Awaited<ReturnType<typeof inspectGuards>>;
}> {
  // beforeEach owns this mutable file-level fixture. Keep this invocation
  // tied to its original repository even if another case advances it while
  // this helper is awaiting its private-root setup.
  const fixtureRepo = repo;
  const uniqueRoot = await mkdtemp(path.join(tmpdir(), 'rig-238-oracle-'));
  const rootPrefix = uniqueRoot + path.sep;
  const fixturePrefix = path.join(tmpdir(), 'rig-guard-fixtures-');
  const originalMkdtemp = (
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  ).mkdtemp;
  const mockedMkdtemp = vi.mocked(fsPromises.mkdtemp);
  // One use only: inspectGuards creates its root before it calls the injected
  // runner, so this redirect is consumed before the pending boundary under
  // test. Later guard inspections use the real mkdtemp, never this root.
  mockedMkdtemp.mockImplementationOnce((prefix, options) => {
    if (prefix === fixturePrefix)
      return originalMkdtemp(path.join(uniqueRoot, 'rig-guard-fixtures-'), options);
    return originalMkdtemp(prefix, options);
  });

  // Sanity: the directory is fresh, so nothing should match yet.
  expect(await fixtureFlagsUnderRoot(rootPrefix)).toEqual([]);

  // While the call is in flight, poll for the fixture root appearing under
  // this call's private root — confirming the redirect took effect, so the
  // absence check below is not vacuously true because the fixture used some
  // other, unwatched directory instead.
  let sawFixtureRunDir = false;
  const poll = setInterval(() => {
    try {
      if (readdirSync(uniqueRoot).some((name) => name.startsWith('rig-guard-fixtures-'))) {
        sawFixtureRunDir = true;
      }
    } catch {
      // uniqueRoot briefly unreadable mid mkdtemp/rmSync race; next tick retries.
    }
  }, 5);

  try {
    const result = await inspectGuards({ repoDir: fixtureRepo, runner });
    return { uniqueRoot, rootPrefix, sawFixtureRunDir, result };
  } catch (error) {
    // A rejecting inspection cannot return its root to the caller for the
    // normal success-path cleanup.
    await removeFixture(uniqueRoot);
    throw error;
  } finally {
    clearInterval(poll);
    mockedMkdtemp.mockRestore();
  }
}

describe('doctor guard inspection', () => {
  it('rejects guards moved out of their event even when command strings remain in the file', async () => {
    const settings = JSON.parse(await readFile(claudeSettings(), 'utf8'));
    settings.unused = settings.hooks.PreToolUse;
    settings.hooks.PreToolUse = [];
    await writeFile(claudeSettings(), JSON.stringify(settings));
    const result = await inspectGuards({ repoDir: repo, runner: async () => batchResult('ok', 0) });
    expect(result).toEqual({ status: 'fail', reason: 'hook-wiring-invalid' });
  });

  it('verifies the guards beside a role routing file that cannot be read', async () => {
    await writeFile(path.join(repo, '.claude', 'subagent-routing.json'), '{');
    expect(
      await inspectGuards({ repoDir: repo, runner: async () => batchResult('ok', 0) }),
    ).toEqual({ status: 'pass', reason: 'guards-verified' });
  });

  it('preserves additional foreign hook entries without executing them', async () => {
    const settings = JSON.parse(await readFile(claudeSettings(), 'utf8'));
    settings.hooks.PreToolUse.push({
      matcher: 'Foreign',
      hooks: [{ type: 'command', command: 'foreign-never-run' }],
    });
    const bytes = JSON.stringify(settings);
    await writeFile(claudeSettings(), bytes);
    expect(
      await inspectGuards({ repoDir: repo, runner: async () => batchResult('ok', 0) }),
    ).toEqual({ status: 'pass', reason: 'guards-verified' });
    expect(await readFile(claudeSettings(), 'utf8')).toBe(bytes);
  });
  it('passes a clean initialized rig only after running the package-owned allowed and denied guard fixtures', async () => {
    const claudeBefore = await readFile(claudeSettings(), 'utf8');
    const codexBefore = await readFile(codexHooks(), 'utf8');

    const result = await inspectGuards({ repoDir: repo });

    expect(result).toEqual({ status: 'pass', reason: 'guards-verified' });
    expect(await readFile(claudeSettings(), 'utf8')).toBe(claudeBefore);
    expect(await readFile(codexHooks(), 'utf8')).toBe(codexBefore);
  });

  it("never leaves a fixture unattended flag behind in the invoking user's real home (RP-238)", async () => {
    const { uniqueRoot, rootPrefix, sawFixtureRunDir, result } = await inspectRp238Fixture();

    // The fixtures still have to run — a fix that just skips arming the flag
    // instead of scoping it to the fixture's own fake HOME must not pass this
    // test either.
    expect(result).toEqual({ status: 'pass', reason: 'guards-verified' });
    expect(sawFixtureRunDir).toBe(true);

    // Anything matching this prefix now is this call's fixture flag, and its
    // mere presence — regardless of whether its runDir still exists on disk —
    // is the leak.
    const leaked = await fixtureFlagsUnderRoot(rootPrefix);

    // Best-effort cleanup of only what this run itself created under its own
    // unique root — never a file this test did not name.
    await Promise.all(leaked.map((file) => rm(file, { force: true })));
    await removeFixture(uniqueRoot);

    expect(leaked).toEqual([]);
  });

  it('keeps the RP-238 fixture TEMP values private while its guard inspection is pending', async () => {
    const parent = {
      tmpdir: tmpdir(),
      TMPDIR: process.env.TMPDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    };
    let releaseInspection: (() => void) | undefined;
    const inspectionMayFinish = new Promise<void>((resolve) => {
      releaseInspection = resolve;
    });
    let inspectionStarted: (() => void) | undefined;
    const inspectionHasStarted = new Promise<void>((resolve) => {
      inspectionStarted = resolve;
    });
    const interrupted = new Error('RP-474 fixture inspection intentionally interrupted');

    const fixture = inspectRp238Fixture(async () => {
      inspectionStarted?.();
      await inspectionMayFinish;
      throw interrupted;
    });

    await inspectionHasStarted;
    let successorRoot: string | undefined;
    let recoveredSuccessorRoot: string | undefined;
    try {
      expect(process.env.TMPDIR).toBe(parent.TMPDIR);
      expect(process.env.TEMP).toBe(parent.TEMP);
      expect(process.env.TMP).toBe(parent.TMP);

      successorRoot = await mkdtemp(path.join(tmpdir(), 'rig-474-successor-'));
      expect(successorRoot.startsWith(parent.tmpdir + path.sep)).toBe(true);
    } finally {
      releaseInspection?.();
      await expect(fixture).rejects.toBe(interrupted);
      expect(process.env.TMPDIR).toBe(parent.TMPDIR);
      expect(process.env.TEMP).toBe(parent.TEMP);
      expect(process.env.TMP).toBe(parent.TMP);
      recoveredSuccessorRoot = await mkdtemp(path.join(tmpdir(), 'rig-474-recovered-successor-'));
      expect(recoveredSuccessorRoot.startsWith(parent.tmpdir + path.sep)).toBe(true);
      await Promise.all(
        [successorRoot, recoveredSuccessorRoot]
          .filter((root): root is string => root !== undefined)
          .map((root) => removeFixture(root)),
      );
    }
  });

  it('clears the fixture unattended flag from the real home when the guard batch is killed before its own cleanup (RP-310)', async () => {
    // Both phases below stand in for the FIXTURE_WRAPPER child at a
    // different moment of its life, and each populates its own root via the
    // injected runner — tracked separately so the shared `finally` can sweep
    // litter from whichever phase actually ran.
    let killedRoot: string | undefined;
    let cleanupFailedRoot: string | undefined;

    try {
      // Phase 1: the batch is killed before it ever reaches its own
      // `finally` (clearUnattended + rmSync) — only the parent is left to
      // clear the flag it handed the child.
      const killedRunner = async (
        options: ProviderProcessOptions,
      ): Promise<ProviderProcessResult> => {
        // RP-310 has the parent own the fixture root and pass it as the 4th
        // arg — there is no longer a child-side fallback that mkdtemp's its
        // own root, so a parent that forgot to pass one is a defect, not a
        // case to paper over.
        const passedRoot = options.args[3];
        if (typeof passedRoot !== 'string') {
          throw new Error('inspectGuards did not pass the fixture root as args[3]');
        }
        killedRoot = passedRoot;
        const home = path.join(killedRoot, 'home');
        const env = { ...process.env, HOME: home, APPDATA: home, CLAUDE_PROJECT_DIR: killedRoot };
        const unattendedModulePath = path.join(
          agentOsUniversalDir(),
          '.claude',
          'scripts',
          'unattended-flag.mjs',
        );
        const flag = (await import(pathToFileURL(unattendedModulePath).href)) as {
          writeUnattended: (
            record: { item: string; runDir: string | null; allow: string[] },
            flagEnv: NodeJS.ProcessEnv,
          ) => string[];
        };
        flag.writeUnattended({ item: 'fixture', runDir: killedRoot, allow: [] }, env);
        // Before returning, confirm — with the RP-310 exact-match oracle,
        // not production's own reader — that a real-home flag for this root
        // is actually armed. Without this, a `writeUnattended` that
        // silently no-oped would still let the "no leftover" assertion
        // below pass vacuously.
        expect(await fixtureFlagsForExactRoot(killedRoot)).toHaveLength(1);
        // Killed before reaching its own finally: no clearUnattended, no rmSync.
        return batchResult('timeout', null);
      };

      const killedResult = await inspectGuards({ repoDir: repo, runner: killedRunner });

      expect(killedResult).toEqual({ status: 'fail', reason: 'guard-fixture-batch-timeout' });
      if (killedRoot === undefined) throw new Error('the runner never ran — nothing to assert');

      expect(await fixtureFlagsForExactRoot(killedRoot)).toEqual([]);
      expect(await exists(killedRoot)).toBe(false);

      // Phase 2: the batch itself succeeds, but the parent's own post-batch
      // cleanup (clearUnattended or removing the root) fails — that failure
      // must surface as a distinct, non-silent verdict rather than being
      // swallowed into a pass.
      const cleanupFailedRunner = async (
        options: ProviderProcessOptions,
      ): Promise<ProviderProcessResult> => {
        const passedRoot = options.args[3];
        if (typeof passedRoot !== 'string') {
          throw new Error('inspectGuards did not pass the fixture root as args[3]');
        }
        cleanupFailedRoot = passedRoot;
        const home = path.join(cleanupFailedRoot, 'home');
        const env = {
          ...process.env,
          HOME: home,
          APPDATA: home,
          CLAUDE_PROJECT_DIR: cleanupFailedRoot,
        };
        const unattendedModulePath = path.join(
          agentOsUniversalDir(),
          '.claude',
          'scripts',
          'unattended-flag.mjs',
        );
        const flag = (await import(pathToFileURL(unattendedModulePath).href)) as {
          writeUnattended: (
            record: { item: string; runDir: string | null; allow: string[] },
            flagEnv: NodeJS.ProcessEnv,
          ) => string[];
        };
        const written = flag.writeUnattended(
          { item: 'fixture', runDir: cleanupFailedRoot, allow: [] },
          env,
        );
        // `writeUnattended` mirrors the flag into both trusted homes (the
        // real one and this fixture's own fake HOME). Sabotage only the
        // fake-home copy, deterministically and cross-platform: delete the
        // file and put a directory in its place, so the parent's own
        // unguarded `rmSync` on it — inside `clearUnattended` — throws an
        // EISDIR-class error rather than the ENOENT it already tolerates.
        const fakeHomeFlag = written.find((file) => file.startsWith(home + path.sep));
        if (fakeHomeFlag === undefined) {
          throw new Error("writeUnattended did not mirror a flag under this fixture's fake home");
        }
        await rm(fakeHomeFlag, { force: true });
        await mkdir(fakeHomeFlag);
        // The batch itself succeeded — only the parent's own post-batch
        // cleanup is sabotaged.
        return batchResult('ok', 0);
      };

      const cleanupFailedResult = await inspectGuards({
        repoDir: repo,
        runner: cleanupFailedRunner,
      });

      expect(cleanupFailedResult).toEqual({
        status: 'fail',
        reason: 'guard-fixture-cleanup-failed',
      });
      if (cleanupFailedRoot === undefined) {
        throw new Error('the runner never ran — nothing to assert');
      }

      // Independent oracle: `clearUnattended`'s own candidate loop continues
      // past one failing removal, so the mirrored real-home flag is still
      // cleared even though the sabotaged fake-home one could not be — the
      // cleanup failure is reported, not papered over by also leaving other,
      // removable flags behind.
      expect(await fixtureFlagsForExactRoot(cleanupFailedRoot)).toEqual([]);
    } finally {
      // Never leave litter in the real home, or a sabotaged fake home, even
      // on a RED run — for every root either phase used.
      for (const root of [killedRoot, cleanupFailedRoot]) {
        if (root === undefined) continue;
        const leaked = await fixtureFlagsForExactRoot(root);
        await Promise.all(leaked.map((file) => rm(file, { force: true })));
        await removeFixture(root);
      }
    }
  });

  it.each([
    ['an absent Claude block-no-verify hook', 'claude', 'foreign-block-no-verify.mjs'],
    ['malformed Codex hook wiring', 'codex', '{ malformed hooks'],
  ] as const)(
    'fails %s while preserving the foreign wiring bytes',
    async (_case, target, replacement) => {
      const file = target === 'claude' ? claudeSettings() : codexHooks();
      const before = await readFile(file, 'utf8');
      const foreign =
        file === claudeSettings()
          ? before.replace('block-no-verify.mjs', replacement)
          : replacement;
      await writeFile(file, foreign);

      const result = await inspectGuards({ repoDir: repo });

      expect(result).toEqual({ status: 'fail', reason: 'hook-wiring-invalid' });
      expect(await readFile(file, 'utf8')).toBe(foreign);
    },
  );

  it('fails a modified installed guard without executing repository code', async () => {
    const marker = path.join(repo, 'repository-code-must-not-run');
    await writeFile(
      blockNoVerify(),
      `import { writeFile } from 'node:fs/promises';\nawait writeFile(${JSON.stringify(marker)}, 'ran');\n`,
    );

    const result = await inspectGuards({ repoDir: repo });

    expect(result).toEqual({ status: 'fail', reason: 'hook-integrity-invalid' });
    expect(await exists(marker)).toBe(false);
  });

  it('names a fixture batch that timed out apart from one whose guards answered wrongly (RP-423)', async () => {
    const result = await inspectGuards({
      repoDir: repo,
      runner: async () => batchResult('timeout', null),
    });

    expect(result).toEqual({ status: 'fail', reason: 'guard-fixture-batch-timeout' });
  });

  it('fails when the compiled fixture batch reports a denied guard with the wrong exit', async () => {
    const result = await inspectGuards({
      repoDir: repo,
      runner: async () => batchResult('failed', 1),
    });

    expect(result).toEqual({ status: 'fail', reason: 'guard-fixture-batch-failed' });
  });
});
