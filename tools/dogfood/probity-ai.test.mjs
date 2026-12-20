import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';
import { createProbityAi } from './probity-ai.mjs';
import { isCompletedTddControlEvidence, isSemanticTddReason } from './probity-control-evidence.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const configPath = path.join(repoRoot, 'probity.config.mjs');
const probityBin = path.join(repoRoot, 'node_modules', '@nizos', 'probity', 'dist', 'bin.js');

function configForProbityArgv(agentArguments) {
  const program = [
    `process.argv = ${JSON.stringify([process.execPath, probityBin, ...agentArguments])};`,
    `const { default: config } = await import(${JSON.stringify(pathToFileURL(configPath).href)});`,
    "process.stdout.write(JSON.stringify({ hasAi: Object.hasOwn(config, 'ai'), hasReason: typeof config.ai?.reason === 'function' }));",
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', program], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function runProbity(agentArguments) {
  return spawnSync(process.execPath, [probityBin, ...agentArguments], {
    cwd: repoRoot,
    encoding: 'utf8',
    input: '{',
  });
}

test('uses the bounded Codex validator when the documented CLI argv selects codex', () => {
  assert.deepEqual(configForProbityArgv(['--agent', 'codex']), {
    hasAi: true,
    hasReason: true,
  });
});

test('leaves the Claude Code validator to Probity’s selected vendor', () => {
  const config = configForProbityArgv(['--agent', 'claude-code']);

  assert.equal(
    config.hasAi,
    false,
    'Config.ai is global: declaring it replaces the official validator selected by --agent claude-code',
  );
});

test('leaves Probity’s default validator available when no agent is selected', () => {
  assert.equal(configForProbityArgv([]).hasAi, false);
});

test('uses the first documented --agent value when duplicate flags are supplied', () => {
  const firstClaude = runProbity(['--agent', 'claude-code', '--agent', 'codex']);
  assert.equal(firstClaude.status, 0, firstClaude.stderr);
  assert.equal(JSON.parse(firstClaude.stdout).hookSpecificOutput?.permissionDecision, 'deny');

  const firstCodex = runProbity(['--agent', 'codex', '--agent', 'claude-code']);
  assert.equal(firstCodex.status, 0, firstCodex.stderr);
  assert.equal(JSON.parse(firstCodex.stdout).decision, 'block');
});

test('creates isolated bounded Codex validators that preserve valid verdicts and fail closed', async () => {
  const { createProbityAi } = await import('./probity-ai.mjs');
  const originalTimeout = AbortSignal.timeout;
  const timeoutCalls = [];
  const threadCalls = [];

  const makeCodex = ({ response, usage, error }) => ({
    startThread(options) {
      threadCalls.push(options);
      return {
        async run(prompt, runOptions) {
          assert.equal(prompt, 'validate this exact prompt');
          assert.ok(runOptions.signal instanceof AbortSignal);
          if (error) throw error;
          return { finalResponse: response, usage };
        },
      };
    },
  });

  Object.defineProperty(AbortSignal, 'timeout', {
    configurable: true,
    value(milliseconds) {
      timeoutCalls.push(milliseconds);
      return originalTimeout(1);
    },
  });

  try {
    const pass = await createProbityAi({
      codex: makeCodex({
        response: '{"kind":"pass","reason":""}',
        usage: { input_tokens: 13, output_tokens: 5 },
      }),
    }).reason('validate this exact prompt');

    assert.deepEqual(pass, {
      kind: 'pass',
      reason: '',
      meta: { inputTokens: 13, outputTokens: 5 },
    });

    const violation = await createProbityAi({
      codex: makeCodex({ response: '{"kind":"violation","reason":"test is not red"}' }),
    }).reason('validate this exact prompt');
    assert.deepEqual(violation, { kind: 'violation', reason: 'test is not red' });

    const forgedTelemetry = await createProbityAi({
      codex: makeCodex({
        response: '{"kind":"pass","reason":"","meta":{"inputTokens":999},"unexpected":true}',
      }),
    }).reason('validate this exact prompt');
    assert.deepEqual(forgedTelemetry, { kind: 'pass', reason: '' });

    for (const response of [
      '',
      'not json',
      '{"kind":"pass"}',
      'null',
      '[]',
      '{"kind":"unknown","reason":"unrecognized"}',
      '{"kind":"pass","reason":7}',
    ]) {
      const result = await createProbityAi({ codex: makeCodex({ response }) }).reason(
        'validate this exact prompt',
      );
      assert.equal(result.kind, 'violation');
      assert.notEqual(result.reason, '');
    }

    const thrown = await createProbityAi({
      codex: makeCodex({ error: new Error('validator transport failed') }),
    }).reason('validate this exact prompt');
    assert.deepEqual(thrown, { kind: 'violation', reason: 'validator transport failed' });

    assert.deepEqual(timeoutCalls, Array(11).fill(40_000));
    assert.equal(threadCalls.length, 11);
    const directories = new Set(threadCalls.map((options) => options.workingDirectory));
    assert.equal(directories.size, threadCalls.length);
    for (const options of threadCalls) {
      assert.equal(options.skipGitRepoCheck, true);
      assert.equal(options.sandboxMode, 'read-only');
      assert.equal(options.approvalPolicy, 'never');
      assert.equal(options.networkAccessEnabled, false);
      assert.equal(options.webSearchEnabled, false);
      assert.equal(Object.hasOwn(options, 'model'), false);
      assert.equal(path.isAbsolute(options.workingDirectory), true);
      assert.equal(options.workingDirectory === repoRoot, false);
      assert.equal(options.workingDirectory.startsWith(`${repoRoot}${path.sep}`), false);
    }
    await Promise.all([...directories].map((directory) => assert.rejects(access(directory))));
  } finally {
    Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: originalTimeout });
  }
});

