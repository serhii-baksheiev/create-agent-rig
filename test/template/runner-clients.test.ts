import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const clientsModuleUrl = pathToFileURL(path.join(runnerDir, 'clients.mjs')).href;
const load = () => import(clientsModuleUrl);

const CLAUDE_CONFIG = {
  harness: 'claude' as const,
  permissionMode: 'acceptEdits' as const,
  allowedTools: [] as string[],
  maxTurns: 10,
  maxBudgetUsd: null,
};

const OPENCODE_CONFIG = {
  harness: 'opencode' as const,
  opencodeModel: 'opencode/gpt-5',
  maxTurns: 10,
  maxBudgetUsd: null,
};

describe('RP-620 clientOf — selection, including the refusals', () => {
  it.each([
    ['absent', {}],
    ['null', { harness: null }],
    ['the literal claude', { harness: 'claude' }],
  ])('selects the claude client when harness is %s', async (_label, config) => {
    const { clientOf } = await load();
    expect(clientOf(config).harness).toEqual('claude');
  });

  it("selects the opencode client when harness is 'opencode'", async () => {
    const { clientOf } = await load();
    expect(clientOf({ harness: 'opencode' }).harness).toEqual('opencode');
  });

  it('throws naming the value for an unrecognised harness', async () => {
    const { clientOf } = await load();
    expect(() => clientOf({ harness: 'bogus-harness' })).toThrow(/bogus-harness/);
  });

  it("throws naming the value for the inherited name 'constructor'", async () => {
    const { clientOf } = await load();
    expect(() => clientOf({ harness: 'constructor' })).toThrow(/constructor/);
  });

  it("throws naming the value for the inherited name '__proto__'", async () => {
    const { clientOf } = await load();
    expect(() => clientOf({ harness: '__proto__' })).toThrow(/__proto__/);
  });
});

describe('RP-620 client — frozen shape, dispatch script', () => {
  it('the claude client is frozen and its dispatch script exists relative to runner/', async () => {
    const { clientOf } = await load();
    const client = clientOf(CLAUDE_CONFIG);

    expect(Object.isFrozen(client)).toEqual(true);
    expect(client.dispatchScript).toEqual('./claude-dispatch.mjs');
    expect(existsSync(path.join(runnerDir, client.dispatchScript))).toEqual(true);
  });

  it('the opencode client is frozen and its dispatch script exists relative to runner/', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    expect(Object.isFrozen(client)).toEqual(true);
    expect(client.dispatchScript).toEqual('./opencode-dispatch.mjs');
    expect(existsSync(path.join(runnerDir, client.dispatchScript))).toEqual(true);
  });
});

describe('RP-620 client.buildPrompt — independent literal expectation', () => {
  // Deliberately a second, hand-written copy of claude-dispatch.mjs's
  // buildPrompt body rather than an import of it — an import-and-compare
  // would only prove the wrapper calls through, never that the wrapped text
  // is still this text (invariants.md, "the independent-oracle invariant").
  const expectedBasePrompt = (item: string, branch: string): string =>
    [
      item,
      `You are already working in the owned current branch ${branch}. Work only in this checkout.`,
      'Follow the project TDD workflow for your change, running only your own focused checks in the foreground. Never start a background task and never end a turn waiting on one: in this print-mode session nothing resumes you. Do not run the full test suite — the runner runs the outside checks itself once you have pushed, when the project configures them; without a configured list the attempt is reported unchecked, never passed. After your focused checks pass, commit the task changes and push the current branch to origin in the foreground, then stop.',
      'For a selected Agent queue item, remove only its selected line from PLAN.md on the attempt branch. Preserve other Agent queue items and the main PLAN.md in the main checkout.',
      'Do not open a pull request, run a review gate, merge, claim, relabel, or close the item. Do not modify the default branch or the main checkout.',
    ].join('\n\n');

  it('the claude client prompt is exactly the shared base prompt', async () => {
    const { clientOf } = await load();
    const client = clientOf(CLAUDE_CONFIG);

    expect(client.buildPrompt('do the thing', 'runner/attempt-1')).toEqual(
      expectedBasePrompt('do the thing', 'runner/attempt-1'),
    );
  });

  it('the opencode client prompt appends the closed-tool-set addendum to the shared base prompt', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    const expected =
      `${expectedBasePrompt('do the thing', 'runner/attempt-1')}\n\nOnly these tools exist in this session: ` +
      'read, shell, write, edit, subagent. A call to any other tool ends the attempt: there is no glob, grep, ' +
      'list, skill, task or todo tool, so find and list files with shell.';

    expect(client.buildPrompt('do the thing', 'runner/attempt-1')).toEqual(expected);
  });
});

