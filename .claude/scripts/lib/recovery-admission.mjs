import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { withoutGitLocation } from '../git-env.mjs';
import { readBoundedLines } from '../../hooks/lib/usage-readers.mjs';
import { readClaim, readRepositoryFile, revalidateClaim, targetShaOf } from './claim-records.mjs';
import { parseVerdict } from './verdict.mjs';
import {
  completedGateRoundReservationFor,
  gateRoundEvidenceRecorded,
  gateRoundStateFor,
  RECOVERY_ADMISSION_CONFLICT,
  recoveryAdmissionsFor,
  registerRecoveryAdmission,
  reserveGateRound,
} from '../queue/gate-rounds.mjs';
import { assigneeMismatchOf, gateRoundVerdict, ownerMismatchOf } from '../queue/core.mjs';
import { loadConfig } from '../queue/queue-config.mjs';
import {
  ensureItemRecordDir,
  itemRecordPathFor,
  publishItemRecordSnapshot,
  readItemRecordFile,
} from './item-records.mjs';
import { readRun, recordEvent, withRunJournalLocks } from '../run-journal.mjs';

const ATTEMPT_FIELDS = new Set(['id', 'branch', 'sourceHead']);
const OLD_STOP_FIELDS = new Set(['runId', 'stopSeq', 'sourceHead']);
const RECOVERY_CANDIDATE_FIELDS = new Set([
  'ticket',
  'verdict',
  'capability',
  'sourceIdentitySha256',
  'immutableClaimSha256',
  'oldStop',
  'attempt',
  'authorization',
]);
const SAFE_ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const SOURCE_JOURNAL_MAX_BYTES = 32 * 1024 * 1024;
const RECOVERY_RECORD_MAX_BYTES = 16 * 1024;

const SHA256 = /^[a-f0-9]{64}$/;