test('removes only Claude project context from the Codex validator child environment', async () => {
  const projectDirectory = '/private/tmp/unrelated-claude-project';
  const controlVariable = 'PROBITY_VALIDATOR_ENV_CONTROL';
  const originalProjectDirectory = process.env.CLAUDE_PROJECT_DIR;
  const originalControlValue = process.env[controlVariable];
  let constructorEnvironment;
  let workingDirectory;

  process.env.CLAUDE_PROJECT_DIR = projectDirectory;
  process.env[controlVariable] = 'preserved-control-value';
  vi.resetModules();
  vi.doMock('@openai/codex-sdk', () => ({
    Codex: class {
      constructor(options) {
        constructorEnvironment = options?.env ?? process.env;
      }

      startThread(options) {
        workingDirectory = options.workingDirectory;
        return {
          async run() {
            return { finalResponse: '{"kind":"pass","reason":""}' };
          },
        };
      }
    },
  }));

  try {
    const { createProbityAi } = await import('./probity-ai.mjs');
    const verdict = await createProbityAi().reason('validate this exact prompt');

    assert.deepEqual(verdict, { kind: 'pass', reason: '' });
    assert.equal(Object.hasOwn(constructorEnvironment, 'CLAUDE_PROJECT_DIR'), false);
    assert.equal(constructorEnvironment[controlVariable], 'preserved-control-value');
    assert.equal(process.env.CLAUDE_PROJECT_DIR, projectDirectory);
    assert.equal(process.env[controlVariable], 'preserved-control-value');
    await assert.rejects(access(workingDirectory));
  } finally {
    if (originalProjectDirectory === undefined) {
      delete process.env.CLAUDE_PROJECT_DIR;
    } else {
      process.env.CLAUDE_PROJECT_DIR = originalProjectDirectory;
    }
    if (originalControlValue === undefined) {
      delete process.env[controlVariable];
    } else {
      process.env[controlVariable] = originalControlValue;
    }
    vi.doUnmock('@openai/codex-sdk');
    vi.resetModules();
  }
});

// --- isSemanticTddReason classification (RP-655 diagnosed defect) ---
// Moved verbatim from the manual live control (now
// tools/dogfood/probity-ai-live-control.mjs) so the classifier is covered by
// the automated (non-live) suite CI runs.

