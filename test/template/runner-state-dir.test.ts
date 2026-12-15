import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 S7 (plan section "S7. Config, state directory, platform"; design
 * note v8 §1.3 "Directories", §14.1 "A runner lock on the state directory")
 * — the runner-owned `<state>` directory: per checkout, keyed by the sha256
 * of the checkout's REALPATH (never its raw, possibly-symlinked argument),
 * outside every checkout, mode 0700. This module does not exist yet; every
 * test here imports it fresh inside the `it`, so a missing-export failure
 * never hides another test (owner decision RP-662, c25753: a
 * missing-implementation Red is valid).
 *
 * Pinned surface this file requires:
 *   ensureRunnerStateDir({ checkoutRoot, base }) -> Promise<string>
 *     creates and returns `<base>/<sha256(realpath(checkoutRoot))>`
 *     (mode 0700), never a path inside the checkout. `base` is injected so
 *     no test ever touches the real home directory; production chooses its
 *     own real default when `base` is omitted (not exercised here).
 *
 * Independent oracle: the expected hash is computed here with a second,
 * separately-written `createHash('sha256')` call over the checkout's own
 * realpath — never read back from the function under test — so the test
 * cannot be satisfied merely by the production code checking its own work.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const runnerModuleUrl = pathToFileURL(path.join(runnerDir, 'runner.mjs')).href;
const load = () => import(runnerModuleUrl);

/** No POSIX symlinks or mode bits with the same meaning on win32; the
 * runner layer is POSIX/macOS-only by design (v8 §1.2, §15.4 "Platform"),
 * matching the existing `runner-mirror.test.ts` and `runner-cli.test.ts`
 * convention of skipping runner-layer tests there. */
const WIN32_REASON =
  'runner state-dir keying checks POSIX mode bits (0700) and a real symlink; ' +
  'the runner layer is POSIX/macOS-only by design (v8 §1.2, §15.4 "Platform")';

describe('RP-619 S7 — ensureRunnerStateDir keys <state> on the checkout realpath, outside the checkout', () => {
  it('returns a 0700 directory under the injected base, named by sha256(realpath(checkout)) rather than the raw symlinked path, and never inside the checkout', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const { ensureRunnerStateDir } = await load();

    const scratch = await mkdtemp(path.join(tmpdir(), 'runner-state-dir-'));
    try {
      const checkoutRoot = path.join(scratch, 'real-checkout');
      const linkedCheckout = path.join(scratch, 'linked-checkout');
      const base = path.join(scratch, 'injected-base');
      await mkdir(checkoutRoot, { recursive: true });
      await symlink(checkoutRoot, linkedCheckout, 'dir');

      const realCheckoutPath = await realpath(checkoutRoot);
      const expectedHash = createHash('sha256').update(realCheckoutPath).digest('hex');

      // Call through the SYMLINKED path, not the real one, so an
      // implementation that hashes its raw argument instead of the
      // realpath would produce a different (wrong) digest.
      const stateDir = await ensureRunnerStateDir({ checkoutRoot: linkedCheckout, base });

      expect(path.basename(stateDir)).toBe(expectedHash);
      expect(path.dirname(path.resolve(stateDir))).toBe(path.resolve(base));

      const resolvedState = path.resolve(stateDir);
      const resolvedCheckout = path.resolve(realCheckoutPath);
      expect(resolvedState).not.toBe(resolvedCheckout);
      expect(resolvedState.startsWith(`${resolvedCheckout}${path.sep}`)).toBe(false);
      expect(resolvedCheckout.startsWith(`${resolvedState}${path.sep}`)).toBe(false);

      const info = await stat(stateDir);
      expect(info.isDirectory()).toBe(true);
      expect(info.mode & 0o777).toBe(0o700);
    } finally {
      await removeFixture(scratch);
    }
  });

  it('refuses a base whose REALPATH lies inside the checkout, even though the raw base path is lexically outside it', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const { ensureRunnerStateDir } = await load();

    const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'runner-state-dir-escape-')));
    try {
      const checkoutRoot = path.join(scratch, 'real-checkout');
      // The directory a malicious/misconfigured `base` symlink will
      // resolve into. It stays empty throughout: the independent oracle
      // below is "nothing was ever created in here", not a re-read of
      // whatever the function under test claims to have done.
      const innerTarget = path.join(checkoutRoot, 'inner-base-target');
      await mkdir(innerTarget, { recursive: true });

      // `base` itself sits lexically OUTSIDE the checkout (a sibling of
      // `scratch`'s own contents), but it is a symlink whose REALPATH
      // resolves back inside the checkout. Only a check that resolves
      // `base` before comparing it against the checkout can catch this;
      // a lexical/string comparison of the raw argument cannot.
      const base = path.join(scratch, 'base-symlink-into-checkout');
      await symlink(innerTarget, base, 'dir');

      await expect(ensureRunnerStateDir({ checkoutRoot, base })).rejects.toThrow(
        /inside the checkout/i,
      );

      // Independent oracle: read the real directory the symlink points
      // at directly, never through the function's own return value —
      // it must still be empty, proving no state directory was created
      // inside the checkout before the refusal.
      const innerEntries = await readdir(innerTarget);
      expect(innerEntries).toEqual([]);
    } finally {
      await removeFixture(scratch);
    }
  });
});
