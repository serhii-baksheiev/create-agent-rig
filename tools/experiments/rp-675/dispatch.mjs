const CLIENTS = new Set(['claude', 'codex']);

function hold(reason, details = {}) {
  return { status: 'hold', reason, ...details, started: false };
}

function versionParts(version) {
  if (typeof version !== 'string') return null;

  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map((part) => part.replace(/^0+(?=\d)/, '')) : null;
}

function compareVersions(left, right) {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  if (!leftParts || !rightParts) return null;

  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index].length !== rightParts[index].length) {
      return leftParts[index].length - rightParts[index].length;
    }
    if (leftParts[index] !== rightParts[index])
      return leftParts[index] < rightParts[index] ? -1 : 1;
  }
  return 0;
}

function versionMatches(version, allowedVersions) {
  if (versionParts(version) === null || !allowedVersions || typeof allowedVersions !== 'object')
    return false;

  if (Object.keys(allowedVersions).length === 1 && typeof allowedVersions.exact === 'string') {
    return compareVersions(version, allowedVersions.exact) === 0;
  }

  if (
    Object.keys(allowedVersions).length === 2 &&
    typeof allowedVersions.minInclusive === 'string' &&
    typeof allowedVersions.maxExclusive === 'string'
  ) {
    const lowerBound = compareVersions(version, allowedVersions.minInclusive);
    const upperBound = compareVersions(version, allowedVersions.maxExclusive);
    const bounds = compareVersions(allowedVersions.minInclusive, allowedVersions.maxExclusive);
    return (
      bounds !== null &&
      bounds < 0 &&
      lowerBound !== null &&
      upperBound !== null &&
      lowerBound >= 0 &&
      upperBound < 0
    );
  }

  return false;
}

function validVersionRequirement(allowedVersions) {
  if (!allowedVersions || typeof allowedVersions !== 'object') return false;

  if (Object.keys(allowedVersions).length === 1)
    return versionParts(allowedVersions.exact) !== null;
  if (Object.keys(allowedVersions).length !== 2) return false;

  const lowerBound = versionParts(allowedVersions.minInclusive);
  const upperBound = versionParts(allowedVersions.maxExclusive);
  return (
    lowerBound !== null &&
    upperBound !== null &&
    compareVersions(allowedVersions.minInclusive, allowedVersions.maxExclusive) < 0
  );
}

function knownNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function knownRecord(value, key) {
  if (!value || typeof value !== 'object') return null;
  const known = knownNumber(value[key]);
  return known === null ? null : { [key]: known };
}

function normalizeUsage(usage, client, legacyCost) {
  const fields =
    client === 'claude'
      ? {
          input: 'input_tokens',
          output: 'output_tokens',
          cacheRead: 'cache_read_input_tokens',
          cacheWrite: 'cache_creation_input_tokens',
          reasoning: 'reasoning_tokens',
        }
      : {
          input: 'input',
          output: 'output',
          cacheRead: 'cacheRead',
          cacheWrite: 'cacheWrite',
          reasoning: 'reasoning',
        };

  return {
    input: knownNumber(usage?.[fields.input]),
    output: knownNumber(usage?.[fields.output]),
    cacheRead: knownNumber(usage?.[fields.cacheRead]),
    cacheWrite: knownNumber(usage?.[fields.cacheWrite]),
    reasoning: knownNumber(usage?.[fields.reasoning]),
    quota: knownRecord(usage?.quota, 'remaining'),
    cost:
      knownRecord(usage?.cost, 'usd') ??
      (client === 'claude' ? knownRecord({ usd: legacyCost }, 'usd') : null),
  };
}

function terminalEvent(client, events) {
  if (!Array.isArray(events)) return null;

  if (client === 'claude') {
    return events.find((event) => event?.type === 'result') ?? null;
  }
  return events.find((event) => event?.type === 'terminal') ?? null;
}

function terminalOutcome(client, event) {
  if (client === 'claude') {
    if (event.subtype === 'success') return { status: 'completed' };
    return { status: 'failed', reason: 'client-reported-failure', clientStatus: event.subtype };
  }

  if (event.status === 'completed') return { status: 'completed' };
  if (event.status === 'cancelled') return { status: 'cancelled' };
  if (event.status === 'failed') return { status: 'failed', reason: 'client-reported-failure' };
  return { status: 'failed', reason: 'terminal-status-unknown' };
}

function resultForTerminal(request, client, event) {
  if (
    Object.hasOwn(event, 'session') &&
    (event.session?.id !== request.session?.id || event.session?.task !== request.session?.task)
  ) {
    return { status: 'failed', reason: 'session-mismatch', started: true };
  }

  const outcome = terminalOutcome(client, event);
  const result = {
    status: outcome.status,
    ...(Object.hasOwn(outcome, 'reason') ? { reason: outcome.reason } : {}),
    started: true,
    session: request.session,
    ...(Object.hasOwn(outcome, 'clientStatus') ? { clientStatus: outcome.clientStatus } : {}),
    usage: normalizeUsage(event.usage, client, event.total_cost_usd),
  };
  if (Object.hasOwn(request, 'observation')) result.observation = request.observation;
  return result;
}

export function dispatch(request, clients) {
  const client = request?.client;
  if (!CLIENTS.has(client)) return hold('unknown-client', { client });
  if (!request?.role) return hold('required-role-empty');

  const evidence = clients?.[client]?.evidence;
  if (!evidence) return hold('evidence-missing');
  if (evidence.state === 'absent') return hold('evidence-absent');
  if (evidence.state === 'unknown') return hold('evidence-unknown');
  if (evidence.state !== 'verified') return hold('evidence-unverified');
  if (typeof evidence.pointer !== 'string' || evidence.pointer.trim() === '')
    return hold('evidence-pointer-missing');
  if (!request.session?.id || !request.session?.task) return hold('session-missing');

  const requiredCapabilities = request.requiredCapabilities;
  if (!Array.isArray(requiredCapabilities) || requiredCapabilities.length === 0) {
    return hold('required-capabilities-empty');
  }

  if (evidence.roles?.[request.role] !== 'verified')
    return hold('role-unverified', { role: request.role });

  const capabilities =
    evidence.capabilities && typeof evidence.capabilities === 'object' ? evidence.capabilities : {};
  const missingCapabilities = requiredCapabilities.filter(
    (capability) => !Object.hasOwn(capabilities, capability),
  );
  if (missingCapabilities.length > 0) return hold('missing-capabilities', { missingCapabilities });

  const unverifiedCapabilities = requiredCapabilities.filter(
    (capability) => capabilities[capability] !== 'verified',
  );
  if (unverifiedCapabilities.length > 0)
    return hold('capability-unverified', { unverifiedCapabilities });
  if (!validVersionRequirement(request.allowedVersions)) {
    return hold('version-invalid', { required: request.allowedVersions });
  }
  if (!versionMatches(evidence.version, request.allowedVersions)) {
    return hold('version-mismatch', {
      required: request.allowedVersions,
      actual: evidence.version,
    });
  }

  const events = clients?.[client]?.events;
  const outsideEvents = Array.isArray(events) ? events : [];
  const cancellation = outsideEvents.find((event) => event?.type === 'cancelled');
  if (cancellation) {
    return {
      status: 'cancelled',
      reason: cancellation.reason,
      outsideEvents,
      started: true,
      ...(Object.hasOwn(request, 'observation') ? { observation: request.observation } : {}),
    };
  }

  const terminal = terminalEvent(client, events);
  if (terminal) return resultForTerminal(request, client, terminal);

  return { status: 'failed', reason: 'terminal-missing', started: true };
}
