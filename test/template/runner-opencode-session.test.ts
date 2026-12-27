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
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitStubAvailable, modeBitsExist, skipUnless } from '../helpers/env.js';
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
      if (joined === 'opencode --version --standalone')
        return { status: 0, stdout: 'opencode v2.5.1\n' };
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
  it('spawns in the worktree with the closed session-env names, RIG_RUN_DIR and RIG_OPENCODE_ATTEMPT_DIR outside the worktree, and owned HOME/XDG dirs', async () => {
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
    expect(options.env.RIG_OPENCODE_ATTEMPT_DIR).toBe(fixture.attemptDir);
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
    ports.checkoutSnapshot = ((): Record<string, string> => {
      calls += 1;
      return calls === 1
        ? { '.claude/hooks/guard-bash.mjs': 'aaa' }
        : { '.claude/hooks/guard-bash.mjs': 'changed' };
    }) as typeof ports.checkoutSnapshot;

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
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 400,
    });
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: 'opencode-session-timeout' });
    expect(elapsedMs).toBeGreaterThanOrEqual(400);
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });

  it('deadlineMs sets the session timer to the remaining budget, overriding a much larger sessionTimeoutMs', async () => {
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
      sessionTimeoutMs: 60_000,
      deadlineMs: Date.now() + 1500,
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-session-timeout' });
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  }, 5000);
});

describe('RP-689 — the acceptance poll stops as soon as the child has exited, instead of waiting out acceptanceTimeoutMs', () => {
  it('a child that exits immediately with no stdout output at all ends the wait promptly, well under a generous acceptanceTimeoutMs', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      // No attestation written, no stdout line at all — `firstLineArrived`
      // never becomes true, so only the child's own exit (never a stdout
      // line) can end this wait early.
      child = startFixtureChild([], { exitCode: 0 }, options);
      return child;
    });
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      // A deliberately large, generous window: the assertion below checks
      // the call returns in a small fraction of it, never a tight sleep
      // racing the implementation's own poll interval.
      acceptanceTimeoutMs: 5000,
      sessionTimeoutMs: 8000,
    });
    const elapsedMs = Date.now() - started;

    expect(result.ok).toBe(false);
    // 3500ms of a 5000ms window: slower than the original 1500ms margin, so
    // a loaded CI machine still passes without hiding a real regression.
    expect(elapsedMs).toBeLessThan(3500);
  }, 10_000);
});

describe('RP-680 — a session that keeps working well past acceptance before exiting cleanly still succeeds', () => {
  it('a child alive ~600ms after acceptance, then exiting 0 with a clean stream, is reported ok: true', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const script =
      'setTimeout(() => { process.stdout.write(' +
      JSON.stringify(`${stepFinish()}\n`) +
      '); process.exit(0); }, 600);';
    const ports = basePorts(fixture, (_argv, options) => {
      // Written synchronously the moment the child is spawned, so the
      // dispatcher's acceptance poll (10ms) accepts almost immediately —
      // the 600ms of continued work below happens entirely AFTER
      // acceptance, which is exactly the window Decision 8 says the session
      // is trusted to keep running in.
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 5000,
    });

    expect(result).toEqual({ ok: true, reason: null });
  }, 8000);
});

