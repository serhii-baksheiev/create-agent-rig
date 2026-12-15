/**
 * The Claude Code runner loop and its selection/hand-back kernel (RP-618,
 * RP-619 — design note v2 c25502).
 * All upstream test pointers in this script name the generator suite, absent in a generated rig.
 *
 * The runner never calls `next`, `claim` or `continuation` — it lists items
 * through `adapter.listEligible` plus the pure core selection, restricted to
 * the opt-in label below. The CLI binds the configured adapter, attempt
 * store, check-run process, outside checks and native journal. Startup
 * reconciliation runs before selection; SIGINT stops the owned check-run.
 * The exported hand-back kernel and its native CLI both preserve the same
 * receipt-before-label-removal ownership boundary.
 *
 * Runtime wiring: test/template/runner-cli.test.ts; startup reconciliation:
 * test/template/runner-cli-reconcile.test.ts; owned interruption:
 * test/template/runner-interrupt.test.ts.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutGitLocation } from '../git-env.mjs';
import { recordEvent, readRun, endRun } from '../run-journal.mjs';
import { brakeIsOn } from '../stop-flag.mjs';
import { readStateForSelection } from '../run-state.mjs';
import {
  attemptRecordPathOf,
  commonDirOf,
  mainCheckoutRoot,
  writeHandedBackReceipt,
} from '../queue/checkout.mjs';
import { selectNext, stopConditionOf } from '../queue/core.mjs';
import { loadConfig, loadState, optionsWithPlanPath, resolveAdapter } from '../queue/index.mjs';
import { parsePlan } from '../queue/plan-md.mjs';
import * as attempts from './attempts.mjs';
import { attributeDefaultMove } from './attribution.mjs';
import { argvDigest, buildClaudeArgv, buildPrompt, exceedsCeiling, minimalChildEnv } from './claude-dispatch.mjs';
import { runOutsideChecks } from './checks.mjs';
import { loadRunnerConfig } from './config.mjs';
import { outcomeOf } from './observer.mjs';
import { release } from './attempts.mjs';
import { clearUnattended, readUnattended, writeUnattended } from '../unattended-flag.mjs';
import { stopClassOf } from './stop-class.mjs';

/** Explicit opt-in to runner mode (design note v2, item c). */
export const RUNNER_OWNED_LABEL = 'runner-owned';

/** Is this ticket the runner's to work? The bare topic label `runner` is not. */
export const runnerEligible = (ticket) => (ticket?.labels ?? []).includes(RUNNER_OWNED_LABEL);

/**
 * Each step safe if the process is killed right after it (design note v2,
 * item c, "Hand-back"). `handBack` calls `ports.afterStep(step)` once each
 * step's own effect has landed — the kill seam
 * `test/template/runner-handback.test.ts` drives through it.
 */
export const HANDBACK_STEPS = Object.freeze([
  'journal',
  'prove-no-live-effect',
  'remove-label',
  'delete-record',
]);

/**
 * Hand back an attempt: journal the stop, prove nothing is still running,
 * remove the opt-in label, delete the attempt record. The tracker comment
 * (branch + head sha) is posted right after the live-effect proof and before
 * either of the two irreversible steps — a kill after `remove-label` or
 * `delete-record` would otherwise leave an item neither selector takes, with
 * no branch pointer anywhere but that comment.
 *
 * The record is deleted here directly, by `commonDir`/`item` — never through
 * a port — so a hand-back that only THINKS it cleared the record cannot pass
 * a plain-`fs` check of the real path.
 */
export const handBack = async (ctx, ports) => {
  const { commonDir, item, branch, token } = ctx;

  await ports.journal({ kind: 'attempt-stopped', data: { reason: 'hand-back', item, branch, token } });
  await ports.afterStep(HANDBACK_STEPS[0]);

  const liveEffect = await ports.proveNoLiveEffect();
  await ports.afterStep(HANDBACK_STEPS[1]);
  // The third conjunct requires a non-empty sha STRING, not merely "is not
  // null" — `undefined` (a `git rev-parse` failure mapped to `undefined`, or
  // a field-name slip) must stop hand-back exactly as `null` already does
  // (RP-618 controller decision D6; see
  // `test/template/runner-handback.test.ts` (absent in a generated rig) ›
  // "a branchHead of undefined stops hand-back exactly like null: label and
  // record untouched, nothing posted").
  const safe =
    liveEffect.checkRunPidDead === true &&
    liveEffect.flagCleared === true &&
    typeof liveEffect.branchHead === 'string' &&
    liveEffect.branchHead.length > 0;
  if (!safe) return { ok: false, reason: 'live-effect' };

  // Awaited before either irreversible step below runs — a rejection here
  // propagates (this function's own returned promise rejects) rather than
  // being swallowed into an `ok: true` with the comment unlanded (RP-618
  // controller decision D7; see `test/template/runner-handback.test.ts`
  // (absent in a generated rig) › "handBack awaits ports.postComment:
  // removeLabel has not run while postComment is still pending").
  const commentAck = await ports.postComment(branch, liveEffect.branchHead);
  if (commentAck?.ok === false && !commentAck?.journalInstead) {
    throw new Error('hand-back tracker comment was not acknowledged');
  }

  if (typeof ports.writeReceipt !== 'function') {
    throw new Error('hand-back receipt writer is required');
  }
  await ports.writeReceipt({ branch, headSha: liveEffect.branchHead });

  const labelAck = await ports.removeLabel();
  if (labelAck?.ok === false) {
    throw new Error('hand-back label removal was not acknowledged');
  }
  await ports.afterStep(HANDBACK_STEPS[2]);

  release({ commonDir, item });
  await ports.afterStep(HANDBACK_STEPS[3]);

  return { ok: true };
};

export const runUnattendedAttempt = async (ctx, ports) => {
  const { item, runDir, allow } = ctx;
  if (ports.unattended.read().on) return { verdict: 'hold' };

  await ports.attempts.recordFlagIntent({ ...ctx, flagIntent: { item, runDir } });
  await ports.unattended.write({ item, runDir, allow });

  const armed = ports.unattended.read();
  if (armed.on !== true || armed.item !== item || armed.runDir !== runDir) {
    return { verdict: 'hold' };
  }

  await ports.run();
  return { verdict: 'armed' };
};

