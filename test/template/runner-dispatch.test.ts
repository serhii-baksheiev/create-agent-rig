import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 group G2 (argv) and G3 (init check) — `runner/claude-dispatch.mjs`
 * (plan section 1, "scripts/runner/claude-dispatch.mjs"). This module does
 * not exist yet; every test here imports it fresh, inside the test body, so
 * one missing-module failure never hides the others.
 *
 * Pinned surface this file requires:
 *   buildClaudeArgv(config, { mcpConfigPath }) -> string[]
 *     (throws an Error whose message is 'invalid-permission-mode' when
 *     config.permissionMode is anything other than 'acceptEdits' or 'auto' —
 *     this is the dispatch builder's own defence in depth, independent of
 *     `loadRunnerConfig`'s refusal of the same shape)
 *   argvDigest(argv: string[]) -> string
 *   inspectInit(event, allowedServers: string[]) ->
 *     { trusted: boolean, servers: string[], count: number }
 *
 * MCP isolation (controller decision, Jira RP-619 c25567): the dispatch argv
 * carries `--setting-sources project,local --strict-mcp-config --mcp-config
 * <path to a file containing {"mcpServers":{}}>` as defence in depth; the
 * init-event check below is the mechanism that actually decides trust.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const dispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'claude-dispatch.mjs')).href;
const load = () => import(dispatchModuleUrl);

/** A validated runner.json shape (loadRunnerConfig's own output shape, G1). */
const CONFIG = {
  permissionMode: 'acceptEdits' as const,
  allowedTools: ['Edit', 'Write', 'Bash(git status:*)'],
  timeoutS: 600,
  graceS: 20,
  maxTurns: 10,
  maxBudgetUsd: null,
  checkTimeoutS: 300,
  maxAttemptsPerRun: 1,
  allowedMcpServers: [] as string[],
  allow: [] as string[],
};

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

/** A real file holding the empty MCP server set the controller's decision names. */
const emptyMcpConfigPath = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rig-runner-dispatch-'));
  tempRoots.push(dir);
  const file = path.join(dir, 'mcp-empty.json');
  await writeFile(file, JSON.stringify({ mcpServers: {} }), 'utf8');
  return file;
};

describe('RP-619 G2 — buildClaudeArgv assembles the dispatch argv by hand-written contract', () => {
  it('argv carries print-mode -p without raw prompt text, stream-json --verbose, --max-turns, the permission mode, the allowlist and the empty MCP config', async () => {
    const { buildClaudeArgv } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    const rawPrompt = 'private tracker text must travel over stdin only';
    const argv = buildClaudeArgv(CONFIG, { mcpConfigPath });

    expect(argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--max-turns',
      '10',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Edit',
      'Write',
      'Bash(git status:*)',
      '--setting-sources',
      'project,local',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfigPath,
    ]);
    expect(argv.join('\u0000')).not.toContain(rawPrompt);
  });
});

describe('RP-619 G2 — buildClaudeArgv refuses an unsafe permission mode, whatever the config says', () => {
  it('argv never contains bypassPermissions or a dangerously-skip flag, whatever the config says', async () => {
    const { buildClaudeArgv } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    // 1. the mode the spec names as forbidden
    expect(() =>
      buildClaudeArgv({ ...CONFIG, permissionMode: 'bypassPermissions' }, { mcpConfigPath }),
    ).toThrow('invalid-permission-mode');

    // 2. a nonsense value shaped like a flag rather than a mode name
    expect(() =>
      buildClaudeArgv(
        { ...CONFIG, permissionMode: '--dangerously-skip-permissions' },
        { mcpConfigPath },
      ),
    ).toThrow('invalid-permission-mode');

    // 3. a valid mode alongside an extra field trying to smuggle the same
    // intent in under a different key — buildClaudeArgv reads only the
    // closed set of config keys, so this key is never consulted and the
    // resulting argv is the same as if it had not been present at all.
    const argv = buildClaudeArgv(
      { ...CONFIG, permissionMode: 'acceptEdits', dangerouslySkipPermissions: true },
      { mcpConfigPath },
    );
    const joined = argv.join(' ');
    expect(joined).not.toContain('bypassPermissions');
    expect(joined).not.toContain('dangerously-skip');
  });
});