describe('RP-680/RP-689 — before-start exec calls carry the session env (minus RIG_RUN_DIR and RIG_OPENCODE_ATTEMPT_DIR) and worktree cwd, after the attempt dirs exist', () => {
  it('each of the four opencode exec calls receives { cwd: worktree, env: <closed session env, minus RIG_RUN_DIR and RIG_OPENCODE_ATTEMPT_DIR> }; the spawned run keeps both', async () => {
    const { runOpencodeExec, OPENCODE_SESSION_ENV_NAMES } = await load();
    const fixture = await buildFixture();
    const execCalls: Array<{ argv: string[]; options: unknown; homeExistedAtCallTime: boolean }> =
      [];
    let spawnEnv: Record<string, string> | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      spawnEnv = (options as { env?: Record<string, string> } | undefined)?.env;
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
    const beforeStartNames = OPENCODE_SESSION_ENV_NAMES.filter(
      (name: string) => name !== 'RIG_RUN_DIR' && name !== 'RIG_OPENCODE_ATTEMPT_DIR',
    );
    for (const call of execCalls) {
      const options = call.options as { cwd?: string; env?: Record<string, string> } | undefined;
      expect(options?.cwd, JSON.stringify(call.argv)).toBe(fixture.worktree);
      expect(options?.env?.RIG_RUN_DIR, JSON.stringify(call.argv)).toBeUndefined();
      expect(options?.env?.RIG_OPENCODE_ATTEMPT_DIR, JSON.stringify(call.argv)).toBeUndefined();
      expect(Object.keys(options?.env ?? {}).sort(), JSON.stringify(call.argv)).toEqual(
        [...beforeStartNames].sort(),
      );
      expect(call.homeExistedAtCallTime, JSON.stringify(call.argv)).toBe(true);
    }
    expect(spawnEnv?.RIG_RUN_DIR, 'the spawned run must still carry RIG_RUN_DIR').toBe(
      fixture.attemptDir,
    );
    expect(
      spawnEnv?.RIG_OPENCODE_ATTEMPT_DIR,
      'the spawned run must still carry RIG_OPENCODE_ATTEMPT_DIR',
    ).toBe(fixture.attemptDir);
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

describe('RP-683 — an opencodeKey reaches every before-start exec call and the spawned run as OPENCODE_API_KEY; nothing does without one', () => {
  // Assembled at runtime, never a literal name/value pair, per this
  // repository's own credential scanner.
  const keyValue = ['fixture', 'opencode', 'key', 'value'].join('-');

  // RP-683 review: `--version` is a before-start capability probe, never a
  // call that needs an identity — narrowed from the prior assertion (every
  // before-start call, with no exception) to this one: the three before-start
  // calls that answer from the configured account (`auth list`, `models`,
  // `debug config`) and the spawned run still carry OPENCODE_API_KEY; the
  // `--version` call never does.
  it('the three identity-bearing before-start exec calls and the spawned run carry OPENCODE_API_KEY when opencodeKey is configured; --version never does', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const execCalls: Array<{ argv: string[]; env?: Record<string, string> }> = [];
    let spawnEnv: Record<string, string> | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      spawnEnv = (options as { env?: Record<string, string> } | undefined)?.env;
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });
    const innerExec = ports.exec;
    ports.exec = (argv: string[], options?: { env?: Record<string, string> }) => {
      execCalls.push({ argv, env: options?.env });
      return innerExec(argv);
    };

    const result = await runOpencodeExec({ ...baseOptions(fixture, ports), opencodeKey: keyValue });

    expect(result.ok).toBe(true);
    // The exact set of before-start argv, in order — a literal expected
    // list, never production's own `argv.includes('--version')` predicate
    // (`invariants.md`'s independent-oracle invariant: a test that asks
    // production's own logic which calls are which cannot catch production
    // routing an extra or a missing call through the very same predicate).
    expect(execCalls.map((call) => call.argv)).toEqual([
      ['opencode', '--version', '--standalone'],
      ['opencode', 'auth', 'list', '--standalone'],
      ['opencode', 'models', '--standalone'],
      ['opencode', 'debug', 'config', '--standalone'],
    ]);
    expect(execCalls[0]?.env?.OPENCODE_API_KEY, '--version').toBeUndefined();
    expect(execCalls[1]?.env?.OPENCODE_API_KEY, 'auth list').toBe(keyValue);
    expect(execCalls[2]?.env?.OPENCODE_API_KEY, 'models').toBe(keyValue);
    expect(execCalls[3]?.env?.OPENCODE_API_KEY, 'debug config').toBe(keyValue);
    expect(spawnEnv?.OPENCODE_API_KEY).toBe(keyValue);
  });

  it('REGRESSION CONTROL — no variable whose name starts OPENCODE_ reaches any child when opencodeKey is absent', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const execCalls: Array<{ argv: string[]; env?: Record<string, string> }> = [];
    let spawnEnv: Record<string, string> | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      spawnEnv = (options as { env?: Record<string, string> } | undefined)?.env;
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, options);
    });
    const innerExec = ports.exec;
    ports.exec = (argv: string[], options?: { env?: Record<string, string> }) => {
      execCalls.push({ argv, env: options?.env });
      return innerExec(argv);
    };

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(true);
    for (const env of [...execCalls.map((call) => call.env), spawnEnv]) {
      expect(Object.keys(env ?? {}).some((name) => name.startsWith('OPENCODE_'))).toBe(false);
    }
  });
});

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

