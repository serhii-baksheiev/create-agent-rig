import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-680 — `opencode-dispatch.mjs`'s process-level session entry point
 * (Decision 8, `docs/decisions/runner-layer.md`). Pins
 * `runOpencodeExec({ worktree, checkoutDir, attemptDir, prompt, config,
 * acceptanceTimeoutMs, sessionTimeoutMs, ports })`: before-start refusal,
 * per-attempt env, load-record acceptance, post-session attestation/drift
 * checks, process hygiene. The ports contract is `basePorts` below.
 *
 * Limit: the "opencode" child is a trivial Node script, not the real
 * `opencode` binary.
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

const waitExit = (child: ChildProcess, timeoutMs = 2000): Promise<void> =>
  new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('fixture child did not exit')), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });

const isAlive = (pid: number | undefined): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  writeAttestation: (records: unknown[]) => Promise<void>;
};

const PLUGIN_CONTENT = 'plugin-fixture-content';

const buildFixture = async (): Promise<Fixture> => {
  const worktree = await tempDir('rig-opencode-sess-worktree-');
  const checkoutDir = await tempDir('rig-opencode-sess-checkout-');
  const attemptDir = await tempDir('rig-opencode-sess-attempt-');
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
    writeAttestation: (records) =>
      writeFile(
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
      if (joined === 'opencode --version --standalone') return { status: 0, stdout: '2.5.1\n' };
      if (joined === 'opencode auth list --standalone') {
        return { status: 0, stdout: 'No authenticated integrations\n' };
      }
      if (joined === 'opencode models --standalone')
        return { status: 0, stdout: 'opencode/model-a\n' };
      if (joined === 'opencode debug config --standalone') {
        return {
          status: 0,
          stdout: JSON.stringify({ directories: expectedConfigDirs, documents: [] }),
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

describe('RP-680 — runOpencodeExec refuses to start when a before-start check fails', () => {
  it('a failing version check holds before any session starts, naming the check, with no spawn call', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([]);
    });
    ports.exec = (argv: string[]) =>
      argv.join(' ') === 'opencode --version --standalone'
        ? { status: 1, stdout: '' }
        : basePorts(fixture, ports.spawn).exec(argv);

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-version-unexpected' });
    expect(spawnCalls).toEqual([]);
  });

  it('an empty checkout git identity holds before any session starts', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, () => startFixtureChild([]));
    ports.git = (args: string[]) =>
      args[1] === 'user.name' ? { status: 1, stdout: '' } : { status: 0, stdout: 'x' };

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'checkout-git-identity-name-missing' });
  });
});

describe('RP-680 — runOpencodeExec builds the attempt-owned environment and spawns the measured argv', () => {
  it('spawns in the worktree with the closed session-env names, RIG_RUN_DIR outside the worktree, and owned HOME/XDG dirs', async () => {
    const { runOpencodeExec, OPENCODE_SESSION_ENV_NAMES } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    const spawnCalls: Array<{
      argv: string[];
      options: { cwd: string; env: Record<string, string> };
    }> = [];
    const ports = basePorts(fixture, (argv: string[], options: SpawnOptions) => {
      spawnCalls.push({ argv, options: options as { cwd: string; env: Record<string, string> } });
      return startFixtureChild([], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    const call = spawnCalls[0];
    if (!call) throw new Error('expected one spawn call');
    const { argv, options } = call;
    expect(argv).toEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--model',
      'opencode/test-model',
    ]);
    expect(options.cwd).toBe(fixture.worktree);
    expect(Object.keys(options.env).sort()).toEqual([...OPENCODE_SESSION_ENV_NAMES].sort());
    expect(options.env.RIG_RUN_DIR).toBe(fixture.attemptDir);
    expect(fixture.attemptDir.startsWith(fixture.worktree)).toBe(false);
    const home = options.env.HOME;
    const xdgConfig = options.env.XDG_CONFIG_HOME;
    expect(typeof home).toBe('string');
    expect(typeof xdgConfig).toBe('string');
    expect(existsSync(home as string)).toBe(true);
    expect(existsSync(xdgConfig as string)).toBe(true);
  });
});

describe('RP-680 — runOpencodeExec accepts exactly one matching load record, and only that', () => {
  it('a load record naming a plugin file inside the worktree is refused and the child is killed', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([
      loadRecordFor(fixture, {
        pluginFile: path.join(fixture.worktree, '.opencode/plugins/rig-guard/index.js'),
      }),
    ]);
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      child = startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options);
      return child;
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-load-record-mismatch' });
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });

  it('two load records are refused even when each individually matches', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture), loadRecordFor(fixture)]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-load-record-count-invalid' });
  });

  it('no load record within the bound ends the session and kills the child', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      child = startFixtureChild([], { hang: true }, options);
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      acceptanceTimeoutMs: 40,
      sessionTimeoutMs: 2000,
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-load-record-count-invalid' });
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });

  it('a matching load record lets the session proceed and complete, writing a trusted digest', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([stepFinish()], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: true, reason: null });
    const digest = JSON.parse(
      await readFile(path.join(fixture.attemptDir, 'session-digest.json'), 'utf8'),
    );
    expect(digest.init).toEqual({ trusted: true, servers: [], count: 0 });
    expect(digest.usage.source).toBe('steps');
  });

  it('a mismatched load record fails the attempt even when a call record reports an allowed call', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([
      loadRecordFor(fixture, { digest: 'f'.repeat(64) }),
      { kind: 'call', id: 'call-1', tool: 'read', session: 's1', verdict: 'allow', guards: [] },
    ]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });
});

describe('RP-680 — runOpencodeExec compares the stream against the call records after the session', () => {
  it('a stream tool call with no call record fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  it('a call record naming a tool outside the closed list fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([
      loadRecordFor(fixture),
      { kind: 'call', id: 'call-1', tool: 'execute', session: 's1', verdict: 'allow', guards: [] },
    ]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([toolUse('call-1', 'execute', 'completed')], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });

  it('a refused call that the stream shows as completed fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([
      loadRecordFor(fixture),
      { kind: 'call', id: 'call-1', tool: 'shell', session: 's1', verdict: 'refuse', guards: [] },
    ]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([toolUse('call-1', 'shell', 'completed')], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });

  it('a guard file changed during the session fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    let calls = 0;
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([], { exitCode: 0 }, options),
    );
    ports.checkoutSnapshot = () => {
      calls += 1;
      return calls === 1
        ? { '.opencode/plugins/rig-guard/index.js': 'aaa' }
        : { '.opencode/plugins/rig-guard/index.js': 'changed' };
    };

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });
});

describe('RP-680 — runOpencodeExec handles the child process defensively', () => {
  it('a nonzero child exit fails the attempt even with an otherwise clean, fully-attested stream', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([], { exitCode: 1 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  it('a malformed JSON stream line fails the attempt without hanging', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild(['not-json-at-all'], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });

  it('usage over maxTurns kills a hanging child before the session timeout, with the ceiling reason', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      child = startFixtureChild(
        [stepFinish(), stepFinish(), stepFinish()],
        { hang: true },
        options,
      );
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      config: { opencodeModel: 'opencode/test-model', maxTurns: 1, maxBudgetUsd: null },
      sessionTimeoutMs: 500,
    });

    expect(result).toEqual({ ok: false, reason: 'max-turns-exceeded' });
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });

  it('a child that never exits is killed once the session timeout elapses', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      child = startFixtureChild([], { hang: true }, options);
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 80,
    });

    expect(result.ok).toBe(false);
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });
});

// Keep a reference so an unused-import lint rule never flags a fixture
// helper that a future edit might trim from the active test list.
void readFileSync;
