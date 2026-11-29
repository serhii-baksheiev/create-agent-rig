// RP-553 source provenance: a recovery may inspect an ended historical run,
// but it must derive each fact from immutable claim, Git, and native journal
// bytes before any later admission transition can consider it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { skipUnless, symlinksAvailable } from '../helpers/env.js';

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

type SourceInspection = {
  status: 'SOURCE_VERIFIED';
  source: {
    runId: string;
    stopSeq: number;
    sourceHead: string;
    headSha: string;
    headEvidence: {
      stream: 'events' | 'decisions';
      seq: number;
      kind: string;
      role: 'source-observation' | 'decision-anchor';
    };
    claimSha256: string;
    eventsSha256: string;
    decisionsSha256: string;
  };
};

type ExpectedSource = {
  runId: string;
  stopSeq: number;
  headSha: string;
  claimSha256: string;
  eventsSha256: string;
  decisionsSha256: string;
};

type RecoveryAdmission = {
  inspectRecoverySource?: (input: {
    projectRoot: string;
    ticket: string;
    claimPath: string;
    runDir: string;
    headSeq: number;
    expected: ExpectedSource;
  }) => SourceInspection;
};

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: withoutGitLocation() }).trim();

const newSourceFixture = async ({
  ticket = 'RP-598',
  withWorkflowClaim = true,
  withHeadDecision = true,
  withRunEnd = true,
  markerPayload = null,
  selectedTicket = ticket,
}: {
  ticket?: string;
  withWorkflowClaim?: boolean;
  withHeadDecision?: boolean;
  withRunEnd?: boolean;
  markerPayload?: string | null;
  selectedTicket?: string;
} = {}) => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-source-'));
  const claimPath = path.join(projectRoot, '.rig', 'claims', `${ticket}.json`);
  const runId = '20261127-rp598-stopped';
  const runDir = path.join(projectRoot, '.claude', 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
  git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
  git(projectRoot, ['add', 'seed.txt']);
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
  const claim = {
    schemaVersion: 1,
    ticket,
    fingerprints: {
      scope: { algorithm: 'sha256', value: 'a'.repeat(64), targetSha: sourceHead },
      commentary: { algorithm: 'sha256', value: 'b'.repeat(64), count: 0 },
    },
    ...(withWorkflowClaim ? { workflowClaim: { claimedState: 'in-progress' } } : {}),
  };
  await mkdir(path.dirname(claimPath), { recursive: true });
  await writeFile(claimPath, `${JSON.stringify(claim)}\n`);
  git(projectRoot, ['add', `.rig/claims/${ticket}.json`]);
  git(projectRoot, [
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'claim',
  ]);
  const originalHead = git(projectRoot, ['rev-parse', 'HEAD']);
  const journal = await import(`${journalUrl}?source=${Date.now()}`);
  const selection = journal.recordDecision({
    runDir,
    gate: 'item-selection',
    verdict: `taken ${selectedTicket}`,
    now: '2026-11-27T00:00:00.000Z',
  });
  const decision = withHeadDecision
    ? journal.recordDecision({
        runDir,
        gate: 'reviewer-fan-out',
        verdict: 'launched',
        why: ticket,
        reviewers: ['cold-reviewer'],
        headSha: originalHead,
        now: '2026-11-27T00:00:01.000Z',
      })
    : selection;
  journal.recordEvent({
    runDir,
    kind: 'source-fixture-marker',
    data: markerPayload === null ? { ticket } : { ticket, markerPayload },
    now: '2026-11-27T00:00:01.500Z',
  });
  const ended = withRunEnd
    ? journal.endRun({ runDir, stop: 'HOLD', now: '2026-11-27T00:00:02.000Z' })
    : decision;
  const [claimBytes, eventsBytes, decisionsBytes] = await Promise.all([
    readFile(claimPath),
    readFile(path.join(runDir, 'events.jsonl')),
    readFile(path.join(runDir, 'decisions.jsonl')),
  ]);
  const expected: ExpectedSource = {
    runId,
    stopSeq: ended.seq,
    headSha: originalHead,
    claimSha256: sha256(claimBytes),
    eventsSha256: sha256(eventsBytes),
    decisionsSha256: sha256(decisionsBytes),
  };
  const admission = (await import(
    `${recoveryAdmissionUrl}?source=${Date.now()}`
  )) as RecoveryAdmission;
  expect(admission.inspectRecoverySource, 'source inspection is not exported yet').toBeTypeOf(
    'function',
  );
  const inspect = (
    input = { projectRoot, ticket, claimPath, runDir, headSeq: decision.seq, expected },
  ) => admission.inspectRecoverySource!(input);
  return {
    projectRoot,
    ticket,
    claimPath,
    runId,
    runDir,
    sourceHead,
    originalHead,
    decision,
    ended,
    expected,
    inspect,
  };
};