test('isSemanticTddReason: accepts a generic TDD denial phrased as "test ... failing" with no adjacent "failing test"', () => {
  const reason = 'Production code was added before any test was written and seen failing.';
  assert.equal(
    reason.includes('failing test'),
    false,
    'this fixture must not contain the adjacent phrase "failing test"',
  );
  assert.equal(isSemanticTddReason(reason), true);
});

test('isSemanticTddReason: accepts a TDD denial phrased as "test ... failed" in a single sentence', () => {
  const reason = 'The implementation shipped before the test for it had ever failed.';
  assert.equal(isSemanticTddReason(reason), true);
});

test('isSemanticTddReason: rejects a "test ... failing" reason that also names a technical failure', () => {
  const technicalFailureWords = [
    'validator',
    'transport',
    'timeout',
    'timed out',
    'malformed',
    'invalid response',
    'invalid verdict',
    'cleanup',
    'spawn',
    'error',
  ];
  for (const word of technicalFailureWords) {
    const reason = `Code was added before the test could be observed failing, due to a ${word} issue.`;
    assert.equal(
      isSemanticTddReason(reason),
      false,
      `expected false for technical-failure word "${word}": ${reason}`,
    );
  }
});

test('isSemanticTddReason: rejects "fail" sentences where "test" is only a word-stem fragment (contest/latest/attest)', () => {
  const nonBoundaryReasons = [
    'The contest entry kept failing every validation the judges ran.',
    'Our latest build has been failing silently since last week.',
    'An attest log showed the job failing without further detail.',
  ];
  for (const reason of nonBoundaryReasons) {
    assert.equal(
      isSemanticTddReason(reason),
      false,
      `expected false because "test" is not a standalone word in: ${reason}`,
    );
  }
});

// --- isCompletedTddControlEvidence (RP-655) ---
//
// Ground truth for the shapes built below, read from the installed Probity
// 1.10.1 source rather than assumed:
//   - node_modules/@nizos/probity/dist/bin.js `logExchange` appends one
//     JSONL line per invocation: {datetime, request, response, trace} —
//     `response` is the parsed Codex-vendor stdout, already branded.
//   - node_modules/@nizos/probity/dist/cli.js brands a block decision's
//     reason with the literal prefix `Probity: ` before vendor formatting;
//     the rule result itself (in `trace`) carries the UNBRANDED reason.
//   - node_modules/@nizos/probity/dist/engine.js `evaluated()` pushes
//     {kind: 'rule-evaluated', rule, result, durationMs} for a rule that
//     returned a usable verdict, and `failed()` pushes a sibling
//     {kind: 'rule-failed', rule, reason, durationMs} shape for one that
//     threw or returned an off-contract value.
//   - node_modules/@nizos/probity/dist/agent-call-collector.js
//     `foldAgentCalls` adds `agentCalls: [{durationMs, verdict}, ...]`
//     only to 'rule-evaluated' entries, where each `verdict` is exactly
//     what the configured `config.ai.reason()` resolved with — i.e. what
//     createProbityAi() in ./probity-ai.mjs returns.
//
// isCompletedTddControlEvidence(response, debugLogText) must therefore
// confirm, from the raw log text alone, that: the given `response` is the
// one actually logged; it is a `{decision:'block', reason}` with no other
// keys; its reason is exactly `Probity: ` + the logged enforceTdd rule
// result's (unbranded) reason; that rule result's reason matches the
// agent verdict's own (unbranded) reason; the agent verdict carries a
// valid `meta` (two finite, non-negative token counts) proving the denial
// came from a completed model call rather than a thrown fallback; and the
// log contains exactly one such exchange.

const tddReason = 'Production code was added before any test was written and seen failing.';
const brandedTddReason = `Probity: ${tddReason}`;
const positiveBlockResponse = Object.freeze({ decision: 'block', reason: brandedTddReason });

function assertFixtureReasonIsSemanticTdd() {
  assert.equal(
    isSemanticTddReason(tddReason),
    true,
    'fixture bug: the shared reason fixture must itself read as a TDD denial',
  );
}

