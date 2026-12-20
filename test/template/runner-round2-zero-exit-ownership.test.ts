import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const checksUrl = pathToFileURL(
  path.join(
    root,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'checks.mjs',
  ),
).href;
const checkRun = path.join(
  root,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'scripts',
  'check-run.mjs',
);
const load = () => import(checksUrl);

const runWithReceipt = async (receipt: object | null) => {
  const { runOutsideChecks } = await load();
  const spawns: string[][] = [];
  const reports: Array<{ name: string; afterSeq: number }> = [];

  const result = await runOutsideChecks({
    git: (args: string[]) => {
      const key = args.join(' ');
      if (key === 'status --porcelain') return { status: 0, stdout: '' };
      if (key === 'rev-parse HEAD') return { status: 0, stdout: 'pushed-sha\n' };
      if (key === 'show base-sha:.claude/hooks/dod-checks.json') {
        return { status: 0, stdout: '["first", "must-not-run"]' };
      }
      throw new Error(`unexpected git: ${key}`);
    },
    spawn: (argv: string[]) => {
      spawns.push(argv);
      return { status: 0 };
    },
    readCheckCursor: () => 9,
    readCheckResult: ({ name, afterSeq }: { name: string; afterSeq: number }) => {
      reports.push({ name, afterSeq });
      return receipt === null
        ? null
        : {
            seq: 10,
            kind: 'check-result',
            data: { name, survivors: receipt },
          };
    },
    worktree: '/fake/worktree',
    baseSha: 'base-sha',
    pushedHead: 'pushed-sha',
    checkRun,
    attemptDir: '/fake/attempt',
    timeoutS: 30,
    graceS: 5,
  });

  return { result, spawns, reports };
};

describe('RP-619 round 2 — zero-exit outside-check ownership', () => {
  it('does not start a later check when a zero-exit receipt retains live survivors', async () => {
    const { result, spawns, reports } = await runWithReceipt({
      status: 'found',
      remaining: [4242],
      processGroupEmpty: false,
      outputFileScan: 'complete',
    });

    expect(spawns).toHaveLength(1);
    expect(reports).toEqual([{ name: 'dod-0', afterSeq: 9 }]);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivors' }],
    });
  });

  it('does not start a later check when a zero-exit receipt has a failed survivor scan', async () => {
    const { result, spawns, reports } = await runWithReceipt({
      status: 'unknown',
      remaining: [],
      processGroupEmpty: true,
      outputFileScan: 'failed',
    });

    expect(spawns).toHaveLength(1);
    expect(reports).toEqual([{ name: 'dod-0', afterSeq: 9 }]);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivor-scan-unavailable' }],
    });
  });

  it('does not start a later check when a zero-exit receipt is missing', async () => {
    const { result, spawns, reports } = await runWithReceipt(null);

    expect(spawns).toHaveLength(1);
    expect(reports).toEqual([{ name: 'dod-0', afterSeq: 9 }]);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
    });
  });
});
