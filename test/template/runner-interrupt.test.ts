import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-619 G16 — the runner CLI owns its check-run process. An interrupt to
 * the runner must stop that owned tree, write an interrupted terminal, and
 * never select another eligible item. This uses a real copied rig, bare
 * origin, native attempt record, and fake `claude`; no model is invoked.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const unattendedFlagUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const dispatchUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'claude-dispatch.mjs'),
).href;
const runnerConfigUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'config.mjs'),
).href;
const run = promisify(execFile);
// Plan.md assigns stable line-order ids; the first runner-owned line is `1`.
const ITEM = '1';
const ITEM_TITLE = 'RP-619 interrupt';
const SECOND_ITEM_TITLE = 'RP-619 must not start';
const timeoutMs = 10_000;

type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Event = { kind: string; data?: Record<string, unknown> };

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async <T>(
  description: string,
  probe: () => Promise<T | null>,
  limitMs = timeoutMs,
): Promise<T> => {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null) return value;
    await delay(50);
  }
  throw new Error(`${description} did not happen within ${limitMs}ms`);
};

const fileText = async (file: string): Promise<string | null> => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const processAlive = (pid: number | null | undefined) => {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
};

const signalIfAlive = (pid: number | null | undefined, signal: NodeJS.Signals) => {
  if (processAlive(pid)) process.kill(pid!, signal);
};

const waitUntilDead = async (pid: number | null | undefined, limitMs = timeoutMs) => {
  await waitUntil(`process ${pid} exit`, async () => (processAlive(pid) ? null : true), limitMs);
};

const observeExit = (child: ChildProcess) => {
  let settled: Exit | null = null;
  const closed = new Promise<Exit>((resolve) => {
    child.once('close', (code, signal) => {
      settled = { code, signal };
      resolve(settled);
    });
  });
  return {
    wait: async (limitMs = timeoutMs) =>
      Promise.race([
        settled === null ? closed : Promise.resolve(settled),
        delay(limitMs).then(() => null),
      ]),
  };
};

const readAttempt = async (recordPath: string): Promise<Record<string, unknown> | null> => {
  const raw = await fileText(recordPath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const events = async (journal: string): Promise<Event[]> => {
  const raw = await fileText(journal);
  if (raw === null) return [];
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Event);
};

const clearUnattended = async (env: NodeJS.ProcessEnv) => {
  const module = (await import(unattendedFlagUrl)) as {
    clearUnattended: (candidateEnv?: NodeJS.ProcessEnv) => string[];
  };
  module.clearUnattended(env);
};

const makeFixture = async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-interrupt-'));
  const origin = path.join(root, 'origin.git');
  const runDir = path.join(root, '.claude', 'runs', 'interrupt');
  const bin = path.join(root, 'bin');
  const claudePidMarker = path.join(root, 'fake-claude.pid');
  const claudePromptMarker = path.join(root, 'fake-claude-prompt');
  const invocations = path.join(root, 'fake-claude-invocations');
  const attemptRecord = path.join(root, '.git', 'rig-runner', 'attempts', `${ITEM}.json`);

  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await writeFile(
    path.join(root, 'PLAN.md'),
    `## Agent queue\n- ${ITEM_TITLE} [runner-owned]\n- ${SECOND_ITEM_TITLE} [runner-owned]\n\n## Operator queue\n`,
    'utf8',
  );
  await writeFile(
    path.join(root, '.claude', 'runner.json'),
    `${JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1 })}\n`,
    'utf8',
  );
  await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
  await run('git', ['-C', root, 'config', 'user.name', 'Runner interrupt fixture'], {
    env: gitEnv(),
  });
  await run('git', ['-C', root, 'config', 'user.email', 'runner-interrupt@example.invalid'], {
    env: gitEnv(),
  });
  await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
  await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
  await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
  await mkdir(runDir, { recursive: true });
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'claude'),
    `#!${process.execPath}\nimport { appendFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(claudePidMarker)}, String(process.pid));\nconst promptIndex = process.argv.indexOf('-p');\nif (promptIndex >= 0) writeFileSync(${JSON.stringify(claudePromptMarker)}, process.argv[promptIndex + 1] ?? '');\nappendFileSync(${JSON.stringify(invocations)}, 'called\\n');\nprocess.stdout.write('${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: [] })}\\n');\nsetInterval(() => {}, 1_000);\n`,
    'utf8',
  );
  await chmod(path.join(bin, 'claude'), 0o755);

  return {
    root,
    runDir,
    claudePidMarker,
    claudePromptMarker,
    invocations,
    attemptRecord,
    env: {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
    },
  };
};

