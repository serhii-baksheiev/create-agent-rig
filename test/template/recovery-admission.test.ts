// RP-553 starts by extending the existing item-owned record store. This first
// Red pins only the durable recovery candidate: later tests cover admission
// locking, interruption and transport separately.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const itemRecordsPath = path.join(
  repoRoot,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'scripts',
  'lib',
  'item-records.mjs',
);

type ItemRecords = {
  ITEM_RECORD_KINDS: readonly string[];
  ensureItemRecordDir: (projectRoot: string, kind: string) => string;
  itemRecordPathFor: (projectRoot: string, kind: string, ticket: string) => string;
  appendItemRecordLine: (recordPath: string, line: string) => void;
  readItemRecordFile: (
    recordPath: string,
    options: { maxBytes: number },
  ) => { exists: false } | { exists: true; text: string };
};

const loadItemRecords = () => import(pathToFileURL(itemRecordsPath).href) as Promise<ItemRecords>;

describe('prospective recovery item records', () => {
  it('persists a nonauthorizing RECOVERY_STAGED candidate beside an unchanged immutable claim', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-record-project-'));
    const claimPath = path.join(projectRoot, '.rig', 'claims', 'RP-598.json');
    const immutableClaim =
      '{"schemaVersion":1,"ticket":"RP-598","workflowClaim":{"claimedState":"in-progress"}}\n';
    await mkdir(path.dirname(claimPath), { recursive: true });
    await writeFile(claimPath, immutableClaim);

    const candidate = {
      schemaVersion: 1,
      ticket: 'RP-598',
      verdict: 'RECOVERY_STAGED',
      capability: 'work-only',
      immutableClaimSha256: 'a'.repeat(64),
      oldRun: { id: '20261127-rp598', stopSeq: 19, sourceHead: 'b'.repeat(40) },
    };
    const records = await loadItemRecords();

    records.ensureItemRecordDir(projectRoot, 'recoveries');
    const recordPath = records.itemRecordPathFor(projectRoot, 'recoveries', 'RP-598');
    expect(recordPath).toBe(path.join(projectRoot, '.rig', 'recoveries', 'RP-598.jsonl'));
    records.appendItemRecordLine(recordPath, `${JSON.stringify(candidate)}\n`);

    expect(records.readItemRecordFile(recordPath, { maxBytes: 16 * 1024 })).toEqual({
      exists: true,
      text: `${JSON.stringify(candidate)}\n`,
    });
    expect(await readFile(claimPath, 'utf8')).toBe(immutableClaim);
  });

  it('writes every UTF-8 byte of a recovery candidate when the native append reports a short write', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-short-write-project-'));
    const line = '{"verdict":"RECOVERY_ADMITTED","note":"café"}\n';
    const expectedBytes = Buffer.from(line, 'utf8');
    let interceptedWrites = 0;

    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      return {
        ...actual,
        writeSync: (...args: unknown[]) => {
          interceptedWrites += 1;
          if (interceptedWrites > 1) {
            return (actual.writeSync as (...nativeArgs: unknown[]) => number)(...args);
          }
          const [fd, data, offsetOrPosition, lengthOrEncoding, position] = args;
          if (typeof data === 'string') {
            const bytes = Buffer.from(
              data,
              (typeof lengthOrEncoding === 'string' ? lengthOrEncoding : 'utf8') as BufferEncoding,
            );
            const shortBytes = bytes.subarray(0, Math.max(1, bytes.length - 1));
            return actual.writeSync(
              fd as number,
              shortBytes,
              0,
              shortBytes.length,
              typeof offsetOrPosition === 'number' ? offsetOrPosition : null,
            );
          }
          if (ArrayBuffer.isView(data)) {
            const offset = typeof offsetOrPosition === 'number' ? offsetOrPosition : 0;
            const length =
              typeof lengthOrEncoding === 'number' ? lengthOrEncoding : data.byteLength - offset;
            return actual.writeSync(
              fd as number,
              data as NodeJS.ArrayBufferView,
              offset,
              Math.max(1, length - 1),
              typeof position === 'number' ? position : null,
            );
          }
          return (actual.writeSync as (...nativeArgs: unknown[]) => number)(...args);
        },
      };
    });

    try {
      const records = (await import(
        `${pathToFileURL(itemRecordsPath).href}?short-write=${Date.now()}`
      )) as ItemRecords;
      records.ensureItemRecordDir(projectRoot, 'recoveries');
      const recordPath = path.join(projectRoot, '.rig', 'recoveries', 'RP-553.jsonl');

      records.appendItemRecordLine(recordPath, line);

      expect(interceptedWrites).toBeGreaterThan(0);
      expect(await readFile(recordPath)).toEqual(expectedBytes);
      expect(records.readItemRecordFile(recordPath, { maxBytes: 16 * 1024 })).toEqual({
        exists: true,
        text: line,
      });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('refuses a zero-byte native write without treating a recovery candidate as appended', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-zero-write-project-'));
    let interceptedWrites = 0;

    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      return {
        ...actual,
        writeSync: () => {
          interceptedWrites += 1;
          return 0;
        },
      };
    });

    try {
      const records = (await import(
        `${pathToFileURL(itemRecordsPath).href}?zero-write=${Date.now()}`
      )) as ItemRecords;
      records.ensureItemRecordDir(projectRoot, 'recoveries');
      const recordPath = path.join(projectRoot, '.rig', 'recoveries', 'RP-553.jsonl');

      expect(() =>
        records.appendItemRecordLine(recordPath, '{"verdict":"RECOVERY_ADMITTED"}\n'),
      ).toThrow();
      expect(interceptedWrites).toBe(1);
      expect(await readFile(recordPath)).toEqual(Buffer.alloc(0));
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});
