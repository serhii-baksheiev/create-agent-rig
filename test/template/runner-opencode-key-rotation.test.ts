import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-683 review gap 4 — `runner.mjs` reads `config.opencodeKeyFile` once,
 * before spawning the dispatcher subprocess (`runner-opencode-key-diff.test.ts`
 * header); `opencode-dispatch.mjs exec` reads the SAME file again, itself, in
 * its own process, before spawning `opencode run`. Both reads happen before
 * the `run` session, so under ordinary operation they agree. But the
 * `tokenValues` the pushed-diff sweep is built from (`runner.mjs`'s own
 * `opencodeKey`, read once, at the top) is a snapshot — it is never refreshed
 * if the credential file's content changes again while the session is
 * running (the fixture here has the fake `opencode run` itself overwrite the
 * real on-disk key file to simulate that). A value that only ever existed in
 * the file AFTER both reads is never a member of `tokenValues` at all, so a
 * pushed file carrying exactly that value is missed by the sweep.
 *
 * Two cases, deliberately kept as two separate pushes (never the same
 * commit) so the diff-raw entry that is checked first can never mask the
 * other: pushing the value the session actually ran with (read by both
 * processes, unaffected by the later rewrite) is the control — the existing
 * mechanism already covers it, nothing here should regress it. Pushing ONLY
 * the rewritten value — a value this run's own `opencodeKey` never equalled
 * at any point — is the gap: `verifyAttemptDiff`'s `tokenValues` has no way
 * to have ever heard of it, so today it is missed.
 *
 * No production seam currently lets the sweep learn a value the credential
 * file held only after both reads completed — the runner would need either
 * to re-read `opencodeKeyFile` fresh immediately before `verifyAttemptDiff`
 * runs (catching a rotation that happened during the session, though not one
 * reverted before then), or the dispatcher would need to report back every
 * value it ever observed for the runner's sweep to fold in. This file does
 * not invent either; it demonstrates the gap through the real CLI as it
 * stands today.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');

const onlyOnDarwinArm64 = (): { ok: boolean; reason: string } => ({
  ok: process.platform === 'darwin' && process.arch === 'arm64',
  reason: 'Decision 8 pins the OpenCode executor to macOS on Apple silicon',
});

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

const PLUGIN_REL_PATH = '.opencode/plugins/rig-guard/index.js';
const TITLE = 'push a file after the key file was rotated mid-session';

const sp = (n: number) => ' '.repeat(n);
const MEASURED_KEY_AUTH_STDOUT =
  `OpenCode Go${sp(2)}OPENCODE_API_KEY${sp(12)}environment\n` +
  `OpenCode${sp(5)}OPENCODE_API_KEY${sp(12)}environment\n`;

// The fake `opencode` binary: before doing anything else in its `run`
// branch, it overwrites the REAL on-disk `opencodeKeyFile` with a brand new
// value — simulating a rotation that happens strictly after both the runner
// process's own read (`runner.mjs`, before spawning the dispatcher) and the
// dispatcher's own read (`opencode-dispatch.mjs exec`, before spawning this
// binary) have already completed. It then pushes exactly one of the two
// values, selected by `pushValue`, never both in the same commit.
const fakeOpencodeScript = (pushValue: 'session' | 'rewritten', rewrittenValue: string): string =>
  [
    '#!/usr/bin/env node',
    "import { appendFileSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { execFileSync as exec } from 'node:child_process';",
    "import path from 'node:path';",
    '',
    'const args = process.argv.slice(2);',
    "const runDir = process.env.RIG_RUN_DIR ?? '';",
    "const info = JSON.parse(readFileSync(path.join(path.dirname(process.argv[1]), '.fixture-info.json'), 'utf8'));",
    "const joined = args.join(' ');",
    "const hasKey = typeof process.env.OPENCODE_API_KEY === 'string' && process.env.OPENCODE_API_KEY !== '';",
    "if (joined === '--version --standalone') { process.stdout.write('opencode v2.5.1\\n'); process.exit(0); }",
    "if (joined === 'auth list --standalone') {",
    '  process.stdout.write(',
    '    hasKey',
    `      ? ${JSON.stringify(MEASURED_KEY_AUTH_STDOUT)}`,
    "      : 'No authenticated integrations\\n',",
    '  );',
    '  process.exit(0);',
    '}',
    "if (joined === 'models --standalone') {",
    "  process.stdout.write(hasKey ? 'opencode/test-model\\nopencode-go/test-model\\n' : 'opencode/test-model\\n');",
    '  process.exit(0);',
    '}',
    "if (joined === 'debug config --standalone') {",
    '  const entries = [',
    "    { type: 'directory', path: `${process.env.XDG_CONFIG_HOME}/opencode` },",
    "    { type: 'directory', path: `${info.checkoutDir}/.opencode` },",
    "    { type: 'directory', path: `${process.cwd()}/.opencode` },",
    '  ];',
    '  process.stdout.write(`${JSON.stringify(entries)}\\n`);',
    '  process.exit(0);',
    '}',
    "if (args[0] === 'run') {",
    '  // The rotation: both readers (runner.mjs, opencode-dispatch.mjs exec)',
    '  // have already run by the time this binary is ever invoked — this',
    '  // overwrite lands strictly after both.',
    `  writeFileSync(info.opencodeKeyFile, ${JSON.stringify(rewrittenValue)}, { mode: 0o600 });`,
    '  chmodSync(info.opencodeKeyFile, 0o600);',
    '  const record = {',
    "    kind: 'load',",
    '    pluginFile: `${info.checkoutDir}/.opencode/plugins/rig-guard/index.js`,',
    '    digest: info.pluginDigest,',
    '    cwd: process.cwd(),',
    '    pid: process.pid,',
    '  };',
    '  appendFileSync(`${runDir}/opencode-guard.jsonl`, `${JSON.stringify(record)}\\n`);',
    "  const plan = readFileSync('PLAN.md', 'utf8').split('\\n');",
    '  const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));',
    '  if (selected >= 0) plan.splice(selected, 1);',
    "  writeFileSync('PLAN.md', plan.join('\\n'));",
    pushValue === 'session'
      ? "  writeFileSync('pushed-value.txt', process.env.OPENCODE_API_KEY ?? '');"
      : `  writeFileSync('pushed-value.txt', ${JSON.stringify(rewrittenValue)});`,
    "  exec('git', ['add', 'PLAN.md', 'pushed-value.txt']);",
    "  exec('git', ['commit', '-m', 'push a file after rotation']);",
    "  exec('git', ['push', 'origin', 'HEAD']);",
    '  const stepFinish = {',
    "    type: 'step_finish',",
    '    part: { tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },',
    '  };',
    '  process.stdout.write(`${JSON.stringify(stepFinish)}\\n`);',
    "  process.stdout.write(`${JSON.stringify({ type: 'probe', note: 'clean' })}\\n`);",
    '  process.exit(0);',
    '}',
    '',
  ].join('\n');

