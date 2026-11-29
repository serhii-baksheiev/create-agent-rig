// RP-553 transport evidence is deliberately narrower than admission: it proves
// a staged receipt and its fresh native journal event reached one Git commit.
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
const journalUrl = pathToFileURL(path.join(repoRoot, '.claude', 'scripts', 'run-journal.mjs')).href;

type TransportInspection = {
  status: 'TRANSPORT_VERIFIED';
  receiptSha256: string;
  transportCommit: string;
  journalSeq: number;
  attemptId: string;
};

type TransportPending = { status: 'PENDING_TRANSPORT'; reason: string };

type RecoveryAdmission = {
  stageRecoveryCandidate: (input: {
    projectRoot: string;
    ticket: string;
    claimPath: string;
    sourceStopPath: string;
    attempt: { id: string; branch: string; sourceHead: string };
  }) => { status: 'PENDING_TRANSPORT'; candidate: { sourceIdentitySha256: string } };
  inspectRecoveryTransport?: (input: {
    projectRoot: string;
    ticket: string;
    runDir: string;
    receiptSha256: string;
  }) => TransportInspection | TransportPending;
};

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: withoutGitLocation() }).trim();
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const newTransportFixture = async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-transport-'));
  const ticket = 'RP-598';
  const attemptId = 'rp598-recovery-1';
  const claimPath = path.join(projectRoot, '.rig', 'claims', `${ticket}.json`);
  const sourceStopPath = path.join(projectRoot, '.claude', 'runs', 'old-stop', 'source-stop.json');
  const runDir = path.join(projectRoot, '.claude', 'runs', attemptId);
  await writeFile(path.join(projectRoot, '.gitignore'), '.claude/runs/\n');
  await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
  git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
  git(projectRoot, ['add', '.gitignore', 'seed.txt']);
  git(projectRoot, [
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'seed',
  ]);
  const sourceHead = git(projectRoot, ['rev-parse', 'HEAD']);
  const branch = git(projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  await mkdir(path.dirname(claimPath), { recursive: true });
  await mkdir(path.dirname(sourceStopPath), { recursive: true });
  await mkdir(runDir, { recursive: true });
  await writeFile(claimPath, '{"fixture":"opaque-claim"}\n');
  await writeFile(
    sourceStopPath,
    `${JSON.stringify({ runId: 'old-stop', stopSeq: 9, sourceHead: 'a'.repeat(40) })}\n`,
  );
  const admission = (await import(
    `${recoveryAdmissionUrl}?transport=${Date.now()}`
  )) as RecoveryAdmission;
  const staged = admission.stageRecoveryCandidate({
    projectRoot,
    ticket,
    claimPath,
    sourceStopPath,
    attempt: { id: attemptId, branch, sourceHead },
  });
  const receiptPath = path.join(projectRoot, '.rig', 'recoveries', `${ticket}.jsonl`);
  const receiptBytes = await readFile(receiptPath);
  const receiptSha256 = sha256(receiptBytes);
  const journal = await import(`${journalUrl}?transport=${Date.now()}`);
  const recordPending = (hash = receiptSha256) =>
    journal.recordEvent({
      runDir,
      kind: 'recovery-receipt-staged',
      data: {
        ticket,
        receiptSha256: hash,
        sourceIdentitySha256: staged.candidate.sourceIdentitySha256,
        attemptId,
        sourceHead,
      },
      now: '2026-11-28T00:00:00.000Z',
    });
  const endFresh = () => journal.endRun({ runDir, stop: 'HOLD', now: '2026-11-28T00:00:01.000Z' });
  const commitReceipt = async ({
    unrelatedPath = null,
  }: { unrelatedPath?: string | null } = {}) => {
    if (unrelatedPath !== null)
      await writeFile(path.join(projectRoot, unrelatedPath), 'unrelated\n');
    const paths = ['.rig/recoveries/RP-598.jsonl'];
    if (unrelatedPath !== null) paths.push(unrelatedPath);
    git(projectRoot, ['add', ...paths]);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'transport receipt',
    ]);
    return git(projectRoot, ['rev-parse', 'HEAD']);
  };
  const inspect = () =>
    admission.inspectRecoveryTransport!({ projectRoot, ticket, runDir, receiptSha256 });
  return {
    projectRoot,
    ticket,
    attemptId,
    claimPath,
    runDir,
    receiptPath,
    receiptBytes,
    receiptSha256,
    admission,
    recordPending,
    endFresh,
    commitReceipt,
    inspect,
  };
};

