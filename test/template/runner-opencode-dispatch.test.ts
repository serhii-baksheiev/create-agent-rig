import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-680 — `runner/opencode-dispatch.mjs`'s pure/injectable core (Decision 8,
 * `docs/decisions/runner-layer.md`). This module does not exist yet; every
 * test here imports it fresh, inside the test body, so one missing-module
 * failure never hides the others.
 *
 * Pinned surface this file requires:
 *
 *   buildOpencodeArgv(config) -> string[]
 *     (throws 'invalid-opencode-model' when config.opencodeModel is not a
 *     non-empty string)
 *
 *   OPENCODE_SESSION_ENV_NAMES: readonly string[]
 *     (the exactly-twelve closed set buildOpencodeSessionEnv below produces)
 *
 *   buildOpencodeSessionEnv({ attemptDir: string, source?: NodeJS.ProcessEnv })
 *     -> Record<string, string>
 *
 *   readCheckoutGitIdentity({ git: (args: string[]) => { status: number,
 *     stdout: string } }) -> { ok: true, name: string, email: string }
 *     | { ok: false, reason: string }
 *
 *   writeAttemptGitConfig({ path: string, name: string, email: string,
 *     execFile: (cmd: string, args: string[]) => unknown }) -> void
 *     (throws BEFORE calling execFile when name/email carries a control
 *     character or a line break)
 *
 *   acceptLoadRecord({ records: unknown[], expectedPluginFile: string,
 *     expectedDigest: string, expectedCwd: string }) ->
 *     { accepted: true } | { accepted: false, reason: string }
 *
 *   shouldEndSessionForMissingAcceptance({ firstLineArrived: boolean,
 *     acceptanceWritten: boolean, waitedMs: number, timeoutMs: number })
 *     -> boolean
 *
 *   OPENCODE_CLOSED_TOOLS: readonly string[]  (exactly five: read, shell,
 *     write, edit, subagent)
 *
 *   missingCallRecords({ streamToolCallIds: string[], callRecords: unknown[] })
 *     -> string[]  (ids present in the stream with no matching call record;
 *     a call record with no stream entry — a subagent call — is never
 *     reported)
 *
 *   disallowedToolCalls({ callRecords: unknown[], closedTools?: string[] })
 *     -> unknown[]  (call records naming a tool outside the closed list)
 *
 *   guardedPathsChanged(before: Record<string,string>, after: Record<string,string>)
 *     -> { changed: boolean, paths: string[] }
 *     (sha256-keyed path -> hash snapshots; any added, removed, or
 *     differently-hashed path is reported)
 *
 *   usageOfOpencode(events: unknown[]) -> { source: 'steps' | 'none', ... }
 *   exceedsOpencodeCeiling(usage, config) -> { exceeded: boolean, reason: string | null }
 *
 *   buildOpencodePrompt(item: string, branch: string) -> string
 *     (RP-683: `buildPrompt(item, branch)` — imported from
 *     `claude-dispatch.mjs`, never re-declared — followed by a sentence
 *     naming every `OPENCODE_CLOSED_TOOLS` entry and saying a call to any
 *     other tool ends the attempt)
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const dispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'opencode-dispatch.mjs')).href;
const load = () => import(dispatchModuleUrl);
// RP-683: the independent oracle for "the Claude-harness prompt is
// unchanged" — the same `buildPrompt` `claude-dispatch.mjs` already exports,
// imported from ITS OWN module rather than re-declared here.
const claudeDispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'claude-dispatch.mjs')).href;
const loadClaudeDispatch = () => import(claudeDispatchModuleUrl);

const tempRoots: string[] = [];
afterEach(async () => {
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

describe('RP-680 — buildOpencodeArgv carries exactly the measured, prompt-less command line', () => {
  it('argv is run --standalone --format json --model <opencodeModel>, with no --auto, --server, --continue or --session flag', async () => {
    const { buildOpencodeArgv } = await load();

    const argv = buildOpencodeArgv({ opencodeModel: 'opencode/deepseek-v4.1-flash-free' });

    expect(argv).toEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--model',
      'opencode/deepseek-v4.1-flash-free',
    ]);
    const joined = argv.join(' ');
    expect(joined).not.toMatch(/--auto|--server|--continue|--session/);
  });

  it('refuses a missing or empty opencodeModel before ever building argv', async () => {
    const { buildOpencodeArgv } = await load();

    expect(() => buildOpencodeArgv({})).toThrow('invalid-opencode-model');
    expect(() => buildOpencodeArgv({ opencodeModel: '' })).toThrow('invalid-opencode-model');
    expect(() => buildOpencodeArgv({ opencodeModel: 42 })).toThrow('invalid-opencode-model');
  });
});

