/**
 * The Claude Code runner loop and its selection/hand-back kernel (RP-618,
 * RP-619 — design note v2 c25502). Rationale and scope for the runner layer
 * as a whole: docs/decisions/runner-layer.md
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
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutGitLocation } from '../git-env.mjs';
import { openScopeFingerprintOf } from '../lib/claim-records.mjs';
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
import {
  argvDigest,
  buildClaudeArgv,
  buildPrompt,
  exceedsCeiling,
  minimalChildEnv,
  readClaudeToken,
  readCredentialFile,
} from './claude-dispatch.mjs';
import { runOutsideChecks } from './checks.mjs';
import { loadRunnerConfig } from './config.mjs';
import { buildOpencodeArgv, buildOpencodePrompt, exceedsOpencodeCeiling } from './opencode-dispatch.mjs';
import { outcomeOf } from './observer.mjs';
import { compileScope } from './scope.mjs';
import { release } from './attempts.mjs';
import { RULEBOOK_PREFIXES, clearUnattended, readUnattended, writeUnattended } from '../unattended-flag.mjs';
import { sweepVariants } from '../lib/secrets.mjs';
import { stopClassOf } from './stop-class.mjs';
import { verifyAttemptDiff } from './verify.mjs';

/** Explicit opt-in to runner mode (design note v2, item c). */
export const RUNNER_OWNED_LABEL = 'runner-owned';

/**
 * The runner's own threat-model limits (RP-619 owner decision c25903), in
 * the one wording every document that quotes it shares: not a sandbox, run
 * with the operator's own privileges, items chosen by the operator
 * (`runner-owned`) — never from an untrusted source, which the owner's
 * decision states as a limit, not a mechanism this module enforces. Printed
 * once at CLI start (`runCli`) and quoted verbatim by the ADR, the template
 * `AGENTS.md` runner section and `docs/command-contract.md`'s runner-layer
 * entry; see test/template/runner-limits.test.ts (absent in a generated
 * rig) › "the ADR, the template AGENTS.md runner section, and
 * docs/command-contract.md's runner-layer entry all carry
 * RUNNER_LIMITS_LINE verbatim" and test/template/runner-cli.test.ts
 * (absent in a generated rig) › "prints the limits line once at start,
 * before any dispatch".
 */
export const RUNNER_LIMITS_LINE =
  "rig runner: not a sandbox — sessions run with the operator's privileges and can reach what the operator's user can reach; use it only for runner-owned items the operator chose, never for items from an untrusted source.";

const DISPATCHER_REASON_PATTERN = /^opencode-[a-z0-9-]+$/;

/**
 * The OpenCode dispatcher's own hold reason, from check-run's own capture of
 * its stderr tail (`checkResult.tail`). `null` when absent, or the last
 * non-empty line does not match `DISPATCHER_REASON_PATTERN`.
 * @param {{ tail?: string } | null} checkResult
 * @returns {string | null}
 */
const dispatcherReasonFrom = (checkResult) => {
  const text = typeof checkResult?.tail === 'string' ? checkResult.tail : null;
  if (text === null) return null;
  const lines = text.split('\n');
  let lastLine = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (trimmed !== '') {
      lastLine = trimmed;
      break;
    }
  }
  return lastLine !== null && DISPATCHER_REASON_PATTERN.test(lastLine) ? lastLine : null;
};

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

  await ports.attempts.recordFlagIntent({ ...ctx, flagIntent: { item, runDir, allow } });
  try {
    await ports.unattended.write({ item, runDir, allow });
  } catch {
    return { verdict: 'hold', reason: 'unattended-flag-write-failed' };
  }

  const armed = ports.unattended.read();
  if (armed.on !== true || armed.item !== item || armed.runDir !== runDir) {
    return { verdict: 'hold' };
  }

  await ports.run();
  return { verdict: 'armed' };
};

const sameAllowList = (a, b) => a.length === b.length && a.every((entry, index) => entry === b[index]);

