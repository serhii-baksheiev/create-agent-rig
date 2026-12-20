import * as fs from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/** The opposite of `onlyOnWindows()` — see check-run-graceful.test.ts's own
 * copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    "the runner refuses to run on win32 (macOS/POSIX only — runner.mjs's own configuration " +
    'gate rejects it before dispatch), and these two tests drive a real runner session ' +
    'end-to-end rather than exercising the unsupported-platform refusal itself',
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const checkoutUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'queue',
    'checkout.mjs',
  ),
).href;

const receipt = {
  branch: 'runner/RP-619-owned',
  headSha: 'a'.repeat(40),
};

const instrumentedIo = (receiptPath: string, { failFileFsync = false } = {}) => {
  const fdPaths = new Map<number, string>();
  const events: string[] = [];

  return {
    events,
    io: {
      ...fs,
      openSync: (target: fs.PathLike, flags: string, mode?: number) => {
        const fd = fs.openSync(target, flags, mode);
        const targetPath = String(target);
        fdPaths.set(fd, targetPath);
        events.push(targetPath === path.dirname(receiptPath) ? 'directory-open' : 'file-open');
        return fd;
      },
      writeFileSync: (fd: number, data: string, options?: fs.WriteFileOptions) => {
        events.push('file-write');
        fs.writeFileSync(fd, data, options);
      },
      fsyncSync: (fd: number) => {
        const target = fdPaths.get(fd);
        if (target === path.dirname(receiptPath)) {
          events.push(
            fs.existsSync(receiptPath)
              ? 'directory-fsync-after-visible-rename'
              : 'directory-fsync-before-rename',
          );
        } else {
          events.push('file-fsync');
          if (failFileFsync) throw new Error('injected file fsync failure');
        }
        fs.fsyncSync(fd);
      },
      closeSync: (fd: number) => {
        const target = fdPaths.get(fd);
        events.push(target === path.dirname(receiptPath) ? 'directory-close' : 'file-close');
        fdPaths.delete(fd);
        fs.closeSync(fd);
      },
      renameSync: (from: fs.PathLike, to: fs.PathLike) => {
        events.push('rename');
        fs.renameSync(from, to);
      },
    },
  };
};

describe('RP-619 hand-back receipt durability', () => {
  it('fsyncs the receipt before rename and fsyncs its POSIX directory only after the receipt is visible', async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);
    const commonDir = await mkdtemp(path.join(tmpdir(), 'runner-receipt-durable-posix-'));
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const { io, events } = instrumentedIo(receiptPath);

    try {
      writeHandedBackReceipt({ commonDir, item, receipt }, io, 'darwin');

      expect(events).toEqual([
        'file-open',
        'file-write',
        'file-fsync',
        'file-close',
        'rename',
        'directory-open',
        'directory-fsync-after-visible-rename',
        'directory-close',
      ]);
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe(`${JSON.stringify(receipt)}\n`);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('skips only the POSIX directory barrier when the injected platform is win32', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'runner-receipt-durable-win32-'));
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const { io, events } = instrumentedIo(receiptPath);

    try {
      writeHandedBackReceipt({ commonDir, item, receipt }, io, 'win32');

      expect(events).toEqual(['file-open', 'file-write', 'file-fsync', 'file-close', 'rename']);
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe(`${JSON.stringify(receipt)}\n`);
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('propagates a receipt file-fsync failure without making the final receipt visible', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'runner-receipt-durable-failure-'));
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const { io, events } = instrumentedIo(receiptPath, { failFileFsync: true });

    try {
      expect(() => writeHandedBackReceipt({ commonDir, item, receipt }, io, 'darwin')).toThrow(
        'injected file fsync failure',
      );
      expect(events).toEqual(['file-open', 'file-write', 'file-fsync', 'file-close']);
      expect(fs.existsSync(receiptPath)).toBe(false);
    } finally {
      await removeFixture(commonDir);
    }
  });
});
