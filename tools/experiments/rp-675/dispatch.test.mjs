import assert from 'node:assert/strict';
import test from 'node:test';

import { dispatch } from './dispatch.mjs';

const CAPABILITIES = ['stream-events', 'usage'];
const ROLE = 'implementation-agent';

function evidence(overrides = {}) {
  return {
    state: 'verified',
    pointer: 'docs/clients.md#codex-1-4',
    version: '1.4.0',
    roles: { [ROLE]: 'verified' },
    capabilities: Object.fromEntries(CAPABILITIES.map((capability) => [capability, 'verified'])),
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    client: 'codex',
    role: ROLE,
    requiredCapabilities: CAPABILITIES,
    allowedVersions: { exact: '1.4.0' },
    session: { id: 'run-675', task: 'RP-675' },
    ...overrides,
  };
}

function registry(client, clientEvidence, events = []) {
  return { [client]: { evidence: clientEvidence, events } };
}

test('holds with typed missing capabilities before the client starts', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence({ capabilities: { 'stream-events': 'verified' } })),
  );

  assert.deepEqual(result, {
    status: 'hold',
    reason: 'missing-capabilities',
    missingCapabilities: ['usage'],
    started: false,
  });
});

test('holds documented, absent, unknown, and missing evidence before the client starts', () => {
  for (const [label, value, reason] of [
    ['documented', evidence({ state: 'documented' }), 'evidence-unverified'],
    ['absent', evidence({ state: 'absent' }), 'evidence-absent'],
    ['unknown', evidence({ state: 'unknown' }), 'evidence-unknown'],
    ['missing', undefined, 'evidence-missing'],
  ]) {
    assert.deepEqual(
      dispatch(request(), registry('codex', value)),
      {
        status: 'hold',
        reason,
        started: false,
      },
      label,
    );
  }
});

test('holds verified evidence with no evidence pointer or an unverified mandatory capability', () => {
  const noPointer = dispatch(request(), registry('codex', evidence({ pointer: undefined })));
  const mixedCapability = dispatch(
    request(),
    registry(
      'codex',
      evidence({ capabilities: { 'stream-events': 'verified', usage: 'documented' } }),
    ),
  );

  assert.deepEqual(noPointer, {
    status: 'hold',
    reason: 'evidence-pointer-missing',
    started: false,
  });
  assert.deepEqual(mixedCapability, {
    status: 'hold',
    reason: 'capability-unverified',
    unverifiedCapabilities: ['usage'],
    started: false,
  });
});

test('holds a verified client whose evidence pointer is blank', () => {
  const result = dispatch(request(), registry('codex', evidence({ pointer: '   ' })));

  assert.deepEqual(result, {
    status: 'hold',
    reason: 'evidence-pointer-missing',
    started: false,
  });
});

test('holds verified evidence with a version mismatch before the client starts', () => {
  const result = dispatch(request(), registry('codex', evidence({ version: '1.4.1' })));

  assert.deepEqual(result, {
    status: 'hold',
    reason: 'version-mismatch',
    required: { exact: '1.4.0' },
    actual: '1.4.1',
    started: false,
  });
});

test('starts only verified evidence at the exact required version and role', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [{ type: 'terminal', status: 'completed' }]),
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.started, true);
  assert.deepEqual(result.session, { id: 'run-675', task: 'RP-675' });
});

test('accepts only an explicit bounded version range', () => {
  const allowedVersions = { minInclusive: '1.4.0', maxExclusive: '2.0.0' };
  const inside = dispatch(
    request({ allowedVersions }),
    registry('codex', evidence({ version: '1.5.0' }), [{ type: 'terminal', status: 'completed' }]),
  );
  const bound = dispatch(
    request({ allowedVersions }),
    registry('codex', evidence({ version: '2.0.0' })),
  );

  assert.equal(inside.status, 'completed');
  assert.deepEqual(bound, {
    status: 'hold',
    reason: 'version-mismatch',
    required: allowedVersions,
    actual: '2.0.0',
    started: false,
  });
});

test('holds an empty required role without starting', () => {
  assert.deepEqual(dispatch(request({ role: '' }), registry('codex', evidence())), {
    status: 'hold',
    reason: 'required-role-empty',
    started: false,
  });
});

test('holds a request with no session identity', () => {
  const result = dispatch(request({ session: undefined }), registry('codex', evidence()));

  assert.deepEqual(result, {
    status: 'hold',
    reason: 'session-missing',
    started: false,
  });
});

test('does not compare unsafe numeric versions as JavaScript numbers', () => {
  const result = dispatch(
    request({ allowedVersions: { exact: '9007199254740992.0.0' } }),
    registry('codex', evidence({ version: '9007199254740993.0.0' })),
  );

  assert.deepEqual(result, {
    status: 'hold',
    reason: 'version-mismatch',
    required: { exact: '9007199254740992.0.0' },
    actual: '9007199254740993.0.0',
    started: false,
  });
});