const directiveFailure = () => {
  throw new Error('native directive is unverifiable.');
};

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOnlyKeys = (value, keys) =>
  isRecord(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const sameRepository = (projectRoot, cwd) =>
  typeof cwd === 'string' && commonGitdirFor(projectRoot) === commonGitdirFor(cwd);

const boundedNativeRecords = (path) => {
  const lines = [];
  const reason = readBoundedLines(path, (line) => {
    if (line.length > 0) lines.push(line);
    return true;
  });
  if (reason !== null) directiveFailure();
  return lines.map((line) => {
    try {
      return { raw: line.toString('utf8'), value: JSON.parse(line.toString('utf8')) };
    } catch {
      directiveFailure();
    }
  });
};

const inspectDirectiveEnvelope = (content, requestSha256) => {
  if (typeof content !== 'string' || !SHA256.test(requestSha256)) directiveFailure();
  let directive;
  try {
    directive = JSON.parse(content);
  } catch {
    directiveFailure();
  }
  const fields = ['schemaVersion', 'directiveId', 'ticket', 'authority', 'requestSha256', 'capability'];
  if (
    !hasOnlyKeys(directive, fields) ||
    directive.schemaVersion !== 1 ||
    typeof directive.directiveId !== 'string' ||
    !SAFE_ATTEMPT_ID.test(directive.directiveId) ||
    typeof directive.ticket !== 'string' ||
    !SAFE_ATTEMPT_ID.test(directive.ticket) ||
    !['owner', 'delegated'].includes(directive.authority) ||
    !SHA256.test(directive.requestSha256) ||
    directive.requestSha256 !== requestSha256 ||
    directive.capability !== 'work-only'
  ) {
    directiveFailure();
  }
  return directive;
};

export const inspectRecoveryDirective = (
  { projectRoot, harness, sessionId, recordId, transcriptPath, requestSha256 },
  { nativeStoreRoot },
) => {
  try {
    if (
      !isAbsolute(transcriptPath) ||
      typeof nativeStoreRoot !== 'string' ||
      !isAbsolute(nativeStoreRoot) ||
      !['codex', 'claude'].includes(harness) ||
      typeof sessionId !== 'string' ||
      !SAFE_ATTEMPT_ID.test(sessionId) ||
      typeof recordId !== 'string' ||
      !SAFE_ATTEMPT_ID.test(recordId)
    ) {
      directiveFailure();
    }
    const storeRoot = realpathSync(nativeStoreRoot);
    const transcript = realpathSync(transcriptPath);
    const fromStore = relative(storeRoot, transcript);
    if (fromStore === '' || fromStore.startsWith(`..${sep}`) || fromStore === '..' || isAbsolute(fromStore)) {
      directiveFailure();
    }
    const filename = basename(transcript);
    if (
      (harness === 'codex' && (!filename.startsWith('rollout-') || !filename.endsWith(`-${sessionId}.jsonl`))) ||
      (harness === 'claude' && filename !== `${sessionId}.jsonl`)
    ) {
      directiveFailure();
    }

    const records = boundedNativeRecords(transcript);
    let raw;
    let at;
    let content;
    if (harness === 'codex') {
      const metadata = records.filter((record) => record.value?.type === 'session_meta');
      if (
        metadata.length !== 1 ||
        metadata[0].value?.payload?.id !== sessionId ||
        !sameRepository(projectRoot, metadata[0].value?.payload?.cwd)
      ) {
        directiveFailure();
      }
      const matches = records.filter(
        (record) => record.value?.type === 'response_item' && record.value?.payload?.id === recordId,
      );
      if (matches.length !== 1) directiveFailure();
      const value = matches[0].value;
      const payload = value?.payload;
      const metadataPassthrough = payload?.internal_chat_message_metadata_passthrough;
      if (
        payload?.type !== 'message' ||
        payload?.role !== 'user' ||
        !Array.isArray(payload?.content) ||
        payload.content.length !== 1 ||
        payload.content[0]?.type !== 'input_text' ||
        typeof payload.content[0]?.text !== 'string' ||
        metadataPassthrough?.content_item_kinds?.length !== 1 ||
        metadataPassthrough.content_item_kinds[0] !== 'user.text' ||
        metadataPassthrough?.content_item_metadata?.length !== 1 ||
        metadataPassthrough.content_item_metadata[0]?.provenance?.type !== 'user' ||
        typeof value?.timestamp !== 'string'
      ) {
        directiveFailure();
      }
      raw = matches[0].raw;
      at = value.timestamp;
      content = payload.content[0].text;
    } else {
      const matches = records.filter((record) => record.value?.uuid === recordId);
      if (matches.length !== 1) directiveFailure();
      const value = matches[0].value;
      if (
        value?.type !== 'user' ||
        value?.sessionId !== sessionId ||
        !sameRepository(projectRoot, value?.cwd) ||
        value?.origin?.kind !== 'human' ||
        value?.promptSource !== 'typed' ||
        value?.turnOrigin !== 'human' ||
        value?.isSidechain !== false ||
        value?.userType !== 'external' ||
        typeof value?.message?.content !== 'string' ||
        typeof value?.timestamp !== 'string' ||
        Object.hasOwn(value, 'toolUseResult') ||
        Object.hasOwn(value, 'sourceToolAssistantUUID')
      ) {
        directiveFailure();
      }
      raw = matches[0].raw;
      at = value.timestamp;
      content = value.message.content;
    }
    const directive = inspectDirectiveEnvelope(content, requestSha256);
    return {
      status: 'NATIVE_DIRECTIVE_OBSERVED',
      directive,
      reference: {
        harness,
        sessionId,
        recordId,
        recordSha256: createHash('sha256').update(raw).digest('hex'),
        contentSha256: createHash('sha256').update(content).digest('hex'),
        at,
      },
    };
  } catch {
    directiveFailure();
  }
};

const transportFailure = () => {
  throw new Error('recovery transport is unverifiable.');
};

const sourceFailure = (error) => {
  throw new Error('source history is unverifiable.', { cause: error });
};

const RECOVERY_REQUEST_FIELDS = [
  'schemaVersion',
  'ticket',
  'attempt',
  'source',
  'violation',
  'scope',
  'budget',
  'bounds',
  'authorization',
];
const NATIVE_DIRECTIVE_LOCATOR_FIELDS = ['harness', 'sessionId', 'recordId', 'transcriptPath'];

const recoveryRequestFailure = (message) => {
  throw new Error(`recovery request is unverifiable: ${message}`);
};

const coldScopeFailure = () => {
  throw new Error('cold scope report is unverifiable.');
};

export const reserveRecoveryScopeReview = async (
  { projectRoot, runDir, sourceRunDir, request, nativeDirective },
  runtime,
) => {
  if (request.schemaVersion !== 1) {
    recoveryRequestFailure('request schema version is unsupported.');
  }
  const { headSeq, ...expected } = request.source;
  const observed = inspectRecoverySource({
    projectRoot,
    ticket: request.ticket,
    claimPath: join(projectRoot, '.rig', 'claims', `${request.ticket}.json`),
    runDir: sourceRunDir,
    headSeq,
    expected,
  }).source;
  if (JSON.stringify(observed) !== JSON.stringify(expected)) {
    recoveryRequestFailure('source tuple differs from native provenance.');
  }

  const requestSha256 = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  if (!hasOnlyKeys(nativeDirective, NATIVE_DIRECTIVE_LOCATOR_FIELDS)) directiveFailure();
  const directive = inspectRecoveryDirective(
    { projectRoot, ...nativeDirective, requestSha256 },
    { nativeStoreRoot: runtime.nativeStoreRoot(nativeDirective.harness) },
  );
  if (directive.directive.ticket !== request.ticket) {
    recoveryRequestFailure('native directive ticket does not match request.');
  }

  const source = readRun({ runDir: sourceRunDir });
  const sourceIdentities = source.decisions
    .filter((decision) => decision.gate === 'reviewer-fan-out' && decision.verdict === 'launched')
    .map((decision) => JSON.stringify([sourceRunDir, decision.seq]));
  const budgetBranches = request.budget.branches;
  const initialState = gateRoundStateFor({ projectRoot });
  if (
    !Number.isInteger(request.budget.maxTotal) ||
    budgetBranches.some(
      (entry) => (initialState.rounds[entry.branch] ?? 0) < entry.minimumSpent,
    )
  ) {
    recoveryRequestFailure('cumulative budget evidence is unverifiable.');
  }
  const branchNames = new Set(budgetBranches.map((entry) => entry.branch));
  if (
    request.budget.currentBranch !== request.attempt.branch ||
    !branchNames.has(request.attempt.branch) ||
    sourceIdentities.some(
      (identity) =>
        !budgetBranches.some((entry) => initialState.receipts[entry.branch]?.includes(identity)),
    )
  ) {
    recoveryRequestFailure('cumulative budget evidence is unverifiable.');
  }

  const current = readRun({ runDir });
  const seqFloor = Math.max(
    0,
    ...[...current.events, ...current.decisions].map((entry) => entry.seq),
  );
  const max = gateRoundVerdict(
    0,
    loadConfig(join(projectRoot, '.claude', 'queue.json')).options?.maxGateRounds,
  ).max;
  const reservation = {
    branch: request.attempt.branch,
    head: request.attempt.sourceHead,
    runDir,
    seqFloor,
    token: randomUUID(),
    ticket: request.ticket,
    authorizationHead: request.attempt.sourceHead,
  };
  const result = reserveGateRound({
    branch: request.attempt.branch,
    projectRoot,
    max,
    reservation,
    hasUnaccountedEvidence: ({ receipts }) =>
      readRun({ runDir }).decisions
        .filter((decision) => decision.gate === 'reviewer-fan-out' && decision.verdict === 'launched')
        .some((decision) => {
          const identity = JSON.stringify([runDir, decision.seq]);
          return !Object.values(receipts).some((recorded) => recorded.includes(identity));
        }),
    withEvidenceLock: (_state, transition) => {
      const locked = gateRoundStateFor({ projectRoot });
      const spent = budgetBranches.reduce(
        (total, entry) => total + (locked.rounds[entry.branch] ?? 0),
        0,
      );
      const held = locked.reservations.filter((existing) => branchNames.has(existing.branch)).length;
      return spent + held >= request.budget.maxTotal
        ? { reserved: false, recoveryRefused: true }
        : transition();
    },
    afterPersist: () =>
      recordEvent({
        runDir,
        kind: 'recovery-scope-review-reserved',
        data: {
          ticket: request.ticket,
          attemptId: request.attempt.id,
          requestSha256,
          directiveRecordSha256: directive.reference.recordSha256,
          reservationToken: reservation.token,
        },
        now: runtime.now(),
      }),
  });
  if (result.reserved) {
    return {
      status: 'REVIEW_RESERVED',
      capability: 'scope-review-only',
      reservationToken: reservation.token,
    };
  }
  return {
    status: 'REVIEW_REFUSED',
    capability: 'none',
    reason: result.exhausted
      ? 'native-budget-exhausted'
      : result.pendingEvidence
        ? 'unaccounted-review-evidence'
        : 'recovery-budget-exhausted',
  };
};

export const admitRecovery = async (
  { projectRoot, runDir, sourceRunDir, request, nativeDirective, scopeReview },
  runtime,
) => {
  if (!hasOnlyKeys(request, RECOVERY_REQUEST_FIELDS)) {
    recoveryRequestFailure('unknown or missing required request fields.');
  }
  if (request.schemaVersion !== 1) {
    recoveryRequestFailure('request schema version is unsupported.');
  }
  // Refused before any check runs, so a replay leaves no trace; the same
  // test is repeated under the admission lock for a concurrent completion.
  if (
    readRun({ runDir }).events.some(
      (event) =>
        event.kind === 'recovery-work-armed' &&
        event.data?.ticket === request.ticket &&
        event.data?.attemptId === request.attempt?.id,
    )
  ) {
    recoveryRequestFailure('recovery admission already completed; a replayed request is refused.');
  }
  const { headSeq, ...expected } = request.source;
  const observed = inspectRecoverySource({
    projectRoot,
    ticket: request.ticket,
    claimPath: join(projectRoot, '.rig', 'claims', `${request.ticket}.json`),
    runDir: sourceRunDir,
    headSeq,
    expected,
  }).source;
  if (JSON.stringify(observed) !== JSON.stringify(expected)) {
    recoveryRequestFailure('source tuple differs from native provenance.');
  }
  const reference = request.violation?.record;
  const source = readRun({ runDir: sourceRunDir });
  if (!['events', 'decisions'].includes(reference?.stream)) {
    recoveryRequestFailure('violation record stream is unsupported.');
  }
  const record = source[reference.stream].find((entry) => entry.seq === reference?.seq);
  if (
    !record ||
    createHash('sha256').update(JSON.stringify(record)).digest('hex') !== reference?.sha256
  ) {
    recoveryRequestFailure('violation record hash does not match native evidence.');
  }
  if (
    record.verdict !== 'HOLD' &&
    !(
      reference.stream === 'events' &&
      record.kind === 'run-end' &&
      record.seq === observed.stopSeq
    )
  ) {
    recoveryRequestFailure('violation record is not a native HOLD.');
  }
  const requestSha256 = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  if (!hasOnlyKeys(nativeDirective, NATIVE_DIRECTIVE_LOCATOR_FIELDS)) {
    directiveFailure();
  }
  const directive = inspectRecoveryDirective(
    {
      projectRoot,
      ...nativeDirective,
      requestSha256,
    },
    { nativeStoreRoot: runtime.nativeStoreRoot(nativeDirective.harness) },
  );
  if (directive.directive.ticket !== request.ticket) {
    recoveryRequestFailure('native directive ticket does not match request.');
  }
  const report = readRepositoryFile(projectRoot, scopeReview.reportPath, {
    label: 'cold scope report',
    maxBytes: RECOVERY_RECORD_MAX_BYTES,
  });
  const current = readRun({ runDir });
  const review = current.decisions.find((decision) => decision.seq === scopeReview.decisionSeq);
  let reviewWhy;
  try {
    reviewWhy = JSON.parse(review?.why);
  } catch {
    coldScopeFailure();
  }
  if (
    createHash('sha256').update(report).digest('hex') !== reviewWhy.reportSha256
  ) {
    coldScopeFailure();
  }
  const parsed = parseVerdict(report.toString('utf8'));
  const fanout = current.decisions.find(
    (decision) =>
      decision.gate === 'reviewer-fan-out' &&
      decision.verdict === 'launched' &&
      decision.headSha === request.attempt.sourceHead &&
      decision.why === `gate-round reservation: ${scopeReview.reservationToken}` &&
      Array.isArray(decision.reviewers) &&
      decision.reviewers.includes('check-premises'),
  );
  const prelaunch = current.events.filter(
    (event) =>
      event.kind === 'recovery-scope-review-reserved' &&
      event.data?.ticket === request.ticket &&
      event.data?.attemptId === request.attempt.id &&
      event.data?.requestSha256 === requestSha256 &&
      event.data?.directiveRecordSha256 === directive.reference.recordSha256 &&
      event.data?.reservationToken === scopeReview.reservationToken,
  );
  const dispatchStart = current.events.find(
    (event) =>
      event.kind === 'dispatch-start' &&
      event.data?.agentRef === scopeReview.agentRef &&
      event.data?.agentType === scopeReview.agentType &&
      event.seq < (fanout?.seq ?? Number.NEGATIVE_INFINITY),
  );
  const dispatched = (kind, before, after) =>
    current.events.some(
      (event) =>
        event.kind === kind &&
        event.data?.agentRef === scopeReview.agentRef &&
        event.data?.agentType === scopeReview.agentType &&
        event.seq > before &&
        event.seq < after,
    );
  const completed = completedGateRoundReservationFor({
    branch: request.attempt.branch,
    projectRoot,
    token: scopeReview.reservationToken,
  });
  const evidenceIdentity = fanout ? JSON.stringify([runDir, fanout.seq]) : null;
  if (
    !parsed.ok ||
    parsed.verdict.gate !== 'check-premises' ||
    parsed.verdict.verdict !== 'PREMISES_HOLD' ||
    parsed.verdict.blockers.length !== 0 ||
    parsed.verdict.headSha !== request.attempt.sourceHead ||
    !parsed.verdict.evidence.includes(`recovery-request-sha256:${requestSha256}`) ||
    !parsed.verdict.evidence.includes(
      `native-directive-record-sha256:${directive.reference.recordSha256}`,
    ) ||
    !parsed.verdict.evidence.includes('mechanism-security:clear') ||
    parsed.verdict.evidence.includes('mechanism-security:HOLD') ||
    !parsed.verdict.evidence.includes('corrective-scope-security:clear') ||
    parsed.verdict.evidence.includes('corrective-scope-security:HOLD') ||
    !parsed.verdict.evidence.includes('historical-integration-holds:preserve') ||
    review?.gate !== parsed.verdict.gate ||
    review?.verdict !== parsed.verdict.verdict ||
    review?.headSha !== parsed.verdict.headSha ||
    reviewWhy.requestSha256 !== requestSha256 ||
    reviewWhy.directiveRecordSha256 !== directive.reference.recordSha256 ||
    reviewWhy.agentRef !== scopeReview.agentRef ||
    reviewWhy.reservationToken !== scopeReview.reservationToken ||
    prelaunch.length !== 1 ||
    !dispatchStart ||
    prelaunch[0].seq >= dispatchStart.seq ||
    !fanout ||
    !dispatched('dispatch-start', -1, fanout.seq) ||
    !dispatched('dispatch-end', fanout.seq, Number.POSITIVE_INFINITY) ||
    evidenceIdentity === null ||
    !gateRoundEvidenceRecorded({
      branch: request.attempt.branch,
      projectRoot,
      evidenceIdentity,
    }) ||
    !completed ||
    completed.runDir !== runDir ||
    completed.branch !== request.attempt.branch ||
    completed.head !== request.attempt.sourceHead ||
    completed.ticket !== request.ticket ||
    completed.authorizationHead !== request.attempt.sourceHead
  ) {
    coldScopeFailure();
  }
  const workspaceRoot = realpathSync(projectRoot);
  const authorizedWorkspaceRoot = realpathSync(request.authorization.workspace.root);
  const nativeCommonGitDir = realpathSync(commonGitdirFor(projectRoot));
  const authorizedCommonGitDir = realpathSync(
    resolve(projectRoot, request.authorization.workspace.commonGitDir),
  );
  if (
    authorizedWorkspaceRoot !== workspaceRoot ||
    authorizedCommonGitDir !== nativeCommonGitDir ||
    realpathSync(request.authorization.run.path) !== realpathSync(runDir) ||
    request.authorization.run.id !== basename(runDir) ||
    request.attempt.id !== basename(runDir) ||
    gitText(projectRoot, ['branch', '--show-current']) !== request.attempt.branch ||
    admissionStateFor(
      projectRoot,
      `.rig/recoveries/${request.ticket}.jsonl`,
      request.attempt.sourceHead,
    ) === null ||
    current.ended
  ) {
    recoveryRequestFailure('current recovery context does not match native workspace.');
  }
  let ticket;
  let actor;
  try {
    ticket = await runtime.adapter.find(request.ticket);
    actor = await runtime.adapter.currentActor();
  } catch {
    recoveryRequestFailure('provider eligibility cannot be verified.');
  }
  if (
    !ticket ||
    ticket.id !== request.ticket ||
    ticket.state !== runtime.adapter.claimedState ||
    !actor ||
    typeof actor.id !== 'string' ||
    actor.id === '' ||
    ownerMismatchOf(ticket, runtime.owner) ||
    assigneeMismatchOf(ticket, actor) ||
    runtime.adapter.resolveBlockers(ticket).length !== 0
  ) {
    recoveryRequestFailure('provider eligibility does not match the recovery request.');
  }
  const targetSha = targetShaOf(projectRoot);
  const binding = revalidateClaim({
    projectRoot,
    ticket,
    point: 'BEFORE_PR',
    targetSha,
    allowCreate: false,
    isResume: true,
  });
  const claim = readClaim(projectRoot, join(projectRoot, '.rig', 'claims', `${request.ticket}.json`));
  if (
    !['CURRENT', 'CHANGED'].includes(binding.result) ||
    request.scope.expectedResult !== binding.result ||
    request.scope.detectionId !== binding.id ||
    request.scope.targetSha !== targetSha ||
    request.scope.claimSha256 !== createHash('sha256').update(claim.raw).digest('hex')
  ) {
    recoveryRequestFailure('scope binding does not match current native evidence.');
  }
  let ci;
  try {
    ci = await runtime.readCi(request.attempt.sourceHead);
  } catch {
    recoveryRequestFailure('current CI evidence cannot be verified.');
  }
  if (ci?.complete !== true || ci.headSha !== request.attempt.sourceHead) {
    recoveryRequestFailure('current CI evidence does not match the recovery source.');
  }
  const beforeDuplicate = readRun({ runDir });
  const duplicateSeqFloor = Math.max(
    0,
    ...[...beforeDuplicate.events, ...beforeDuplicate.decisions].map((entry) => entry.seq),
  );
  const duplicate = await runtime.runDuplicateCheck({ runDir, ticket: request.ticket });
  const receipt = readRun({ runDir }).events.find(
    (event) =>
      event.seq > duplicateSeqFloor &&
      event.kind === 'duplicate-work' &&
      event.data?.ticket === request.ticket &&
      event.data?.verdict === 'clean',
  );
  if (duplicate?.exitCode !== 0 || !receipt) {
    recoveryRequestFailure('fresh duplicate receipt is missing or unverifiable.');
  }
  const budgetBranches = request.budget.branches;
  const branchNames = new Set(
    Array.isArray(budgetBranches) ? budgetBranches.map((entry) => entry?.branch) : [],
  );
  const budgetState = gateRoundStateFor({ projectRoot });
  const spent = Array.isArray(budgetBranches)
    ? budgetBranches.reduce((total, entry) => total + (budgetState.rounds[entry?.branch] ?? 0), 0)
    : 0;
  const sourceFanouts = source.decisions.filter(
    (decision) => decision.gate === 'reviewer-fan-out' && decision.verdict === 'launched',
  );
  if (
    !Number.isInteger(request.budget.maxTotal) ||
    request.budget.maxTotal <= 0 ||
    !Array.isArray(budgetBranches) ||
    budgetBranches.length === 0 ||
    branchNames.size !== budgetBranches.length ||
    !branchNames.has(request.attempt.branch) ||
    request.budget.currentBranch !== request.attempt.branch ||
    budgetBranches.some(
      (entry) =>
        typeof entry?.branch !== 'string' ||
        entry.branch === '' ||
        !Number.isInteger(entry.minimumSpent) ||
        entry.minimumSpent < 0 ||
        (budgetState.rounds[entry.branch] ?? 0) < entry.minimumSpent,
    ) ||
    spent >= request.budget.maxTotal ||
    budgetState.reservations.some((reservation) => branchNames.has(reservation.branch)) ||
    sourceFanouts.some((fanout) => {
      const identity = JSON.stringify([sourceRunDir, fanout.seq]);
      return !budgetBranches.some((entry) => budgetState.receipts[entry.branch]?.includes(identity));
    })
  ) {
    recoveryRequestFailure('cumulative budget evidence is unverifiable.');
  }
  // The head the stopped run was observed at, not the claim's baseline.
  const oldStop = {
    runId: observed.runId,
    stopSeq: observed.stopSeq,
    sourceHead: observed.headSha,
  };
  const candidate = {
    ticket: request.ticket,
    verdict: 'RECOVERY_STAGED',
    capability: 'work-only',
    sourceIdentitySha256: createHash('sha256')
      .update(claim.raw)
      .update('\0')
      .update(oldStop.runId)
      .update('\0')
      .update(String(oldStop.stopSeq))
      .update('\0')
      .update(oldStop.sourceHead)
      .digest('hex'),
    immutableClaimSha256: createHash('sha256').update(claim.raw).digest('hex'),
    oldStop,
    attempt: request.attempt,
    authorization: {
      requestSha256,
      source: request.source,
      nativeDirective: { recordSha256: directive.reference.recordSha256 },
      coldReview: {
        reportSha256: createHash('sha256').update(report).digest('hex'),
        decisionSeq: review.seq,
        reservationToken: scopeReview.reservationToken,
        agentRef: scopeReview.agentRef,
      },
      // Committed and travelling with merges, so it names the run by id, not
      // by a host path; the workspace binding is already in requestSha256.
      run: { id: request.authorization.run.id },
      budget: request.budget,
      violation: request.violation,
      bounds: request.bounds,
    },
  };
  const recordPath = itemRecordPathFor(projectRoot, 'recoveries', request.ticket);
  const receiptPointer = `.rig/recoveries/${request.ticket}.jsonl`;
  const lockDir = join(commonGitdirFor(projectRoot), 'recovery-admission-locks', request.ticket);
  mkdirSync(lockDir, { recursive: true });

  return withRunJournalLocks([lockDir], () => {
    // Classified again under the lock: a concurrent admission may have
    // moved the workspace since the check above.
    const state = admissionStateFor(projectRoot, receiptPointer, request.attempt.sourceHead);
    if (state === null) {
      recoveryRequestFailure('current recovery context does not match native workspace.');
    }
    // One admission per stopped run on this host, whichever worktree asks.
    if (
      recoveryAdmissionsFor({ projectRoot }).some(
        (entry) =>
          entry.sourceIdentitySha256 === candidate.sourceIdentitySha256 &&
          entry.runId !== request.authorization.run.id,
      )
    ) {
      recoveryRequestFailure('this stopped run is already admitted from another run.');
    }
    ensureItemRecordDir(projectRoot, 'recoveries');
    const local = readItemRecordFile(recordPath, {
      maxBytes: RECOVERY_RECORD_MAX_BYTES,
      strictUtf8: true,
    });
    const candidateLine = `${JSON.stringify(candidate)}\n`;
    let snapshot;
    if (state === 'fresh') {
      snapshot = `${local.exists ? local.text : ''}${candidateLine}`;
      if (Buffer.byteLength(snapshot, 'utf8') > RECOVERY_RECORD_MAX_BYTES) {
        recoveryRequestFailure('recovery receipt exceeds its bounded publication size.');
      }
      publishItemRecordSnapshot(recordPath, snapshot);
    } else {
      // Resuming an interrupted admission: the receipt on disk must be the
      // history committed at the attempt head plus exactly the row this
      // request produces, so a resume can neither truncate that history nor
      // carry a different row. The candidate holds no clock or random value,
      // so the same request rebuilds the same row.
      const committed = committedReceiptAt(projectRoot, request.attempt.sourceHead, receiptPointer);
      if (!local.exists || local.text !== `${committed.toString('utf8')}${candidateLine}`) {
        recoveryRequestFailure('interrupted recovery receipt does not match this request.');
      }
      snapshot = local.text;
    }
    const receiptSha256 = createHash('sha256').update(Buffer.from(snapshot, 'utf8')).digest('hex');
    const attemptEvents = (kind) =>
      readRun({ runDir }).events.filter(
        (event) =>
          event.kind === kind &&
          event.data?.ticket === request.ticket &&
          event.data?.attemptId === request.attempt.id,
      );
    // A completed admission is a durable fact, not the flag's current state:
    // without it a later disarm would make a replay look like an interrupted
    // arm, and the replay would re-arm the flag.
    if (attemptEvents('recovery-work-armed').length !== 0) {
      recoveryRequestFailure('recovery admission already completed; a replayed request is refused.');
    }
    if (state !== 'committed' && attemptEvents('recovery-receipt-staged').length === 0) {
      recordEvent({
        runDir,
        kind: 'recovery-receipt-staged',
        data: {
          ticket: request.ticket,
          receiptSha256,
          sourceIdentitySha256: candidate.sourceIdentitySha256,
          attemptId: request.attempt.id,
          sourceHead: request.attempt.sourceHead,
        },
        now: runtime.now(),
      });
    }
    if (state !== 'committed') {
      execFileSync('git', ['-C', projectRoot, 'add', receiptPointer], { env: withoutGitLocation() });
      execFileSync('git', ['-C', projectRoot, 'commit', '-m', `stage recovery receipt for ${request.ticket}`], {
        env: withoutGitLocation(),
      });
    }
    const transport = inspectRecoveryTransport({
      projectRoot,
      ticket: request.ticket,
      runDir,
      receiptSha256,
    });
    if (transport.status !== 'TRANSPORT_VERIFIED') transportFailure();
    try {
      registerRecoveryAdmission({
        projectRoot,
        entry: {
          schemaVersion: 1,
          ticket: request.ticket,
          sourceIdentitySha256: candidate.sourceIdentitySha256,
          runId: request.authorization.run.id,
          branches: request.budget.branches.map((entry) => entry.branch),
          maxTotal: request.budget.maxTotal,
          transportCommit: transport.transportCommit,
          receiptSha256,
          runPath: realpathSync(runDir),
        },
      });
    } catch (error) {
      if (error?.code === RECOVERY_ADMISSION_CONFLICT) {
        recoveryRequestFailure('this stopped run is already admitted from another run.');
      }
      throw new Error(`recovery admission registry could not be written: ${error?.message ?? error}`, {
        cause: error,
      });
    }
    const priorAdmissions = attemptEvents('recovery-admitted');
    if (
      priorAdmissions.length > 1 ||
      priorAdmissions.some(
        (event) =>
          event.data.receiptSha256 !== receiptSha256 ||
          event.data.transportCommit !== transport.transportCommit,
      )
    ) {
      transportFailure();
    }
    const admitted =
      priorAdmissions[0] ??
      recordEvent({
        runDir,
        kind: 'recovery-admitted',
        data: {
          ticket: request.ticket,
          attemptId: request.attempt.id,
          capability: 'work-only',
          integration: 'HOLD',
          receiptSha256,
          transportCommit: transport.transportCommit,
          sourceHead: request.attempt.sourceHead,
        },
        now: runtime.now(),
      });
    const binding = { ticket: request.ticket, receiptSha256, transportCommit: transport.transportCommit };
    if (!runtime.flags.verify(binding)) runtime.flags.arm(binding);
    if (!runtime.flags.verify(binding)) recoveryRequestFailure('WORK flag did not remain armed.');
    recordEvent({
      runDir,
      kind: 'recovery-work-armed',
      data: { ticket: request.ticket, attemptId: request.attempt.id, receiptSha256 },
      now: runtime.now(),
    });
    return {
      status: 'WORK_ADMITTED',
      capability: 'work-only',
      integration: 'HOLD',
      attemptId: request.attempt.id,
      receiptSha256,
      transportCommit: transport.transportCommit,
      admissionSeq: admitted.seq,
    };
  });
};

const gitBytes = (projectRoot, args) =>
  execFileSync('git', ['-C', projectRoot, ...args], { env: withoutGitLocation() });

const gitText = (projectRoot, args) =>
  execFileSync('git', ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    env: withoutGitLocation(),
  }).trim();