export const clearUnattendedAttempt = async (ctx, ports) => {
  const armed = ports.unattended.read();
  if (armed.on !== true || armed.item !== ctx.item) return { verdict: 'hold' };

  const [flagRunDir, attemptRunDir] = await Promise.all([ports.realpath(armed.runDir), ports.realpath(ctx.runDir)]);
  if (flagRunDir !== attemptRunDir) return { verdict: 'hold' };

  await ports.unattended.clear();
  return { verdict: 'cleared' };
};

export const selectRunnerItems = async ({ adapter, selectOptions }, { selectNext }) => {
  const owned = (await adapter.listEligible()).filter(runnerEligible);
  const selectable = owned.map((ticket) => ({
    ...ticket,
    labels: ticket.labels.filter((label) => label !== RUNNER_OWNED_LABEL),
  }));
  const selection = selectNext(selectable, selectOptions);
  return {
    ...selection,
    ticket: selection.ticket ? owned.find((ticket) => ticket.id === selection.ticket.id) ?? null : null,
  };
};

export const preAttemptStop = async ({ candidates }, { brakeIsOn, readRunState, stopConditionOf }) => {
  let runState;
  try {
    runState = await readRunState();
  } catch (error) {
    return { kind: 'run-state-unreadable', success: false, why: error.message };
  }
  return stopConditionOf({
    ...runState,
    candidates,
    killSwitch: (await brakeIsOn()) || runState.killSwitch === true,
  });
};

/**
 * The realpath of `target`'s nearest existing ancestor, plus the path
 * segments below it that do not exist yet — so a caller can rebuild the
 * resolved path `target` will occupy once created, even though `target`
 * itself may not exist yet (a plain `realpath(target)` throws ENOENT in
 * that case).
 */
const realpathOfNearestExistingAncestor = async (target) => {
  let current = resolve(target);
  const remainder = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return { real, remainder };
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      const parent = dirname(current);
      if (parent === current) throw err;
      remainder.unshift(basename(current));
      current = parent;
    }
  }
};

/**
 * The runner-owned `<state>` directory for one checkout: keyed by the
 * sha256 of the checkout's REALPATH (never its raw, possibly-symlinked
 * argument), mode 0700, under `base`. `base` has no default here. Pinned by
 * `test/template/runner-state-dir.test.ts` (absent in a generated rig) ›
 * "returns a 0700 directory under the injected base, named by
 * sha256(realpath(checkout)) rather than the raw symlinked path, and never
 * inside the checkout" and › "refuses a base whose REALPATH lies inside the
 * checkout, even though the raw base path is lexically outside it" —
 * `base` itself may not exist yet, so the inside-checkout check resolves
 * the realpath of its nearest existing ancestor (via
 * `realpathOfNearestExistingAncestor`) and rebuilds the full candidate path
 * from it, rather than comparing the raw, unresolved `base` argument.
 */
export const ensureRunnerStateDir = async ({ checkoutRoot, base }) => {
  const realCheckout = resolve(await realpath(checkoutRoot));
  const hash = createHash('sha256').update(realCheckout).digest('hex');

  const { real: baseAncestorReal, remainder } = await realpathOfNearestExistingAncestor(base);
  const resolvedStateDir = join(baseAncestorReal, ...remainder, hash);
  if (resolvedStateDir === realCheckout || resolvedStateDir.startsWith(`${realCheckout}${sep}`)) {
    throw new Error('runner state directory must not be inside the checkout');
  }

  const stateDir = resolve(base, hash);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  return stateDir;
};

/**
 * The runner layer is macOS-only (design note v8 §1.2, §15.4 "Platform").
 * Pinned by `test/template/runner-selection.test.ts` (absent in a generated
 * rig) › "refuses win32 with an explicit macOS-only reason before any
 * attempt can start" and › "refuses linux the same way win32 is refused,
 * naming macOS as the only supported platform (RP-619 S7)".
 */
export const main = async (_argv, { platform = process.platform, print } = {}) => {
  if (platform !== 'darwin') {
    const result = { ok: false, reason: platform === 'win32' ? 'win32-unsupported' : 'unsupported-platform' };
    print?.(`runner is supported on macOS only, not ${platform}\n`);
    return result;
  }
  return { ok: true };
};

const hasCompleteCleanSurvivorReceipt = (checkResult) => {
  const survivors = checkResult?.survivors;
  return (
    (survivors?.status === 'found' || survivors?.status === 'unknown') &&
    Array.isArray(survivors.remaining) &&
    survivors.remaining.length === 0 &&
    survivors.processGroupEmpty === true &&
    survivors.outputFileScan === 'complete'
  );
};

