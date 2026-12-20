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

  it('RP-619 r4 C2 — accepts a resumed write of the SAME receipt, and still refuses a different one', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-writer-resume-'));
    const commonDir = path.join(parent, 'common');
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const receipt = { branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) };

    try {
      // First write succeeds (normal case).
      writeHandedBackReceipt({ commonDir, item, receipt });
      // Simulates a kill right after `writeReceipt`, then a re-run of the
      // SAME hand-back: writing the identical item/branch/head again must
      // complete, not refuse forever.
      expect(() => writeHandedBackReceipt({ commonDir, item, receipt })).not.toThrow();
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe(`${JSON.stringify(receipt)}\n`);

      // A DIFFERENT receipt for the same item (foreign/mismatched) must
      // still be refused, never silently replacing the resumable one.
      const different = { branch: 'runner/RP-619-owned', headSha: 'b'.repeat(40) };
      expect(() => writeHandedBackReceipt({ commonDir, item, receipt: different })).toThrow();
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe(`${JSON.stringify(receipt)}\n`);
    } finally {
      await removeFixture(parent);
    }
  });

  // RP-619 R5 K4(a) (decision D2, c25792): one hand-back per item. A second
  // hand-back for a DIFFERENT branch (not merely a different head on the
  // same branch) must be refused, and the refusal must name the existing
  // receipt's path and tell the owner to remove it after confirming the
  // earlier branch is resolved — never a bare "already exists" with no
  // actionable path.
  it('RP-619 r5 K4(a) — refuses a second hand-back for a different branch, naming the existing receipt path', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-writer-rekey-'));
    const commonDir = path.join(parent, 'common');
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const receipt = { branch: 'runner/RP-619-owned-first', headSha: 'a'.repeat(40) };
    const laterCycle = { branch: 'runner/RP-619-owned-second', headSha: 'b'.repeat(40) };

    try {
      writeHandedBackReceipt({ commonDir, item, receipt });

      let caught: Error | null = null;
      try {
        writeHandedBackReceipt({ commonDir, item, receipt: laterCycle });
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).not.toBeNull();
      expect(caught!.message).toContain(receiptPath);
      expect(caught!.message).toMatch(/remove/i);
      expect(caught!.message).toMatch(/resolved/i);
      // The refused write must never replace the existing receipt.
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe(`${JSON.stringify(receipt)}\n`);
    } finally {
      await removeFixture(parent);
    }
  });

  // RP-619 R5 K4(b): the stated manual recovery for the refusal above — once
  // the owner removes the stale receipt file, the hand-back for the new
  // cycle succeeds normally. No re-keying: this is a fresh write into an
  // absent path, the same case the "never overwrites" and "resumed write"
  // tests already cover for a single cycle.
  it('RP-619 r5 K4(b) — after the existing receipt is removed, the hand-back for a new branch succeeds', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-writer-rekey-recovery-'));
    const commonDir = path.join(parent, 'common');
    const item = 'RP-619';
    const receiptPath = path.join(commonDir, 'rig-runner', 'handed-back', `${item}.json`);
    const { writeHandedBackReceipt } = await import(
      `${checkoutUrl}?${Date.now()}-${Math.random()}`
    );
    const receipt = { branch: 'runner/RP-619-owned-first', headSha: 'a'.repeat(40) };
    const laterCycle = { branch: 'runner/RP-619-owned-second', headSha: 'b'.repeat(40) };

    try {
      writeHandedBackReceipt({ commonDir, item, receipt });
      expect(() => writeHandedBackReceipt({ commonDir, item, receipt: laterCycle })).toThrow();

      // The owner's manual recovery: remove the stale receipt file.
      await rm(receiptPath);

      expect(() => writeHandedBackReceipt({ commonDir, item, receipt: laterCycle })).not.toThrow();
      await expect(readFile(receiptPath, 'utf8')).resolves.toBe(`${JSON.stringify(laterCycle)}\n`);
    } finally {
      await removeFixture(parent);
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

  it('RP-619 r4 C6 (pin, not new behaviour) — does not trust a receipt reached through a symlinked rig-runner ancestor', async () => {
    // Characterisation test: `readHandedBackReceipt`'s existing
    // `receiptDirectoriesAreSafe(dirname(dir), dir, ...)` call already
    // checks the GRANDPARENT (`rig-runner`) as well as the parent
    // (`handed-back`) — the test above only ever symlinked the parent. This
    // pins the untested half of that same check; it must fail if the
    // `dirname(dir)` half of that check is ever dropped.
    const parent = await mkdtemp(path.join(tmpdir(), 'runner-receipt-reader-rig-runner-symlink-'));
    const commonDir = path.join(parent, 'common');
    const outside = path.join(parent, 'outside');
    const item = 'RP-619';
    const { readHandedBackReceipt } = await import(`${checkoutUrl}?${Date.now()}-${Math.random()}`);

    try {
      await mkdir(commonDir, { recursive: true });
      await mkdir(path.join(outside, 'handed-back'), { recursive: true });
      await writeFile(
        path.join(outside, 'handed-back', `${item}.json`),
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) }),
        'utf8',
      );
      // The symlink sits one level ABOVE the handed-back test above:
      // `rig-runner` itself, not `rig-runner/handed-back`.
      await symlink(outside, path.join(commonDir, 'rig-runner'));

      expect(readHandedBackReceipt({ commonDir, item })).toBeNull();
    } finally {
      await removeFixture(parent);
    }
  });
});