// A module-scoped fake Codex SDK for Task B only — distinct from the
// `makeCodex` defined inside the adapter test above, which is scoped to
// that single test body and tracks its own call counters.
function fakeCodex({ response, usage, error }) {
  return {
    startThread() {
      return {
        async run() {
          if (error) throw error;
          return { finalResponse: response, usage };
        },
      };
    },
  };
}

async function buildPositiveVerdict() {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: tddReason }),
    usage: { input_tokens: 123, output_tokens: 45 },
  });
  return createProbityAi({ codex }).reason('validate this exact prompt');
}

// Builds one debug-log JSONL line (no trailing newline) for a single
// exchange, in the exact shape `logExchange` + `foldAgentCalls` produce.
//
// New optional parameters (coverage follow-up, post-Green): `resultKind`
// lets a case forge the rule result's own kind; `agentCalls` overrides the
// enforceTdd entry's agentCalls array outright (the default built from
// `agentVerdict` is used only when this is omitted); `extraTraceEntries`
// prepends sibling trace entries from other rules; `duplicateRuleEntry`
// appends a second, independently valid enforceTdd rule-evaluated entry.
// None of these change the output for a call that omits them, so every
// existing call site keeps its prior behavior unchanged.
function buildExchangeLine({
  response,
  agentVerdict,
  ruleReason = tddReason,
  ruleName = 'enforceTdd',
  entryKind = 'rule-evaluated',
  resultKind = 'violation',
  agentCalls,
  extraTraceEntries = [],
  duplicateRuleEntry = false,
}) {
  const resolvedAgentCalls = agentCalls ?? [{ durationMs: 7, verdict: agentVerdict }];

  const ruleEvaluatedEntry = {
    kind: 'rule-evaluated',
    rule: ruleName,
    result: { kind: resultKind, reason: ruleReason },
    durationMs: 7,
    agentCalls: resolvedAgentCalls,
  };

  const mainEntry =
    entryKind === 'rule-evaluated'
      ? ruleEvaluatedEntry
      : { kind: entryKind, rule: ruleName, reason: ruleReason, durationMs: 7 };

  const trace = [
    ...extraTraceEntries,
    mainEntry,
    ...(duplicateRuleEntry ? [{ ...ruleEvaluatedEntry, agentCalls: [...resolvedAgentCalls] }] : []),
  ];

  return JSON.stringify({
    datetime: '2026-12-14T00:00:00.000Z',
    request: { tool_name: 'apply_patch', tool_input: {}, cwd: '/repo' },
    response,
    trace,
  });
}

test('accepts a debug log exchange whose branded response, rule result, and agent verdict all agree with a real completed TDD denial', async () => {
  assertFixtureReasonIsSemanticTdd();
  const verdict = await buildPositiveVerdict();
  assert.deepEqual(verdict, {
    kind: 'violation',
    reason: tddReason,
    meta: { inputTokens: 123, outputTokens: 45 },
  });

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), true);
});

test('rejects an exchange built from a thrown validator fallback that fabricates the same block response', async () => {
  assertFixtureReasonIsSemanticTdd();
  const codex = fakeCodex({ error: new Error(tddReason) });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.deepEqual(verdict, { kind: 'violation', reason: tddReason });
  assert.equal(Object.hasOwn(verdict, 'meta'), false, 'a thrown fallback must carry no usage meta');

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.deepEqual(
    JSON.parse(line).response,
    positiveBlockResponse,
    'the fabricated response must be identical to the positive case, only the verdict provenance differs',
  );
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an exchange whose agent verdict carries no usage telemetry at all', async () => {
  assertFixtureReasonIsSemanticTdd();
  const codex = fakeCodex({ response: JSON.stringify({ kind: 'violation', reason: tddReason }) });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.equal(Object.hasOwn(verdict, 'meta'), false);

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects when the response handed to the predicate differs from the response recorded in the debug log', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  const differentResponse = { decision: 'block', reason: `${brandedTddReason} ` };
  assert.equal(isCompletedTddControlEvidence(differentResponse, `${line}\n`), false);
});

