import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 group G5 (plan section 1, "scripts/runner/stop-class.mjs") — the
 * item-f survivor-class table as a pure decision function. This module does
 * not exist yet; every test here imports it fresh, inside the test body, so
 * one missing-module failure never hides the others.
 *
 * Pinned surface this file requires:
 *   stopClassOf(checkResult: object | null, { interrupted: boolean }) ->
 *     { class: 'clean-unknown' | 'found-reaped' | 'stop' | 'no-report'
 *             | 'interrupted',
 *       action: 'continue' | 'hold-item' | 'stop-runner' }
 *
 * `checkResult` is the shape `check-run.mjs` writes as a `check-result`
 * event: `{ schema, name, command, outcome, exitCode, signal, timedOut,
 * failedTests, stop?, survivors? }`, where `survivors` (present only under
 * `--grace`) is `{ after, status: 'found' | 'unknown', pids, reaped,
 * remaining, processGroupEmpty: boolean | null, outputFileScan: 'complete'
 * | 'unavailable' | 'failed', reason }` — field names read from
 * `check-run.mjs`'s own `reportSurvivors` (`pids`/`reaped`/`remaining`/
 * `processGroupEmpty`/`outputFileScan`). Every fixture below is hand-written
 * to that shape, independent of `stopClassOf`'s own (not yet written)
 * implementation, isolating exactly one item-f condition per test so that
 * weakening any single rule in the table turns the matching test red.
 *
 * Design-note v2 item f table (RP-619.md):
 *   clean-unknown        | group empty, scan complete, no holders   | continue
 *   found, all reaped    | group empty                              | HOLD the item only
 *   stop                 | found w/ any pid alive, group not empty, | stop the runner
 *                         | or unknown w/ scan unavailable/failed    |
 *   no-report            | a normal exit with no report              | journaled (fail-closed: hold-item)
 *   interrupted          | runner interrupt: immediate kill, no report | interrupted, HOLD
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const stopClassModuleUrl = pathToFileURL(path.join(runnerDir, 'stop-class.mjs')).href;
const load = () => import(stopClassModuleUrl);

/** A check-result record with no `survivors` key at all (no `--grace`, or the scan never ran). */
const baseCheckResult = (overrides: Record<string, unknown> = {}) => ({
  schema: 1,
  name: 'dod-0',
  command: '/bin/sh -c true',
  outcome: 'pass',
  exitCode: 0,
  signal: null,
  timedOut: false,
  failedTests: [],
  ...overrides,
});

const survivors = (overrides: Record<string, unknown>) => ({
  after: 'exit',
  status: 'unknown',
  pids: [],
  reaped: [],
  remaining: [],
  processGroupEmpty: true,
  outputFileScan: 'complete',
  reason: 'no process was found holding this run’s capture files',
  ...overrides,
});

describe('RP-619 G5 — stopClassOf: clean-unknown continues', () => {
  it('clean-unknown — group empty, scan complete, no holders — continues', async () => {
    const { stopClassOf } = await load();

    const checkResult = baseCheckResult({
      survivors: survivors({
        status: 'unknown',
        processGroupEmpty: true,
        outputFileScan: 'complete',
        pids: [],
      }),
    });

    expect(stopClassOf(checkResult, { interrupted: false })).toEqual({
      class: 'clean-unknown',
      action: 'continue',
    });
  });
});

describe('RP-619 G5 — stopClassOf: found with every pid reaped and the group empty holds the item only', () => {
  it('found with every pid reaped and the group empty holds the item only', async () => {
    const { stopClassOf } = await load();

    const checkResult = baseCheckResult({
      survivors: survivors({
        status: 'found',
        processGroupEmpty: true,
        outputFileScan: 'complete',
        pids: [4242],
        reaped: [4242],
        remaining: [],
      }),
    });

    expect(stopClassOf(checkResult, { interrupted: false })).toEqual({
      class: 'found-reaped',
      action: 'hold-item',
    });
  });
});

describe('RP-619 G5 — stopClassOf: a pid still alive stops the runner', () => {
  it('found with a pid still alive stops the runner', async () => {
    const { stopClassOf } = await load();

    // Isolates the "any pid still alive" condition: the group itself is
    // empty and the scan completed, so only `remaining` being non-empty can
    // be what drives this to `stop`.
    const checkResult = baseCheckResult({
      survivors: survivors({
        status: 'found',
        processGroupEmpty: true,
        outputFileScan: 'complete',
        pids: [4242],
        reaped: [],
        remaining: [4242],
      }),
    });

    expect(stopClassOf(checkResult, { interrupted: false })).toEqual({
      class: 'stop',
      action: 'stop-runner',
    });
  });
});

