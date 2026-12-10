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

const runWithReceipt = async ({
  status,
  receipt,
  receiptSeq = 10,
  includeCursor = true,
  includeReader = true,
  readerError,
}: {
  status: number;
  receipt: object | null;
  receiptSeq?: number;
  includeCursor?: boolean;
  includeReader?: boolean;
  readerError?: Error;
}) => {
  const { runOutsideChecks } = await load();
  const spawns: string[][] = [];
  const reports: Array<{ name: string; afterSeq: number }> = [];
  const readCheckResult = ({ name, afterSeq }: { name: string; afterSeq: number }) => {
    reports.push({ name, afterSeq });
    if (readerError) throw readerError;
    return receipt === null
      ? null
      : { seq: receiptSeq, kind: 'check-result', data: { name, survivors: receipt } };
  };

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
      return { status };
    },
    ...(includeCursor ? { readCheckCursor: () => 9 } : {}),
    ...(includeReader ? { readCheckResult } : {}),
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

describe('RP-619 round 2 — outside-check receipt boundaries', () => {
  it('does not start a later zero-exit check when its fresh receipt has a nonempty process group', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 0,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: false,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivors' }],
    });
  });

  it('does not start a later nonzero check when its fresh receipt has a nonempty process group', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 1,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: false,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivors' }],
    });
  });

  it('does not start a later zero-exit check when its fresh receipt lacks a remaining array', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 0,
      receipt: {
        status: 'unknown',
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
    });
  });

  it('does not start a later nonzero check when its fresh receipt lacks a remaining array', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 1,
      receipt: {
        status: 'unknown',
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
    });
  });

  it('does not start a later zero-exit check when its receipt is stale', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 0,
      receiptSeq: 9,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-stale' }],
    });
  });

  it('does not start a later nonzero check when its receipt is stale', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 1,
      receiptSeq: 9,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-stale' }],
    });
  });

  it('does not start a later nonzero check when it cannot read a receipt cursor', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 1,
      includeCursor: false,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
    });
  });

  it('does not start a later nonzero check when it cannot read a receipt', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 1,
      includeReader: false,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-report-missing' }],
    });
  });

  it('does not start a later check when receipt reading throws after dod-0 exits', async () => {
    const { result, spawns } = await runWithReceipt({
      status: 1,
      readerError: new Error('receipt unavailable'),
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(1);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-unavailable: receipt unavailable' }],
    });
  });

  it('starts a later check after a nonzero check with a fresh clean receipt', async () => {
    const { result, spawns, reports } = await runWithReceipt({
      status: 1,
      receipt: {
        status: 'unknown',
        remaining: [],
        processGroupEmpty: true,
        outputFileScan: 'complete',
      },
    });

    expect(spawns).toHaveLength(2);
    expect(reports).toEqual([
      { name: 'dod-0', afterSeq: 9 },
      { name: 'dod-1', afterSeq: 9 },
    ]);
    expect(result).toEqual({
      ran: true,
      results: [
        { name: 'dod-0', ok: false, reason: 'check-run-exit-1' },
        { name: 'dod-1', ok: false, reason: 'check-run-exit-1' },
      ],
    });
  });
});
