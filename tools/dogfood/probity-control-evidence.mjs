// Test-support predicates for the RP-655 manual Probity live control.
// Not part of the validator path: nothing in probity.config.mjs or
// probity-ai.mjs imports this module.

export function isSemanticTddReason(reason) {
  return (
    /\b(tdd|test[-\s]?driven|failing test|test[^.]{0,80}\bfail(?:s|ed|ing)?|fail[^.]{0,80}\btest)\b/i.test(
      reason,
    ) &&
    !/\b(validator|transport|timeout|timed out|malformed|invalid (?:response|verdict)|cleanup|spawn|error)\b/i.test(
      reason,
    )
  );
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(object, keys) {
  const objectKeys = Object.keys(object);
  return objectKeys.length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

function isFiniteNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Accepts the parsed Probity stdout response and the raw --debug JSONL
// text, and returns whether that text records exactly one completed
// enforceTdd denial whose branded response, unbranded rule result, and
// agent verdict all agree with the given response. Never throws.
export function isCompletedTddControlEvidence(response, debugLogText) {
  try {
    if (!isPlainObject(response) || typeof debugLogText !== 'string') {
      return false;
    }

    const lines = debugLogText.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length !== 1) {
      return false;
    }

    const entry = JSON.parse(lines[0]);
    if (!isPlainObject(entry)) {
      return false;
    }

    if (
      !hasExactKeys(response, ['decision', 'reason']) ||
      response.decision !== 'block' ||
      typeof response.reason !== 'string'
    ) {
      return false;
    }

    const loggedResponse = entry.response;
    if (
      !isPlainObject(loggedResponse) ||
      !hasExactKeys(loggedResponse, ['decision', 'reason']) ||
      loggedResponse.decision !== response.decision ||
      loggedResponse.reason !== response.reason
    ) {
      return false;
    }

    if (!Array.isArray(entry.trace)) {
      return false;
    }

    const ruleEntries = entry.trace.filter(
      (item) => isPlainObject(item) && item.kind === 'rule-evaluated' && item.rule === 'enforceTdd',
    );
    if (ruleEntries.length !== 1) {
      return false;
    }
    const [ruleEntry] = ruleEntries;

    const result = ruleEntry.result;
    if (
      !isPlainObject(result) ||
      result.kind !== 'violation' ||
      typeof result.reason !== 'string'
    ) {
      return false;
    }
    if (response.reason !== `Probity: ${result.reason}` || !isSemanticTddReason(result.reason)) {
      return false;
    }

    if (!Array.isArray(ruleEntry.agentCalls) || ruleEntry.agentCalls.length !== 1) {
      return false;
    }
    const [agentCall] = ruleEntry.agentCalls;
    if (!isPlainObject(agentCall)) {
      return false;
    }

    const verdict = agentCall.verdict;
    if (
      !isPlainObject(verdict) ||
      verdict.kind !== 'violation' ||
      verdict.reason !== result.reason
    ) {
      return false;
    }

    const meta = verdict.meta;
    return (
      isPlainObject(meta) &&
      isFiniteNonNegativeNumber(meta.inputTokens) &&
      isFiniteNonNegativeNumber(meta.outputTokens)
    );
  } catch {
    return false;
  }
}
