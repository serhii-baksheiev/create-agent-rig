import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { modeBitsDeny, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-618 — `runner.mjs`'s own selection restriction (design note v2, item c:
 * "It lists items through adapter.listEligible plus the pure core selection
 * ..., restricted to runner-owned") and its hand-back command (same item,
 * last bullet): each step safe if the process is killed after it.
 *
 * Neither export exists yet; every test loads the module fresh inside the
 * `it`, so the whole file reports one missing-module failure per test rather
 * than one failure at collection.
 *
 * The pinned surface:
 *   RUNNER_OWNED_LABEL = 'runner-owned'
 *   runnerEligible(ticket) -> boolean                 // labels.includes(RUNNER_OWNED_LABEL)
 *   HANDBACK_STEPS = ['journal', 'prove-no-live-effect', 'remove-label', 'delete-record']
 *   handBack(ctx, ports) -> steps through HANDBACK_STEPS in order, calling
 *     ports.afterStep(stepName) once each step's own work is done (the kill
 *     seam this file uses), then ports.journal / ports.proveNoLiveEffect /
 *     ports.removeLabel / ports.deleteRecord for the step's actual effect.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerModuleUrl = pathToFileURL(path.join(scriptsDir, 'runner', 'runner.mjs')).href;
const coreModuleUrl = pathToFileURL(path.join(scriptsDir, 'queue', 'core.mjs')).href;
const loadRunner = () => import(runnerModuleUrl);
const loadCore = () => import(coreModuleUrl);

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

describe('RP-618 — the runner side of "only the topic label `runner` is neither rejected by 1.x nor eligible for the runner"', () => {
  it('runnerEligible is true for runner-owned and false for the bare topic label runner', async () => {
    const { runnerEligible, RUNNER_OWNED_LABEL } = await loadRunner();
    expect(RUNNER_OWNED_LABEL).toBe('runner-owned');
    expect(runnerEligible({ labels: ['runner-owned'] })).toBe(true);
    expect(runnerEligible({ labels: ['runner'] })).toBe(false);
    expect(runnerEligible({ labels: [] })).toBe(false);
  });
});