export const runAttempt = async (ctx, ports) => {
  // The caller's own env, minus the journal-owning `RIG_RUN_DIR` — this
  // runner is the sole journal writer for its attempt, but a tracker
  // comment (`projectComment` below) is otherwise allowed to keep the
  // caller's other environment values (see `runner-comment-env.test.ts`).
  const commentEnv = { ...(ports.env ?? process.env) };
  delete commentEnv.RIG_RUN_DIR;
  // RP-619 r5 K1(a): the duplicate-work CHILD specifically gets the same
  // minimal allowlisted env the session itself gets, never the runner's
  // full ambient environment (`JIRA_*`, `GH_TOKEN`, `GITHUB_TOKEN`,
  // `CLAUDE*`, any other `RIG_*`) `commentEnv` still carries — derived from
  // the SAME allowlist `minimalChildEnv` exports, applied to the runner's
  // own env source, rather than a second list. Scoped to this one spawn
  // only: `projectComment`'s tracker-comment calls keep `commentEnv` above.
  const duplicateWorkChildEnv = minimalChildEnv({}, ports.env ?? process.env);
  delete duplicateWorkChildEnv.RIG_RUN_DIR;
  const retainTerminal = async (outcome) => {
    await ports.attempts.recordTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      token: ctx.token,
      outcome,
      now: ports.now(),
    });
    try {
      if (!(await ports.journal.hasTerminal?.(ctx.token))) {
        await ports.journal.appendTerminal({ token: ctx.token, item: ctx.item, terminal: { outcome } });
      }
    } catch {
      return false;
    }
    return true;
  };
  const duplicate = await ports.child.run('node', ['duplicate-work.mjs', ctx.item], { env: duplicateWorkChildEnv });
  if (duplicate.status !== 0) {
    const reason = duplicate.status === 2 ? 'duplicate' : 'unverifiable';
    const result = { outcome: 'hold', reason, stop: duplicate.status !== 2 };
    await ports.journal.recordEvent({
      kind: 'attempt-terminal',
      data: { item: ctx.item, token: ctx.token, outcome: result.outcome, reason, duplicateExitStatus: duplicate.status },
    });
    return result;
  }

  const acquired = await ports.attempts.acquire({ ...ctx, now: ports.now() });
  if (!acquired.ok) {
    const result = { outcome: 'hold', reason: 'exists', stop: false };
    await ports.journal.recordEvent({
      kind: 'attempt-terminal',
      data: { item: ctx.item, token: ctx.token, outcome: result.outcome, reason: result.reason },
    });
    return result;
  }
  const worktreeAdded = await ports.git(['worktree', 'add', ctx.worktree, ctx.branch]);
  if (worktreeAdded.status !== 0) {
    const outcome = { outcome: 'hold', reason: worktreeAdded.reason ?? 'worktree-add-failed' };
    await ports.attempts.recordTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      token: ctx.token,
      outcome,
      now: ports.now(),
    });
    try {
      await ports.attempts.reconcileTerminal({
        commonDir: ctx.commonDir,
        item: ctx.item,
        journal: ports.journal,
        afterStep: () => {},
      });
    } catch {
      // The durable terminal record is recovered at startup.
    }
    return { ...outcome, stop: true };
  }
  const before = await ports.observer.snapshot();
  const projectComment = async (body) => {
    const projection = await ports.adapter.comment({ id: ctx.item }, body, { env: commentEnv });
    if (projection?.journalInstead) {
      await ports.journal.recordEvent?.({
        kind: 'attempt-comment',
        data: { item: ctx.item, journalInstead: projection.journalInstead },
      });
    }
    return projection;
  };
  const projectTerminal = async (outcome) => {
    await ports.attempts.recordTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      token: ctx.token,
      outcome: { ...outcome, trackerProjection: 'pending' },
      now: ports.now(),
    });
    let projection;
    try {
      projection = await projectComment(`terminal: ${outcome.outcome}`);
    } catch {
      return false;
    }
    if (projection?.ok !== true && !projection?.journalInstead) return false;
    await ports.attempts.recordTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      token: ctx.token,
      outcome: { ...outcome, trackerProjection: 'complete' },
      now: ports.now(),
    });
    return true;
  };
  let acquisitionProjection;
  try {
    acquisitionProjection = await projectComment('acquired');
  } catch {
    acquisitionProjection = null;
  }
  if (acquisitionProjection?.ok !== true && !acquisitionProjection?.journalInstead) {
    const outcome = { outcome: 'hold', reason: 'acquisition-projection-failed' };
    await retainTerminal(outcome);
    return { ...outcome, stop: true };
  }

  let spawned;
  const armed = await runUnattendedAttempt(ctx, {
    attempts: ports.attempts,
    unattended: ports.unattended,
    run: async () => {
      await ports.attempts.recordEffectStarted({
        commonDir: ctx.commonDir,
        item: ctx.item,
        effectStarted: { token: ctx.token, ...ports.effectStarted },
      });
      spawned = await ports.child.run('check-run', [], { env: ports.env ?? process.env });
      await ports.attempts.register({
        commonDir: ctx.commonDir,
        item: ctx.item,
        token: ctx.token,
        checkRunPid: spawned.pid,
        startTime: ports.now(),
      });
    },
  });
  if (armed.verdict !== 'armed') {
    const outcome = { outcome: 'hold', reason: 'unattended-flag-not-owned' };
    await retainTerminal(outcome);
    return { ...outcome, stop: true };
  }

  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    ports.child.interrupt?.(spawned);
  };
  process.once('SIGINT', interrupt);
  let checkResult;
  try {
    checkResult = await ports.child.wait(spawned);
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
  const stopClass = stopClassOf(checkResult, { interrupted });
  if (!interrupted && checkResult === null && (await ports.child.detachedLiveness?.(spawned)) === 'unknown') {
    const outcome = { outcome: 'hold', reason: 'detached-liveness-unknown', stopClass: stopClass.class };
    await retainTerminal(outcome);
    return { ...outcome, stop: true };
  }
  let terminalOutcome;
  let digest;
  if (interrupted) {
    terminalOutcome = { outcome: 'interrupted', reason: 'interrupted', stopClass: stopClass.class };
  } else {
    try {
      digest = await ports.readDigest();
    } catch {
      terminalOutcome = { outcome: 'hold', reason: 'digest-unreadable' };
    }
    if (!terminalOutcome) {
      if (digest.init?.trusted !== true) {
        terminalOutcome = { outcome: 'hold', init: digest.init };
      } else {
        const ceiling = exceedsCeiling(digest.usage, ctx.config);
        if (ceiling.exceeded) terminalOutcome = { outcome: 'hold', reason: ceiling.reason };
      }
      if (!terminalOutcome && stopClass.action !== 'continue') {
        terminalOutcome = { outcome: 'hold', reason: stopClass.class, stopClass: stopClass.class, usage: digest.usage };
      }
    }
  }

  if (terminalOutcome) {
    if (!terminalOutcome.stopClass) terminalOutcome = { ...terminalOutcome, stopClass: stopClass.class };
    const cleanInterruptedReceipt = interrupted && hasCompleteCleanSurvivorReceipt(checkResult);
    const primaryReceiptRequiresOwnership = !interrupted && stopClass.action === 'stop-runner';
    if ((interrupted && !cleanInterruptedReceipt) || primaryReceiptRequiresOwnership) {
      await retainTerminal(terminalOutcome);
      return { ...terminalOutcome, stop: true };
    }
    const cleared = await clearUnattendedAttempt(ctx, {
      unattended: ports.unattended,
      realpath: ports.realpath,
    });
    if (cleared.verdict !== 'cleared') {
      const outcome = { outcome: 'hold', reason: 'unattended-flag-not-owned', stopClass: stopClass.class };
      await retainTerminal(outcome);
      return { ...outcome, stop: true };
    }

    if (!(await projectTerminal(terminalOutcome))) {
      return { outcome: terminalOutcome.outcome, reason: terminalOutcome.reason, stop: true };
    }
    let terminalJournaled = true;
    try {
      await ports.attempts.reconcileTerminal({
        commonDir: ctx.commonDir,
        item: ctx.item,
        journal: ports.journal,
        afterStep: () => {},
      });
    } catch {
      terminalJournaled = false;
    }
    return {
      outcome: terminalOutcome.outcome,
      reason: terminalOutcome.reason,
      stop:
        terminalJournaled === false ||
        interrupted ||
        terminalOutcome.reason !== stopClass.class ||
        stopClass.action === 'stop-runner',
    };
  }

  const checks = await ports.checks.runOutsideChecks();
  const outcome = await ports.observer.outcomeOf({
    before,
    baseSha: ctx.baseSha,
    attemptBranch: ctx.branch,
    checks,
    digest,
  });
  const outsideCheckRequiresOwnership = checks.results.some((check) =>
    [
      'check-run-survivors',
      'check-run-survivor-scan-unavailable',
      'check-run-report-missing',
      'check-run-report-stale',
    ].includes(check.reason) || check.reason?.startsWith('check-run-unavailable:'),
  );
  const normalTerminal = { ...outcome, observer: outcome, checks, usage: digest.usage, stopClass: stopClass.class };
  if (outsideCheckRequiresOwnership) {
    await retainTerminal(normalTerminal);
    return { outcome: outcome.outcome, stop: true };
  }

  const cleared = await clearUnattendedAttempt(ctx, {
    unattended: ports.unattended,
    realpath: ports.realpath,
  });
  if (cleared.verdict !== 'cleared') {
    const outcome = { outcome: 'hold', reason: 'unattended-flag-not-owned', stopClass: stopClass.class };
    await retainTerminal(outcome);
    return { ...outcome, stop: true };
  }

  if (!(await projectTerminal(normalTerminal))) return { outcome: outcome.outcome, stop: true };
  try {
    await ports.attempts.reconcileTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      journal: ports.journal,
      afterStep: () => {},
    });
    return { outcome: outcome.outcome, stop: false };
  } catch {
    return { outcome: outcome.outcome, stop: true };
  }
};

