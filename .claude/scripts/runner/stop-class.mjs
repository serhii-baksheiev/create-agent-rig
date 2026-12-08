/**
 * The item-f survivor-class table as a pure decision function (RP-619 plan
 * section 1, group G5). Reads the `check-result` event shape `check-run.mjs`
 * writes — specifically its `survivors` field (`reportSurvivors`'s own
 * `pids`/`reaped`/`remaining`/`processGroupEmpty`/`outputFileScan`).
 *
 * Pinned by `test/template/runner-stop-class.test.ts` (absent in a
 * generated rig):
 *   › "clean-unknown — group empty, scan complete, no holders — continues"
 *   › "found with every pid reaped and the group empty holds the item only"
 *   › "found with a pid still alive stops the runner"
 *   › "unknown with the scan unavailable or failed stops the runner"
 *   › "a normal exit with no report is no-report and is journaled, not
 *     silently clean"
 *   › "a runner interrupt is interrupted and holds the item"
 *   › "a group that is not empty stops the runner"
 */

/**
 * @param {{ survivors?: { status: 'found' | 'unknown', remaining: unknown[],
 *   processGroupEmpty: boolean | null, outputFileScan: string } } | null} checkResult
 * @param {{ interrupted: boolean }} options
 * @returns {{ class: 'clean-unknown' | 'found-reaped' | 'stop' | 'no-report'
 *   | 'interrupted', action: 'continue' | 'hold-item' | 'stop-runner' }}
 */
export function stopClassOf(checkResult, { interrupted }) {
  if (interrupted) {
    return { class: 'interrupted', action: 'hold-item' };
  }

  if (checkResult === null || typeof checkResult !== 'object' || !('survivors' in checkResult)) {
    return { class: 'no-report', action: 'hold-item' };
  }

  const survivors = checkResult.survivors;

  const scanFailed =
    survivors.outputFileScan === 'unavailable' || survivors.outputFileScan === 'failed';
  const pidStillAlive = Array.isArray(survivors.remaining) && survivors.remaining.length > 0;
  const groupNotEmpty = survivors.processGroupEmpty === false;

  if (pidStillAlive || groupNotEmpty || scanFailed) {
    return { class: 'stop', action: 'stop-runner' };
  }

  if (survivors.status === 'found') {
    return { class: 'found-reaped', action: 'hold-item' };
  }

  return { class: 'clean-unknown', action: 'continue' };
}
