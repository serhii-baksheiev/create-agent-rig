import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-689 — a dispatcher hold that happens after the OpenCode session process
 * was started writes `held-session.json` in the attempt directory, carrying
 * the usage seen before the hold.
 *
 * Fixture/port style duplicated from `runner-opencode-session.test.ts` —
 * this repository has no shared helper module for it (each file under
 * `test/template/runner-opencode-*` keeps its own copy).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const dispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'opencode-dispatch.mjs')).href;
const load = () => import(dispatchModuleUrl);

const tempRoots: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

const tempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

// A trivial, cross-platform "opencode" stand-in: prints the given lines,
// then exits or hangs. No shell, no PATH lookup — spawned directly as node.
const FIXTURE_CHILD_SCRIPT = `
const [linesJson, exitCodeStr, hangFlag] = process.argv.slice(1);
for (const line of JSON.parse(linesJson)) process.stdout.write(line + "\\n");
if (hangFlag === '1') { setInterval(() => {}, 1000); } else { process.exit(Number(exitCodeStr)); }
`;

const startFixtureChild = (
  lines: string[],
  { exitCode = 0, hang = false }: { exitCode?: number; hang?: boolean } = {},
  spawnOptions: { cwd?: string; env?: Record<string, string> } = {},
): ChildProcess => {
  const child = spawn(
    process.execPath,
    ['-e', FIXTURE_CHILD_SCRIPT, JSON.stringify(lines), String(exitCode), hang ? '1' : '0'],
    { ...spawnOptions, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  children.push(child);
  return child;
};

const toolUse = (id: string, tool: string, status: string) =>
  JSON.stringify({ type: 'tool_use', part: { id, tool, type: 'tool', state: { status } } });

const stepFinish = () =>
  JSON.stringify({
    type: 'step_finish',
    part: { tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
  });

type Fixture = {
  worktree: string;
  checkoutDir: string;
  attemptDir: string;
  expectedPluginFile: string;
  expectedDigest: string;
  writeAttestationSync: (records: unknown[]) => void;
};

const PLUGIN_CONTENT = 'plugin-fixture-content';

const buildFixture = async (): Promise<Fixture> => {
  const worktree = await tempDir('rig-opencode-held-worktree-');
  const checkoutDir = await tempDir('rig-opencode-held-checkout-');
  const attemptDir = await tempDir('rig-opencode-held-attempt-');
  const pluginDir = path.join(checkoutDir, '.opencode', 'plugins', 'rig-guard');
  await mkdir(pluginDir, { recursive: true });
  const expectedPluginFile = path.join(pluginDir, 'index.js');
  await writeFile(expectedPluginFile, PLUGIN_CONTENT, 'utf8');
  const expectedDigest = createHash('sha256').update(PLUGIN_CONTENT).digest('hex');
  return {
    worktree,
    checkoutDir,
    attemptDir,
    expectedPluginFile,
    expectedDigest,
    writeAttestationSync: (records) =>
      writeFileSync(
        path.join(attemptDir, 'opencode-guard.jsonl'),
        records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : ''),
        'utf8',
      ),
  };
};

const loadRecordFor = (fixture: Fixture, overrides: Record<string, unknown> = {}) => ({
  kind: 'load',
  pluginFile: fixture.expectedPluginFile,
  digest: fixture.expectedDigest,
  cwd: fixture.worktree,
  pid: 1,
  ...overrides,
});

type SpawnOptions = { cwd?: string; env?: Record<string, string> };

/** A fully-passing before-start ports bundle; one field override per test. */
const basePorts = (
  fixture: Fixture,
  spawnImpl: (argv: string[], opts: SpawnOptions) => ChildProcess,
) => {
  const expectedConfigDirs = [
    path.join(fixture.attemptDir, 'opencode-xdg-config'),
    path.join(fixture.checkoutDir, '.opencode'),
    path.join(fixture.worktree, '.opencode'),
  ];
  const guarded = { '.opencode/plugins/rig-guard/index.js': 'aaa' };
  return {
    host: { platform: 'darwin', arch: 'arm64' },
    exec: (argv: string[]) => {
      const joined = argv.join(' ');
      if (joined === 'opencode --version --standalone')
        return { status: 0, stdout: 'opencode v2.5.1\n' };
      if (joined === 'opencode auth list --standalone') {
        return { status: 0, stdout: 'No authenticated integrations\n' };
      }
      if (joined === 'opencode models --standalone')
        // RP-603 claim 10: checkOpencodeModels also checks the configured
        // model is one of the printed lines — this fixture's own config
        // (below) sets opencodeModel: 'opencode/test-model', so that exact
        // line must be present alongside the unrelated 'model-a' line, or
        // this fixture's before-start checks would hold for a reason this
        // file is not testing.
        return { status: 0, stdout: 'opencode/model-a\nopencode/test-model\n' };
      if (joined === 'opencode debug config --standalone') {
        return {
          status: 0,
          stdout: JSON.stringify(
            expectedConfigDirs.map((dir) => ({ type: 'directory', path: dir })),
          ),
        };
      }
      throw new Error(`unexpected exec: ${joined}`);
    },
    exists: () => false,
    accountName: 'runner-account',
    checkoutManifest: guarded,
    checkoutActual: guarded,
    expectedConfigDirs,
    worktreeSnapshot: () => guarded,
    checkoutSnapshot: () => guarded,
    git: (args: string[]) => {
      if (args[0] === 'config' && args[1] === 'user.name') return { status: 0, stdout: 'Operator' };
      if (args[0] === 'config' && args[1] === 'user.email')
        return { status: 0, stdout: 'operator@example.invalid' };
      throw new Error(`unexpected git invocation: ${args.join(' ')}`);
    },
    spawn: spawnImpl,
  };
};

const baseOptions = (fixture: Fixture, ports: ReturnType<typeof basePorts>) => ({
  worktree: fixture.worktree,
  checkoutDir: fixture.checkoutDir,
  attemptDir: fixture.attemptDir,
  prompt: 'do the task',
  config: { opencodeModel: 'opencode/test-model', maxTurns: 10, maxBudgetUsd: null },
  acceptanceTimeoutMs: 2000,
  sessionTimeoutMs: 5000,
  ports,
});

const heldSessionPath = (fixture: Fixture) => path.join(fixture.attemptDir, 'held-session.json');
const readHeldSession = (fixture: Fixture) =>
  JSON.parse(readFileSync(heldSessionPath(fixture), 'utf8'));

const NO_FINISHED_STEP_USAGE = { source: 'none' };

describe('RP-689 — a hold after the session process started writes held-session.json', () => {
  it('max-turns-exceeded: usage counts the steps seen, including the one that crossed the limit', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish(), stepFinish()], { hang: true }, options);
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      config: { opencodeModel: 'opencode/test-model', maxTurns: 1, maxBudgetUsd: null },
      sessionTimeoutMs: 500,
    });

    expect(result).toEqual({ ok: false, reason: 'max-turns-exceeded' });
    expect(readHeldSession(fixture)).toEqual({
      usage: {
        source: 'steps',
        input: 2,
        output: 2,
        reasoning: 0,
        cacheRead: 0,
        cacheCreation: 0,
        costUsd: 0,
        numTurns: 2,
      },
    });
    expect(existsSync(path.join(fixture.attemptDir, 'session-digest.json'))).toBe(false);
  });

  it('a session timeout after one finished step carries that one step in usage', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { hang: true }, options);
    });

    const result = await runOpencodeExec({ ...baseOptions(fixture, ports), sessionTimeoutMs: 400 });

    expect(result).toEqual({ ok: false, reason: 'opencode-session-timeout' });
    expect(readHeldSession(fixture)).toEqual({
      usage: {
        source: 'steps',
        input: 1,
        output: 1,
        reasoning: 0,
        cacheRead: 0,
        cacheCreation: 0,
        costUsd: 0,
        numTurns: 1,
      },
    });
  });

  it('a non-zero child exit with no finished step reports usage {source: "none"}', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([], { exitCode: 1 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-child-exit-1' });
    expect(readHeldSession(fixture)).toEqual({
      usage: NO_FINISHED_STEP_USAGE,
    });
  });

  it('a hold decided after exit (a disallowed tool call) carries the usage seen during the stream', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([
        loadRecordFor(fixture),
        {
          kind: 'call',
          id: 'call-1',
          tool: 'execute',
          session: 's1',
          verdict: 'allow',
          guards: [],
        },
      ]);
      return startFixtureChild(
        [stepFinish(), toolUse('call-1', 'execute', 'completed')],
        { exitCode: 0 },
        options,
      );
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-call-record-tool-disallowed' });
    expect(readHeldSession(fixture)).toEqual({
      usage: {
        source: 'steps',
        input: 1,
        output: 1,
        reasoning: 0,
        cacheRead: 0,
        cacheCreation: 0,
        costUsd: 0,
        numTurns: 1,
      },
    });
  });
});