test('holds an empty mandatory capability set, an unverified role, and an invalid exact version', () => {
  const emptyCapabilities = dispatch(
    request({ requiredCapabilities: [] }),
    registry('codex', evidence()),
  );
  const unverifiedRole = dispatch(
    request(),
    registry('codex', evidence({ roles: { [ROLE]: 'documented' } })),
  );
  const invalidVersion = dispatch(
    request({ allowedVersions: { exact: '1.4' } }),
    registry('codex', evidence()),
  );

  assert.deepEqual(emptyCapabilities, {
    status: 'hold',
    reason: 'required-capabilities-empty',
    started: false,
  });
  assert.deepEqual(unverifiedRole, {
    status: 'hold',
    reason: 'role-unverified',
    role: ROLE,
    started: false,
  });
  assert.deepEqual(invalidVersion, {
    status: 'hold',
    reason: 'version-invalid',
    required: { exact: '1.4' },
    started: false,
  });
});

test('does not fall back to a compatible client or choose an unknown client', () => {
  const clients = {
    codex: { evidence: evidence({ state: 'unknown' }), events: [] },
    claude: { evidence: evidence(), events: [{ type: 'terminal', status: 'completed' }] },
  };

  assert.deepEqual(dispatch(request(), clients), {
    status: 'hold',
    reason: 'evidence-unknown',
    started: false,
  });
  assert.deepEqual(dispatch(request({ client: 'other' }), clients), {
    status: 'hold',
    reason: 'unknown-client',
    client: 'other',
    started: false,
  });
});

test('uses a terminal event, not stderr or exit, to determine completion', () => {
  const result = dispatch(
    request({
      session: { id: 'same-session', task: 'RP-675' },
      observation: { outcome: 'no-effect' },
    }),
    registry('codex', evidence(), [
      { type: 'terminal', status: 'completed' },
      { type: 'stderr', text: 'after-terminal' },
      { type: 'exit', code: 17 },
    ]),
  );

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.session, { id: 'same-session', task: 'RP-675' });
  assert.deepEqual(result.observation, { outcome: 'no-effect' });
});

test('fails a terminal event for another session and an event stream with no terminal', () => {
  const mismatched = dispatch(
    request(),
    registry('codex', evidence(), [
      {
        type: 'terminal',
        status: 'completed',
        session: { id: 'other-session', task: 'RP-675' },
      },
    ]),
  );
  const missing = dispatch(
    request(),
    registry('codex', evidence(), [
      { type: 'stderr', text: 'only output' },
      { type: 'exit', code: 0 },
    ]),
  );

  assert.deepEqual(mismatched, { status: 'failed', reason: 'session-mismatch', started: true });
  assert.deepEqual(missing, { status: 'failed', reason: 'terminal-missing', started: true });
});

test('records cancellation and outside observation independently of exit', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [
      { type: 'cancelled', reason: 'operator-request' },
      { type: 'exit', code: 0 },
    ]),
  );

  assert.equal(result.status, 'cancelled');
  assert.equal(result.reason, 'operator-request');
  assert.deepEqual(result.outsideEvents, [
    { type: 'cancelled', reason: 'operator-request' },
    { type: 'exit', code: 0 },
  ]);
});

test('keeps cancellation terminal when a late success event follows it', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [
      { type: 'cancelled', reason: 'operator-request' },
      { type: 'terminal', status: 'completed' },
    ]),
  );

  assert.equal(result.status, 'cancelled');
});

test('accepts the same session when its event object has reversed key order', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [
      {
        type: 'terminal',
        status: 'completed',
        session: { task: 'RP-675', id: 'run-675' },
      },
    ]),
  );

  assert.equal(result.status, 'completed');
});

test('normalizes complete and partial usage without confusing zero with unavailable', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [
      {
        type: 'terminal',
        status: 'completed',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 4,
          cacheWrite: 0,
          reasoning: 3,
          quota: { remaining: 0 },
          cost: { usd: 0 },
        },
      },
    ]),
  );

  assert.deepEqual(result.usage, {
    input: 0,
    output: 0,
    cacheRead: 4,
    cacheWrite: 0,
    reasoning: 3,
    quota: { remaining: 0 },
    cost: { usd: 0 },
  });

  const partial = dispatch(
    request(),
    registry('codex', evidence(), [
      { type: 'terminal', status: 'completed', usage: { input: 0, cacheRead: 4, reasoning: 3 } },
    ]),
  );
  assert.deepEqual(partial.usage, {
    input: 0,
    output: null,
    cacheRead: 4,
    cacheWrite: null,
    reasoning: 3,
    quota: null,
    cost: null,
  });
});

test('reports every usage field as unavailable when a terminal event has no usage', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [{ type: 'terminal', status: 'completed' }]),
  );

  assert.deepEqual(result.usage, {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    reasoning: null,
    quota: null,
    cost: null,
  });
});

