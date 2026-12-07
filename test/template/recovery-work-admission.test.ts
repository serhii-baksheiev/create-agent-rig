import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { modeBitsDeny, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(root, '.claude', 'scripts', 'git-env.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };
const admissionUrl = pathToFileURL(
  path.join(
    root,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'lib',
    'recovery-admission.mjs',
  ),
).href;
const journalUrl = pathToFileURL(
  path.join(root, 'templates', 'agent-os', 'universal', '.claude', 'scripts', 'run-journal.mjs'),
).href;
const claimsUrl = pathToFileURL(
  path.join(
    root,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'lib',
    'claim-records.mjs',
  ),
).href;
const roundsUrl = pathToFileURL(
  path.join(
    root,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'queue',
    'gate-rounds.mjs',
  ),
).href;

type WorkResult = {
  status: 'WORK_ADMITTED';
  capability: 'work-only';
  integration: 'HOLD';
  attemptId: string;
  receiptSha256: string;
  transportCommit: string;
  admissionSeq: number;
};
type ScopeReviewResult =
  | {
      status: 'REVIEW_REFUSED';
      capability: 'none';
      reason: 'recovery-budget-exhausted' | 'native-budget-exhausted';
    }
  | {
      status: 'REVIEW_RESERVED';
      capability: 'scope-review-only';
      reservationToken: string;
    };
type Admission = {
  inspectRecoverySource: (input: Record<string, unknown>) => { source: Record<string, unknown> };
  admitRecovery?: (
    input: Record<string, unknown>,
    runtime: Record<string, unknown>,
  ) => Promise<WorkResult>;
  reserveRecoveryScopeReview?: (
    input: Record<string, unknown>,
    runtime: Record<string, unknown>,
  ) => Promise<ScopeReviewResult>;
};
type WorkFixtureOptions = {
  mutateRequest?: (
    request: Record<string, unknown>,
    context: { sourceFanout: Record<string, unknown>; projectRoot: string; origin: string },
  ) => void;
  mutateNativeDirective?: (directive: Record<string, unknown>) => void;
  mutateReport?: (report: Record<string, unknown>) => void;
  mutateReview?: (review: Record<string, unknown>) => void;
  omitDispatchStart?: boolean;
  omitDispatchEnd?: boolean;
  fanoutReservationToken?: string;
  skipConsume?: boolean;
  consumeReservationForOtherRun?: boolean;
  terminalDiagnosticStop?: boolean;
  mutateCurrentTicket?: (ticket: Record<string, unknown>) => void;
  expectedScopeResult?: 'CURRENT' | 'CHANGED';
  historicalBudgetRounds?: { branch: string; rounds: number }[];
  pendingBudgetReservation?: boolean;
  omitHistoricalBudgetRecord?: boolean;
  committedBudgetPolicy?: boolean;
  priorCommittedBudgetPolicy?: boolean;
  prelaunchScopeReview?: 'before-dispatch' | 'after-dispatch-start';
  rebindPrelaunchDirective?: boolean;
  // RP-553 (B): commits one opaque, unrelated recovery row for this ticket
  // right after the 'claim' commit and before `sourceHead` is captured, so
  // every closure already wired to `sourceHead` (coldFanout, the report, the
  // review, the pre-launch reservation, request.attempt.sourceHead) agrees
  // for free that the admitted attempt's own sourceHead already carries one
  // committed receipt row.
  priorReceiptRow?: boolean;
};
const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: withoutGitLocation() }).trim();
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