describe('RP-620 client.effectStarted — exactly the object runner.mjs records today', () => {
  it('the claude client records harness, permissionMode, a 64-hex argvDigest and maxTurns', async () => {
    const { clientOf } = await load();
    const client = clientOf(CLAUDE_CONFIG);

    const started = client.effectStarted(CLAUDE_CONFIG, '/tmp/example-attempt');

    expect(started.harness).toEqual('claude');
    expect(started.permissionMode).toEqual('acceptEdits');
    expect(started.maxTurns).toEqual(10);
    expect(started.argvDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(started).sort()).toEqual(
      ['argvDigest', 'harness', 'maxTurns', 'permissionMode'].sort(),
    );
  });

  it("the claude client's argvDigest changes when maxTurns changes", async () => {
    const { clientOf } = await load();
    const client = clientOf(CLAUDE_CONFIG);

    const a = client.effectStarted(CLAUDE_CONFIG, '/tmp/example-attempt');
    const b = client.effectStarted({ ...CLAUDE_CONFIG, maxTurns: 11 }, '/tmp/example-attempt');

    expect(a.argvDigest).not.toEqual(b.argvDigest);
  });

  it('the opencode client records harness, a 64-hex argvDigest and maxTurns, never permissionMode', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    const started = client.effectStarted(OPENCODE_CONFIG, '/tmp/example-attempt');

    expect(started.harness).toEqual('opencode');
    expect(started.maxTurns).toEqual(10);
    expect(started.argvDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(started).sort()).toEqual(['argvDigest', 'harness', 'maxTurns'].sort());
  });

  it("the opencode client's argvDigest changes when the model changes", async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    const a = client.effectStarted(OPENCODE_CONFIG, '/tmp/example-attempt');
    const b = client.effectStarted(
      { ...OPENCODE_CONFIG, opencodeModel: 'opencode/gpt-5-mini' },
      '/tmp/example-attempt',
    );

    expect(a.argvDigest).not.toEqual(b.argvDigest);
  });

  it('the opencode argv carries no turn limit, so only the maxTurns field changes with it', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    const a = client.effectStarted(OPENCODE_CONFIG, '/tmp/example-attempt');
    const b = client.effectStarted({ ...OPENCODE_CONFIG, maxTurns: 11 }, '/tmp/example-attempt');

    expect(b.argvDigest).toEqual(a.argvDigest);
    expect(b.maxTurns).toBe(11);
  });
});

describe('RP-620 client.ceilingCheck — each client accepts only its own usage shape', () => {
  it('the claude client reads a result-shaped usage under the ceiling; the opencode client calls the same usage unknown', async () => {
    const { clientOf } = await load();
    const usage = { source: 'result', numTurns: 1, outputIsLowerBound: false };
    const config = { maxTurns: 10, maxBudgetUsd: null };

    expect(clientOf(CLAUDE_CONFIG).ceilingCheck(usage, config)).toEqual({
      exceeded: false,
      reason: null,
    });
    expect(clientOf(OPENCODE_CONFIG).ceilingCheck(usage, config)).toEqual({
      exceeded: true,
      reason: 'usage-unknown',
    });
  });

  it('the opencode client reads a steps-shaped usage under the ceiling; the claude client calls the same usage unknown', async () => {
    const { clientOf } = await load();
    const usage = { source: 'steps', numTurns: 1, costUsd: 0 };
    const config = { maxTurns: 10, maxBudgetUsd: null };

    expect(clientOf(OPENCODE_CONFIG).ceilingCheck(usage, config)).toEqual({
      exceeded: false,
      reason: null,
    });
    expect(clientOf(CLAUDE_CONFIG).ceilingCheck(usage, config)).toEqual({
      exceeded: true,
      reason: 'usage-unknown',
    });
  });

  it('the claude client reports max-turns-exceeded past its own ceiling', async () => {
    const { clientOf } = await load();
    const usage = { source: 'result', numTurns: 11, outputIsLowerBound: false };
    const config = { maxTurns: 10, maxBudgetUsd: null };

    expect(clientOf(CLAUDE_CONFIG).ceilingCheck(usage, config)).toEqual({
      exceeded: true,
      reason: 'max-turns-exceeded',
    });
  });

  it('the opencode client reports max-turns-exceeded past its own ceiling', async () => {
    const { clientOf } = await load();
    const usage = { source: 'steps', numTurns: 11, costUsd: 0 };
    const config = { maxTurns: 10, maxBudgetUsd: null };

    expect(clientOf(OPENCODE_CONFIG).ceilingCheck(usage, config)).toEqual({
      exceeded: true,
      reason: 'max-turns-exceeded',
    });
  });
});

describe('RP-620 client.digestMissing — the hold recorded when the dispatcher left no digest', () => {
  it('the claude client always holds digest-unreadable, independent of any checkResult', async () => {
    const { clientOf } = await load();
    const client = clientOf(CLAUDE_CONFIG);

    expect(client.digestMissing(undefined)).toEqual({
      outcome: 'hold',
      reason: 'digest-unreadable',
    });
    expect(client.digestMissing({ tail: 'opencode-timeout' })).toEqual({
      outcome: 'hold',
      reason: 'digest-unreadable',
    });
  });

  it('the opencode client holds opencode-hold with a null dispatcherReason when checkResult carries no tail', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    expect(client.digestMissing({})).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('the opencode client reads the last non-empty line through trailing blank lines', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    expect(client.digestMissing({ tail: 'opencode-timeout\n\n\n' })).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: 'opencode-timeout',
    });
  });

  it('the opencode client reads null when the actual last non-empty line does not match, even after an earlier matching line', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    expect(client.digestMissing({ tail: 'opencode-timeout\nsome other unrelated output' })).toEqual(
      {
        outcome: 'hold',
        reason: 'opencode-hold',
        dispatcherReason: null,
      },
    );
  });

  it('the opencode client reads a null dispatcherReason from a null checkResult', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);

    expect(client.digestMissing(null)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });
});

