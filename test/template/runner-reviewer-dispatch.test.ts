import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/** RP-620 slice 1 — `runner/reviewer-dispatch.mjs`, against a fake `claude`. */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scripts = path.join(root, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const reviewer = path.join(scripts, 'runner', 'reviewer-dispatch.mjs');
const executor = path.join(scripts, 'runner', 'claude-dispatch.mjs');
const checkRun = path.join(scripts, 'check-run.mjs');

const PIN = 'claude-opus-5-5';
const HEAD = 'cafef00d';
const fileValue = ['rp620', 'gate', 'file', 'value'].join('-');
const ambientValue = ['rp620', 'ambient', 'value'].join('-');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const init = (model: unknown = PIN, servers: unknown[] = []) => ({
  type: 'system',
  subtype: 'init',
  model,
  mcp_servers: servers,
});
const answer = (result: unknown, more: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result,
  usage: {
    input_tokens: 11,
    output_tokens: 22,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 4,
  },
  ...more,
});

const roots: string[] = [];
beforeEach((ctx) => {
  skipUnless(ctx, process.platform !== 'win32', 'a token file needs POSIX mode bits');
});
afterEach(async () => {
  for (const dir of roots.splice(0)) await removeFixture(dir);
});

type Options = {
  events?: unknown[];
  exitCode?: number;
  hold?: boolean;
  config?: Record<string, unknown>;
  role?: string;
  roleText?: string;
  tokenFile?: boolean;
  missingClaude?: boolean;
  /** RP-603 — written beside runner.json as subagent-routing.json, only when given. */
  roleRoutingText?: string;
};

const setup = async ({
  events = [init(), answer('the review text')],
  exitCode = 0,
  hold = false,
  config = {},
  role = 'code-reviewer',
  roleText = `---\nname: code-reviewer\nmodel: ${PIN}\neffort: high\n---\n\nmodel: body-text\n`,
  tokenFile = true,
  missingClaude = false,
  roleRoutingText,
}: Options = {}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'reviewer-dispatch-'));
  roots.push(dir);
  const at = (name: string) => path.join(dir, name);
  await mkdir(at('agents'));
  await writeFile(at('agents/code-reviewer.md'), roleText);
  await writeFile(at('prompt.txt'), 'review this diff');
  await writeFile(at('token'), `${fileValue}\n`);
  await chmod(at('token'), 0o600);
  await writeFile(
    at('runner.json'),
    JSON.stringify({
      permissionMode: 'auto',
      maxTurns: 7,
      ...(tokenFile ? { gate: { claudeTokenFile: at('token') } } : {}),
      ...config,
    }),
  );
  if (roleRoutingText !== undefined) {
    await writeFile(at('subagent-routing.json'), roleRoutingText);
  }
  await writeFile(at('events'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  await writeFile(
    at('fake.mjs'),
    `import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
writeFileSync(${JSON.stringify(at('seen.json'))}, JSON.stringify({
  argv: process.argv.slice(2),
  prompt: readFileSync(0, 'utf8'),
  names: Object.keys(process.env),
  token: token === undefined ? null : createHash('sha256').update(token).digest('hex'),
}));
process.stdout.write(readFileSync(${JSON.stringify(at('events'))}, 'utf8'));
process.exitCode = ${exitCode};
${hold ? 'setInterval(() => {}, 1000);' : ''}
`,
  );
  await writeFile(
    at('preload.mjs'),
    `import { createRequire, syncBuiltinESMExports } from 'node:module';
const cp = createRequire(import.meta.url)('node:child_process');
const spawn = cp.spawn;
cp.spawn = (command, args, options) => command === 'claude'
  ? spawn(${missingClaude ? "'/no/such/claude'" : 'process.execPath'}, [${JSON.stringify(at('fake.mjs'))}, ...args], options)
  : spawn(command, args, options);
syncBuiltinESMExports();
`,
  );
  const reviewArgs = [
    reviewer,
    'review',
    ...['--role', role, '--agents-dir', at('agents'), '--config', at('runner.json')],
    ...['--prompt-file', at('prompt.txt'), '--head', HEAD, '--out', at('out.json')],
  ];
  const run = (args: string[] = reviewArgs, cwd?: string) =>
    new Promise<{ code: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        args,
        {
          timeout: 12_000,
          cwd,
          env: {
            ...process.env,
            NODE_OPTIONS: `--import=${pathToFileURL(at('preload.mjs')).href}`,
            CLAUDE_CODE_OAUTH_TOKEN: ambientValue,
            RIG_RUN_DIR: at('gate-run'),
            RIG_OPENCODE_ATTEMPT_DIR: at('executor-attempt'),
            CLAUDE_PROJECT_DIR: at('executor-project'),
          },
        },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
      );
    });
  const json = async (name: string) => JSON.parse(await readFile(at(name), 'utf8'));
  return { dir, at, run, json, reviewArgs };
};