describe('RP-619 G16 — runner CLI interrupt', () => {
  it(
    'interrupts its owned check run, records one interrupted terminal, and never starts a second item',
    { timeout: 45_000 },
    async () => {
      const rig = await makeFixture();
      const gh = await stubCommand(
        'gh',
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
      );
      let runner: ChildProcess | undefined;
      let runnerExit: ReturnType<typeof observeExit> | undefined;
      const runnerStderr: string[] = [];
      let checkRunPid: number | undefined;
      let claudePid: number | undefined;
      let flagEnv: NodeJS.ProcessEnv | undefined;

      try {
        runner = spawn(process.execPath, ['.claude/scripts/runner/runner.mjs'], {
          cwd: rig.root,
          env: {
            ...rig.env,
            ...gh.env,
            PATH: `${path.join(rig.root, 'bin')}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        runnerExit = observeExit(runner);
        runner.stderr?.on('data', (chunk: Buffer) => runnerStderr.push(chunk.toString('utf8')));

        if (process.platform === 'win32') {
          const exit = await runnerExit.wait();
          expect(exit, 'the unsupported Windows CLI did not exit within its bound').not.toBeNull();
          expect(await fileText(rig.claudePidMarker)).toBeNull();
          expect(await readAttempt(rig.attemptRecord)).toBeNull();
          return;
        }

        let record: Record<string, unknown>;
        try {
          record = await waitUntil('native registered check-run attempt record', async () => {
            const candidate = await readAttempt(rig.attemptRecord);
            const registration = candidate?.registration as { checkRunPid?: unknown } | undefined;
            return typeof registration?.checkRunPid === 'number' ? candidate : null;
          });
        } catch (error) {
          const journalSummary = (await events(path.join(rig.runDir, 'events.jsonl'))).map(
            (event) => ({
              kind: event.kind,
              duplicateExitStatus: event.data?.duplicateExitStatus,
            }),
          );
          throw new Error(
            `${(error as Error).message}; native journal: ${JSON.stringify(journalSummary)}; ` +
              `runner stderr: ${runnerStderr.join('')}`,
            { cause: error },
          );
        }
        checkRunPid = (record.registration as { checkRunPid: number }).checkRunPid;
        const worktree = record.worktree;
        if (typeof worktree === 'string') {
          flagEnv = { ...rig.env, CLAUDE_PROJECT_DIR: worktree };
        }

        const token = record.token;
        expect(typeof token).toBe('string');
        const prompt = await waitUntil('captured native Claude prompt', async () =>
          fileText(rig.claudePromptMarker),
        );
        expect(prompt).toContain(ITEM_TITLE);
        expect(prompt).toContain(String(record.branch));
        expect(prompt).toMatch(/current.*branch|branch.*current/i);
        expect(prompt).toMatch(/\bcommit\b/i);
        expect(prompt).toMatch(/\bpush\b/i);
        expect(prompt).toMatch(/after.*check/i);
        expect(prompt).toMatch(/selected.*(?:Agent queue|PLAN)/i);
        expect(prompt).toMatch(/attempt branch/i);
        expect(prompt).toMatch(/preserve.*other/i);
        expect(prompt).toMatch(/main.*PLAN|main.*checkout/i);
        expect(prompt).toMatch(/do not.*(?:pull request|\bPR\b)/i);
        expect(prompt).toMatch(/do not.*\bmerge\b/i);
        expect(prompt).toMatch(/do not.*\bgate\b/i);
        expect(prompt).toMatch(/do not.*\bclaim\b/i);
        expect(prompt).toMatch(/do not.*\brelabel\b/i);
        expect(prompt).toMatch(/do not.*\bclose\b/i);
        const [{ buildClaudeArgv, argvDigest }, { loadRunnerConfig }] = await Promise.all([
          import(dispatchUrl) as Promise<{
            buildClaudeArgv: (
              config: Record<string, unknown>,
              input: { prompt: string; mcpConfigPath: string },
            ) => string[];
            argvDigest: (argv: string[]) => string;
          }>,
          import(runnerConfigUrl) as Promise<{
            loadRunnerConfig: (
              text: string,
            ) => { ok: true; config: Record<string, unknown> } | { ok: false };
          }>,
        ]);
        const loadedConfig = loadRunnerConfig(
          await readFile(path.join(rig.root, '.claude', 'runner.json'), 'utf8'),
        );
        expect(loadedConfig.ok).toBe(true);
        if (!loadedConfig.ok) throw new Error('fixture runner config was rejected');
        const expectedArgvDigest = argvDigest(
          buildClaudeArgv(loadedConfig.config, {
            prompt,
            mcpConfigPath: path.join(rig.runDir, 'attempts', token as string, 'empty-mcp.json'),
          }),
        );
        expect(record.effectStarted).toEqual(
          expect.objectContaining({
            token,
            harness: 'claude',
            permissionMode: 'acceptEdits',
            argvDigest: expectedArgvDigest,
            maxTurns: 1,
          }),
        );
        expect((record.effectStarted as { argvDigest: string }).argvDigest).toMatch(
          /^[0-9a-f]{64}$/,
        );

        const marker = await waitUntil('fake Claude pid marker', async () =>
          fileText(rig.claudePidMarker),
        );
        claudePid = Number(marker.trim());
        expect(claudePid).toEqual(expect.any(Number));
        expect(processAlive(checkRunPid)).toBe(true);
        expect(processAlive(claudePid)).toBe(true);

        process.kill(runner.pid!, 'SIGINT');
        expect(await runnerExit.wait(), 'runner did not exit after SIGINT').not.toBeNull();

        const terminal = await waitUntil('interrupted native attempt terminal', async () => {
          const recorded = await events(path.join(rig.runDir, 'events.jsonl'));
          return (
            recorded.find(
              (event) =>
                event.kind === 'attempt-terminal' &&
                event.data?.item === ITEM &&
                event.data?.outcome === 'interrupted' &&
                event.data?.stopClass === 'interrupted',
            ) ?? null
          );
        });
        expect(terminal).toMatchObject({
          kind: 'attempt-terminal',
          data: { item: ITEM, outcome: 'interrupted', stopClass: 'interrupted' },
        });

        expect(await fileText(rig.invocations)).toBe('called\n');
        const attemptDirectories = await readdir(path.join(rig.runDir, 'attempts'), {
          withFileTypes: true,
        });
        expect(attemptDirectories.filter((entry) => entry.isDirectory())).toHaveLength(1);
        await waitUntilDead(checkRunPid);
        await waitUntilDead(claudePid);
      } finally {
        // check-run owns the fake Claude process tree, so always ask its exact
        // registered PID to stop first. The marker PID is only an exact fallback.
        signalIfAlive(checkRunPid, 'SIGINT');
        if (checkRunPid) await waitUntilDead(checkRunPid, 5_000).catch(() => {});
        if (claudePid && processAlive(claudePid)) {
          await waitUntilDead(claudePid, 2_000).catch(() => {});
          signalIfAlive(claudePid, 'SIGKILL');
          await waitUntilDead(claudePid, 5_000).catch(() => {});
        }
        signalIfAlive(runner?.pid, 'SIGINT');
        if (runnerExit) await runnerExit.wait(2_000);
        signalIfAlive(runner?.pid, 'SIGKILL');
        if (flagEnv) await clearUnattended(flagEnv);
        await removeFixture(rig.root);
        gh.restore();
      }
    },
  );
});