describe('RP-619 G2 — buildClaudeArgv never emits a bare --allowedTools with nothing after it', () => {
  it('argv omits --allowedTools when the allowlist is empty, and never lets the next flag become its value', async () => {
    const { buildClaudeArgv } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    const argv = buildClaudeArgv({ ...CONFIG, allowedTools: [] }, { mcpConfigPath });

    // Full hand-written argv, so neither an empty-string placeholder nor a
    // bare flag that swallows `--setting-sources` as its value can pass.
    expect(argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--max-turns',
      '10',
      '--permission-mode',
      'acceptEdits',
      '--setting-sources',
      'project,local',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfigPath,
    ]);
  });
});

describe('RP-619 G2 — buildClaudeArgv carries --max-budget-usd only for a positive number', () => {
  it('argv carries --max-budget-usd only when maxBudgetUsd is set to a positive number', async () => {
    const { buildClaudeArgv } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();
    const baseline = buildClaudeArgv(CONFIG, { mcpConfigPath });

    // Positive: the flag and its value appear, and removing that pair
    // reproduces the baseline argv exactly — pins presence without
    // dictating position.
    const withBudget = buildClaudeArgv({ ...CONFIG, maxBudgetUsd: 2.5 }, { mcpConfigPath });
    const flagIndex = withBudget.indexOf('--max-budget-usd');
    expect(flagIndex).not.toBe(-1);
    expect(withBudget[flagIndex + 1]).toBe('2.5');
    const withoutPair = [...withBudget.slice(0, flagIndex), ...withBudget.slice(flagIndex + 2)];
    expect(withoutPair).toEqual(baseline);

    // Non-positive and absent: the flag never appears.
    for (const maxBudgetUsd of [null, 0, -5]) {
      const argv = buildClaudeArgv({ ...CONFIG, maxBudgetUsd }, { mcpConfigPath });
      expect(argv).not.toContain('--max-budget-usd');
    }
  });
});

describe('RP-619 G2 — argvDigest is a stable, independent fingerprint of one argv array', () => {
  it('argvDigest is stable for one argv and differs for another', async () => {
    const { buildClaudeArgv, argvDigest } = await load();
    const mcpConfigPath = await emptyMcpConfigPath();

    const sameOne = buildClaudeArgv(CONFIG, { mcpConfigPath });
    const sameTwo = buildClaudeArgv(CONFIG, { mcpConfigPath });
    const different = buildClaudeArgv({ ...CONFIG, maxTurns: 11 }, { mcpConfigPath });

    expect(argvDigest(sameOne)).toBe(argvDigest(sameTwo));
    expect(argvDigest(sameOne)).not.toBe(argvDigest(different));
  });
});

// Real init-event shape (names, not reduced counts): `mcp_servers` is an
// array of `{ name, status }` objects and `tools` an array of tool-name
// strings — taken from `tools/experiments/rp615/sanitize-check.mjs`'s own
// synthetic fixture, which exercises the same field names a live Claude Code
// `system`/`init` event carries before RP-615's reduction strips them.
const initEvent = (overrides: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'init',
  model: 'claude-opus-5-5',
  permissionMode: 'acceptEdits',
  mcp_servers: [],
  tools: [],
  ...overrides,
});

describe('RP-619 G3 — inspectInit names an MCP server the attempt did not allow', () => {
  it('an init event with an unexpected MCP server is untrusted and names it', async () => {
    const { inspectInit } = await load();

    const event = initEvent({ mcp_servers: [{ name: 'rogue-server', status: 'connected' }] });
    const result = inspectInit(event, []);

    expect(result).toEqual({ trusted: false, servers: ['rogue-server'], count: 1 });
  });
});

describe('RP-619 G3 — inspectInit passes a clean init event', () => {
  it('an init event with no MCP server passes', async () => {
    const { inspectInit } = await load();

    const event = initEvent({ mcp_servers: [] });
    const result = inspectInit(event, []);

    expect(result).toEqual({ trusted: true, servers: [], count: 0 });
  });
});

