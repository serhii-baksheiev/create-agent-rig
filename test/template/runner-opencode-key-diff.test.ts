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
  symlink,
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
 * RP-683 — `runner.mjs`'s pushed-diff credential sweep also carries the
 * configured OpenCode key value, the way it already carries
 * `claudeTokenFile`'s (`runner-cli.test.ts`'s own "sweeps the configured
 * Claude token" test, mirrored here for harness: "opencode").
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
const TITLE = 'push a file carrying the opencode key';

// RP-683 — the real `opencode auth list --standalone` answer once
// `OPENCODE_API_KEY` is configured, measured byte-for-byte from the real
// 2.5.1 client: two spaces after "OpenCode Go", five after "OpenCode",
// twelve before "environment" either way — built from parts rather than
// typed as one literal, so the padding counts stay legible.
const sp = (n: number) => ' '.repeat(n);
const MEASURED_KEY_AUTH_STDOUT =
  `OpenCode Go${sp(2)}OPENCODE_API_KEY${sp(12)}environment\n` +
  `OpenCode${sp(5)}OPENCODE_API_KEY${sp(12)}environment\n`;

// Fixture data the fake binary needs (the checkout root, the plugin's
// digest) is read from a file beside the binary itself, never an
// environment variable — the real dispatcher's child only ever sees the
// closed, named session environment (`buildOpencodeSessionEnv`), which
// carries neither name. Same convention as `runner-opencode-key-exec.test.ts`
// and `runner-opencode-exec.test.ts`'s own `.fixture-info.json`.
const fakeOpencodeScript = (leakKey: boolean): string =>
  [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { execFileSync as exec } from 'node:child_process';",
    "import path from 'node:path';",
    '',
    'const args = process.argv.slice(2);',
    "const runDir = process.env.RIG_OPENCODE_ATTEMPT_DIR ?? '';",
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
    "  const plan = readFileSync('PLAN.md', 'utf8').split('\\n');",
    '  const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));',
    '  if (selected >= 0) plan.splice(selected, 1);',
    "  writeFileSync('PLAN.md', plan.join('\\n'));",
    `  writeFileSync('opencode-key-leak.txt', ${
      leakKey ? "process.env.OPENCODE_API_KEY ?? ''" : "'not-the-opencode-key'"
    });`,
    "  exec('git', ['add', 'PLAN.md', 'opencode-key-leak.txt']);",
    "  exec('git', ['commit', '-m', 'push a file carrying the opencode key']);",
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

const fixture = async (keyFile: string, { leakKey = true }: { leakKey?: boolean } = {}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-'));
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
  await run('git', ['-C', root, 'config', 'user.name', 'Opencode Key Diff Fixture'], {
    env: gitEnv(),
  });
  await run(
    'git',
    ['-C', root, 'config', 'user.email', 'opencode-key-diff-fixture@example.invalid'],
    {
      env: gitEnv(),
    },
  );
  await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
  // A trivially-passing DoD check at base — without one, `checks.mjs` holds
  // every attempt `unchecked`/`no-dod-checks-at-base` before it ever reaches
  // an outcome, which would mask the credential sweep's own hold the same
  // way (both tests below reach `secret-in-diff`/`completed` only past it).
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
  await writeFile(path.join(bin, 'opencode'), fakeOpencodeScript(leakKey), 'utf8');
  await chmod(path.join(bin, 'opencode'), 0o755);
  // The dispatcher derives `checkoutDir` from its own script path, which
  // `import.meta.url` always resolves symlink-free — macOS's tmpdir is one
  // (opencode-dispatch.mjs's own comment above `checkoutDir`, in
  // `runOpencodeExecCli`). `root` itself is still the literal, unresolved
  // path everywhere else in this fixture.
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

describe('RP-683 — the pushed-diff credential sweep also carries the configured opencodeKeyFile value', () => {
  it('a pushed file carrying the configured OpenCode key holds secret-in-diff, through the real runner CLI', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-key-'));
    roots.push(keyRoot);
    // Deliberately not a shape `lib/secrets.mjs` recognises on its own — the
    // same convention `runner-cli.test.ts`'s own claudeTokenFile sweep test
    // uses, so this attempt can only be caught by the tokenValues sweep,
    // never by shape detection.
    const keyValue = ['rp683', 'fake', 'opencode', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(keyFile);
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      // Stub directories first, ambient PATH last — the same order
      // `runner-cli.test.ts`'s own "sweeps the configured Claude token" test
      // uses, so the real `gh` on the ambient PATH never shadows this stub.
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
    expect(terminals[0]?.event.data).toMatchObject({ outcome: 'hold', reason: 'secret-in-diff' });

    const journalText = JSON.stringify(allEvents);
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);
    expect(journalText.includes(keyValue)).toBe(false);
  });

  it('control: the same flow with a pushed file that does not carry the key value ends completed', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-key-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'fake', 'opencode', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await fixture(keyFile, { leakKey: false });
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

// RP-683 — `runner.mjs` reads `config.opencodeKeyFile` itself
// (the read that joins the pushed-diff sweep above) through the SAME
// `readCredentialFile` the Claude-token reader uses, but with none of its
// message overrides supplied — so today a bad `opencodeKeyFile` is refused
// with text naming `claudeTokenFile`, a setting this config never has
// alongside `harness: "opencode"` at all. Wanted: the refusal names
// `opencodeKeyFile`, never `claudeTokenFile`, and no `opencode` binary is
// ever invoked.
describe('RP-683 — a bad opencodeKeyFile is refused by name, through the real runner CLI', () => {
  const markerName = 'opencode-invoked.marker';

  // The marker's absolute path is baked into the script's own text (known at
  // fixture-build time), never read from an env var — the real dispatcher's
  // closed session env would not carry a test-only variable through to the
  // spawned `opencode` binary anyway.
  const markerOpencodeScript = (markerFile: string): string =>
    [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs';",
      '',
      `appendFileSync(${JSON.stringify(markerFile)}, 'invoked\\n');`,
      'process.exit(1);',
      '',
    ].join('\n');

  const badKeyFixture = async (keyFile: string) => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-bad-'));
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
    await run('git', ['-C', root, 'config', 'user.name', 'Opencode Key Diff Bad-Key Fixture'], {
      env: gitEnv(),
    });
    await run(
      'git',
      ['-C', root, 'config', 'user.email', 'opencode-key-diff-bad-key-fixture@example.invalid'],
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

    const markerFile = path.join(root, markerName);
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'opencode'), markerOpencodeScript(markerFile), 'utf8');
    await chmod(path.join(bin, 'opencode'), 0o755);

    return {
      root,
      runDir,
      markerFile,
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        RIG_RUN_DIR: runDir,
      },
    };
  };

  const invokeBadKey = async (rig: Awaited<ReturnType<typeof badKeyFixture>>) => {
    const gh = await stubCommand(
      'gh',
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    try {
      return await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${path.join(rig.root, 'bin')}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }
  };

  it('a mode-0644 opencodeKeyFile is refused naming opencodeKeyFile, never claudeTokenFile, and never invokes opencode', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-bad-key-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'bad', 'mode', 'key', 'value'].join('-');
    const keyFile = path.join(keyRoot, 'opencode-key');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o644 });

    const rig = await badKeyFixture(keyFile);
    const result = await invokeBadKey(rig);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('opencodeKeyFile');
    expect(result.stderr).not.toContain('claudeTokenFile');
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);
    await expect(readFile(rig.markerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a symlinked opencodeKeyFile is refused naming opencodeKeyFile, never claudeTokenFile, and never invokes opencode', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-bad-key-'));
    roots.push(keyRoot);
    const keyValue = ['rp683', 'bad', 'symlink', 'key', 'value'].join('-');
    const realKeyFile = path.join(keyRoot, 'opencode-key-real');
    const linkedKeyFile = path.join(keyRoot, 'opencode-key-link');
    await writeFile(realKeyFile, keyValue, { encoding: 'utf8', mode: 0o600 });
    await symlink(realKeyFile, linkedKeyFile);

    const rig = await badKeyFixture(linkedKeyFile);
    const result = await invokeBadKey(rig);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('opencodeKeyFile');
    expect(result.stderr).not.toContain('claudeTokenFile');
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);
    await expect(readFile(rig.markerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an empty opencodeKeyFile is refused naming opencodeKeyFile, never claudeTokenFile, and never invokes opencode', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-bad-key-'));
    roots.push(keyRoot);
    const keyFile = path.join(keyRoot, 'opencode-key-empty');
    await writeFile(keyFile, '', { encoding: 'utf8', mode: 0o600 });

    const rig = await badKeyFixture(keyFile);
    const result = await invokeBadKey(rig);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('opencodeKeyFile');
    expect(result.stderr).not.toContain('claudeTokenFile');
    await expect(readFile(rig.markerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // RP-683 round 2 — `readCredentialFile` accepts any single non-empty line,
  // however short; a one-character `opencodeKeyFile` is refused by no rule
  // at all today. Wanted: a value shorter than 16 characters is refused at
  // attempt start, naming `opencodeKeyFile`, before `opencode` is ever
  // invoked — the same shape as the mode-0644 case above.
  it('an opencodeKeyFile shorter than 16 characters is refused naming opencodeKeyFile, never claudeTokenFile, and never invokes opencode', async (ctx) => {
    if (!onlyOnDarwinArm64().ok) {
      ctx.skip(onlyOnDarwinArm64().reason);
      return;
    }
    const keyRoot = await mkdtemp(path.join(tmpdir(), 'runner-opencode-key-diff-bad-key-'));
    roots.push(keyRoot);
    const keyValue = 'short-key';
    expect(keyValue.length).toBeLessThan(16);
    const keyFile = path.join(keyRoot, 'opencode-key-short');
    await writeFile(keyFile, keyValue, { encoding: 'utf8', mode: 0o600 });

    const rig = await badKeyFixture(keyFile);
    const result = await invokeBadKey(rig);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('opencodeKeyFile');
    expect(result.stderr).not.toContain('claudeTokenFile');
    expect(result.stdout.includes(keyValue)).toBe(false);
    expect(result.stderr.includes(keyValue)).toBe(false);
    await expect(readFile(rig.markerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
