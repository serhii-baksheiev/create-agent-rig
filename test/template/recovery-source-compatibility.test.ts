// RP-553 compatibility: historical source inspection must understand the
// durable continuation/revalidation forms already written by stopped runs. It
// remains provenance only; no fixture grants fresh WORK or SHIP permission.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(repoRoot, '.claude', 'scripts', 'git-env.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };
const recoveryAdmissionUrl = pathToFileURL(
  path.join(
    repoRoot,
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
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'run-journal.mjs',
  ),
).href;

type ExpectedSource = {
  runId: string;
  stopSeq: number;
  headSha: string;
  claimSha256: string;
  eventsSha256: string;
  decisionsSha256: string;
  headEvidence: {
    stream: 'events' | 'decisions';
    seq: number;
    kind: string;
    role: 'source-observation' | 'decision-anchor';
  };
};

type RecoveryAdmission = {
  inspectRecoverySource?: (input: {
    projectRoot: string;
    ticket: string;
    claimPath: string;
    runDir: string;
    headSeq: number;
    expected: ExpectedSource;
  }) => {
    status: 'SOURCE_VERIFIED';
    source: {
      runId: string;
      stopSeq: number;
      sourceHead: string;
      headSha: string;
      claimSha256: string;
      eventsSha256: string;
      decisionsSha256: string;
      headEvidence: ExpectedSource['headEvidence'];
    };
  };
};

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: withoutGitLocation() }).trim();
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