describe('RP-619 G3 — inspectInit treats an unreadable init signal as untrusted, never as a pass', () => {
  it('a missing init event, a non-init event, or a missing mcp_servers field is untrusted', async () => {
    const { inspectInit } = await load();

    const missing = inspectInit(null, []);
    expect(missing).toEqual({ trusted: false, servers: [], count: 0 });

    const nonInit = inspectInit({ type: 'system', subtype: 'result' }, []);
    expect(nonInit).toEqual({ trusted: false, servers: [], count: 0 });

    const noField = inspectInit({ type: 'system', subtype: 'init' }, []);
    expect(noField).toEqual({ trusted: false, servers: [], count: 0 });
  });
});

describe('RP-619 G3 — inspectInit treats a malformed mcp_servers entry as untrusted, never silently dropped', () => {
  it('an mcp_servers entry without a string name makes the init event untrusted', async () => {
    const { inspectInit } = await load();

    // Each row has exactly one malformed entry (no usable `name`), with
    // nothing else in `mcp_servers` that would independently fail trust.
    // The current implementation filters a malformed entry out of
    // `servers` before checking trust, so an empty `servers` array reads
    // as trusted — exactly the silent-drop this test exists to catch.
    const rows = [[{ status: 'connected' }], ['rogue'], [null], [{ name: 42 }]];

    const trustedFlags = rows.map(
      (mcp_servers) => inspectInit(initEvent({ mcp_servers }), []).trusted,
    );

    expect(trustedFlags).toEqual([false, false, false, false]);
  });
});

// Real `result`-event field names (`usage.{input_tokens,cache_creation_input_tokens,
// cache_read_input_tokens,output_tokens}`, `total_cost_usd`, `num_turns`,
// `subtype`) and `assistant`-event field names (`message.id`, `message.usage`
// with the same four token keys) are taken from
// tools/experiments/rp615/evidence/raw/claude-acceptEdits-allowlist.jsonl —
// hand-reduced here to the fields usageOf reads, dropping session ids,
// `credential_expires_at`, tool inputs and paths the real line also carries.
const resultEvent = (overrides: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  num_turns: 7,
  total_cost_usd: 0.25,
  usage: {
    input_tokens: 12,
    cache_creation_input_tokens: 500,
    cache_read_input_tokens: 3000,
    output_tokens: 150,
  },
  ...overrides,
});

const assistantEvent = (id: string, usage: Record<string, number>) => ({
  type: 'assistant',
  message: { id, usage },
});

describe('RP-619 G4 — usageOf prefers the result event over summing assistant events', () => {
  it('usage comes from the result event when there is one', async () => {
    const { usageOf } = await load();

    // The assistant totals (1+2=3 input, 1+2=3 output) deliberately differ
    // from the result event's totals, so this fails equally whether usageOf
    // always sums assistant events or adds them to the result event instead
    // of reading the result event alone.
    const events = [
      assistantEvent('msg_1', {
        input_tokens: 1,
        cache_creation_input_tokens: 1,
        cache_read_input_tokens: 1,
        output_tokens: 1,
      }),
      assistantEvent('msg_2', {
        input_tokens: 2,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 2,
        output_tokens: 2,
      }),
      resultEvent(),
    ];

    expect(usageOf(events)).toEqual({
      source: 'result',
      input: 12,
      cacheCreation: 500,
      cacheRead: 3000,
      output: 150,
      outputIsLowerBound: false,
      costUsd: 0.25,
      numTurns: 7,
      subtype: 'success',
    });
  });
});

describe('RP-619 G4 — usageOf de-duplicates assistant events by message.id when there is no result event', () => {
  it('with no result event, duplicate assistant message ids count once, tagged stream-partial, output marked as a lower bound', async () => {
    const { usageOf } = await load();

    const msg1Usage = {
      input_tokens: 2,
      cache_creation_input_tokens: 40,
      cache_read_input_tokens: 300,
      output_tokens: 5,
    };
    const msg2Usage = {
      input_tokens: 3,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 20,
      output_tokens: 7,
    };

    // A duplicate id's two entries carry identical usage here, matching
    // what the real stream shows (tools/experiments/rp615's own jsonl: a
    // repeated message.id always repeats its usage unchanged) — so "count
    // once" needs no first-vs-last tie-break. A non-assistant stream event
    // sits between the duplicates, and a third event duplicates msg_1 a
    // second time to prove de-duplication, not just last-wins-over-two.
    const events = [
      assistantEvent('msg_1', msg1Usage),
      { type: 'stream_event', event: { type: 'content_block_delta' } },
      assistantEvent('msg_1', msg1Usage),
      assistantEvent('msg_2', msg2Usage),
      assistantEvent('msg_1', msg1Usage),
    ];

    expect(usageOf(events)).toEqual({
      source: 'stream-partial',
      input: 5,
      cacheCreation: 50,
      cacheRead: 320,
      output: 12,
      outputIsLowerBound: true,
    });
  });
});