const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// The receipt bytes committed at a revision, or empty when the revision has
// no receipt there. A revision that is not a commit id is refused, never
// handed to git as an option.
const committedReceiptAt = (projectRoot, revision, receiptPointer) => {
  if (typeof revision !== 'string' || !COMMIT_SHA.test(revision)) transportFailure();
  const listed = gitText(projectRoot, ['ls-tree', '--name-only', revision, '--', receiptPointer]);
  return listed === receiptPointer ? gitBytes(projectRoot, ['show', `${revision}:${receiptPointer}`]) : Buffer.alloc(0);
};

// Where an admission of this attempt has left the workspace: untouched
// (`fresh`), interrupted after publishing the receipt (`uncommitted`), or
// interrupted after its transport commit (`committed`). Anything else, such
// as another dirty path or another commit, is null and is refused.
const RESUMABLE_RECEIPT_STATUS = new Set(['??', 'A ', 'AM', 'M ', ' M', 'MM']);
const admissionStateFor = (projectRoot, receiptPointer, sourceHead) => {
  const head = gitText(projectRoot, ['rev-parse', 'HEAD']);
  const entries = execFileSync(
    'git',
    ['-C', projectRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { encoding: 'utf8', env: withoutGitLocation() },
  )
    .split('\0')
    .filter(Boolean);
  if (head === sourceHead) {
    if (entries.length === 0) return 'fresh';
    const [entry] = entries;
    return entries.length === 1 &&
      RESUMABLE_RECEIPT_STATUS.has(entry.slice(0, 2)) &&
      entry.slice(3) === receiptPointer
      ? 'uncommitted'
      : null;
  }
  if (entries.length !== 0) return null;
  const parents = gitText(projectRoot, ['show', '-s', '--format=%P', 'HEAD']).split(' ').filter(Boolean);
  const changed = gitText(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])
    .split('\n')
    .filter(Boolean);
  return parents.length === 1 &&
    parents[0] === sourceHead &&
    changed.length === 1 &&
    changed[0] === receiptPointer
    ? 'committed'
    : null;
};