const newContinuationFixture = async ({
  sourceMode = 'owner-continuation',
  withSelection = false,
  withOlderReviewer = false,
  sourceObservation = 'historical',
  dispatchTicket = null,
  revalidationTicket = null,
  continuationClaimSha256 = null,
  sourcePointer = null,
  conflictingSourceObservation = false,
  chronologicalAdvance = false,
  revalidationPoint = 'BEFORE_PR',
  revalidationResult = 'CHANGED',
  revalidationSource = ['claim:scope'],
}: {
  sourceMode?:
    | 'owner-continuation'
    | 'revalidation-dispatch'
    | 'diagnostics-checkpoint'
    | 'already-dispatched-checkpoint'
    | 'selected-baseline-stopped'
    | 'commit-receipt'
    | 'commit-receipt-unbound'
    | 'unbound-head'
    | 'unknown-head'
    | 'no-source';
  withSelection?: boolean;
  withOlderReviewer?: boolean;
  sourceObservation?: 'historical' | 'newer';
  dispatchTicket?: string | null;
  revalidationTicket?: string | null;
  continuationClaimSha256?: string | null;
  sourcePointer?: string | null;
  conflictingSourceObservation?: boolean;
  chronologicalAdvance?: boolean;
  revalidationPoint?: 'SELECT' | 'BEFORE_PR';
  revalidationResult?: 'BASELINE_CREATED' | 'CHANGED' | 'CURRENT';
  revalidationSource?: string[];
} = {}) => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-source-continuation-'));
  const origin = await mkdtemp(path.join(tmpdir(), 'recovery-source-origin-'));
  const ticket = 'RP-598';
  const runId = '20261127-rp598-bounded-stop';
  const runDir = path.join(projectRoot, '.claude', 'runs', runId);
  const claimPath = path.join(projectRoot, '.rig', 'claims', `${ticket}.json`);
  const branch = 'fix/rp598-recovery';

  await mkdir(path.join(projectRoot, '.rig'), { recursive: true });
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, 'decisions.jsonl'), '');
  await writeFile(path.join(projectRoot, '.gitignore'), '.claude/runs/\n');
  await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
  await writeFile(
    path.join(projectRoot, '.rig', 'revalidation.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      detection: {
        mode: 'pull',
        sources: ['run-state', 'journal'],
        acceptedLatency: '24h',
        push: false,
      },
      pairedFacts: [],
    })}\n`,
  );
  git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
  git(projectRoot, ['add', '.gitignore', '.rig/revalidation.json', 'seed.txt']);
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
  const sourceHead = git(projectRoot, ['rev-parse', 'origin/main']);
  const claim = {
    schemaVersion: 1,
    ticket,
    fingerprints: {
      scope: { algorithm: 'sha256', value: 'a'.repeat(64), targetSha: sourceHead },
      commentary: { algorithm: 'sha256', value: 'b'.repeat(64), count: 0 },
    },
    workflowClaim: { claimedState: 'in-progress' },
  };
  await mkdir(path.dirname(claimPath), { recursive: true });
  await writeFile(claimPath, `${JSON.stringify(claim)}\n`);
  git(projectRoot, ['add', '.rig/claims/RP-598.json']);
  git(projectRoot, [
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'claim',
  ]);
  const historicalHead = git(projectRoot, ['rev-parse', 'HEAD']);
  if (sourceObservation === 'newer') {
    await writeFile(path.join(projectRoot, 'checkpoint.txt'), 'native checkpoint\n');
    git(projectRoot, ['add', 'checkpoint.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'checkpoint',
    ]);
  }
  const observedHead = git(projectRoot, ['rev-parse', 'HEAD']);
  if (chronologicalAdvance) {
    await writeFile(
      path.join(projectRoot, 'later-native-checkpoint.txt'),
      'later native checkpoint\n',
    );
    git(projectRoot, ['add', 'later-native-checkpoint.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'later native checkpoint',
    ]);
  }
  const advancedHead = chronologicalAdvance ? git(projectRoot, ['rev-parse', 'HEAD']) : null;
  const conflictingHead = conflictingSourceObservation ? historicalHead : null;
  const claimBytes = await readFile(claimPath);
  const journal = await import(`${journalUrl}?continuation=${Date.now()}`);
  const at = () => new Date().toISOString();
  journal.recordDecision({
    runDir,
    gate: 'historical-source-checkpoint',
    verdict: 'INCONCLUSIVE',
    blockers: [{ rule: 'historical-source-fixture', note: 'non-head journal completeness only' }],
    now: at(),
  });
  if (withSelection) {
    journal.recordDecision({
      runDir,
      gate: 'item-selection',
      verdict: `taken ${ticket}`,
      now: at(),
    });
  }
  const reviewer = withOlderReviewer
    ? journal.recordDecision({
        runDir,
        gate: 'reviewer-fan-out',
        verdict: 'launched',
        headSha: historicalHead,
        reviewers: ['code-reviewer'],
        now: at(),
      })
    : null;
  if (sourceMode === 'owner-continuation') {
    journal.recordEvent({
      runDir,
      kind: 'owner-authorized-bounded-diagnostic-continuation',
      data: {
        task: ticket,
        oldRun: '20261125-rp598-missed-preclaim',
        claimSha256: continuationClaimSha256 ?? sha256(claimBytes),
        head: historicalHead,
        branch,
      },
      now: at(),
    });
  }
  const revalidation = journal.recordEvent({
    runDir,
    kind: 'revalidation',
    data: {
      schemaVersion: 1,
      ticket: revalidationTicket ?? ticket,
      point: revalidationPoint,
      result: revalidationResult,
      source: revalidationSource,
      sourcePointer: sourcePointer ?? `.rig/claims/${ticket}.json`,
      evidence: { claim: `.rig/claims/${ticket}.json` },
    },
    now: at(),
  });
  let continuation;
  if (sourceMode === 'owner-continuation') {
    continuation = journal.recordEvent({
      runDir,
      kind: 'continuation',
      data: { schemaVersion: 1, ticket, stop: 'HOLD', head: observedHead },
      now: at(),
    });
  } else if (sourceMode === 'revalidation-dispatch') {
    continuation = journal.recordEvent({
      runDir,
      kind: 'native-diagnostic-dispatched',
      data: {
        ticket: dispatchTicket ?? ticket,
        head: observedHead,
        diagnostic: 'bounded-synthetic',
      },
      now: at(),
    });
  } else if (sourceMode === 'diagnostics-checkpoint') {
    continuation = journal.recordEvent({
      runDir,
      kind: 'native-diagnostics-checkpoint-committed',
      data: { head: observedHead, parent: historicalHead },
      now: at(),
    });
  } else if (sourceMode === 'already-dispatched-checkpoint') {
    continuation = journal.recordEvent({
      runDir,
      kind: 'already-dispatched-native-checkpoint-completed',
      data: { head: observedHead },
      now: at(),
    });
  } else if (sourceMode === 'selected-baseline-stopped') {
    journal.recordEvent({
      runDir,
      kind: 'native-diagnostic-dispatched',
      data: { ticket, head: observedHead, diagnostic: 'bounded-synthetic' },
      now: at(),
    });
    journal.recordEvent({
      runDir,
      kind: 'commit-precommit-receipt-captured',
      data: { commit: observedHead, outcome: 'captured' },
      now: at(),
    });
    continuation = journal.recordEvent({
      runDir,
      kind: 'diagnostic-task-stopped-inconclusive',
      data: { ticket, head: observedHead, outcome: 'inconclusive' },
      now: at(),
    });
  } else if (sourceMode === 'commit-receipt' || sourceMode === 'commit-receipt-unbound') {
    if (sourceMode === 'commit-receipt') {
      journal.recordEvent({
        runDir,
        kind: 'native-diagnostic-dispatched',
        data: { ticket, head: observedHead, diagnostic: 'bounded-synthetic' },
        now: at(),
      });
    }
    continuation = journal.recordEvent({
      runDir,
      kind: 'commit-precommit-receipt-captured',
      data: { commit: observedHead, outcome: 'captured' },
      now: at(),
    });
  } else if (sourceMode === 'no-source') {
    continuation = revalidation;
  } else {
    continuation = journal.recordEvent({
      runDir,
      kind:
        sourceMode === 'unbound-head'
          ? 'native-diagnostic-dispatched'
          : 'unrecognised-source-marker',
      data:
        sourceMode === 'unbound-head'
          ? { head: observedHead, diagnostic: 'unbound-synthetic' }
          : { ticket, head: observedHead, diagnostic: 'unknown-kind-synthetic' },
      now: at(),
    });
  }
  if (advancedHead !== null) {
    continuation = journal.recordEvent({
      runDir,
      kind: 'diagnostic-task-stopped-inconclusive',
      data: { ticket, head: advancedHead, outcome: 'inconclusive' },
      now: at(),
    });
  }
  if (conflictingHead !== null) {
    journal.recordEvent({
      runDir,
      kind: 'native-diagnostic-dispatched',
      data: { ticket, head: conflictingHead, diagnostic: 'conflicting-synthetic' },
      now: at(),
    });
  }
  const ended = journal.endRun({ runDir, stop: 'HOLD', now: at() });
  const [eventsBytes, decisionsBytes] = await Promise.all([
    readFile(path.join(runDir, 'events.jsonl')),
    readFile(path.join(runDir, 'decisions.jsonl')),
  ]);
  const expected: ExpectedSource = {
    runId,
    stopSeq: ended.seq,
    headSha: advancedHead ?? observedHead,
    claimSha256: sha256(claimBytes),
    eventsSha256: sha256(eventsBytes),
    decisionsSha256: sha256(decisionsBytes),
    headEvidence: {
      stream: 'events',
      seq: continuation.seq,
      kind: continuation.kind,
      role: 'source-observation',
    },
  };
  return {
    projectRoot,
    ticket,
    runId,
    runDir,
    claimPath,
    sourceHead,
    historicalHead,
    observedHead,
    advancedHead,
    conflictingHead,
    reviewer,
    continuation,
    ended,
    expected,
  };
};

describe('recovery-admission.mjs — stopped historical source compatibility', () => {
  it('derives a claim-bound owner continuation source without inventing a repeated SELECT or reviewer decision', async () => {
    const fixture = await newContinuationFixture({ sourceObservation: 'newer' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?continuation=${Date.now()}`
    )) as RecoveryAdmission;
    const [claimBefore, eventsBefore, decisionsBefore] = await Promise.all([
      readFile(fixture.claimPath),
      readFile(path.join(fixture.runDir, 'events.jsonl')),
      readFile(path.join(fixture.runDir, 'decisions.jsonl')),
    ]);

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toEqual({
      status: 'SOURCE_VERIFIED',
      source: {
        runId: fixture.runId,
        stopSeq: fixture.ended.seq,
        sourceHead: fixture.sourceHead,
        headSha: fixture.observedHead,
        claimSha256: fixture.expected.claimSha256,
        eventsSha256: fixture.expected.eventsSha256,
        decisionsSha256: fixture.expected.decisionsSha256,
        headEvidence: fixture.expected.headEvidence,
      },
    });
    await expect(readFile(fixture.claimPath)).resolves.toEqual(claimBefore);
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(
      eventsBefore,
    );
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      decisionsBefore,
    );
    await expect(
      readFile(path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticket}.jsonl`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('derives a typed claim-pointer revalidation source from its same-ticket native dispatch without a repeated SELECT', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'revalidation-dispatch' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?revalidation-dispatch=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.historicalHead,
        headEvidence: fixture.expected.headEvidence,
      },
    });
  });

  it('derives a no-SELECT CURRENT revalidation identity from its same-ticket native dispatch without treating historical drift as permission', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      revalidationResult: 'CURRENT',
      revalidationSource: [],
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?current-revalidation=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.observedHead,
        headEvidence: fixture.expected.headEvidence,
      },
    });
  });

  it('derives a selected source from its actual same-ticket dispatch when no reviewer decision ever named a head', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      withSelection: true,
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?selection-no-review=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.historicalHead,
        headEvidence: { stream: 'events', role: 'source-observation' },
      },
    });
  });

  it('derives a selected baseline-only stopped diagnostic history without inventing a later BEFORE_PR revalidation or review head', async () => {
    const fixture = await newContinuationFixture({
      withSelection: true,
      sourceMode: 'selected-baseline-stopped',
      revalidationPoint: 'SELECT',
      revalidationResult: 'BASELINE_CREATED',
      revalidationSource: [],
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?selected-baseline=${Date.now()}`
    )) as RecoveryAdmission;
    const before = await Promise.all([
      readFile(fixture.claimPath),
      readFile(path.join(fixture.runDir, 'events.jsonl')),
      readFile(path.join(fixture.runDir, 'decisions.jsonl')),
    ]);

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.observedHead,
        headEvidence: {
          stream: 'events',
          seq: fixture.continuation.seq,
          kind: 'diagnostic-task-stopped-inconclusive',
          role: 'source-observation',
        },
      },
    });
    await expect(readFile(fixture.claimPath)).resolves.toEqual(before[0]);
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(before[1]);
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      before[2],
    );
  });

  it('derives a no-ticket diagnostics checkpoint only through its earlier typed claim-pointer revalidation', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'diagnostics-checkpoint' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?diagnostics-checkpoint=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.observedHead,
        headEvidence: {
          stream: 'events',
          kind: 'native-diagnostics-checkpoint-committed',
          role: 'source-observation',
        },
      },
    });
  });

  it('derives an already-dispatched no-ticket checkpoint only through its earlier typed claim-pointer revalidation', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'already-dispatched-checkpoint' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?already-dispatched-checkpoint=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.observedHead,
        headEvidence: {
          stream: 'events',
          kind: 'already-dispatched-native-checkpoint-completed',
          role: 'source-observation',
        },
      },
    });
  });

  it('derives the newer native source observation instead of an unchanged older reviewer anchor', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      withSelection: true,
      withOlderReviewer: true,
      sourceObservation: 'newer',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?newer-source=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.observedHead,
        headEvidence: fixture.expected.headEvidence,
      },
    });
    expect(fixture.observedHead).not.toBe(fixture.historicalHead);
  });

  it('derives the latest descendant native source observation when two task-bound observations precede the stop', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      chronologicalAdvance: true,
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?chronological-native-advance=${Date.now()}`
    )) as RecoveryAdmission;

    expect(fixture.advancedHead).not.toBe(fixture.observedHead);
    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.advancedHead,
        headEvidence: {
          stream: 'events',
          seq: fixture.continuation.seq,
          kind: 'diagnostic-task-stopped-inconclusive',
          role: 'source-observation',
        },
      },
    });
  });

  it('refuses a caller-selected older reviewer head when a later source observation binds a newer head', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      withSelection: true,
      withOlderReviewer: true,
      sourceObservation: 'newer',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?stale-reviewer=${Date.now()}`
    )) as RecoveryAdmission;
    const staleExpected: ExpectedSource = {
      ...fixture.expected,
      headSha: fixture.historicalHead,
      headEvidence: {
        stream: 'decisions',
        seq: fixture.reviewer!.seq,
        kind: 'reviewer-fan-out',
        role: 'decision-anchor',
      },
    };

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.reviewer!.seq,
        expected: staleExpected,
      }),
    ).toThrow(/source|head|history|unverifiable/i);
  });

  it('refuses a source event whose ticket differs from the immutable claim and typed revalidation ticket', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      dispatchTicket: 'RP-597',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?foreign-dispatch=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|ticket|claim|history|unverifiable/i);
  });

  it('refuses a typed revalidation whose ticket differs from the immutable claim and source event', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      revalidationTicket: 'RP-597',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?foreign-revalidation=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|ticket|claim|history|unverifiable/i);
  });

  it('refuses an owner continuation whose claim digest conflicts with the tracked immutable claim bytes', async () => {
    const fixture = await newContinuationFixture({
      continuationClaimSha256: 'f'.repeat(64),
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?foreign-claim-digest=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|claim|digest|history|unverifiable/i);
  });

  it('refuses a typed revalidation whose claim pointer is unrelated to the tracked immutable claim', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      sourcePointer: '.rig/claims/RP-597.json',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?foreign-source-pointer=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|claim|ticket|history|unverifiable/i);
  });

  it('refuses a head-bearing native event that lacks a ticket binding even when typed revalidation is present', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'unbound-head' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?unbound-head=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|ticket|head|history|unverifiable/i);
  });

  it('refuses an arbitrary head-bearing event even when its ticket and typed revalidation match', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'unknown-head' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?unknown-head=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|head|history|unverifiable/i);
  });

  it('refuses a regressing later source observation rather than inferring which incompatible historical head ran', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'revalidation-dispatch',
      conflictingSourceObservation: true,
      sourceObservation: 'newer',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?conflicting-observations=${Date.now()}`
    )) as RecoveryAdmission;

    expect(fixture.conflictingHead).not.toBe(fixture.observedHead);
    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|head|history|ambiguous|unverifiable/i);
  });

  it('refuses a current Git head when no native source observation proves that historical head', async () => {
    const fixture = await newContinuationFixture({
      sourceMode: 'no-source',
      sourceObservation: 'newer',
    });
    const admission = (await import(
      `${recoveryAdmissionUrl}?git-only-head=${Date.now()}`
    )) as RecoveryAdmission;
    const expected: ExpectedSource = {
      ...fixture.expected,
      headEvidence: {
        stream: 'events',
        seq: fixture.continuation.seq,
        kind: 'revalidation',
        role: 'source-observation',
      },
    };

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected,
      }),
    ).toThrow(/source|head|history|unverifiable/i);
  });

  it('derives a commit-only source observation only when a prior same-ticket native dispatch binds it', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'commit-receipt' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?commit-receipt=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toMatchObject({
      status: 'SOURCE_VERIFIED',
      source: {
        headSha: fixture.observedHead,
        headEvidence: {
          stream: 'events',
          kind: 'commit-precommit-receipt-captured',
          role: 'source-observation',
        },
      },
    });
  });

  it('refuses a commit-only receipt that has no prior same-ticket native dispatch binding', async () => {
    const fixture = await newContinuationFixture({ sourceMode: 'commit-receipt-unbound' });
    const admission = (await import(
      `${recoveryAdmissionUrl}?unbound-commit-receipt=${Date.now()}`
    )) as RecoveryAdmission;

    expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
      'function',
    );
    expect(() =>
      admission.inspectRecoverySource!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.continuation.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|head|ticket|history|unverifiable/i);
  });
});