const newWorkFixture = async ({
  mutateRequest = () => {},
  mutateNativeDirective = () => {},
  mutateReport = () => {},
  mutateReview = () => {},
  omitDispatchStart = false,
  omitDispatchEnd = false,
  fanoutReservationToken = undefined,
  skipConsume = false,
  consumeReservationForOtherRun = false,
  terminalDiagnosticStop = false,
  mutateCurrentTicket = () => {},
  expectedScopeResult = 'CURRENT',
  historicalBudgetRounds = [],
  pendingBudgetReservation = false,
  omitHistoricalBudgetRecord = false,
  committedBudgetPolicy = false,
  priorCommittedBudgetPolicy = false,
  prelaunchScopeReview = undefined,
  rebindPrelaunchDirective = false,
  priorReceiptRow = false,
}: WorkFixtureOptions = {}) => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-work-'));
  const origin = await mkdtemp(path.join(tmpdir(), 'recovery-work-origin-'));
  const ticketId = 'RP-598';
  const branch = 'fix/rp598-recovery';
  const sourceRunId = '20261127-rp598-stopped';
  const sourceRunDir = path.join(projectRoot, '.claude', 'runs', sourceRunId);
  const runId = 'rp598-recovery-work-1';
  const runDir = path.join(projectRoot, '.claude', 'runs', runId);
  const otherRunDir = path.join(projectRoot, '.claude', 'runs', 'rp598-other-cold-review');
  const claimPath = path.join(projectRoot, '.rig', 'claims', `${ticketId}.json`);
  await mkdir(sourceRunDir, { recursive: true });
  await mkdir(runDir, { recursive: true });
  await mkdir(path.dirname(claimPath), { recursive: true });
  await writeFile(
    path.join(projectRoot, '.gitignore'),
    '.claude/runs/\n.claude/gate-rounds.json\n',
  );
  await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
  await writeFile(
    path.join(projectRoot, '.rig', 'revalidation.json'),
    `${JSON.stringify({ schemaVersion: 1, detection: { mode: 'pull', sources: ['run-state', 'journal'], acceptedLatency: '24h', push: false }, pairedFacts: [] })}\n`,
  );
  await writeFile(
    path.join(projectRoot, '.claude', 'queue.json'),
    `${JSON.stringify({ adapter: 'plan-md', options: { maxGateRounds: 4 } })}\n`,
  );
  git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
  if (committedBudgetPolicy) {
    await cp(
      path.join(root, 'templates', 'agent-os', 'universal', '.claude', 'scripts'),
      path.join(projectRoot, '.claude', 'scripts'),
      { recursive: true },
    );
    await cp(
      path.join(root, 'templates', 'agent-os', 'universal', '.claude', 'hooks', 'lib'),
      path.join(projectRoot, '.claude', 'hooks', 'lib'),
      { recursive: true },
    );
    git(projectRoot, ['add', '.claude/scripts', '.claude/hooks/lib']);
  }
  git(projectRoot, [
    'add',
    '.gitignore',
    '.rig/revalidation.json',
    '.claude/queue.json',
    'seed.txt',
  ]);
  git(projectRoot, [
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'seed',
  ]);
  git(origin, ['init', '--bare', '-q']);
  git(projectRoot, ['remote', 'add', 'origin', origin]);
  git(projectRoot, ['push', '-q', '-u', 'origin', 'main']);
  git(projectRoot, ['checkout', '-q', '-b', branch]);
  const claims = await import(`${claimsUrl}?work=${Date.now()}`);
  const ticket: {
    id: string;
    title: string;
    body: string | null;
    state: string;
    labels: string[];
    blockedBy: { id: string; resolved: boolean }[];
    blocks: unknown[];
    commentary: { count: number; ids: string[]; complete: boolean };
    owner: string | null;
    assignee: string | null;
  } = {
    id: ticketId,
    title: 'synthetic recovery',
    body: null,
    state: 'open',
    labels: [],
    blockedBy: [],
    blocks: [],
    commentary: { count: 0, ids: [], complete: true },
    owner: null,
    assignee: null,
  };
  expect(
    claims.revalidateClaim({
      projectRoot,
      ticket,
      point: 'SELECT',
      targetSha: claims.targetShaOf(projectRoot),
      allowCreate: true,
    }).result,
  ).toBe('BASELINE_CREATED');
  ticket.state = 'in-progress';
  claims.recordClaimTransition({ projectRoot, ticket, claimedState: 'in-progress' });
  git(projectRoot, ['add', `.rig/claims/${ticketId}.json`]);
  git(projectRoot, [
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'claim',
  ]);
  let priorReceiptBytes: Buffer | null = null;
  if (priorReceiptRow) {
    // An opaque, unrelated-attempt row committed before `sourceHead` is even
    // captured below, so every fixture value derived from `sourceHead`
    // (coldFanout's headSha, the report, the review, the pre-launch
    // reservation, request.attempt.sourceHead) sees it for free: the
    // admitted attempt's own sourceHead tree already carries one committed
    // receipt row, exactly as a real second recovery attempt on this ticket
    // would find it.
    const recoveriesDir = path.join(projectRoot, '.rig', 'recoveries');
    await mkdir(recoveriesDir, { recursive: true });
    const priorRecoveryPath = path.join(recoveriesDir, `${ticketId}.jsonl`);
    const priorLine = `${JSON.stringify({
      ticket: ticketId,
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      sourceIdentitySha256: 'f'.repeat(64),
      immutableClaimSha256: 'f'.repeat(64),
      oldStop: { runId: 'rp598-prior-stop', stopSeq: 1, sourceHead: 'a'.repeat(40) },
      attempt: { id: 'rp598-prior-attempt', branch, sourceHead: 'b'.repeat(40) },
      // A benign, unrelated-branch budget: `recoveryBudgetFor` only matches a
      // candidate whose `authorization.budget.branches` names the branch of
      // the reservation under test, so this prior row is inert history for
      // every reservation this fixture makes on `branch` -- it must not
      // itself become "the" committed cumulative-budget policy.
      authorization: {
        budget: {
          branches: [{ branch: 'unrelated-prior-branch', minimumSpent: 0 }],
          currentBranch: 'unrelated-prior-branch',
          maxTotal: 1,
        },
        run: {
          id: 'rp598-prior-attempt',
          path: path.join(projectRoot, '.claude', 'runs', 'rp598-prior-attempt'),
        },
      },
    })}\n`;
    await writeFile(priorRecoveryPath, priorLine);
    git(projectRoot, ['add', `.rig/recoveries/${ticketId}.jsonl`]);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'synthetic prior recovery row',
    ]);
    priorReceiptBytes = Buffer.from(priorLine, 'utf8');
  }
  const sourceHead = git(projectRoot, ['rev-parse', 'HEAD']);
  const claimBytes = await readFile(claimPath);
  const journal = await import(`${journalUrl}?work=${Date.now()}`);
  const now = () => new Date().toISOString();
  journal.recordDecision({
    runDir: sourceRunDir,
    gate: 'item-selection',
    verdict: `taken ${ticketId}`,
    now: now(),
  });
  if (terminalDiagnosticStop) {
    journal.recordEvent({
      runDir: sourceRunDir,
      kind: 'revalidation',
      data: {
        schemaVersion: 1,
        ticket: ticketId,
        point: 'SELECT',
        result: 'BASELINE_CREATED',
        source: [],
        sourcePointer: `.rig/claims/${ticketId}.json`,
        evidence: { claim: `.rig/claims/${ticketId}.json` },
      },
      now: now(),
    });
  }
  const sourceFanout = terminalDiagnosticStop
    ? journal.recordEvent({
        runDir: sourceRunDir,
        kind: 'diagnostic-task-stopped-inconclusive',
        data: { ticket: ticketId, head: sourceHead, outcome: 'inconclusive' },
        now: now(),
      })
    : journal.recordDecision({
        runDir: sourceRunDir,
        gate: 'reviewer-fan-out',
        verdict: 'launched',
        headSha: sourceHead,
        reviewers: ['code-reviewer'],
        now: now(),
      });
  const missed = terminalDiagnosticStop
    ? journal.recordEvent({
        runDir: sourceRunDir,
        kind: 'preclaim-prerequisite-missing-discovered',
        data: {
          schemaVersion: 1,
          ticket: ticketId,
          actual: 'NOT_RUN_NOT_CAPTURED',
          acceptance: 'HOLD',
          retroactiveCheckRun: false,
          claimPreserved: true,
        },
        now: now(),
      })
    : journal.recordDecision({
        runDir: sourceRunDir,
        gate: 'code-reviewer',
        verdict: 'HOLD',
        headSha: sourceHead,
        blockers: [{ rule: 'missed-preclaim-duplicate-work', note: 'synthetic preserved finding' }],
        now: now(),
      });
  const ended = journal.endRun({
    runDir: sourceRunDir,
    stop: terminalDiagnosticStop ? 'independent-inconclusive-and-admission-hold' : 'HOLD',
    now: now(),
  });
  const [sourceEvents, sourceDecisions] = await Promise.all([
    readFile(path.join(sourceRunDir, 'events.jsonl')),
    readFile(path.join(sourceRunDir, 'decisions.jsonl')),
  ]);
  const admission = (await import(`${admissionUrl}?work=${Date.now()}`)) as Admission;
  const source = admission.inspectRecoverySource({
    projectRoot,
    ticket: ticketId,
    claimPath,
    runDir: sourceRunDir,
    headSeq: sourceFanout.seq,
    expected: {
      runId: sourceRunId,
      stopSeq: ended.seq,
      headSha: sourceHead,
      claimSha256: digest(claimBytes),
      eventsSha256: digest(sourceEvents),
      decisionsSha256: digest(sourceDecisions),
      headEvidence: {
        stream: terminalDiagnosticStop ? 'events' : 'decisions',
        seq: sourceFanout.seq,
        kind: terminalDiagnosticStop ? 'diagnostic-task-stopped-inconclusive' : 'reviewer-fan-out',
        role: terminalDiagnosticStop ? 'source-observation' : 'decision-anchor',
      },
    },
  }).source;
  mutateCurrentTicket(ticket as unknown as Record<string, unknown>);
  const current = claims.revalidateClaim({
    projectRoot,
    ticket,
    point: 'BEFORE_PR',
    targetSha: claims.targetShaOf(projectRoot),
  });
  expect(current.result).toBe(expectedScopeResult);
  const rounds = await import(`${roundsUrl}?work=${Date.now()}`);
  if (!terminalDiagnosticStop && !omitHistoricalBudgetRecord) {
    rounds.recordEvidenceGateRound({
      branch,
      projectRoot,
      evidenceIdentity: JSON.stringify([sourceRunDir, sourceFanout.seq]),
      max: 4,
    });
  }
  for (const entry of historicalBudgetRounds) {
    for (let count = 0; count < entry.rounds; count += 1) {
      rounds.recordGateRound({ branch: entry.branch, projectRoot });
    }
  }
  const request = {
    schemaVersion: 1,
    ticket: ticketId,
    attempt: { id: runId, branch, sourceHead },
    source: { ...source, headSeq: sourceFanout.seq },
    violation: {
      kind: terminalDiagnosticStop ? 'preclaim-prerequisite-missing' : 'missed-preclaim-check',
      record: {
        stream: terminalDiagnosticStop ? 'events' : 'decisions',
        seq: terminalDiagnosticStop ? ended.seq : missed.seq,
        sha256: digest(JSON.stringify(terminalDiagnosticStop ? ended : missed)),
      },
    },
    scope: {
      expectedResult: expectedScopeResult,
      detectionId: current.id,
      targetSha: claims.targetShaOf(projectRoot),
      claimSha256: digest(claimBytes),
      allowedPaths: ['seed.txt'],
    },
    budget: {
      branches: [{ branch, minimumSpent: terminalDiagnosticStop ? 0 : 1 }],
      currentBranch: branch,
      maxTotal: 4,
    },
    bounds: {
      allowedPaths: ['seed.txt'],
      diagnosticCaptures: 0,
      oldIntegrationHolds: 'preserve',
    },
    authorization: {
      workspace: {
        root: projectRoot,
        commonGitDir: git(projectRoot, ['rev-parse', '--git-common-dir']),
      },
      run: { id: runId, path: runDir },
    },
  };
  mutateRequest(request, { sourceFanout, projectRoot, origin });
  const requestSha256 = digest(JSON.stringify(request));
  const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-work-native-'));
  const sessionId = 'work-session-1';
  let recordId = 'work-record-1';
  const directive = {
    schemaVersion: 1,
    directiveId: 'work-directive-1',
    ticket: ticketId,
    authority: 'owner',
    requestSha256,
    capability: 'work-only',
  };
  mutateNativeDirective(directive);
  let record = JSON.stringify({
    timestamp: now(),
    type: 'response_item',
    payload: {
      type: 'message',
      id: recordId,
      role: 'user',
      content: [{ type: 'input_text', text: JSON.stringify(directive) }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ['user.text'],
        content_item_metadata: [{ provenance: { type: 'user' } }],
      },
    },
  });
  const transcriptPath = path.join(nativeStoreRoot, `rollout-${sessionId}.jsonl`);
  await writeFile(
    transcriptPath,
    `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: projectRoot } })}\n${record}\n`,
  );
  let reservationId: string = randomUUID();
  let reservationRunDir = consumeReservationForOtherRun ? otherRunDir : runDir;
  if (consumeReservationForOtherRun) {
    await mkdir(otherRunDir, { recursive: true });
    journal.recordEvent({
      runDir: otherRunDir,
      kind: 'dispatch-start',
      data: { schema: 1, agentType: 'default', agentRef: 'other-cold-fixture' },
      now: now(),
    });
  }
  const dispatchStart = () => {
    if (!omitDispatchStart) {
      journal.recordEvent({
        runDir,
        kind: 'dispatch-start',
        data: { schema: 1, agentType: 'default', agentRef: 'cold-fixture' },
        now: now(),
      });
    }
  };
  if (prelaunchScopeReview === undefined) {
    const reservation = {
      branch,
      head: sourceHead,
      runDir: reservationRunDir,
      seqFloor: 0,
      token: reservationId,
      ticket: ticketId,
      authorizationHead: sourceHead,
    };
    expect(rounds.reserveGateRound({ branch, projectRoot, reservation, max: 4 }).reserved).toBe(
      true,
    );
    dispatchStart();
  } else {
    if (prelaunchScopeReview === 'after-dispatch-start') dispatchStart();
    const prelaunch = await admission.reserveRecoveryScopeReview!(
      {
        projectRoot,
        runDir,
        sourceRunDir,
        request,
        nativeDirective: { harness: 'codex', sessionId, recordId, transcriptPath },
      },
      { nativeStoreRoot: () => nativeStoreRoot, now },
    );
    expect(prelaunch).toMatchObject({ status: 'REVIEW_RESERVED', capability: 'scope-review-only' });
    if (prelaunch.status !== 'REVIEW_RESERVED') {
      throw new Error('the synthetic pre-launch scope reservation was not granted.');
    }
    reservationId = prelaunch.reservationToken;
    reservationRunDir = runDir;
    if (rebindPrelaunchDirective) {
      recordId = 'work-record-2';
      const reboundDirective = { ...directive, directiveId: 'work-directive-2' };
      record = JSON.stringify({
        timestamp: now(),
        type: 'response_item',
        payload: {
          type: 'message',
          id: recordId,
          role: 'user',
          content: [{ type: 'input_text', text: JSON.stringify(reboundDirective) }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['user.text'],
            content_item_metadata: [{ provenance: { type: 'user' } }],
          },
        },
      });
      await appendFile(transcriptPath, `${record}\n`);
    }
    if (prelaunchScopeReview === 'before-dispatch') dispatchStart();
  }
  const coldFanout = journal.recordDecision({
    runDir,
    gate: 'reviewer-fan-out',
    verdict: 'launched',
    headSha: sourceHead,
    reviewers: ['check-premises'],
    why: `gate-round reservation: ${fanoutReservationToken ?? reservationId}`,
    now: now(),
  });
  const reportPath = path.join(runDir, 'scope-review.md');
  const reportVerdict = {
    gate: 'check-premises',
    verdict: 'PREMISES_HOLD',
    headSha: sourceHead,
    blockers: [],
    evidence: [
      `recovery-request-sha256:${requestSha256}`,
      `native-directive-record-sha256:${digest(record)}`,
      'mechanism-security:clear',
      'corrective-scope-security:clear',
      'historical-integration-holds:preserve',
    ],
  };
  mutateReport(reportVerdict);
  const report = `synthetic non-production review\n\n\`\`\`json\n${JSON.stringify(reportVerdict)}\n\`\`\`\n`;
  await writeFile(reportPath, report);
  const reviewInput = {
    runDir,
    gate: 'check-premises',
    verdict: 'PREMISES_HOLD',
    headSha: sourceHead,
    blockers: [],
    why: JSON.stringify({
      purpose: 'recovery-work',
      requestSha256,
      directiveRecordSha256: digest(record),
      reportSha256: digest(report),
      agentRef: 'cold-fixture',
      reservationToken: reservationId,
    }),
    now: now(),
  };
  mutateReview(reviewInput);
  const review = journal.recordDecision(reviewInput);
  if (!omitDispatchEnd) {
    journal.recordEvent({
      runDir,
      kind: 'dispatch-end',
      data: { schema: 1, agentType: 'default', agentRef: 'cold-fixture' },
      now: now(),
    });
  }
  if (!skipConsume) {
    rounds.consumeReservedEvidenceGateRound({
      branch,
      projectRoot,
      token: reservationId,
      evidenceIdentities: [JSON.stringify([runDir, coldFanout.seq])],
    });
  }
  if (!terminalDiagnosticStop) {
    expect(
      rounds.gateRoundEvidenceRecorded({
        branch,
        projectRoot,
        evidenceIdentity: JSON.stringify([sourceRunDir, sourceFanout.seq]),
      }),
    ).toBe(!omitHistoricalBudgetRecord);
  }
  if (!skipConsume) {
    expect(
      rounds.completedGateRoundReservationFor({ branch, projectRoot, token: reservationId }),
    ).toMatchObject({ token: reservationId, runDir: reservationRunDir, branch });
  }
  if (pendingBudgetReservation) {
    await mkdir(otherRunDir, { recursive: true });
    expect(
      rounds.reserveGateRound({
        branch,
        projectRoot,
        max: 4,
        reservation: {
          branch,
          head: sourceHead,
          runDir: otherRunDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      }).reserved,
    ).toBe(true);
  }
  const counterPath = rounds.gateRoundsPathFor(projectRoot);
  const counterBefore = await readFile(counterPath);
  const headBefore = git(projectRoot, ['rev-parse', 'HEAD']);
  const recoveryPath = path.join(projectRoot, '.rig', 'recoveries', `${ticketId}.jsonl`);
  let budgetPolicy: { receiptSha256: string; transportCommit: string } | null = null;
  if (committedBudgetPolicy) {
    const sourceStopPath = path.join(runDir, 'synthetic-budget-source-stop.json');
    await writeFile(
      sourceStopPath,
      JSON.stringify({ runId: sourceRunId, stopSeq: ended.seq, sourceHead }),
    );
    const staging = await import(`${admissionUrl}?budget-policy=${Date.now()}`);
    let priorReceipt: Buffer | null = null;
    let transportAttempt = request.attempt;
    if (priorCommittedBudgetPolicy) {
      const priorStopPath = path.join(runDir, 'synthetic-prior-budget-stop.json');
      await writeFile(
        priorStopPath,
        JSON.stringify({ runId: 'synthetic-prior-budget-stop', stopSeq: 1, sourceHead }),
      );
      expect(
        await staging.stageRecoveryCandidate({
          projectRoot,
          ticket: ticketId,
          claimPath,
          sourceStopPath: priorStopPath,
          attempt: { id: 'rp598-prior-budget-policy', branch, sourceHead: headBefore },
        }),
      ).toMatchObject({ status: 'PENDING_TRANSPORT' });
      priorReceipt = await readFile(recoveryPath);
      git(projectRoot, ['add', `.rig/recoveries/${ticketId}.jsonl`]);
      git(projectRoot, [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        'commit',
        '-qm',
        'synthetic prior recovery policy',
      ]);
      const priorTransportCommit = git(projectRoot, ['rev-parse', 'HEAD']);
      git(projectRoot, ['push', '-q', '-u', 'origin', branch]);
      transportAttempt = { ...request.attempt, sourceHead: priorTransportCommit };
    }
    expect(
      await staging.stageRecoveryCandidate({
        projectRoot,
        ticket: ticketId,
        claimPath,
        sourceStopPath,
        attempt: transportAttempt,
      }),
    ).toMatchObject({ status: 'PENDING_TRANSPORT' });
    if (priorReceipt !== null) {
      expect((await readFile(recoveryPath)).subarray(0, priorReceipt.byteLength)).toEqual(
        priorReceipt,
      );
    }
    const policyRows = (await readFile(recoveryPath, 'utf8')).trimEnd().split('\n');
    const policyInput = JSON.parse(policyRows.at(-1)!);
    policyInput.authorization = {
      budget: request.budget,
      requestSha256,
      source: request.source,
      workspace: request.authorization.workspace,
      run: request.authorization.run,
    };
    policyInput.authorization.nativeDirective = { recordSha256: digest(record) };
    policyInput.authorization.coldReview = {
      reportSha256: digest(report),
      decisionSeq: review.seq,
      reservationToken: reservationId,
      agentRef: 'cold-fixture',
    };
    const records = await import(new URL('item-records.mjs', admissionUrl).href);
    const policyPrefix = policyRows.slice(0, -1).join('\n');
    records.publishItemRecordSnapshot(
      recoveryPath,
      `${policyPrefix}${policyPrefix ? '\n' : ''}${JSON.stringify(policyInput)}\n`,
    );
    const receiptSha256 = digest(await readFile(recoveryPath));
    journal.recordEvent({
      runDir,
      kind: 'recovery-receipt-staged',
      data: {
        ticket: ticketId,
        receiptSha256,
        sourceIdentitySha256: policyInput.sourceIdentitySha256,
        attemptId: transportAttempt.id,
        sourceHead: transportAttempt.sourceHead,
      },
      now: now(),
    });
    git(projectRoot, ['add', `.rig/recoveries/${ticketId}.jsonl`]);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'synthetic recovery policy',
    ]);
    const transportCommit = git(projectRoot, ['rev-parse', 'HEAD']);
    git(projectRoot, ['push', '-q', '-u', 'origin', branch]);
    expect(
      staging.inspectRecoveryTransport({ projectRoot, ticket: ticketId, runDir, receiptSha256 }),
    ).toMatchObject({ status: 'TRANSPORT_VERIFIED', transportCommit, receiptSha256 });
    // Synthetic already-admitted policy input, not an admitRecovery output, owner proof, or pilot.
    journal.recordEvent({
      runDir,
      kind: 'recovery-admitted',
      data: {
        ticket: ticketId,
        attemptId: runId,
        capability: 'work-only',
        integration: 'HOLD',
        receiptSha256,
        transportCommit,
        // admitRecovery records the ATTEMPT head here, not the stopped run's.
        sourceHead: transportAttempt.sourceHead,
      },
      now: now(),
    });
    // RP-553 (same-host admission registry): the synthetic admission above
    // is not produced by admitRecovery itself, so it has to register its own
    // entry the same way admitRecovery is designed to -- or recoveryBudgetFor
    // (once it reads the registry instead of the journal) would see no
    // registered admission for this committed policy at all.
    rounds.registerRecoveryAdmission({
      projectRoot,
      entry: {
        schemaVersion: 1,
        ticket: ticketId,
        sourceIdentitySha256: policyInput.sourceIdentitySha256,
        runId: request.authorization.run.id,
        branches: (request.budget as { branches: { branch: string }[] }).branches.map(
          (entry) => entry.branch,
        ),
        maxTotal: (request.budget as { maxTotal: number }).maxTotal,
        transportCommit,
        receiptSha256,
      },
    });
    budgetPolicy = { receiptSha256, transportCommit };
  }
  let claimCalls = 0;
  let armed: unknown = null;
  let armObserved: { admitted: boolean; committedReceipt: boolean } | null = null;
  const runtime = {
    owner: 'fixture-owner',
    now,
    adapter: {
      claimedState: 'in-progress',
      find: async () => ticket,
      currentActor: async () => ({ id: 'fixture-actor' }),
      resolveBlockers: (currentTicket: { blockedBy?: { id: string; resolved: boolean }[] }) =>
        (currentTicket.blockedBy ?? []).filter((blocker) => !blocker.resolved),
      claim: async () => {
        claimCalls += 1;
      },
    },
    nativeStoreRoot: () => nativeStoreRoot,
    readCi: async (headSha: string) => ({
      headSha,
      state: 'failure',
      complete: true,
      checks: [],
      workflows: [],
    }),
    runDuplicateCheck: ({ runDir: fresh }: { runDir: string }) => {
      journal.recordEvent({
        runDir: fresh,
        kind: 'duplicate-work',
        data: { ticket: ticketId, verdict: 'clean' },
        now: now(),
      });
      return { exitCode: 0, result: { ticket: ticketId, verdict: 'clean' } };
    },
    flags: {
      read: () => ({ on: false }),
      arm: (binding: unknown) => {
        const atArm = journal.readRun({ runDir });
        let committedReceipt = false;
        try {
          git(projectRoot, ['show', `HEAD:.rig/recoveries/${ticketId}.jsonl`]);
          committedReceipt = true;
        } catch {
          // The postcondition below names any failed observation.
        }
        armObserved = {
          admitted: atArm.events.some(
            (event: { kind: string }) => event.kind === 'recovery-admitted',
          ),
          committedReceipt,
        };
        armed = binding;
      },
      verify: (binding: unknown) => armed === binding,
    },
  };
  const assertNoAdmissionEffects = async ({
    expectedHead = headBefore,
    expectedSourceEvents = sourceEvents,
    expectedSourceDecisions = sourceDecisions,
  }: {
    expectedHead?: string;
    expectedSourceEvents?: Buffer;
    expectedSourceDecisions?: Buffer;
  } = {}) => {
    expect(claimCalls).toBe(0);
    expect(armed).toBeNull();
    expect(await readFile(claimPath)).toEqual(claimBytes);
    expect(await readFile(counterPath)).toEqual(counterBefore);
    await expect(readFile(path.join(sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      expectedSourceEvents,
    );
    await expect(readFile(path.join(sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      expectedSourceDecisions,
    );
    expect(git(projectRoot, ['rev-parse', 'HEAD'])).toBe(expectedHead);
    await expect(readFile(recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const current = journal.readRun({ runDir });
    expect(
      current.events.filter(
        (event: { kind: string }) =>
          event.kind === 'recovery-receipt-staged' || event.kind === 'recovery-admitted',
      ),
    ).toHaveLength(0);
  };
  return {
    admission,
    input: {
      projectRoot,
      runDir,
      sourceRunDir,
      request,
      nativeDirective: { harness: 'codex', sessionId, recordId, transcriptPath },
      scopeReview: {
        reportPath,
        decisionSeq: review.seq,
        reservationToken: reservationId,
        agentRef: 'cold-fixture',
        agentType: 'default',
      },
    },
    runtime,
    projectRoot,
    ticket,
    ticketId,
    sourceRunDir,
    sourceEvents,
    sourceDecisions,
    sourceHead,
    runId,
    runDir,
    otherRunDir,
    request,
    requestSha256,
    record,
    report,
    review,
    reservationId,
    claimPath,
    claimBytes,
    counterPath,
    counterBefore,
    journal,
    sourceFanout,
    rounds,
    branch,
    budgetPolicy,
    priorReceiptBytes,
    getClaimCalls: () => claimCalls,
    getArmed: () => armed,
    getArmObserved: () => armObserved,
    // Test-local only: simulates an operator/session disarming the WORK flag
    // after a completed admission. There is no production seam for this --
    // it reaches the same closure variable `runtime.flags.arm`/`verify`
    // already share, the way those two already do.
    disarmFlag: () => {
      armed = null;
    },
    reserveFromQueue: () =>
      spawnSync(
        process.execPath,
        [
          path.join(projectRoot, '.claude', 'scripts', 'queue', 'index.mjs'),
          'gate-round',
          '--reserve',
          '--branch',
          branch,
        ],
        {
          cwd: projectRoot,
          encoding: 'utf8',
          env: { ...withoutGitLocation(), RIG_RUN_DIR: runDir, CLAUDE_PROJECT_DIR: projectRoot },
        },
      ),
    reserveNativeBudget: (selectedRunDir = runDir) =>
      rounds.reserveGateRound({
        projectRoot,
        branch,
        max: 4,
        reservation: {
          branch,
          head: budgetPolicy!.transportCommit,
          runDir: selectedRunDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      }),
    assertNoAdmissionEffects,
  };
};

const newPrelaunchFixture = async ({
  maxTotal,
  mutateRequest = () => {},
  prospectiveRounds = 0,
  additionalBudgetBranches = [],
}: {
  maxTotal: number;
  mutateRequest?: (request: Record<string, unknown>) => void;
  prospectiveRounds?: number;
  additionalBudgetBranches?: string[];
}) => {
  const fixture = await newWorkFixture();
  fixture.journal.endRun({ runDir: fixture.runDir, stop: 'HOLD', now: new Date().toISOString() });
  const recoveryPath = path.join(
    fixture.projectRoot,
    '.rig',
    'recoveries',
    `${fixture.ticketId}.jsonl`,
  );
  const [
    claimBefore,
    sourceEventsBefore,
    sourceDecisionsBefore,
    recoveryEventsBefore,
    recoveryDecisionsBefore,
    counterBefore,
  ] = await Promise.all([
    readFile(fixture.claimPath),
    readFile(path.join(fixture.sourceRunDir, 'events.jsonl')),
    readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl')),
    readFile(path.join(fixture.runDir, 'events.jsonl')),
    readFile(path.join(fixture.runDir, 'decisions.jsonl')),
    readFile(fixture.counterPath),
  ]);
  expect(
    fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
  ).toBe(2);
  expect(
    fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
  ).toBeLessThan(4);
  expect(
    fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
  ).toEqual([]);

  const prospectiveBranch = 'fix/rp598-prelaunch-budget';
  const prospectiveRunId = 'rp598-prelaunch-budget-2';
  const prospectiveRunDir = path.join(fixture.projectRoot, '.claude', 'runs', prospectiveRunId);
  git(fixture.projectRoot, ['checkout', '-q', '-b', prospectiveBranch]);
  const prospectiveHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
  git(fixture.projectRoot, ['push', '-q', '-u', 'origin', prospectiveBranch]);
  await mkdir(prospectiveRunDir, { recursive: true });
  fixture.journal.recordDecision({
    runDir: prospectiveRunDir,
    gate: 'item-selection',
    verdict: `taken ${fixture.ticketId}`,
    now: new Date().toISOString(),
  });
  for (let round = 0; round < prospectiveRounds; round += 1) {
    fixture.rounds.recordGateRound({
      branch: prospectiveBranch,
      projectRoot: fixture.projectRoot,
    });
  }
  const prospectiveRequest = JSON.parse(JSON.stringify(fixture.request)) as Record<string, unknown>;
  prospectiveRequest.attempt = {
    id: prospectiveRunId,
    branch: prospectiveBranch,
    sourceHead: prospectiveHead,
  };
  prospectiveRequest.authorization = {
    ...(prospectiveRequest.authorization as Record<string, unknown>),
    run: { id: prospectiveRunId, path: prospectiveRunDir },
  };
  prospectiveRequest.budget = {
    branches: [
      { branch: fixture.branch, minimumSpent: 2 },
      { branch: prospectiveBranch, minimumSpent: 0 },
      ...additionalBudgetBranches.map((branch) => ({ branch, minimumSpent: 0 })),
    ],
    currentBranch: prospectiveBranch,
    maxTotal,
  };
  mutateRequest(prospectiveRequest);
  const requestSha256 = digest(JSON.stringify(prospectiveRequest));
  const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-prelaunch-native-'));
  const sessionId = 'prelaunch-budget-session-2';
  const recordId = 'prelaunch-budget-record-2';
  const directive = {
    schemaVersion: 1,
    directiveId: 'prelaunch-budget-directive-2',
    ticket: fixture.ticketId,
    authority: 'owner',
    requestSha256,
    capability: 'work-only',
  };
  const record = JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'response_item',
    payload: {
      type: 'message',
      id: recordId,
      role: 'user',
      content: [{ type: 'input_text', text: JSON.stringify(directive) }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ['user.text'],
        content_item_metadata: [{ provenance: { type: 'user' } }],
      },
    },
  });
  const transcriptPath = path.join(nativeStoreRoot, `rollout-${sessionId}.jsonl`);
  await writeFile(
    transcriptPath,
    `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: fixture.projectRoot } })}\n${record}\n`,
  );
  Object.assign(fixture.runtime, {
    now: () => new Date().toISOString(),
    nativeStoreRoot: () => nativeStoreRoot,
  });
  const prospectiveInput = {
    projectRoot: fixture.projectRoot,
    runDir: prospectiveRunDir,
    sourceRunDir: fixture.sourceRunDir,
    request: prospectiveRequest,
    nativeDirective: { harness: 'codex', sessionId, recordId, transcriptPath },
  };
  return {
    fixture,
    recoveryPath,
    claimBefore,
    sourceEventsBefore,
    sourceDecisionsBefore,
    recoveryEventsBefore,
    recoveryDecisionsBefore,
    counterBefore,
    prospectiveBranch,
    prospectiveRunId,
    prospectiveRunDir,
    prospectiveHead,
    prospectiveInput,
    requestSha256,
    directiveRecordSha256: digest(record),
    prospectiveEventsBefore: fixture.journal.readRun({ runDir: prospectiveRunDir }).events,
    prospectiveDecisionsBefore: await readFile(path.join(prospectiveRunDir, 'decisions.jsonl')),
  };
};

describe('recovery admission', () => {
  it('grants one synthetic work-only transition only after source, directive, cold review, shared budget, duplicate, transport, and physical run bindings agree', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const {
      admission,
      input,
      runtime,
      projectRoot,
      ticketId,
      sourceRunDir,
      sourceEvents,
      sourceDecisions,
      sourceHead,
      runId,
      runDir,
      request,
      requestSha256,
      record,
      report,
      review,
      reservationId,
      claimPath,
      claimBytes,
      counterPath,
      counterBefore,
      journal,
    } = fixture;
    const prelaunchRun = journal.readRun({ runDir });
    const prelaunch = prelaunchRun.events.filter(
      (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
    );
    const dispatchStart = prelaunchRun.events.find(
      (event: { kind: string }) => event.kind === 'dispatch-start',
    );
    const fanout = prelaunchRun.decisions.find(
      (decision: { gate: string }) => decision.gate === 'reviewer-fan-out',
    );
    expect(prelaunch).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          ticket: ticketId,
          requestSha256,
          directiveRecordSha256: digest(record),
          reservationToken: reservationId,
        }),
      }),
    ]);
    expect(prelaunch[0]!.seq).toBeLessThan(dispatchStart!.seq);
    expect(dispatchStart!.seq).toBeLessThan(fanout!.seq);
    expect(fixture.input.scopeReview).toMatchObject({ reservationToken: reservationId });
    expect(admission.admitRecovery, 'WORK admission is not exported yet').toBeTypeOf('function');
    const result = await admission.admitRecovery!(input, runtime);
    expect(result).toMatchObject({
      status: 'WORK_ADMITTED',
      capability: 'work-only',
      integration: 'HOLD',
      attemptId: runId,
    });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).not.toBeNull();
    expect(fixture.getArmObserved()).toEqual({ admitted: true, committedReceipt: true });
    expect(await readFile(claimPath)).toEqual(claimBytes);
    expect(await readFile(counterPath)).toEqual(counterBefore);
    await expect(readFile(path.join(sourceRunDir, 'events.jsonl'))).resolves.toEqual(sourceEvents);
    await expect(readFile(path.join(sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      sourceDecisions,
    );
    const fresh = journal.readRun({ runDir });
    const staged = fresh.events.filter(
      (event: { kind: string }) => event.kind === 'recovery-receipt-staged',
    );
    expect(staged).toHaveLength(1);
    const admitted = fresh.events.filter(
      (event: { kind: string }) => event.kind === 'recovery-admitted',
    );
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({
      seq: result.admissionSeq,
      data: { ticket: ticketId, attemptId: runId, capability: 'work-only', integration: 'HOLD' },
    });
    expect(staged[0]!.seq).toBeLessThan(admitted[0]!.seq);
    const receiptBytes = await readFile(
      path.join(projectRoot, '.rig', 'recoveries', `${ticketId}.jsonl`),
    );
    expect(digest(receiptBytes)).toBe(result.receiptSha256);
    const receiptRows = receiptBytes.toString('utf8').trimEnd().split('\n');
    expect(receiptRows).toHaveLength(1);
    expect(JSON.parse(receiptRows[0]!)).toMatchObject({
      ticket: ticketId,
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      authorization: {
        requestSha256,
        source: { ...request.source },
        nativeDirective: { recordSha256: digest(record) },
        coldReview: {
          reportSha256: digest(report),
          decisionSeq: review.seq,
          reservationToken: reservationId,
          agentRef: 'cold-fixture',
        },
        // The committed receipt names the run by id only; the workspace
        // binding travels inside requestSha256.
        run: { id: request.authorization.run.id },
        budget: request.budget,
        violation: request.violation,
        bounds: request.bounds,
      },
    });
    expect(JSON.parse(receiptRows[0]!).authorization).not.toHaveProperty('workspace');
    expect(git(projectRoot, ['rev-parse', 'HEAD'])).toBe(result.transportCommit);
    expect(
      git(projectRoot, ['rev-list', '--parents', '-n', '1', result.transportCommit]).split(' '),
    ).toEqual([result.transportCommit, sourceHead]);
    expect(
      git(projectRoot, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        result.transportCommit,
      ]),
    ).toBe(`.rig/recoveries/${ticketId}.jsonl`);
  });

  it('reserves a future gate round on the attempt branch from a real admitted recovery receipt with budget left', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(true);
  });

  it('refuses a future gate round naming the exhausted cumulative recovery budget, from a real admitted recovery receipt, and leaves the counter untouched', async () => {
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    // Bumps the branch's recorded rounds to exactly the committed cap (3), so the
    // next reservation attempt below is refused by the cumulative recovery budget
    // itself rather than by anything else.
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(3);
    const before = await readFile(fixture.counterPath);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved).toBe(false);
    expect(reservation.recoveryRefused).toBe(true);
    expect(reservation.why).toMatch(/cumulative.*recovery.*budget.*exhaust/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[B3] refuses a future reservation whose committed recovery policy dropped the row its own sourceHead already carried', async () => {
    // RP-553 (B): the committed `.rig/recoveries/<ticket>.jsonl` the budget
    // check reads from is built by hand here -- a prior row committed at C1,
    // then a SECOND commit (C2) whose receipt holds ONLY a new row, dropping
    // the prior one, even though C2's own `attempt.sourceHead` (C1) already
    // carried it. A matching `recovery-admitted` event is hand-recorded so
    // the refusal below can only come from the missing prefix check, not
    // from "ambiguous or belongs to another run".
    const fixture = await newWorkFixture();
    const recoveryPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      `${fixture.ticketId}.jsonl`,
    );
    await mkdir(path.dirname(recoveryPath), { recursive: true });
    const priorRow = `${JSON.stringify({
      ticket: fixture.ticketId,
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      sourceIdentitySha256: 'a'.repeat(64),
      immutableClaimSha256: 'a'.repeat(64),
      oldStop: { runId: 'rp598-b3-prior-stop', stopSeq: 1, sourceHead: 'a'.repeat(40) },
      attempt: { id: 'rp598-b3-prior-attempt', branch: fixture.branch, sourceHead: 'b'.repeat(40) },
    })}\n`;
    await writeFile(recoveryPath, priorRow);
    git(fixture.projectRoot, ['add', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'synthetic prior committed recovery policy row',
    ]);
    const priorCommit = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    const truncatedRow = `${JSON.stringify({
      ticket: fixture.ticketId,
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      sourceIdentitySha256: 'c'.repeat(64),
      immutableClaimSha256: 'c'.repeat(64),
      oldStop: { runId: 'rp598-b3-stop', stopSeq: 2, sourceHead: 'c'.repeat(40) },
      attempt: { id: fixture.runId, branch: fixture.branch, sourceHead: priorCommit },
      authorization: {
        budget: {
          branches: [{ branch: fixture.branch, minimumSpent: 0 }],
          currentBranch: fixture.branch,
          maxTotal: 4,
        },
        run: { id: fixture.runId, path: fixture.runDir },
      },
    })}\n`;
    await writeFile(recoveryPath, truncatedRow);
    const truncatedReceiptSha256 = digest(await readFile(recoveryPath));
    git(fixture.projectRoot, ['add', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'synthetic committed recovery policy that drops the prior row',
    ]);
    const transportCommit = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    fixture.journal.recordEvent({
      runDir: fixture.runDir,
      kind: 'recovery-admitted',
      data: {
        ticket: fixture.ticketId,
        attemptId: fixture.runId,
        capability: 'work-only',
        integration: 'HOLD',
        receiptSha256: truncatedReceiptSha256,
        transportCommit,
        sourceHead: priorCommit,
      },
      now: new Date().toISOString(),
    });
    // The registry is what names this run as the admitted one, so the refusal
    // below can only come from the missing prefix, not from "another run".
    fixture.rounds.registerRecoveryAdmission({
      projectRoot: fixture.projectRoot,
      entry: {
        schemaVersion: 1,
        ticket: fixture.ticketId,
        sourceIdentitySha256: 'c'.repeat(64),
        runId: fixture.runId,
        branches: [fixture.branch],
        maxTotal: 4,
        transportCommit,
        receiptSha256: truncatedReceiptSha256,
      },
    });
    const before = await readFile(fixture.counterPath);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[A1] refuses a future reservation from the admitted run when a later commit removes the committed recovery receipt from the head tree', async () => {
    // RP-553 (A): the cumulative recovery budget must stay anchored to the
    // admission that was actually granted, not to whatever the current head
    // tree happens to carry. A control reservation at the unmodified
    // transport commit proves the budget really is exhausted; a later
    // commit that deletes the recovery receipt must not let a fresh
    // reservation on the SAME admitted run dodge that exhaustion.
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(3);

    const control = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(control.reserved, String(control.why)).toBe(false);
    expect(control.recoveryRefused).toBe(true);
    const before = await readFile(fixture.counterPath);

    git(fixture.projectRoot, ['rm', '-q', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'remove committed recovery receipt',
    ]);
    const newHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: newHead,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.recoveryRefused).toBe(true);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[A2] refuses a future reservation from the admitted run when a later commit drops its branch from the committed budget policy', async () => {
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(3);

    const control = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(control.reserved, String(control.why)).toBe(false);
    expect(control.recoveryRefused).toBe(true);
    const before = await readFile(fixture.counterPath);

    const recoveryPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      `${fixture.ticketId}.jsonl`,
    );
    const row = JSON.parse((await readFile(recoveryPath, 'utf8')).trimEnd());
    row.authorization.budget.branches = [{ branch: 'unrelated-branch', minimumSpent: 0 }];
    await writeFile(recoveryPath, `${JSON.stringify(row)}\n`);
    git(fixture.projectRoot, ['add', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'rewrite committed recovery policy to drop its own branch',
    ]);
    const newHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: newHead,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.recoveryRefused).toBe(true);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[A3] refuses a future reservation from the admitted run when its transport commit is checked out under a new branch name absent from the committed budget policy', async () => {
    // RP-553: rewritten so budget is LEFT, not exhausted -- the committed
    // cap (default maxTotal 4, 2 already spent) stays open, so only the
    // branch-membership guard below, never exhaustion, can refuse the
    // renamed-branch reservation. Deleting just that guard, with this test
    // in place, must turn it red: the control proves the cap is still open.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const control = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(control.reserved, String(control.why)).toBe(true);
    const before = await readFile(fixture.counterPath);

    const renamedBranch = 'fix/rp598-recovery-renamed';
    git(fixture.projectRoot, ['checkout', '-q', '-b', renamedBranch]);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: renamedBranch,
      max: 100,
      reservation: {
        branch: renamedBranch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.recoveryRefused).toBe(true);
    expect(reservation.why).toMatch(/outside the committed recovery budget/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[R3-one-use] refuses a real admission over a stopped source whose identity is already registered under another run', async () => {
    // RP-553 (R3): the registry is the single place two same-host runs over
    // the SAME stopped source can collide. A fully valid second concurrent
    // admission (a second linked worktree racing its own request to
    // completion) is impractical to assemble here, so this pre-seeds the
    // registry with an entry for the same sourceIdentity under a FOREIGN
    // runId -- simulating "another worktree's run already admitted this
    // identity" -- and shows the fixture's own, otherwise fully valid,
    // admission is refused with no effect. sourceIdentitySha256 is
    // re-derived here from the fixture's own untouched claim bytes and
    // source tuple, by the formula admitRecovery's own candidate uses
    // (claim.raw, '\0', oldStop.runId, '\0', String(oldStop.stopSeq), '\0',
    // oldStop.sourceHead) -- an independent computation, not a call into the
    // mechanism under test.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const sourceIdentitySha256 = createHash('sha256')
      .update(fixture.claimBytes)
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).runId))
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).stopSeq))
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).headSha))
      .digest('hex');

    fixture.rounds.registerRecoveryAdmission({
      projectRoot: fixture.projectRoot,
      entry: {
        schemaVersion: 1,
        ticket: fixture.ticketId,
        sourceIdentitySha256,
        runId: 'rp598-other-worktree-run',
        branches: [fixture.branch],
        maxTotal: (fixture.request.budget as { maxTotal: number }).maxTotal,
        transportCommit: fixture.sourceHead,
        receiptSha256: 'f'.repeat(64),
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /already admitted from another run/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it("[R4-registry-error-cause] reports a registry write failure by its own cause, not as another run's admission", async (ctx) => {
    // RP-553 (R4, code-reviewer R3 blocker 2): a registry write failure
    // with nothing to do with a conflicting admission (a permission error,
    // a full disk, a failed git invocation) must be reported by its own
    // cause, never conflated with "this stopped run is already admitted
    // from another run". An unwritable registry directory is the smallest
    // such cause this test can produce without faking the filesystem.
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const commonGitDir = git(fixture.projectRoot, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    const registryDir = path.join(commonGitDir, 'rig-recoveries');
    await mkdir(registryDir, { recursive: true });
    await chmod(registryDir, 0o500);
    try {
      let caught: Error | null = null;
      try {
        await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
      } catch (error) {
        caught = error as Error;
      }
      expect(caught).not.toBeNull();
      expect(caught!.message).toMatch(/registry/i);
      expect(caught!.message).not.toMatch(/already admitted from another run/i);
    } finally {
      await chmod(registryDir, 0o700);
    }
  });

  it('[R3-other-run-removed] refuses a reservation from a different run on the admitted branch once a later commit removes the committed recovery receipt from the head tree', async () => {
    // RP-553 (R3): with budget left (a generous ordinary cap, so nothing but
    // the registry's own branch binding can refuse this), a run that never
    // admitted anything must not be able to reserve on the admitted run's
    // branch just because the head tree no longer carries evidence either
    // way.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    git(fixture.projectRoot, ['rm', '-q', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'remove committed recovery receipt',
    ]);
    const newHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    await mkdir(fixture.otherRunDir, { recursive: true });
    fixture.journal.recordDecision({
      runDir: fixture.otherRunDir,
      gate: 'item-selection',
      verdict: `taken ${fixture.ticketId}`,
      now: new Date().toISOString(),
    });
    const before = await readFile(fixture.counterPath);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: newHead,
        runDir: fixture.otherRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.why).toMatch(/belongs to another run/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[R3-other-run-appended] refuses a reservation from a different run on the admitted branch once a later commit appends a decoy row whose own budget excludes that branch', async () => {
    // RP-553 (R3): same shape as [R3-other-run-removed], but instead of
    // deleting the evidence a later commit SHADOWS it by appending a second,
    // well-formed row whose own budget never names the admitted branch --
    // a head-tree trick that must not let a foreign run reserve on the
    // admitted branch either.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const recoveryPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      `${fixture.ticketId}.jsonl`,
    );
    const decoyRow = `${JSON.stringify({
      ticket: fixture.ticketId,
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      sourceIdentitySha256: 'd'.repeat(64),
      immutableClaimSha256: 'd'.repeat(64),
      oldStop: { runId: 'rp598-decoy-stop', stopSeq: 1, sourceHead: 'd'.repeat(40) },
      attempt: {
        id: 'rp598-decoy-attempt',
        branch: fixture.branch,
        sourceHead: result.transportCommit,
      },
      authorization: {
        budget: {
          branches: [{ branch: 'unrelated-decoy-branch', minimumSpent: 0 }],
          currentBranch: 'unrelated-decoy-branch',
          maxTotal: 1,
        },
        run: { id: 'rp598-decoy-attempt' },
      },
    })}\n`;
    await appendFile(recoveryPath, decoyRow);
    git(fixture.projectRoot, ['add', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'append decoy recovery policy row',
    ]);
    const newHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    await mkdir(fixture.otherRunDir, { recursive: true });
    fixture.journal.recordDecision({
      runDir: fixture.otherRunDir,
      gate: 'item-selection',
      verdict: `taken ${fixture.ticketId}`,
      now: new Date().toISOString(),
    });
    const before = await readFile(fixture.counterPath);

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: newHead,
        runDir: fixture.otherRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.why).toMatch(/belongs to another run/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[R3-forged-admission] refuses a reservation from the admitted run itself when it forges a budget-boosting receipt row and a matching second recovery-admitted event', async () => {
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(3);

    const recoveryPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      `${fixture.ticketId}.jsonl`,
    );
    const originalReceipt = await readFile(recoveryPath);
    const forgedRow = `${JSON.stringify({
      ticket: fixture.ticketId,
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      sourceIdentitySha256: 'e'.repeat(64),
      immutableClaimSha256: 'e'.repeat(64),
      oldStop: { runId: 'rp598-forged-stop', stopSeq: 1, sourceHead: result.transportCommit },
      attempt: { id: fixture.runId, branch: fixture.branch, sourceHead: result.transportCommit },
      authorization: {
        budget: {
          branches: [{ branch: fixture.branch, minimumSpent: 0 }],
          currentBranch: fixture.branch,
          maxTotal: 100,
        },
        run: { id: fixture.runId },
      },
    })}\n`;
    const newContent = Buffer.concat([originalReceipt, Buffer.from(forgedRow, 'utf8')]);
    await writeFile(recoveryPath, newContent);
    git(fixture.projectRoot, ['add', `.rig/recoveries/${fixture.ticketId}.jsonl`]);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'forge a budget-boosting recovery policy row',
    ]);
    const newHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    const newReceiptSha256 = digest(newContent);

    fixture.journal.recordEvent({
      runDir: fixture.runDir,
      kind: 'recovery-admitted',
      data: {
        ticket: fixture.ticketId,
        attemptId: fixture.runId,
        capability: 'work-only',
        integration: 'HOLD',
        receiptSha256: newReceiptSha256,
        transportCommit: newHead,
        sourceHead: result.transportCommit,
      },
      now: new Date().toISOString(),
    });

    const before = await readFile(fixture.counterPath);
    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: newHead,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[R3-ancestor] refuses a reservation at a sibling commit that carries a byte-identical committed receipt but does not descend from the transport commit', async () => {
    // RP-553 (R3): the ancestry tripwire, not the registry, has to be the
    // thing that catches this one -- a sibling commit built from the SAME
    // tree as the real transport commit (so the receipt bytes are
    // identical), but chained from the source head directly rather than
    // through the transport commit, so it never descends from it.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const siblingCommit = git(fixture.projectRoot, [
      'commit-tree',
      `${result.transportCommit}^{tree}`,
      '-p',
      fixture.sourceHead,
    ]);
    expect(() =>
      git(fixture.projectRoot, [
        'merge-base',
        '--is-ancestor',
        result.transportCommit,
        siblingCommit,
      ]),
    ).toThrow();
    expect(git(fixture.projectRoot, ['rev-parse', `${siblingCommit}^{tree}`])).toBe(
      git(fixture.projectRoot, ['rev-parse', `${result.transportCommit}^{tree}`]),
    );

    const before = await readFile(fixture.counterPath);
    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: siblingCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.why).toMatch(/receipt changed or is missing/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it("[R3-run-binding] refuses a reservation from a differently named run directory into which the admitted run's own recovery-admitted event was copied", async () => {
    // RP-553 (R3): copying the real admission event verbatim into a
    // foreign, differently named run directory must not let that run
    // inherit the admission's budget -- the run binding is by the
    // directory's own name, not by whatever event happens to sit in it.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const admittedRun = fixture.journal.readRun({ runDir: fixture.runDir });
    const admittedEvent = admittedRun.events.find(
      (event: { kind: string }) => event.kind === 'recovery-admitted',
    );
    expect(admittedEvent).toBeDefined();

    await mkdir(fixture.otherRunDir, { recursive: true });
    fixture.journal.recordEvent({
      runDir: fixture.otherRunDir,
      kind: admittedEvent.kind,
      data: admittedEvent.data,
      now: new Date().toISOString(),
    });

    const before = await readFile(fixture.counterPath);
    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.otherRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.why).toMatch(/belongs to another run/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it("[R4-same-leaf] refuses a run directory elsewhere that shares the admitted run's leaf name", async () => {
    // RP-553 (R4, security-scanner R3 blocker B1): a run directory with the
    // same LEAF NAME as the admitted run, anywhere else on disk, carrying a
    // copy of the one real recovery-admitted event, must not inherit the
    // admission -- the run binding must be by the directory's real path,
    // not by its bare basename. [R3-run-binding] only proves a DIFFERENTLY
    // named copy is refused; this is the complementary same-leaf case.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const admittedRun = fixture.journal.readRun({ runDir: fixture.runDir });
    const admittedEvent = admittedRun.events.find(
      (event: { kind: string }) => event.kind === 'recovery-admitted',
    );
    expect(admittedEvent).toBeDefined();

    const elsewhere = await mkdtemp(path.join(tmpdir(), 'recovery-work-elsewhere-'));
    try {
      const sameLeafDir = path.join(elsewhere, path.basename(fixture.runDir));
      await mkdir(sameLeafDir, { recursive: true });
      fixture.journal.recordEvent({
        runDir: sameLeafDir,
        kind: admittedEvent.kind,
        data: admittedEvent.data,
        now: new Date().toISOString(),
      });

      const before = await readFile(fixture.counterPath);
      const reservation = fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        max: 100,
        reservation: {
          branch: fixture.branch,
          head: result.transportCommit,
          runDir: sameLeafDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      });

      expect(reservation.reserved, String(reservation.why)).toBe(false);
      expect(reservation.why).toMatch(/belongs to another run/i);
      await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
    } finally {
      await removeFixture(elsewhere);
    }
  });

  it('[R5-damaged-registry] refuses a reservation from another run on the admitted branch when the registry file is damaged, instead of reading it as no admission', async () => {
    // RP-553 (R5, security-scanner and code-reviewer R4): registration links a
    // complete file, so a registry file that no longer parses is damage, not an
    // interrupted write. Emptied, cut in half or with a byte appended, it must
    // keep the budget closed to another run, as the intact file does.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    const registryDir = path.join(
      git(fixture.projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      'rig-recoveries',
    );
    const names = (await readdir(registryDir)).filter((name) => name.endsWith('.json'));
    expect(names).toHaveLength(1);
    const registryPath = path.join(registryDir, names[0]!);
    const intact = await readFile(registryPath);
    await mkdir(fixture.otherRunDir, { recursive: true });

    const reserveFromOtherRun = () =>
      fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        max: 100,
        reservation: {
          branch: fixture.branch,
          head: result.transportCommit,
          runDir: fixture.otherRunDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      });

    expect(reserveFromOtherRun().reserved).toBe(false);
    for (const [label, damaged] of [
      ['empty', Buffer.alloc(0)],
      ['half', intact.subarray(0, Math.floor(intact.byteLength / 2))],
      ['appended', Buffer.concat([intact, Buffer.from('x')])],
    ] as const) {
      await writeFile(registryPath, damaged);
      const before = await readFile(fixture.counterPath);
      const reservation = reserveFromOtherRun();
      expect.soft(reservation.reserved, `${label}: ${String(reservation.why)}`).toBe(false);
      await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
      await writeFile(registryPath, intact);
    }
  });

  it('[R5-no-prefix-completion] refuses to register over an existing empty registry file instead of completing it', async () => {
    // RP-553 (R5, security-scanner R4 B2): an empty file is a prefix of every
    // entry, so completing it would hand the stopped run to whichever run
    // registers next. Registration is create-only; an existing file that is
    // not byte-identical is a conflict and stays as it was.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const sourceIdentitySha256 = 'e'.repeat(64);
    const registryDir = path.join(
      git(fixture.projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      'rig-recoveries',
    );
    await mkdir(registryDir, { recursive: true });
    const registryPath = path.join(registryDir, `${fixture.ticketId}.${sourceIdentitySha256}.json`);
    await writeFile(registryPath, '');

    expect(() =>
      fixture.rounds.registerRecoveryAdmission({
        projectRoot: fixture.projectRoot,
        entry: {
          schemaVersion: 1,
          ticket: fixture.ticketId,
          sourceIdentitySha256,
          runId: 'rp598-next-run',
          branches: [fixture.branch],
          maxTotal: 3,
          transportCommit: fixture.sourceHead,
          receiptSha256: 'f'.repeat(64),
        },
      }),
    ).toThrow(/already admitted from another run/i);
    await expect(readFile(registryPath, 'utf8')).resolves.toBe('');
  });

  it('[R5-same-run-id-elsewhere] refuses an admission over a stopped run registered to the same run id at another real path', async () => {
    // RP-553 (R5, code-reviewer R4): the admission pre-check compares run ids,
    // so a run directory elsewhere with the same leaf passes it; only the
    // create-only registration refuses it. The identity is re-derived
    // independently, as [R3-one-use] does.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const sourceIdentitySha256 = createHash('sha256')
      .update(fixture.claimBytes)
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).runId))
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).stopSeq))
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).headSha))
      .digest('hex');
    fixture.rounds.registerRecoveryAdmission({
      projectRoot: fixture.projectRoot,
      entry: {
        schemaVersion: 1,
        ticket: fixture.ticketId,
        sourceIdentitySha256,
        runId: fixture.runId,
        branches: [fixture.branch],
        maxTotal: (fixture.request.budget as { maxTotal: number }).maxTotal,
        transportCommit: fixture.sourceHead,
        receiptSha256: 'f'.repeat(64),
        runPath: path.join(tmpdir(), 'rp553-elsewhere', fixture.runId),
      },
    });
    const registryPath = path.join(
      git(fixture.projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      'rig-recoveries',
      `${fixture.ticketId}.${sourceIdentitySha256}.json`,
    );
    const before = await readFile(registryPath);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /already admitted from another run/i,
    );
    await expect(readFile(registryPath)).resolves.toEqual(before);
  });

  it('[R7-removed-registry-limit] lets another run reserve on the admitted branch once the admission registry entry is removed (owner-accepted trust-model limit)', async () => {
    // RP-553 (R7): the registry is uncommitted same-host state; removing an
    // admission's entry removes the protection it gives. Owner-accepted limit,
    // stated in docs/decisions/prospective-recovery.md.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    const registryDir = path.join(
      git(fixture.projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      'rig-recoveries',
    );
    const names = (await readdir(registryDir)).filter((name) => name.endsWith('.json'));
    expect(names).toHaveLength(1);
    await mkdir(fixture.otherRunDir, { recursive: true });
    const reserveFromOtherRun = () =>
      fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        max: 100,
        reservation: {
          branch: fixture.branch,
          head: result.transportCommit,
          runDir: fixture.otherRunDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      });

    expect(reserveFromOtherRun().reserved).toBe(false);
    await unlink(path.join(registryDir, names[0]!));
    expect(reserveFromOtherRun().reserved).toBe(true);
  });

  it('[R8-removed-counter-limit] resets the rounds counted against the recovery budget once the round counter is removed (owner-accepted trust-model limit)', async () => {
    // RP-553 (R8): the budget's spent rounds come from the gitignored round
    // counter, uncommitted same-host state like the registry. Owner-accepted
    // limit, stated in docs/decisions/prospective-recovery.md.
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    const reserveFromAdmittedRun = () =>
      fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        max: 100,
        reservation: {
          branch: fixture.branch,
          head: result.transportCommit,
          runDir: fixture.runDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      });

    expect(reserveFromAdmittedRun().reserved).toBe(false);
    await unlink(fixture.counterPath);
    expect(reserveFromAdmittedRun().reserved).toBe(true);
  });

  it('[R9-relocated-counter-limit] resets the rounds counted against the recovery budget when a reservation reads another round counter (owner-accepted trust-model limit)', async () => {
    // RP-553 (R9): the budget's spent rounds come from whichever round counter
    // the reservation names; a relocated counter starts from zero while the
    // default one stays byte-identical. Owner-accepted limit, stated in
    // docs/decisions/prospective-recovery.md.
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    const reserveFromAdmittedRun = (roundsPath?: string) =>
      fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        roundsPath,
        max: 100,
        reservation: {
          branch: fixture.branch,
          head: result.transportCommit,
          runDir: fixture.runDir,
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      });

    expect(reserveFromAdmittedRun()).toMatchObject({
      reserved: false,
      recoveryRefused: true,
      why: expect.stringMatching(/cumulative recovery budget is exhausted/),
    });
    const counterBefore = await readFile(fixture.counterPath);
    const relocated = path.join(path.dirname(fixture.runDir), 'relocated-gate-rounds.json');
    expect(reserveFromAdmittedRun(relocated)).toMatchObject({ reserved: true, spent: 0 });
    expect(await readFile(fixture.counterPath)).toEqual(counterBefore);
  });

  it('[R4-registry-across-worktrees] refuses an admission from the main checkout over a stopped run already registered from a linked worktree', async () => {
    // RP-553 (R4, code-reviewer R3 blocker 4): the registry's whole point is
    // that it is shared across every same-host worktree of this repository.
    // Every existing registry test registers AND admits from the SAME
    // checkout, so a wrong location would agree with itself. This registers
    // from a linked worktree, built OUTSIDE projectRoot, and admits from the
    // main checkout -- otherwise identical to [R3-one-use], whose
    // sourceIdentitySha256 derivation this reuses.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const sourceIdentitySha256 = createHash('sha256')
      .update(fixture.claimBytes)
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).runId))
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).stopSeq))
      .update('\0')
      .update(String((fixture.request.source as Record<string, unknown>).headSha))
      .digest('hex');

    const linkedParent = await mkdtemp(path.join(tmpdir(), 'recovery-work-linked-'));
    try {
      const linkedWorktree = path.join(linkedParent, 'wt');
      git(fixture.projectRoot, ['worktree', 'add', '--detach', linkedWorktree, fixture.sourceHead]);
      try {
        fixture.rounds.registerRecoveryAdmission({
          projectRoot: linkedWorktree,
          entry: {
            schemaVersion: 1,
            ticket: fixture.ticketId,
            sourceIdentitySha256,
            runId: 'rp598-linked-worktree-run',
            branches: [fixture.branch],
            maxTotal: (fixture.request.budget as { maxTotal: number }).maxTotal,
            transportCommit: fixture.sourceHead,
            receiptSha256: 'f'.repeat(64),
          },
        });

        await expect(
          fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
        ).rejects.toThrow(/already admitted from another run/i);
        await fixture.assertNoAdmissionEffects();
      } finally {
        git(fixture.projectRoot, ['worktree', 'remove', '--force', linkedWorktree]);
      }
    } finally {
      await removeFixture(linkedParent);
    }
  });

  it('[R3-shared-branch] refuses the admitted run on a branch that a second registered admission also names', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });
    // A second admission, of another stopped run by another run, naming the same branch.
    fixture.rounds.registerRecoveryAdmission({
      projectRoot: fixture.projectRoot,
      entry: {
        schemaVersion: 1,
        ticket: fixture.ticketId,
        sourceIdentitySha256: 'd'.repeat(64),
        runId: 'rp598-another-admitted-run',
        branches: [fixture.branch],
        maxTotal: 100,
        transportCommit: result.transportCommit,
        receiptSha256: result.receiptSha256,
      },
    });

    const before = await readFile(fixture.counterPath);
    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 100,
      reservation: {
        branch: fixture.branch,
        head: result.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(false);
    expect(reservation.why).toMatch(/ambiguous or belongs to another run/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('[R3-limit] allows an ordinary reservation on a brand-new branch that names no registered admission at all (an accepted, documented limit)', async () => {
    // RP-553 (R3): a fresh branch cut from the attempt head, with nothing
    // ever registered or committed for it, is an ordinary reservation --
    // not every branch is a recovery, and the committed-budget machinery
    // must stay out of the way of the common case.
    const fixture = await newWorkFixture();
    const freshBranch = 'fix/rp598-fresh-unrelated-branch';
    git(fixture.projectRoot, ['checkout', '-q', '-b', freshBranch]);
    const freshHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    await mkdir(fixture.otherRunDir, { recursive: true });

    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: freshBranch,
      max: 4,
      reservation: {
        branch: freshBranch,
        head: freshHead,
        runDir: fixture.otherRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(true);
  });

  it('[R4-renamed-branch-limit] gives a renamed copy of the admitted branch, reserved from another run, the ordinary cap (owner-accepted limit)', async () => {
    // RP-553 (R4): unlike [R3-limit], a registry entry exists here (a real
    // admission on fixture.branch), so this exercises the byBranch/byRun
    // fallthrough rather than an empty registry. A renamed copy of the
    // admitted branch, checked out at the exact transport commit and
    // reserved from an unrelated run, still gets the ordinary cap.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const renamedBranch = 'fix/rp598-recovery-renamed-copy';
    git(fixture.projectRoot, ['checkout', '-q', '-b', renamedBranch, result.transportCommit]);

    await mkdir(fixture.otherRunDir, { recursive: true });
    const reservation = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: renamedBranch,
      max: 4,
      reservation: {
        branch: renamedBranch,
        head: result.transportCommit,
        runDir: fixture.otherRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(reservation.reserved, String(reservation.why)).toBe(true);
  });

  it('binds the produced receipt oldStop to the observed source head, not the claim baseline', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    // Independent oracle: the claim baseline is read straight from the committed
    // claim's own fingerprint, never from calling inspectRecoverySource or
    // admitRecovery (the mechanisms under test) to compute it. fixture.sourceHead
    // is the git SHA journaled as the source run's observed head, captured before
    // it was ever embedded into the request.
    const claimBaselineSha = (
      JSON.parse(fixture.claimBytes.toString('utf8')) as {
        fingerprints: { scope: { targetSha: string } };
      }
    ).fingerprints.scope.targetSha;
    expect(claimBaselineSha).not.toBe(fixture.sourceHead);

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const receiptBytes = await readFile(
      path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticketId}.jsonl`),
    );
    const row = JSON.parse(receiptBytes.toString('utf8').trimEnd().split('\n').at(-1)!);

    expect(row.oldStop.sourceHead).toBe(fixture.sourceHead);
  });

  it('carries the request budget on the produced receipt authorization', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const receiptBytes = await readFile(
      path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticketId}.jsonl`),
    );
    const row = JSON.parse(receiptBytes.toString('utf8').trimEnd().split('\n').at(-1)!);

    expect(row.authorization.budget).toEqual(fixture.request.budget);
  });

  it('[E] carries the request violation and bounds on the produced receipt authorization', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const receiptBytes = await readFile(
      path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticketId}.jsonl`),
    );
    const row = JSON.parse(receiptBytes.toString('utf8').trimEnd().split('\n').at(-1)!);

    expect(row.authorization.violation).toEqual(fixture.request.violation);
    expect(row.authorization.bounds).toEqual(fixture.request.bounds);
  });

  it('[D1] keeps no absolute host path on the produced receipt, and binds authorization.run to only the run id', async () => {
    // RP-553 (D): the receipt is a durable, portable artifact that travels
    // in git history across machines and worktrees. No string anywhere in
    // the committed row may be, or start with, this host's own absolute
    // paths, and `authorization.run` must carry nothing but the run id --
    // no `path`, and no `workspace` at all.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

    const receiptBytes = await readFile(
      path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticketId}.jsonl`),
    );
    const row = JSON.parse(receiptBytes.toString('utf8').trimEnd().split('\n').at(-1)!) as Record<
      string,
      unknown
    >;

    const collectStrings = (value: unknown, found: string[]): string[] => {
      if (typeof value === 'string') {
        found.push(value);
      } else if (Array.isArray(value)) {
        for (const item of value) collectStrings(item, found);
      } else if (value !== null && typeof value === 'object') {
        for (const key of Object.keys(value as Record<string, unknown>)) {
          collectStrings((value as Record<string, unknown>)[key], found);
        }
      }
      return found;
    };

    const realProjectRoot = await realpath(fixture.projectRoot);
    const forbidden = [fixture.projectRoot, realProjectRoot, tmpdir()];
    for (const value of collectStrings(row, [])) {
      for (const prefix of forbidden) {
        expect(value.startsWith(prefix), `found a host path in the receipt: ${value}`).toBe(false);
      }
    }
    const authorization = row.authorization as Record<string, unknown>;
    expect(authorization.run).toEqual({ id: fixture.runId });
    expect(Object.hasOwn(authorization, 'workspace')).toBe(false);
  });

  it('[D2] reserves from the admitted run when the reservation names it by realpath but admission recorded a symlinked spelling', async () => {
    // RP-553 (D): the run binding must be realpath-correct, not spelling-
    // sensitive. The request names the run through a symlinked parent
    // directory (which `admitRecovery`'s own realpath-based check already
    // accepts); a later reservation that names the SAME run by its plain
    // realpath must still recognise it as the admitted run.
    let linkDir = '';
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      mutateRequest: (request, { projectRoot }) => {
        const runsDir = path.join(projectRoot, '.claude', 'runs');
        linkDir = path.join(tmpdir(), `recovery-work-runs-link-${process.pid}-${randomUUID()}`);
        symlinkSync(runsDir, linkDir, 'junction');
        const authorization = request.authorization as Record<string, { id: string; path: string }>;
        const run = authorization.run!;
        authorization.run = { id: run.id, path: path.join(linkDir, path.basename(run.path)) };
      },
    });
    try {
      const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
      expect(result).toMatchObject({ status: 'WORK_ADMITTED' });

      const reservation = fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        max: 100,
        reservation: {
          branch: fixture.branch,
          head: result.transportCommit,
          runDir: await realpath(fixture.runDir),
          seqFloor: 0,
          token: randomUUID(),
          ticket: null,
          authorizationHead: null,
        },
      });

      expect(reservation.reserved, String(reservation.why)).toBe(true);
    } finally {
      if (linkDir) await unlink(linkDir);
    }
  });

  it('refuses legacy cold evidence that has no pre-launch scope reservation event', async () => {
    const fixture = await newWorkFixture();
    expect(
      fixture.journal
        .readRun({ runDir: fixture.runDir })
        .events.filter(
          (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
        ),
    ).toEqual([]);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /pre-launch|scope|cold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a real pre-launch reservation recorded after cold dispatch started', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'after-dispatch-start' });
    const current = fixture.journal.readRun({ runDir: fixture.runDir });
    const reservation = current.events.find(
      (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
    );
    const dispatchStart = current.events.find(
      (event: { kind: string }) => event.kind === 'dispatch-start',
    );
    const fanout = current.decisions.find(
      (decision: { gate: string }) => decision.gate === 'reviewer-fan-out',
    );
    expect(reservation).toMatchObject({
      data: expect.objectContaining({ reservationToken: fixture.reservationId }),
    });
    expect(dispatchStart!.seq).toBeLessThan(reservation!.seq);
    expect(reservation!.seq).toBeLessThan(fanout!.seq);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /pre-launch|scope|cold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses ambiguous duplicate pre-launch reservation events', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const current = fixture.journal.readRun({ runDir: fixture.runDir });
    const reservation = current.events.find(
      (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
    );
    expect(reservation).toMatchObject({
      data: expect.objectContaining({ reservationToken: fixture.reservationId }),
    });
    fixture.journal.recordEvent({
      runDir: fixture.runDir,
      kind: 'recovery-scope-review-reserved',
      data: reservation!.data,
      now: new Date().toISOString(),
    });
    expect(
      fixture.journal
        .readRun({ runDir: fixture.runDir })
        .events.filter(
          (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
        ),
    ).toHaveLength(2);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /pre-launch|scope|cold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cold evidence rebound to a second valid native directive after reservation', async () => {
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      rebindPrelaunchDirective: true,
    });
    const nativeDirective = fixture.input.nativeDirective as {
      harness: string;
      sessionId: string;
      recordId: string;
      transcriptPath: string;
    };
    const transcript = (await readFile(nativeDirective.transcriptPath, 'utf8'))
      .trimEnd()
      .split('\n');
    const firstRecord = JSON.parse(transcript[1]!);
    const secondRecord = JSON.parse(transcript[2]!);
    expect(transcript).toHaveLength(3);
    expect(firstRecord.payload).toMatchObject({ id: 'work-record-1', role: 'user' });
    expect(secondRecord.payload).toMatchObject({ id: 'work-record-2', role: 'user' });
    expect(JSON.parse(firstRecord.payload.content[0].text)).toMatchObject({
      directiveId: 'work-directive-1',
      authority: 'owner',
      requestSha256: fixture.requestSha256,
    });
    expect(JSON.parse(secondRecord.payload.content[0].text)).toMatchObject({
      directiveId: 'work-directive-2',
      authority: 'owner',
      requestSha256: fixture.requestSha256,
    });
    const inspected = fixture.admission as unknown as {
      inspectRecoveryDirective: (
        input: Record<string, unknown>,
        runtime: { nativeStoreRoot: string },
      ) => { directive: Record<string, unknown> };
    };
    for (const recordId of ['work-record-1', 'work-record-2']) {
      expect(
        inspected.inspectRecoveryDirective(
          {
            projectRoot: fixture.projectRoot,
            ...nativeDirective,
            recordId,
            requestSha256: fixture.requestSha256,
          },
          { nativeStoreRoot: path.dirname(nativeDirective.transcriptPath) },
        ).directive,
      ).toMatchObject({ authority: 'owner', requestSha256: fixture.requestSha256 });
    }
    const reservation = fixture.journal
      .readRun({ runDir: fixture.runDir })
      .events.find((event: { kind: string }) => event.kind === 'recovery-scope-review-reserved');
    const reservationData = reservation!.data as Record<string, unknown>;
    expect(nativeDirective.recordId).toBe('work-record-2');
    expect(reservationData.requestSha256).toBe(fixture.requestSha256);
    expect(reservationData.directiveRecordSha256).not.toBe(digest(fixture.record));

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /pre-launch|scope|cold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold-scope launch before dispatch when the owner-bound cumulative recovery budget is already spent', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 2 });
    const { fixture } = setup;

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    const result = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );

    expect(result).toEqual({
      status: 'REVIEW_REFUSED',
      capability: 'none',
      reason: 'recovery-budget-exhausted',
    });
    await expect(readFile(fixture.counterPath)).resolves.toEqual(setup.counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('reserves a cold-scope review below the owner-bound cumulative recovery cap without launching it', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 3 });
    const { fixture } = setup;

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    const result = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );

    expect(result).toMatchObject({
      status: 'REVIEW_RESERVED',
      capability: 'scope-review-only',
    });
    if (result.status !== 'REVIEW_RESERVED') {
      throw new Error('a below-cap pre-launch recovery scope reservation was not granted.');
    }
    expect(result.reservationToken).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(
      fixture.rounds.gateRoundReservationFor({
        branch: setup.prospectiveBranch,
        projectRoot: fixture.projectRoot,
        token: result.reservationToken,
      }),
    ).toMatchObject({
      branch: setup.prospectiveBranch,
      head: setup.prospectiveHead,
      runDir: setup.prospectiveRunDir,
      ticket: fixture.ticketId,
      authorizationHead: setup.prospectiveHead,
    });
    expect(
      fixture.rounds.gateRoundsFor({
        branch: setup.prospectiveBranch,
        projectRoot: fixture.projectRoot,
      }),
    ).toBe(0);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    const prospective = fixture.journal.readRun({ runDir: setup.prospectiveRunDir });
    const reservationEvents = prospective.events.filter(
      (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
    );
    expect(reservationEvents).toHaveLength(1);
    expect(reservationEvents[0]).toMatchObject({
      data: {
        ticket: fixture.ticketId,
        attemptId: setup.prospectiveRunId,
        requestSha256: setup.requestSha256,
        directiveRecordSha256: setup.directiveRecordSha256,
        reservationToken: result.reservationToken,
      },
    });
    expect(
      prospective.events.some((event: { kind: string }) => event.kind === 'dispatch-start'),
    ).toBe(false);
    expect(
      prospective.decisions.some(
        (decision: { gate: string }) => decision.gate === 'reviewer-fan-out',
      ),
    ).toBe(false);
    expect(
      prospective.events.some((event: { kind: string }) =>
        ['recovery-receipt-staged', 'recovery-admitted'].includes(event.kind),
      ),
    ).toBe(false);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an assistant native record before reserving a cold-scope review', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 3 });
    const { fixture } = setup;
    const nativeLines = (
      await readFile(setup.prospectiveInput.nativeDirective.transcriptPath, 'utf8')
    )
      .trimEnd()
      .split('\n');
    const assistantRecord = JSON.parse(nativeLines[1]!);
    assistantRecord.payload.role = 'assistant';
    await writeFile(
      setup.prospectiveInput.nativeDirective.transcriptPath,
      `${nativeLines[0]}\n${JSON.stringify(assistantRecord)}\n`,
    );

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    await expect(
      fixture.admission.reserveRecoveryScopeReview!(setup.prospectiveInput, fixture.runtime),
    ).rejects.toThrow(/native directive|owner|unverifiable/i);

    await expect(readFile(fixture.counterPath)).resolves.toEqual(setup.counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an owner-bound request whose source events digest differs from immutable history before reserving', async () => {
    const setup = await newPrelaunchFixture({
      maxTotal: 3,
      mutateRequest: (request) => {
        (request.source as Record<string, unknown>).eventsSha256 = '0'.repeat(64);
      },
    });
    const { fixture } = setup;

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    await expect(
      fixture.admission.reserveRecoveryScopeReview!(setup.prospectiveInput, fixture.runtime),
    ).rejects.toThrow(/source|history|unverifiable/i);

    await expect(readFile(fixture.counterPath)).resolves.toEqual(setup.counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an owner-bound pre-launch request with an unsupported schema version', async () => {
    const setup = await newPrelaunchFixture({
      maxTotal: 3,
      mutateRequest: (request) => {
        request.schemaVersion = 2;
      },
    });
    const { fixture } = setup;

    expect(setup.prospectiveInput.request.schemaVersion).toBe(2);
    await expect(
      fixture.admission.reserveRecoveryScopeReview!(setup.prospectiveInput, fixture.runtime),
    ).rejects.toThrow(/schema|request|unverifiable/i);

    await expect(readFile(fixture.counterPath)).resolves.toEqual(setup.counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an owner-bound pre-launch budget whose max total is a JSON string', async () => {
    const setup = await newPrelaunchFixture({
      maxTotal: 3,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = '3';
      },
    });
    const { fixture } = setup;

    expect((setup.prospectiveInput.request.budget as Record<string, unknown>).maxTotal).toBe('3');
    await expect(
      fixture.admission.reserveRecoveryScopeReview!(setup.prospectiveInput, fixture.runtime),
    ).rejects.toThrow(/budget|max|request|unverifiable/i);

    await expect(readFile(fixture.counterPath)).resolves.toEqual(setup.counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an owner-bound historical minimum spend above the actual native rounds', async () => {
    const setup = await newPrelaunchFixture({
      maxTotal: 6,
      mutateRequest: (request) => {
        const budget = request.budget as {
          branches: { branch: string; minimumSpent: number }[];
        };
        budget.branches[0]!.minimumSpent = 3;
      },
    });
    const { fixture } = setup;

    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    expect(
      (setup.prospectiveInput.request.budget as { branches: { minimumSpent: number }[] })
        .branches[0],
    ).toEqual({ branch: fixture.branch, minimumSpent: 3 });
    await expect(
      fixture.admission.reserveRecoveryScopeReview!(setup.prospectiveInput, fixture.runtime),
    ).rejects.toThrow(/budget|minimum|history|unverifiable/i);

    await expect(readFile(fixture.counterPath)).resolves.toEqual(setup.counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses a cold-scope launch at the independent native base cap despite a larger owner-bound recovery budget', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 20, prospectiveRounds: 4 });
    const { fixture } = setup;
    const counterBefore = await readFile(fixture.counterPath);
    expect(
      JSON.parse(await readFile(path.join(fixture.projectRoot, '.claude', 'queue.json'), 'utf8')),
    ).toMatchObject({ options: { maxGateRounds: 4 } });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    expect(
      fixture.rounds.gateRoundsFor({
        branch: setup.prospectiveBranch,
        projectRoot: fixture.projectRoot,
      }),
    ).toBe(4);

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    const result = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );

    expect(result).toEqual({
      status: 'REVIEW_REFUSED',
      capability: 'none',
      reason: 'native-budget-exhausted',
    });
    await expect(readFile(fixture.counterPath)).resolves.toEqual(counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses a pre-launch reservation when the current run has unaccounted reviewer fan-out evidence', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 4 });
    const { fixture } = setup;
    const unaccountedToken = randomUUID();
    const unaccountedFanout = fixture.journal.recordDecision({
      runDir: setup.prospectiveRunDir,
      gate: 'reviewer-fan-out',
      verdict: 'launched',
      headSha: setup.prospectiveHead,
      reviewers: ['check-premises'],
      why: `gate-round reservation: ${unaccountedToken}`,
      now: new Date().toISOString(),
    });
    const counterBefore = await readFile(fixture.counterPath);
    const prospectiveEventsBefore = fixture.journal.readRun({
      runDir: setup.prospectiveRunDir,
    }).events;
    const prospectiveDecisionsBefore = await readFile(
      path.join(setup.prospectiveRunDir, 'decisions.jsonl'),
    );
    expect(
      fixture.rounds.gateRoundReservationFor({
        branch: setup.prospectiveBranch,
        projectRoot: fixture.projectRoot,
        token: unaccountedToken,
      }),
    ).toBeNull();

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    const result = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );

    expect(result).toMatchObject({
      status: 'REVIEW_REFUSED',
      capability: 'none',
      reason: expect.stringMatching(/unaccounted|pending/i),
    });
    expect(unaccountedFanout).toMatchObject({
      gate: 'reviewer-fan-out',
      verdict: 'launched',
      headSha: setup.prospectiveHead,
      why: `gate-round reservation: ${unaccountedToken}`,
    });
    await expect(readFile(fixture.counterPath)).resolves.toEqual(counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      prospectiveDecisionsBefore,
    );
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an owner-bound pre-launch budget that omits the known spent historical branch', async () => {
    const setup = await newPrelaunchFixture({
      maxTotal: 1,
      mutateRequest: (request) => {
        const budget = request.budget as { branches: { branch: string; minimumSpent: number }[] };
        budget.branches = budget.branches.filter(
          (entry) => entry.branch === 'fix/rp598-prelaunch-budget',
        );
      },
    });
    const { fixture } = setup;
    const counterBefore = await readFile(fixture.counterPath);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    expect((setup.prospectiveInput.request.budget as Record<string, unknown>).branches).toEqual([
      { branch: setup.prospectiveBranch, minimumSpent: 0 },
    ]);

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    await expect(
      fixture.admission.reserveRecoveryScopeReview!(setup.prospectiveInput, fixture.runtime),
    ).rejects.toThrow(/budget|history|branch|unverifiable/i);

    await expect(readFile(fixture.counterPath)).resolves.toEqual(counterBefore);
    expect(
      fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot }).reservations,
    ).toEqual([]);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses a cold-scope launch when a real pending historical reservation holds the final recovery slot', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 3 });
    const { fixture } = setup;
    const heldRunDir = path.join(fixture.projectRoot, '.claude', 'runs', 'rp598-held-budget-3');
    await mkdir(heldRunDir, { recursive: true });
    fixture.journal.recordEvent({
      runDir: heldRunDir,
      kind: 'dispatch-start',
      data: { schema: 1, agentType: 'default', agentRef: 'held-budget-fixture' },
      now: new Date().toISOString(),
    });
    const heldToken = randomUUID();
    expect(
      fixture.rounds.reserveGateRound({
        projectRoot: fixture.projectRoot,
        branch: fixture.branch,
        max: 4,
        reservation: {
          branch: fixture.branch,
          head: fixture.sourceHead,
          runDir: heldRunDir,
          seqFloor: 0,
          token: heldToken,
          ticket: null,
          authorizationHead: null,
        },
      }).reserved,
    ).toBe(true);
    const counterBefore = await readFile(fixture.counterPath);
    expect(
      fixture.rounds.gateRoundReservationFor({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        token: heldToken,
      }),
    ).toMatchObject({ branch: fixture.branch, runDir: heldRunDir });

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    const result = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );

    expect(result).toMatchObject({ status: 'REVIEW_REFUSED', capability: 'none' });
    await expect(readFile(fixture.counterPath)).resolves.toEqual(counterBefore);
    expect(
      fixture.rounds.gateRoundReservationFor({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        token: heldToken,
      }),
    ).toMatchObject({ branch: fixture.branch, runDir: heldRunDir });
    expect(
      fixture.rounds
        .gateRoundStateFor({ projectRoot: fixture.projectRoot })
        .reservations.filter(
          (reservation: { branch: string }) => reservation.branch === setup.prospectiveBranch,
        ),
    ).toEqual([]);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      setup.prospectiveEventsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('refuses an exact repeated pre-launch request after granting its first reservation', async () => {
    const setup = await newPrelaunchFixture({ maxTotal: 4 });
    const { fixture } = setup;

    expect(
      fixture.admission.reserveRecoveryScopeReview,
      'pre-launch recovery scope reservation is not exported yet',
    ).toBeTypeOf('function');
    const first = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );
    expect(first).toMatchObject({
      status: 'REVIEW_RESERVED',
      capability: 'scope-review-only',
    });
    if (first.status !== 'REVIEW_RESERVED') {
      throw new Error('the first valid pre-launch request did not reserve a cold-scope review.');
    }
    const counterAfterFirst = await readFile(fixture.counterPath);
    const eventsAfterFirst = fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events;
    const decisionsAfterFirst = await readFile(
      path.join(setup.prospectiveRunDir, 'decisions.jsonl'),
    );
    expect(
      fixture.rounds.gateRoundReservationFor({
        branch: setup.prospectiveBranch,
        projectRoot: fixture.projectRoot,
        token: first.reservationToken,
      }),
    ).toMatchObject({
      branch: setup.prospectiveBranch,
      head: setup.prospectiveHead,
      runDir: setup.prospectiveRunDir,
      ticket: fixture.ticketId,
      authorizationHead: setup.prospectiveHead,
    });
    expect(
      eventsAfterFirst.filter(
        (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
      ),
    ).toHaveLength(1);

    const second = await fixture.admission.reserveRecoveryScopeReview!(
      setup.prospectiveInput,
      fixture.runtime,
    );

    expect(second).toMatchObject({ status: 'REVIEW_REFUSED', capability: 'none' });
    await expect(readFile(fixture.counterPath)).resolves.toEqual(counterAfterFirst);
    expect(fixture.journal.readRun({ runDir: setup.prospectiveRunDir }).events).toEqual(
      eventsAfterFirst,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      decisionsAfterFirst,
    );
    expect(
      fixture.rounds
        .gateRoundStateFor({ projectRoot: fixture.projectRoot })
        .reservations.filter(
          (reservation: { branch: string }) => reservation.branch === setup.prospectiveBranch,
        ),
    ).toHaveLength(1);
    expect(
      fixture.rounds.gateRoundsFor({
        branch: setup.prospectiveBranch,
        projectRoot: fixture.projectRoot,
      }),
    ).toBe(0);
    expect(
      fixture.journal
        .readRun({ runDir: setup.prospectiveRunDir })
        .events.some((event: { kind: string }) => event.kind === 'dispatch-start'),
    ).toBe(false);
    expect(
      fixture.journal
        .readRun({ runDir: setup.prospectiveRunDir })
        .decisions.some((decision: { gate: string }) => decision.gate === 'reviewer-fan-out'),
    ).toBe(false);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('allows exactly one concurrent linked-worktree pre-launch reservation at the shared final recovery slot', async () => {
    const linkedBranch = 'fix/rp598-prelaunch-budget-linked';
    const setup = await newPrelaunchFixture({
      maxTotal: 3,
      additionalBudgetBranches: [linkedBranch],
    });
    const { fixture } = setup;
    const linkedRoot = path.join(
      path.dirname(fixture.projectRoot),
      `${path.basename(fixture.projectRoot)}-linked`,
    );
    const linkedRunId = 'rp598-prelaunch-budget-linked-3';
    const linkedRunDir = path.join(linkedRoot, '.claude', 'runs', linkedRunId);
    git(fixture.projectRoot, ['worktree', 'add', '-q', '-b', linkedBranch, linkedRoot]);
    git(linkedRoot, ['push', '-q', '-u', 'origin', linkedBranch]);
    const linkedHead = git(linkedRoot, ['rev-parse', 'HEAD']);
    await mkdir(linkedRunDir, { recursive: true });
    fixture.journal.recordDecision({
      runDir: linkedRunDir,
      gate: 'item-selection',
      verdict: `taken ${fixture.ticketId}`,
      now: new Date().toISOString(),
    });
    const linkedRequest = JSON.parse(JSON.stringify(setup.prospectiveInput.request)) as Record<
      string,
      unknown
    >;
    linkedRequest.attempt = { id: linkedRunId, branch: linkedBranch, sourceHead: linkedHead };
    linkedRequest.authorization = {
      workspace: {
        root: linkedRoot,
        commonGitDir: git(linkedRoot, ['rev-parse', '--git-common-dir']),
      },
      run: { id: linkedRunId, path: linkedRunDir },
    };
    linkedRequest.budget = {
      branches: [
        { branch: fixture.branch, minimumSpent: 2 },
        { branch: setup.prospectiveBranch, minimumSpent: 0 },
        { branch: linkedBranch, minimumSpent: 0 },
      ],
      currentBranch: linkedBranch,
      maxTotal: 3,
    };
    const linkedRequestSha256 = digest(JSON.stringify(linkedRequest));
    const linkedNativeStoreRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-prelaunch-linked-native-'),
    );
    const linkedSessionId = 'prelaunch-budget-linked-session-3';
    const linkedRecordId = 'prelaunch-budget-linked-record-3';
    const linkedRecord = JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'response_item',
      payload: {
        type: 'message',
        id: linkedRecordId,
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: JSON.stringify({
              schemaVersion: 1,
              directiveId: 'prelaunch-budget-linked-directive-3',
              ticket: fixture.ticketId,
              authority: 'owner',
              requestSha256: linkedRequestSha256,
              capability: 'work-only',
            }),
          },
        ],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const linkedTranscriptPath = path.join(
      linkedNativeStoreRoot,
      `rollout-${linkedSessionId}.jsonl`,
    );
    await writeFile(
      linkedTranscriptPath,
      `${JSON.stringify({ type: 'session_meta', payload: { id: linkedSessionId, cwd: linkedRoot } })}\n${linkedRecord}\n`,
    );
    const linkedInput = {
      projectRoot: linkedRoot,
      runDir: linkedRunDir,
      sourceRunDir: fixture.sourceRunDir,
      request: linkedRequest,
      nativeDirective: {
        harness: 'codex',
        sessionId: linkedSessionId,
        recordId: linkedRecordId,
        transcriptPath: linkedTranscriptPath,
      },
    };
    const counterBefore = await readFile(fixture.counterPath);
    const linkedEventsBefore = fixture.journal.readRun({ runDir: linkedRunDir }).events;
    const linkedDecisionsBefore = await readFile(path.join(linkedRunDir, 'decisions.jsonl'));
    const invoke = (input: Record<string, unknown>, nativeStoreRoot: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            "const admission = await import(process.env.RP553_ADMISSION); const input = JSON.parse(process.env.RP553_INPUT); if (typeof admission.reserveRecoveryScopeReview !== 'function') { process.stdout.write(JSON.stringify({ kind: 'missing-entrypoint' })); } else { try { const value = await admission.reserveRecoveryScopeReview(input, { nativeStoreRoot: () => process.env.RP553_NATIVE_STORE, now: () => new Date().toISOString() }); process.stdout.write(JSON.stringify({ kind: 'result', value })); } catch (error) { process.stdout.write(JSON.stringify({ kind: 'error', message: error instanceof Error ? error.message : String(error) })); } }",
          ],
          {
            cwd: input.projectRoot as string,
            env: {
              ...process.env,
              RP553_ADMISSION: admissionUrl,
              RP553_INPUT: JSON.stringify(input),
              RP553_NATIVE_STORE: nativeStoreRoot,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });
    const [firstChild, secondChild] = await Promise.all([
      invoke(
        setup.prospectiveInput,
        path.dirname(setup.prospectiveInput.nativeDirective.transcriptPath),
      ),
      invoke(linkedInput, linkedNativeStoreRoot),
    ]);
    for (const child of [firstChild, secondChild]) {
      expect(child.code, child.stderr).toBe(0);
      expect(child.stderr).toBe('');
    }
    const childResults = [firstChild, secondChild].map((child) => JSON.parse(child.stdout));

    expect(childResults.some((result) => result.kind === 'missing-entrypoint')).toBe(false);
    expect(childResults.filter((result) => result.kind === 'result')).toHaveLength(2);
    const results = childResults.map((result) => result.value as ScopeReviewResult);
    expect(results.filter((result) => result.status === 'REVIEW_RESERVED')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'REVIEW_REFUSED')).toHaveLength(1);
    const state = fixture.rounds.gateRoundStateFor({ projectRoot: fixture.projectRoot });
    expect(state.reservations).toHaveLength(1);
    expect(
      state.reservations[0].branch === setup.prospectiveBranch ||
        state.reservations[0].branch === linkedBranch,
    ).toBe(true);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    for (const runDir of [setup.prospectiveRunDir, linkedRunDir]) {
      const run = fixture.journal.readRun({ runDir });
      expect(
        run.decisions.some((decision: { gate: string }) => decision.gate === 'reviewer-fan-out'),
      ).toBe(false);
      expect(run.events.some((event: { kind: string }) => event.kind === 'dispatch-start')).toBe(
        false,
      );
      expect(
        run.events.some((event: { kind: string }) =>
          ['recovery-receipt-staged', 'recovery-admitted'].includes(event.kind),
        ),
      ).toBe(false);
    }
    await expect(readFile(fixture.claimPath)).resolves.toEqual(setup.claimBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      setup.sourceEventsBefore,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.sourceDecisionsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      setup.recoveryEventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.recoveryDecisionsBefore,
    );
    await expect(readFile(path.join(setup.prospectiveRunDir, 'decisions.jsonl'))).resolves.toEqual(
      setup.prospectiveDecisionsBefore,
    );
    await expect(readFile(path.join(linkedRunDir, 'decisions.jsonl'))).resolves.toEqual(
      linkedDecisionsBefore,
    );
    // Either worktree may win the race, so the journal check follows the
    // winner: its run gains exactly one reserved event, the loser's is untouched.
    const linkedWon = state.reservations[0].branch === linkedBranch;
    const runs = [
      { runDir: setup.prospectiveRunDir, before: setup.prospectiveEventsBefore, won: !linkedWon },
      { runDir: linkedRunDir, before: linkedEventsBefore, won: linkedWon },
    ];
    for (const { runDir, before, won } of runs) {
      const after = fixture.journal.readRun({ runDir }).events;
      expect(after.slice(0, before.length)).toEqual(before);
      const appended = after.slice(before.length);
      expect(appended.map((event: { kind: string }) => event.kind)).toEqual(
        won ? ['recovery-scope-review-reserved'] : [],
      );
    }
    await expect(readFile(fixture.counterPath)).resolves.not.toEqual(counterBefore);
    await expect(readFile(setup.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(fixture.getArmed()).toBeNull();
  });

  it('requires fresh trusted native owner proof for a terminal diagnostic STOP without a prior review HOLD', async () => {
    const fixture = await newWorkFixture({ terminalDiagnosticStop: true });
    const source = fixture.journal.readRun({ runDir: fixture.sourceRunDir });
    const terminal = source.events.at(-1);
    expect(source.decisions).toHaveLength(1);
    expect(terminal).toMatchObject({
      kind: 'run-end',
      stop: 'independent-inconclusive-and-admission-hold',
    });
    expect(fixture.request.violation).toEqual({
      kind: 'preclaim-prerequisite-missing',
      record: {
        stream: 'events',
        seq: terminal?.seq,
        sha256: digest(JSON.stringify(terminal)),
      },
    });
    const nativeDirective = fixture.input.nativeDirective as { transcriptPath: string };
    const callerStore = await mkdtemp(path.join(tmpdir(), 'terminal-stop-owner-copy-'));
    const copiedTranscript = path.join(callerStore, path.basename(nativeDirective.transcriptPath));
    await writeFile(copiedTranscript, await readFile(nativeDirective.transcriptPath));
    nativeDirective.transcriptPath = copiedTranscript;

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /native directive is unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('grants work-only admission for a terminal diagnostic STOP only after fresh owner and cold proof', async () => {
    const fixture = await newWorkFixture({
      terminalDiagnosticStop: true,
      prelaunchScopeReview: 'before-dispatch',
    });
    const source = fixture.journal.readRun({ runDir: fixture.sourceRunDir });
    expect(source.decisions).toHaveLength(1);
    expect(
      source.decisions.some(
        (decision: { gate: string; verdict: string }) =>
          decision.gate === 'reviewer-fan-out' || decision.verdict === 'HOLD',
      ),
    ).toBe(false);
    const prelaunchRun = fixture.journal.readRun({ runDir: fixture.runDir });
    const prelaunch = prelaunchRun.events.filter(
      (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
    );
    const dispatchStart = prelaunchRun.events.find(
      (event: { kind: string }) => event.kind === 'dispatch-start',
    );
    const fanout = prelaunchRun.decisions.find(
      (decision: { gate: string }) => decision.gate === 'reviewer-fan-out',
    );
    expect(prelaunch).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          requestSha256: fixture.requestSha256,
          directiveRecordSha256: digest(fixture.record),
          reservationToken: fixture.reservationId,
        }),
      }),
    ]);
    expect(prelaunch[0]!.seq).toBeLessThan(dispatchStart!.seq);
    expect(dispatchStart!.seq).toBeLessThan(fanout!.seq);
    expect(fixture.input.scopeReview).toMatchObject({ reservationToken: fixture.reservationId });

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);

    expect(result).toMatchObject({
      status: 'WORK_ADMITTED',
      capability: 'work-only',
      integration: 'HOLD',
      attemptId: fixture.runId,
    });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(await readFile(fixture.claimPath)).toEqual(fixture.claimBytes);
    expect(await readFile(fixture.counterPath)).toEqual(fixture.counterBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      fixture.sourceEvents,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      fixture.sourceDecisions,
    );
  });

  it('refuses a nonterminal diagnostic source observation as a terminal STOP violation reference', async () => {
    let sourceAnchor: Record<string, unknown> | undefined;
    const fixture = await newWorkFixture({
      terminalDiagnosticStop: true,
      mutateRequest: (request, { sourceFanout }) => {
        sourceAnchor = sourceFanout;
        const record = (request.violation as Record<string, unknown>).record as Record<
          string,
          unknown
        >;
        record.stream = 'events';
        record.seq = sourceFanout.seq;
        record.sha256 = digest(JSON.stringify(sourceFanout));
      },
    });
    const source = fixture.journal.readRun({ runDir: fixture.sourceRunDir });
    const terminal = source.events.at(-1);
    expect(sourceAnchor).toMatchObject({ kind: 'diagnostic-task-stopped-inconclusive' });
    expect(sourceAnchor?.seq).toBeLessThan(terminal?.seq ?? Number.POSITIVE_INFINITY);
    expect(fixture.request.violation).toEqual({
      kind: 'preclaim-prerequisite-missing',
      record: {
        stream: 'events',
        seq: sourceAnchor?.seq,
        sha256: digest(JSON.stringify(sourceAnchor)),
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /violation record/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request with an unknown field', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        request.unknown = 'unexpected';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /request|unknown|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request whose schema version is unsupported', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        request.schemaVersion = 2;
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /request|schema|version|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a current recovery context whose owner workspace points to another linked worktree', async () => {
    let linkedRoot = '';
    const fixture = await newWorkFixture({
      mutateRequest: (request, { projectRoot }) => {
        linkedRoot = path.join(tmpdir(), `recovery-linked-worktree-${randomUUID()}`);
        git(projectRoot, ['worktree', 'add', '--detach', '-q', linkedRoot, 'HEAD']);
        (
          (request.authorization as Record<string, unknown>).workspace as Record<string, unknown>
        ).root = linkedRoot;
      },
    });
    expect(linkedRoot).not.toBe(fixture.projectRoot);
    expect(
      await realpath(path.resolve(linkedRoot, git(linkedRoot, ['rev-parse', '--git-common-dir']))),
    ).toBe(
      await realpath(
        path.resolve(
          fixture.projectRoot,
          git(fixture.projectRoot, ['rev-parse', '--git-common-dir']),
        ),
      ),
    );
    expect(
      (
        (fixture.request.authorization as Record<string, unknown>).workspace as Record<
          string,
          unknown
        >
      ).root,
    ).toBe(linkedRoot);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /workspace|worktree|context|authorization|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a current recovery context whose owner common Git directory is foreign', async () => {
    let foreignGitDir = '';
    const fixture = await newWorkFixture({
      mutateRequest: (request, { origin }) => {
        foreignGitDir = origin;
        (
          (request.authorization as Record<string, unknown>).workspace as Record<string, unknown>
        ).commonGitDir = foreignGitDir;
      },
    });
    expect(git(foreignGitDir, ['rev-parse', '--is-bare-repository'])).toBe('true');
    expect(foreignGitDir).not.toBe(git(fixture.projectRoot, ['rev-parse', '--git-common-dir']));

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /workspace|git|context|authorization|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a current recovery context whose owner run path names the historical source run', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request, { projectRoot }) => {
        ((request.authorization as Record<string, unknown>).run as Record<string, unknown>).path =
          path.join(projectRoot, '.claude', 'runs', '20261127-rp598-stopped');
      },
    });
    expect(
      ((fixture.request.authorization as Record<string, unknown>).run as Record<string, unknown>)
        .path,
    ).toBe(fixture.sourceRunDir);
    expect(fixture.input.runDir).toBe(fixture.runDir);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /run|context|authorization|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a current recovery context whose owner run id differs from the fresh run basename', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        ((request.authorization as Record<string, unknown>).run as Record<string, unknown>).id =
          'other-recovery-run';
      },
    });
    expect(
      ((fixture.request.authorization as Record<string, unknown>).run as Record<string, unknown>)
        .id,
    ).not.toBe(path.basename(fixture.input.runDir));

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /run|context|authorization|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a current recovery context whose attempt id differs from the fresh run id', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.attempt as Record<string, unknown>).id = 'other-recovery-attempt';
      },
    });
    expect((fixture.request.attempt as Record<string, unknown>).id).not.toBe(fixture.runId);
    expect(path.basename(fixture.input.runDir)).toBe(fixture.runId);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /attempt|run|context|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a current recovery context after the live branch changes at the same head', async () => {
    const fixture = await newWorkFixture();
    const liveBranch = 'fix/rp598-live-context';
    git(fixture.projectRoot, ['checkout', '-q', '-b', liveBranch]);
    const liveHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    expect(liveHead).toBe(fixture.sourceHead);
    expect(git(fixture.projectRoot, ['branch', '--show-current'])).toBe(liveBranch);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /branch|context|attempt|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects({ expectedHead: liveHead });
    expect(git(fixture.projectRoot, ['branch', '--show-current'])).toBe(liveBranch);
  });

  it('refuses a current recovery context after live HEAD advances beyond the owner proof', async () => {
    const fixture = await newWorkFixture();
    await writeFile(path.join(fixture.projectRoot, 'seed.txt'), 'advanced after owner proof\n');
    git(fixture.projectRoot, ['add', 'seed.txt']);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'advance live head',
    ]);
    const advancedHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    expect(advancedHead).not.toBe(fixture.sourceHead);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /head|stale|context|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects({ expectedHead: advancedHead });
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(advancedHead);
  });

  it('refuses a current recovery context with a dirty tracked source file', async () => {
    const fixture = await newWorkFixture();
    const dirtySeed = 'dirty after owner proof\n';
    await writeFile(path.join(fixture.projectRoot, 'seed.txt'), dirtySeed);
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).toBe('M seed.txt');

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /dirty|worktree|context|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
    await expect(readFile(path.join(fixture.projectRoot, 'seed.txt'), 'utf8')).resolves.toBe(
      dirtySeed,
    );
  });

  it('refuses a current recovery context with an untracked source file outside the allowed scope', async () => {
    const fixture = await newWorkFixture();
    const unboundSource = path.join(fixture.projectRoot, 'unbound-source.mjs');
    const unboundBytes = 'export const unbound = true;\n';
    await writeFile(unboundSource, unboundBytes);
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).toBe('?? unbound-source.mjs');

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /dirty|source|context|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
    await expect(readFile(unboundSource, 'utf8')).resolves.toBe(unboundBytes);
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).toBe('?? unbound-source.mjs');
  });

  it('refuses a current recovery context whose fresh native run has ended', async () => {
    const fixture = await newWorkFixture();
    const ended = fixture.journal.endRun({
      runDir: fixture.runDir,
      stop: 'HOLD',
      now: new Date().toISOString(),
    });
    const freshRun = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(freshRun.ended).toBe(true);
    expect(freshRun.events.at(-1)).toMatchObject({
      seq: ended.seq,
      kind: 'run-end',
      stop: 'HOLD',
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /run|ended|context|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a caller-controlled transcript copy outside the trusted native store', async () => {
    const fixture = await newWorkFixture();
    const nativeDirective = fixture.input.nativeDirective as { transcriptPath: string };
    const callerStore = await mkdtemp(path.join(tmpdir(), 'caller-native-proof-'));
    const copiedTranscript = path.join(callerStore, path.basename(nativeDirective.transcriptPath));
    await writeFile(copiedTranscript, await readFile(nativeDirective.transcriptPath));
    nativeDirective.transcriptPath = copiedTranscript;

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /native|directive|proof|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a native directive locator that includes an untrusted project root member', async () => {
    const fixture = await newWorkFixture();
    const nativeDirective = fixture.input.nativeDirective as Record<string, unknown>;
    Object.assign(nativeDirective, { projectRoot: fixture.projectRoot });
    expect(fixture.input.projectRoot).toBe(fixture.projectRoot);
    expect(nativeDirective.projectRoot).toBe(fixture.projectRoot);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /native|directive|locator|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when the current ticket cannot be found', async () => {
    const fixture = await newWorkFixture();
    const adapter = fixture.runtime.adapter as Record<string, unknown> as {
      find: (id: string) => Promise<unknown>;
    };
    adapter.find = async () => null;

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|ticket|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when the current ticket read fails', async () => {
    const fixture = await newWorkFixture();
    const adapter = fixture.runtime.adapter as Record<string, unknown> as {
      find: (id: string) => Promise<unknown>;
    };
    adapter.find = async () => {
      throw new Error('synthetic provider read failure');
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|ticket|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when the current ticket identity differs from the request', async () => {
    const fixture = await newWorkFixture();
    fixture.ticket.id = 'OTHER-1';

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|ticket|identity|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when no current actor is resolved', async () => {
    const fixture = await newWorkFixture();
    const adapter = fixture.runtime.adapter as Record<string, unknown> as {
      currentActor: () => Promise<unknown>;
    };
    adapter.currentActor = async () => null;

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|actor|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when an owner-authorized scope reflects a reopened ticket', async () => {
    const fixture = await newWorkFixture({
      mutateCurrentTicket: (ticket) => {
        ticket.state = 'open';
      },
      expectedScopeResult: 'CHANGED',
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|state|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when the current ticket assignee is another actor', async () => {
    const fixture = await newWorkFixture();
    fixture.ticket.assignee = 'another-actor';

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|assignee|actor|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when the current ticket repository owner is foreign', async () => {
    const fixture = await newWorkFixture({
      mutateCurrentTicket: (ticket) => {
        ticket.owner = 'foreign';
        ticket.labels = ['owner-foreign'];
      },
      expectedScopeResult: 'CHANGED',
    });
    expect(fixture.runtime.owner).toBe('fixture-owner');

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|owner|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses provider eligibility when the current ticket has an unresolved dependency', async () => {
    const fixture = await newWorkFixture({
      mutateCurrentTicket: (ticket) => {
        ticket.blockedBy = [{ id: 'RP-1', resolved: false }];
      },
      expectedScopeResult: 'CHANGED',
    });
    expect(fixture.runtime.adapter.resolveBlockers(fixture.ticket)).toEqual([
      { id: 'RP-1', resolved: false },
    ]);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /provider|dependency|blocker|eligibility|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses scope binding when the request claim digest differs from the immutable claim', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.scope as Record<string, unknown>).claimSha256 = '0'.repeat(64);
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|claim|digest|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses scope binding when the ticket body drifts after CURRENT owner proof', async () => {
    const fixture = await newWorkFixture();
    fixture.ticket.body = 'changed after authorization';

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|binding|drift|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses scope binding when an already CHANGED ticket drifts again after owner proof', async () => {
    const fixture = await newWorkFixture({
      mutateCurrentTicket: (ticket) => {
        ticket.body = 'authorized delta';
      },
      expectedScopeResult: 'CHANGED',
    });
    fixture.ticket.body = 'different later delta';

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|binding|drift|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses scope binding when the actual target ref advances after authorization while HEAD remains unchanged', async () => {
    const fixture = await newWorkFixture({
      mutateCurrentTicket: (ticket) => {
        ticket.body = 'authorized delta';
      },
      expectedScopeResult: 'CHANGED',
    });
    const head = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    const requestTarget = (fixture.request.scope as Record<string, unknown>).targetSha;
    git(fixture.projectRoot, ['push', '-q', 'origin', 'HEAD:main']);
    const claims = await import(`${claimsUrl}?target-ref=${Date.now()}`);
    expect(claims.targetShaOf(fixture.projectRoot)).not.toBe(requestTarget);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(head);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|target|binding|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses scope binding when current commentary evidence is incomplete', async () => {
    const fixture = await newWorkFixture();
    fixture.ticket.commentary.complete = false;

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|binding|commentary|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('grants work-only admission for an exact authorized CHANGED scope with current matching ownership and resolved dependencies', async () => {
    const fixture = await newWorkFixture({
      mutateCurrentTicket: (ticket) => {
        ticket.body = 'authorized delta';
        ticket.owner = 'fixture-owner';
        ticket.labels = ['owner-fixture-owner'];
        ticket.assignee = 'fixture-actor';
        ticket.blockedBy = [{ id: 'RP-1', resolved: true }];
      },
      expectedScopeResult: 'CHANGED',
      prelaunchScopeReview: 'before-dispatch',
    });
    const claims = await import(`${claimsUrl}?changed-positive=${Date.now()}`);
    expect(
      claims.revalidateClaim({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        point: 'BEFORE_PR',
        targetSha: claims.targetShaOf(fixture.projectRoot),
      }).result,
    ).toBe('CHANGED');
    const prelaunchRun = fixture.journal.readRun({ runDir: fixture.runDir });
    const prelaunch = prelaunchRun.events.filter(
      (event: { kind: string }) => event.kind === 'recovery-scope-review-reserved',
    );
    const dispatchStart = prelaunchRun.events.find(
      (event: { kind: string }) => event.kind === 'dispatch-start',
    );
    const fanout = prelaunchRun.decisions.find(
      (decision: { gate: string }) => decision.gate === 'reviewer-fan-out',
    );
    expect(prelaunch).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          requestSha256: fixture.requestSha256,
          directiveRecordSha256: digest(fixture.record),
          reservationToken: fixture.reservationId,
        }),
      }),
    ]);
    expect(prelaunch[0]!.seq).toBeLessThan(dispatchStart!.seq);
    expect(dispatchStart!.seq).toBeLessThan(fanout!.seq);
    expect(fixture.input.scopeReview).toMatchObject({ reservationToken: fixture.reservationId });

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(result).toMatchObject({
      status: 'WORK_ADMITTED',
      capability: 'work-only',
      integration: 'HOLD',
    });
    expect(fixture.getClaimCalls()).toBe(0);
    expect(await readFile(fixture.claimPath)).toEqual(fixture.claimBytes);
    expect(await readFile(fixture.counterPath)).toEqual(fixture.counterBefore);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      fixture.sourceEvents,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      fixture.sourceDecisions,
    );
  });

  it('refuses current CI evidence when the CI reader fails', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.readCi = async () => {
      throw new Error('synthetic current CI read failure');
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /ci|current|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses current CI evidence when the CI snapshot is incomplete', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.readCi = async () => ({
      headSha: fixture.sourceHead,
      state: 'failure',
      complete: false,
      checks: [],
      workflows: [],
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /ci|current|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses current CI evidence when the CI snapshot head differs from the source head', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.readCi = async () => ({
      headSha: '0'.repeat(40),
      state: 'failure',
      complete: true,
      checks: [],
      workflows: [],
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /ci|current|head|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses fresh duplicate evidence when a clean callback has no durable event receipt', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.runDuplicateCheck = () => ({
      exitCode: 0,
      result: { ticket: fixture.ticketId, verdict: 'clean' },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /duplicate|receipt|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses fresh duplicate evidence when only a stale clean receipt exists before invocation', async () => {
    const fixture = await newWorkFixture();
    fixture.journal.recordEvent({
      runDir: fixture.runDir,
      kind: 'duplicate-work',
      data: { ticket: fixture.ticketId, verdict: 'clean' },
      now: new Date().toISOString(),
    });
    fixture.runtime.runDuplicateCheck = () => ({
      exitCode: 0,
      result: { ticket: fixture.ticketId, verdict: 'clean' },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /duplicate|receipt|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses fresh duplicate evidence when the duplicate check exits nonzero after a clean receipt', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.runDuplicateCheck = () => {
      fixture.journal.recordEvent({
        runDir: fixture.runDir,
        kind: 'duplicate-work',
        data: { ticket: fixture.ticketId, verdict: 'clean' },
        now: new Date().toISOString(),
      });
      return { exitCode: 2, result: { ticket: fixture.ticketId, verdict: 'duplicate-work' } };
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /duplicate|receipt|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses fresh duplicate evidence when the durable clean receipt names another ticket', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.runDuplicateCheck = () => {
      fixture.journal.recordEvent({
        runDir: fixture.runDir,
        kind: 'duplicate-work',
        data: { ticket: 'OTHER-1', verdict: 'clean' },
        now: new Date().toISOString(),
      });
      return { exitCode: 0, result: { ticket: fixture.ticketId, verdict: 'clean' } };
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /duplicate|receipt|ticket|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses fresh duplicate evidence when the durable receipt verdict is unverifiable', async () => {
    const fixture = await newWorkFixture();
    fixture.runtime.runDuplicateCheck = () => {
      fixture.journal.recordEvent({
        runDir: fixture.runDir,
        kind: 'duplicate-work',
        data: { ticket: fixture.ticketId, verdict: 'unverifiable' },
        now: new Date().toISOString(),
      });
      return { exitCode: 0, result: { ticket: fixture.ticketId, verdict: 'clean' } };
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /duplicate|receipt|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses fresh duplicate evidence when the clean receipt belongs to another run', async () => {
    const fixture = await newWorkFixture();
    await mkdir(fixture.otherRunDir, { recursive: true });
    fixture.runtime.runDuplicateCheck = () => {
      fixture.journal.recordEvent({
        runDir: fixture.otherRunDir,
        kind: 'duplicate-work',
        data: { ticket: fixture.ticketId, verdict: 'clean' },
        now: new Date().toISOString(),
      });
      return { exitCode: 0, result: { ticket: fixture.ticketId, verdict: 'clean' } };
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /duplicate|receipt|run|evidence|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when native spent rounds exhaust the authorized total', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 2;
      },
    });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|spent|exhaust|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when declared historical minimum exceeds the native count', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (
          (request.budget as Record<string, unknown>).branches as Record<string, unknown>[]
        )[0]!.minimumSpent = 3;
      },
    });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|history|minimum|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when its current branch differs from the physical attempt', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).currentBranch = 'fix/another-recovery';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|branch|binding|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when the authorized branch set omits the current attempt', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).branches = [];
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|branch|coverage|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when its authorized round cap is not whole', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 2.5;
      },
    });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|integer|cap|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget with duplicate branch accounting', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        const budget = request.budget as Record<string, unknown>;
        const branches = budget.branches as Record<string, unknown>[];
        budget.maxTotal = 10;
        budget.branches = [branches[0], branches[0]];
      },
    });
    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|branch|duplicate|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when native historical branches push the total over the owner cap', async () => {
    const earlier = 'fix/rp598-earlier';
    const fixture = await newWorkFixture({
      historicalBudgetRounds: [{ branch: earlier, rounds: 3 }],
      mutateRequest: (request) => {
        ((request.budget as Record<string, unknown>).branches as Record<string, unknown>[]).push({
          branch: earlier,
          minimumSpent: 3,
        });
      },
    });
    expect(
      fixture.rounds.gateRoundsFor({ branch: earlier, projectRoot: fixture.projectRoot }),
    ).toBe(3);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|cumul|exhaust|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget with an unresolved native reservation', async () => {
    const fixture = await newWorkFixture({
      pendingBudgetReservation: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 10;
      },
    });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|reservation|pending|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget when an immutable historical fanout has no native consumption receipt', async () => {
    const fixture = await newWorkFixture({ omitHistoricalBudgetRecord: true });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(1);
    expect(
      fixture.rounds.gateRoundEvidenceRecorded({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        evidenceIdentity: JSON.stringify([fixture.sourceRunDir, fixture.sourceFanout.seq]),
      }),
    ).toBe(false);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|evidence|unreconciled|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses cumulative budget with a negative historical round minimum', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (
          (request.budget as Record<string, unknown>).branches as Record<string, unknown>[]
        )[0]!.minimumSpent = -1;
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|minimum|history|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses future native reservation when the cumulative recovery budget is spent', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    const before = await readFile(fixture.counterPath);
    const result = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 4,
      reservation: {
        branch: fixture.branch,
        head: fixture.budgetPolicy!.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(result.reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('allows future native reservation below the committed cumulative recovery cap', async () => {
    const fixture = await newWorkFixture({ committedBudgetPolicy: true });
    const token = randomUUID();
    const result = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 4,
      reservation: {
        branch: fixture.branch,
        head: fixture.budgetPolicy!.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token,
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(result.reserved).toBe(true);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(2);
    expect(
      fixture.rounds.gateRoundReservationFor({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        token,
      }),
    ).toMatchObject({ runDir: fixture.runDir, head: fixture.budgetPolicy!.transportCommit });
  });

  it('allows an under-cap future reservation from a committed receipt with a valid earlier prefix and current tail', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      priorCommittedBudgetPolicy: true,
    });
    const receipt = await readFile(
      path.join(fixture.projectRoot, '.rig', 'recoveries', fixture.ticketId + '.jsonl'),
    );
    const rows = receipt
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      verdict: 'RECOVERY_STAGED',
      attempt: { id: 'rp598-prior-budget-policy' },
    });
    expect(rows[1]).toMatchObject({
      verdict: 'RECOVERY_STAGED',
      attempt: { id: fixture.runId },
    });
    const parent = git(fixture.projectRoot, [
      'rev-parse',
      `${fixture.budgetPolicy!.transportCommit}^`,
    ]);
    expect(
      git(fixture.projectRoot, ['show', `${parent}:.rig/recoveries/${fixture.ticketId}.jsonl`]) +
        '\n',
    ).toBe(receipt.subarray(0, Buffer.byteLength(`${JSON.stringify(rows[0])}\n`)).toString('utf8'));
    expect(rows[1].attempt.sourceHead).toBe(parent);
    expect(
      fixture.journal
        .readRun({ runDir: fixture.runDir })
        .events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          attemptId: fixture.runId,
          receiptSha256: fixture.budgetPolicy!.receiptSha256,
          transportCommit: fixture.budgetPolicy!.transportCommit,
        }),
      }),
    ]);
    expect(fixture.reserveNativeBudget().reserved).toBe(true);
  });

  it('refuses future native reservation when the last recovery slot is held', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    expect(fixture.reserveNativeBudget().reserved).toBe(true);
    await mkdir(fixture.otherRunDir, { recursive: true });
    const before = await readFile(fixture.counterPath);
    expect(fixture.reserveNativeBudget(fixture.otherRunDir).reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('consumes one future native fanout once and preserves the recovery cap', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    const reservation = fixture.reserveNativeBudget();
    expect(reservation.reserved).toBe(true);
    const fanout = fixture.journal.recordDecision({
      runDir: fixture.runDir,
      gate: 'reviewer-fan-out',
      verdict: 'launched',
      headSha: reservation.reservation.head,
      reviewers: ['check-premises'],
      why: 'gate-round reservation: ' + reservation.reservation.token,
      now: new Date().toISOString(),
    });
    const binding = {
      branch: fixture.branch,
      projectRoot: fixture.projectRoot,
      token: reservation.reservation.token,
      evidenceIdentities: [JSON.stringify([fixture.runDir, fanout.seq])],
    };
    expect(fixture.rounds.consumeReservedEvidenceGateRound(binding).rounds).toBe(3);
    expect(
      fixture.rounds.gateRoundEvidenceRecorded({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        evidenceIdentity: JSON.stringify([fixture.runDir, fanout.seq]),
      }),
    ).toBe(true);
    const afterFirstConsumption = await readFile(fixture.counterPath);
    expect(fixture.rounds.consumeReservedEvidenceGateRound(binding).recorded).toBe(0);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(afterFirstConsumption);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(3);
    expect(fixture.reserveNativeBudget().reserved).toBe(false);
  });

  it('refuses future native reservation when historical branches exhaust the committed cap', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      historicalBudgetRounds: [{ branch: 'fix/rp598-earlier', rounds: 1 }],
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).branches = [
          { branch: 'fix/rp598-recovery', minimumSpent: 1 },
          { branch: 'fix/rp598-earlier', minimumSpent: 1 },
        ];
      },
    });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    const before = await readFile(fixture.counterPath);
    const result = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 4,
      reservation: {
        branch: fixture.branch,
        head: fixture.budgetPolicy!.transportCommit,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(result.reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses cumulative budget exhaustion with an inherited missing branch name', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        const budget = request.budget as Record<string, unknown>;
        budget.maxTotal = 2;
        budget.branches = [
          { branch: 'fix/rp598-recovery', minimumSpent: 1 },
          { branch: 'constructor', minimumSpent: 0 },
        ];
      },
    });
    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /budget|spent|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses future native reservation budget reset through a different run', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    await mkdir(fixture.otherRunDir, { recursive: true });
    const before = await readFile(fixture.counterPath);
    const result = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 4,
      reservation: {
        branch: fixture.branch,
        head: fixture.budgetPolicy!.transportCommit,
        runDir: fixture.otherRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });
    expect(result.reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses future native reservation through the queue entrypoint at the recovery cap', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    const before = await readFile(fixture.counterPath);
    const result = fixture.reserveFromQueue();
    expect(result.status, result.stderr || String(result.error)).toBe(2);
    expect(result.stderr).toMatch(/recovery|cumulative/i);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses future native reservation after a later corrective commit leaves the committed recovery receipt unchanged', async () => {
    const fixture = await newWorkFixture({
      committedBudgetPolicy: true,
      mutateRequest: (request) => {
        (request.budget as Record<string, unknown>).maxTotal = 3;
      },
    });
    fixture.rounds.recordGateRound({ branch: fixture.branch, projectRoot: fixture.projectRoot });
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(3);
    const receiptPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      fixture.ticketId + '.jsonl',
    );
    const receiptBefore = await readFile(receiptPath);
    await writeFile(path.join(fixture.projectRoot, 'seed.txt'), 'corrective source change\n');
    git(fixture.projectRoot, ['add', 'seed.txt']);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'synthetic corrective source change',
    ]);
    const correctiveHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    git(fixture.projectRoot, ['push', '-q', 'origin', fixture.branch]);
    expect(correctiveHead).not.toBe(fixture.budgetPolicy!.transportCommit);
    await expect(readFile(receiptPath)).resolves.toEqual(receiptBefore);
    const counterBefore = await readFile(fixture.counterPath);

    const result = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: fixture.branch,
      max: 4,
      reservation: {
        branch: fixture.branch,
        head: correctiveHead,
        runDir: fixture.runDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(result.reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(counterBefore);
  });

  it('allows an ordinary native reservation on another branch after an archived recovery receipt', async () => {
    const fixture = await newWorkFixture({ committedBudgetPolicy: true });
    const receiptPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      fixture.ticketId + '.jsonl',
    );
    fixture.journal.endRun({
      runDir: fixture.runDir,
      stop: 'HOLD',
      now: new Date().toISOString(),
    });
    expect(fixture.journal.readRun({ runDir: fixture.runDir }).ended).toBe(true);
    const [receiptBefore, eventsBefore, decisionsBefore] = await Promise.all([
      readFile(receiptPath),
      readFile(path.join(fixture.runDir, 'events.jsonl')),
      readFile(path.join(fixture.runDir, 'decisions.jsonl')),
    ]);
    const recoveryRoundsBefore = fixture.rounds.gateRoundsFor({
      branch: fixture.branch,
      projectRoot: fixture.projectRoot,
    });
    const ordinaryBranch = 'fix/rp597-ordinary';
    const ordinaryRunDir = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'rp597-ordinary-work-1',
    );
    git(fixture.projectRoot, ['checkout', '-q', '-b', ordinaryBranch]);
    await writeFile(path.join(fixture.projectRoot, 'ordinary.txt'), 'ordinary work\n');
    git(fixture.projectRoot, ['add', 'ordinary.txt']);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'synthetic ordinary branch work',
    ]);
    const ordinaryHead = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    git(fixture.projectRoot, ['push', '-q', '-u', 'origin', ordinaryBranch]);
    await mkdir(ordinaryRunDir, { recursive: true });
    fixture.journal.recordEvent({
      runDir: ordinaryRunDir,
      kind: 'dispatch-start',
      data: { schema: 1, agentType: 'default', agentRef: 'ordinary-fixture' },
      now: new Date().toISOString(),
    });

    const result = fixture.rounds.reserveGateRound({
      projectRoot: fixture.projectRoot,
      branch: ordinaryBranch,
      max: 4,
      reservation: {
        branch: ordinaryBranch,
        head: ordinaryHead,
        runDir: ordinaryRunDir,
        seqFloor: 0,
        token: randomUUID(),
        ticket: null,
        authorizationHead: null,
      },
    });

    expect(result.reserved).toBe(true);
    expect(result).toMatchObject({
      reservation: { branch: ordinaryBranch, head: ordinaryHead, runDir: ordinaryRunDir },
    });
    expect(
      fixture.rounds.gateRoundsFor({ branch: ordinaryBranch, projectRoot: fixture.projectRoot }),
    ).toBe(0);
    expect(
      fixture.rounds.gateRoundsFor({ branch: fixture.branch, projectRoot: fixture.projectRoot }),
    ).toBe(recoveryRoundsBefore);
    await expect(readFile(receiptPath)).resolves.toEqual(receiptBefore);
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      eventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      decisionsBefore,
    );
  });

  it('refuses future native reservation with an edited committed policy receipt', async () => {
    const fixture = await newWorkFixture({ committedBudgetPolicy: true });
    const receiptPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      fixture.ticketId + '.jsonl',
    );
    const row = JSON.parse(await readFile(receiptPath, 'utf8'));
    row.authorization.budget.maxTotal = 99;
    await writeFile(receiptPath, JSON.stringify(row) + String.fromCharCode(10));
    const before = await readFile(fixture.counterPath);
    expect(fixture.reserveNativeBudget().reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses future native reservation with an edited committed policy receipt hidden from git by skip-worktree', async () => {
    const fixture = await newWorkFixture({ committedBudgetPolicy: true });
    const pointer = `.rig/recoveries/${fixture.ticketId}.jsonl`;
    const receiptPath = path.join(fixture.projectRoot, pointer);
    const row = JSON.parse(await readFile(receiptPath, 'utf8'));
    row.authorization.budget.maxTotal = 99;
    git(fixture.projectRoot, ['update-index', '--skip-worktree', pointer]);
    await writeFile(receiptPath, JSON.stringify(row) + String.fromCharCode(10));
    // The bit really hides the edit from git's own comparison.
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).toBe('');
    const before = await readFile(fixture.counterPath);
    const result = fixture.reserveNativeBudget();
    expect(result.reserved).toBe(false);
    expect(result.why).toMatch(/receipt changed or is missing/);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses future native reservation with a missing committed policy receipt', async () => {
    const fixture = await newWorkFixture({ committedBudgetPolicy: true });
    await unlink(path.join(fixture.projectRoot, '.rig', 'recoveries', fixture.ticketId + '.jsonl'));
    const before = await readFile(fixture.counterPath);
    expect(fixture.reserveNativeBudget().reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses future native reservation with ambiguous admitted policy journal', async () => {
    const fixture = await newWorkFixture({ committedBudgetPolicy: true });
    const admitted = fixture.journal.readRun({ runDir: fixture.runDir }).events.at(-1);
    expect(admitted).toMatchObject({ kind: 'recovery-admitted' });
    fixture.journal.recordEvent({
      runDir: fixture.runDir,
      kind: 'recovery-admitted',
      data: admitted.data,
      now: new Date().toISOString(),
    });
    const before = await readFile(fixture.counterPath);
    expect(fixture.reserveNativeBudget().reserved).toBe(false);
    await expect(readFile(fixture.counterPath)).resolves.toEqual(before);
  });

  it('refuses a native user directive whose request hash differs from the exact request', async () => {
    const fixture = await newWorkFixture({
      mutateNativeDirective: (directive) => {
        directive.requestSha256 = '0'.repeat(64);
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /native|directive|request|hash|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a native user directive whose ticket differs from the exact request', async () => {
    const fixture = await newWorkFixture({
      mutateNativeDirective: (directive) => {
        directive.ticket = 'OTHER-1';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /native|directive|ticket|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request without its required bounds', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        delete request.bounds;
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /request|required|bounds|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request whose source events digest differs from the immutable journal bytes', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.source as Record<string, unknown>).eventsSha256 = '0'.repeat(64);
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /source|digest|history|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request whose source baseline differs from the immutable claim target', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        (request.source as Record<string, unknown>).sourceHead = 'f'.repeat(64);
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /source|claim|baseline|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request whose violation record sequence does not match its hash', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        ((request.violation as Record<string, unknown>).record as Record<string, unknown>).seq = 2;
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /violation|record|hash|hold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a violation reference that names the events stream for a decisions HOLD', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        ((request.violation as Record<string, unknown>).record as Record<string, unknown>).stream =
          'events';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /violation|record|stream|hold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a violation reference whose stream is unsupported', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request) => {
        ((request.violation as Record<string, unknown>).record as Record<string, unknown>).stream =
          'archive';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /violation|record|stream|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report whose bytes change after its native decision', async () => {
    const fixture = await newWorkFixture();
    const reportPath = (fixture.input.scopeReview as { reportPath: string }).reportPath;
    await writeFile(reportPath, `${await readFile(reportPath, 'utf8')}\nchanged after decision\n`);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|hash|review|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report whose final JSON verdict is malformed', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        report.verdict = { malformed: true };
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|verdict|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report whose valid verdict is UNVERIFIABLE', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        report.verdict = 'UNVERIFIABLE';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|verdict|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report with a nonempty blocker list', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        report.blockers = [{ rule: 'fixture-blocker' }];
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|blocker|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report whose head is stale', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        report.headSha = 'f'.repeat(40);
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|head|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report with the wrong recovery request evidence hash', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        (report.evidence as string[])[0] = `recovery-request-sha256:${'0'.repeat(64)}`;
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|request|hash|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report with the wrong native directive record evidence hash', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        (report.evidence as string[])[1] = `native-directive-record-sha256:${'0'.repeat(64)}`;
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|directive|hash|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report that retains clear evidence but adds a mechanism security HOLD', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        (report.evidence as string[]).push('mechanism-security:HOLD');
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|mechanism|hold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report that retains clear evidence but adds a corrective scope security HOLD', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        (report.evidence as string[]).push('corrective-scope-security:HOLD');
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|corrective|hold|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope report missing historical integration hold preservation evidence', async () => {
    const fixture = await newWorkFixture({
      mutateReport: (report) => {
        report.evidence = (report.evidence as string[]).filter(
          (evidence) => evidence !== 'historical-integration-holds:preserve',
        );
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /scope|report|integration|preserve|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native decision whose gate differs from the report gate', async () => {
    const fixture = await newWorkFixture({
      mutateReview: (review) => {
        review.gate = 'code-reviewer';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|review|gate|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native decision whose verdict is UNVERIFIABLE', async () => {
    const fixture = await newWorkFixture({
      mutateReview: (review) => {
        review.verdict = 'UNVERIFIABLE';
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|review|verdict|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native decision whose head is stale', async () => {
    const fixture = await newWorkFixture({
      mutateReview: (review) => {
        review.headSha = 'f'.repeat(40);
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|review|head|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native decision whose why request hash differs from the report', async () => {
    const fixture = await newWorkFixture({
      mutateReview: (review) => {
        review.why = JSON.stringify({
          ...JSON.parse(review.why as string),
          requestSha256: '0'.repeat(64),
        });
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|review|request|hash|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold scope review whose input agent reference differs from native provenance', async () => {
    const fixture = await newWorkFixture();
    (fixture.input.scopeReview as Record<string, unknown>).agentRef = 'other-cold-agent';

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|review|agent|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native review with no matching dispatch start', async () => {
    const fixture = await newWorkFixture({ omitDispatchStart: true });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|dispatch|start|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native review with no matching dispatch end', async () => {
    const fixture = await newWorkFixture({ omitDispatchEnd: true });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|dispatch|end|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native fanout whose reservation token differs from the consumed review token', async () => {
    const fixture = await newWorkFixture({ fanoutReservationToken: randomUUID() });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|fanout|reservation|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native review whose real reservation remains pending and unconsumed', async () => {
    const fixture = await newWorkFixture({ skipConsume: true });
    expect(
      fixture.rounds.completedGateRoundReservationFor({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        token: fixture.reservationId,
      }),
    ).toBeNull();

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|reservation|pending|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a cold native review whose completed reservation belongs to another existing native run', async () => {
    const fixture = await newWorkFixture({ consumeReservationForOtherRun: true });
    expect(fixture.otherRunDir).not.toBe(fixture.runDir);
    expect(
      fixture.rounds.completedGateRoundReservationFor({
        branch: fixture.branch,
        projectRoot: fixture.projectRoot,
        token: fixture.reservationId,
      }),
    ).toMatchObject({
      token: fixture.reservationId,
      branch: fixture.branch,
      runDir: fixture.otherRunDir,
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /cold|reservation|run|native|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });

  it('refuses a recovery request whose violation reference names a non-HOLD source record', async () => {
    const fixture = await newWorkFixture({
      mutateRequest: (request, { sourceFanout }) => {
        const record = (request.violation as Record<string, unknown>).record as Record<
          string,
          unknown
        >;
        record.seq = sourceFanout.seq;
        record.sha256 = digest(JSON.stringify(sourceFanout));
      },
    });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /violation|record|hold|prerequisite|unverifiable/i,
    );
    await fixture.assertNoAdmissionEffects();
  });
});

/**
 * RP-553: `admitRecovery`'s own locked sequence (publish the receipt row →
 * record `recovery-receipt-staged` → `git commit` the transport → verify
 * `TRANSPORT_VERIFIED` → record `recovery-admitted` → arm the WORK flag) is
 * five crash points wide, and today a crash at any one of them leaves the
 * attempt stuck forever: the very partial state the crash left behind is
 * what makes the pre-lock workspace check (`HEAD === sourceHead` and a clean
 * `git status --porcelain`) refuse every subsequent call with "current
 * recovery context does not match native workspace." The required fix is an
 * idempotent resume — re-invoking `admitRecovery` with the identical input
 * completes the SAME admission instead of refusing or duplicating it.
 *
 * Each interruption below is produced without a new production seam: a
 * counting wrapper around `runtime.now`/`runtime.flags.arm` (both already
 * caller-supplied), or a real fixture-repo `core.hooksPath` pre-commit hook
 * that exits 1. Every "resumes after …" test first asserts the interrupted
 * call actually stopped at the intended point — proving the interruption
 * really landed where this header claims — before resuming.
 */
describe('recovery admission: idempotent resume after an interrupted admission (RP-553)', () => {
  const recoveryPathFor = (fixture: { projectRoot: string; ticketId: string }) =>
    path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticketId}.jsonl`);

  const committedReceiptSha256 = (projectRoot: string, ticketId: string) =>
    digest(
      execFileSync('git', ['-C', projectRoot, 'show', `HEAD:.rig/recoveries/${ticketId}.jsonl`], {
        env: withoutGitLocation(),
      }),
    );

  /** Asserts the one-commit-above-sourceHead, matching-bytes transport shape independently of admission's own computation. */
  const assertSingleVerifiedTransport = (
    fixture: { projectRoot: string; ticketId: string; sourceHead: string },
    result: WorkResult,
  ) => {
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(result.transportCommit);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD^'])).toBe(fixture.sourceHead);
    expect(git(fixture.projectRoot, ['rev-list', '--count', `${fixture.sourceHead}..HEAD`])).toBe(
      '1',
    );
    expect(committedReceiptSha256(fixture.projectRoot, fixture.ticketId)).toBe(
      result.receiptSha256,
    );
  };

  const installFailingPreCommitHook = async (projectRoot: string) => {
    const hooksDir = await mkdtemp(path.join(tmpdir(), 'recovery-resume-hooks-'));
    await writeFile(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    git(projectRoot, ['config', 'core.hooksPath', hooksDir]);
    return hooksDir;
  };

  const removeFailingPreCommitHook = async (projectRoot: string, hooksDir: string) => {
    git(projectRoot, ['config', '--unset', 'core.hooksPath']);
    await removeFixture(hooksDir);
  };

  it('[P1] resumes after runtime.now throws on its first call inside the lock, before the receipt-staged event is recorded', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const originalNow = fixture.runtime.now;
    let nowCalls = 0;
    fixture.runtime.now = () => {
      nowCalls += 1;
      if (nowCalls === 1) {
        throw new Error('synthetic P1 interruption: runtime.now failed before the staged event');
      }
      return originalNow();
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /synthetic P1 interruption/,
    );

    // Proves the interruption landed exactly where intended: the receipt
    // reached disk (publishItemRecordSnapshot already ran), but recordEvent
    // for recovery-receipt-staged was never invoked -- runtime.now() is
    // evaluated while building that call's own argument object, so the throw
    // pre-empts the call itself.
    const partialRows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(partialRows).toHaveLength(1);
    const partialRun = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      partialRun.events.filter(
        (event: { kind: string }) => event.kind === 'recovery-receipt-staged',
      ),
    ).toHaveLength(0);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(fixture.sourceHead);
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).not.toBe('');

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);

    expect(result).toMatchObject({ status: 'WORK_ADMITTED', attemptId: fixture.runId });
    const rows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(rows).toHaveLength(1);
    const run = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(1);
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(1);
    assertSingleVerifiedTransport(fixture, result);
    expect(fixture.getArmed()).toMatchObject({
      ticket: fixture.ticketId,
      receiptSha256: result.receiptSha256,
      transportCommit: result.transportCommit,
    });
  });

  it('[P2] resumes after a fixture-repo pre-commit hook rejects the transport commit, leaving the receipt staged but uncommitted', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const hooksDir = await installFailingPreCommitHook(fixture.projectRoot);

    await expect(
      fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
    ).rejects.toThrow();

    // Proves the interruption landed exactly where intended: the receipt was
    // published AND staged (recordEvent ran before the commit attempt), `git
    // add` ran, but `git commit` itself failed on the hook -- so HEAD never
    // moved and the worktree is still dirty.
    const partialRows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(partialRows).toHaveLength(1);
    const partialRun = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      partialRun.events.filter(
        (event: { kind: string }) => event.kind === 'recovery-receipt-staged',
      ),
    ).toHaveLength(1);
    expect(
      partialRun.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(0);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(fixture.sourceHead);
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).not.toBe('');

    await removeFailingPreCommitHook(fixture.projectRoot, hooksDir);

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);

    expect(result).toMatchObject({ status: 'WORK_ADMITTED', attemptId: fixture.runId });
    const rows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(rows).toHaveLength(1);
    const run = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(1);
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(1);
    assertSingleVerifiedTransport(fixture, result);
    expect(fixture.getArmed()).toMatchObject({
      ticket: fixture.ticketId,
      receiptSha256: result.receiptSha256,
      transportCommit: result.transportCommit,
    });
  });

  it('[P3] resumes after runtime.now throws on the admitted-event call, after the transport is already committed and verified', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const originalNow = fixture.runtime.now;
    let nowCalls = 0;
    fixture.runtime.now = () => {
      nowCalls += 1;
      if (nowCalls === 2) {
        throw new Error('synthetic P3 interruption: runtime.now failed before the admitted event');
      }
      return originalNow();
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /synthetic P3 interruption/,
    );

    // Proves the interruption landed exactly where intended: committed and
    // transport-verified (one commit above sourceHead, worktree clean), but
    // recordEvent for recovery-admitted was never invoked.
    const partialRows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(partialRows).toHaveLength(1);
    const partialRun = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      partialRun.events.filter(
        (event: { kind: string }) => event.kind === 'recovery-receipt-staged',
      ),
    ).toHaveLength(1);
    expect(
      partialRun.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(0);
    expect(git(fixture.projectRoot, ['rev-list', '--count', `${fixture.sourceHead}..HEAD`])).toBe(
      '1',
    );
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).toBe('');

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);

    expect(result).toMatchObject({ status: 'WORK_ADMITTED', attemptId: fixture.runId });
    const rows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(rows).toHaveLength(1);
    const run = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(1);
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(1);
    assertSingleVerifiedTransport(fixture, result);
    expect(fixture.getArmed()).toMatchObject({
      ticket: fixture.ticketId,
      receiptSha256: result.receiptSha256,
      transportCommit: result.transportCommit,
    });
  });

  it('[R5-resume-leftover-temp] resumes an interrupted admission whose registration left only a temp file', async () => {
    // RP-553 (R5): registration writes a temp file and links it into place, so
    // a crash during registration leaves the temp file and no registry entry.
    // After a P3-style interruption this removes the registry entry and plants
    // such a leftover temp file (whole and cut short), then resumes with the
    // IDENTICAL request. A damaged registry entry itself is refused instead:
    // [R5-damaged-registry].
    const runCase = async (leftover: 'whole' | 'half') => {
      const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
      const originalNow = fixture.runtime.now;
      let nowCalls = 0;
      fixture.runtime.now = () => {
        nowCalls += 1;
        if (nowCalls === 2) {
          throw new Error(
            'synthetic P3 interruption: runtime.now failed before the admitted event',
          );
        }
        return originalNow();
      };

      await expect(
        fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
      ).rejects.toThrow(/synthetic P3 interruption/);

      // sourceIdentitySha256 re-derived independently, by the same formula
      // admitRecovery's own candidate uses -- see [R3-one-use].
      const sourceIdentitySha256 = createHash('sha256')
        .update(fixture.claimBytes)
        .update('\0')
        .update(String((fixture.request.source as Record<string, unknown>).runId))
        .update('\0')
        .update(String((fixture.request.source as Record<string, unknown>).stopSeq))
        .update('\0')
        .update(String((fixture.request.source as Record<string, unknown>).headSha))
        .digest('hex');
      const commonGitDir = git(fixture.projectRoot, [
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      ]);
      const registryPath = path.join(
        commonGitDir,
        'rig-recoveries',
        `${fixture.ticketId}.${sourceIdentitySha256}.json`,
      );
      const fullBytes = await readFile(registryPath);
      expect(fullBytes.byteLength).toBeGreaterThan(0);
      await unlink(registryPath);
      const leftoverBytes =
        leftover === 'whole'
          ? fullBytes
          : fullBytes.subarray(0, Math.floor(fullBytes.byteLength / 2));
      await writeFile(`${registryPath}.4242.1.tmp`, leftoverBytes);

      let result: WorkResult | null = null;
      let error: unknown = null;
      try {
        result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
      } catch (caught) {
        error = caught;
      }
      const finalBytes = await readFile(registryPath).catch(() => null);
      return { leftover, result, error, fullBytes, finalBytes };
    };

    const whole = await runCase('whole');
    const half = await runCase('half');

    for (const outcome of [whole, half]) {
      expect.soft(outcome.error, `${outcome.leftover}: ${String(outcome.error)}`).toBeNull();
      expect.soft(outcome.result, outcome.leftover).toMatchObject({ status: 'WORK_ADMITTED' });
      expect.soft(outcome.finalBytes, outcome.leftover).toEqual(outcome.fullBytes);
    }
  });

  it('[P4] resumes after runtime.flags.arm throws once, after the admitted event is already recorded', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const originalArm = fixture.runtime.flags.arm;
    let armCalls = 0;
    fixture.runtime.flags.arm = (binding: unknown) => {
      armCalls += 1;
      if (armCalls === 1) {
        throw new Error('synthetic P4 interruption: runtime.flags.arm failed');
      }
      return originalArm(binding);
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /synthetic P4 interruption/,
    );

    // Proves the interruption landed exactly where intended: the admitted
    // event is recorded, but the flag was never armed.
    const partialRun = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      partialRun.events.filter(
        (event: { kind: string }) => event.kind === 'recovery-receipt-staged',
      ),
    ).toHaveLength(1);
    expect(
      partialRun.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(1);
    expect(fixture.getArmed()).toBeNull();
    expect(git(fixture.projectRoot, ['rev-list', '--count', `${fixture.sourceHead}..HEAD`])).toBe(
      '1',
    );

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);

    expect(result).toMatchObject({ status: 'WORK_ADMITTED', attemptId: fixture.runId });
    const rows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(rows).toHaveLength(1);
    const run = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(1);
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(1);
    assertSingleVerifiedTransport(fixture, result);
    expect(fixture.getArmed()).toMatchObject({
      ticket: fixture.ticketId,
      receiptSha256: result.receiptSha256,
      transportCommit: result.transportCommit,
    });
  });

  it('[B1] refuses to resume over a working receipt that drops a prior committed row', async () => {
    // RP-553 (B): attempt.sourceHead already carries one earlier committed
    // recovery row (`priorReceiptRow`), matching a real second recovery
    // attempt on this ticket. A P1-style interruption writes that prior row
    // plus this attempt's own candidate (two rows) before failing. Resuming
    // after the working copy is tampered to drop the prior row must refuse,
    // not silently truncate the committed history on resume.
    const fixture = await newWorkFixture({
      prelaunchScopeReview: 'before-dispatch',
      priorReceiptRow: true,
    });
    const recoveryPath = path.join(
      fixture.projectRoot,
      '.rig',
      'recoveries',
      `${fixture.ticketId}.jsonl`,
    );
    const originalNow = fixture.runtime.now;
    let nowCalls = 0;
    fixture.runtime.now = () => {
      nowCalls += 1;
      if (nowCalls === 1) {
        throw new Error('synthetic P1 interruption: runtime.now failed before the staged event');
      }
      return originalNow();
    };

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /synthetic P1 interruption/,
    );

    // Proves the interruption landed with the prior row intact: the working
    // copy now holds the prior committed row AND this attempt's own new
    // candidate (two rows), and nothing was committed yet.
    const partialRows = (await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n');
    expect(partialRows).toHaveLength(2);
    expect(Buffer.from(`${partialRows[0]}\n`, 'utf8')).toEqual(fixture.priorReceiptBytes);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(fixture.sourceHead);
    expect(git(fixture.projectRoot, ['status', '--porcelain'])).not.toBe('');

    // Tamper: drop the prior row from the working copy. The file still
    // "ends with" this attempt's own candidate line, which is all today's
    // resume guard checks.
    await writeFile(recoveryPath, `${partialRows[1]}\n`);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /interrupted recovery receipt does not match this request/,
    );
    // Nothing was committed over the committed history, and the tampered
    // working copy is left as found rather than repaired.
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(fixture.sourceHead);
    expect(
      git(fixture.projectRoot, ['show', `HEAD:.rig/recoveries/${fixture.ticketId}.jsonl`]) + '\n',
    ).toBe(fixture.priorReceiptBytes!.toString('utf8'));
    await expect(readFile(recoveryPath, 'utf8')).resolves.toBe(`${partialRows[1]}\n`);
  });

  it('[R1] refuses a replayed admission after completion and a later disarm, without re-arming', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);

    const firstResult = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(firstResult).toMatchObject({ status: 'WORK_ADMITTED', attemptId: fixture.runId });
    expect(fixture.getArmed()).not.toBeNull();

    // Simulate the flag being disarmed after the fact (an operator, or a
    // later session) -- the fixture's flags stub has no production disarm
    // seam, so this test-local hook reaches the same closure variable
    // `arm`/`verify` already share.
    fixture.disarmFlag();
    expect(fixture.getArmed()).toBeNull();

    const receiptBefore = await readFile(recoveryPath);
    const headBefore = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    const runBefore = fixture.journal.readRun({ runDir: fixture.runDir });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /replay|already|completed|unverifiable/i,
    );

    // Fails closed, not just "stays disarmed by accident": the flag must not
    // be re-armed by the replayed call.
    expect(fixture.getArmed()).toBeNull();
    expect(await readFile(recoveryPath)).toEqual(receiptBefore);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    const runAfter = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(runAfter.events).toEqual(runBefore.events);
    expect(runAfter.decisions).toEqual(runBefore.decisions);
  });

  it('[R2] refuses a replayed admission after completion while the flag is still armed', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);

    const firstResult = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);
    expect(firstResult).toMatchObject({ status: 'WORK_ADMITTED', attemptId: fixture.runId });
    const armedBefore = fixture.getArmed();
    expect(armedBefore).not.toBeNull();

    const receiptBefore = await readFile(recoveryPath);
    const headBefore = git(fixture.projectRoot, ['rev-parse', 'HEAD']);
    const runBefore = fixture.journal.readRun({ runDir: fixture.runDir });

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /replay|already|completed|unverifiable/i,
    );

    // Still armed with the SAME binding -- a refused replay must not touch
    // the flag at all, armed or not.
    expect(fixture.getArmed()).toBe(armedBefore);
    expect(await readFile(recoveryPath)).toEqual(receiptBefore);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    const runAfter = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(runAfter.events).toEqual(runBefore.events);
    expect(runAfter.decisions).toEqual(runBefore.decisions);
  });

  it('[N1] negative control: an unrelated dirty file alongside a P2-style interrupted receipt still refuses resume, and the receipt stays at one row', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const hooksDir = await installFailingPreCommitHook(fixture.projectRoot);
    await expect(
      fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
    ).rejects.toThrow();
    const partialBytes = await readFile(recoveryPath);
    await removeFailingPreCommitHook(fixture.projectRoot, hooksDir);

    // Unrelated dirt, never part of this admission.
    await writeFile(path.join(fixture.projectRoot, 'unrelated.txt'), 'unrelated\n');

    await expect(
      fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
    ).rejects.toThrow();

    expect(await readFile(recoveryPath)).toEqual(partialBytes);
    const run = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(1);
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(0);
  });

  it('[N2] negative control: an unrelated commit on top of a P3-style interrupted transport commit still refuses resume', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const originalNow = fixture.runtime.now;
    let nowCalls = 0;
    fixture.runtime.now = () => {
      nowCalls += 1;
      if (nowCalls === 2) {
        throw new Error('synthetic P3 interruption: runtime.now failed before the admitted event');
      }
      return originalNow();
    };
    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /synthetic P3 interruption/,
    );
    const transportCommit = git(fixture.projectRoot, ['rev-parse', 'HEAD']);

    // An unrelated commit, never part of this admission, lands above the transport commit.
    await writeFile(path.join(fixture.projectRoot, 'unrelated.txt'), 'unrelated\n');
    git(fixture.projectRoot, ['add', 'unrelated.txt']);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'unrelated commit',
    ]);
    expect(git(fixture.projectRoot, ['rev-parse', 'HEAD'])).not.toBe(transportCommit);

    await expect(
      fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
    ).rejects.toThrow();

    expect((await readFile(recoveryPath)).toString('utf8').trimEnd().split('\n')).toHaveLength(1);
    const run = fixture.journal.readRun({ runDir: fixture.runDir });
    expect(
      run.events.filter((event: { kind: string }) => event.kind === 'recovery-admitted'),
    ).toHaveLength(0);
  });

  it('[N3] negative control: resuming a P1-style interrupted receipt whose bytes were tampered, with the ORIGINAL identical request, still refuses on the resume guard itself, and leaves the tampered bytes unchanged', async () => {
    // The previous form of this negative control mutated `request.budget`,
    // which changes `requestSha256` and gets refused earlier, at the native
    // directive check (`native directive is unverifiable.`) -- it never
    // reached the resume guard it claimed to exercise. This form keeps the
    // request byte-for-byte identical across both calls and instead
    // tampers the partial receipt's own bytes, so only the resume guard's
    // own comparison (`local.text.endsWith(candidateLine)`) can refuse it.
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const recoveryPath = recoveryPathFor(fixture);
    const originalNow = fixture.runtime.now;
    let nowCalls = 0;
    fixture.runtime.now = () => {
      nowCalls += 1;
      if (nowCalls === 1) {
        throw new Error('synthetic P1 interruption: runtime.now failed before the staged event');
      }
      return originalNow();
    };
    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /synthetic P1 interruption/,
    );
    const partialBytes = await readFile(recoveryPath);
    const partialRow = JSON.parse(partialBytes.toString('utf8').trimEnd()) as Record<
      string,
      unknown
    >;
    expect(partialBytes.toString('utf8').trimEnd().split('\n')).toHaveLength(1);
    expect(
      fixture.journal
        .readRun({ runDir: fixture.runDir })
        .events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(0);

    // Tamper the candidate row's own bytes on disk -- not the request.
    const tampered = {
      ...partialRow,
      immutableClaimSha256: 'f'.repeat(64),
    };
    const tamperedBytes = Buffer.from(`${JSON.stringify(tampered)}\n`, 'utf8');
    await writeFile(recoveryPath, tamperedBytes);

    await expect(fixture.admission.admitRecovery!(fixture.input, fixture.runtime)).rejects.toThrow(
      /interrupted recovery receipt does not match this request/,
    );

    expect(await readFile(recoveryPath)).toEqual(tamperedBytes);
    expect(
      fixture.journal
        .readRun({ runDir: fixture.runDir })
        .events.filter((event: { kind: string }) => event.kind === 'recovery-receipt-staged'),
    ).toHaveLength(0);
  });
});