const transportCommitFor = (projectRoot, receiptPointer, receiptBytes, sourceHead) => {
  const candidates = [];
  for (const line of gitText(projectRoot, ['rev-list', '--parents', 'HEAD']).split('\n')) {
    const [commit, ...parents] = line.split(' ');
    if (parents.length !== 1 || parents[0] !== sourceHead) continue;
    const changed = gitText(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])
      .split('\n')
      .filter(Boolean);
    if (changed.length !== 1 || changed[0] !== receiptPointer) continue;
    if (gitBytes(projectRoot, ['show', `${commit}:${receiptPointer}`]).equals(receiptBytes)) {
      candidates.push(commit);
    }
  }
  if (candidates.length > 1) transportFailure();
  return candidates[0] ?? null;
};

export const inspectRecoveryTransport = ({ projectRoot, ticket, runDir, receiptSha256 }) => {
  try {
    const receiptPointer = `.rig/recoveries/${ticket}.jsonl`;
    const receipt = readItemRecordFile(itemRecordPathFor(projectRoot, 'recoveries', ticket), {
      maxBytes: 16 * 1024,
      strictUtf8: true,
    });
    if (!receipt.exists || receipt.text === '' || !receipt.text.endsWith('\n')) transportFailure();
    const receiptBytes = Buffer.from(receipt.text, 'utf8');
    const actualReceiptSha256 = createHash('sha256').update(receiptBytes).digest('hex');
    if (actualReceiptSha256 !== receiptSha256) transportFailure();
    const rows = receipt.text.trimEnd().split('\n');
    const candidate = JSON.parse(rows.at(-1));
    if (
      !candidate ||
      candidate.ticket !== ticket ||
      candidate.verdict !== 'RECOVERY_STAGED' ||
      typeof candidate.sourceIdentitySha256 !== 'string' ||
      typeof candidate.attempt?.id !== 'string' ||
      typeof candidate.attempt?.sourceHead !== 'string'
    ) {
      transportFailure();
    }
    // Every row before the new one is exactly the history committed at the
    // attempt head, a one-row receipt included: a receipt that drops a prior
    // row is not a transport of that history.
    const priorRows = Buffer.from(
      rows.length > 1 ? `${rows.slice(0, -1).join('\n')}\n` : '',
      'utf8',
    );
    if (
      !committedReceiptAt(projectRoot, candidate.attempt.sourceHead, receiptPointer).equals(priorRows)
    ) {
      transportFailure();
    }

    const fresh = readRun({ runDir });
    if (fresh.ended) transportFailure();
    const matching = fresh.events.filter(
      (event) =>
        event.kind === 'recovery-receipt-staged' &&
        event.data?.ticket === ticket &&
        event.data?.receiptSha256 === receiptSha256 &&
        event.data?.sourceIdentitySha256 === candidate.sourceIdentitySha256 &&
        event.data?.attemptId === candidate.attempt.id &&
        event.data?.sourceHead === candidate.attempt.sourceHead,
    );
    const staged = fresh.events.filter((event) => event.kind === 'recovery-receipt-staged');
    if (staged.length === 0) return { status: 'PENDING_TRANSPORT', reason: 'journal-missing' };
    if (matching.length !== 1 || staged.length !== 1) transportFailure();

    const transportCommit = transportCommitFor(
      projectRoot,
      receiptPointer,
      receiptBytes,
      candidate.attempt.sourceHead,
    );
    if (transportCommit === null) {
      let headReceipt = null;
      try {
        headReceipt = gitBytes(projectRoot, ['show', `HEAD:${receiptPointer}`]);
      } catch {
        // A missing receipt at HEAD is the pending case handled below.
      }
      if (headReceipt?.equals(receiptBytes)) transportFailure();
      const elsewhere = gitText(projectRoot, ['rev-list', '--all']).split('\n').some((commit) => {
        const parents = gitText(projectRoot, ['show', '-s', '--format=%P', commit]).split(' ').filter(Boolean);
        if (parents.length !== 1 || parents[0] !== candidate.attempt.sourceHead) return false;
        const changed = gitText(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])
          .split('\n')
          .filter(Boolean);
        return (
          changed.length === 1 &&
          changed[0] === receiptPointer &&
          gitBytes(projectRoot, ['show', `${commit}:${receiptPointer}`]).equals(receiptBytes)
        );
      });
      return elsewhere
        ? { status: 'PENDING_TRANSPORT', reason: 'transport-stale' }
        : { status: 'PENDING_TRANSPORT', reason: 'receipt-uncommitted' };
    }
    if (!gitBytes(projectRoot, ['show', `HEAD:${receiptPointer}`]).equals(receiptBytes)) {
      transportFailure();
    }
    return {
      status: 'TRANSPORT_VERIFIED',
      receiptSha256,
      transportCommit,
      journalSeq: matching[0].seq,
      attemptId: candidate.attempt.id,
    };
  } catch (error) {
    if (error?.message === 'recovery transport is unverifiable.') throw error;
    transportFailure();
  }
};