export const clearUnattendedAttempt = async (ctx, ports) => {
  const armed = ports.unattended.read();
  if (armed.on !== true || armed.item !== ctx.item) return { verdict: 'hold' };

  const [flagRunDir, attemptRunDir] = await Promise.all([ports.realpath(armed.runDir), ports.realpath(ctx.runDir)]);
  if (flagRunDir !== attemptRunDir) return { verdict: 'hold' };

  if (!sameAllowList(armed.allow ?? [], ctx.allow ?? [])) {
    return { verdict: 'hold', reason: 'unattended-flag-allow-changed' };
  }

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

export const main = async (_argv, { platform = process.platform, print } = {}) => {
  // RP-619 S7 (owner decision c25903): the runner supports macOS only. See
  // test/template/runner-selection.test.ts › "refuses linux the same way
  // win32 is refused, naming macOS as the only supported platform (RP-619 S7)".
  if (platform === 'win32') {
    const result = { ok: false, reason: 'win32-unsupported' };
    print?.('runner is supported on macOS, not win32\n');
    return result;
  }
  if (platform !== 'darwin') {
    const result = { ok: false, reason: 'platform-unsupported' };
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
  const retainTerminal = async (outcomeIn) => {
    const outcome = { ...outcomeIn, allow: ctx.allow ?? [] };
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
      data: {
        item: ctx.item,
        token: ctx.token,
        outcome: result.outcome,
        reason,
        duplicateExitStatus: duplicate.status,
        allow: ctx.allow ?? [],
      },
    });
    return result;
  }

  // `ctx.scopeBaseline` is `{ ok, baseline | reason }`, computed from the
  // ticket the caller already resolved. `ok: false` never holds the attempt —
  // `acquire` stores the reason as `scopeBaselineError` instead, and only
  // `--runner-attempt` later reads that absence as unverifiable.
  const scopeBaseline = ctx.scopeBaseline?.ok === true ? ctx.scopeBaseline.baseline : undefined;
  const scopeBaselineError = ctx.scopeBaseline?.ok === false ? ctx.scopeBaseline.reason : undefined;

  const acquired = await ports.attempts.acquire({ ...ctx, scopeBaseline, scopeBaselineError, now: ports.now() });
  if (!acquired.ok) {
    const result = { outcome: 'hold', reason: 'exists', stop: false };
    await ports.journal.recordEvent({
      kind: 'attempt-terminal',
      data: { item: ctx.item, token: ctx.token, outcome: result.outcome, reason: result.reason, allow: ctx.allow ?? [] },
    });
    return result;
  }
  const worktreeAdded = await ports.git(['worktree', 'add', ctx.worktree, ctx.branch]);
  if (worktreeAdded.status !== 0) {
    // `ports.git` itself may have refused the add before even trying it (an
    // origin fetch or origin-head check that runs just before the real
    // `worktree add` — see `runCliAttempt`'s `git` wrapper below), and names
    // the reason on the result it returns. Only a bare git failure with no
    // such reason falls back to the generic one.
    const outcome = { outcome: 'hold', reason: worktreeAdded.reason ?? 'worktree-add-failed', allow: ctx.allow ?? [] };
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
  const projectTerminal = async (outcomeIn) => {
    const outcome = { ...outcomeIn, allow: ctx.allow ?? [] };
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

  // A throw from registering or waiting on the check-run child still runs
  // the attempt-records sweep once; the same error is then rethrown.
  const sweepOnceThenRethrow = async (error) => {
    if (typeof ports.sweepAttemptRecords === 'function') {
      try {
        await ports.sweepAttemptRecords();
      } catch {
        // the original error above still wins
      }
    }
    throw error;
  };

  let spawned;
  let armed;
  try {
    armed = await runUnattendedAttempt(ctx, {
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
  } catch (error) {
    await sweepOnceThenRethrow(error);
  }
  if (armed.verdict !== 'armed') {
    const outcome = { outcome: 'hold', reason: armed.reason ?? 'unattended-flag-not-owned' };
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
    try {
      checkResult = await ports.child.wait(spawned);
    } finally {
      process.removeListener('SIGINT', interrupt);
    }
  } catch (error) {
    await sweepOnceThenRethrow(error);
  }
  const stopClass = stopClassOf(checkResult, { interrupted });

  // The attempt directory is searched for the configured credential
  // before any terminal reason is decided.
  let recordsSweep;
  let recordsReason = null;
  if (typeof ports.sweepAttemptRecords === 'function') {
    recordsSweep = await ports.sweepAttemptRecords();
    recordsReason =
      recordsSweep?.outcome === 'hit'
        ? 'credential-in-attempt-records'
        : recordsSweep?.outcome === 'unreadable'
          ? 'attempt-records-unreadable'
          : recordsSweep?.outcome === 'bound'
            ? 'attempt-records-bound'
            : null;
  }
  const recordsOutcomeFields =
    recordsReason === 'credential-in-attempt-records' ? { recordsRemoved: recordsSweep.recordsRemoved } : {};

  if (!interrupted && checkResult === null && (await ports.child.detachedLiveness?.(spawned)) === 'unknown') {
    const outcome = recordsReason
      ? {
          outcome: 'hold',
          reason: recordsReason,
          stopClass: stopClass.class,
          detachedLiveness: 'unknown',
          ...recordsOutcomeFields,
        }
      : { outcome: 'hold', reason: 'detached-liveness-unknown', stopClass: stopClass.class };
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
      // OpenCode's own dispatcher exit (3) never writes a digest at all —
      // its hold reason is carried separately, via check-run's own capture
      // of the dispatcher's output, rather than read as a plain
      // digest-unreadable hold.
      terminalOutcome =
        ctx.config.harness === 'opencode'
          ? {
              outcome: 'hold',
              reason: 'opencode-hold',
              dispatcherReason: dispatcherReasonFrom(checkResult),
            }
          : { outcome: 'hold', reason: 'digest-unreadable' };
    }
    if (!terminalOutcome) {
      if (digest.init?.trusted !== true) {
        // Among untrusted digests, one that names at least one MCP server
        // (`inspectInit` counted it, whether or not it was allowed) holds as
        // `unexpected-mcp-servers`; one that names none at all — `init`
        // missing entirely, or carrying the `servers: [], count: 0` sentinel
        // — holds as `session-init-missing` instead.
        const init = digest.init;
        const sawServers = (Array.isArray(init?.servers) && init.servers.length > 0) || (init?.count ?? 0) > 0;
        terminalOutcome = {
          outcome: 'hold',
          reason: sawServers ? 'unexpected-mcp-servers' : 'session-init-missing',
          init,
        };
      } else {
        // RP-680 (Decision 8): an OpenCode-shaped `usageOfOpencode` digest
        // carries `source: 'steps'`, unrecognised by `exceedsCeiling`'s own
        // `KNOWN_USAGE_SOURCES` — select the harness's own ceiling check
        // rather than teach the Claude one a second source.
        const ceilingCheck = ctx.config.harness === 'opencode' ? exceedsOpencodeCeiling : exceedsCeiling;
        const ceiling = ceilingCheck(digest.usage, ctx.config);
        if (ceiling.exceeded) terminalOutcome = { outcome: 'hold', reason: ceiling.reason };
      }
      if (!terminalOutcome && stopClass.action !== 'continue') {
        terminalOutcome = { outcome: 'hold', reason: stopClass.class, stopClass: stopClass.class, usage: digest.usage };
      }
    }
  }

  if (recordsReason) {
    terminalOutcome = { outcome: 'hold', reason: recordsReason, stopClass: stopClass.class, ...recordsOutcomeFields };
  }

  // RP-619 P4 (owner ruling c25930 (a); rationale: `snapshotRunnerScripts`'s
  // own header comment, below `handBackNativeAttempt`). Re-checking HERE,
  // before `ports.checks.runOutsideChecks()` spawns anything AND before any
  // early hold below is returned, means a mismatch holds the attempt as
  // `runner-scripts-changed` — superseding whatever reason an early hold
  // would otherwise carry, except a credential already found in the
  // attempt's own records above, which stays `credential-in-attempt-records`
  // — and runs not even ONE configured DoD check
  // (`test/template/runner-cli.test.ts`, absent in a generated rig, ›
  // "holds runner-scripts-changed and spawns no DoD check when the session
  // edits the main checkout's check-run.mjs", › "holds runner-scripts-changed
  // when the session writes to the shared git config from its worktree",
  // and › "holds runner-scripts-changed when the session edits the main
  // checkout's .claude/runner.json"). `stop: true` also ends the whole
  // runner loop, so a later plan item is never attempted either. The
  // control, › "does not hold runner-scripts-changed for a session that
  // changes only files inside its own attempt worktree", pins that an
  // ordinary worktree-only change never trips this.
  if (typeof ports.verifyScripts === 'function' && (await ports.verifyScripts())?.ok !== true) {
    const outcome =
      recordsReason === 'credential-in-attempt-records'
        ? { outcome: 'hold', reason: recordsReason, runnerScriptsChanged: true, ...recordsOutcomeFields }
        : recordsReason
          ? { outcome: 'hold', reason: 'runner-scripts-changed', attemptRecords: recordsSweep.outcome }
          : { outcome: 'hold', reason: 'runner-scripts-changed' };
    await retainTerminal(outcome);
    return { ...outcome, stop: true };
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
      const outcome = { outcome: 'hold', reason: cleared.reason ?? 'unattended-flag-not-owned', stopClass: stopClass.class };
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
      // `recordsOutcomeFields` is only ever non-empty for this one reason,
      // so no other terminal outcome's returned shape gains a field here.
      ...(terminalOutcome.reason === 'credential-in-attempt-records' ? recordsOutcomeFields : {}),
      stop:
        terminalJournaled === false ||
        interrupted ||
        terminalOutcome.reason !== stopClass.class ||
        stopClass.action === 'stop-runner',
    };
  }

  // RP-619 P8 — a native attempt's pushed diff is verified against the
  // item's configured scope and swept for a credential shape BEFORE any
  // outside check runs, never after (`verifyAttemptDiff`, `runner/verify.mjs`).
  // `ports.verifyAttemptDiff` is optional: only the native CLI wiring
  // (`runCliAttempt`) supplies it, so every other caller of this generic
  // `runAttempt` (the ports-driven unit tests) keeps its unchanged behaviour.
  // A refusal here is a HOLD with the refusal's own fixed reason — never
  // routed through `outcomeOf`, whose own hold vocabulary is a different,
  // closed set — and `stop` is `true` only for `secret-in-diff` and
  // `diff-unverifiable`; every other refusal (`item-scope-missing`,
  // `diff-out-of-scope`) lets the next queue item be attempted. The attempt
  // directory's own credential sweep (`credential-in-attempt-records`,
  // `attempt-records-unreadable`, `attempt-records-bound`) is a separate,
  // earlier seam — `ports.sweepAttemptRecords`, above — and never reaches
  // this refusal list at all.
  let verifiedHead = null;
  if (typeof ports.verifyAttemptDiff === 'function') {
    const verification = await ports.verifyAttemptDiff();
    if (verification?.refused) {
      const refusalOutcome = { outcome: 'hold', reason: verification.refused, stopClass: stopClass.class };
      const cleared = await clearUnattendedAttempt(ctx, {
        unattended: ports.unattended,
        realpath: ports.realpath,
      });
      if (cleared.verdict !== 'cleared') {
        const outcome = { outcome: 'hold', reason: cleared.reason ?? 'unattended-flag-not-owned', stopClass: stopClass.class };
        await retainTerminal(outcome);
        return { ...outcome, stop: true };
      }
      if (!(await projectTerminal(refusalOutcome))) {
        return { outcome: refusalOutcome.outcome, reason: refusalOutcome.reason, stop: true };
      }
      try {
        await ports.attempts.reconcileTerminal({
          commonDir: ctx.commonDir,
          item: ctx.item,
          journal: ports.journal,
          afterStep: () => {},
        });
        return {
          outcome: refusalOutcome.outcome,
          reason: refusalOutcome.reason,
          stop: verification.stop === true || verification.refused === 'diff-unverifiable',
        };
      } catch {
        return { outcome: refusalOutcome.outcome, reason: refusalOutcome.reason, stop: true };
      }
    }
    verifiedHead = verification?.head ?? null;
  }

  const checks = await ports.checks.runOutsideChecks(verifiedHead);
  const outcome = await ports.observer.outcomeOf({
    before,
    baseSha: ctx.baseSha,
    attemptBranch: ctx.branch,
    checks,
    digest,
    verifiedHead,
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
    const outcome = { outcome: 'hold', reason: cleared.reason ?? 'unattended-flag-not-owned', stopClass: stopClass.class };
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
      // A sweep finding can replace the reason; `detachedLiveness` then
      // carries the unresolved liveness.
      if (
        record.terminal.outcome?.reason === 'detached-liveness-unknown' ||
        record.terminal.outcome?.detachedLiveness === 'unknown'
      )
        return { stop: true };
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
        allow: record.flagIntent?.allow ?? [],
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
 * `GIT_NO_REPLACE_OBJECTS=1` (c25903) closes the matching read-substitution
 * path: without it, a session-planted `refs/replace/<object-id>` swaps the
 * content any `gitResult` call sees for that object — including the base
 * `dod-checks.json` blob the outside check reads via `git show
 * <baseSha>:...` — for one the session chose, even though the ref/commit it
 * names is never touched. `test/template/runner-cli.test.ts` › "a
 * refs/replace planted for the base dod-checks.json blob does not change
 * the commands the outside checks run" (absent in a generated rig).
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
        // RP-619 r4 S2: the same minimal allowlist S1 gives a DoD
        // check (reused, not re-spelled), never the runner's full ambient
        // `process.env` — `withoutGitLocation` still strips `GIT_DIR` et al.
        // on top, though the allowlist never carries one of those names.
        // `GIT_NO_REPLACE_OBJECTS` — see the doc comment above this function.
        env: withoutGitLocation(minimalChildEnv({ GIT_NO_REPLACE_OBJECTS: '1' })),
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

// RP-619 P4 (owner ruling c25930 (a)): a session working in its attempt
// worktree shares the main checkout's git common dir, so it can write files
// the runner itself will respawn for a LATER step of the SAME run without
// ever leaving its own worktree — `git config` with no `--local`/
// `--worktree` flag resolves to the shared `<commonDir>/config` unless
// `extensions.worktreeConfig` is on, which this runner never turns on. That
// is "a session-made change to what the runner later runs or reads", in
// scope per the threat model (c25903); the runner is not a sandbox and
// deliberate credential reading/network stays out of scope.
//
// `snapshotRunnerScripts(root)` hashes every regular file under the paths
// `RULEBOOK_PREFIXES` names, plus the shared git config: the shared
// `<git-common-dir>/config`'s own entries (read through `git config --file
// <path> --list --null`, never the raw file bytes — see
// `sharedGitConfigEntries`, below) into one sha256 digest, taken once at
// CLI start (`runCli`, below, right after the runner config is confirmed
// valid). `scriptsUnchanged(root, snapshot)` recomputes the same digest and
// compares — wired through the `verifyScripts` port `runCliAttempt`
// constructs below, and called again in `runAttempt` before any early hold
// and before the outside-checks phase (which is what spawns each configured
// DoD command — see `runAttempt`'s own call site). A mismatch holds the
// attempt as `runner-scripts-changed` and stops the run; nothing further is
// spawned for ANY item (`test/template/runner-cli.test.ts`, absent in a
// generated rig, › "holds runner-scripts-changed and spawns no DoD check
// when the session edits the main checkout's check-run.mjs", › "holds
// runner-scripts-changed when the session writes to the shared git config
// from its worktree", and › "holds runner-scripts-changed when the session
// edits the main checkout's .claude/runner.json"; the control, › "does not
// hold runner-scripts-changed for a session that changes only files inside
// its own attempt worktree", pins that an ordinary worktree-only change is
// never held on this ground). Per-prefix coverage:
// `test/template/runner-rulebook-snapshot.test.ts` (absent in a generated
// rig) › "every imported RULEBOOK_PREFIXES entry is covered by exactly one
// representative test path".
//
// Controller ruling (b) (RP-619 P4 false positive): `git push -u origin
// <branch>` from inside the attempt worktree is ordinary plumbing, not
// tampering, and it writes `branch.<branch>.remote`/`branch.<branch>.merge`
// into this same shared config (worktrees here share one config because
// this runner never turns on `extensions.worktreeConfig`). Every
// `branch.*` entry is therefore excluded from the hash — `core.*`,
// `credential.*`, `url.*`, `include*`, `remote.*` and everything else
// stay watched (`test/template/runner-cli.test.ts`, absent in a generated
// rig, › "does not hold runner-scripts-changed when the session's push
// sets upstream tracking for its attempt branch").
//
// Bounded, so a crafted or merely huge `.claude/scripts/` tree cannot turn
// this into unbounded work: `MAX_RUNNER_SCRIPT_FILES` (20,000) and
// `MAX_RUNNER_SCRIPT_BYTES` (200 MiB) are fixed ceilings. Crossing either
// one makes `snapshotRunnerScripts` throw rather than hash a truncated,
// silently partial view — undriven by any test as of this change, so read
// this as the limit it is, not as a proven refusal. This code lives in
// `runner.mjs` rather than its own module so that adding it never changes
// this layer's declared file count in `layers.json`
// (`test/template/layers-split.test.ts`, absent in a generated rig,
// enumerates the runner layer's files exactly, and a second test there
// requires every payload file on disk to be listed under some layer).
//
// Limit: this watches exactly the paths named above. A session that
// tampers anything OUTSIDE them — an environment variable, a binary on
// `PATH` — is out of scope for this check, same as the threat model's own
// boundary.
const MAX_RUNNER_SCRIPT_FILES = 20_000;
const MAX_RUNNER_SCRIPT_BYTES = 200 * 1024 * 1024;

const collectRunnerScriptFiles = (dir, out) => {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRunnerScriptFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
    // Symlinks and other non-regular entries are deliberately skipped: this
    // check reads file CONTENT, and following a symlink out of the watched
    // tree would hash something this function never named.
    if (out.length > MAX_RUNNER_SCRIPT_FILES) {
      throw new Error(`refusing to hash more than ${MAX_RUNNER_SCRIPT_FILES} runner script files under ${dir}`);
    }
  }
};

// Controller ruling (b): the shared config is read as PARSED entries
// (`git config --file <path> --list --null`, via the SAME safe git
// flags/env every other call in this module uses — `gitResult`, above),
// never as raw file bytes, specifically so `branch.<name>.remote`/
// `branch.<name>.merge` — ordinary upstream-tracking plumbing a session's
// own `git push -u` writes for its OWN attempt branch — can be excluded by
// key while every other key (`core.*`, `credential.*`, `url.*`,
// `include*`, `remote.*`, …) stays watched. `--list --null` separates
// whole entries with `\0` and each entry's name/value with the first
// `\n` — never `=`, so a value containing `=` or embedded newlines is
// still split correctly.
const BRANCH_CONFIG_KEY_PREFIX = 'branch.';

const sharedGitConfigEntries = (root) => {
  const gitConfigPath = join(commonDirOf(root), 'config');
  try {
    if (!statSync(gitConfigPath).isFile()) return [];
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const listed = gitResult(['config', '--file', gitConfigPath, '--list', '--null'], root);
  if (listed.status !== 0) {
    throw new Error(`could not list the shared git config at ${gitConfigPath}`);
  }
  return listed.stdout
    .split('\u0000')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const newline = entry.indexOf('\n');
      return newline === -1 ? [entry, ''] : [entry.slice(0, newline), entry.slice(newline + 1)];
    })
    .filter(([name]) => !name.startsWith(BRANCH_CONFIG_KEY_PREFIX))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
};

// A `RULEBOOK_PREFIXES` entry is a repo-relative slash path; this turns one
// into the path segments `join` expects, regardless of the host separator.
const toPathSegments = (prefix) => prefix.split('/').filter(Boolean);

export const snapshotRunnerScripts = (root) => {
  const files = [];
  for (const prefix of RULEBOOK_PREFIXES) {
    const full = join(root, ...toPathSegments(prefix));
    if (prefix.endsWith('/')) {
      collectRunnerScriptFiles(full, files);
      continue;
    }
    try {
      if (statSync(full).isFile()) files.push(full);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  if (files.length > MAX_RUNNER_SCRIPT_FILES) {
    throw new Error(`refusing to hash more than ${MAX_RUNNER_SCRIPT_FILES} runner script files under ${root}`);
  }

  const hash = createHash('sha256');
  let totalBytes = 0;
  for (const file of files.sort()) {
    const label = relative(root, file).replaceAll('\\', '/');
    // Stat before read: an oversized file throws on its size alone, never
    // read into memory.
    const { size } = statSync(file);
    totalBytes += size;
    if (totalBytes > MAX_RUNNER_SCRIPT_BYTES) {
      throw new Error(`refusing to hash more than ${MAX_RUNNER_SCRIPT_BYTES} bytes of runner scripts under ${root}`);
    }
    const content = readFileSync(file);
    hash.update(label);
    hash.update('\u0000');
    hash.update(content);
    hash.update('\u0000');
  }

  hash.update('shared-git-config');
  hash.update('\u0000');
  for (const [name, value] of sharedGitConfigEntries(root)) {
    totalBytes += name.length + value.length;
    if (totalBytes > MAX_RUNNER_SCRIPT_BYTES) {
      throw new Error(`refusing to hash more than ${MAX_RUNNER_SCRIPT_BYTES} bytes of runner scripts under ${root}`);
    }
    hash.update(name);
    hash.update('\u0000');
    hash.update(value);
    hash.update('\u0000');
  }

  return { digest: hash.digest('hex') };
};

// `true` only when a fresh snapshot matches `baseline` exactly. Any failure
// to recompute (a file now unreadable, the tree now over budget) is
// `false` — the same fail-closed reading as a changed digest, never a
// reason to assume nothing moved.
const scriptsUnchanged = (root, baseline) => {
  try {
    return snapshotRunnerScripts(root).digest === baseline.digest;
  } catch {
    return false;
  }
};

// RP-683 — a session that writes a configured credential into a file inside
// its own attempt directory, never committed or pushed, reaches no sweep at
// all unless the attempt directory itself is searched. Bounded (entry count,
// bytes per file) and never follows a symlink: `.claude/rules/invariants.md`'s
// "a guard that fails open must do provably bounded work" — every directory
// entry (file or directory) counts against the entry bound, so many empty
// directories cross it exactly as many files would. Three distinct, mutually
// exclusive outcomes, never collapsed into one: `hit` (a credential value
// found; removal of every matched file is attempted before this returns,
// and the outcome carries `recordsRemoved: true` only when every one of
// them succeeded), `unreadable` (an entry
// could not be listed, stat'ed or read — nothing is removed, since nothing
// was confirmed clean or matched), and `bound` (the entry-count or
// per-file-byte limit was crossed — nothing is removed; an oversized or
// over-counted tree is held, never silently trimmed).
const MAX_ATTEMPT_RECORDS_ENTRIES = 2000;
const MAX_ATTEMPT_RECORDS_FILE_BYTES = 10 * 1024 * 1024;

const sweepAttemptDirectoryForSecrets = ({ attemptDir, tokenValues }) => {
  const variants = sweepVariants(tokenValues);
  if (variants.length === 0) return { outcome: 'clean' };

  const matches = [];
  let entryCount = 0;
  let outcome = null;

  const walk = (dir) => {
    if (outcome) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      outcome = 'unreadable';
      return;
    }
    for (const entry of entries) {
      if (outcome) return;
      // Never followed, in either direction — a symlinked entry is simply
      // excluded from this sweep, never read, recursed through, or counted.
      if (entry.isSymbolicLink()) continue;
      entryCount += 1;
      if (entryCount > MAX_ATTEMPT_RECORDS_ENTRIES) {
        outcome = 'bound';
        return;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      let size;
      try {
        size = statSync(full).size;
      } catch {
        outcome = 'unreadable';
        return;
      }
      if (size > MAX_ATTEMPT_RECORDS_FILE_BYTES) {
        outcome = 'bound';
        return;
      }
      let text;
      try {
        text = readFileSync(full, 'utf8');
      } catch {
        outcome = 'unreadable';
        return;
      }
      if (variants.some((variant) => text.includes(variant))) matches.push(full);
    }
  };
  walk(attemptDir);

  if (outcome) return { outcome };
  if (matches.length === 0) return { outcome: 'clean' };

  let recordsRemoved = true;
  for (const file of matches) {
    try {
      rmSync(file, { force: true });
    } catch {
      // the hold below still stands either way — `recordsRemoved: false`
      // carries the failed removal to the terminal record instead.
      recordsRemoved = false;
    }
  }
  return { outcome: 'hit', recordsRemoved };
};

// Message overrides naming `opencodeKeyFile`, never `claudeTokenFile` —
// `config.mjs` never lets this setting coexist with `claudeTokenFile`.
// Shared by the read below and the mid-attempt rotation re-read
// (`verifyAttemptDiffPort`'s own `rotatedOpencodeKey`), one message set
// rather than two copies. RP-683: `minLength: 16` refuses a
// trivially short value at attempt start, before `opencode` is ever
// invoked — `readCredentialFile` otherwise accepts any single non-empty
// line, however short.
const OPENCODE_KEY_FILE_MESSAGES = {
  notRegularMessage: 'opencodeKeyFile must be a regular file, not a symlink',
  modeMessage: 'opencodeKeyFile must be readable by its owner only (mode 0600 or stricter)',
  sizeMessage: 'opencodeKeyFile exceeds its size bound',
  invalidLineMessage: 'opencodeKeyFile must contain exactly one non-empty line',
  minLength: 16,
  shortMessage: 'opencodeKeyFile must be at least 16 characters',
};

const runCliAttempt = async ({
  root,
  configPath,
  config,
  runDir,
  ticket,
  journal,
  queueAdapter,
  queueOptions,
  scriptsSnapshot,
}) => {
  const claudeToken =
    typeof config.claudeTokenFile === 'string' ? await readClaudeToken(config.claudeTokenFile) : undefined;
  // Joins the pushed-diff credential search; the dispatcher reads the file itself.
  const opencodeKey =
    typeof config.opencodeKeyFile === 'string'
      ? await readCredentialFile(config.opencodeKeyFile, OPENCODE_KEY_FILE_MESSAGES)
      : undefined;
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

  // RP-685: the scope key is the tracker ticket id for every adapter except
  // `plan-md`, which has none — there the key is the item's own TITLE (owner
  // ruling RP-619 c25930 (c)). Looked up once and shared with
  // `verifyAttemptDiffPort` below, rather than two expressions.
  const scopeKey = queueAdapter.name === 'plan-md' ? ticket.title : ticket.id;
  const itemConfig = config.items?.[scopeKey];
  const allow = Array.isArray(itemConfig?.allow) ? itemConfig.allow : [];

  // Computed from the SAME ticket already resolved above — never a second
  // tracker read — so `--runner-attempt` can later compare against exactly
  // what this attempt took up. `ok: false` never blocks this attempt; it is
  // stored as `scopeBaselineError` instead (see `runAttempt`, below).
  let scopeBaseline;
  try {
    scopeBaseline = { ok: true, baseline: openScopeFingerprintOf({ projectRoot: root, ticket }) };
  } catch (error) {
    scopeBaseline = { ok: false, reason: error?.message ?? String(error) };
  }

  const ctx = {
    commonDir,
    item: ticket.id,
    token,
    baseSha: base.defaultSha,
    branch,
    scopeBaseline,
    worktree,
    runDir: attemptDir,
    attemptDir,
    config,
    allow,
  };
  const prompt = (config.harness === 'opencode' ? buildOpencodePrompt : buildPrompt)(
    ticket.body ?? ticket.title,
    branch,
  );
  const promptFile = join(attemptDir, 'runner-prompt.txt');
  writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
  chmodSync(promptFile, 0o600);
  // One selection point (same pattern as the ceiling check above): the
  // recorded harness follows `config.harness`, never a hardcoded literal.
  const effectStarted =
    config.harness === 'opencode'
      ? {
          harness: 'opencode',
          argvDigest: argvDigest(buildOpencodeArgv(config)),
          maxTurns: config.maxTurns,
        }
      : {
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
      // the worktree — an origin that moved between the snapshot and here
      // (a host-side merge landing in that window) must hold, never silently
      // add the worktree from a base that is no longer origin's head.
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
  // The check-run wrapper (spawned below) and the claude-dispatch `exec`
  // wrapper it in turn spawns (inheriting this same environment — neither
  // process passes its own `env` option to that child) get ONLY the
  // allowlisted environment `minimalChildEnv` exports, never the runner's
  // own ambient `process.env` (`JIRA_*`, `GITHUB_TOKEN`, `GH_TOKEN`,
  // `CLAUDE*`, any other `RIG_*`) — same allowlist the `claude` child itself
  // already used, via the one list `minimalChildEnv` exports (per
  // `invariants.md`'s "one mechanism, one implementation") —
  // `test/template/runner-cli.test.ts` (absent in a generated rig) › "the
  // check-run wrapper and the claude-dispatch wrapper receive only the
  // allowlisted environment".
  const flagEnv = minimalChildEnv({ CLAUDE_PROJECT_DIR: worktree, RIG_RUN_DIR: attemptDir });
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
      // `config.harness === 'opencode'` spawns `opencode-dispatch.mjs exec`,
      // never `claude-dispatch.mjs` — and never with `--token-stdin`:
      // `config.mjs` refuses `claudeTokenFile` together with harness:
      // "opencode", so `claudeToken` is always undefined on this path.
      const dispatchScript =
        config.harness === 'opencode' ? './opencode-dispatch.mjs' : './claude-dispatch.mjs';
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
          fileURLToPath(new URL(dispatchScript, import.meta.url)),
          'exec',
          ...(typeof claudeToken === 'string' ? ['--token-stdin'] : []),
          '--attempt-dir',
          attemptDir,
          '--config',
          configPath,
          '--prompt-file',
          promptFile,
        ],
        {
          cwd: worktree,
          env: flagEnv,
          stdio: typeof claudeToken === 'string' ? ['pipe', 'inherit', 'inherit'] : 'inherit',
        },
      );
      if (typeof claudeToken === 'string' && spawned.stdin) {
        spawned.stdin.on('error', () => {});
        spawned.stdin.end(claudeToken);
      }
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
    outcomeOf: ({ before, baseSha, attemptBranch, checks, verifiedHead }) => {
      const after = originSnapshot(root, defaultBranch);
      const pushedHead = after.refs[attemptBranch];
      // The outside checks ran against `verifiedHead`; this fresh origin
      // snapshot must prove it is still the attempt branch's actual tip.
      if (typeof verifiedHead === 'string' && verifiedHead !== '' && pushedHead !== verifiedHead) {
        return { outcome: 'hold', reason: 'diff-unverifiable' };
      }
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
    runOutsideChecks: (verifiedHead) => {
      const journalEvents = () => {
        const run = readRun({ runDir: attemptDir });
        return [...run.decisions, ...run.events];
      };
      // RP-619 P8: the worktree-HEAD match below compares against the SAME
      // head the diff check already verified, never a second fresh read of
      // origin that a race on the shared branch could move out from under
      // this call.
      const pushedHead =
        typeof verifiedHead === 'string' && verifiedHead !== ''
          ? verifiedHead
          : (originSnapshot(root, defaultBranch).refs[branch] ?? '');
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
        pushedHead,
        checkRun: fileURLToPath(new URL('../check-run.mjs', import.meta.url)),
        attemptDir,
        timeoutS: config.checkTimeoutS,
        graceS: config.graceS,
      });
    },
  };
  // RP-619 P8 — the pushed attempt diff, verified against the item's
  // configured scope and swept for a credential shape before any outside
  // check runs (`runAttempt`'s own `ports.verifyAttemptDiff` seam, above).
  // `scopeKey`/`itemConfig` are the same lookup `ctx.allow` above already made.
  const verifyAttemptDiffPort = async () => {
    // RP-683 — immediately before the pushed-diff sweep below,
    // re-read `opencodeKeyFile`: a rotation that happened strictly after
    // this process's own earlier read (above, before the session) is
    // otherwise a value the sweep has never heard of. A re-read that fails
    // the file's own rules never fails the attempt for that alone — only
    // the value already read at the start keeps being swept. The attempt
    // directory itself is already swept generically, in `runAttempt`
    // (`ports.sweepAttemptRecords`, below), using the un-rotated value,
    // before this port is reached.
    let rotatedOpencodeKey;
    if (typeof config.opencodeKeyFile === 'string') {
      try {
        rotatedOpencodeKey = await readCredentialFile(config.opencodeKeyFile, OPENCODE_KEY_FILE_MESSAGES);
      } catch {
        // keep sweeping the value already read at the start only.
      }
    }
    const tokenValues = [claudeToken, opencodeKey, rotatedOpencodeKey].filter(
      (value) => typeof value === 'string',
    );

    if (!itemConfig) return { refused: 'item-scope-missing', stop: false };

    const compiled = compileScope(itemConfig.scope);
    if (!compiled.ok) return { refused: compiled.reason, stop: true };

    // The expected head is read from a fresh `ls-remote` snapshot (the same
    // mechanism `originSnapshot` already is) BEFORE the fetch below — never
    // derived from a PRIOR fetch's `FETCH_HEAD`, which could be stale by the
    // time this attempt reaches here.
    const snapshot = originSnapshot(root, defaultBranch);
    const expectedHead = snapshot.refs[branch];
    if (!expectedHead) return { refused: 'diff-unverifiable', stop: true };

    // The attempt branch's OWN fetch, distinct from the base-branch fetch
    // `git`'s `worktree add` wrapper already does above — origin can move
    // the attempt branch again right after this returns (a race on the
    // shared branch); `FETCH_HEAD` must still equal the snapshot taken just
    // before it, or the verification below would read a diff this runner
    // never actually confirmed was pushed.
    const fetched = gitResult(['fetch', '--no-tags', 'origin', `refs/heads/${branch}`], root);
    if (fetched.status !== 0) return { refused: 'diff-unverifiable', stop: true };
    const fetchedHead = gitResult(['rev-parse', 'FETCH_HEAD'], root);
    if (fetchedHead.status !== 0 || fetchedHead.stdout.trim() !== expectedHead) {
      return { refused: 'diff-unverifiable', stop: true };
    }

    // `gitDir: commonDir` — the main checkout's OWN git directory, never a
    // mirror: the fetch above landed the attempt branch's objects into this
    // same store (`verify.mjs`'s own header: "Run it against the main
    // checkout's git dir instead of the mirror").
    const verification = await verifyAttemptDiff({
      gitDir: commonDir,
      base: ctx.baseSha,
      head: expectedHead,
      scope: compiled.scope,
      tokenValues,
      // RP-685: the selected item's own allow list, or none at all —
      // `verifyAttemptDiff` itself refuses any rulebook path when this is
      // empty, never defaulting one open.
      allow,
    });
    if (verification.refused) {
      return { refused: verification.refused, stop: verification.refused === 'secret-in-diff' };
    }
    return { ok: true, head: expectedHead };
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
    // RP-619 P4: re-derived fresh on every call (never cached), and
    // compared against the ONE snapshot `runCli` took at CLI start — see
    // the block above `runCliAttempt` for the full rationale and the tests
    // it drives.
    verifyScripts: () => ({ ok: scriptsUnchanged(root, scriptsSnapshot) }),
    // RP-683 — the attempt directory itself, swept from `runAttempt` before
    // any terminal reason is decided:
    // a credential left in a file there, never committed or pushed, is a
    // leak no diff-only sweep can see. Uses the un-rotated `claudeToken`/
    // `opencodeKey` read at attempt start — a rotation strictly after this
    // process's own read is still caught by the pushed-diff sweep's own
    // re-read (`verifyAttemptDiffPort`'s `rotatedOpencodeKey`, above).
    sweepAttemptRecords: () =>
      sweepAttemptDirectoryForSecrets({
        attemptDir,
        tokenValues: [claudeToken, opencodeKey].filter((value) => typeof value === 'string'),
      }),
    verifyAttemptDiff: verifyAttemptDiffPort,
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
  process.stderr.write(`${RUNNER_LIMITS_LINE}\n`);

  const root = mainCheckoutRoot(process.cwd());
  const configPath = join(root, '.claude', 'runner.json');
  const loaded = loadRunnerConfig(readFileSync(configPath, 'utf8'));
  if (!loaded.ok) {
    process.stderr.write(`invalid runner config at ${configPath}: ${loaded.reason}\n`);
    process.exitCode = 2;
    return;
  }

  // RP-619 P4: the one baseline for this whole CLI invocation, taken before
  // any dispatch — the `verifyScripts` port `runCliAttempt` builds per
  // attempt (above) always compares against THIS snapshot, never a fresh
  // one. In practice this run never reaches a second attempt after a
  // `runner-scripts-changed` hold: that hold also returns `stop: true`
  // (`runAttempt`'s own check site, above `runCliAttempt`), which ends the
  // loop before any later item is even selected.
  const scriptsSnapshot = snapshotRunnerScripts(root);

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
        scriptsSnapshot,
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