describe('RP-680 — an unparseable attestation line holds the attempt rather than being silently skipped', () => {
  it('a load record on one line and an unparseable line on another, written before acceptance, holds with the unparseable reason', async () => {
    const { runOpencodeExec, ATTESTATION_FILE } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const ports = basePorts(fixture, (_argv, options) => {
      writeFileSync(
        path.join(fixture.attemptDir, ATTESTATION_FILE),
        `${JSON.stringify(loadRecordFor(fixture))}\nnot-json-at-all\n`,
        'utf8',
      );
      child = startFixtureChild([], { hang: true }, options);
      return child;
    });
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 2000,
    });
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: 'opencode-attestation-unparseable' });
    expect(elapsedMs).toBeLessThan(1000);
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  });

  it('an unparseable line appended 20ms into an otherwise clean, fully-accepted session holds after the session with the unparseable reason', async () => {
    const { runOpencodeExec, ATTESTATION_FILE } = await load();
    const fixture = await buildFixture();
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      setTimeout(() => {
        appendFileSync(path.join(fixture.attemptDir, ATTESTATION_FILE), 'not-json-at-all\n');
      }, 20);
      const script =
        'setTimeout(() => { process.stdout.write(' +
        JSON.stringify(`${stepFinish()}\n`) +
        '); process.exit(0); }, 100);';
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

    expect(result).toEqual({ ok: false, reason: 'opencode-attestation-unparseable' });
  }, 8000);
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

describe('RP-680 — a failed git-identity file write holds before any spawn', () => {
  it('GIT_CONFIG_GLOBAL already existing as a directory holds opencode-git-config-exists, and the child is never spawned', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    // GIT_CONFIG_GLOBAL is `join(attemptDir, 'opencode-git-config')` — a
    // plain file directly in attemptDir (buildOpencodeSessionEnv's own
    // path). Pre-creating it as a directory makes writeAttemptGitConfig's
    // own exclusive create fail EEXIST before git ever runs.
    await mkdir(path.join(fixture.attemptDir, 'opencode-git-config'));
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([stepFinish()], { exitCode: 0 }, args[1] as SpawnOptions);
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: false, reason: 'opencode-git-config-exists' });
    expect(spawnCalls).toEqual([]);
  });

  it('an exclusive create that succeeds, with the real git binary then failing to write it, holds opencode-git-config-write-failed before any spawn', async (ctx) => {
    skipUnless(ctx, gitStubAvailable().ok, gitStubAvailable().reason);
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const stubDir = await tempDir('rig-opencode-sess-git-stub-');
    const stubGit = path.join(stubDir, 'git');
    await writeFile(stubGit, '#!/bin/sh\nexit 1\n');
    await chmod(stubGit, 0o755);
    const originalPath = process.env.PATH;
    // Prepended ahead of the real git, for the duration of this test only —
    // `writeAttemptGitConfig`'s own `execFile` port runs the real binary by
    // name, with no injected path.
    process.env.PATH = `${stubDir}${path.delimiter}${originalPath ?? ''}`;
    const spawnCalls: unknown[] = [];
    try {
      const ports = basePorts(fixture, (...args) => {
        spawnCalls.push(args);
        return startFixtureChild([stepFinish()], { exitCode: 0 }, args[1] as SpawnOptions);
      });

      const result = await runOpencodeExec(baseOptions(fixture, ports));

      expect(result).toEqual({ ok: false, reason: 'opencode-git-config-write-failed' });
      expect(spawnCalls).toEqual([]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});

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

// The real client's own `read` of one large file produced a single stream
// line over the current 64 KiB per-line cap, holding a clean session —
// the cap widens to 8 MiB.
describe('RP-680 — a single large, complete stream line is accepted up to the widened per-line cap', () => {
  it('a single 200 KiB JSON stream line is accepted and the session still exits ok: true', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const bigLineSize = 200 * 1024;
    // `process.exit()` right after a write larger than one pipe buffer
    // truncates whatever is still queued, unflushed, in libuv — each write
    // below only fires the next once its own callback confirms it left the
    // process, so nothing here is cut short by an early exit.
    const script =
      `process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'x'.repeat(${bigLineSize}) } }) + '\\n', () => {` +
      `process.stdout.write(${JSON.stringify(stepFinish())} + '\\n', () => { process.exit(0); });` +
      '});';
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result).toEqual({ ok: true, reason: null });
  }, 8000);

  it('a single stream line just over 8 MiB still holds opencode-stream-line-too-long', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const overCapSize = 8 * 1024 * 1024 + 1024;
    const script = `process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'x'.repeat(${overCapSize}) } }) + '\\n');`;
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('opencode-stream-line-too-long');
    await waitExit(child!);
  }, 8000);
});

