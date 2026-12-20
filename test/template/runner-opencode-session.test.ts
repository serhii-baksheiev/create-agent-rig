import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { modeBitsExist, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/** The opposite of `onlyOnWindows()` — see check-run-graceful.test.ts's own
 * copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason: 'this fixture spawns a grandchild through /bin/sh and a POSIX sleep; Windows has neither',
});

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
  // Sync counterpart, called from inside a (necessarily synchronous) `spawn`
  // port implementation — the real plugin writes its load record at spawn
  // time, never before, so every test but the pre-existing-record one below
  // writes through this from the spawn callback, not before `runOpencodeExec`
  // is ever called (`invariants.md`'s stale-record finding: a record already
  // on disk before the call must never be what acceptance reads).
  writeAttestationSync: (records: unknown[]) => void;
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
      if (joined === 'opencode --version --standalone') return { status: 0, stdout: '2.5.1\n' };
      if (joined === 'opencode auth list --standalone') {
        return { status: 0, stdout: 'No authenticated integrations\n' };
      }
      if (joined === 'opencode models --standalone')
        return { status: 0, stdout: 'opencode/model-a\n' };
      if (joined === 'opencode debug config --standalone') {
        // The measured array-of-{type,path} shape — the invented
        // {directories, documents} object this stub used to return is no
        // longer a recognised config-source answer at all.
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
    const spawnCalls: Array<{
      argv: string[];
      options: { cwd: string; env: Record<string, string> };
    }> = [];
    const ports = basePorts(fixture, (argv: string[], options: SpawnOptions) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      const env = (options as { env: Record<string, string> }).env;
      expect(existsSync(env.HOME as string)).toBe(true);
      expect(existsSync(env.XDG_CONFIG_HOME as string)).toBe(true);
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
    expect(typeof options.env.HOME).toBe('string');
    expect(typeof options.env.XDG_CONFIG_HOME).toBe('string');
  });
});

describe('RP-680 — runOpencodeExec accepts exactly one matching load record, and only that', () => {
  it('a load record naming a plugin file inside the worktree is refused and the child is killed', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([
        loadRecordFor(fixture, {
          pluginFile: path.join(fixture.worktree, '.opencode/plugins/rig-guard/index.js'),
        }),
      ]);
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
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture), loadRecordFor(fixture)]);
      return startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options);
    });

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

  // Session-level counterpart to shouldEndSessionForMissingAcceptance's own
  // unit test: a first stream line with no accepted record ends the session
  // immediately, never waiting out the rest of a generous acceptanceTimeoutMs.
  it('a first stream line arriving with no accepted load record ends the session well before a generous acceptance timeout elapses', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      child = startFixtureChild([stepFinish()], { exitCode: 0, hang: true }, options);
      return child;
    });
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      acceptanceTimeoutMs: 5000,
      sessionTimeoutMs: 8000,
    });
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: 'opencode-load-record-count-invalid' });
    expect(elapsedMs).toBeLessThan(2000);
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });

  it('a matching load record lets the session proceed and complete, writing a trusted digest', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });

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
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([
        loadRecordFor(fixture, { digest: 'f'.repeat(64) }),
        { kind: 'call', id: 'call-1', tool: 'read', session: 's1', verdict: 'allow', guards: [] },
      ]);
      return startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });
});

describe('RP-680 — runOpencodeExec compares the stream against the call records after the session', () => {
  it('a stream tool call with no call record fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([toolUse('call-1', 'read', 'completed')], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  it('a call record naming a tool outside the closed list fails the attempt', async () => {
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
        [toolUse('call-1', 'execute', 'completed')],
        { exitCode: 0 },
        options,
      );
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });

  it('a refused call that the stream shows as completed fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([
        loadRecordFor(fixture),
        { kind: 'call', id: 'call-1', tool: 'shell', session: 's1', verdict: 'refuse', guards: [] },
      ]);
      return startFixtureChild([toolUse('call-1', 'shell', 'completed')], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });

  it('a guard file changed during the session fails the attempt', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let calls = 0;
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([], { exitCode: 0 }, options);
    });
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
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([], { exitCode: 1 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  it('a malformed JSON stream line fails the attempt without hanging', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild(['not-json-at-all'], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });

  it('usage over maxTurns kills a hanging child before the session timeout, with the ceiling reason', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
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
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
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

// findings (680b-r1-code/security) — before-start exec/git ports never
// receive the session environment or a cwd, and the attempt-owned directories
// are created AFTER the before-start checks already ran against them.
describe('RP-680 — before-start exec calls carry the session env and worktree cwd, after the attempt dirs exist', () => {
  it('each of the four opencode exec calls receives { cwd: worktree, env: <closed session env> }, after HOME/XDG exist', async () => {
    const { runOpencodeExec, OPENCODE_SESSION_ENV_NAMES } = await load();
    const fixture = await buildFixture();
    const execCalls: Array<{ argv: string[]; options: unknown; homeExistedAtCallTime: boolean }> =
      [];
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });
    const innerExec = ports.exec;
    ports.exec = (argv: string[], options?: { cwd?: string; env?: Record<string, string> }) => {
      const home = (options?.env as Record<string, string> | undefined)?.HOME;
      execCalls.push({
        argv,
        options,
        homeExistedAtCallTime: typeof home === 'string' && existsSync(home),
      });
      return innerExec(argv);
    };

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(true);
    expect(execCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of execCalls) {
      const options = call.options as { cwd?: string; env?: Record<string, string> } | undefined;
      expect(options?.cwd, JSON.stringify(call.argv)).toBe(fixture.worktree);
      expect(Object.keys(options?.env ?? {}).sort(), JSON.stringify(call.argv)).toEqual(
        [...OPENCODE_SESSION_ENV_NAMES].sort(),
      );
      expect(call.homeExistedAtCallTime, JSON.stringify(call.argv)).toBe(true);
    }
  });

  it('readCheckoutGitIdentity reads with cwd: checkoutDir, never the worktree or no cwd at all', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const gitCalls: Array<{ args: string[]; options: unknown }> = [];
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });
    ports.git = (args: string[], options?: { cwd?: string }) => {
      gitCalls.push({ args, options });
      if (args[0] === 'config' && args[1] === 'user.name') return { status: 0, stdout: 'Operator' };
      return { status: 0, stdout: 'operator@example.invalid' };
    };

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(true);
    expect(gitCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of gitCalls) {
      expect((call.options as { cwd?: string } | undefined)?.cwd, JSON.stringify(call.args)).toBe(
        fixture.checkoutDir,
      );
    }
  });
});

// security blocker (680b-r1-security, stale-load-record): no
// pre-spawn absence check for the attestation or acceptance file — a file
// already on disk is trusted exactly as if the plugin had just written it.
describe('RP-680 — a pre-existing attestation or acceptance file holds before any spawn', () => {
  it('a load record already on disk before runOpencodeExec is ever called holds, and the child is never spawned', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await fixture.writeAttestation([loadRecordFor(fixture)]);
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, args[1] as SpawnOptions);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(spawnCalls).toEqual([]);
  });

  it('an acceptance file already on disk before runOpencodeExec is ever called holds, and the child is never spawned', async () => {
    const { runOpencodeExec, ACCEPTANCE_FILE } = await load();
    const fixture = await buildFixture();
    writeFileSync(path.join(fixture.attemptDir, ACCEPTANCE_FILE), '', 'utf8');
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, args[1] as SpawnOptions);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(spawnCalls).toEqual([]);
  });
});

// code-review blocker — an unreadable line in the attestation file is
// silently skipped today (readOpencodeAttestationRecords' own catch), so a
// corrupted line next to an otherwise-valid load record is invisible rather
// than refused.
describe('RP-680 — an unparseable attestation line holds the attempt rather than being silently skipped', () => {
  it('a load record on one line and an unparseable line on another holds', async () => {
    const { runOpencodeExec, ATTESTATION_FILE } = await load();
    const fixture = await buildFixture();
    writeFileSync(
      path.join(fixture.attemptDir, ATTESTATION_FILE),
      `${JSON.stringify(loadRecordFor(fixture))}\nnot-json-at-all\n`,
      'utf8',
    );
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([stepFinish()], { exitCode: 0 }, options),
    );

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });
});

// security advisory — a tool_use stream event with no string
// part.id is dropped from the stream/record comparison entirely rather than
// being treated as a violation, so a tool call that never attaches a usable
// id slips past the missing-record check for free.
describe('RP-680 — a tool_use stream event with no string part.id holds, rather than being silently excluded', () => {
  it('a tool_use event whose part carries no id at all, with no matching call record, holds', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const noIdToolUse = JSON.stringify({
      type: 'tool_use',
      part: { tool: 'shell', state: { status: 'completed' } },
    });
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([noIdToolUse], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });
});

// code-review blocker — writeAttemptGitConfig's execFile failures are
// swallowed inside runOpencodeExec's own inline closure (a try/catch around
// execFileSync with no rethrow), so a broken git identity write never stops
// the attempt from spawning.
describe('RP-680 — a failed git-identity file write holds before any spawn', () => {
  it('GIT_CONFIG_GLOBAL already existing as a directory (so git config --file cannot write it) holds, and the child is never spawned', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    // GIT_CONFIG_GLOBAL is `join(attemptDir, 'opencode-git-config')` — a
    // plain file directly in attemptDir (buildOpencodeSessionEnv's own
    // path). Pre-creating it as a directory makes `git config --file
    // <path> …` fail without touching attemptDir's own permissions, so the
    // HOME/XDG mkdirSync calls earlier in the same function still succeed.
    await mkdir(path.join(fixture.attemptDir, 'opencode-git-config'));
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, args[1] as SpawnOptions);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(spawnCalls).toEqual([]);
  });
});

// code-review blocker — the session-digest.json write failure is
// swallowed and the attempt still reports ok: true.
describe('RP-680 — a failed session-digest.json write is never reported as ok: true', () => {
  it('session-digest.json pre-existing as a directory (so the write fails) turns an otherwise-clean session into a failure', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    await mkdir(path.join(fixture.attemptDir, 'session-digest.json'));
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
  });
});

// security blocker (bounded-work) — pendingLine accumulates every
// newline-less chunk with no size check at all; only a FINISHED line (one
// that found its newline) is ever measured against the cap.
describe('RP-680 — an unbounded, newline-less stream ends the session promptly with a named reason, never accumulating it', () => {
  it('200 KiB fed in 10 KiB newline-less chunks ends with a bounded-stream reason well before the session timeout', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const chunkCount = 20;
    const chunkSize = 10 * 1024;
    const script = `const size=${chunkSize};const count=${chunkCount};let sent=0;const id=setInterval(()=>{if(sent>=count){clearInterval(id);return;}process.stdout.write('x'.repeat(size));sent+=1;},5);`;
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 3000,
    });
    const elapsedMs = Date.now() - started;

    expect(result.ok).toBe(false);
    expect(result.reason).not.toBe('opencode-session-timeout');
    expect(elapsedMs).toBeLessThan(2500);
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  }, 8000);
});

// security blocker (unbounded-wait) — `await child.once('close',
// resolve)` has no bound of its own; a grandchild that inherits the child's
// stdout keeps that pipe's write end open after the direct child exits, so
// Node never reports the ChildProcess as closed and runOpencodeExec hangs
// past its own sessionTimeoutMs.
describe('RP-680 — runOpencodeExec returns within a bound even when a grandchild keeps the child stdout pipe open', () => {
  it('a child that spawns a long-lived grandchild inheriting its stdout, then exits itself, still lets runOpencodeExec return promptly', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const script =
      "require('child_process').spawn('/bin/sh', ['-c', 'sleep 30'], " +
      "{ stdio: ['ignore', 'inherit', 'ignore'], detached: true }).unref(); " +
      'process.stdout.write(' +
      JSON.stringify(`${stepFinish()}\n`) +
      '); process.exit(0);';
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 500,
    });
    const elapsedMs = Date.now() - started;

    expect(result.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(3000);
  }, 3500);
});

// security advisory — HOME/XDG directories nest under attemptDir with
// no mode restriction and are never cleaned up; Decision 8 requires them
// outside the checkout, and today's attemptDir can itself sit inside one
// (the runner's own default attempt location is under the checkout).
describe('RP-680 — session HOME/XDG directories lie outside the checkout and are removed after the attempt', () => {
  it('an attemptDir nested inside the checkout still gets HOME/XDG directories outside the checkout, mode 0700, removed afterward', async (ctx) => {
    skipUnless(ctx, modeBitsExist().ok, modeBitsExist().reason);
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const nestedAttemptDir = path.join(fixture.checkoutDir, 'claude-worktrees-attempt');
    await mkdir(nestedAttemptDir, { recursive: true });
    const nestedFixture = { ...fixture, attemptDir: nestedAttemptDir };
    const capturedEnv: Array<Record<string, string>> = [];
    const capturedModes: Array<Record<string, number>> = [];
    const ports = basePorts(nestedFixture, (_argv, options) => {
      writeFileSync(
        path.join(nestedAttemptDir, 'opencode-guard.jsonl'),
        `${JSON.stringify(loadRecordFor(fixture))}\n`,
        'utf8',
      );
      const env = { ...((options as SpawnOptions).env ?? {}) };
      capturedEnv.push(env);
      const modes: Record<string, number> = {};
      for (const name of [
        'HOME',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_STATE_HOME',
        'XDG_CACHE_HOME',
      ]) {
        const dir = env[name];
        if (typeof dir === 'string' && existsSync(dir)) modes[name] = statSync(dir).mode & 0o777;
      }
      capturedModes.push(modes);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });

    const result = await runOpencodeExec(baseOptions(nestedFixture, ports));

    expect(result.ok).toBe(true);
    expect(capturedEnv.length).toBeGreaterThan(0);
    const env = capturedEnv[0]!;
    const modes = capturedModes[0]!;
    for (const name of [
      'HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ]) {
      const dir = env[name] as string;
      expect(dir.startsWith(nestedFixture.checkoutDir), `${name}=${dir}`).toBe(false);
      expect(dir.startsWith(tmpdir()), `${name}=${dir}`).toBe(true);
      expect(modes[name], `${name} mode`).toBe(0o700);
    }
    // Removed after the attempt completes.
    for (const name of [
      'HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ]) {
      expect(existsSync(env[name] as string), name).toBe(false);
    }
  });
});

// The describe block above only ever exercises `ownsHomeRoot: true`
// (an attemptDir NESTED inside the checkout). The default `fixture` here is
// NOT nested in its checkoutDir (they are sibling tempDirs), which today
// takes `resolveOpencodeHomeRoot`'s OTHER branch: `homeRoot = attemptDir`
// itself, `owned: false` — deterministic (`join(attemptDir, 'opencode-home')`,
// never mkdtemp'd) and never cleaned up. Every attempt, nested or not, is
// required to get an mkdtemp'd root under the real tmp dir that cannot be
// derived from attemptDir alone, mode 0700, and removed afterward — on a
// clean exit, on a before-start hold, and when the attempt throws.
describe('RP-680 — session HOME/XDG directories are mkdtemp-created for every attempt, not only one nested inside the checkout', () => {
  it('two clean attempts sharing the same attemptDir get independently-random HOME roots under the real tmp dir, mode 0700, each removed after its own success', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const realTmp = realpathSync(tmpdir());
    const seen: Array<{ home: string; realHome: string; mode: number }> = [];

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ports = basePorts(fixture, (_argv, options) => {
        fixture.writeAttestationSync([loadRecordFor(fixture)]);
        const home = (options as SpawnOptions).env?.HOME as string;
        seen.push({ home, realHome: realpathSync(home), mode: statSync(home).mode & 0o777 });
        return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
      });

      const result = await runOpencodeExec(baseOptions(fixture, ports));

      expect(result.ok, `attempt ${attempt}`).toBe(true);
      expect(existsSync(seen[attempt]!.home), `attempt ${attempt} HOME still exists`).toBe(false);

      // Clear this attempt's own leftover files so the SAME attemptDir can
      // host a second, equally clean attempt.
      for (const name of [
        'opencode-guard.jsonl',
        'opencode-guard.accepted',
        'session-digest.json',
      ]) {
        rmSync(path.join(fixture.attemptDir, name), { force: true });
      }
    }

    expect(seen[0]!.home).not.toBe(seen[1]!.home);
    for (const entry of seen) {
      expect(entry.home.startsWith(fixture.attemptDir), entry.home).toBe(false);
      expect(entry.realHome.startsWith(realTmp), entry.realHome).toBe(true);
      expect(entry.mode).toBe(0o700);
    }
  });

  it('a failing before-start check still removes the HOME directory it already created', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, args[1] as SpawnOptions);
    });
    const baseExec = ports.exec;
    let capturedHome: string | undefined;
    ports.exec = (argv: string[], options?: SpawnOptions) => {
      const home = options?.env?.HOME;
      if (typeof home === 'string' && !capturedHome) capturedHome = home;
      return argv.join(' ') === 'opencode --version --standalone'
        ? { status: 1, stdout: '' }
        : baseExec(argv);
    };

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-version-unexpected' });
    expect(spawnCalls).toEqual([]);
    expect(
      capturedHome,
      'the version check should have run with a HOME already in place',
    ).toBeTruthy();
    expect(existsSync(capturedHome as string)).toBe(false);
  });

  it('an attempt that throws before completing still removes the HOME directory it already created', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) =>
      startFixtureChild([], { exitCode: 0 }, options),
    );
    const baseExec = ports.exec;
    let capturedHome: string | undefined;
    ports.exec = (argv: string[], options?: SpawnOptions) => {
      const home = options?.env?.HOME;
      if (typeof home === 'string' && !capturedHome) capturedHome = home;
      return baseExec(argv);
    };

    // `buildOpencodeArgv` throws synchronously on an invalid model, as the
    // last step before `ports.spawn` is ever called — a real, pre-existing
    // throw path, never a hold `runOpencodeExec` turns into `{ ok: false }`.
    await expect(
      runOpencodeExec({
        ...baseOptions(fixture, ports),
        config: { opencodeModel: '', maxTurns: 10, maxBudgetUsd: null },
      }),
    ).rejects.toThrow('invalid-opencode-model');

    expect(capturedHome, 'before-start should have run with a HOME already in place').toBeTruthy();
    expect(existsSync(capturedHome as string)).toBe(false);
  });
});

// security blocker (second-load-record) — the post-session
// comparison only ever reads `kind === 'call'` records; a second `kind ===
// 'load'` record written to the attestation file AFTER acceptance is never
// re-checked, so a late/duplicate plugin load is invisible to the terminal
// verdict.
describe('RP-680 — a second load record appearing after acceptance holds the attempt after the session', () => {
  it('one accepted load record, a second one appended 50ms into the session, a clean exit — still holds', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      writeFileSync(
        path.join(fixture.attemptDir, 'opencode-guard.jsonl'),
        `${JSON.stringify(loadRecordFor(fixture))}\n`,
        'utf8',
      );
      setTimeout(() => {
        appendFileSync(
          path.join(fixture.attemptDir, 'opencode-guard.jsonl'),
          `${JSON.stringify(loadRecordFor(fixture, { pid: 999999 }))}\n`,
        );
      }, 80);
      const script =
        'setTimeout(() => { process.stdout.write(' +
        JSON.stringify(`${stepFinish()}\n`) +
        '); process.exit(0); }, 250);';
      const child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      acceptanceTimeoutMs: 2000,
      sessionTimeoutMs: 3000,
    });

    expect(result.ok).toBe(false);
  }, 8000);
});

// Keep a reference so an unused-import lint rule never flags a fixture
// helper that a future edit might trim from the active test list.
void readFileSync;