export const runLoop = async ({ adapter, selectNext, selectOptions, runAttempt, journal, preAttemptStop, config }) => {
  const attempted = [];
  let stop = false;

  while (!stop && attempted.length < config.maxAttemptsPerRun) {
    const original = (await adapter.listEligible()).filter(
      (ticket) => runnerEligible(ticket) && !attempted.includes(ticket.id),
    );
    const selection = selectNext(
      original.map((ticket) => ({
        ...ticket,
        labels: ticket.labels.filter((label) => label !== RUNNER_OWNED_LABEL),
      })),
      selectOptions,
    );
    if (!selection.ticket) break;

    const preStop = await preAttemptStop?.({ candidates: original.length });
    if (preStop) {
      stop = true;
      break;
    }

    const ticket = original.find((candidate) => candidate.id === selection.ticket.id);
    if (!ticket) break;
    attempted.push(ticket.id);
    const result = await runAttempt(ticket);
    stop = result.stop === true;
  }

  await journal.endRun();
  return { attempted, stop };
};

export const reconcileRunner = async (
  { commonDir },
  { attempts, journal, isAlive, reconcileUnattended, projectTerminal, now = () => new Date().toISOString() },
) => {
  let retainedTerminal = false;
  // RP-619 r4 C3, widened by r5 K2: no automatic retry, and no record this
  // pass actually reconciled or projected may be cancelled by a DIFFERENT,
  // merely-retained record elsewhere in the same store. `acted` is set for
  // every record this pass genuinely reconciles — a freshly recovered
  // `interrupted` attempt, and a terminal record (e.g. one whose
  // `trackerProjection` was pending) that reaches `reconcileTerminal` below
  // — never for a record that was already fully settled before this pass
  // (`found-reaped`, or `completed` and already journaled), which is what
  // `retainedTerminal` tracks instead. `stop: acted || !retainedTerminal`
  // is what keeps one acted-on record's stop from being cancelled by
  // another record that only happened to be retained.
  let acted = false;
  const clearRecordedUnattended = async (record) => {
    if (typeof reconcileUnattended !== 'function') return { verdict: 'hold' };
    try {
      const result = await reconcileUnattended(record);
      return result?.verdict === 'absent' || result?.verdict === 'cleared' ? result : { verdict: 'hold' };
    } catch {
      return { verdict: 'hold' };
    }
  };

  for (const record of attempts.listRecords({ commonDir })) {
    if (record.terminal) {
      if (record.terminal.outcome?.reason === 'detached-liveness-unknown') return { stop: true };
      if (record.terminal.outcome?.stopClass === 'found-reaped') {
        retainedTerminal = true;
        continue;
      }
      if (record.terminal.outcome?.outcome === 'completed' && record.terminalJournaled === true) {
        retainedTerminal = true;
        continue;
      }
      if ((await clearRecordedUnattended(record)).verdict === 'hold') return { stop: true };
      if (record.terminal.outcome?.trackerProjection === 'pending') {
        if (typeof projectTerminal !== 'function') return { stop: true };
        try {
          await projectTerminal(record);
          attempts.recordTerminal({
            commonDir,
            item: record.item,
            token: record.token,
            outcome: { ...record.terminal.outcome, trackerProjection: 'complete' },
            now: now(),
          });
        } catch {
          return { stop: true };
        }
      }
      acted = true;
      await attempts.reconcileTerminal({ commonDir, item: record.item, journal, afterStep: () => {} });
      continue;
    }

    const reconciliation = attempts.reconcile({ commonDir, item: record.item, now: now(), isAlive });
    if (reconciliation.verdict !== 'interrupted') return { stop: true };

    if ((await clearRecordedUnattended(record)).verdict === 'hold') return { stop: true };

    acted = true;
    attempts.recordTerminal({
      commonDir,
      item: record.item,
      token: record.token,
      outcome: {
        outcome: 'interrupted',
        reason: reconciliation.reason,
        observed: reconciliation.observed,
      },
      now: now(),
    });
    await attempts.reconcileTerminal({ commonDir, item: record.item, journal, afterStep: () => {} });
  }
  return { stop: acted || !retainedTerminal };
};

// `access('/dev/null/<hook-name>')` answers ENOTDIR, so git treats every
// hook as absent rather than erroring (RP-619 r4 S2). Per the spec's own
// `-c core.hooksPath=/dev/null`.
const NO_SESSION_HOOKS_DIR = '/dev/null';

