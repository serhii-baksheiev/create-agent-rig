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
  if (survivors === null || typeof survivors !== 'object') {
    return { class: 'stop', action: 'stop-runner' };
  }

  // RP-619 r4 C4: an ALLOW-list, not a deny-list. Only the exact clean shape
  // — the group positively confirmed empty, the scan positively confirmed
  // complete, and no pid proven still alive — may continue past this gate.
  // Anything missing, malformed or merely unrecognised stops the runner
  // instead of being read as "not proven unsafe, so safe".
  const remaining = Array.isArray(survivors.remaining) ? survivors.remaining : null;
  const pidProvenAlive = remaining === null || remaining.length > 0;
  const groupProvenEmpty = survivors.processGroupEmpty === true;
  const scanProvenComplete = survivors.outputFileScan === 'complete';

  if (pidProvenAlive || !groupProvenEmpty || !scanProvenComplete) {
    return { class: 'stop', action: 'stop-runner' };
  }

  if (survivors.status === 'found') {
    return { class: 'found-reaped', action: 'hold-item' };
  }

  if (survivors.status === 'unknown') {
    return { class: 'clean-unknown', action: 'continue' };
  }

  // A `status` that is neither of the two recognised values (missing or
  // unrecognised) is unverifiable, never a silent `continue`.
  return { class: 'stop', action: 'stop-runner' };
}