describe('RP-620 — a reviewer runs as its own Claude process', () => {
  it('starts the named role with the configured turns, and records its answer', async () => {
    const f = await setup();

    expect(await f.run()).toEqual({ code: 0, output: '' });

    const seen = await f.json('seen.json');
    const after = (flag: string) => seen.argv[seen.argv.indexOf(flag) + 1];
    expect(seen.argv).toContain('-p');
    expect(after('--agent')).toBe('code-reviewer');
    expect(after('--max-turns')).toBe('7');
    expect(after('--output-format')).toBe('stream-json');
    expect(JSON.parse(after('--mcp-config'))).toEqual({ mcpServers: {} });
    for (const flag of ['--model', '--resume', '--continue']) expect(seen.argv).not.toContain(flag);
    expect(seen.prompt).toBe('review this diff');
    expect(await f.json('out.json')).toEqual({
      role: 'code-reviewer',
      headSha: HEAD,
      text: 'the review text',
      model: PIN,
      usage: { input: 11, output: 22, cacheRead: 3, cacheCreation: 4 },
    });
  });

  it('gives the reviewer the gate token, not the ambient one, and nothing naming the run', async () => {
    const f = await setup();
    await f.run();

    const seen = await f.json('seen.json');
    expect(seen.token).toBe(sha256(fileValue));
    for (const name of ['RIG_RUN_DIR', 'RIG_OPENCODE_ATTEMPT_DIR', 'CLAUDE_PROJECT_DIR'])
      expect(seen.names).not.toContain(name);
    for (const name of await readdir(f.dir)) {
      if (name === 'token' || name === 'agents') continue;
      expect(await readFile(f.at(name), 'utf8'), name).not.toContain(fileValue);
    }
  });

  it('gives the reviewer no token when gate.claudeTokenFile is not set', async () => {
    const f = await setup({ tokenFile: false });
    expect((await f.run()).code).toBe(0);
    expect((await f.json('seen.json')).token).toBeNull();
  });

  it('gives the Claude executor no gate token', async () => {
    const f = await setup();
    const result = await f.run([
      executor,
      'exec',
      ...['--attempt-dir', f.dir, '--config', f.at('runner.json')],
      ...['--prompt-file', f.at('prompt.txt')],
    ]);
    expect(result.code).toBe(0);
    expect((await f.json('seen.json')).token).toBeNull();
  });
});

describe('RP-620 — a reviewer is refused before it starts', () => {
  it.each<[string, Options, string]>([
    ['an unknown role', { role: 'nobody' }, 'role'],
    ['a role with a path separator', { role: 'x/../code-reviewer' }, 'role'],
    ['a role named ..', { role: '..' }, 'role'],
    ['a role read as a flag', { role: '--resume' }, 'role'],
    ['a role with an unclosed header', { roleText: `---\nname: x\n\nmodel: ${PIN}\n` }, 'model'],
    ['a role with no model pin', { roleText: '---\nname: x\n---\nmodel: body\n' }, 'model'],
    ['an invalid config', { config: { maxTurns: 0 } }, 'invalid-max-turns'],
    ['a missing token file', { config: { gate: { claudeTokenFile: '/no/such' } } }, 'gate.claude'],
    [
      'RP-603 — an invalid subagent-routing.json beside runner.json',
      { roleRoutingText: '{not json' },
      'role-routing-invalid',
    ],
    [
      'RP-603 — an executor declared in both runner.json and the role file',
      {
        config: { harness: 'opencode', opencodeModel: 'opencode/x' },
        roleRoutingText: JSON.stringify({
          schemaVersion: 2,
          roles: { executor: { opencode: { model: 'opencode/x' } } },
        }),
      },
      'executor-declared-twice',
    ],
  ])('%s', async (_name, options, message) => {
    const f = await setup(options);
    const result = await f.run();
    expect(result.code).toBe(2);
    expect(result.output).toContain(message);
    expect(existsSync(f.at('seen.json'))).toBe(false);
    expect(existsSync(f.at('out.json'))).toBe(false);
  });

  it('a token file others can read, named as gate.claudeTokenFile', async () => {
    const f = await setup();
    await chmod(f.at('token'), 0o644);
    const result = await f.run();
    expect(result.code).toBe(2);
    expect(result.output).toContain('gate.claudeTokenFile must be readable by its owner only');
    expect(result.output).not.toContain(fileValue);
    expect(existsSync(f.at('seen.json'))).toBe(false);
  });
});