const sourceRootFor = (runDir, runId) => {
  const runsDir = dirname(runDir);
  const claudeDir = dirname(runsDir);
  const sourceRoot = realpathSync(dirname(claudeDir));
  if (
    basename(runDir) !== runId ||
    basename(runsDir) !== 'runs' ||
    basename(claudeDir) !== '.claude' ||
    realpathSync(
      execFileSync('git', ['-C', sourceRoot, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        env: withoutGitLocation(),
      }).trim(),
    ) !== sourceRoot
  ) {
    throw new Error('source run path is not a native repository run.');
  }
  return sourceRoot;
};

const completeJournalBytes = (projectRoot, path, label) => {
  const bytes = readRepositoryFile(projectRoot, path, {
    label,
    maxBytes: SOURCE_JOURNAL_MAX_BYTES,
  });
  if (bytes.length === 0 || bytes.at(-1) !== 0x0a) {
    throw new Error(`${label} has an incomplete tail.`);
  }
  return bytes;
};

const sourceObservationFor = (events, ticket, claimPointer, claimSha256, selection) => {
  const matchingRevalidationBefore = (seq) =>
    events.some(
      (event) =>
        event.seq < seq &&
        event.kind === 'revalidation' &&
        event.data?.schemaVersion === 1 &&
        event.data?.ticket === ticket &&
        event.data?.point === 'BEFORE_PR' &&
        ['CHANGED', 'CURRENT'].includes(event.data?.result) &&
        event.data?.sourcePointer === claimPointer &&
        event.data?.evidence?.claim === claimPointer,
    );
  const matchingSelectedBaselineBefore = (seq) =>
    selection?.seq < seq &&
    events.some(
      (event) =>
        event.seq < seq &&
        event.kind === 'revalidation' &&
        event.data?.schemaVersion === 1 &&
        event.data?.ticket === ticket &&
        event.data?.point === 'SELECT' &&
        event.data?.result === 'BASELINE_CREATED' &&
        event.data?.sourcePointer === claimPointer &&
        event.data?.evidence?.claim === claimPointer,
    );
  const matchingDispatchBefore = (seq, head) =>
    events.some(
      (event) =>
        event.seq < seq &&
        event.kind === 'native-diagnostic-dispatched' &&
        event.data?.ticket === ticket &&
        event.data?.head === head,
    );
  const matchingOwnerContinuationBefore = (seq) =>
    events.some(
      (event) =>
        event.seq < seq &&
        event.kind === 'owner-authorized-bounded-diagnostic-continuation' &&
        event.data?.task === ticket &&
        event.data?.claimSha256 === claimSha256 &&
        typeof event.data?.head === 'string',
    );
  const observations = [];
  for (const event of events) {
    const data = event.data;
    let head = null;
    if (
      event.kind === 'continuation' &&
      data?.schemaVersion === 1 &&
      data?.ticket === ticket &&
      typeof data?.head === 'string' &&
      matchingRevalidationBefore(event.seq) &&
      matchingOwnerContinuationBefore(event.seq)
    ) {
      head = data.head;
    } else if (
      event.kind === 'native-diagnostic-dispatched' &&
      data?.ticket === ticket &&
      typeof data?.head === 'string' &&
      matchingRevalidationBefore(event.seq)
    ) {
      head = data.head;
    } else if (
      ['native-diagnostics-checkpoint-committed', 'already-dispatched-native-checkpoint-completed'].includes(
        event.kind,
      ) &&
      typeof data?.head === 'string' &&
      matchingRevalidationBefore(event.seq)
    ) {
      head = data.head;
    } else if (
      event.kind === 'commit-precommit-receipt-captured' &&
      typeof data?.commit === 'string' &&
      matchingRevalidationBefore(event.seq) &&
      matchingDispatchBefore(event.seq, data.commit)
    ) {
      head = data.commit;
    } else if (
      event.kind === 'diagnostic-task-stopped-inconclusive' &&
      data?.ticket === ticket &&
      typeof data?.head === 'string' &&
      (matchingRevalidationBefore(event.seq) || matchingSelectedBaselineBefore(event.seq))
    ) {
      head = data.head;
    }
    if (head !== null) {
      observations.push({
        head,
        evidence: {
          stream: 'events',
          seq: event.seq,
          kind: event.kind,
          role: 'source-observation',
        },
      });
    }
  }
  return observations;
};