test('adapts Claude legacy result usage to the common terminal contract', () => {
  const result = dispatch(
    request({ client: 'claude' }),
    registry('claude', evidence({ pointer: 'docs/claude.md#legacy-result' }), [
      {
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 2 },
      },
    ]),
  );

  assert.deepEqual(result, {
    status: 'completed',
    started: true,
    session: { id: 'run-675', task: 'RP-675' },
    usage: {
      input: 7,
      output: 0,
      cacheRead: 2,
      cacheWrite: null,
      reasoning: null,
      quota: null,
      cost: null,
    },
  });
});

test('maps Claude legacy total_cost_usd to cost.usd without losing zero', () => {
  const result = dispatch(
    request({ client: 'claude' }),
    registry('claude', evidence(), [
      {
        type: 'result',
        subtype: 'success',
        total_cost_usd: 0,
        usage: {},
      },
    ]),
  );

  assert.equal(result.usage.cost.usd, 0);
});

test('treats a Claude result event with a non-success subtype as a terminal failure, not a missing terminal', () => {
  const result = dispatch(
    request({ client: 'claude' }),
    registry('claude', evidence({ pointer: 'docs/claude.md#legacy-result' }), [
      {
        type: 'result',
        subtype: 'error_max_turns',
        usage: { input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 2 },
        total_cost_usd: 0.5,
      },
    ]),
  );

  assert.deepEqual(result, {
    status: 'failed',
    reason: 'client-reported-failure',
    started: true,
    session: { id: 'run-675', task: 'RP-675' },
    clientStatus: 'error_max_turns',
    usage: {
      input: 7,
      output: 0,
      cacheRead: 2,
      cacheWrite: null,
      reasoning: null,
      quota: null,
      cost: { usd: 0.5 },
    },
  });
});

test('gives a typed failure reason for a Codex terminal event reporting status "failed"', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [{ type: 'terminal', status: 'failed' }]),
  );

  assert.deepEqual(result, {
    status: 'failed',
    reason: 'client-reported-failure',
    started: true,
    session: { id: 'run-675', task: 'RP-675' },
    usage: {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      quota: null,
      cost: null,
    },
  });
});

test('treats a Codex terminal event reporting status "cancelled" as a cancelled outcome', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [{ type: 'terminal', status: 'cancelled' }]),
  );

  assert.deepEqual(result, {
    status: 'cancelled',
    started: true,
    session: { id: 'run-675', task: 'RP-675' },
    usage: {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      quota: null,
      cost: null,
    },
  });
});

test('gives a typed unknown-status reason for a Codex terminal event reporting an unrecognised status', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [{ type: 'terminal', status: 'bogus' }]),
  );

  assert.deepEqual(result, {
    status: 'failed',
    reason: 'terminal-status-unknown',
    started: true,
    session: { id: 'run-675', task: 'RP-675' },
    usage: {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      quota: null,
      cost: null,
    },
  });
});

test('fails a terminal event whose session id matches but whose task does not', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [
      {
        type: 'terminal',
        status: 'completed',
        session: { id: 'run-675', task: 'OTHER-TASK' },
      },
    ]),
  );

  assert.deepEqual(result, { status: 'failed', reason: 'session-mismatch', started: true });
});

test('holds a request whose session has an id but no task', () => {
  const result = dispatch(request({ session: { id: 'run-675' } }), registry('codex', evidence()));

  assert.deepEqual(result, {
    status: 'hold',
    reason: 'session-missing',
    started: false,
  });
});

test('rejects a version requirement with an extra key beside exact or beside the range bounds', () => {
  const extraBesideExact = dispatch(
    request({ allowedVersions: { exact: '1.4.0', extra: 'x' } }),
    registry('codex', evidence()),
  );
  const extraBesideRange = dispatch(
    request({ allowedVersions: { minInclusive: '1.0.0', maxExclusive: '2.0.0', extra: 'y' } }),
    registry('codex', evidence({ version: '1.5.0' })),
  );

  assert.deepEqual(extraBesideExact, {
    status: 'hold',
    reason: 'version-invalid',
    required: { exact: '1.4.0', extra: 'x' },
    started: false,
  });
  assert.deepEqual(extraBesideRange, {
    status: 'hold',
    reason: 'version-invalid',
    required: { minInclusive: '1.0.0', maxExclusive: '2.0.0', extra: 'y' },
    started: false,
  });
});

test('treats a leading zero in the installed version as the same numeric triple as an exact requirement', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence({ version: '01.4.0' }), [{ type: 'terminal', status: 'completed' }]),
  );

  assert.equal(result.status, 'completed');
});

test('reports a negative, NaN, or Infinity usage counter as unknown rather than as a number', () => {
  const result = dispatch(
    request(),
    registry('codex', evidence(), [
      {
        type: 'terminal',
        status: 'completed',
        usage: { input: -5, output: NaN, cacheRead: Infinity, cacheWrite: 3, reasoning: 0 },
      },
    ]),
  );

  assert.deepEqual(result.usage, {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: 3,
    reasoning: 0,
    quota: null,
    cost: null,
  });
});