describe('RP-619 G4 — usageOf skips an assistant event with an id but no usage, rather than throwing on it', () => {
  it('an assistant event with an id but no usage is skipped, not thrown on', async () => {
    const { usageOf } = await load();

    // `message.usage` is absent on the first event (a real stream can carry
    // an assistant event mid-turn before usage is attached) and present on
    // the second, with no result event, so usageOf must fall into the
    // stream-partial summation path and get past the first entry without
    // throwing.
    const events = [
      { type: 'assistant', message: { id: 'msg_1' } },
      assistantEvent('msg_2', {
        input_tokens: 3,
        cache_creation_input_tokens: 10,
        cache_read_input_tokens: 20,
        output_tokens: 7,
      }),
    ];

    expect(() => usageOf(events)).not.toThrow();
    expect(usageOf(events)).toEqual({
      source: 'stream-partial',
      input: 3,
      cacheCreation: 10,
      cacheRead: 20,
      output: 7,
      outputIsLowerBound: true,
    });
  });
});

describe('RP-619 G4 — usageOf never reports a measured-looking zero when there is nothing to measure', () => {
  it('no events at all is source none, never zero usage that looks measured', async () => {
    const { usageOf } = await load();

    // Literally no events.
    const empty = usageOf([]);
    expect(empty.source).toBe('none');
    for (const field of ['input', 'cacheCreation', 'cacheRead', 'output'] as const) {
      expect(typeof empty[field]).not.toBe('number');
    }

    // The realistic case this title also has to cover: a stream that
    // produced events, but none of them is a result or an assistant event
    // (the killed-after-untrusted-init case, G3) — an implementation that
    // only special-cases `events.length === 0` would wrongly read this as
    // a 0-token stream-partial instead of "nothing to measure".
    const initOnly = usageOf([initEvent()]);
    expect(initOnly.source).toBe('none');
    for (const field of ['input', 'cacheCreation', 'cacheRead', 'output'] as const) {
      expect(typeof initOnly[field]).not.toBe('number');
    }
  });
});

describe('RP-619 G4 — usageOf never turns a missing token field into NaN', () => {
  it('missing token fields count as absent, never NaN', async () => {
    const { usageOf } = await load();

    // Two assistant events, each missing a DIFFERENT token field from its
    // usage object (never the same one), with no result event — so the
    // stream-partial summation has to combine two partial usage objects
    // without `undefined + number` ever reaching a returned field.
    const events = [
      assistantEvent('msg_1', {
        cache_creation_input_tokens: 10,
        cache_read_input_tokens: 20,
        output_tokens: 5,
        // input_tokens missing
      }),
      assistantEvent('msg_2', {
        input_tokens: 3,
        cache_read_input_tokens: 7,
        output_tokens: 2,
        // cache_creation_input_tokens missing
      }),
    ];

    const result = usageOf(events);
    expect(result.source).toBe('stream-partial');
    for (const field of ['input', 'cacheCreation', 'cacheRead', 'output'] as const) {
      expect(Number.isFinite(result[field])).toBe(true);
    }
  });
});

