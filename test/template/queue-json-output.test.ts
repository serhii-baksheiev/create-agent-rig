import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';
import { filesBelow } from '../helpers/scan-exclusions.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const queueCli = path.join(
  repoRoot,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'scripts',
  'queue',
  'index.mjs',
);

type Ticket = {
  id: string;
  title: string;
  state: string;
  tier: string;
};

type ListResult = {
  tickets: Ticket[];
  ticket: Ticket | null;
  skipped: unknown[];
};

type ChildResult = {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
};

let fixtureParent: string;

beforeAll(async () => {
  fixtureParent = await mkdtemp(path.join(tmpdir(), 'queue-json-output-'));
});

afterAll(async () => {
  await removeFixture(fixtureParent);
});

const runList = (cwd: string, configPath: string, runDir: string): Promise<ChildResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [queueCli, 'list', '--json', '--config', configPath], {
      cwd,
      env: { ...process.env, RIG_RUN_DIR: runDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });

const project = async (plan: string, config = '{"adapter":"plan-md"}') => {
  const dir = await mkdtemp(path.join(fixtureParent, 'project-'));
  const claude = path.join(dir, '.claude');
  const runDir = path.join(dir, 'run-evidence');
  await mkdir(claude, { recursive: true });
  await mkdir(runDir);
  const configPath = path.join(claude, 'queue.json');
  await writeFile(path.join(dir, 'PLAN.md'), plan);
  await writeFile(configPath, config);
  return { dir, configPath, runDir };
};

const agentQueue = (items: string[]): string =>
  `# Queue\n\n## Agent queue\n\n${items.map((item) => `- ${item}`).join('\n')}\n\n## Operator queue\n`;

const readonlySnapshot = async (dir: string, configPath: string, runDir: string) => ({
  files: (await filesBelow(dir, dir, { extension: '' }))
    .map((file) => path.relative(dir, file))
    .sort(),
  rootEntries: (await readdir(dir)).sort(),
  claudeEntries: (await readdir(path.dirname(configPath))).sort(),
  runEntries: (await readdir(runDir)).sort(),
  plan: await readFile(path.join(dir, 'PLAN.md'), 'utf8'),
  config: await readFile(configPath, 'utf8'),
});

describe('queue list --json stdout', () => {
  it('streams a complete large queue document with its public selection shape and source order', async () => {
    const count = 128;
    const padding = 'x'.repeat(32 * 1024);
    const first = 'ordinary café 東京';
    const items = [
      first,
      ...Array.from({ length: count - 1 }, (_, index) => `entry ${index + 2} ${padding}`),
    ];
    const { dir, configPath, runDir } = await project(agentQueue(items));
    const before = await readonlySnapshot(dir, configPath, runDir);

    const result = await runList(dir, configPath, runDir);

    expect(result.code, result.stderr.toString('utf8')).toBe(0);
    // Parse the bytes received from the native child before rendering or otherwise
    // inspecting them: this is the pipe boundary `process.exit()` used to cut off.
    const listed = JSON.parse(result.stdout.toString('utf8')) as ListResult;
    expect(listed).toMatchObject({
      ticket: { id: '1', title: first, state: 'open', tier: 'normal' },
      skipped: [],
    });
    expect(listed.tickets).toHaveLength(count);
    expect(listed.tickets.map((ticket) => ticket.id)).toEqual(
      Array.from({ length: count }, (_, index) => String(index + 1)),
    );
    expect(listed.tickets.map((ticket) => ticket.title)).toEqual(items);
    expect(listed.tickets.map((ticket) => ticket.state)).toEqual(Array(count).fill('open'));
    expect(listed.tickets.map((ticket) => ticket.tier)).toEqual(Array(count).fill('normal'));
    expect(listed.tickets.at(-1)).toMatchObject({
      id: String(count),
      state: 'open',
      tier: 'normal',
    });

    // `list` selects for reporting only. It must not enter the SELECT/claim or
    // run-journal paths even when a run directory was explicitly declared.
    // The canonical scanner inventories files; fixed listings also catch empty
    // state, claim, or journal directories. Direct reads catch in-place changes.
    expect(await readonlySnapshot(dir, configPath, runDir)).toEqual(before);
  });

  it('keeps the ordinary one-item JSON response available to callers', async () => {
    const { dir, configPath, runDir } = await project(agentQueue(['ordinary café 東京']));

    const result = await runList(dir, configPath, runDir);

    expect(result.code, result.stderr.toString('utf8')).toBe(0);
    const listed = JSON.parse(result.stdout.toString('utf8')) as ListResult;
    expect(listed).toMatchObject({
      tickets: [{ id: '1', title: 'ordinary café 東京', state: 'open', tier: 'normal' }],
      ticket: { id: '1' },
      skipped: [],
    });
  });

  it('keeps malformed queue configuration as an error with no JSON success response', async () => {
    const { dir, configPath, runDir } = await project(agentQueue(['ordinary item']), '{');

    const result = await runList(dir, configPath, runDir);

    expect(result.code).toBe(1);
    expect(result.stdout).toHaveLength(0);
    expect(result.stderr.toString('utf8')).toMatch(/not valid JSON/i);
  });
});