describe('RP-618 acceptance 5 — hand-back killed after each step leaves no state in which both selectors accept the item', () => {
  type Acknowledgement = { ok: boolean };

  const newCommonDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rig-runner-handback-'));
    tempRoots.push(dir);
    return dir;
  };

  const recordPathFor = (commonDir: string, item: string) =>
    path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);

  const plantRecord = async (commonDir: string, item: string): Promise<void> => {
    const file = recordPathFor(commonDir, item);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ token: 'tok', item }));
  };

  // The four step names, written as a literal rather than read from
  // production's own `HANDBACK_STEPS` — this file's kill points must stay
  // meaningful even if that export were wrong or missing.
  const STEPS = ['journal', 'prove-no-live-effect', 'remove-label', 'delete-record'];

  /**
   * Hand-written stubs for the ports hand-back drives through injection —
   * the tracker label and the journal/comment sink. The attempt RECORD file
   * is never faked through a port: `handBack` is expected to delete it
   * itself (directly, by `commonDir`/`item`), so this file observes that
   * deletion with plain `existsSync` on the real path, the same
   * module-independence `queue-runner-refusal.test.ts` keeps for refusal 2.
   * `afterStep` is the kill seam: it throws once the step named `killAt` has
   * completed, standing in deterministically for "the process was killed
   * right there" — never a real `SIGKILL` (RP-618 brief's own call).
   */
  const stubs = (killAt: string | null) => {
    const labels: string[] = ['runner-owned'];
    const journalCalls: Array<Record<string, unknown>> = [];
    let posted: { branch: string; headSha: string } | null = null;
    const afterStep = (step: string) => {
      if (step === killAt) throw new Error(`killed after ${step}`);
    };
    return {
      ports: {
        journal: (entry: Record<string, unknown>) => {
          journalCalls.push(entry);
        },
        proveNoLiveEffect: (): {
          checkRunPidDead: boolean;
          flagCleared: boolean;
          // Widened to admit the D6 case (branchHead: undefined).
          branchHead: string | null | undefined;
        } => ({
          checkRunPidDead: true,
          flagCleared: true,
          branchHead: 'deadbeef',
        }),
        removeLabel: (): Acknowledgement | Promise<Acknowledgement> => {
          const i = labels.indexOf('runner-owned');
          if (i >= 0) labels.splice(i, 1);
          return { ok: true };
        },
        postComment: (
          branch: string,
          headSha: string,
        ): Acknowledgement | Promise<Acknowledgement> => {
          posted = { branch, headSha };
          return { ok: true };
        },
        // RP-619 PR3b: receipt persistence is an ownership boundary. Existing
        // kill-point cases model a durable successful receipt unless a test
        // replaces this port explicitly.
        writeReceipt: () => {},
        afterStep,
      },
      labels,
      journalCalls,
      getPosted: () => posted,
    };
  };

  // One literal (label, record) pair per kill point — 0 is killed before
  // `journal`'s own effect lands, 4 is a full, uninterrupted run. These are
  // read from the SAME two independent facts selection actually uses — the
  // label (via `core.mjs`'s own `lifecycleOf`, the refusal-1 mechanism) and
  // the record file's existence on disk (refusal 2, read with plain `fs`,
  // never through whatever `attempts.mjs` becomes) — never from `handBack`'s
  // own bookkeeping, so a hand-back that merely THINKS it cleared the label
  // cannot pass this check. A generic "not both true" check alone would be
  // vacuous here, since 1.x needs the label ABSENT and the runner needs it
  // PRESENT — so the two can never both be true on the label dimension
  // alone; the row that is not vacuous is kill point 3, where the record
  // is what still has to carry the refusal once the label is already gone.
  const EXPECTED_BY_KILL_POINT: Record<number, { label: boolean; record: boolean }> = {
    0: { label: true, record: true },
    1: { label: true, record: true },
    2: { label: true, record: true },
    3: { label: false, record: true },
    4: { label: false, record: false },
  };

  it.each([0, 1, 2, 3, 4])(
    'kill point %i: the exact (label, record) pair, and never both selectors accepting',
    async (killAt) => {
      const { handBack } = await loadRunner();
      const { lifecycleOf } = await loadCore();
      const commonDir = await newCommonDir();
      const item = `IT-${killAt}`;
      await plantRecord(commonDir, item);
      const killStep = killAt === 0 ? STEPS[0] : STEPS[killAt - 1];
      const { ports, labels } = stubs(killAt === 0 ? '__before_any_step__' : (killStep ?? null));

      if (killAt === 0) {
        // Nothing has run at all — nothing to invoke; the planted record and
        // the initial label are the whole state.
      } else {
        await expect(
          handBack({ commonDir, item, branch: `runner/${item}`, token: 'tok' }, ports),
        ).rejects.toThrow();
      }

      const labelPresent = labels.includes('runner-owned');
      const recordExists = existsSync(recordPathFor(commonDir, item));
      const expected = EXPECTED_BY_KILL_POINT[killAt]!;
      expect({ label: labelPresent, record: recordExists }).toEqual(expected);

      const oneXAccepts =
        !lifecycleOf(labelPresent ? ['runner-owned'] : []).parked && !recordExists;
      const runnerAccepts = labelPresent && !recordExists;
      expect(oneXAccepts && runnerAccepts).toBe(false);
    },
  );

  // RP-618 step 2, "prove no live effect": a live effect found there must
  // STOP the hand-back outright, not merely be noted. Three independent
  // shapes of "live" — the check-run pid alive, the flag not cleared, the
  // branch head unknown — each gets its own case, so a fix for one cannot
  // look like it covers the other two.
  const LIVE_EFFECTS: Array<{
    checkRunPidDead: boolean;
    flagCleared: boolean;
    branchHead: string | null;
  }> = [
    { checkRunPidDead: false, flagCleared: true, branchHead: 'deadbeef' },
    { checkRunPidDead: true, flagCleared: false, branchHead: 'deadbeef' },
    { checkRunPidDead: true, flagCleared: true, branchHead: null },
  ];

  it.each(LIVE_EFFECTS)(
    'a live effect ($checkRunPidDead, $flagCleared, $branchHead) stops hand-back: label and record stay, nothing posted',
    async (liveEffect) => {
      const { handBack } = await loadRunner();
      const commonDir = await newCommonDir();
      const item = 'IT-live';
      await plantRecord(commonDir, item);
      const { ports, labels, getPosted, journalCalls } = stubs(null);
      ports.proveNoLiveEffect = () => liveEffect;

      const result = await handBack(
        { commonDir, item, branch: `runner/${item}`, token: 'tok' },
        ports,
      );

      expect(result.ok).toBe(false);
      expect(result.reason).toBe('live-effect');
      // Step 1 (journal) still ran — the record still blocks 1.x either way —
      // but nothing past step 2 did.
      expect(journalCalls).toHaveLength(1);
      expect(labels).toContain('runner-owned');
      expect(existsSync(recordPathFor(commonDir, item))).toBe(true);
      expect(getPosted()).toBeNull();
    },
  );

  // Controller decision D6: the live-effect proof requires `branchHead` to be
  // a non-empty sha STRING — `undefined` (a `git rev-parse` failure mapped to
  // `undefined`, or a field-name slip) must stop hand-back exactly as `null`
  // already does. Today's `liveEffect.branchHead !== null` passes `undefined`
  // through, unlike the two `=== true` conjuncts beside it — this is the new
  // row the existing `LIVE_EFFECTS` table (which covers `null` only) does not
  // pin.
  it('a branchHead of undefined stops hand-back exactly like null: label and record untouched, nothing posted', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-undefined-head';
    await plantRecord(commonDir, item);
    const { ports, labels, getPosted, journalCalls } = stubs(null);
    ports.proveNoLiveEffect = () => ({
      checkRunPidDead: true,
      flagCleared: true,
      branchHead: undefined,
    });

    const result = await handBack(
      { commonDir, item, branch: `runner/${item}`, token: 'tok' },
      ports,
    );

    expect(result.ok).toBe(false);
    expect(journalCalls).toHaveLength(1);
    expect(labels).toContain('runner-owned');
    expect(existsSync(recordPathFor(commonDir, item))).toBe(true);
    expect(getPosted()).toBeNull();
  });

  it('a full run journals attempt-stopped(hand-back), deletes the record, and posts the branch/head sha it observed', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-full';
    await plantRecord(commonDir, item);
    const { ports, getPosted, journalCalls } = stubs(null);

    await handBack({ commonDir, item, branch: `runner/${item}`, token: 'tok' }, ports);

    expect(journalCalls).toContainEqual(
      expect.objectContaining({
        kind: 'attempt-stopped',
        data: expect.objectContaining({ reason: 'hand-back' }),
      }),
    );
    // The posted sha is the one `proveNoLiveEffect` observed, not an
    // independently invented value.
    expect(getPosted()).toEqual({ branch: `runner/${item}`, headSha: 'deadbeef' });
    expect(existsSync(recordPathFor(commonDir, item))).toBe(false);
  });

  it('a rejected tracker comment acknowledgement keeps runner-owned and the attempt record', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-comment-not-acknowledged';
    await plantRecord(commonDir, item);
    const { ports, labels } = stubs(null);
    let receiptWritten = false;
    ports.postComment = async () => ({ ok: false });
    ports.writeReceipt = async () => {
      receiptWritten = true;
    };

    const outcome = await handBack(
      { commonDir, item, branch: `runner/${item}`, token: 'tok' },
      ports,
    ).then(
      (result: { ok?: boolean }) => ({ ok: result.ok === true }),
      () => ({ ok: false }),
    );

    expect(outcome.ok).toBe(false);
    expect(receiptWritten).toBe(false);
    expect(labels).toContain('runner-owned');
    expect(existsSync(recordPathFor(commonDir, item))).toBe(true);
  });

  it('a rejected runner-owned label removal acknowledgement keeps the attempt record', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-label-not-acknowledged';
    await plantRecord(commonDir, item);
    const { ports, labels } = stubs(null);
    ports.removeLabel = async () => ({ ok: false });

    const outcome = await handBack(
      { commonDir, item, branch: `runner/${item}`, token: 'tok' },
      ports,
    ).then(
      (result: { ok?: boolean }) => ({ ok: result.ok === true }),
      () => ({ ok: false }),
    );

    expect(outcome.ok).toBe(false);
    expect(labels).toContain('runner-owned');
    expect(existsSync(recordPathFor(commonDir, item))).toBe(true);
  });

  it('refuses hand-back when no receipt writer is supplied: the runner label and attempt record remain', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-receipt-required';
    await plantRecord(commonDir, item);
    const { ports, labels } = stubs(null);
    Reflect.deleteProperty(ports, 'writeReceipt');

    const outcome = await handBack(
      { commonDir, item, branch: `runner/${item}`, token: 'tok' },
      ports,
    ).then(
      (result: { ok?: boolean }) => ({ ok: result.ok === true }),
      () => ({ ok: false }),
    );

    expect(outcome.ok).toBe(false);
    expect(labels).toContain('runner-owned');
    expect(existsSync(recordPathFor(commonDir, item))).toBe(true);
  });

  // Controller decision D7: `handBack` awaits `ports.postComment` before the
  // first irreversible step (`removeLabel`) runs — never fires it and moves
  // on. Proved here without ever rejecting a promise (a rejection `handBack`
  // does not await becomes an UNHANDLED rejection at the process level, which
  // is exactly the hazard the item's own report names; forcing that here
  // would make this file's own red run unstable). Instead: `postComment`
  // returns a promise this test controls, and the probe is ordering —
  // `removeLabel` must not have run while that promise is still pending.
  it('handBack awaits ports.postComment: removeLabel has not run while postComment is still pending', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-postcomment-order';
    await plantRecord(commonDir, item);
    const { ports, labels } = stubs(null);
    // A holder object: a bare `let` reassigned only inside this closure
    // narrows to `null` outside it, so `x?.()` later fails to typecheck.
    const postCommentResolver: { resolve: (() => void) | null } = { resolve: null };
    const pending = new Promise<void>((resolve) => {
      postCommentResolver.resolve = resolve;
    });
    ports.postComment = () => pending as unknown as ReturnType<typeof ports.postComment>;

    const resultPromise = handBack(
      { commonDir, item, branch: `runner/${item}`, token: 'tok' },
      ports,
    );
    // One microtask/macrotask turn: enough for every synchronous (or merely
    // fire-and-forget) step after `postComment` to have already run if
    // `handBack` never awaited it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(labels, 'removeLabel ran before postComment resolved').toContain('runner-owned');

    postCommentResolver.resolve?.();
    await resultPromise;
  });

  // code-reviewer round-2 finding N3c (`runner/runner.mjs:48`): the B3 fix's
  // `await ports.journal(...)` has no test of its own — D7 above pins the
  // `postComment` await only, and the journal stub everywhere else in this
  // file is synchronous, so dropping `await` here would still leave the
  // suite green. Mirrors D7's own pattern exactly: `journal` returns a
  // promise this test controls and is resolved (never rejected), so no
  // unhandled rejection can destabilise this file's own red run; the probe
  // is ordering — `proveNoLiveEffect` must not have run while that promise
  // is still pending.
  it('handBack awaits ports.journal: proveNoLiveEffect has not run while journal is still pending', async () => {
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-journal-order';
    await plantRecord(commonDir, item);
    const { ports } = stubs(null);
    let proveNoLiveEffectCalls = 0;
    const baseProveNoLiveEffect = ports.proveNoLiveEffect;
    ports.proveNoLiveEffect = () => {
      proveNoLiveEffectCalls += 1;
      return baseProveNoLiveEffect();
    };
    const journalResolver: { resolve: (() => void) | null } = { resolve: null };
    const pending = new Promise<void>((resolve) => {
      journalResolver.resolve = resolve;
    });
    ports.journal = () => pending as unknown as ReturnType<typeof ports.journal>;

    const resultPromise = handBack(
      { commonDir, item, branch: `runner/${item}`, token: 'tok' },
      ports,
    );
    // One microtask/macrotask turn: enough for every synchronous (or merely
    // fire-and-forget) step after `journal` to have already run if
    // `handBack` never awaited it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(proveNoLiveEffectCalls, 'proveNoLiveEffect ran before journal resolved').toBe(0);

    journalResolver.resolve?.();
    await resultPromise;
  });

  // code-reviewer round-2 finding N2 (`runner/attempts.mjs:175`): `release`'s
  // bare `catch {}` swallows a real delete failure (EACCES/EPERM), not only
  // the ENOENT `force: true` already handles — so `handBack` still returns
  // `ok: true` and reports the `delete-record` step done while the record is
  // still on disk. Independent oracle: the record's presence is read with
  // plain `existsSync` on the real path, never through `attempts.mjs`.
  it('release cannot delete the record (EACCES): handBack does not return ok:true and does not report delete-record done, and the record is still there', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { handBack } = await loadRunner();
    const commonDir = await newCommonDir();
    const item = 'IT-release-fails';
    await plantRecord(commonDir, item);
    const attemptsDir = path.dirname(recordPathFor(commonDir, item));
    const { ports } = stubs(null);
    const doneSteps: string[] = [];
    const baseAfterStep = ports.afterStep;
    ports.afterStep = (step: string) => {
      doneSteps.push(step);
      baseAfterStep(step);
    };

    try {
      await chmod(attemptsDir, 0o500);
      // Either outcome a fix could take — `release` lets the error
      // propagate (a rejection), or `handBack` catches it and reports
      // `ok: false` — must land here as "not ok:true", never as a bare
      // `await` failing the test before any assertion runs.
      const outcome = await handBack(
        { commonDir, item, branch: `runner/${item}`, token: 'tok' },
        ports,
      ).then(
        (settled: { ok?: boolean }) => ({ ok: settled.ok === true }),
        () => ({ ok: false }),
      );
      expect(outcome.ok).toBe(false);
      expect(doneSteps).not.toContain('delete-record');
      expect(existsSync(recordPathFor(commonDir, item))).toBe(true);
    } finally {
      await chmod(attemptsDir, 0o700);
    }
  });
});