describe('RP-619 G4 — exceedsCeiling (controller decision 9, Jira c25567)', () => {
  it('a turn count over maxTurns or a cost over maxBudgetUsd is reported exceeded; a stream-partial lower bound under the ceiling is ceiling-unverified, not exceeded', async () => {
    const { exceedsCeiling } = await load();

    // Hand-written usage literals throughout — never usageOf's own output —
    // so this test cannot pass merely because usageOf and exceedsCeiling
    // agree with each other.

    // 1. Over maxTurns: exceeded.
    const overTurns = exceedsCeiling(
      { source: 'result', numTurns: 11, costUsd: 0.1, outputIsLowerBound: false },
      { maxTurns: 10, maxBudgetUsd: null },
    );
    expect(overTurns.exceeded).toBe(true);
    expect(typeof overTurns.reason).toBe('string');
    expect(overTurns.reason.length).toBeGreaterThan(0);

    // 2. Over maxBudgetUsd: exceeded.
    const overBudget = exceedsCeiling(
      { source: 'result', numTurns: 3, costUsd: 5.5, outputIsLowerBound: false },
      { maxTurns: 10, maxBudgetUsd: 5 },
    );
    expect(overBudget.exceeded).toBe(true);
    expect(typeof overBudget.reason).toBe('string');
    expect(overBudget.reason.length).toBeGreaterThan(0);

    // 3. A stream-partial lower bound, with no turn count to compare and no
    // budget configured: not exceeded, and the reason names that the
    // ceiling could not be verified — never silently read as a pass.
    const unverified = exceedsCeiling(
      { source: 'stream-partial', output: 100, outputIsLowerBound: true },
      { maxTurns: 10, maxBudgetUsd: null },
    );
    expect(unverified).toEqual({ exceeded: false, reason: 'ceiling-unverified' });

    // 4. Control: a result-sourced usage with a real cost but no budget
    // configured (maxBudgetUsd: null) is not exceeded, and is not reported
    // as unverified either — this catches a `cost > null` comparison
    // (true in JS) and catches "every non-exceeded case says unverified".
    const resultWithinCeiling = exceedsCeiling(
      { source: 'result', numTurns: 3, costUsd: 0.5, outputIsLowerBound: false },
      { maxTurns: 10, maxBudgetUsd: null },
    );
    expect(resultWithinCeiling.exceeded).toBe(false);
    expect(resultWithinCeiling.reason).not.toBe('ceiling-unverified');

    // 5. Boundary: numTurns exactly equal to maxTurns is not exceeded.
    const atBoundary = exceedsCeiling(
      { source: 'result', numTurns: 10, costUsd: 0.1, outputIsLowerBound: false },
      { maxTurns: 10, maxBudgetUsd: null },
    );
    expect(atBoundary.exceeded).toBe(false);
  });
});

describe('RP-619 G4 — exceedsCeiling never reads a usage digest it could not identify as within the ceiling (controller decision 9, Jira c25567)', () => {
  it('usage with source none is never read as within the ceiling', async () => {
    const { exceedsCeiling } = await load();

    // source: 'none' carries no numTurns, no costUsd and no
    // outputIsLowerBound — a missing or unreadable usage digest. Decision 9
    // says this STOPS the runner, so it must never fall through to the
    // "not exceeded, reason: null" default an absent-field reading would hit.
    const result = exceedsCeiling({ source: 'none' }, { maxTurns: 10, maxBudgetUsd: null });

    expect(result).toEqual({ exceeded: true, reason: 'usage-unknown' });
  });
});

describe('RP-619 r4 C5 — exceedsCeiling never reads an unverifiable usage digest as within the ceiling', () => {
  it('one row per unverifiable shape — NaN/string numTurns, a missing costUsd under a set budget, and an unrecognised source', async () => {
    const { exceedsCeiling } = await load();

    // Controller observation: the Red suite (8/73 failing) was already run
    // in the controller's own session before this test was added; this test
    // is the 9th. Every row below is hand-written, never produced by
    // `usageOf`, so this cannot pass by the two functions merely agreeing
    // with each other.
    const rows: Array<
      [string, Record<string, unknown>, { maxTurns: number; maxBudgetUsd: number | null }]
    > = [
      [
        'NaN numTurns',
        { source: 'result', numTurns: NaN, costUsd: 0.1, outputIsLowerBound: false },
        { maxTurns: 10, maxBudgetUsd: null },
      ],
      [
        'string numTurns',
        { source: 'result', numTurns: '11', costUsd: 0.1, outputIsLowerBound: false },
        { maxTurns: 10, maxBudgetUsd: null },
      ],
      [
        'missing costUsd under a set budget',
        { source: 'result', numTurns: 3, outputIsLowerBound: false },
        { maxTurns: 10, maxBudgetUsd: 5 },
      ],
      [
        'an unrecognised source',
        { source: 'bogus-source', numTurns: 3, costUsd: 0.1, outputIsLowerBound: false },
        { maxTurns: 10, maxBudgetUsd: null },
      ],
    ];

    for (const [label, usage, config] of rows) {
      const result = exceedsCeiling(usage, config);
      expect
        .soft(
          result,
          `row "${label}" must never read as within the ceiling: got ${JSON.stringify(result)}`,
        )
        .toEqual({ exceeded: true, reason: 'usage-unknown' });
    }
  });
});