describe('RP-680 — an injected total stream byte cap ends an over-budget stream with a named reason', () => {
  it('many small lines exceeding a 10 KiB injected total cap hold as opencode-stream-too-large', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const script =
      'const lines = [];' +
      'for (let i = 0; i < 20; i += 1) lines.push(JSON.stringify({ type: "probe", filler: "x".repeat(1024) }));' +
      "process.stdout.write(lines.join('\\n') + '\\n');" +
      'setInterval(() => {}, 1000);';
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 5000,
      maxStreamTotalBytes: 10 * 1024,
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-stream-too-large' });
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  }, 8000);
});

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
  it('two clean attempts sharing the same attemptDir get independently-random HOME roots under the real tmp dir, mode 0700, each removed after its own success', async (ctx) => {
    skipUnless(ctx, modeBitsExist().ok, modeBitsExist().reason);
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
        'opencode-git-config',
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

describe('RP-689 — a checkout or worktree directory gone before isRealPathInside resolves it holds, rather than throwing', () => {
  it('a checkout directory removed before the call resolves with a named opencode- hold, never rejecting', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([]);
    });

    await removeFixture(fixture.checkoutDir);

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(typeof (result as { reason: unknown }).reason).toBe('string');
    const [reasonWord] = (result as { reason: string }).reason.split(': ');
    expect(reasonWord).toBe('opencode-session-home-check-failed');
    expect(spawnCalls).toEqual([]);
  });

  it('a worktree directory removed before the call resolves with a named opencode- hold, never rejecting', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([]);
    });

    await removeFixture(fixture.worktree);

    const result = await runOpencodeExec(baseOptions(fixture, ports));

    expect(result.ok).toBe(false);
    expect(typeof (result as { reason: unknown }).reason).toBe('string');
    const [reasonWord] = (result as { reason: string }).reason.split(': ');
    expect(reasonWord).toBe('opencode-session-home-check-failed');
    expect(spawnCalls).toEqual([]);
  });
});

describe('RP-680 — a second load record appearing after acceptance holds the attempt after the session', () => {
  it('one accepted load record, a second one appended 20ms into the session, a clean exit — still holds', async () => {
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
      }, 20);
      const script =
        'setTimeout(() => { process.stdout.write(' +
        JSON.stringify(`${stepFinish()}\n`) +
        '); process.exit(0); }, 100);';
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

    expect(result).toEqual({ ok: false, reason: 'opencode-load-record-count-invalid' });
  }, 8000);
});

describe('RP-680 — the acceptance file is written, with empty content, once the load record is accepted', () => {
  it('a child that refuses to proceed until the acceptance file exists with empty content still completes', async () => {
    const { runOpencodeExec, ACCEPTANCE_FILE } = await load();
    const fixture = await buildFixture();
    const acceptancePath = path.join(fixture.attemptDir, ACCEPTANCE_FILE);
    const script =
      '(async () => {' +
      "const fs = require('fs');" +
      `const p = ${JSON.stringify(acceptancePath)};` +
      'const deadline = Date.now() + 2000;' +
      'while (Date.now() < deadline) {' +
      "if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === '') {" +
      `process.stdout.write(${JSON.stringify(`${stepFinish()}\n`)});` +
      'process.exit(0);' +
      '}' +
      'await new Promise((r) => setTimeout(r, 10));' +
      '}' +
      'process.exit(1);' +
      '})();';
    const ports = basePorts(fixture, (_argv, options) => {
      fixture.writeAttestationSync([loadRecordFor(fixture)]);
      const child = spawn(process.execPath, ['-e', script], {
        ...(options as SpawnOptions),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    });

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      sessionTimeoutMs: 5000,
    });

    expect(result).toEqual({ ok: true, reason: null });
  }, 8000);
});

describe('RP-680 — the stream-event cap ends an over-long stream with a named reason', () => {
  it('a stream of just over 10,000 events holds as opencode-stream-events-exceeded', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    let child: ChildProcess | undefined;
    const script =
      'const lines = [];' +
      'for (let i = 0; i < 10005; i += 1) lines.push(JSON.stringify({ type: "probe", i }));' +
      "process.stdout.write(lines.join('\\n') + '\\n');" +
      'setInterval(() => {}, 1000);';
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
      sessionTimeoutMs: 5000,
    });
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: 'opencode-stream-events-exceeded' });
    expect(elapsedMs).toBeLessThan(4000);
    await waitExit(child!);
    expect(isAlive(child!.pid)).toBe(false);
  }, 8000);
});

