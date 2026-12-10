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

describe('RP-619 round 2 — failed outside-check survivor scan', () => {
  it('does not start a later check when a nonzero check has a failed survivor scan', async () => {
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
        return { status: 1 };
      },
      readCheckCursor: () => 9,
      readCheckResult: ({ name, afterSeq }: { name: string; afterSeq: number }) => {
        reports.push({ name, afterSeq });
        return {
          seq: 10,
          kind: 'check-result',
          data: {
            name,
            survivors: {
              status: 'unknown',
              remaining: [],
              processGroupEmpty: true,
              outputFileScan: 'failed',
            },
          },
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

    expect(spawns).toHaveLength(1);
    expect(reports).toEqual([{ name: 'dod-0', afterSeq: 9 }]);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivor-scan-unavailable' }],
    });
  });

  it('does not start a later check when a nonzero check has an unavailable survivor scan', async () => {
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
        return { status: 1 };
      },
      readCheckCursor: () => 9,
      readCheckResult: ({ name, afterSeq }: { name: string; afterSeq: number }) => {
        reports.push({ name, afterSeq });
        return {
          seq: 10,
          kind: 'check-result',
          data: {
            name,
            survivors: {
              status: 'unknown',
              remaining: [],
              processGroupEmpty: null,
              outputFileScan: 'unavailable',
            },
          },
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

    expect(spawns).toHaveLength(1);
    expect(reports).toEqual([{ name: 'dod-0', afterSeq: 9 }]);
    expect(result).toEqual({
      ran: true,
      results: [{ name: 'dod-0', ok: false, reason: 'check-run-survivor-scan-unavailable' }],
    });
  });
});