export const inspectRecoverySource = ({
  projectRoot,
  ticket,
  claimPath,
  runDir,
  headSeq,
  expected,
}) => {
  try {
    const sourceRoot = sourceRootFor(runDir, expected.runId);
    if (commonGitdirFor(projectRoot) !== commonGitdirFor(sourceRoot)) {
      throw new Error('source run belongs to a different Git repository.');
    }

    const canonicalClaimPath = join(projectRoot, '.rig', 'claims', `${ticket}.json`);
    if (resolve(claimPath) !== resolve(canonicalClaimPath)) {
      throw new Error('source claim path is not canonical for the ticket.');
    }
    const { parsed: claim, raw: claimBytes } = readClaim(projectRoot, canonicalClaimPath);
    if (
      claim.ticket !== ticket ||
      claim.workflowClaim?.claimedState !== 'in-progress' ||
      typeof claim.fingerprints.scope.targetSha !== 'string'
    ) {
      throw new Error('source claim has no immutable workflow identity.');
    }

    const eventsPath = join(runDir, 'events.jsonl');
    const decisionsPath = join(runDir, 'decisions.jsonl');
    const eventsBytes = completeJournalBytes(sourceRoot, eventsPath, 'source events journal');
    const decisionsBytes = completeJournalBytes(sourceRoot, decisionsPath, 'source decisions journal');
    const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
    if (
      digest(claimBytes) !== expected.claimSha256 ||
      digest(eventsBytes) !== expected.eventsSha256 ||
      digest(decisionsBytes) !== expected.decisionsSha256
    ) {
      throw new Error('source history digest does not match expected bytes.');
    }

    const source = readRun({ runDir });
    const records = [...source.events, ...source.decisions].sort((left, right) => left.seq - right.seq);
    const terminal = records.at(-1);
    if (
      !source.ended ||
      terminal?.kind !== 'run-end' ||
      terminal.seq !== expected.stopSeq ||
      terminal.seq !== records.length
    ) {
      throw new Error('source run has no matching terminal native run-end.');
    }
    const claimPointer = `.rig/claims/${ticket}.json`;
    const selection = source.decisions.filter((record) => record.gate === 'item-selection').at(-1);
    const observations = sourceObservationFor(
      source.events.filter((event) => event.seq < terminal.seq),
      ticket,
      claimPointer,
      digest(claimBytes),
      selection?.verdict === `taken ${ticket}` ? selection : null,
    );
    let headSha;
    let headEvidence;
    if (observations.length > 0) {
      for (let index = 1; index < observations.length; index += 1) {
        gitBytes(sourceRoot, [
          'merge-base',
          '--is-ancestor',
          observations[index - 1].head,
          observations[index].head,
        ]);
      }
      const observation = observations.at(-1);
      if (
        observation.evidence.seq !== headSeq ||
        observation.head !== expected.headSha ||
        (expected.headEvidence &&
          (expected.headEvidence.stream !== observation.evidence.stream ||
            expected.headEvidence.seq !== observation.evidence.seq ||
            expected.headEvidence.kind !== observation.evidence.kind ||
            expected.headEvidence.role !== observation.evidence.role))
      ) {
        throw new Error('source run has no matching native source observation.');
      }
      headSha = observation.head;
      headEvidence = observation.evidence;
    } else {
      if (selection?.verdict !== `taken ${ticket}` || selection.seq >= terminal.seq) {
        throw new Error('source run does not select the immutable claim ticket.');
      }
      const headRecord = source.decisions.find((record) => record.seq === headSeq);
      if (
        headRecord?.gate !== 'reviewer-fan-out' ||
        headRecord.verdict !== 'launched' ||
        headRecord.seq <= selection.seq ||
        headRecord.seq >= terminal.seq ||
        headRecord.headSha !== expected.headSha
      ) {
        throw new Error('source run has no matching native reviewer head decision.');
      }
      headSha = headRecord.headSha;
      headEvidence = {
        stream: 'decisions',
        seq: headRecord.seq,
        kind: headRecord.gate,
        role: 'decision-anchor',
      };
    }

    const committedClaim = gitBytes(sourceRoot, ['show', `${expected.headSha}:${claimPointer}`]);
    if (!committedClaim.equals(claimBytes)) {
      throw new Error('source claim differs from the native-head Git object.');
    }
    gitBytes(sourceRoot, ['cat-file', '-e', `${expected.headSha}^{commit}`]);
    gitBytes(sourceRoot, ['cat-file', '-e', `${claim.fingerprints.scope.targetSha}^{commit}`]);

    return {
      status: 'SOURCE_VERIFIED',
      source: {
        runId: expected.runId,
        stopSeq: terminal.seq,
        sourceHead: claim.fingerprints.scope.targetSha,
        headSha,
        headEvidence,
        claimSha256: digest(claimBytes),
        eventsSha256: digest(eventsBytes),
        decisionsSha256: digest(decisionsBytes),
      },
    };
  } catch (error) {
    sourceFailure(error);
  }
};