describe('RP-680 — an attestation file over the size cap is read as unparseable, never loaded fully into memory', () => {
  it('an attestation file just over 10 MiB holds as opencode-attestation-unparseable, before any record is read', async () => {
    const { runOpencodeExec, ATTESTATION_FILE } = await load();
    const fixture = await buildFixture();
    // Every line here is individually valid, parseable JSON (never a `load`
    // record) — only its total SIZE is the violation. A test built from one
    // big unparseable blob instead would stay "unparseable" even with the
    // size cap itself disabled (one giant non-JSON line is still
    // unparseable on its own), which would never go red under that
    // mutation; this shape isolates the cap from the parse check next to
    // it.
    const noiseLine = '{"kind":"noise"}\n';
    const lineBytes = Buffer.byteLength(noiseLine);
    const cap = 10 * 1024 * 1024;
    const lineCount = Math.ceil((cap + 1) / lineBytes);
    const oversized = noiseLine.repeat(lineCount);
    const ports = basePorts(fixture, (_argv, options) => {
      writeFileSync(path.join(fixture.attemptDir, ATTESTATION_FILE), oversized, 'utf8');
      return startFixtureChild([], { hang: true }, options);
    });
    const started = Date.now();

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      acceptanceTimeoutMs: 5000,
      sessionTimeoutMs: 8000,
    });
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: 'opencode-attestation-unparseable' });
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe('RP-689 — a SIGTERM observed during one before-start step must stop the NEXT one, not only the final pre-spawn check', () => {
  it('a signal flipped from inside the first exec call never reaches a later before-start port, and spawn is never called', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([]);
    });

    const signal: { terminated: boolean; stop: (() => void) | null } = {
      terminated: false,
      stop: null,
    };
    const execCalls: string[] = [];
    const baseExec = ports.exec;
    // A SYNCHRONOUS port: it returns its ordinary ok result immediately, and
    // only SCHEDULES the flip for later, through setImmediate — the signal
    // is not actually true yet by the time this call returns.
    ports.exec = (argv: string[]) => {
      const joined = argv.join(' ');
      execCalls.push(joined);
      if (execCalls.length === 1) {
        setImmediate(() => {
          signal.terminated = true;
        });
      }
      return baseExec(argv);
    };

    const result = await runOpencodeExec({ ...baseOptions(fixture, ports), signal });

    expect(result.ok).toBe(false);
    // The one call that scheduled the flip is allowed to have already run —
    // nothing before it could have seen the signal. No OTHER before-start
    // port call (the second, third or fourth exec call, or either git call)
    // may ever follow it.
    expect(execCalls).toEqual(['opencode --version --standalone']);
    expect(spawnCalls).toEqual([]);
  });
});

// RP-689 — item-RP-689.md: "SIGTERM at entry ... is noticed only after
// opencode --version" (open as of 2026-12-26). `signal.terminated` is
// already true BEFORE `runOpencodeExec` is ever called — today nothing
// consults `signal` until a blocking before-start check has already run, so
// the real `opencode --version` call still fires once before the hold is
// ever reported, even though the final `reason` already happens to be
// `opencode-sigterm-before-run` by the time that one call's result comes
// back. The unit-level cases pinning this at `runOpencodeBeforeStartChecks`
// itself are in `runner-opencode-before-start.test.ts` › "RP-689 — a SIGTERM
// always outranks the before-start check it meets, whatever that check
// decides"; this is the one integration-level case added here, since it is
// the only observable way (through this exported entry point) to prove that
// NO exec call happens at all, not even the first one.
describe('RP-689 — a SIGTERM already set before runOpencodeExec is ever called', () => {
  it('never execs the real opencode binary even once, and never spawns a session', async () => {
    const { runOpencodeExec } = await load();
    const fixture = await buildFixture();
    const spawnCalls: unknown[] = [];
    const execCalls: string[] = [];
    const ports = basePorts(fixture, (...args) => {
      spawnCalls.push(args);
      return startFixtureChild([]);
    });
    const baseExec = ports.exec;
    ports.exec = (argv: string[]) => {
      execCalls.push(argv.join(' '));
      return baseExec(argv);
    };

    const result = await runOpencodeExec({
      ...baseOptions(fixture, ports),
      signal: { terminated: true, stop: null },
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm-before-run' });
    expect(execCalls).toEqual([]);
    expect(spawnCalls).toEqual([]);
  });
});

// Keep a reference so an unused-import lint rule never flags a fixture
// helper that a future edit might trim from the active test list.
void readFileSync;
