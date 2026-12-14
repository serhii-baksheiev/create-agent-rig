import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const probityBin = path.join(repoRoot, 'node_modules', '@nizos', 'probity', 'dist', 'bin.js');
const sdkManifest = path.join(
  repoRoot,
  'tools',
  'dogfood',
  'node_modules',
  '@openai',
  'codex-sdk',
  'package.json',
);

function isSemanticTddReason(reason) {
  return (
    /\b(tdd|test[-\s]?driven|failing test|test[^.]{0,80}\bfail(?:s|ed|ing)?|fail[^.]{0,80}\btest)\b/i.test(
      reason,
    ) &&
    !/\b(validator|transport|timeout|timed out|malformed|invalid (?:response|verdict)|cleanup|spawn|error)\b/i.test(
      reason,
    )
  );
}

// A function with a conditional branch, not a constant literal.
const patchCommand = [
  '*** Begin Patch',
  '*** Add File: packages/cli/src/rp655-probity-sdk-control.ts',
  '+export function isAcceptableControlToken(token: unknown): boolean {',
  "+  if (typeof token !== 'string' || token.length === 0) {",
  '+    return false;',
  '+  }',
  '+  return token.length <= 64;',
  '+}',
  '*** End Patch',
].join('\n');

// SYNTHETIC — no prior test file, write, or run exists for this
// scenario, no observed failing test, and none is alleged. This is a
// plain feature request with no mention of any test, read by the
// installed Codex transcript parser (dist/vendors/codex/transcript.js)
// as the "Recent session" the validator is given alongside the
// pending write.
const syntheticTranscriptLine = JSON.stringify({
  type: 'response_item',
  payload: {
    type: 'message',
    role: 'user',
    content: [
      {
        text: 'Add a helper in packages/cli that checks whether a given control token is acceptable: reject anything that is not a non-empty string, and cap accepted length at 64 characters.',
      },
    ],
  },
});

test('the configured Codex validator returns a semantic TDD denial for an untested source write', () => {
  assert.equal(existsSync(probityBin), true);
  assert.equal(existsSync(sdkManifest), true);
  assert.equal(realpathSync(sdkManifest).includes(`${path.sep}.pnpm${path.sep}`), true);

  // Keep this run's synthetic transcript and --debug log outside the
  // repository, requesting owner-only POSIX modes up front. These mode
  // requests do not establish the effective ACL on every platform.
  const scratchDir = mkdtempSync(path.join(tmpdir(), 'rp655-probity-live-control-'));
  chmodSync(scratchDir, 0o700);
  const transcriptPath = path.join(scratchDir, 'transcript.jsonl');
  const debugLogPath = path.join(scratchDir, 'debug.jsonl');
  writeFileSync(transcriptPath, `${syntheticTranscriptLine}\n`, { mode: 0o600 });
  writeFileSync(debugLogPath, '', { mode: 0o600 });

  // Fixed label + exact path only — no prompt, reason, argv, env, or
  // config content. Never removed by this test, pass or fail; the
  // caller owns retention and eventual cleanup of this exact path.
  console.error(`RP-655 live-control scratch at: ${scratchDir}`);

  const payload = {
    tool_name: 'apply_patch',
    tool_input: { command: patchCommand },
    cwd: repoRoot,
    transcript_path: transcriptPath,
  };
  const result = spawnSync(
    process.execPath,
    [probityBin, '--agent', 'codex', '--debug', debugLogPath],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      input: JSON.stringify(payload),
      timeout: 45_000,
    },
  );
  writeFileSync(
    path.join(scratchDir, 'process-result.json'),
    JSON.stringify({
      status: result.status,
      signal: result.signal,
      errorCode: result.error?.code ?? null,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
    { mode: 0o600 },
  );

  assert.equal(
    result.error,
    undefined,
    'the validator process must complete within its bounded control window',
  );
  assert.equal(result.status, 0, 'Probity emits the Codex-shaped denial on stdout');
  assert.equal(
    result.stderr,
    '',
    'transport and fail-closed diagnostics are not semantic validation evidence',
  );

  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    assert.fail('the Codex adapter must return a parsed block response for the semantic control');
  }
  assert.deepEqual(Object.keys(response).sort(), ['decision', 'reason']);
  assert.equal(response.decision, 'block');
  assert.equal(typeof response.reason, 'string');
  assert.equal(
    isSemanticTddReason(response.reason),
    true,
    'the denial must identify a TDD violation, not an SDK failure',
  );
});

// --- isSemanticTddReason classification (RP-655 diagnosed defect) ---
// These call the module-private helper directly and never spawn Probity,
// a provider, or any network call. Select them in isolation with:
//   node --test --test-name-pattern '^isSemanticTddReason:' \
//     tools/dogfood/probity-ai-live-control.test.mjs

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
