/**
 * Recovery and hand-back boundaries: `recoverAttempt` reconciles an attempt
 * at start-up without ever touching a container on a `hold` verdict, and
 * `archiveAttempt` archives a bundle before its clone is ever removed.
 *
 * Pinned by `test/template/runner-recovery.test.ts` (absent in a generated
 * rig):
 *   › "a live, registered check-run process reconciles to HOLD, and the
 *     runtime is never asked to stop or rm anything"
 *   › "a registration gap (phase p2, no registration) reconciles to HOLD,
 *     and the runtime is never asked to stop or rm anything"
 *   › "archives a matching copy under state/archive/ and only then removes
 *     clone/"
 *   › "keeps clone/ AND the source bundle when the archived copy fails to
 *     confirm, and names the failure"
 *   › "never removes clone/ or the source bundle before the archive step
 *     confirms"
 *
 * `recoverAttempt` delegates to `attempts.mjs`'s own `reconcile`, which
 * already decides both HOLD cases above, and adds exactly one contract: a
 * `hold` verdict never asks `runtime` to `stop` or `rm` anything. This
 * implementation never calls `runtime` for any verdict at all, so the
 * contract holds vacuously rather than by a branch that checks the verdict
 * first — `runtime` is accepted so a future caller can pass one, and what a
 * non-`hold` verdict (`interrupted`, `absent`) does with it is open, not
 * decided here.
 *
 * `archiveAttempt` copies `bundle` into `<stateDir>/archive/<token>.bundle`,
 * fsyncs the copy, then re-reads both the archived copy and the source
 * bundle from disk and compares their hashes. `afterStep(step, info)` is
 * called once each step's own effect has landed — the same kill-seam shape
 * `HANDBACK_STEPS` already uses in `runner.mjs`: a step that did not
 * complete never fires its own `afterStep`. On a hash mismatch, 'confirm'
 * never fires, `clone` is never removed, and the source bundle is left
 * exactly as it was; the archived copy is also left as written (clone and
 * bundle are what the caller is told are safe, not the corrupted archive).
 * `token` is used as a filename without validation, and an existing archive
 * at the same path is overwritten — neither is pinned by a test, so neither
 * is refused here.
 */
import { createHash } from 'node:crypto';
import { open, copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { reconcile } from './attempts.mjs';

export const recoverAttempt = async ({ commonDir, item, now, isAlive }) =>
  reconcile({ commonDir, item, now, isAlive });

const sha256OfFile = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

export const archiveAttempt = async ({
  stateDir,
  token,
  bundle,
  clone,
  afterStep = async () => {},
}) => {
  const archiveDir = path.join(stateDir, 'archive');
  await mkdir(archiveDir, { recursive: true });
  const archivePath = path.join(archiveDir, `${token}.bundle`);

  await copyFile(bundle, archivePath);
  const fd = await open(archivePath, 'r+');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
  await afterStep('copy', { archivePath, bundle, clone });

  const [sourceHash, archivedHash] = await Promise.all([
    sha256OfFile(bundle),
    sha256OfFile(archivePath),
  ]);
  if (sourceHash !== archivedHash) {
    return {
      archived: false,
      reason: `archived copy at ${archivePath} does not match the source bundle's hash`,
      archivePath,
    };
  }
  await afterStep('confirm', { archivePath, bundle, clone });

  await rm(clone, { recursive: true, force: true });
  await afterStep('remove-clone', { archivePath, bundle, clone });

  return { archived: true, archivePath };
};