describe('RP-689 client.digestMissing — usage read from a held-session.json in attemptDir', () => {
  const tempRoots: string[] = [];
  afterEach(async () => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir) await removeFixture(dir);
    }
  });
  const attemptDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rig-clients-held-session-'));
    tempRoots.push(dir);
    return dir;
  };
  const writeHeldSession = (dir: string, content: string) =>
    writeFile(path.join(dir, 'held-session.json'), content, 'utf8');

  it('adds usage from a valid held-session.json whose usage carries source: "steps"', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    const usage = { source: 'steps', numTurns: 2, costUsd: 0.25 };
    await writeHeldSession(dir, JSON.stringify({ usage }));

    expect(client.digestMissing({ tail: 'opencode-timeout' }, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: 'opencode-timeout',
      usage,
    });
  });

  it.each([
    [
      'an unknown field, a string, a null and an overflowing number beside known ones',
      '{"usage":{"source":"steps","input":7,"output":"9","reasoning":null,"costUsd":1e999,"note":"x","numTurns":2}}',
      { source: 'steps', input: 7, numTurns: 2 },
    ],
    [
      'every other field when the source is "none"',
      '{"usage":{"source":"none","input":7,"note":"x"}}',
      { source: 'none' },
    ],
  ])('drops %s', async (_title, content, usage) => {
    const { clientOf } = await load();
    const dir = await attemptDir();
    await writeHeldSession(dir, content);

    expect(clientOf(OPENCODE_CONFIG).digestMissing({ tail: 'opencode-timeout' }, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: 'opencode-timeout',
      usage,
    });
  });

  it('adds usage from a valid held-session.json whose usage carries source: "none"', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    const usage = { source: 'none' };
    await writeHeldSession(dir, JSON.stringify({ usage }));

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
      usage,
    });
  });

  it('adds no usage field when attemptDir carries no held-session.json at all', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('adds no usage field when held-session.json is not valid JSON', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    await writeHeldSession(dir, 'not-json-at-all');

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('adds no usage field when held-session.json carries no usage key at all', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    await writeHeldSession(dir, JSON.stringify({ reason: 'opencode-child-exit-1' }));

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('adds no usage field when usage is a string rather than an object', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    await writeHeldSession(dir, JSON.stringify({ usage: 'steps' }));

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('adds no usage field when usage.source is neither "steps" nor "none"', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    await writeHeldSession(dir, JSON.stringify({ usage: { source: 'bogus' } }));

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('adds no usage field when held-session.json is a symlink', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    const realFile = path.join(dir, 'held-session-real.json');
    await writeFile(realFile, JSON.stringify({ usage: { source: 'none' } }), 'utf8');
    await symlink(realFile, path.join(dir, 'held-session.json'));

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('adds no usage field when held-session.json is over 64 KiB, even with otherwise-valid usage JSON', async () => {
    const { clientOf } = await load();
    const client = clientOf(OPENCODE_CONFIG);
    const dir = await attemptDir();
    const usage = { source: 'steps', numTurns: 1 };
    await writeHeldSession(dir, JSON.stringify({ usage, padding: 'x'.repeat(70 * 1024) }));

    expect(client.digestMissing({}, dir)).toEqual({
      outcome: 'hold',
      reason: 'opencode-hold',
      dispatcherReason: null,
    });
  });

  it('the claude client ignores attemptDir entirely, even one carrying a valid held-session.json', async () => {
    const { clientOf } = await load();
    const client = clientOf(CLAUDE_CONFIG);
    const dir = await attemptDir();
    await writeHeldSession(dir, JSON.stringify({ usage: { source: 'steps', numTurns: 1 } }));

    expect(client.digestMissing(undefined, dir)).toEqual({
      outcome: 'hold',
      reason: 'digest-unreadable',
    });
    expect(client.digestMissing({ tail: 'opencode-timeout' }, dir)).toEqual({
      outcome: 'hold',
      reason: 'digest-unreadable',
    });
  });
});

describe('RP-620 runner.mjs no longer compares the harness', () => {
  it('the template source carries no harness === or harness !== comparison', () => {
    const source = readFileSync(path.join(runnerDir, 'runner.mjs'), 'utf8');

    expect(source).not.toContain('harness ===');
    expect(source).not.toContain('harness !==');
  });
});

describe('RP-620 layers.json lists the new client module in the runner layer', () => {
  it('names .claude/scripts/runner/clients.mjs in the runner layer', () => {
    const manifest = JSON.parse(
      readFileSync(path.join(universal, 'layers.json'), 'utf8'),
    ) as Record<string, string[]>;

    expect(manifest.runner).toContain('.claude/scripts/runner/clients.mjs');
  });
});