const fixture = async (
  keyValue: string,
  rewrittenValue: string,
  pushValue: 'session' | 'rewritten',
) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-rotation-'));
  roots.push(root);
  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await cp(path.join(universal, '.opencode'), path.join(root, '.opencode'), { recursive: true });
  await writeFile(
    path.join(root, 'PLAN.md'),
    `## Agent queue\n- ${TITLE} [runner-owned]\n\n## Operator queue\n`,
    'utf8',
  );

  const keyFile = path.join(root, 'opencode-key');
  await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

  await writeFile(
    path.join(root, '.claude', 'runner.json'),
    JSON.stringify({
      permissionMode: 'auto',
      maxTurns: 1,
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
      opencodeKeyFile: keyFile,
      items: { [TITLE]: { scope: ['**'] } },
    }),
    'utf8',
  );
  await run('git', ['-C', root, 'config', 'user.name', 'Opencode Key Rotation Fixture'], {
    env: gitEnv(),
  });
  await run(
    'git',
    ['-C', root, 'config', 'user.email', 'opencode-key-rotation-fixture@example.invalid'],
    { env: gitEnv() },
  );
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

  const pluginFile = path.join(root, PLUGIN_REL_PATH);
  const pluginDigest = createHash('sha256')
    .update(await readFile(pluginFile))
    .digest('hex');

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'opencode'),
    fakeOpencodeScript(pushValue, rewrittenValue),
    'utf8',
  );
  await chmod(path.join(bin, 'opencode'), 0o755);
  await writeFile(
    path.join(bin, '.fixture-info.json'),
    JSON.stringify({
      checkoutDir: await realpath(root),
      pluginDigest,
      opencodeKeyFile: keyFile,
    }),
    'utf8',
  );

  return {
    root,
    runDir,
    bin,
    env: {
      ...process.env,
      HOME: path.join(root, 'home'),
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

const invokeAndGetTerminal = async (rig: Awaited<ReturnType<typeof fixture>>) => {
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
  const mainJournal = path.join(rig.runDir, 'events.jsonl');
  const allEvents = await journalEventsBelow(rig.runDir);
  const terminals = allEvents.filter(
    ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
  );
  return { result, terminals };
};

describe('RP-683 review gap 4 — the pushed-diff sweep misses a key value the credential file only ever held after both readers had already read it', () => {
  it('control: pushing the value the session actually ran with (read before the mid-session rotation) still holds secret-in-diff', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const sessionValue = ['rp683', 'rotation', 'session', 'value'].join('-');
    const rewrittenValue = ['rp683', 'rotation', 'rewritten', 'value'].join('-');
    const rig = await fixture(sessionValue, rewrittenValue, 'session');

    const { result, terminals } = await invokeAndGetTerminal(rig);

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.event.data).toMatchObject({ outcome: 'hold', reason: 'secret-in-diff' });
  });

  it('a pushed file carrying ONLY the value the credential file was rotated to mid-session is also found as secret-in-diff', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const sessionValue = ['rp683', 'rotation', 'session', 'value'].join('-');
    const rewrittenValue = ['rp683', 'rotation', 'rewritten', 'value'].join('-');
    const rig = await fixture(sessionValue, rewrittenValue, 'rewritten');

    const { result, terminals } = await invokeAndGetTerminal(rig);

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.event.data).toMatchObject({ outcome: 'hold', reason: 'secret-in-diff' });
  });
});