const assertKnownAttemptFields = (attempt) => {
  if (Object.keys(attempt).some((field) => !ATTEMPT_FIELDS.has(field))) {
    throw new Error('recovery attempt has unknown fields.');
  }
  if (!SAFE_ATTEMPT_ID.test(attempt.id)) {
    throw new Error('recovery attempt id is unsafe.');
  }
};

const assertKnownOldStopFields = (oldStop) => {
  if (Object.keys(oldStop).some((field) => !OLD_STOP_FIELDS.has(field))) {
    throw new Error('source stop has unknown fields.');
  }
};

const worktreesFor = (projectRoot) =>
  execFileSync('git', ['-C', projectRoot, 'worktree', 'list', '--porcelain', '-z'], {
    encoding: 'utf8',
    env: withoutGitLocation(),
  })
    .split('\0')
    .filter((entry) => entry.startsWith('worktree '))
    .map((entry) => entry.slice('worktree '.length));

const commonGitdirFor = (projectRoot) =>
  execFileSync(
    'git',
    ['-C', projectRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8', env: withoutGitLocation() },
  ).trim();

const recoveryRecordsFor = (projectRoot, ticket) => {
  const record = readItemRecordFile(itemRecordPathFor(projectRoot, 'recoveries', ticket), {
    maxBytes: RECOVERY_RECORD_MAX_BYTES,
    strictUtf8: true,
  });
  if (!record.exists) return [];
  if (record.text !== '' && !record.text.endsWith('\n')) {
    throw new Error('recovery records must end with a newline; refusing an incomplete record.');
  }
  return record.text.split('\n').filter(Boolean).map((line) => {
    const candidate = JSON.parse(line);
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      candidate.verdict !== 'RECOVERY_STAGED' ||
      Object.keys(candidate).some((field) => !RECOVERY_CANDIDATE_FIELDS.has(field))
    ) {
      throw new Error('recovery record has unknown fields; refusing to append.');
    }
    if (
      typeof candidate.sourceIdentitySha256 !== 'string' ||
      candidate.sourceIdentitySha256.trim() === ''
    ) {
      throw new Error('recovery record has no usable source identity; refusing to append.');
    }
    return candidate;
  });
};