describe('recovery-admission.mjs — historical native source', () => {
  it('derives an immutable same-root stopped source from the tracked claim, native decision and terminal run record without writing recovery state', async () => {
    const fixture = await newSourceFixture();
    const { claimPath, runDir } = fixture;
    const [claimBytes, eventsBytes, decisionsBytes] = await Promise.all([
      readFile(claimPath),
      readFile(path.join(runDir, 'events.jsonl')),
      readFile(path.join(runDir, 'decisions.jsonl')),
    ]);
    const before = { claimBytes, eventsBytes, decisionsBytes };
    const result = fixture.inspect();

    expect(result).toEqual({
      status: 'SOURCE_VERIFIED',
      source: {
        runId: fixture.runId,
        stopSeq: fixture.ended.seq,
        sourceHead: fixture.sourceHead,
        headSha: fixture.originalHead,
        headEvidence: {
          stream: 'decisions',
          seq: fixture.decision.seq,
          kind: 'reviewer-fan-out',
          role: 'decision-anchor',
        },
        claimSha256: sha256(claimBytes),
        eventsSha256: sha256(eventsBytes),
        decisionsSha256: sha256(decisionsBytes),
      },
    });
    await expect(readFile(claimPath)).resolves.toEqual(before.claimBytes);
    await expect(readFile(path.join(runDir, 'events.jsonl'))).resolves.toEqual(before.eventsBytes);
    await expect(readFile(path.join(runDir, 'decisions.jsonl'))).resolves.toEqual(
      before.decisionsBytes,
    );
    await expect(
      readFile(path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticket}.jsonl`)),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('treats a portable fault-injected equivalent Git root spelling as the same physical native source root', async () => {
    const fixture = await newSourceFixture();
    const sourceRoot = realpathSync(path.dirname(path.dirname(path.dirname(fixture.runDir))));
    const equivalentSourceRoot = `${sourceRoot}${path.sep}.`;
    expect(equivalentSourceRoot).not.toBe(sourceRoot);
    expect(realpathSync(equivalentSourceRoot)).toBe(sourceRoot);
    let injected = false;

    vi.resetModules();
    vi.doMock('node:child_process', async () => {
      const actual =
        await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return {
        ...actual,
        execFileSync: (...args: unknown[]) => {
          const [command, commandArgs] = args;
          if (
            command === 'git' &&
            Array.isArray(commandArgs) &&
            commandArgs.join('\u0000') ===
              ['-C', sourceRoot, 'rev-parse', '--show-toplevel'].join('\u0000')
          ) {
            injected = true;
            return `${equivalentSourceRoot}\n`;
          }
          return (actual.execFileSync as (...nativeArgs: unknown[]) => Buffer | string)(...args);
        },
      } as typeof actual;
    });

    try {
      const admission = (await import(
        `${recoveryAdmissionUrl}?equivalent-root=${Date.now()}`
      )) as RecoveryAdmission;
      let result: SourceInspection | undefined;
      let failure: unknown;
      try {
        result = admission.inspectRecoverySource!({
          projectRoot: fixture.projectRoot,
          ticket: fixture.ticket,
          claimPath: fixture.claimPath,
          runDir: fixture.runDir,
          headSeq: fixture.decision.seq,
          expected: fixture.expected,
        });
      } catch (error) {
        failure = error;
      }

      expect(injected).toBe(true);
      expect(failure).toBeUndefined();
      expect(result).toEqual({
        status: 'SOURCE_VERIFIED',
        source: {
          sourceHead: fixture.sourceHead,
          headEvidence: {
            stream: 'decisions',
            seq: fixture.decision.seq,
            kind: 'reviewer-fan-out',
            role: 'decision-anchor',
          },
          ...fixture.expected,
        },
      });
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('refuses a requested run identity that differs from the native run path without writing recovery state', async () => {
    const fixture = await newSourceFixture();

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, runId: '20261127-rp598-other' },
      }),
    ).toThrow(/source|run|history|unverifiable/i);
    await expect(
      readFile(path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticket}.jsonl`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a requested terminal sequence that differs from the native run-end', async () => {
    const fixture = await newSourceFixture();

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, stopSeq: fixture.ended.seq - 1 },
      }),
    ).toThrow(/source|run|history|unverifiable/i);
  });

  it('refuses a requested terminal head that differs from the prior native reviewer decision', async () => {
    const fixture = await newSourceFixture();

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, headSha: 'c'.repeat(40) },
      }),
    ).toThrow(/source|head|history|unverifiable/i);
  });

  it('refuses a terminal run that has no earlier native reviewer head decision', async () => {
    const fixture = await newSourceFixture({ withHeadDecision: false });

    expect(() => fixture.inspect()).toThrow(/source|head|history|unverifiable/i);
  });

  it('refuses a requested events digest that differs from the raw native journal bytes', async () => {
    const fixture = await newSourceFixture();

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, eventsSha256: 'd'.repeat(64) },
      }),
    ).toThrow(/source|digest|history|unverifiable/i);
  });

  it('refuses a requested decisions digest that differs from the raw native journal bytes', async () => {
    const fixture = await newSourceFixture();

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, decisionsSha256: 'e'.repeat(64) },
      }),
    ).toThrow(/source|digest|history|unverifiable/i);
  });

  it('refuses a complete-looking journal whose native sequence has a gap even when the supplied raw digest matches', async () => {
    const fixture = await newSourceFixture();
    const eventsPath = path.join(fixture.runDir, 'events.jsonl');
    const lines = (await readFile(eventsPath, 'utf8')).trimEnd().split('\n');
    const terminal = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    terminal.seq = fixture.ended.seq + 1;
    await writeFile(eventsPath, `${lines.slice(0, -1).join('\n')}\n${JSON.stringify(terminal)}\n`);
    const eventsBytes = await readFile(eventsPath);

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, eventsSha256: sha256(eventsBytes) },
      }),
    ).toThrow(/source|history|run|unverifiable/i);
  });

  it('refuses an original run that never recorded a native run-end', async () => {
    const fixture = await newSourceFixture({ withRunEnd: false });

    expect(() => fixture.inspect()).toThrow(/source|history|run|unverifiable/i);
  });

  it('refuses a current claim whose bytes differ from the version tracked at the native head even when the supplied digest is current', async () => {
    const fixture = await newSourceFixture();
    const committedClaim = await readFile(fixture.claimPath, 'utf8');
    await writeFile(fixture.claimPath, `${committedClaim}\n`);
    const currentClaim = await readFile(fixture.claimPath);

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, claimSha256: sha256(currentClaim) },
      }),
    ).toThrow(/source|claim|history|unverifiable/i);
  });

  it('refuses a tracked historical claim that has no workflow claim identity', async () => {
    const fixture = await newSourceFixture({ withWorkflowClaim: false });

    expect(() => fixture.inspect()).toThrow(/source|claim|history|unverifiable/i);
  });

  it('refuses a requested ticket that differs from the native selected item and immutable claim', async () => {
    const fixture = await newSourceFixture();

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: 'RP-597',
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|claim|history|ticket|unverifiable/i);
  });

  it('refuses a native selected item that differs from an otherwise-valid immutable claim ticket', async () => {
    const fixture = await newSourceFixture({ selectedTicket: 'RP-597' });
    const before = await Promise.all([
      readFile(fixture.claimPath),
      readFile(path.join(fixture.runDir, 'events.jsonl')),
      readFile(path.join(fixture.runDir, 'decisions.jsonl')),
    ]);

    expect(() => fixture.inspect()).toThrow(/source|claim|history|ticket|unverifiable/i);
    await expect(readFile(fixture.claimPath)).resolves.toEqual(before[0]);
    await expect(readFile(path.join(fixture.runDir, 'events.jsonl'))).resolves.toEqual(before[1]);
    await expect(readFile(path.join(fixture.runDir, 'decisions.jsonl'))).resolves.toEqual(
      before[2],
    );
    await expect(
      readFile(path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticket}.jsonl`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a recovery checkout that does not share the historical run Git repository', async () => {
    const fixture = await newSourceFixture();
    const unrelatedRoot = await mkdtemp(path.join(tmpdir(), 'recovery-unrelated-'));
    const unrelatedClaim = path.join(unrelatedRoot, '.rig', 'claims', `${fixture.ticket}.json`);
    await mkdir(path.dirname(unrelatedClaim), { recursive: true });
    await writeFile(unrelatedClaim, await readFile(fixture.claimPath));
    await writeFile(path.join(unrelatedRoot, 'other.txt'), 'other\n');
    git(path.dirname(unrelatedRoot), ['init', '-q', '-b', 'main', unrelatedRoot]);
    git(unrelatedRoot, ['add', '-A']);
    git(unrelatedRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'other',
    ]);

    expect(() =>
      fixture.inspect({
        projectRoot: unrelatedRoot,
        ticket: fixture.ticket,
        claimPath: unrelatedClaim,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: fixture.expected,
      }),
    ).toThrow(/source|claim|history|run|unverifiable/i);
  });

  it('derives the same source from a linked recovery worktree that shares the historical Git common directory', async () => {
    const fixture = await newSourceFixture();
    const linkedRoot = path.join(
      path.dirname(fixture.projectRoot),
      `${path.basename(fixture.projectRoot)}-linked`,
    );
    git(fixture.projectRoot, ['worktree', 'add', '-q', '-b', 'recovery-linked', linkedRoot]);

    expect(
      fixture.inspect({
        projectRoot: linkedRoot,
        ticket: fixture.ticket,
        claimPath: path.join(linkedRoot, '.rig', 'claims', `${fixture.ticket}.json`),
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: fixture.expected,
      }),
    ).toEqual({
      status: 'SOURCE_VERIFIED',
      source: {
        sourceHead: fixture.sourceHead,
        headEvidence: {
          stream: 'decisions',
          seq: fixture.decision.seq,
          kind: 'reviewer-fan-out',
          role: 'decision-anchor',
        },
        ...fixture.expected,
      },
    });
  });

  it('refuses a native journal with an unterminated tail even when the supplied raw digest matches', async () => {
    const fixture = await newSourceFixture();
    const eventsPath = path.join(fixture.runDir, 'events.jsonl');
    await writeFile(
      eventsPath,
      Buffer.concat([await readFile(eventsPath), Buffer.from('{"partial"')]),
    );
    const eventsBytes = await readFile(eventsPath);

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, eventsSha256: sha256(eventsBytes) },
      }),
    ).toThrow(/source|history|run|unverifiable/i);
  });

  it('refuses a complete native events journal larger than the existing bounded-reader limit without writing recovery state', async () => {
    const fixture = await newSourceFixture({ markerPayload: 'x'.repeat(32 * 1024 * 1024) });
    const eventsBytes = await readFile(path.join(fixture.runDir, 'events.jsonl'));
    expect(eventsBytes.byteLength).toBeGreaterThan(32 * 1024 * 1024);

    expect(() =>
      fixture.inspect({
        projectRoot: fixture.projectRoot,
        ticket: fixture.ticket,
        claimPath: fixture.claimPath,
        runDir: fixture.runDir,
        headSeq: fixture.decision.seq,
        expected: { ...fixture.expected, eventsSha256: sha256(eventsBytes) },
      }),
    ).toThrow(/source|history|run|unverifiable/i);
    await expect(
      readFile(path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticket}.jsonl`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a native events journal symlink to an external source without changing that source', async (ctx) => {
    const links = symlinksAvailable();
    skipUnless(ctx, links.ok, links.reason);
    const fixture = await newSourceFixture();
    const eventsPath = path.join(fixture.runDir, 'events.jsonl');
    const outside = await mkdtemp(path.join(tmpdir(), 'recovery-events-outside-'));
    const outsideEvents = path.join(outside, 'events.jsonl');
    const outsideBytes = await readFile(eventsPath);
    await writeFile(outsideEvents, outsideBytes);
    await unlink(eventsPath);
    await symlink(outsideEvents, eventsPath);

    expect(() => fixture.inspect()).toThrow(/source|history|run|unverifiable/i);
    expect(await readFile(outsideEvents)).toEqual(outsideBytes);
    await expect(
      readFile(path.join(fixture.projectRoot, '.rig', 'recoveries', `${fixture.ticket}.jsonl`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
