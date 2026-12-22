import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-683 — the attempt-directory credential sweep (`runner.mjs`'s
 * `sweepAttemptDirectoryForSecrets`, exercised for the OpenCode harness in
 * `runner-opencode-key-attempt-records.test.ts`) is wired generically in
 * `runAttempt`, before any harness-specific dispatch — so a Claude attempt
 * that leaks its configured token into its own attempt directory and then
 * never produces a trusted session must be caught the same way, under the
 * same reason name: `credential-in-attempt-records`, never an
 * `opencode-…` spelling.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const run = (cmd: string, args: string[], options: Record<string, unknown> = {}) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${String(code)}`)),
    );
  });

const TITLE = 'push a file after leaking the claude token';

// Writes `CLAUDE_CODE_OAUTH_TOKEN` into a file under `$RIG_RUN_DIR` (the real
// per-attempt directory — `claude-dispatch.mjs`'s own `childEnv.RIG_RUN_DIR =
// attemptDir`) and exits without ever printing a single stream line. No
// `system`/`init` event is ever seen, so `claude-dispatch.mjs`'s own
// `runExec` still writes `session-digest.json` (it always does, on the
// child's `close`) with an untrusted, server-less init — an ordinary early
// hold (`session-init-missing`) through the exact same generic path the
// OpenCode `opencode-hold`/`digest-unreadable` cases take.
const LEAKED_FILE_NAME = 'leaked-claude-token.txt';
const crashLeakScript = (): string =>
  [
    `#!${process.execPath}`,
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(\`\${process.env.RIG_RUN_DIR}/${LEAKED_FILE_NAME}\`, process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '');`,
    'process.exit(1);',
    '',
  ].join('\n');

const fixture = async (keyFile: string, script: string) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-claude-key-attempt-records-'));
  roots.push(root);
  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await writeFile(
    path.join(root, 'PLAN.md'),
    `## Agent queue\n- ${TITLE} [runner-owned]\n\n## Operator queue\n`,
    'utf8',
  );
  await writeFile(
    path.join(root, '.claude', 'runner.json'),
    JSON.stringify({
      permissionMode: 'auto',
      maxTurns: 1,
      claudeTokenFile: keyFile,
      items: { [TITLE]: { scope: ['**'] } },
    }),
    'utf8',
  );
  await run('git', ['-C', root, 'config', 'user.name', 'Claude Attempt Records Fixture'], {
    env: gitEnv(),
  });
  await run(
    'git',
    ['-C', root, 'config', 'user.email', 'claude-attempt-records-fixture@example.invalid'],
    { env: gitEnv() },
  );
  await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
  await mkdir(path.join(root, '.claude', 'hooks'), { recursive: true });
  await writeFile(
    path.join(root, '.claude', 'hooks', 'dod-checks.json'),
    JSON.stringify([`${process.execPath} -e "process.exit(0)"`]),
    'utf8',
  );
  await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
  await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
  const origin = path.join(root, 'origin.git');
  await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });

  const runDir = path.join(root, '.claude', 'runs', 'cli');
  await mkdir(runDir, { recursive: true });

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), script, 'utf8');
  await chmod(path.join(bin, 'claude'), 0o755);

  return {
    root,
    runDir,
    bin,
    env: {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
    },
  };
};

type Result = { code: number; stdout: string; stderr: string };
const invoke = (cwd: string, env: NodeJS.ProcessEnv): Promise<Result> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs'],
      { cwd, env, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

type JournalEvent = { kind: string; data?: Record<string, unknown> };
const journalEventsBelow = async (
  dir: string,
): Promise<Array<{ file: string; event: JournalEvent }>> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found = await Promise.all(
    entries.map(async (entry) => {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) return journalEventsBelow(child);
      if (entry.name !== 'events.jsonl') return [];
      const text = await readFile(child, 'utf8');
      return text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => ({ file: child, event: JSON.parse(line) as JournalEvent }));
    }),
  );
  return found.flat();
};

const filesBelow = async (dir: string): Promise<string[]> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found = await Promise.all(
    entries.map(async (entry) => {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) return filesBelow(child);
      return [child];
    }),
  );
  return found.flat();
};

describe('RP-683 — a leaked Claude token in the attempt directory holds credential-in-attempt-records, same as OpenCode', () => {
  it('a fake claude binary that leaks the token into $RIG_RUN_DIR and exits 1 holds credential-in-attempt-records, never session-init-missing, and the file is gone', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-claude-key-attempt-records-key-'));
    roots.push(keyRoot);
    const tokenValue = ['rp683', 'claude', 'early', 'hold', 'token'].join('-');
    const tokenFile = path.join(keyRoot, 'claude-token');
    await writeFile(tokenFile, tokenValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(tokenFile, crashLeakScript());
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const allEvents = await journalEventsBelow(rig.runDir);
    const terminals = allEvents.filter(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.event.data).toMatchObject({
      outcome: 'hold',
      reason: 'credential-in-attempt-records',
    });
    expect(terminals[0]?.event.data?.reason).not.toBe('session-init-missing');
    expect(String(terminals[0]?.event.data?.reason).startsWith('opencode')).toBe(false);

    const journalText = JSON.stringify(allEvents);
    expect(result.stdout.includes(tokenValue)).toBe(false);
    expect(result.stderr.includes(tokenValue)).toBe(false);
    expect(journalText.includes(tokenValue)).toBe(false);

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    for (const file of attemptFiles) {
      const text = await readFile(file, 'utf8').catch(() => '');
      expect(text.includes(tokenValue), file).toBe(false);
    }
    expect(attemptFiles.map((file) => path.basename(file))).not.toContain(LEAKED_FILE_NAME);
  });
});