describe('RP-619 G5 — stopClassOf: an unavailable or failed scan stops the runner', () => {
  it('unknown with the scan unavailable or failed stops the runner', async () => {
    const { stopClassOf } = await load();

    // Isolates the "scan unavailable or failed" condition for each value in
    // turn: status stays `unknown`, the group stays empty, so only
    // `outputFileScan` can be what drives this to `stop`.
    for (const outputFileScan of ['unavailable', 'failed']) {
      const checkResult = baseCheckResult({
        survivors: survivors({
          status: 'unknown',
          processGroupEmpty: true,
          outputFileScan,
          pids: [],
          reaped: [],
          remaining: [],
        }),
      });

      expect(stopClassOf(checkResult, { interrupted: false })).toEqual({
        class: 'stop',
        action: 'stop-runner',
      });
    }
  });
});

describe('RP-619 G5 — stopClassOf: a normal exit with no survivor report is journaled as no-report, never silently clean', () => {
  it('a normal exit with no report is no-report and is journaled, not silently clean', async () => {
    const { stopClassOf } = await load();

    // `--grace` was never given (or the scan never ran), so the check
    // result carries no `survivors` key at all — a normal exit with nothing
    // to say about survivors. Controller decision (RP-619-plan.md, G5):
    // fail-closed, so this is never read as `clean-unknown`'s `continue`.
    const checkResult = baseCheckResult();
    expect(checkResult).not.toHaveProperty('survivors');

    expect(stopClassOf(checkResult, { interrupted: false })).toEqual({
      class: 'no-report',
      action: 'hold-item',
    });
  });
});

describe('RP-619 G5 — stopClassOf: an interrupted attempt holds the item regardless of any check result', () => {
  it('a runner interrupt is interrupted and holds the item', async () => {
    const { stopClassOf } = await load();

    // `interrupted: true` wins over whatever `checkResult` says — including
    // a `checkResult` shaped like the clean `continue` case — because an
    // immediate kill under a runner interrupt never got far enough to
    // produce a trustworthy survivor report of its own. `checkResult` is
    // also tried as `null` (no check even started), the realistic case for
    // an interrupt that lands before any check ran.
    const cleanLookingResult = baseCheckResult({
      survivors: survivors({
        status: 'unknown',
        processGroupEmpty: true,
        outputFileScan: 'complete',
        pids: [],
      }),
    });

    expect(stopClassOf(cleanLookingResult, { interrupted: true })).toEqual({
      class: 'interrupted',
      action: 'hold-item',
    });
    expect(stopClassOf(null, { interrupted: true })).toEqual({
      class: 'interrupted',
      action: 'hold-item',
    });
  });
});

describe('RP-619 G5 — stopClassOf: a group that is not empty stops the runner', () => {
  it('a group that is not empty stops the runner', async () => {
    const { stopClassOf } = await load();

    // Isolates the "group not empty" condition: status is `unknown`, the
    // scan completed and found no holders, so only `processGroupEmpty:
    // false` can be what drives this to `stop`.
    const checkResult = baseCheckResult({
      survivors: survivors({
        status: 'unknown',
        processGroupEmpty: false,
        outputFileScan: 'complete',
        pids: [],
        reaped: [],
        remaining: [],
      }),
    });

    expect(stopClassOf(checkResult, { interrupted: false })).toEqual({
      class: 'stop',
      action: 'stop-runner',
    });
  });
});

describe('RP-619 r4 C4 — stopClassOf is an allow-list: a malformed or unrecognised survivor shape never continues', () => {
  it('one row per malformed shape — none of them is clean-unknown/continue', async () => {
    const { stopClassOf } = await load();

    const rows: Array<[string, Record<string, unknown>]> = [
      // An empty survivors object: no status, no scan, no group answer.
      ['empty survivors object', {}],
      // A null processGroupEmpty is neither proven empty nor proven unsafe.
      [
        'null processGroupEmpty',
        survivors({ status: 'unknown', processGroupEmpty: null, outputFileScan: 'complete' }),
      ],
      // A missing outputFileScan is not the same fact as 'complete'.
      [
        'missing outputFileScan',
        survivors({ status: 'unknown', processGroupEmpty: true, outputFileScan: undefined }),
      ],
      // An unrecognised outputFileScan value is not 'complete' either.
      [
        'unknown outputFileScan value',
        survivors({ status: 'unknown', processGroupEmpty: true, outputFileScan: 'mystery-scan' }),
      ],
      // A missing status.
      [
        'missing status',
        survivors({ status: undefined, processGroupEmpty: true, outputFileScan: 'complete' }),
      ],
      // An unrecognised status value (neither 'found' nor 'unknown').
      [
        'unknown status value',
        survivors({
          status: 'mystery-status',
          processGroupEmpty: true,
          outputFileScan: 'complete',
        }),
      ],
    ];

    for (const [label, survivorsShape] of rows) {
      const checkResult = baseCheckResult({ survivors: survivorsShape });
      const result = stopClassOf(checkResult, { interrupted: false });
      expect
        .soft(
          result,
          `row "${label}" must not be read as clean-unknown/continue: got ${JSON.stringify(result)}`,
        )
        .not.toEqual({ class: 'clean-unknown', action: 'continue' });
    }
  });
});