describe('RP-619 r4 C5 — a result digest whose numTurns is entirely absent under a set maxTurns is unverifiable, never silently within the ceiling', () => {
  it('a result-sourced usage with no numTurns field at all is usage-unknown, not a quiet pass', async () => {
    const { exceedsCeiling } = await load();

    // Hand-written, never produced by `usageOf`. `numTurns` is OMITTED
    // entirely here, not set to any particular value — the "present but
    // malformed" row (NaN/string numTurns) is already covered above; this
    // is the distinct "absent altogether" shape C5 names. With maxTurns set
    // and nothing to compare it against, the ceiling cannot be verified.
    const result = exceedsCeiling(
      { source: 'result', costUsd: 0.1, outputIsLowerBound: false },
      { maxTurns: 10, maxBudgetUsd: null },
    );

    expect(result).toEqual({ exceeded: true, reason: 'usage-unknown' });
  });
});

describe('RP-619 r4 C5 — regression guard: a stream-partial lower bound stays ceiling-unverified even when a budget ceiling is also set (controller decision 9, Jira c25567)', () => {
  it('a stream-partial usage with no turn or cost reading is ceiling-unverified, never usage-unknown, whether or not maxBudgetUsd is configured', async () => {
    const { exceedsCeiling } = await load();

    // Controller decision 9 (Jira c25567, "Ceiling with stream-partial
    // usage: compare the lower bound. Under the ceiling, journal
    // ceiling-unverified and continue. A missing or unreadable digest stops
    // the runner.") covers stream-partial unconditionally — it does not
    // carve out "unless a budget ceiling happens to be configured too".
    // Today's `exceedsCeiling` checks `budgetIsSet` (and therefore
    // `costIsFinite`) BEFORE it ever reaches the `outputIsLowerBound` branch
    // at the end, so a stream-partial reading with no costUsd and a
    // maxBudgetUsd configured is read as `usage-unknown`, not
    // `ceiling-unverified` — a stream-partial attempt that happens to run
    // under a budget-limited config would stop the runner on every single
    // attempt, which is exactly the "not exceeded" case decision 9 reserves
    // for `ceiling-unverified`.
    const result = exceedsCeiling(
      { source: 'stream-partial', outputIsLowerBound: true },
      { maxTurns: 10, maxBudgetUsd: 5 },
    );

    expect(result).toEqual({ exceeded: false, reason: 'ceiling-unverified' });
  });
});

describe('RP-619 P8 — buildPrompt never tells the session to background or full-suite its own checks', () => {
  it('instructs foreground-only focused checks, forbids backgrounding and the full suite, and keeps commit+push+stop', async () => {
    const { buildPrompt } = await load();

    const prompt = buildPrompt('do the thing', 'attempt/rp-619-example');

    // The session must run only the checks for its own change, in the
    // foreground — not the full suite, and not backgrounded.
    expect(prompt).toMatch(/foreground/i);

    // It must be told never to start a background task and never to end its
    // turn waiting on one: in a print-mode session nothing resumes it, which
    // is exactly what the regressed attempt this prompt is fixed for did.
    expect(prompt).toMatch(/never\b[^.]*background/i);

    // It must be told NOT to run the full suite itself — the runner runs the
    // outside checks after the push.
    expect(prompt).toMatch(/do not run[^.]*full test suite/i);
    expect(prompt).toMatch(/runner runs the outside checks/i);

    // The existing commit/push/stop instruction must still be present,
    // and the commit/push step itself must also be foreground (never
    // backgrounded) — a session that backgrounds the push instead of the
    // checks relearns the same failure mode one step later.
    expect(prompt).toMatch(/commit the task changes/i);
    expect(prompt).toMatch(/push the current branch to origin/i);
    expect(prompt).toMatch(/then stop/i);
  });
});