const spent = { input: 11, output: 22, cacheRead: 3, cacheCreation: 4 };
const step = (id: string, output: number) => ({
  type: 'assistant',
  message: { id, usage: { input_tokens: 1, output_tokens: output } },
});

describe('RP-620 — anything but a clean answer from the pinned model is incomplete', () => {
  it.each<[string, Options, string, unknown]>([
    ['another model', { events: [init('claude-sonnet-5'), answer('ok')] }, 'model-mismatch', spent],
    [
      'another model in a second init',
      { events: [init(), init('claude-sonnet-5'), answer('ok')] },
      'model-mismatch',
      spent,
    ],
    ['no init event', { events: [answer('ok')] }, 'no-init', spent],
    [
      'an MCP server',
      { events: [init(PIN, [{ name: 'x' }]), answer('ok')] },
      'untrusted-init',
      spent,
    ],
    ['a non-zero exit', { exitCode: 1 }, 'claude-exit', spent],
    ['a claude that does not start', { missingClaude: true }, 'claude-not-started', null],
    ['no result and no steps', { events: [init()] }, 'no-answer', null],
    [
      'no result after two steps',
      { events: [init(), step('a', 5), step('a', 6), step('b', 7)] },
      'no-answer',
      { input: 2, output: 13, cacheRead: 0, cacheCreation: 0, partial: true },
    ],
    ['a blank result', { events: [init(), answer(' \n')] }, 'no-answer', spent],
    [
      'an error result',
      { events: [init(), answer('ok', { subtype: 'error_max_turns' })] },
      'no-answer',
      spent,
    ],
    ['is_error', { events: [init(), answer('ok', { is_error: true })] }, 'no-answer', spent],
    [
      'the token in the text',
      { events: [init(), answer(`x ${fileValue} y`)] },
      'token-in-answer',
      spent,
    ],
  ])('%s, with the usage seen', async (_name, options, reason, usage) => {
    const f = await setup(options);
    expect((await f.run()).code).toBe(0);
    expect(await f.json('out.json')).toEqual({
      role: 'code-reviewer',
      headSha: HEAD,
      result: 'incomplete',
      reason,
      usage,
    });
  });

  it('a stream line over the size bound is skipped, and the answer after it is kept', async () => {
    const big = { type: 'user', text: 'x'.repeat(200_000) };
    const f = await setup({ events: [init(), big, answer('ok')] });
    await f.run();
    expect((await f.json('out.json')).text).toBe('ok');
  });

  it('takes the pin from --agents-dir and does not compare the role file it runs beside', async () => {
    const f = await setup();
    await mkdir(f.at('.claude/agents'), { recursive: true });
    await writeFile(f.at('.claude/agents/code-reviewer.md'), '---\nmodel: other\n---\n');
    expect(await f.run(f.reviewArgs, f.dir)).toEqual({ code: 0, output: '' });
    expect(await f.json('out.json')).toMatchObject({ text: 'the review text', model: PIN });
  });

  it('a reviewer killed on its time limit leaves an incomplete record with the usage seen', async () => {
    const f = await setup({ hold: true });
    await mkdir(f.at('gate-run'));
    await f.run([
      checkRun,
      ...['--name', 'reviewer', '--timeout', '2', '--grace', '1', '--'],
      process.execPath,
      ...f.reviewArgs,
    ]);
    expect(existsSync(f.at('seen.json'))).toBe(true);
    expect(await f.json('out.json')).toEqual({
      role: 'code-reviewer',
      headSha: HEAD,
      result: 'incomplete',
      reason: 'no-answer',
      usage: spent,
    });
    expect(existsSync(f.at('out.json.tmp'))).toBe(false);
  });
});

describe('RP-620 — starts correctly when the path to it crosses a symlinked directory', () => {
  it('still runs its CLI through a symlink this test creates itself, independent of the host tmpdir', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const f = await setup();
    const linkDir = f.at('scripts-link');
    await symlink(scripts, linkDir, 'dir');
    const reviewerViaSymlink = path.join(linkDir, 'runner', 'reviewer-dispatch.mjs');
    const args = [
      reviewerViaSymlink,
      'review',
      ...[
        '--role',
        'code-reviewer',
        '--agents-dir',
        f.at('agents'),
        '--config',
        f.at('runner.json'),
      ],
      ...['--prompt-file', f.at('prompt.txt'), '--head', HEAD, '--out', f.at('out.json')],
    ];

    expect(await f.run(args)).toEqual({ code: 0, output: '' });

    expect(existsSync(f.at('seen.json'))).toBe(true);
    expect(await f.json('out.json')).toMatchObject({ role: 'code-reviewer', headSha: HEAD });
  });
});
