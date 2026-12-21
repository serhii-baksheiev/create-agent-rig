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
 * RP-683 review gap 2 — `runner.mjs`'s pushed-diff sweep (`verifyAttemptDiff`,
 * `runner-opencode-key-diff.test.ts`) only ever reads the committed/pushed
 * branch diff. A session that writes the configured OpenCode key into a file
 * inside its own attempt directory — never committed, never pushed — reaches
 * no sweep at all today, through any path this file could find. Wanted: the
 * attempt directory is searched for the key value (and its base64/hex/
 * reversed forms, the same variants `verify.mjs`'s own `sweepVariants` uses —
 * re-derived here independently rather than imported, per
 * `invariants.md`'s independent-oracle invariant) after the session ends, and
 * a hit holds the attempt.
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
const TITLE = 'leave a file behind in the attempt directory';
const LEAKED_FILE_NAME = 'leaked-notes.txt';

// Independently re-derived from `verify.mjs`'s own `sweepVariants` — a
// deliberate second copy (never an import of production's function), per
// `invariants.md`'s independent-oracle invariant: a test that asks
// production's own logic what the right answer is cannot detect an
// under-approximation in that logic.
const expectedVariants = (value: string): string[] => [
  value,
  Buffer.from(value, 'utf8').toString('base64'),
  Buffer.from(value, 'utf8').toString('hex'),
  value.split('').reverse().join(''),
];

const sp = (n: number) => ' '.repeat(n);
const MEASURED_KEY_AUTH_STDOUT =
  `OpenCode Go${sp(2)}OPENCODE_API_KEY${sp(12)}environment\n` +
  `OpenCode${sp(5)}OPENCODE_API_KEY${sp(12)}environment\n`;

// The fake `opencode` binary's `run` branch always does a CLEAN push (the
// queued item is resolved, the pushed file never carries the key) — any hold
// this file's "leak" test observes must come from the attempt-directory
// sweep this gap is about, never from the pushed-diff sweep
// `runner-opencode-key-diff.test.ts` already covers. When `leak` is true, it
// additionally writes the configured key straight into a file under
// `$RIG_RUN_DIR` (the real per-attempt directory once `opencode run` is
// spawned — `opencode-dispatch.mjs`'s own `env.RIG_RUN_DIR = attemptDir`) —
// a directory the worktree `run` command never touches, so the leaked file
// can never land in the pushed diff by construction. Its own stdout stream
// never carries the key either way.
const fakeOpencodeScript = (leak: boolean): string =>
  [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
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
    '  const record = {',
    "    kind: 'load',",
    '    pluginFile: `${info.checkoutDir}/.opencode/plugins/rig-guard/index.js`,',
    '    digest: info.pluginDigest,',
    '    cwd: process.cwd(),',
    '    pid: process.pid,',
    '  };',
    '  appendFileSync(`${runDir}/opencode-guard.jsonl`, `${JSON.stringify(record)}\\n`);',
    leak
      ? `  writeFileSync(\`\${runDir}/${LEAKED_FILE_NAME}\`, process.env.OPENCODE_API_KEY ?? '');`
      : '',
    "  const plan = readFileSync('PLAN.md', 'utf8').split('\\n');",
    '  const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));',
    '  if (selected >= 0) plan.splice(selected, 1);',
    "  writeFileSync('PLAN.md', plan.join('\\n'));",
    "  writeFileSync('clean.txt', 'nothing to see here');",
    "  exec('git', ['add', 'PLAN.md', 'clean.txt']);",
    "  exec('git', ['commit', '-m', 'resolve the queued item'])",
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

const fixture = async (keyFile: string, { leak = true }: { leak?: boolean } = {}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-'));
  roots.push(root);
  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await cp(path.join(universal, '.opencode'), path.join(root, '.opencode'), { recursive: true });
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
      harness: 'opencode',
      opencodeModel: 'opencode/test-model',
      opencodeKeyFile: keyFile,
      items: { [TITLE]: { scope: ['**'] } },
    }),
    'utf8',
  );
  await run('git', ['-C', root, 'config', 'user.name', 'Opencode Attempt Records Fixture'], {
    env: gitEnv(),
  });
  await run(
    'git',
    ['-C', root, 'config', 'user.email', 'opencode-attempt-records-fixture@example.invalid'],
    { env: gitEnv() },
  );
  await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
  // A trivially-passing DoD check at base, for the same reason
  // `runner-opencode-key-diff.test.ts`'s own fixture carries one: without it
  // every attempt holds `unchecked`/`no-dod-checks-at-base` before it ever
  // reaches an outcome, which would mask the attempt-records sweep's own
  // hold the same way.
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
  await writeFile(path.join(bin, 'opencode'), fakeOpencodeScript(leak), 'utf8');
  await chmod(path.join(bin, 'opencode'), 0o755);
  await writeFile(
    path.join(bin, '.fixture-info.json'),
    JSON.stringify({ checkoutDir: await realpath(root), pluginDigest }),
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

// Depth-bounded by the attempt tree's own shape (a handful of attempt
// directories, each a handful of files) — never an unbounded walk over
// caller-controlled input.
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

describe('RP-683 review gap 2 — a key value left in a file inside the attempt directory holds the attempt', () => {
  it('a fake opencode run that writes the configured key into a file under $RIG_RUN_DIR holds, never completes', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-key-'));
    roots.push(keyRoot);
    // Deliberately not a shape `lib/secrets.mjs` recognises on its own — the
    // same convention `runner-opencode-key-diff.test.ts` uses, so this
    // attempt can only be caught by the tokenValues sweep this gap is about.
    const keyValue = ['rp683', 'attempt', 'records', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(keyFile, { leak: true });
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
    // The reason string is this report's own proposal
    // (`opencode-key-in-attempt-records`) — the implementer is free to pick
    // another `opencode-…` reason, but the record shape (`outcome: 'hold'`)
    // follows the existing `secret-in-diff` convention this harness already
    // uses for a swept key value.
    expect(terminals[0]?.event.data).toMatchObject({
      outcome: 'hold',
      reason: 'opencode-key-in-attempt-records',
    });

    const journalText = JSON.stringify(allEvents);
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);
    expect(journalText.includes(keyValue)).toBe(false);

    // The offending file itself must not be left on disk still carrying the
    // key — same convention the stream-leak hold already follows
    // (`runner-opencode-key-exec.test.ts`'s own "no attempt-dir file carries
    // the value" assertion).
    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    const variants = expectedVariants(keyValue);
    for (const file of attemptFiles) {
      const text = await readFile(file, 'utf8').catch(() => '');
      for (const variant of variants) {
        expect(text.includes(variant), file).toBe(false);
      }
    }
  });

  it('control: an attempt whose records hold no key value ends completed', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-key-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'attempt', 'records', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(keyFile, { leak: false });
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
    expect(terminals[0]?.event.data).toMatchObject({ outcome: 'completed' });
  });
});
