import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 PR3b receipt trust boundary. A hand-back receipt admits exactly one
 * previously owned branch at exactly one commit, so malformed bytes must never
 * become an exclusion from duplicate-work.
 */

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

describe('RP-619 receipt security', () => {
  it('reads only the exact receipt schema and fails closed for malformed, foreign, unsafe, or ambiguous bytes', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'runner-receipt-security-'));
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { readHandedBackReceipt } = await import(`${checkoutUrl}?${Date.now()}-${Math.random()}`);
    const headSha = 'a'.repeat(40);
    const invalid = [
      '{not json',
      'null',
      '[]',
      JSON.stringify({ branch: 'runner/RP-619-owned', headSha, extra: true }),
      JSON.stringify({ branch: '../outside', headSha }),
      JSON.stringify({ branch: 'runner/RP-620-owned', headSha }),
      JSON.stringify({ branch: 'runner/RP-619-owned', headSha: 'not-a-sha' }),
    ];

    try {
      await mkdir(path.dirname(receiptPath), { recursive: true });
      for (const text of invalid) {
        await writeFile(receiptPath, text, 'utf8');
        const outcome = (() => {
          try {
            return readHandedBackReceipt({ commonDir, item });
          } catch {
            return 'threw';
          }
        })();
        expect.soft(outcome).toBeNull();
      }

      await writeFile(
        receiptPath,
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha }),
        'utf8',
      );
      expect(readHandedBackReceipt({ commonDir, item })).toEqual({
        branch: 'runner/RP-619-owned',
        headSha,
      });

      const foreign = path.join(commonDir, 'foreign-receipt.json');
      await writeFile(foreign, JSON.stringify({ branch: 'runner/RP-619-owned', headSha }), 'utf8');
      await rm(receiptPath);
      await link(foreign, receiptPath);
      expect.soft(readHandedBackReceipt({ commonDir, item })).toBeNull();
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('never overwrites an existing malformed receipt while writing', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-writer-security-'));
    const commonDir = path.join(parent, 'common');
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const receipt = { branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) };

    try {
      await mkdir(path.dirname(receiptPath), { recursive: true });
      await writeFile(receiptPath, '{foreign malformed receipt', 'utf8');
      await expect(() => writeHandedBackReceipt({ commonDir, item, receipt })).toThrow();
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe('{foreign malformed receipt');
    } finally {
      await removeFixture(parent);
    }
  });

  it('refuses a symlinked receipt ancestor and writes no receipt outside its common directory', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-writer-symlink-'));
    const commonDir = path.join(parent, 'common');
    const outside = path.join(parent, 'outside');
    const item = 'RP-619';
    const receipt = { branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) };
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );

    try {
      await mkdir(commonDir, { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(outside, path.join(commonDir, 'rig-runner'));
      await expect(() => writeHandedBackReceipt({ commonDir, item, receipt })).toThrow();
      await expect(
        readFile(path.join(outside, 'handed-back', `${item}.json`), 'utf8'),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await removeFixture(parent);
    }
  });

  it('refuses a symlinked handed-back receipt directory and writes no receipt outside its common directory', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-writer-handed-back-symlink-'));
    const commonDir = path.join(parent, 'common');
    const outside = path.join(parent, 'outside');
    const item = 'RP-619';
    const receipt = { branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) };
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );

    try {
      await mkdir(path.join(commonDir, 'rig-runner'), { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(outside, path.join(commonDir, 'rig-runner', 'handed-back'));

      await expect(() => writeHandedBackReceipt({ commonDir, item, receipt })).toThrow();
      await expect(readFile(path.join(outside, `${item}.json`), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await removeFixture(parent);
    }
  });

  it('does not trust a receipt reached through a symlinked handed-back directory', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-reader-handed-back-symlink-'));
    const commonDir = path.join(parent, 'common');
    const outside = path.join(parent, 'outside');
    const item = 'RP-619';
    const { readHandedBackReceipt } = await import(`${checkoutUrl}?${Date.now()}-${Math.random()}`);

    try {
      await mkdir(path.join(commonDir, 'rig-runner'), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(
        path.join(outside, `${item}.json`),
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) }),
        'utf8',
      );
      await symlink(outside, path.join(commonDir, 'rig-runner', 'handed-back'));

      expect(readHandedBackReceipt({ commonDir, item })).toBeNull();
    } finally {
      await removeFixture(parent);
    }
  });
});