/**
 * Minimal decision (RP-619 r4 S2, narrowed by r5 K1/decision D1, Jira
 * c25792): every `gitResult` call below disables a session-planted
 * `core.fsmonitor` and hooks outright (`-c core.fsmonitor=false -c
 * core.hooksPath=/dev/null`) — env-only, no config snapshot/diff needed,
 * since a hook is a path a session could plant and this runner never needs
 * to run.
 *
 * It does NOT reset `credential.helper`/`core.sshCommand`: those stay
 * whatever the shared git config (repository, global, or system) says,
 * because `ls-remote` to a real `origin` legitimately needs them (K1(b) —
 * a GLOBAL `credential.helper` is honoured through this same flag/env
 * path), and this runner has no way to tell a legitimate one from a
 * session-planted one without the config snapshot/diff decision D1
 * explicitly deferred. The secret exposure that mattered (S1) is closed by
 * the minimal env below, not by resetting these two.
 *
 * Limit: this covers only `gitResult`'s own calls — `queue/checkout.mjs`'s
 * `commonDirOf` and its `check-ref-format` call run their own git
 * invocations outside this list.
 */
const SESSION_SAFE_GIT_FLAGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${NO_SESSION_HOOKS_DIR}`,
];

const gitResult = (args, cwd) => {
  try {
    return {
      status: 0,
      stdout: execFileSync('git', [...SESSION_SAFE_GIT_FLAGS, ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        // RP-619 r4 S2 round 2: the same minimal allowlist S1 gives a DoD
        // check (reused, not re-spelled), never the runner's full ambient
        // `process.env` — `withoutGitLocation` still strips `GIT_DIR` et al.
        // on top, though the allowlist never carries one of those names.
        env: withoutGitLocation(minimalChildEnv()),
      }),
    };
  } catch (error) {
    return { status: Number.isInteger(error.status) ? error.status : 1, stdout: String(error.stdout ?? '') };
  }
};

const originSnapshot = (root, defaultBranch) => {
  const remote = gitResult(['ls-remote', '--refs', 'origin'], root);
  if (remote.status !== 0) throw new Error('could not list origin refs');
  const refs = {};
  for (const line of remote.stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (sha && ref) refs[ref.replace(/^refs\/heads\//, '')] = sha;
  }
  return { refs, defaultBranch, defaultSha: refs[defaultBranch] ?? null };
};

const waitFor = (child) =>
  new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status) => resolve({ status: Number.isInteger(status) ? status : 1 }));
  });

const runChild = (command, args, options = {}) => waitFor(spawn(command, args, options));

const journalPort = (runDir) => ({
  recordEvent: (entry) => recordEvent({ runDir, ...entry, now: new Date().toISOString() }),
  hasTerminal: (token) =>
    readRun({ runDir }).events.some((event) => event.kind === 'attempt-terminal' && event.data?.token === token),
  appendTerminal: ({ token, item, terminal }) =>
    recordEvent({
      runDir,
      kind: 'attempt-terminal',
      data: {
        token,
        item,
        ...(typeof terminal.outcome === 'object' ? terminal.outcome : { outcome: terminal.outcome }),
      },
      now: new Date().toISOString(),
    }),
});

const isProcessAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};

const reconcileNativeUnattended = async (record) => {
  if (typeof record.worktree !== 'string' || record.worktree.trim() === '') {
    return { verdict: 'hold' };
  }
  const flagEnv = { ...withoutGitLocation(), CLAUDE_PROJECT_DIR: record.worktree };
  const armed = readUnattended(flagEnv);
  if (armed.on === false) return { verdict: 'absent' };

  const intent = record.flagIntent;
  if (
    !intent ||
    intent.item !== record.item ||
    typeof intent.runDir !== 'string' ||
    intent.runDir.trim() === ''
  ) {
    return { verdict: 'hold' };
  }

  let ownedReceipt;
  try {
    ownedReceipt = readRun({ runDir: intent.runDir }).events.find(
      (event) => event.kind === 'check-result' && event.data?.name === `runner-${record.token}`,
    )?.data;
  } catch {
    return { verdict: 'hold' };
  }
  if (!hasCompleteCleanSurvivorReceipt(ownedReceipt)) return { verdict: 'hold' };

  let worktree;
  try {
    worktree = realpathSync(record.worktree);
  } catch {
    return { verdict: 'hold' };
  }
  const ownedFlagEnv = { ...withoutGitLocation(), CLAUDE_PROJECT_DIR: worktree };
  return clearUnattendedAttempt(
    { item: record.item, runDir: intent.runDir },
    {
      unattended: {
        read: () => readUnattended(ownedFlagEnv),
        clear: () => clearUnattended(ownedFlagEnv),
      },
      realpath: realpathSync,
    },
  );
};

const planBindingMatches = ({ root, record, ticket, planPath }) => {
  if (typeof record.baseSha !== 'string' || typeof planPath !== 'string') return false;
  const absolutePlan = isAbsolute(planPath) ? resolve(planPath) : resolve(root, planPath);
  const planRelative = relative(root, absolutePlan).replaceAll('\\', '/');
  if (
    planRelative === '' ||
    planRelative === '..' ||
    planRelative.startsWith('../') ||
    planRelative.includes(':')
  ) return false;
  const basePlan = gitResult(['show', `${record.baseSha}:${planRelative}`], root);
  if (basePlan.status !== 0) return false;
  const original = parsePlan(basePlan.stdout).find((candidate) => candidate.id === record.item);
  return original?.raw === ticket?.raw && original?.line === ticket?.line;
};

const nativeHandBackProof = async (record, commonDir, { root, ticket, adapterName, planPath }) => {
  if (
    !record ||
    typeof record.token !== 'string' ||
    typeof record.branch !== 'string' ||
    typeof record.worktree !== 'string' ||
    record.effectStarted?.token !== record.token ||
    !record.registration ||
    isProcessAlive(record.registration.checkRunPid) ||
    record.flagIntent?.item !== record.item ||
    typeof record.flagIntent?.runDir !== 'string'
  ) return null;

  let checkResult;
  let worktree;
  try {
    checkResult = readRun({ runDir: record.flagIntent.runDir }).events.find(
      (event) => event.kind === 'check-result' && event.data?.name === `runner-${record.token}`,
    )?.data;
    worktree = realpathSync(record.worktree);
  } catch {
    return null;
  }
  if (
    !hasCompleteCleanSurvivorReceipt(checkResult) ||
    commonDirOf(worktree) !== commonDir ||
    worktree === mainCheckoutRoot(worktree)
  ) return null;
  if (adapterName === 'plan-md' && !planBindingMatches({ root, record, ticket, planPath })) return null;

  const branch = gitResult(['branch', '--show-current'], worktree).stdout.trim();
  const headSha = gitResult(['rev-parse', 'HEAD'], worktree).stdout.trim();
  if (branch !== record.branch || !/^[0-9a-f]{40}$/i.test(headSha)) return null;
  const remoteHead = gitResult(['ls-remote', '--refs', 'origin', `refs/heads/${branch}`], worktree);
  if (remoteHead.status !== 0 || remoteHead.stdout.trim() !== `${headSha}\trefs/heads/${branch}`) return null;
  if (
    record.terminal &&
    !(
      (record.terminal?.outcome?.outcome === 'hold' &&
        record.terminal?.outcome?.reason === 'found-reaped' &&
        record.terminal?.outcome?.stopClass === 'found-reaped') ||
      (record.terminal?.outcome?.outcome === 'completed' && record.terminalJournaled === true)
    )
  ) return null;

  const flagEnv = { ...withoutGitLocation(), CLAUDE_PROJECT_DIR: worktree };
  const armed = readUnattended(flagEnv);
  if (armed.on === false) return { branch, headSha };
  if (armed.on !== true || armed.item !== record.item || armed.runDir !== record.flagIntent.runDir) return null;
  const cleared = await clearUnattendedAttempt(
    { item: record.item, runDir: record.flagIntent.runDir },
    {
      unattended: { read: () => readUnattended(flagEnv), clear: () => clearUnattended(flagEnv) },
      realpath: realpathSync,
    },
  );
  return cleared.verdict === 'cleared' ? { branch, headSha } : null;
};

const handBackNativeAttempt = async ({ root, commonDir, item, journal, queueAdapter, queueOptions }) => {
  const record = attempts.listRecords({ commonDir }).find((candidate) => candidate.item === item);
  if (!record) throw new Error(`hand-back refused: no attempt record for ${item}`);
  // The existing receipt schema's exact `{branch, headSha}` keys cannot
  // express a retained-with-bundle attempt at all — no branch was ever
  // pushed — so this is refused here, before the generic proof below, with
  // a message naming the owner decision still open: a receipt `kind` field.
  if (record.terminal?.outcome?.outcome === 'retained-with-bundle') {
    throw new Error(
      `hand-back refused: ${item} is retained-with-bundle, which the receipt schema cannot ` +
        'express — an owner decision on a receipt `kind` field is needed before this can hand back',
    );
  }
  const ticket = await queueAdapter.find(item, queueOptions);
  const proof = await nativeHandBackProof(record, commonDir, {
    root,
    ticket,
    adapterName: queueAdapter.name,
    planPath: queueOptions.planPath,
  });
  if (!proof) throw new Error(`hand-back refused: ownership proof failed for ${item}`);
  await handBack(
    { commonDir, item, branch: proof.branch, token: record.token },
    {
      journal: journal.recordEvent,
      proveNoLiveEffect: async () => ({ checkRunPidDead: true, flagCleared: true, branchHead: proof.headSha }),
      postComment: async (branch, head) => {
        const projected = await queueAdapter.comment(ticket, `hand-back: ${branch} ${head}`, queueOptions);
        if (projected?.journalInstead) {
          await journal.recordEvent({ kind: 'attempt-comment', data: { item, journalInstead: projected.journalInstead } });
        }
        if (projected?.ok !== true && !projected?.journalInstead) {
          throw new Error('hand-back tracker comment failed');
        }
        return projected;
      },
      writeReceipt: (receipt) => writeHandedBackReceipt({ commonDir, item, receipt }),
      removeLabel: async () => {
        const removed = await queueAdapter.removeLabel(ticket, RUNNER_OWNED_LABEL, queueOptions);
        if (removed?.ok !== true) throw new Error('hand-back label removal failed');
        return removed;
      },
      afterStep: async () => {},
    },
  );
};

const runCliAttempt = async ({ root, configPath, config, runDir, ticket, journal, queueAdapter, queueOptions }) => {
  const commonDir = commonDirOf(root);
  attemptRecordPathOf(commonDir, ticket.id);
  const token = randomUUID();
  const tokenPrefix = token.slice(0, 8);
  const branch = `runner/${ticket.id}-${tokenPrefix}`;
  const worktree = join(root, '.claude', 'worktrees', `runner-${ticket.id}-${tokenPrefix}`);
  const attemptDir = join(runDir, 'attempts', token);
  const defaultRef = gitResult(['ls-remote', '--symref', 'origin', 'HEAD'], root);
  const defaultBranch = defaultRef.stdout
    .split('\n')
    .map((line) => line.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/)?.[1])
    .find(Boolean);
  if (defaultRef.status !== 0 || !defaultBranch) {
    throw new Error('could not resolve the attempt base branch');
  }
  // The attempt branch starts from ORIGIN's default-branch head, never the
  // main checkout's own local HEAD — the main checkout can be ahead of
  // origin (an unpushed local commit between runner invocations) without
  // the attempt's base moving with it. `originSnapshot` is the SAME
  // mechanism the observer and origin-ref checks below already use to read
  // origin's refs fresh, rather than a second origin lookup. Fails closed:
  // an origin whose default branch cannot be resolved here never falls
  // back to local HEAD.
  const base = originSnapshot(root, defaultBranch);
  if (!base.defaultSha) {
    throw new Error('could not resolve the attempt base branch');
  }
  mkdirSync(attemptDir, { recursive: true });
  mkdirSync(dirname(worktree), { recursive: true });

  const ctx = {
    commonDir,
    item: ticket.id,
    token,
    baseSha: base.defaultSha,
    branch,
    worktree,
    runDir: attemptDir,
    attemptDir,
    config,
    allow: config.allow,
  };
  const prompt = buildPrompt(ticket.body ?? ticket.title, branch);
  const promptFile = join(attemptDir, 'runner-prompt.txt');
  writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
  chmodSync(promptFile, 0o600);
  const effectStarted = {
    harness: 'claude',
    permissionMode: config.permissionMode,
    argvDigest: argvDigest(
      buildClaudeArgv(config, {
        mcpConfigPath: join(attemptDir, 'empty-mcp.json'),
      }),
    ),
    maxTurns: config.maxTurns,
  };
  const git = (args, options = {}) => {
    if (args[0] === 'worktree' && args[1] === 'add') {
      // `ctx.baseSha` came from the `ls-remote` snapshot above, which reads
      // origin's advertised refs without fetching any object, so the main
      // checkout's own store may not have it yet. Fetch that branch and
      // confirm the fetched head still matches the snapshot before adding
      // the worktree.
      const fetched = gitResult(['fetch', '--no-tags', 'origin', `refs/heads/${defaultBranch}`], root);
      if (fetched.status !== 0) return { ...fetched, reason: 'origin-fetch-failed' };
      const fetchedHead = gitResult(['rev-parse', 'FETCH_HEAD'], root);
      if (fetchedHead.status !== 0 || fetchedHead.stdout.trim() !== ctx.baseSha) {
        return { status: 1, stdout: fetchedHead.stdout, reason: 'origin-base-missing' };
      }
      return gitResult(['worktree', 'add', '-b', branch, worktree, ctx.baseSha], root);
    }
    return gitResult(args, options.cwd ?? root);
  };
  const flagEnvBase = { ...withoutGitLocation() };
  delete flagEnvBase.RIG_RUN_DIR;
  const flagEnv = { ...flagEnvBase, CLAUDE_PROJECT_DIR: worktree, RIG_RUN_DIR: attemptDir };
  const child = {
    run: (command, args, options = {}) => {
      if (command === 'node' && args.includes('duplicate-work.mjs')) {
        return runChild(
          process.execPath,
          [fileURLToPath(new URL('../duplicate-work.mjs', import.meta.url)), '--ticket', ticket.id],
          { cwd: root, env: options.env, stdio: 'ignore' },
        );
      }
      if (command !== 'check-run') throw new Error(`unsupported runner child: ${command}`);
      const spawned = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('../check-run.mjs', import.meta.url)),
          '--name',
          `runner-${token}`,
          '--timeout',
          String(config.timeoutS),
          '--grace',
          String(config.graceS),
          '--',
          process.execPath,
          fileURLToPath(new URL('./claude-dispatch.mjs', import.meta.url)),
          'exec',
          '--attempt-dir',
          attemptDir,
          '--config',
          configPath,
          '--prompt-file',
          promptFile,
        ],
        { cwd: worktree, env: flagEnv, stdio: 'inherit' },
      );
      return Promise.resolve(spawned);
    },
    wait: async (spawned) => {
      await waitFor(spawned);
      return (
        readRun({ runDir: attemptDir }).events.find(
          (event) => event.kind === 'check-result' && event.data?.name === `runner-${token}`,
        )?.data ?? null
      );
    },
    detachedLiveness: () => 'unknown',
    interrupt: (spawned) => {
      try {
        process.kill(spawned.pid, 'SIGINT');
      } catch (error) {
        if (error?.code !== 'ESRCH') throw error;
      }
    },
  };
  const observer = {
    snapshot: () => originSnapshot(root, defaultBranch),
    outcomeOf: ({ before, baseSha, attemptBranch, checks }) => {
      const after = originSnapshot(root, defaultBranch);
      const pushedHead = after.refs[attemptBranch];
      const ancestry = pushedHead ? gitResult(['merge-base', '--is-ancestor', baseSha, pushedHead], worktree) : null;
      const branchAhead = ancestry === null ? false : ancestry.status === 0 ? true : ancestry.status === 1 ? false : 'unknown';
      // Only a plan-md item has a plan-md line to lose at all — every other
      // adapter (tracker-backed) keeps `planLine: null`, which `outcomeOf`
      // reads as "no plan-md concept here" and lets complete on that ground
      // alone. For a plan-md item, read the CONFIGURED plan path (not a
      // hardcoded `PLAN.md`) at the pushed head: an unreadable plan or one
      // whose line cannot be determined is `'unreadable'`, which `outcomeOf`
      // holds on — never silently read as "the line is gone" (RP-619 r4 C1).
      const planLine = (() => {
        if (queueAdapter.name !== 'plan-md' || !pushedHead) return null;
        const configuredPlanPath = queueOptions.planPath;
        const absolutePlan = isAbsolute(configuredPlanPath)
          ? configuredPlanPath
          : resolve(root, configuredPlanPath);
        const planRelative = relative(root, absolutePlan).replaceAll('\\', '/');
        if (planRelative === '' || planRelative.startsWith('..')) return 'unreadable';
        const plan = gitResult(['show', `${pushedHead}:${planRelative}`], worktree);
        if (plan.status !== 0) return 'unreadable';
        return {
          item: ticket.id,
          presentOnBranch: parsePlan(plan.stdout).some((candidate) => candidate.raw === ticket.raw),
        };
      })();
      return outcomeOf({
        before,
        after,
        baseSha,
        attemptBranch,
        branchAhead,
        checks,
        planLine,
        defaultMove: attributeDefaultMove({
          git,
          worktree,
          oldSha: before.defaultSha,
          newSha: after.defaultSha,
        }),
      });
    },
  };
  const checks = {
    runOutsideChecks: () => {
      const journalEvents = () => {
        const run = readRun({ runDir: attemptDir });
        return [...run.decisions, ...run.events];
      };
      return runOutsideChecks({
        git,
        spawn: (argv, options) => runChild(argv[0], argv.slice(1), options),
        readCheckCursor: () => Math.max(0, ...journalEvents().map((event) => event.seq)),
        readCheckResult: ({ name, afterSeq }) =>
          journalEvents().find(
            (event) => event.kind === 'check-result' && event.data?.name === name && event.seq > afterSeq,
          ) ?? null,
        worktree,
        baseSha: ctx.baseSha,
        pushedHead: originSnapshot(root, defaultBranch).refs[branch] ?? '',
        checkRun: fileURLToPath(new URL('../check-run.mjs', import.meta.url)),
        attemptDir,
        timeoutS: config.checkTimeoutS,
        graceS: config.graceS,
      });
    },
  };
  const result = await runAttempt(ctx, {
    child,
    git,
    adapter: {
      comment: (commentTicket, body, options = {}) =>
        queueAdapter.comment(commentTicket, body, { ...queueOptions, ...options }),
    },
    attempts,
    unattended: {
      read: () => readUnattended(flagEnv),
      write: (entry) => writeUnattended(entry, flagEnv),
      clear: () => clearUnattended(flagEnv),
    },
    realpath: realpathSync,
    observer,
    checks,
    readDigest: () => JSON.parse(readFileSync(join(attemptDir, 'session-digest.json'), 'utf8')),
    effectStarted,
    journal,
    now: () => new Date().toISOString(),
    env: withoutGitLocation(),
  });
  return result;
};

const runCli = async () => {
  const argv = process.argv.slice(2);
  const handBackItem = argv[0] === 'hand-back' && argv.length === 2 ? argv[1] : null;
  if (argv.length > 0 && handBackItem === null) {
    process.stderr.write('usage: runner.mjs hand-back <item>\n');
    process.exitCode = 1;
    return;
  }
  const platform = await main(argv, {
    print: (message) => process.stderr.write(message),
  });
  if (!platform.ok) {
    process.exitCode = 1;
    return;
  }

  const root = mainCheckoutRoot(process.cwd());
  const configPath = join(root, '.claude', 'runner.json');
  const loaded = loadRunnerConfig(readFileSync(configPath, 'utf8'));
  if (!loaded.ok) {
    process.stderr.write(`invalid runner config at ${configPath}: ${loaded.reason}\n`);
    process.exitCode = 2;
    return;
  }

  // RP-619 S7: compared against the RAW `remote.origin.url` only — never
  // `git remote get-url`, which resolves a session-planted
  // `url.<x>.insteadOf` rewrite before returning it. Before any selection,
  // claim or dispatch. Pinned by `test/template/runner-cli.test.ts` (absent
  // in a generated rig) › "refuses an originUrl that does not match the
  // checkout's raw remote.origin.url, before any dispatch (RP-619 S7)" and
  // › "refuses an originUrl that matches only an insteadOf-rewritten
  // origin, never the raw remote.origin.url (RP-619 S7)".
  if (typeof loaded.config.originUrl === 'string') {
    const originCheck = gitResult(['config', '--get', 'remote.origin.url'], root);
    // Strip exactly the one trailing newline `git config` prints, never a
    // full `.trim()` — a byte-for-byte comparison must not treat a raw
    // value with incidental surrounding whitespace as a match.
    const rawOriginUrl = originCheck.status === 0 ? originCheck.stdout.replace(/\r?\n$/, '') : null;
    if (rawOriginUrl !== loaded.config.originUrl) {
      process.stderr.write(
        "configured originUrl does not match this checkout's raw remote.origin.url\n",
      );
      process.exitCode = 2;
      return;
    }
  }

  const queueConfigPath = join(root, '.claude', 'queue.json');
  const queueConfig = loadConfig(queueConfigPath);
  const queueAdapter = await resolveAdapter(queueConfig.adapter ?? 'plan-md');
  if (
    queueConfig.options?.scope !== undefined &&
    queueConfig.options.scope !== null &&
    queueAdapter.supportsScope === false
  ) {
    throw new Error(`${queueAdapter.name} does not support options.scope`);
  }
  const queueOptions = optionsWithPlanPath(queueConfig.options, queueConfigPath);

  const runDir = process.env.RIG_RUN_DIR ?? join(root, '.claude', 'runs', randomUUID());
  mkdirSync(runDir, { recursive: true });
  const journal = journalPort(runDir);
  if (handBackItem !== null) {
    await handBackNativeAttempt({
      root,
      commonDir: commonDirOf(root),
      item: handBackItem,
      journal,
      queueAdapter,
      queueOptions,
    });
    endRun({ runDir, stop: 'hand-back-complete', now: new Date().toISOString() });
    return;
  }
  const queueState = loadState(join(root, '.claude', 'queue.state.json'));
  const runState = readStateForSelection(runDir);
  const currentActor =
    typeof queueAdapter.currentActor === 'function' ? await queueAdapter.currentActor() : null;
  const selectOptions = {
    lastCompletedTier: queueState.lastCompletedTier ?? queueConfig.lastCompletedTier ?? null,
    triggersFired: runState.triggersFired ?? queueConfig.triggersFired ?? null,
    owner: queueConfig.options?.owner ?? null,
    currentActor,
    scope: queueConfig.options?.scope ?? null,
  };
  const projectTerminal = async (record) => {
    const outcome = record.terminal?.outcome?.outcome;
    if (typeof outcome !== 'string' || outcome === '') throw new Error('terminal projection has no outcome');
    const projection = await queueAdapter.comment({ id: record.item }, `terminal: ${outcome}`, queueOptions);
    if (projection?.journalInstead) {
      await journal.recordEvent({
        kind: 'attempt-comment',
        data: { item: record.item, journalInstead: projection.journalInstead },
      });
    }
    if (projection?.ok !== true && !projection?.journalInstead) {
      throw new Error('terminal tracker projection failed');
    }
  };
  const commonDir = commonDirOf(root);
  if (attempts.listRecords({ commonDir }).length > 0) {
    const reconciliation = await reconcileRunner({ commonDir }, {
      attempts,
      journal,
      isAlive: isProcessAlive,
      reconcileUnattended: reconcileNativeUnattended,
      projectTerminal,
    });
    if (reconciliation.stop) {
      const remaining = attempts.listRecords({ commonDir });
      const pendingProjection = remaining.some(
        (record) => record.terminal?.outcome?.trackerProjection === 'pending',
      );
      if (!pendingProjection) {
        endRun({
          runDir,
          stop: remaining.length > 0 ? 'reconciliation-hold' : 'reconciliation-complete',
          now: new Date().toISOString(),
        });
      }
      return;
    }
  }
  const heldItems = new Set(
    attempts
      .listRecords({ commonDir })
      .filter(
        (record) =>
          record.terminal?.outcome?.stopClass === 'found-reaped' ||
          (record.terminal?.outcome?.outcome === 'completed' && record.terminalJournaled === true),
      )
      .map((record) => record.item),
  );
  const items = await queueAdapter.listEligible(queueOptions);
  if (items.length === 0) {
    endRun({
      runDir,
      stop: 'queue-empty',
      now: new Date().toISOString(),
    });
    return;
  }

  await runLoop({
    adapter: {
      listEligible: async () => (await queueAdapter.listEligible(queueOptions)).filter((ticket) => !heldItems.has(ticket.id)),
    },
    selectNext,
    selectOptions,
    runAttempt: (ticket) =>
      runCliAttempt({
        root,
        configPath,
        config: loaded.config,
        runDir,
        ticket,
        journal,
        queueAdapter,
        queueOptions,
      }),
    journal: { endRun: () => endRun({ runDir, stop: 'runner-complete', now: new Date().toISOString() }) },
    preAttemptStop: ({ candidates }) =>
      preAttemptStop(
        { candidates },
        { brakeIsOn, readRunState: () => readStateForSelection(runDir), stopConditionOf },
      ),
    config: loaded.config,
  });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