/**
 * RP-598 (synthetic, non-production): a pilot of the SMB-58 pattern -- a
 * successful claim whose original attempt stopped with a reviewer HOLD that
 * named a missed pre-claim check (`missed-preclaim-duplicate-work`). These
 * tests characterise `admitRecovery` against the default `newWorkFixture`
 * shape, which already builds exactly that: a successful claim (BASELINE_CREATED),
 * a source run decision trail carrying the claim/selection and the HOLD, and
 * a terminal stop. Every expectation below is read from bytes/hashes captured
 * independently of `admitRecovery`/`inspectRecoverySource` (raw file reads,
 * `git`, and parsing the fixture's own pre-call JSONL rows) -- never from
 * calling the mechanism under test to compute its own expected answer.
 */
describe('recovery admission: synthetic SMB-58 pilot (RP-598, non-production)', () => {
  it('pilot: synthetic SMB-58 pattern — a successful claim whose pre-claim duplicate check was missed is admitted for WORK only, with history immutable and integration still recorded as HOLD', async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });
    const sourceRunId = path.basename(fixture.sourceRunDir);

    // Independent oracle: parse the fixture's own pre-call JSONL bytes
    // directly, never through run-journal or recovery-admission.
    const sourceDecisionRows = fixture.sourceDecisions
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const sourceEventRows = fixture.sourceEvents
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(
      sourceDecisionRows.some(
        (decision) =>
          decision.gate === 'item-selection' && decision.verdict === `taken ${fixture.ticketId}`,
      ),
    ).toBe(true);
    const holdDecision = sourceDecisionRows.find(
      (decision) => decision.gate === 'code-reviewer' && decision.verdict === 'HOLD',
    );
    expect(holdDecision).toBeTruthy();
    expect(
      (holdDecision.blockers as { rule: string }[]).some(
        (blocker) => blocker.rule === 'missed-preclaim-duplicate-work',
      ),
    ).toBe(true);
    const terminalStop = sourceEventRows.find((event) => event.kind === 'run-end');
    expect(terminalStop).toBeTruthy();

    const runEventsBeforeBytes = await readFile(path.join(fixture.runDir, 'events.jsonl'));
    const runEventsBeforeRows = runEventsBeforeBytes
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(runEventsBeforeRows.some((event) => event.kind === 'duplicate-work')).toBe(false);

    const result = await fixture.admission.admitRecovery!(fixture.input, fixture.runtime);

    expect(result).toMatchObject({
      status: 'WORK_ADMITTED',
      capability: 'work-only',
      integration: 'HOLD',
    });

    // History immutable: the claim file and the source run's own two journal
    // files are byte-for-byte what they were before the call.
    expect(await readFile(fixture.claimPath)).toEqual(fixture.claimBytes);
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      fixture.sourceEvents,
    );
    await expect(readFile(path.join(fixture.sourceRunDir, 'decisions.jsonl'))).resolves.toEqual(
      fixture.sourceDecisions,
    );

    // Exactly one receipt row, binding oldStop to the source run's own id and
    // terminal stop seq.
    const receiptBytes = await readFile(
      path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticketId}.jsonl`),
    );
    const receiptRows = receiptBytes.toString('utf8').trimEnd().split('\n');
    expect(receiptRows).toHaveLength(1);
    const row = JSON.parse(receiptRows[0]!);
    expect(row.oldStop.runId).toBe(sourceRunId);
    expect(row.oldStop.stopSeq).toBe(terminalStop.seq);

    // The fresh duplicate check genuinely ran against the NEW run, and
    // nothing was backdated into the stopped run's own history.
    const runEventsAfterBytes = await readFile(path.join(fixture.runDir, 'events.jsonl'));
    const runEventsAfterRows = runEventsAfterBytes
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const duplicateEvents = runEventsAfterRows.filter((event) => event.kind === 'duplicate-work');
    expect(duplicateEvents).toHaveLength(1);
    expect(duplicateEvents[0].data).toMatchObject({ ticket: fixture.ticketId, verdict: 'clean' });
    await expect(readFile(path.join(fixture.sourceRunDir, 'events.jsonl'))).resolves.toEqual(
      fixture.sourceEvents,
    );
  });

  it("pilot: a pre-claim duplicate-work receipt backfilled into the stopped run's history is refused", async () => {
    const fixture = await newWorkFixture({ prelaunchScopeReview: 'before-dispatch' });

    // Forge a clean duplicate-work event directly into the already-ended
    // source run's events.jsonl, bypassing the journal API (which refuses
    // any further record once a run carries its run-end marker) -- the way a
    // backfilled, tampered history would actually reach disk.
    const sourceRun = fixture.journal.readRun({ runDir: fixture.sourceRunDir });
    const nextSeq =
      Math.max(
        0,
        ...sourceRun.events.map((event: { seq: number }) => event.seq),
        ...sourceRun.decisions.map((decision: { seq: number }) => decision.seq),
      ) + 1;
    const forged = {
      seq: nextSeq,
      at: new Date().toISOString(),
      kind: 'duplicate-work',
      data: { ticket: fixture.ticketId, verdict: 'clean' },
    };
    await appendFile(
      path.join(fixture.sourceRunDir, 'events.jsonl'),
      `${JSON.stringify(forged)}\n`,
    );
    const forgedEventsBytes = await readFile(path.join(fixture.sourceRunDir, 'events.jsonl'));

    await expect(
      fixture.admission.admitRecovery!(fixture.input, fixture.runtime),
    ).rejects.toThrow();

    await fixture.assertNoAdmissionEffects({ expectedSourceEvents: forgedEventsBytes });
  });
});