describe('RP-689 — held-session.json is written only for a hold after the process started', () => {
  it('a before-start hold (a failing version check) writes no held-session.json, and the child is never spawned', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([], {}, args[1] as SpawnOptions);
    });
    const innerExec = ports.exec;
    ports.exec = (argv: string[]) =>
      argv.join(' ') === 'opencode --version --standalone'
        ? { status: 0, stdout: 'opencode v9.9.9\n' }
        : innerExec(argv);

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-version-unexpected' });
    expect(spawnCalls).toEqual([]);
    expect(existsSync(heldSessionPath(fixture))).toBe(false);
  });

  it('a clean session writes no held-session.json', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: true, reason: null });
    expect(existsSync(heldSessionPath(fixture))).toBe(false);
    expect(existsSync(path.join(fixture.attemptDir, 'session-digest.json'))).toBe(true);
  });
});

describe('RP-689 — a held-session.json write failure never throws and never changes the returned reason', () => {
  it('a link left at held-session.json is replaced, and the file it points to keeps its content', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const target = `${heldSessionPath(fixture)}.target`;
    await writeFile(target, 'untouched', 'utf8');
    await symlink(target, heldSessionPath(fixture));
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([], { exitCode: 1 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-child-exit-1' });
    expect(await readFile(target, 'utf8')).toBe('untouched');
    expect(JSON.parse(await readFile(heldSessionPath(fixture), 'utf8'))).toEqual({
      usage: { source: 'none' },
    });
  });

  it('held-session.json pre-existing as a directory still reports the same hold reason, with no throw', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await mkdir(heldSessionPath(fixture));
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([], { exitCode: 1 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-child-exit-1' });
  });
});

describe('RP-689 — held-session.json never carries the opencode key, even when a stream line carried it', () => {
  // Assembled at runtime, never a literal name/value pair, per this
  // repository's own credential scanner.
  const keyValue = ['fixture', 'held-session', 'probe', 'key'].join('-');

  it('opencode-key-in-stream: the file omits the key and reports usage {source: "none"}', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([keyValue], { hang: true }, options);
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      opencodeKey: keyValue,
      sessionTimeoutMs: 2000,
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-key-in-stream' });
    const rawText = readFileSync(heldSessionPath(fixture), 'utf8');
    expect(rawText.includes(keyValue)).toBe(false);
    expect(JSON.parse(rawText)).toEqual({
      usage: NO_FINISHED_STEP_USAGE,
    });
  });
});

describe('RP-689 — SIGTERM stop meets the held-session write', () => {
  it('signal.stop after one step: kill precedes the write, reason opencode-sigterm, usage carries the step', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const order: Array<[string, boolean]> = [];
    const signal: { terminated: boolean; stop: null | (() => void) } = {
      terminated: false,
      stop: null,
    };
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      const child = startFixtureChild([stepFinish()], { hang: true }, options);
      const orig = child.kill.bind(child);
      child.kill = ((s?: NodeJS.Signals) => {
        order.push(['kill', existsSync(heldSessionPath(fixture))]);
        return orig(s);
      }) as typeof child.kill;
      child.stdout!.on('data', () =>
        setTimeout(() => {
          signal.terminated = true;
          signal.stop?.();
        }, 100),
      );
      return child;
    });
    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      signal,
      sessionTimeoutMs: 5000,
    });
    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm' });
    expect(order[0]).toEqual(['kill', false]);
    expect(readHeldSession(fixture).usage.numTurns).toBe(1);
    expect(Object.keys(readHeldSession(fixture))).toEqual(['usage']);
  });

  it('signal.stop with held-session.json as a directory: reason survives', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await mkdir(heldSessionPath(fixture));
    const signal: { terminated: boolean; stop: null | (() => void) } = {
      terminated: false,
      stop: null,
    };
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      const child = startFixtureChild([stepFinish()], { hang: true }, options);
      child.stdout!.on('data', () =>
        setTimeout(() => {
          signal.terminated = true;
          signal.stop?.();
        }, 100),
      );
      return child;
    });
    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      signal,
      sessionTimeoutMs: 5000,
    });
    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm' });
  });

  it('a SIGTERM after a clean finish writes nothing', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const signal: { terminated: boolean; stop: null | (() => void) } = {
      terminated: false,
      stop: null,
    };
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([], { exitCode: 0 }, options);
    });
    const result = await runOpencodeExec({ ...baseOptions(fixture, ports), signal });
    expect(result).toEqual({ ok: true, reason: null });
    signal.stop?.();
    expect(existsSync(heldSessionPath(fixture))).toBe(false);
  });
});