describe('recovery-admission.mjs — staged receipt transport', () => {
  it('verifies one opaque staged receipt only after its matching fresh native event and receipt-only transport commit', async () => {
    const fixture = await newTransportFixture();
    const pending = fixture.recordPending();
    const transportCommit = await fixture.commitReceipt();

    expect(
      fixture.admission.inspectRecoveryTransport,
      'transport inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(fixture.inspect()).toEqual({
      status: 'TRANSPORT_VERIFIED',
      receiptSha256: fixture.receiptSha256,
      transportCommit,
      journalSeq: pending.seq,
      attemptId: fixture.attemptId,
    });
  });

  it('verifies a second distinct STOP receipt from the prior receipt commit while preserving the first committed row', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    const firstTransportCommit = await fixture.commitReceipt();
    const firstReceiptBytes = fixture.receiptBytes;
    const secondAttempt = {
      id: 'rp598-recovery-2',
      branch: git(fixture.projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
      sourceHead: firstTransportCommit,
    };
    const secondRunDir = path.join(fixture.projectRoot, '.claude', 'runs', secondAttempt.id);
    const secondStopPath = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'old-stop-2',
      'source-stop.json',
    );
    await mkdir(secondRunDir, { recursive: true });
    await mkdir(path.dirname(secondStopPath), { recursive: true });
    await writeFile(
      secondStopPath,
      `${JSON.stringify({ runId: 'old-stop-2', stopSeq: 10, sourceHead: 'b'.repeat(40) })}\n`,
    );
    const secondStaged = fixture.admission.stageRecoveryCandidate({
      projectRoot: fixture.projectRoot,
      ticket: fixture.ticket,
      claimPath: fixture.claimPath,
      sourceStopPath: secondStopPath,
      attempt: secondAttempt,
    });
    const secondReceiptBytes = await readFile(fixture.receiptPath);
    const secondReceiptSha256 = sha256(secondReceiptBytes);
    const journal = await import(`${journalUrl}?second-stop=${Date.now()}`);
    const pending = journal.recordEvent({
      runDir: secondRunDir,
      kind: 'recovery-receipt-staged',
      data: {
        ticket: fixture.ticket,
        receiptSha256: secondReceiptSha256,
        sourceIdentitySha256: secondStaged.candidate.sourceIdentitySha256,
        attemptId: secondAttempt.id,
        sourceHead: secondAttempt.sourceHead,
      },
      now: '2026-11-28T00:01:00.000Z',
    });
    const secondTransportCommit = await fixture.commitReceipt();

    expect(secondReceiptBytes.subarray(0, firstReceiptBytes.byteLength)).toEqual(firstReceiptBytes);
    expect(
      Buffer.from(
        `${git(fixture.projectRoot, ['show', `${firstTransportCommit}:.rig/recoveries/RP-598.jsonl`])}\n`,
      ),
    ).toEqual(firstReceiptBytes);
    expect(git(fixture.projectRoot, ['rev-parse', `${secondTransportCommit}^`])).toBe(
      firstTransportCommit,
    );
    expect(
      fixture.admission.inspectRecoveryTransport!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        runDir: secondRunDir,
        receiptSha256: secondReceiptSha256,
      }),
    ).toEqual({
      status: 'TRANSPORT_VERIFIED',
      receiptSha256: secondReceiptSha256,
      transportCommit: secondTransportCommit,
      journalSeq: pending.seq,
      attemptId: secondAttempt.id,
    });
  });

  it('[B2] refuses a second receipt that drops the first committed row even though the file ends with its own new row', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    const firstTransportCommit = await fixture.commitReceipt();
    const secondAttempt = {
      id: 'rp598-recovery-2',
      branch: git(fixture.projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
      sourceHead: firstTransportCommit,
    };
    const secondRunDir = path.join(fixture.projectRoot, '.claude', 'runs', secondAttempt.id);
    const secondStopPath = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'old-stop-2',
      'source-stop.json',
    );
    await mkdir(secondRunDir, { recursive: true });
    await mkdir(path.dirname(secondStopPath), { recursive: true });
    await writeFile(
      secondStopPath,
      `${JSON.stringify({ runId: 'old-stop-2', stopSeq: 10, sourceHead: 'b'.repeat(40) })}\n`,
    );
    const secondStaged = fixture.admission.stageRecoveryCandidate({
      projectRoot: fixture.projectRoot,
      ticket: fixture.ticket,
      claimPath: fixture.claimPath,
      sourceStopPath: secondStopPath,
      attempt: secondAttempt,
    });
    // Drop the first committed row from the working copy -- only this
    // attempt's own new candidate line remains, which is all the file
    // needs to "end with" its own row.
    const rows = (await readFile(fixture.receiptPath, 'utf8')).trimEnd().split('\n');
    expect(rows).toHaveLength(2);
    await writeFile(fixture.receiptPath, `${rows[1]}\n`);
    const truncatedReceiptBytes = await readFile(fixture.receiptPath);
    const truncatedReceiptSha256 = sha256(truncatedReceiptBytes);
    const journal = await import(`${journalUrl}?truncated=${Date.now()}`);
    journal.recordEvent({
      runDir: secondRunDir,
      kind: 'recovery-receipt-staged',
      data: {
        ticket: fixture.ticket,
        receiptSha256: truncatedReceiptSha256,
        sourceIdentitySha256: secondStaged.candidate.sourceIdentitySha256,
        attemptId: secondAttempt.id,
        sourceHead: secondAttempt.sourceHead,
      },
      now: '2026-11-28T00:01:00.000Z',
    });
    const truncatedTransportCommit = await fixture.commitReceipt();

    expect(git(fixture.projectRoot, ['rev-parse', `${truncatedTransportCommit}^`])).toBe(
      firstTransportCommit,
    );
    expect(() =>
      fixture.admission.inspectRecoveryTransport!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        runDir: secondRunDir,
        receiptSha256: truncatedReceiptSha256,
      }),
    ).toThrow(/transport|receipt|history|unverifiable/i);
  });

  it('refuses a second full-snapshot receipt that rewrites the prior committed row despite a matching new hash, event, and parent', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    const firstTransportCommit = await fixture.commitReceipt();
    const secondAttempt = {
      id: 'rp598-recovery-2',
      branch: git(fixture.projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
      sourceHead: firstTransportCommit,
    };
    const secondRunDir = path.join(fixture.projectRoot, '.claude', 'runs', secondAttempt.id);
    const secondStopPath = path.join(
      fixture.projectRoot,
      '.claude',
      'runs',
      'old-stop-2',
      'source-stop.json',
    );
    await mkdir(secondRunDir, { recursive: true });
    await mkdir(path.dirname(secondStopPath), { recursive: true });
    await writeFile(
      secondStopPath,
      `${JSON.stringify({ runId: 'old-stop-2', stopSeq: 10, sourceHead: 'b'.repeat(40) })}\n`,
    );
    const secondStaged = fixture.admission.stageRecoveryCandidate({
      projectRoot: fixture.projectRoot,
      ticket: fixture.ticket,
      claimPath: fixture.claimPath,
      sourceStopPath: secondStopPath,
      attempt: secondAttempt,
    });
    const rows = (await readFile(fixture.receiptPath, 'utf8')).trimEnd().split('\n');
    const firstRow = JSON.parse(rows[0]!) as { attempt: { id: string } };
    rows[0] = JSON.stringify({
      ...firstRow,
      attempt: { ...firstRow.attempt, id: 'rewritten-history' },
    });
    await writeFile(fixture.receiptPath, `${rows.join('\n')}\n`);
    const rewrittenReceiptSha256 = sha256(await readFile(fixture.receiptPath));
    const journal = await import(`${journalUrl}?rewritten-prefix=${Date.now()}`);
    journal.recordEvent({
      runDir: secondRunDir,
      kind: 'recovery-receipt-staged',
      data: {
        ticket: fixture.ticket,
        receiptSha256: rewrittenReceiptSha256,
        sourceIdentitySha256: secondStaged.candidate.sourceIdentitySha256,
        attemptId: secondAttempt.id,
        sourceHead: secondAttempt.sourceHead,
      },
      now: '2026-11-28T00:01:00.000Z',
    });
    const rewrittenTransportCommit = await fixture.commitReceipt();

    expect(git(fixture.projectRoot, ['rev-parse', `${rewrittenTransportCommit}^`])).toBe(
      firstTransportCommit,
    );
    expect(() =>
      fixture.admission.inspectRecoveryTransport!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        runDir: secondRunDir,
        receiptSha256: rewrittenReceiptSha256,
      }),
    ).toThrow(/transport|receipt|history|unverifiable/i);
  });

  it('reports a staged receipt with no fresh native pending event as pending transport', async () => {
    const fixture = await newTransportFixture();

    expect(
      fixture.admission.inspectRecoveryTransport,
      'transport inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(fixture.inspect()).toEqual({ status: 'PENDING_TRANSPORT', reason: 'journal-missing' });
  });

  it('reports a journalled staged receipt that is not committed as pending transport', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();

    expect(fixture.inspect()).toEqual({
      status: 'PENDING_TRANSPORT',
      reason: 'receipt-uncommitted',
    });
  });

  it('refuses a local receipt whose bytes differ from its committed transport receipt', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    await fixture.commitReceipt();
    await writeFile(fixture.receiptPath, Buffer.concat([fixture.receiptBytes, Buffer.from('\n')]));

    expect(() => fixture.inspect()).toThrow(/transport|receipt|history|unverifiable/i);
  });

  it('refuses a transport commit that carries an unrelated source path beside the receipt', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    await fixture.commitReceipt({ unrelatedPath: 'unrelated.txt' });

    expect(() => fixture.inspect()).toThrow(/transport|receipt|history|unverifiable/i);
  });

  it('refuses a pending transport whose fresh native run already ended', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    fixture.endFresh();
    await fixture.commitReceipt();

    expect(() => fixture.inspect()).toThrow(/transport|run|journal|unverifiable/i);
  });

  it('refuses a fresh native pending event whose receipt hash does not match the requested receipt', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending('f'.repeat(64));
    await fixture.commitReceipt();

    expect(() => fixture.inspect()).toThrow(/transport|receipt|journal|unverifiable/i);
  });

  it('refuses a coherently journalled and committed receipt forged as RECOVERY_ADMITTED', async () => {
    const fixture = await newTransportFixture();
    const forged = {
      ...JSON.parse(await readFile(fixture.receiptPath, 'utf8')),
      verdict: 'RECOVERY_ADMITTED',
    };
    const forgedBytes = Buffer.from(`${JSON.stringify(forged)}\n`, 'utf8');
    const forgedHash = sha256(forgedBytes);
    await writeFile(fixture.receiptPath, forgedBytes);
    fixture.recordPending(forgedHash);
    await fixture.commitReceipt();

    expect(() =>
      fixture.admission.inspectRecoveryTransport!({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        runDir: fixture.runDir,
        receiptSha256: forgedHash,
      }),
    ).toThrow(/transport|receipt|history|unverifiable/i);
  });

  it('refuses duplicate fresh native pending events for one staged receipt', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    fixture.recordPending();
    await fixture.commitReceipt();

    expect(() => fixture.inspect()).toThrow(/transport|receipt|journal|unverifiable/i);
  });

  it('leaves a transport on an unrelated current head pending without granting permission', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    await fixture.commitReceipt();
    const sourceHead = git(fixture.projectRoot, ['rev-parse', 'HEAD^']);
    git(fixture.projectRoot, ['branch', 'unrelated-head', sourceHead]);
    git(fixture.projectRoot, ['checkout', '-q', 'unrelated-head']);
    await mkdir(path.dirname(fixture.receiptPath), { recursive: true });
    await writeFile(fixture.receiptPath, fixture.receiptBytes);

    expect(fixture.inspect()).toEqual({ status: 'PENDING_TRANSPORT', reason: 'transport-stale' });
  });

  it('derives the original transport commit when a corrective commit is its descendant', async () => {
    const fixture = await newTransportFixture();
    const pending = fixture.recordPending();
    const transportCommit = await fixture.commitReceipt();
    await writeFile(path.join(fixture.projectRoot, 'corrected.txt'), 'corrected\n');
    git(fixture.projectRoot, ['add', 'corrected.txt']);
    git(fixture.projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'corrective descendant',
    ]);

    expect(fixture.inspect()).toEqual({
      status: 'TRANSPORT_VERIFIED',
      receiptSha256: fixture.receiptSha256,
      transportCommit,
      journalSeq: pending.seq,
      attemptId: fixture.attemptId,
    });
  });

  it('reads a valid transport without changing its receipt, claim, or fresh native journal', async () => {
    const fixture = await newTransportFixture();
    fixture.recordPending();
    await fixture.commitReceipt();
    const eventsPath = path.join(fixture.runDir, 'events.jsonl');
    const before = await Promise.all([
      readFile(fixture.receiptPath),
      readFile(fixture.claimPath),
      readFile(eventsPath),
    ]);

    fixture.inspect();

    await expect(readFile(fixture.receiptPath)).resolves.toEqual(before[0]);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(before[1]);
    await expect(readFile(eventsPath)).resolves.toEqual(before[2]);
  });
});