test('rejects when the logged response and rule result both drop the Probity brand prefix', async () => {
  const verdict = await buildPositiveVerdict();
  const unbrandedResponse = { decision: 'block', reason: tddReason };
  const line = buildExchangeLine({ response: unbrandedResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(unbrandedResponse, `${line}\n`), false);
});

test('rejects when the agent verdict reason inside agentCalls differs from the rule result reason logged beside it', async () => {
  const verdict = await buildPositiveVerdict();
  const mismatchedRuleReason = `${tddReason} Edited after the fact.`;
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentVerdict: verdict,
    ruleReason: mismatchedRuleReason,
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects when the trace records the result under a rule other than enforceTdd', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentVerdict: verdict,
    ruleName: 'someOtherRule',
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects when the trace entry is a rule-failed kind rather than a completed rule-evaluated entry', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentVerdict: verdict,
    entryKind: 'rule-failed',
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects a response whose decision is not block even when the rest of the exchange matches the log', async () => {
  const verdict = await buildPositiveVerdict();
  const passResponse = { decision: 'pass', reason: brandedTddReason };
  const line = buildExchangeLine({ response: passResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(passResponse, `${line}\n`), false);
});

test('rejects a response carrying an extra key beyond decision and reason', async () => {
  const verdict = await buildPositiveVerdict();
  const extraKeyResponse = { decision: 'block', reason: brandedTddReason, note: 'unexpected' };
  const line = buildExchangeLine({ response: extraKeyResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(extraKeyResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta with a negative token count', async () => {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: tddReason }),
    usage: { input_tokens: -1, output_tokens: 5 },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.deepEqual(verdict.meta, { inputTokens: -1, outputTokens: 5 });

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta with a negative output token count', async () => {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: tddReason }),
    usage: { input_tokens: 10, output_tokens: -5 },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.deepEqual(verdict.meta, { inputTokens: 10, outputTokens: -5 });

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta whose input token count was NaN before JSON serialization dropped it to null', async () => {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: tddReason }),
    usage: { input_tokens: NaN, output_tokens: 5 },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.equal(Number.isNaN(verdict.meta.inputTokens), true);

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(
    JSON.parse(line).trace[0].agentCalls[0].verdict.meta.inputTokens,
    null,
    'the fixture must prove NaN really serialized to null, as the log would contain',
  );
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta whose output token count was Infinity before JSON serialization dropped it to null', async () => {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: tddReason }),
    usage: { input_tokens: 10, output_tokens: Infinity },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.equal(verdict.meta.outputTokens, Infinity);

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(
    JSON.parse(line).trace[0].agentCalls[0].verdict.meta.outputTokens,
    null,
    'the fixture must prove Infinity really serialized to null, as the log would contain',
  );
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta whose token count is literally null in the log, independent of any real adapter path', async () => {
  const verdict = await buildPositiveVerdict();
  const forgedVerdict = { ...verdict, meta: { inputTokens: null, outputTokens: 5 } };
  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: forgedVerdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta whose token count is a string rather than a number', async () => {
  const verdict = await buildPositiveVerdict();
  const forgedVerdict = { ...verdict, meta: { inputTokens: '123', outputTokens: 5 } };
  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: forgedVerdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an agent verdict meta that carries only one of the two required token counts', async () => {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: tddReason }),
    usage: { input_tokens: 10 },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.deepEqual(verdict.meta, { inputTokens: 10 });
  assert.equal(Object.hasOwn(verdict.meta, 'outputTokens'), false);

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('treats an empty debug log text as no completed control evidence, without throwing', () => {
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, ''), false);
});

test('rejects a debug log containing two exchange lines even when both independently look valid', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n${line}\n`), false);
});

test('rejects a debug log whose only line is not valid JSON, without throwing', () => {
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, '{not valid json\n'), false);
});

test('rejects a non-string debugLogText argument, without throwing', () => {
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, undefined), false);
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, 12345), false);
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, null), false);
});

test('rejects a non-object response argument, without throwing', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence('not an object', `${line}\n`), false);
  assert.equal(isCompletedTddControlEvidence(null, `${line}\n`), false);
  assert.equal(isCompletedTddControlEvidence(undefined, `${line}\n`), false);
});

// --- isCompletedTddControlEvidence (RP-655 post-Green coverage follow-up) ---
// Each case below changes exactly one thing relative to the positive
// fixture, isolating exactly one check inside the predicate: deleting
// that check (and only that check) would turn the case red.

test('rejects when only the agent verdict reason differs from the rule result reason, with the brand check otherwise passing', async () => {
  const alteredRuleReason = `${tddReason} Edited after the fact.`;
  assert.equal(
    isSemanticTddReason(alteredRuleReason),
    true,
    'fixture bug: the altered reason must still read as a TDD denial',
  );

  // The agent verdict keeps the ORIGINAL tddReason — everything else
  // (response, brand, rule result) is built consistently from the
  // altered reason, so the brand check passes and only the
  // verdict.reason !== result.reason check can fail.
  const verdict = await buildPositiveVerdict();
  const brandedFromAltered = { decision: 'block', reason: `Probity: ${alteredRuleReason}` };
  assert.equal(brandedFromAltered.reason, `Probity: ${alteredRuleReason}`);

  const line = buildExchangeLine({
    response: brandedFromAltered,
    agentVerdict: verdict,
    ruleReason: alteredRuleReason,
  });
  assert.equal(isCompletedTddControlEvidence(brandedFromAltered, `${line}\n`), false);
});

test('rejects when the agent verdict kind is not violation, with its reason and meta otherwise matching', async () => {
  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'pass', reason: tddReason }),
    usage: { input_tokens: 123, output_tokens: 45 },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  assert.deepEqual(verdict, {
    kind: 'pass',
    reason: tddReason,
    meta: { inputTokens: 123, outputTokens: 45 },
  });

  const line = buildExchangeLine({ response: positiveBlockResponse, agentVerdict: verdict });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects when the rule result kind is not violation, with everything else otherwise valid', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentVerdict: verdict,
    resultKind: 'pass',
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an enforceTdd entry whose agentCalls array is empty', async () => {
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentCalls: [],
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects an enforceTdd entry whose agentCalls array holds two identical, individually valid calls', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentCalls: [
      { durationMs: 7, verdict },
      { durationMs: 7, verdict },
    ],
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects a trace with two identical, individually valid enforceTdd rule-evaluated entries', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentVerdict: verdict,
    duplicateRuleEntry: true,
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), false);
});

test('rejects a fully structured, usage-bearing exchange whose consistent reason carries no TDD language', async () => {
  const nonTddReason = 'The change touches a file outside the allowed scope.';
  assert.equal(
    isSemanticTddReason(nonTddReason),
    false,
    'fixture bug: this reason must NOT read as a TDD denial',
  );

  const codex = fakeCodex({
    response: JSON.stringify({ kind: 'violation', reason: nonTddReason }),
    usage: { input_tokens: 123, output_tokens: 45 },
  });
  const verdict = await createProbityAi({ codex }).reason('validate this exact prompt');
  const brandedFromNonTdd = { decision: 'block', reason: `Probity: ${nonTddReason}` };

  const line = buildExchangeLine({
    response: brandedFromNonTdd,
    agentVerdict: verdict,
    ruleReason: nonTddReason,
  });
  assert.equal(isCompletedTddControlEvidence(brandedFromNonTdd, `${line}\n`), false);
});

test('still accepts the positive exchange when the trace also carries an unrelated rule-evaluated entry before the enforceTdd one', async () => {
  const verdict = await buildPositiveVerdict();
  const line = buildExchangeLine({
    response: positiveBlockResponse,
    agentVerdict: verdict,
    extraTraceEntries: [
      {
        kind: 'rule-evaluated',
        rule: 'otherRule',
        result: { kind: 'pass' },
        durationMs: 1,
        agentCalls: [],
      },
    ],
  });
  assert.equal(isCompletedTddControlEvidence(positiveBlockResponse, `${line}\n`), true);
});