describe('buildPrompt(item, branch, blockers): unchanged without blockers, findings with them', () => {
  const TODAY_TEXT = (item: string, branch: string) =>
    [
      item,
      `You are already working in the owned current branch ${branch}. Work only in this checkout.`,
      'Follow the project TDD workflow for your change, running only your own focused checks in the foreground. Never start a background task and never end a turn waiting on one: in this print-mode session nothing resumes you. Do not run the full test suite — the runner runs the outside checks itself once you have pushed, when the project configures them; without a configured list the attempt is reported unchecked, never passed. After your focused checks pass, commit the task changes and push the current branch to origin in the foreground, then stop.',
      'For a selected Agent queue item, remove only its selected line from PLAN.md on the attempt branch. Preserve other Agent queue items and the main PLAN.md in the main checkout.',
      'Do not open a pull request, run a review gate, merge, claim, relabel, or close the item. Do not modify the default branch or the main checkout.',
    ].join('\n\n');

  it("with no third argument, the text is byte-identical to today's", async () => {
    const { buildPrompt } = await load();
    const item = 'do the thing';
    const branch = 'attempt/rp-620-example';

    expect(buildPrompt(item, branch)).toBe(TODAY_TEXT(item, branch));
  });

  it("with an empty blockers array, the text is byte-identical to today's too", async () => {
    const { buildPrompt } = await load();
    const item = 'do the thing';
    const branch = 'attempt/rp-620-example';

    expect(buildPrompt(item, branch, [])).toBe(TODAY_TEXT(item, branch));
  });

  it("with blockers: holds the item text, every blocker's role/rule/file/line/note, frames them as review findings on the current branch to fix within the item, and drops the PLAN.md-removal sentence", async () => {
    const { buildPrompt } = await load();
    const item = 'a distinctive item body';
    const branch = 'runner/rp-620-fix-example';
    const blockers = [
      {
        role: 'code-reviewer',
        rule: 'secrets',
        file: 'src/app.ts',
        line: 42,
        note: 'possible credential leak',
      },
      { role: 'prose-reviewer', rule: 'doc-accuracy', note: 'overstated claim, no file given' },
    ];

    const prompt = buildPrompt(item, branch, blockers);

    expect(prompt).toContain(item);
    expect(prompt).toContain(branch);
    for (const blocker of blockers) {
      expect(prompt).toContain(blocker.role);
      expect(prompt).toContain(blocker.rule);
      expect(prompt).toContain(blocker.note);
    }
    expect(prompt).toContain('src/app.ts');
    expect(prompt).toContain('42');

    expect(prompt).toMatch(/review findings/i);
    expect(prompt).toMatch(/current branch/i);
    expect(prompt).toMatch(/within the item/i);

    // By the time of a fix, the first session already removed the PLAN.md
    // line — asking again would describe a line that no longer exists.
    expect(prompt).not.toContain('remove only its selected line from PLAN.md');
  });

  it('writes each finding in full on one line, without control characters or absent fields', async () => {
    const { buildPrompt } = await load();
    const long = 'n'.repeat(500);
    const blockers = [
      { role: 'a\nb', rule: 'r\u001bx', file: 'src/a\n.ts', line: 42, note: `one\r\ntwo ${long}` },
      { role: 'security-scanner', rule: 'outbound-call', note: 'unbounded fetch' },
    ];

    const lines = buildPrompt('item text', 'branch/x', blockers).split('\n');

    expect(lines.filter((line: string) => line.startsWith('- '))).toEqual([
      `- role: a b, rule: r x, file: src/a .ts, line: 42, note: one two ${long}`,
      '- role: security-scanner, rule: outbound-call, note: unbounded fetch',
    ]);
  });
});

describe('RP-619 G3 — inspectInit never carries tool or account fields into the journal', () => {
  it('the result carries server names and a count, never tools or account fields', async () => {
    const { inspectInit } = await load();

    // Deliberately rich fixture (c25547: "the journal stores server names
    // and counts only. Never tool lists or account details.") — tools,
    // an email-like field and model info, alongside the one allowed server.
    const event = initEvent({
      model: 'claude-opus-5-5',
      tools: ['Bash', 'Edit', 'mcp__allowed-server__search'],
      mcp_servers: [{ name: 'allowed-server', status: 'connected' }],
      userEmail: 'operator@example.com',
    });

    const result = inspectInit(event, ['allowed-server']);

    expect(result).toEqual({ trusted: true, servers: ['allowed-server'], count: 1 });
    expect(Object.keys(result).sort()).toEqual(['count', 'servers', 'trusted']);
  });
});