export const stageRecoveryCandidate = ({ projectRoot, ticket, claimPath, sourceStopPath, attempt }) => {
  assertKnownAttemptFields(attempt);
  const recordPath = itemRecordPathFor(projectRoot, 'recoveries', ticket);
  const immutableClaim = readRepositoryFile(projectRoot, claimPath, {
    label: 'immutable claim',
    maxBytes: 256 * 1024,
  });
  const oldStop = JSON.parse(
    readRepositoryFile(projectRoot, sourceStopPath, {
      label: 'source stop',
      maxBytes: 256 * 1024,
    }).toString('utf8'),
  );
  assertKnownOldStopFields(oldStop);
  const candidate = {
    ticket,
    verdict: 'RECOVERY_STAGED',
    capability: 'work-only',
    sourceIdentitySha256: createHash('sha256')
      .update(immutableClaim)
      .update('\0')
      .update(oldStop.runId)
      .update('\0')
      .update(String(oldStop.stopSeq))
      .update('\0')
      .update(oldStop.sourceHead)
      .digest('hex'),
    immutableClaimSha256: createHash('sha256').update(immutableClaim).digest('hex'),
    oldStop,
    attempt,
  };
  const lockDir = join(commonGitdirFor(projectRoot), 'recovery-admission-locks', ticket);
  mkdirSync(lockDir, { recursive: true });

  return withRunJournalLocks([lockDir], () => {
    const existing = worktreesFor(projectRoot).flatMap((worktree) =>
      recoveryRecordsFor(worktree, ticket),
    );
    const matching = existing.find(
      (record) => record.sourceIdentitySha256 === candidate.sourceIdentitySha256,
    );
    if (matching) {
      return JSON.stringify(matching) === JSON.stringify(candidate)
        ? { status: 'PENDING_TRANSPORT', candidate: matching }
        : { status: 'CONFLICT' };
    }

    ensureItemRecordDir(projectRoot, 'recoveries');
    const local = readItemRecordFile(recordPath, {
      maxBytes: RECOVERY_RECORD_MAX_BYTES,
      strictUtf8: true,
    });
    const snapshot = `${local.exists ? local.text : ''}${JSON.stringify(candidate)}\n`;
    if (Buffer.byteLength(snapshot, 'utf8') > RECOVERY_RECORD_MAX_BYTES) {
      throw new Error('recovery record snapshot exceeds its bounded publication size.');
    }
    publishItemRecordSnapshot(recordPath, snapshot);
    return { status: 'PENDING_TRANSPORT', candidate };
  });
};
