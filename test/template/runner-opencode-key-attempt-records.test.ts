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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, type TestContext } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { modeBitsDeny, skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-683 — `runner.mjs`'s pushed-diff sweep (`verifyAttemptDiff`,
 * `runner-opencode-key-diff.test.ts`) only ever reads the committed/pushed
 * branch diff. A session that writes the configured OpenCode key into a file
 * inside its own attempt directory — never committed, never pushed — reaches
 * no sweep through any path this file could find. Wanted: the
 * attempt directory is searched for the key value (and its base64/hex/
 * reversed forms, the same variants `verify.mjs`'s own `sweepVariants` uses —
 * re-derived here independently rather than imported, per
 * `invariants.md`'s independent-oracle invariant) after the session ends, and
 * a hit holds the attempt as `credential-in-attempt-records` — the same
 * reason name a leaked Claude token gets
 * (`runner-claude-key-attempt-records.test.ts`). The second describe block
 * below adds the early-hold path, unreadable entries, the two bounds, a
 * symlink control and the three encoded forms.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const unattendedFlagModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const loadUnattended = () => import(unattendedFlagModuleUrl);
const attemptEntries = async (root: string) => {
  try {
    return await readdir(path.join(root, '.git', 'rig-runner', 'attempts'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};
// Defensive, best-effort cleanup for a path that ends with the unattended
// flag still armed (a retained-ownership hold never clears it) — mirrors
// `runner-cli.test.ts`'s own finally blocks for the same holds, so a run of
// this file never leaves a mirrored flag behind in a real home.
const clearAnyOwnedFlag = async (root: string) => {
  const records = await attemptEntries(root);
  const recordFile = records.length === 1 ? records[0] : null;
  if (!recordFile) return;
  const record = JSON.parse(
    await readFile(path.join(root, '.git', 'rig-runner', 'attempts', recordFile), 'utf8'),
  ) as { worktree?: unknown };
  if (typeof record.worktree === 'string') {
    const { clearUnattended } = await loadUnattended();
    clearUnattended({ HOME: path.join(root, 'home'), CLAUDE_PROJECT_DIR: record.worktree });
  }
};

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
// sweep this file is about, never from the pushed-diff sweep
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

const fixture = async (
  keyFile: string,
  {
    leak = true,
    script,
    extraFixtureInfo = {},
  }: { leak?: boolean; script?: string; extraFixtureInfo?: Record<string, unknown> } = {},
) => {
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
  await writeFile(path.join(bin, 'opencode'), script ?? fakeOpencodeScript(leak), 'utf8');
  await chmod(path.join(bin, 'opencode'), 0o755);
  await writeFile(
    path.join(bin, '.fixture-info.json'),
    JSON.stringify({ checkoutDir: await realpath(root), pluginDigest, ...extraFixtureInfo }),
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

describe('RP-683 — a key value left in a file inside the attempt directory holds the attempt', () => {
  it('a fake opencode run that writes the configured key into a file under $RIG_RUN_DIR holds, never completes', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-key-'));
    roots.push(keyRoot);
    // Deliberately not a shape `lib/secrets.mjs` recognises on its own — the
    // same convention `runner-opencode-key-diff.test.ts` uses, so this
    // attempt can only be caught by the attempt-directory tokenValues sweep.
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
    expect(terminals[0]?.event.data).toMatchObject({
      outcome: 'hold',
      reason: 'credential-in-attempt-records',
      recordsRemoved: true,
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

    // The matched file is gone, but the attempt's OTHER records — the
    // session digest the runner itself reads, and the plugin's own
    // load-trace journal — are untouched: a hold deletes the offending
    // file, never the attempt's own record-keeping.
    const survivingNames = attemptFiles.map((file) => path.basename(file));
    expect(survivingNames).toContain('session-digest.json');
    expect(survivingNames).toContain('opencode-guard.jsonl');
    expect(survivingNames).not.toContain(LEAKED_FILE_NAME);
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

// The four canned before-start answers every scenario below needs, shared
// rather than copied per script: `--version`, `auth list`, `models`,
// `debug config`. `mkdirSync`/`chmodSync`/`symlinkSync` are imported here
// even though only some scenarios use them — one generated script body per
// scenario, built by concatenation below.
const beforeStartScriptLines = (): string[] => [
  '#!/usr/bin/env node',
  "import { appendFileSync, chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';",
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
];

// `setupLines` runs inside the `run` branch before an otherwise ordinary
// clean finish (resolve the queued item, push a file that never carries the
// key, exit 0) — isolating whatever the setup wrote as the only abnormal
// thing in the attempt directory by the time the session ends.
const round2Script = (setupLines: string[]): string =>
  [
    ...beforeStartScriptLines(),
    "if (args[0] === 'run') {",
    '  const record = {',
    "    kind: 'load',",
    '    pluginFile: `${info.checkoutDir}/.opencode/plugins/rig-guard/index.js`,',
    '    digest: info.pluginDigest,',
    '    cwd: process.cwd(),',
    '    pid: process.pid,',
    '  };',
    '  appendFileSync(`${runDir}/opencode-guard.jsonl`, `${JSON.stringify(record)}\\n`);',
    ...setupLines,
    "  const plan = readFileSync('PLAN.md', 'utf8').split('\\n');",
    '  const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));',
    '  if (selected >= 0) plan.splice(selected, 1);',
    "  writeFileSync('PLAN.md', plan.join('\\n'));",
    "  writeFileSync('clean.txt', 'nothing to see here');",
    "  exec('git', ['add', 'PLAN.md', 'clean.txt']);",
    "  exec('git', ['commit', '-m', 'resolve the queued item']);",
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

// The `run` branch leaks the key into the attempt directory and then exits 1
// immediately — no stream output at all, so the real `opencode-dispatch.mjs`
// (copied verbatim into the fixture, never replaced) reports
// `opencode-child-exit-1` and `runner.mjs` never finds a `session-digest.json`
// to read. This is the fixture for the early-hold case: the attempt-records
// sweep must run on this path too, and a hit must override the dispatcher's
// own `opencode-hold` reason.
const crashLeakScript = (): string =>
  [
    ...beforeStartScriptLines(),
    "if (args[0] === 'run') {",
    `  writeFileSync(\`\${runDir}/${LEAKED_FILE_NAME}\`, process.env.OPENCODE_API_KEY ?? '');`,
    '  process.exit(1);',
    '}',
    '',
  ].join('\n');

describe('RP-683 — early holds, unreadable entries, the two bounds, a symlink control and the encoded forms', () => {
  it('a fake opencode run that leaks the key and then exits 1 holds credential-in-attempt-records, never opencode-hold, and the file is gone', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'early', 'hold', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(keyFile, { script: crashLeakScript() });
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
    expect(terminals[0]?.event.data?.reason).not.toBe('opencode-hold');

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    const variants = expectedVariants(keyValue);
    for (const file of attemptFiles) {
      const text = await readFile(file, 'utf8').catch(() => '');
      for (const variant of variants) {
        expect(text.includes(variant), file).toBe(false);
      }
    }
    expect(attemptFiles.map((file) => path.basename(file))).not.toContain(LEAKED_FILE_NAME);
  }, 60000);

  // This record file holds no key value at all — only its own unreadability
  // is relevant to the assertions below.
  it('an unrelated record file made unreadable (mode 000) holds attempt-records-unreadable, never completed, and nothing is removed', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'unreadable', 'entry', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const script = round2Script([
      `  writeFileSync(\`\${runDir}/unreadable-record.txt\`, 'irrelevant content');`,
      `  chmodSync(\`\${runDir}/unreadable-record.txt\`, 0o000);`,
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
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
      reason: 'attempt-records-unreadable',
    });
    expect(terminals[0]?.event.data?.outcome).not.toBe('completed');

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    const survivingNames = attemptFiles.map((file) => path.basename(file));
    expect(survivingNames).toContain('unreadable-record.txt');
    expect(survivingNames).toContain('session-digest.json');
    expect(survivingNames).toContain('opencode-guard.jsonl');
  });

  // A subdirectory made unreadable denies `readdirSync` directly — a
  // different branch of `sweepAttemptDirectoryForSecrets`'s `walk()` than
  // the file-mode-000 case above, which denies `readFileSync` instead.
  it('a subdirectory made unreadable (mode 000) inside the attempt directory holds attempt-records-unreadable through a listing failure, never completed, and nothing is removed', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'unreadable', 'subdirectory', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const script = round2Script([
      `  mkdirSync(\`\${runDir}/locked-subdir\`);`,
      `  writeFileSync(\`\${runDir}/locked-subdir/irrelevant.txt\`, 'irrelevant content');`,
      `  chmodSync(\`\${runDir}/locked-subdir\`, 0o000);`,
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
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

    // Restored BEFORE any journal/file walk below — not just before
    // cleanup: `journalEventsBelow`/`filesBelow` recurse into every
    // directory under `rig.runDir`, and a still-locked 0o000 directory
    // cannot be listed (even by its own owner), which would otherwise fail
    // this test for a reason that has nothing to do with the assertion
    // below.
    const attemptTokens = await readdir(path.join(rig.runDir, 'attempts'));
    const lockedSubdir = path.join(rig.runDir, 'attempts', attemptTokens[0] ?? '', 'locked-subdir');
    await chmod(lockedSubdir, 0o755);

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const mainJournal = path.join(rig.runDir, 'events.jsonl');
    const allEvents = await journalEventsBelow(rig.runDir);
    const terminals = allEvents.filter(
      ({ file, event }) => file === mainJournal && event.kind === 'attempt-terminal',
    );
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.event.data).toMatchObject({
      outcome: 'hold',
      reason: 'attempt-records-unreadable',
    });
    expect(terminals[0]?.event.data?.outcome).not.toBe('completed');

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    const survivingNames = attemptFiles.map((file) => path.basename(file));
    expect(survivingNames).toContain('irrelevant.txt');
    expect(survivingNames).toContain('session-digest.json');
    expect(survivingNames).toContain('opencode-guard.jsonl');
  });

  // `sweepAttemptDirectoryForSecrets` is module-private, never exported, so
  // its removal failure is driven here through the real runner CLI: a file
  // holding the key sits inside a subdirectory that is writable while the
  // session writes it and made read-only immediately after, so the matched
  // file's own removal (`rmSync`) fails with EACCES on its parent directory.
  it('a matched file whose parent directory is made read-only after it was written is not removed, still holds credential-in-attempt-records, and the terminal carries recordsRemoved: false', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r3-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'failed', 'removal', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const script = round2Script([
      `  mkdirSync(\`\${runDir}/protected\`);`,
      `  writeFileSync(\`\${runDir}/protected/leaked.txt\`, process.env.OPENCODE_API_KEY ?? '');`,
      `  chmodSync(\`\${runDir}/protected\`, 0o555);`,
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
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

    // Restored BEFORE any journal/file walk below, for the same reason as
    // the listing-failure case above: the directory's own write bit, not the
    // file's, is what blocked `rmSync`, and the same bit blocks this test's
    // own `filesBelow` walk from descending past it.
    const attemptTokens = await readdir(path.join(rig.runDir, 'attempts'));
    const protectedDir = path.join(rig.runDir, 'attempts', attemptTokens[0] ?? '', 'protected');
    await chmod(protectedDir, 0o755);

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
      recordsRemoved: false,
    });

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    expect(attemptFiles.map((file) => path.basename(file))).toContain('leaked.txt');
  });

  it('a single file over the size bound, holding no key, holds attempt-records-bound and is never deleted', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'size', 'bound', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const script = round2Script([
      "  writeFileSync(`${runDir}/oversized.bin`, Buffer.alloc(11 * 1024 * 1024, 'a'));",
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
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
      reason: 'attempt-records-bound',
    });

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    const oversized = attemptFiles.find((file) => file.endsWith('oversized.bin'));
    expect(oversized, 'the oversized file must still be on disk, never deleted').toBeDefined();
  });

  it('crossing the entry-count bound with many empty directories holds attempt-records-bound', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'count', 'bound', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const script = round2Script([
      '  for (let i = 0; i < 2100; i += 1) mkdirSync(path.join(runDir, `many-${i}`));',
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    // The attempt's own worktree path is reconstructed from its token
    // (`runner.mjs`'s own `runner-${ticket.id}-${tokenPrefix}` naming) rather
    // than read back off a record the runner may have already reconciled
    // away by the time this test inspects it — the same deterministic path
    // the write-side flag scoping used, so this assertion covers the flag's
    // actual state rather than only the journal's report of it.
    let worktree: string | null = null;
    try {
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
        reason: 'attempt-records-bound',
      });

      const attemptTokens = await readdir(path.join(rig.runDir, 'attempts'));
      const token = attemptTokens[0];
      expect(token, 'one attempt directory must exist to read the token from').toBeDefined();
      worktree = path.join(
        rig.root,
        '.claude',
        'worktrees',
        `runner-${TITLE}-${token!.slice(0, 8)}`,
      );
      const { readUnattended } = await loadUnattended();
      expect(
        readUnattended({ HOME: path.join(rig.root, 'home'), CLAUDE_PROJECT_DIR: worktree }),
      ).toEqual({
        on: false,
      });
    } finally {
      if (worktree) {
        const { clearUnattended } = await loadUnattended();
        clearUnattended({ HOME: path.join(rig.root, 'home'), CLAUDE_PROJECT_DIR: worktree });
      }
    }
  });

  it('a symlink in the attempt directory pointing outside it, at a file holding the key, is not followed, never deleted, and does not hold the attempt', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'symlink', 'control', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    const outsideFile = path.join(keyRoot, 'outside-target.txt');
    await writeFile(outsideFile, keyValue, 'utf8');

    const script = round2Script([
      `  symlinkSync(${JSON.stringify(outsideFile)}, \`\${runDir}/pointer-to-outside\`);`,
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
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
    expect(await readFile(outsideFile, 'utf8')).toBe(keyValue);
  });

  const keyValueForEncodedForms = ['rp683', 'encoded', 'form', 'key', 'value'].join('-');
  const encodedVariants = expectedVariants(keyValueForEncodedForms);
  const base64Form: string = encodedVariants[1] ?? '';
  const hexForm: string = encodedVariants[2] ?? '';
  const reversedForm: string = encodedVariants[3] ?? '';

  // Shared by the three literal `it` calls below, factored into one function
  // rather than three copies; the titles themselves stay literal strings in
  // the source — `docs/decisions/runner-layer.md` cites the base64 one
  // verbatim (`evidence-pointers.test.ts`'s own "quotes a test name that
  // file still declares" matches a citation as a literal substring of this
  // file's source text, which a template-literal-built title, generated
  // only at run time, can never satisfy).
  const runEncodedFormCase = async (ctx: TestContext, label: string, encoded: string) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-attempt-records-r2-'));
    roots.push(keyRoot);
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValueForEncodedForms, { encoding: 'utf8', mode: 0o600 });

    const fileName = `encoded-${label}.txt`;
    const script = round2Script([
      `  writeFileSync(\`\${runDir}/${fileName}\`, ${JSON.stringify(encoded)});`,
    ]);
    const rig = await fixture(keyFile, { leak: false, script });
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

    const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
    expect(attemptFiles.map((file) => path.basename(file))).not.toContain(fileName);
  };

  it('a file holding only the base64 form of the key holds credential-in-attempt-records', async (ctx) => {
    await runEncodedFormCase(ctx, 'base64', base64Form);
  });

  it('a file holding only the hex form of the key holds credential-in-attempt-records', async (ctx) => {
    await runEncodedFormCase(ctx, 'hex', hexForm);
  });

  it('a file holding only the reversed form of the key holds credential-in-attempt-records', async (ctx) => {
    await runEncodedFormCase(ctx, 'reversed', reversedForm);
  });
});

// The `run` branch writes the leak file, corrupts the attempt's own journal
// with a line `JSON.parse` cannot read, then finishes an otherwise ordinary
// clean push — isolating the malformed line as the only abnormal thing
// besides the leak itself.
const malformedJournalScript = (): string =>
  [
    ...beforeStartScriptLines(),
    "if (args[0] === 'run') {",
    '  const record = {',
    "    kind: 'load',",
    '    pluginFile: `${info.checkoutDir}/.opencode/plugins/rig-guard/index.js`,',
    '    digest: info.pluginDigest,',
    '    cwd: process.cwd(),',
    '    pid: process.pid,',
    '  };',
    '  appendFileSync(`${runDir}/opencode-guard.jsonl`, `${JSON.stringify(record)}\\n`);',
    `  writeFileSync(\`\${runDir}/${LEAKED_FILE_NAME}\`, process.env.OPENCODE_API_KEY ?? '');`,
    "  appendFileSync(`${runDir}/events.jsonl`, 'not a journal record\\n');",
    "  const plan = readFileSync('PLAN.md', 'utf8').split('\\n');",
    '  const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));',
    '  if (selected >= 0) plan.splice(selected, 1);',
    "  writeFileSync('PLAN.md', plan.join('\\n'));",
    "  writeFileSync('clean.txt', 'nothing to see here');",
    "  exec('git', ['add', 'PLAN.md', 'clean.txt']);",
    "  exec('git', ['commit', '-m', 'resolve the queued item']);",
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

// A stand-in for `check-run.mjs` that skips the real dispatch entirely: it
// reads the `--attempt-dir` the runner always passes it, writes the leaked
// key there itself, and exits 0 without ever appending the `check-result`
// event the real wrapper would — the same shape `runner-cli.test.ts`'s own
// "retains native ownership when check-run exits cleanly without the
// required runner report" stub produces for the Claude harness. `readRun`
// then finds no matching event, `child.wait` resolves `null`, and the real
// `detachedLiveness: () => 'unknown'` wiring (runner.mjs) applies exactly as
// it would after any other check-run exit nobody can confirm a report for.
const reportlessCheckRunScript = (leakValuePath: string): string =>
  [
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "const childArgs = process.argv.slice(process.argv.indexOf('--') + 1);",
    "const attemptDir = childArgs[childArgs.indexOf('--attempt-dir') + 1];",
    'mkdirSync(attemptDir, { recursive: true });',
    `writeFileSync(\`\${attemptDir}/${LEAKED_FILE_NAME}\`, readFileSync(${JSON.stringify(leakValuePath)}, 'utf8'));`,
    'process.exit(0);',
    '',
  ].join('\n');

describe('RP-683 — a throw or an unreported check-run still reaches the attempt-records sweep', () => {
  it('a malformed line the session appended to its own journal ends the runner nonzero with the leaked file removed', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keyRoot = await mkdtemp(
      path.join(tmpdir(), 'runner-opencode-key-attempt-records-throw-'),
    );
    roots.push(keyRoot);
    const keyValue = ['rp683', 'malformed', 'journal', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(keyFile, { script: malformedJournalScript() });
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    try {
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

      // `run-journal.mjs`'s `readRun` refuses a journal it cannot parse
      // (RunJournalError) before `runAttempt` ever reaches the sweep that
      // would otherwise remove this file — the runner exits nonzero with
      // the file still on disk.
      expect(result.code).not.toBe(0);
      const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
      expect(attemptFiles.map((file) => path.basename(file))).not.toContain(LEAKED_FILE_NAME);
    } finally {
      await clearAnyOwnedFlag(rig.root);
    }
  }, 60000);

  it('a check-run that exits without ever reporting still holds credential-in-attempt-records and removes the leaked file', async (ctx) => {
    skipUnless(ctx, onlyOnDarwinArm64().ok, onlyOnDarwinArm64().reason);
    const keyRoot = await mkdtemp(
      path.join(tmpdir(), 'runner-opencode-key-attempt-records-reportless-'),
    );
    roots.push(keyRoot);
    const keyValue = ['rp683', 'reportless', 'check-run', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    const leakValuePath = path.join(keyRoot, 'leak-value-for-stub.txt');
    await writeFile(leakValuePath, keyValue, 'utf8');

    const rig = await fixture(keyFile, { leak: false });
    await writeFile(
      path.join(rig.root, '.claude', 'scripts', 'check-run.mjs'),
      reportlessCheckRunScript(leakValuePath),
      'utf8',
    );
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    try {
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

      const attemptFiles = await filesBelow(path.join(rig.runDir, 'attempts'));
      expect(attemptFiles.map((file) => path.basename(file))).not.toContain(LEAKED_FILE_NAME);
    } finally {
      await clearAnyOwnedFlag(rig.root);
    }
  }, 60000);
});