describe('RP-680/RP-689 — buildOpencodeSessionEnv produces exactly the closed twelve-name session environment', () => {
  it('the result has exactly PATH, TMPDIR, LANG, USER, HOME, the four XDG_*_HOME names, RIG_RUN_DIR, RIG_OPENCODE_ATTEMPT_DIR and GIT_CONFIG_GLOBAL, and no other name', async () => {
    const { buildOpencodeSessionEnv, OPENCODE_SESSION_ENV_NAMES } = await load();
    const attemptDir = await tempDir('rig-opencode-env-');

    const env = buildOpencodeSessionEnv({
      attemptDir,
      source: { PATH: '/usr/bin', TMPDIR: '/tmp', LANG: 'en_US.UTF-8', USER: 'operator' },
    });

    expect(Object.keys(env).sort()).toEqual([...OPENCODE_SESSION_ENV_NAMES].sort());
    expect(OPENCODE_SESSION_ENV_NAMES.sort()).toEqual(
      [
        'GIT_CONFIG_GLOBAL',
        'HOME',
        'LANG',
        'PATH',
        'RIG_OPENCODE_ATTEMPT_DIR',
        'RIG_RUN_DIR',
        'TMPDIR',
        'USER',
        'XDG_CACHE_HOME',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_STATE_HOME',
      ].sort(),
    );
  });

  it('HOME and every XDG_*_HOME directory are attempt-owned paths under attemptDir, never the ambient HOME', async () => {
    const { buildOpencodeSessionEnv } = await load();
    const attemptDir = await tempDir('rig-opencode-env-');

    const env = buildOpencodeSessionEnv({
      attemptDir,
      source: {
        PATH: '/usr/bin',
        HOME: '/Users/operator',
        TMPDIR: '/tmp',
        LANG: 'C',
        USER: 'operator',
      },
    });

    expect(env.HOME).not.toBe('/Users/operator');
    for (const name of [
      'HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ]) {
      expect(env[name].startsWith(attemptDir)).toBe(true);
    }
    // Five distinct directories — none of the five collapses onto another.
    const dirs = [
      'HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ].map((name) => env[name]);
    expect(new Set(dirs).size).toBe(5);
  });

  it('RIG_RUN_DIR and RIG_OPENCODE_ATTEMPT_DIR are both the attempt directory, and GIT_CONFIG_GLOBAL names an attempt-owned file', async () => {
    const { buildOpencodeSessionEnv } = await load();
    const attemptDir = await tempDir('rig-opencode-env-');

    const env = buildOpencodeSessionEnv({
      attemptDir,
      source: { PATH: '/usr/bin', TMPDIR: '/tmp', LANG: 'C', USER: 'operator' },
    });

    expect(env.RIG_RUN_DIR).toBe(attemptDir);
    expect(env.RIG_OPENCODE_ATTEMPT_DIR).toBe(attemptDir);
    expect(env.GIT_CONFIG_GLOBAL.startsWith(attemptDir)).toBe(true);
    expect(env.GIT_CONFIG_GLOBAL).not.toBe(env.HOME);
  });

  it('RIG_OPENCODE_ATTEMPT_DIR is set to the attempt directory whatever the ambient value is', async () => {
    const { buildOpencodeSessionEnv } = await load();
    const attemptDir = await tempDir('rig-opencode-env-');

    const env = buildOpencodeSessionEnv({
      attemptDir,
      source: {
        PATH: '/usr/bin',
        TMPDIR: '/tmp',
        LANG: 'C',
        USER: 'operator',
        RIG_OPENCODE_ATTEMPT_DIR: '/some/other/stale/attempt',
        RIG_RUN_DIR: '/some/other/stale/rundir',
      },
    });

    expect(env.RIG_OPENCODE_ATTEMPT_DIR).toBe(attemptDir);
    expect(env.RIG_RUN_DIR).toBe(attemptDir);
  });

  it('an ambient variable of the parent does not reach the session, including one beginning OPENCODE_', async () => {
    const { buildOpencodeSessionEnv } = await load();
    const attemptDir = await tempDir('rig-opencode-env-');

    const env = buildOpencodeSessionEnv({
      attemptDir,
      source: {
        PATH: '/usr/bin',
        TMPDIR: '/tmp',
        LANG: 'C',
        USER: 'operator',
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
        RIG_FOREIGN_SENTINEL: 'leak',
      },
    });

    expect(Object.keys(env)).not.toContain('OPENCODE_DISABLE_CLAUDE_CODE_PROMPT');
    expect(Object.keys(env)).not.toContain('RIG_FOREIGN_SENTINEL');
    expect(JSON.stringify(env)).not.toContain('leak');
  });

  it('no provider credential reaches the session through this environment', async () => {
    const { buildOpencodeSessionEnv } = await load();
    const attemptDir = await tempDir('rig-opencode-env-');
    // Assembled at runtime, never written out literally (autonomy.md, "Never").
    const credentialShape = ['sk', 'test', 'should', 'not', 'leak'].join('-');

    const env = buildOpencodeSessionEnv({
      attemptDir,
      source: {
        PATH: '/usr/bin',
        TMPDIR: '/tmp',
        LANG: 'C',
        USER: 'operator',
        ANTHROPIC_API_KEY: credentialShape,
      },
    });

    expect(JSON.stringify(env)).not.toContain(credentialShape);
  });
});

describe('RP-680 — readCheckoutGitIdentity holds when either identity value is empty', () => {
  it('an empty user.name or user.email, read in the dispatcher own environment, holds with a named reason; both present passes', async () => {
    const { readCheckoutGitIdentity } = await load();

    const gitFor = (name: string, email: string) => (args: string[]) => {
      if (args[0] === 'config' && args[1] === 'user.name')
        return { status: name ? 0 : 1, stdout: name };
      if (args[0] === 'config' && args[1] === 'user.email')
        return { status: email ? 0 : 1, stdout: email };
      throw new Error(`unexpected git invocation: ${args.join(' ')}`);
    };

    const noName = readCheckoutGitIdentity({ git: gitFor('', 'a@example.invalid') });
    expect(noName.ok).toBe(false);
    expect(typeof noName.reason).toBe('string');

    const noEmail = readCheckoutGitIdentity({ git: gitFor('Operator', '') });
    expect(noEmail.ok).toBe(false);
    expect(typeof noEmail.reason).toBe('string');

    const both = readCheckoutGitIdentity({ git: gitFor('Operator', 'a@example.invalid') });
    expect(both).toEqual({ ok: true, name: 'Operator', email: 'a@example.invalid' });
  });
});

describe('RP-680 — writeAttemptGitConfig refuses a control character or line break before writing anything', () => {
  it('a control byte or newline in name or email throws before execFile is ever called; a clean pair calls execFile exactly twice', async () => {
    const { writeAttemptGitConfig } = await load();
    const calls: string[][] = [];
    const execFile = (_cmd: string, args: string[]) => {
      calls.push(args);
      return { status: 0, stdout: '' };
    };

    expect(() =>
      writeAttemptGitConfig({
        path: '/fake/gitconfig',
        name: 'Operator\u0000',
        email: 'a@example.invalid',
        execFile,
      }),
    ).toThrow();
    expect(calls).toEqual([]);

    expect(() =>
      writeAttemptGitConfig({
        path: '/fake/gitconfig',
        name: 'Operator',
        email: 'a@example.invalid\nX-Injected-Header: 1',
        execFile,
      }),
    ).toThrow();
    expect(calls).toEqual([]);

    writeAttemptGitConfig({
      path: '/fake/gitconfig',
      name: 'Operator',
      email: 'a@example.invalid',
      execFile,
    });
    expect(calls.length).toBe(2);
  });

  it('writing through the real git binary leaves the file holding exactly user.name and user.email', async () => {
    const { writeAttemptGitConfig } = await load();
    const dir = await tempDir('rig-opencode-gitcfg-');
    const configPath = path.join(dir, 'opencode-git-config');

    writeAttemptGitConfig({
      path: configPath,
      name: 'Operator',
      email: 'operator@example.invalid',
      execFile: (cmd: string, args: string[]) => execFileSync(cmd, args, { env: gitEnv() }),
    });

    const listed = execFileSync('git', ['config', '--file', configPath, '--list'], {
      env: gitEnv(),
      encoding: 'utf8',
    });
    const keys = listed
      .trim()
      .split('\n')
      .map((line) => line.split('=')[0]);
    expect(keys.sort()).toEqual(['user.email', 'user.name']);
  });
});

describe('RP-680 — writeAttemptGitConfig refuses a pre-existing attempt git config, never overwriting or following it', () => {
  it('a pre-existing regular file at path is refused, with its content left exactly as it was, through the real git binary', async () => {
    const { writeAttemptGitConfig } = await load();
    const dir = await tempDir('rig-opencode-gitcfg-exists-');
    const configPath = path.join(dir, 'opencode-git-config');
    const before = '[user]\n\tname = Attacker\n\temail = attacker@example.invalid\n';
    await writeFile(configPath, before, 'utf8');

    const result = writeAttemptGitConfig({
      path: configPath,
      name: 'Operator',
      email: 'operator@example.invalid',
      execFile: (cmd: string, args: string[]) => execFileSync(cmd, args, { env: gitEnv() }),
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-git-config-exists' });
    expect(await readFile(configPath, 'utf8')).toBe(before);
  });

  it('a pre-existing directory at path is refused the same way, and the stub execFile is never called', async () => {
    const { writeAttemptGitConfig } = await load();
    const dir = await tempDir('rig-opencode-gitcfg-exists-');
    const configPath = path.join(dir, 'opencode-git-config');
    await mkdir(configPath);
    const modeBefore = (await stat(configPath)).mode;
    const calls: string[][] = [];
    const execFile = (_cmd: string, args: string[]) => {
      calls.push(args);
      return { status: 0, stdout: '' };
    };

    const result = writeAttemptGitConfig({
      path: configPath,
      name: 'Operator',
      email: 'operator@example.invalid',
      execFile,
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-git-config-exists' });
    expect(calls).toEqual([]);
    expect((await stat(configPath)).mode).toBe(modeBefore);
  });

  it('a pre-existing symlink at path is refused, and its target is never followed or written, through the real git binary', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const { writeAttemptGitConfig } = await load();
    const dir = await tempDir('rig-opencode-gitcfg-exists-');
    const decoy = path.join(dir, 'decoy-target');
    const before = '[user]\n\tname = Decoy\n\temail = decoy@example.invalid\n';
    await writeFile(decoy, before, 'utf8');
    const configPath = path.join(dir, 'opencode-git-config');
    await symlink(decoy, configPath);

    const result = writeAttemptGitConfig({
      path: configPath,
      name: 'Operator',
      email: 'operator@example.invalid',
      execFile: (cmd: string, args: string[]) => execFileSync(cmd, args, { env: gitEnv() }),
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-git-config-exists' });
    expect(await readFile(decoy, 'utf8')).toBe(before);
  });

  it('control: an attempt directory without a pre-existing config gets the file written and returns ok: true', async () => {
    const { writeAttemptGitConfig } = await load();
    const dir = await tempDir('rig-opencode-gitcfg-fresh-');
    const configPath = path.join(dir, 'opencode-git-config');
    const calls: string[][] = [];
    const execFile = (_cmd: string, args: string[]) => {
      calls.push(args);
      return { status: 0, stdout: '' };
    };

    const result = writeAttemptGitConfig({
      path: configPath,
      name: 'Operator',
      email: 'operator@example.invalid',
      execFile,
    });

    expect(result).toEqual({ ok: true });
    expect(calls.length).toBe(2);
  });
});

const loadRecord = (overrides: Record<string, unknown> = {}) => ({
  kind: 'load',
  pluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
  digest: 'a'.repeat(64),
  cwd: '/worktree',
  pid: 4242,
  ...overrides,
});

describe('RP-680 — acceptLoadRecord accepts exactly one load record from the checkout plugin, matching digest and worktree cwd', () => {
  it('a single matching record is accepted', async () => {
    const { acceptLoadRecord } = await load();

    const result = acceptLoadRecord({
      records: [loadRecord()],
      expectedPluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
      expectedDigest: 'a'.repeat(64),
      expectedCwd: '/worktree',
    });

    expect(result).toEqual({ accepted: true });
  });

  it('zero load records is refused, never silently accepted', async () => {
    const { acceptLoadRecord } = await load();

    const result = acceptLoadRecord({
      records: [],
      expectedPluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
      expectedDigest: 'a'.repeat(64),
      expectedCwd: '/worktree',
    });

    expect(result.accepted).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  it('more than one load record is refused, even when every one of them individually matches', async () => {
    const { acceptLoadRecord } = await load();

    const result = acceptLoadRecord({
      records: [loadRecord(), loadRecord()],
      expectedPluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
      expectedDigest: 'a'.repeat(64),
      expectedCwd: '/worktree',
    });

    expect(result.accepted).toBe(false);
  });

  it('a load record naming a different plugin file is refused, with everything else matching', async () => {
    const { acceptLoadRecord } = await load();

    const result = acceptLoadRecord({
      records: [loadRecord({ pluginFile: '/worktree/.opencode/plugins/rig-guard/index.js' })],
      expectedPluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
      expectedDigest: 'a'.repeat(64),
      expectedCwd: '/worktree',
    });

    expect(result.accepted).toBe(false);
  });

  it('a load record whose digest does not match the checkout file sha256 is refused, with everything else matching', async () => {
    const { acceptLoadRecord } = await load();

    const result = acceptLoadRecord({
      records: [loadRecord({ digest: 'b'.repeat(64) })],
      expectedPluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
      expectedDigest: 'a'.repeat(64),
      expectedCwd: '/worktree',
    });

    expect(result.accepted).toBe(false);
  });

  it('a load record whose cwd is not the worktree is refused, with everything else matching', async () => {
    const { acceptLoadRecord } = await load();

    const result = acceptLoadRecord({
      records: [loadRecord({ cwd: '/some/other/directory' })],
      expectedPluginFile: '/checkout/.opencode/plugins/rig-guard/index.js',
      expectedDigest: 'a'.repeat(64),
      expectedCwd: '/worktree',
    });

    expect(result.accepted).toBe(false);
  });
});

describe('RP-680 — shouldEndSessionForMissingAcceptance ends the session on an unaccepted first line or a bounded timeout', () => {
  it('the first stream line arriving with no accepted record ends the session even with time to spare', async () => {
    const { shouldEndSessionForMissingAcceptance } = await load();

    expect(
      shouldEndSessionForMissingAcceptance({
        firstLineArrived: true,
        acceptanceWritten: false,
        waitedMs: 10,
        timeoutMs: 5000,
      }),
    ).toBe(true);
  });

  it('no accepted record within the bounded wait ends the session, even with no stream line yet', async () => {
    const { shouldEndSessionForMissingAcceptance } = await load();

    expect(
      shouldEndSessionForMissingAcceptance({
        firstLineArrived: false,
        acceptanceWritten: false,
        waitedMs: 5000,
        timeoutMs: 5000,
      }),
    ).toBe(true);
  });

  it('an accepted record before the first line and within the wait never ends the session', async () => {
    const { shouldEndSessionForMissingAcceptance } = await load();

    expect(
      shouldEndSessionForMissingAcceptance({
        firstLineArrived: false,
        acceptanceWritten: true,
        waitedMs: 10,
        timeoutMs: 5000,
      }),
    ).toBe(false);
  });
});

describe('RP-680 — missingCallRecords reports a stream tool call with no attestation, and only that direction', () => {
  it('a tool_use id absent from the call records is reported; an extra call record (a subagent call) is never reported', async () => {
    const { missingCallRecords } = await load();

    const result = missingCallRecords({
      streamToolCallIds: ['call-1', 'call-2'],
      callRecords: [
        { kind: 'call', id: 'call-1', tool: 'read', session: 's1', verdict: 'allow', guards: [] },
        // call-3 has no entry in the stream at all — a subagent call, expected.
        {
          kind: 'call',
          id: 'call-3',
          tool: 'read',
          session: 's1-sub',
          verdict: 'allow',
          guards: [],
        },
      ],
    });

    expect(result).toEqual(['call-2']);
  });

  it('every stream call attested is an empty, not-missing, result', async () => {
    const { missingCallRecords } = await load();

    const result = missingCallRecords({
      streamToolCallIds: ['call-1'],
      callRecords: [
        { kind: 'call', id: 'call-1', tool: 'read', session: 's1', verdict: 'allow', guards: [] },
      ],
    });

    expect(result).toEqual([]);
  });
});

describe('RP-680 — disallowedToolCalls refuses a call record naming a tool outside the closed list', () => {
  it('a tool outside read, shell, write, edit, subagent is reported; every closed-list tool passes', async () => {
    const { disallowedToolCalls, OPENCODE_CLOSED_TOOLS } = await load();

    expect(OPENCODE_CLOSED_TOOLS).toEqual(['read', 'shell', 'write', 'edit', 'subagent']);

    const records = [
      { kind: 'call', id: 'c1', tool: 'read', session: 's1', verdict: 'allow', guards: [] },
      { kind: 'call', id: 'c2', tool: 'execute', session: 's1', verdict: 'allow', guards: [] },
    ];

    const result = disallowedToolCalls({ callRecords: records });
    expect(result.map((record: { id: string }) => record.id)).toEqual(['c2']);

    const allClosed = disallowedToolCalls({
      callRecords: OPENCODE_CLOSED_TOOLS.map((tool: string, index: number) => ({
        kind: 'call',
        id: `c${index}`,
        tool,
        session: 's1',
        verdict: 'allow',
        guards: [],
      })),
    });
    expect(allClosed).toEqual([]);
  });
});

describe('RP-680 — guardedPathsChanged detects a changed, added, or removed guarded path', () => {
  it('a differing hash for an existing path is reported', async () => {
    const { guardedPathsChanged } = await load();

    const result = guardedPathsChanged(
      { '.opencode/plugins/rig-guard/index.js': 'aaa' },
      { '.opencode/plugins/rig-guard/index.js': 'bbb' },
    );

    expect(result.changed).toBe(true);
    expect(result.paths).toContain('.opencode/plugins/rig-guard/index.js');
  });

  it('an added or removed guarded path is reported', async () => {
    const { guardedPathsChanged } = await load();

    const added = guardedPathsChanged({ a: '1' }, { a: '1', b: '2' });
    expect(added.changed).toBe(true);
    expect(added.paths).toContain('b');

    const removed = guardedPathsChanged({ a: '1', b: '2' }, { a: '1' });
    expect(removed.changed).toBe(true);
    expect(removed.paths).toContain('b');
  });

  it('an identical snapshot reports no change', async () => {
    const { guardedPathsChanged } = await load();

    const result = guardedPathsChanged({ a: '1', b: '2' }, { a: '1', b: '2' });

    expect(result).toEqual({ changed: false, paths: [] });
  });
});

const stepFinish = (overrides: Record<string, unknown> = {}) => ({
  type: 'step_finish',
  part: {
    tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 3 } },
    cost: 0.01,
  },
  ...overrides,
});

describe('RP-680 — usageOfOpencode sums every step_finish event, measured against the real probe shape', () => {
  it('sums tokens and cost across step_finish events and counts numTurns as the event count', async () => {
    const { usageOfOpencode } = await load();

    const events = [
      stepFinish(),
      { type: 'text', part: { text: 'hello' } },
      stepFinish({
        part: {
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0.02,
        },
      }),
    ];

    expect(usageOfOpencode(events)).toEqual({
      source: 'steps',
      input: 11,
      output: 6,
      reasoning: 1,
      cacheRead: 2,
      cacheCreation: 3,
      costUsd: 0.03,
      numTurns: 2,
    });
  });

  it('no step_finish event at all is source none, never a zero usage that looks measured', async () => {
    const { usageOfOpencode } = await load();

    const result = usageOfOpencode([{ type: 'text', part: { text: 'hi' } }]);

    expect(result.source).toBe('none');
    for (const field of [
      'input',
      'output',
      'reasoning',
      'cacheRead',
      'cacheCreation',
      'costUsd',
      'numTurns',
    ] as const) {
      expect(typeof (result as Record<string, unknown>)[field]).not.toBe('number');
    }
  });
});

describe('RP-680 — exceedsOpencodeCeiling never reads an unverifiable usage as within the ceiling', () => {
  it('source none is exceeded with usage-unknown', async () => {
    const { exceedsOpencodeCeiling } = await load();

    const result = exceedsOpencodeCeiling({ source: 'none' }, { maxTurns: 10, maxBudgetUsd: null });

    expect(result).toEqual({ exceeded: true, reason: 'usage-unknown' });
  });

  it('numTurns over maxTurns is exceeded', async () => {
    const { exceedsOpencodeCeiling } = await load();

    const result = exceedsOpencodeCeiling(
      { source: 'steps', numTurns: 11, costUsd: 0.1 },
      { maxTurns: 10, maxBudgetUsd: null },
    );

    expect(result.exceeded).toBe(true);
  });

  it('costUsd over a configured maxBudgetUsd is exceeded', async () => {
    const { exceedsOpencodeCeiling } = await load();

    const result = exceedsOpencodeCeiling(
      { source: 'steps', numTurns: 2, costUsd: 6 },
      { maxTurns: 10, maxBudgetUsd: 5 },
    );

    expect(result.exceeded).toBe(true);
  });

  it('within both ceilings is not exceeded', async () => {
    const { exceedsOpencodeCeiling } = await load();

    const result = exceedsOpencodeCeiling(
      { source: 'steps', numTurns: 2, costUsd: 0.1 },
      { maxTurns: 10, maxBudgetUsd: 5 },
    );

    expect(result).toEqual({ exceeded: false, reason: null });
  });
});

describe('RP-680 — ATTESTATION_FILE/ACCEPTANCE_FILE are one spelling, imported not re-declared', () => {
  it('opencode-dispatch.mjs and opencode-guard.mjs export the same two values', async () => {
    const { ATTESTATION_FILE, ACCEPTANCE_FILE } = await load();
    const guardModuleUrl = pathToFileURL(path.join(runnerDir, 'opencode-guard.mjs')).href;
    const guard = await import(guardModuleUrl);

    expect(ATTESTATION_FILE).toBe(guard.ATTESTATION_FILE);
    expect(ACCEPTANCE_FILE).toBe(guard.ACCEPTANCE_FILE);
  });

  it('opencode-dispatch.mjs imports the two constants from opencode-guard.mjs rather than declaring its own', async () => {
    const source = await readFile(path.join(runnerDir, 'opencode-dispatch.mjs'), 'utf8');

    expect(source).toMatch(
      /import\s*\{[^}]*ATTESTATION_FILE[^}]*\}\s*from\s*['"]\.\/opencode-guard\.mjs['"]/,
    );
    expect(source).not.toMatch(/export const ATTESTATION_FILE\s*=/);
    expect(source).not.toMatch(/export const ACCEPTANCE_FILE\s*=/);
  });
});

describe('RP-680 — sessionTimeoutMsFor counts its margin from dispatcher start, not from spawn', () => {
  it('elapsedMs and timeoutS each move the result 1:1, in opposite directions', async () => {
    const { sessionTimeoutMsFor } = await load();

    const zeroElapsed = sessionTimeoutMsFor({ timeoutS: 600, elapsedMs: 0 });
    const oneSecondElapsed = sessionTimeoutMsFor({ timeoutS: 600, elapsedMs: 1000 });
    expect(zeroElapsed - oneSecondElapsed).toBe(1000);

    const oneMoreTimeoutSecond = sessionTimeoutMsFor({ timeoutS: 601, elapsedMs: 0 });
    expect(oneMoreTimeoutSecond - zeroElapsed).toBe(1000);
  });
});

describe("RP-680 — OPENCODE_SHIPPED_FILES is exactly the runner layer's own .opencode/ entries in layers.json", () => {
  it('matches exactly, and the comparison is sensitive to an extra entry on either side', async () => {
    const { OPENCODE_SHIPPED_FILES } = await load();
    const layers = JSON.parse(await readFile(path.join(universal, 'layers.json'), 'utf8'));
    const runnerOpencodeFiles = (layers.runner ?? []).filter((entry: string) =>
      entry.startsWith('.opencode/'),
    );

    const setsEqual = (a: string[], b: string[]) => {
      const left = new Set(a);
      const right = new Set(b);
      return left.size === right.size && [...left].every((entry) => right.has(entry));
    };

    expect(setsEqual(OPENCODE_SHIPPED_FILES, runnerOpencodeFiles)).toBe(true);
    // Sensitivity in both directions, proved against copies — never the
    // real exported array or the real layers.json file.
    expect(setsEqual([...OPENCODE_SHIPPED_FILES, '.opencode/extra.js'], runnerOpencodeFiles)).toBe(
      false,
    );
    expect(setsEqual(OPENCODE_SHIPPED_FILES, [...runnerOpencodeFiles, '.opencode/extra.js'])).toBe(
      false,
    );
  });
});

describe('RP-680 — the stream byte caps are exported, at the new, widened values', () => {
  it('MAX_OPENCODE_STREAM_LINE_BYTES is 8 MiB and MAX_OPENCODE_STREAM_TOTAL_BYTES is 256 MiB', async () => {
    const dispatch = await load();

    expect(dispatch.MAX_OPENCODE_STREAM_LINE_BYTES).toBe(8 * 1024 * 1024);
    expect(dispatch.MAX_OPENCODE_STREAM_TOTAL_BYTES).toBe(256 * 1024 * 1024);
  });
});

describe('RP-683 — buildOpencodePrompt tells an OpenCode session exactly which tools exist', () => {
  // Measured in a real runner attempt (see this change's own task brief): a
  // session under harness: "opencode" not told which tools exist calls
  // `glob`/`skill`, which `rig-guard` refuses and which then holds the
  // attempt. Told which tools exist, the same model completes.
  it('starts with the unchanged buildPrompt text, then names every OPENCODE_CLOSED_TOOLS entry and says a call to any other tool ends the attempt', async () => {
    const { buildOpencodePrompt, OPENCODE_CLOSED_TOOLS } = await load();
    const { buildPrompt } = await loadClaudeDispatch();

    const item = 'do the opencode thing';
    const branch = 'runner/rp-683-example';
    const base = buildPrompt(item, branch);

    const prompt = buildOpencodePrompt(item, branch);

    expect(prompt.startsWith(base)).toBe(true);
    const appended = prompt.slice(base.length);
    for (const tool of OPENCODE_CLOSED_TOOLS) {
      expect(appended).toContain(tool);
    }
    expect(appended).toMatch(/a call to any other tool[^.]*ends? the attempt/i);
  });

  // Correspondence (`invariants.md`, "one mechanism, one implementation"):
  // the sentence is required to literally contain
  // `OPENCODE_CLOSED_TOOLS.join(', ')` — the production list's own joined
  // text, read from the module, never retyped. A hard-coded sentence
  // listing today's five names in this exact order and separator passes
  // this check only by coincidence; the moment `OPENCODE_CLOSED_TOOLS`
  // gains, loses, or reorders an entry, `.join(', ')` produces a different
  // string that a hard-coded sentence cannot contain. Confirmed directly:
  // with `current = ['read','shell','write','edit','subagent']` and
  // `mutated = [...current, 'glob']`, the plausible hard-coded sentence
  // `'Only read, shell, write, edit, subagent tool calls are available; a
  // call to any other tool ends the attempt.'` contains `current.join(', ')`
  // but not `mutated.join(', ')` — so this assertion goes red the moment the
  // list changes, without needing a second, mutated copy of the module here.
  it("the tool-name sentence is built from OPENCODE_CLOSED_TOOLS.join(', '), not a retyped list", async () => {
    const { buildOpencodePrompt, OPENCODE_CLOSED_TOOLS } = await load();

    const prompt = buildOpencodePrompt('do the opencode thing', 'runner/rp-683-example');

    expect(prompt).toContain(OPENCODE_CLOSED_TOOLS.join(', '));
  });
});

describe('buildOpencodePrompt carries blockers through to buildPrompt unchanged', () => {
  it('with blockers: starts with buildPrompt(item, branch, blockers), then the unchanged tool-list suffix', async () => {
    const { buildOpencodePrompt } = await load();
    const { buildPrompt } = await loadClaudeDispatch();

    const item = 'do the opencode thing';
    const branch = 'runner/rp-620-fix-example';
    const blockers = [{ role: 'code-reviewer', rule: 'secrets', note: 'possible leak' }];
    const base = buildPrompt(item, branch, blockers);

    const prompt = buildOpencodePrompt(item, branch, blockers);

    expect(prompt.startsWith(base)).toBe(true);
    expect(prompt).toContain('code-reviewer');
    expect(prompt).toContain('possible leak');
    const appended = prompt.slice(base.length);
    expect(appended).toMatch(/a call to any other tool[^.]*ends? the attempt/i);
  });

  it("with no third argument, buildOpencodePrompt is unchanged from today's", async () => {
    const { buildOpencodePrompt } = await load();
    const { buildPrompt } = await loadClaudeDispatch();

    const item = 'do the opencode thing';
    const branch = 'runner/rp-683-example';

    expect(buildOpencodePrompt(item, branch)).toBe(
      `${buildPrompt(item, branch)}\n\nOnly these tools exist in this session: read, shell, write, edit, subagent. A call to any other tool ends the attempt: there is no glob, grep, list, skill, task or todo tool, so find and list files with shell.`,
    );
  });
});

// The claude-harness runner-prompt.txt byte-equality check (RP-683's second
// requirement) is an e2e-level test, through the real `runner.mjs` CLI:
// `test/template/runner-opencode-runner.test.ts` › "RP-683 — the
// Claude-harness prompt in runner-prompt.txt stays exactly buildPrompt(item,
// branch)" — `buildPrompt` alone has no call site to regress here.

// Keep a reference to writeFile so the import is not flagged unused if a
// future edit trims a fixture that used it directly.
void writeFile;
