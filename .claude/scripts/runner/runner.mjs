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
import { execFile, execFileSync, spawn } from 'node:child_process';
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
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GIT_CHILD_TIMEOUT_MS, SESSION_SAFE_GIT_FLAGS, withoutGitLocation } from '../git-env.mjs';
import { openScopeFingerprintOf } from '../lib/claim-records.mjs';
import { recordEvent, readRun, endRun } from '../run-journal.mjs';
import { sanitizeDiagnostic } from '../reconcile-external-prs.mjs';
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
  minimalChildEnv,
  readClaudeToken,
  readCredentialFile,
} from './claude-dispatch.mjs';
import { runOutsideChecks } from './checks.mjs';
import { clientOf } from './clients.mjs';
import { loadRunnerConfig } from './config.mjs';
import { outcomeOf } from './observer.mjs';
import { compileScope } from './scope.mjs';
import { checkNameOf, isKept, release, sessionOf } from './attempts.mjs';
import { RULEBOOK_PREFIXES, clearUnattended, readUnattended, writeUnattended } from '../unattended-flag.mjs';
import { GH_CHILD_TIMEOUT_MS } from '../lib/gh.mjs';
import { lsofPath } from '../lib/lsof.mjs';
import { sweepVariants } from '../lib/secrets.mjs';
import {
  clearUnattendedAttempt,
  hasCompleteCleanSurvivorReceipt,
  runSession,
  runUnattendedAttempt,
} from './session.mjs';
import { verifyAttemptDiff } from './verify.mjs';
import { gateAttempt, recordGateOutcome } from './attempt-gate.mjs';
import { gateLoop } from './gate-loop.mjs';
import { runGateRound } from './gate-round.mjs';
import { awaitChecks } from './await-checks.mjs';
import { openPullRequest } from './open-pr.mjs';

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

export { clearUnattendedAttempt, runUnattendedAttempt };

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

export const main = async (_argv, { platform = process.platform, lsof = lsofPath(), print } = {}) => {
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
  // Without it every attempt would end in a runner stop, after the money is spent.
  if (lsof === null) {
    print?.('runner needs lsof to prove that no session process is left; install it\n');
    return { ok: false, reason: 'lsof-missing' };
  }
  return { ok: true };
};

/** The writes that end a session: kept for recovery, commented on the tracker, or both. */
const terminalWriters = (ctx, ports) => {
  // The caller's own env, minus the journal-owning `RIG_RUN_DIR` — this
  // runner is the sole journal writer for its attempt, but a tracker
  // comment (`projectComment` below) is otherwise allowed to keep the
  // caller's other environment values (see `runner-comment-env.test.ts`).
  const commentEnv = { ...(ports.env ?? process.env) };
  delete commentEnv.RIG_RUN_DIR;
  const retainTerminal = async (outcomeIn) => {
    const outcome = { ...outcomeIn, allow: ctx.allow ?? [] };
    const record = await ports.attempts.recordTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      token: ctx.token,
      outcome,
      now: ports.now(),
    });
    const session = sessionOf(record ?? {});
    try {
      if (!(await ports.journal.hasTerminal?.(ctx.token, session))) {
        await ports.journal.appendTerminal({ token: ctx.token, session, item: ctx.item, terminal: { outcome } });
      }
    } catch {
      return false;
    }
    return true;
  };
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
  return { retainTerminal, projectComment, projectTerminal };
};

export const runAttempt = async (ctx, ports) => {
  // RP-619 r5 K1(a): the duplicate-work CHILD specifically gets the same
  // minimal allowlisted env the session itself gets, never the runner's
  // full ambient environment (`JIRA_*`, `GH_TOKEN`, `GITHUB_TOKEN`,
  // `CLAUDE*`, any other `RIG_*`) `commentEnv` still carries — derived from
  // the SAME allowlist `minimalChildEnv` exports, applied to the runner's
  // own env source, rather than a second list. Scoped to this one spawn
  // only: `projectComment`'s tracker-comment calls keep `commentEnv` above.
  const duplicateWorkChildEnv = minimalChildEnv({}, ports.env ?? process.env);
  delete duplicateWorkChildEnv.RIG_RUN_DIR;
  const { retainTerminal, projectComment } = terminalWriters(ctx, ports);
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

  const session = await runSession(ctx, { ...ports, before });
  return finishSession(ctx, ports, session);
};

/** Records how a session of an attempt ended. */
export const finishSession = async (ctx, ports, session) => {
  const { retainTerminal, projectTerminal } = terminalWriters(ctx, ports);

  if (session.cleared === false) {
    await retainTerminal(session.outcome);
    return session.result;
  }

  if (session.kind === 'terminal') {
    const terminalOutcome = session.outcome;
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
      // The session's `recordsOutcomeFields` is only ever non-empty for this one reason,
      // so no other terminal outcome's returned shape gains a field here.
      ...(terminalOutcome.reason === 'credential-in-attempt-records' ? session.recordsOutcomeFields : {}),
      stop:
        terminalJournaled === false ||
        session.interrupted ||
        terminalOutcome.reason !== session.stopClass.class ||
        session.stopClass.action === 'stop-runner',
    };
  }

  if (session.kind === 'diff-refusal') {
    const refusalOutcome = session.outcome;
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
        stop: session.verification.stop === true || session.verification.refused === 'diff-unverifiable',
      };
    } catch {
      return { outcome: refusalOutcome.outcome, reason: refusalOutcome.reason, stop: true };
    }
  }

  const normalTerminal = session.outcome;
  if (!(await projectTerminal(normalTerminal))) return { outcome: session.outcomeValue, stop: true };
  try {
    await ports.attempts.reconcileTerminal({
      commonDir: ctx.commonDir,
      item: ctx.item,
      journal: ports.journal,
      afterStep: () => {},
    });
    return {
      outcome: session.outcomeValue,
      stop: false,
      ...(session.verifiedHead === null ? {} : { verifiedHead: session.verifiedHead }),
    };
  } catch {
    return { outcome: session.outcomeValue, stop: true };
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

const isPid = (value) => Number.isInteger(value) && value > 0;

/** `unclear`: the round's runner or reviewer may still run, or the record does not say. */
const gateRoundOf = (gate, isAlive) => {
  if (gate === undefined) return 'none';
  if (gate === null || typeof gate !== 'object' || Array.isArray(gate)) return 'unclear';
  if (!Object.hasOwn(gate, 'running')) return 'none';
  const { runnerPid, reviewerPid } = gate;
  if (gate.running !== true || !isPid(runnerPid) || (reviewerPid !== null && !isPid(reviewerPid))) return 'unclear';
  try {
    return isAlive(runnerPid) || (reviewerPid !== null && isAlive(reviewerPid)) ? 'unclear' : 'interrupted';
  } catch {
    return 'unclear';
  }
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
      if (isKept(record) && record.terminalJournaled === true) {
        const gateRound = gateRoundOf(record.gate, isAlive);
        if (gateRound === 'unclear') return { stop: true };
        if (gateRound === 'interrupted') {
          acted = true;
          const answer = { result: 'hold', reason: 'gate-interrupted', runDir: record.gate.runDir };
          attempts.recordGate({
            commonDir, item: record.item, token: record.token, gate: { round: null, head: null, ...answer },
          });
          await journal.recordEvent({ kind: 'gate-terminal', data: { item: record.item, token: record.token, ...answer } });
        }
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

const gitResult = (args, cwd, { timeoutMs } = {}) => {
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
        ...(timeoutMs ? { timeout: timeoutMs } : {}),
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

const runGh = (args, cwd) =>
  new Promise((resolve) => {
    execFile('gh', args, { cwd, env: withoutGitLocation(), timeout: GH_CHILD_TIMEOUT_MS }, (error, stdout, stderr) =>
      resolve({ status: error ? 1 : 0, stdout, stderr: stderr || (error?.message ?? ''), timedOut: error?.killed === true }));
  });

/** One attempt may end once per session; an event without `session` is the first one's. */
const journalPort = (runDir) => ({
  recordEvent: (entry) => recordEvent({ runDir, ...entry, now: new Date().toISOString() }),
  hasTerminal: (token, session = 1) =>
    readRun({ runDir }).events.some(
      (event) =>
        event.kind === 'attempt-terminal' &&
        event.data?.token === token &&
        (Number.isInteger(event.data?.session) ? event.data.session : 1) === session,
    ),
  appendTerminal: ({ token, item, terminal, session = 1 }) =>
    recordEvent({
      runDir,
      kind: 'attempt-terminal',
      data: {
        token,
        item,
        session,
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
      (event) => event.kind === 'check-result' && event.data?.name === checkNameOf(record),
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
      (event) => event.kind === 'check-result' && event.data?.name === checkNameOf(record),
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
      (isKept(record) && record.terminalJournaled === true)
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
  if (gateRoundOf(record.gate, () => true) !== 'none') throw new Error(`hand-back refused: the gate round of ${item} has not been closed`);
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
// constructs below, and called in `runSession` (`session.mjs`) before any
// early hold and before the outside-checks phase (which is what spawns each
// configured DoD command). A mismatch holds the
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
  // stored as `scopeBaselineError` instead.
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
  const client = clientOf(config);
  const prompt = client.buildPrompt(ticket.body ?? ticket.title, branch);
  const promptFile = join(attemptDir, 'runner-prompt.txt');
  writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
  chmodSync(promptFile, 0o600);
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
  // One set per session: `sessionDir` holds its own check results.
  const makeSessionPorts = ({ sessionDir, promptFile: sessionPromptFile, checkName }) => {
    const sessionFlagEnv = minimalChildEnv({ CLAUDE_PROJECT_DIR: worktree, RIG_RUN_DIR: sessionDir });
    const sessionChild = {
      run: (command, args, options = {}) => {
        if (command === 'node' && args.includes('duplicate-work.mjs')) {
          return runChild(
            process.execPath,
            [fileURLToPath(new URL('../duplicate-work.mjs', import.meta.url)), '--ticket', ticket.id],
            { cwd: root, env: options.env, stdio: 'ignore' },
          );
        }
        if (command !== 'check-run') throw new Error(`unsupported runner child: ${command}`);
        // `config.mjs` refuses `claudeTokenFile` with any harness but claude, so
        // `--token-stdin` never reaches another client.
        const spawned = spawn(
          process.execPath,
          [
            fileURLToPath(new URL('../check-run.mjs', import.meta.url)),
            '--name',
            checkName,
            '--timeout',
            String(config.timeoutS),
            '--grace',
            String(config.graceS),
            '--',
            process.execPath,
            fileURLToPath(new URL(client.dispatchScript, import.meta.url)),
            'exec',
            ...(typeof claudeToken === 'string' ? ['--token-stdin'] : []),
            '--attempt-dir',
            sessionDir,
            '--config',
            configPath,
            '--prompt-file',
            sessionPromptFile,
          ],
          {
            cwd: worktree,
            env: sessionFlagEnv,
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
          readRun({ runDir: sessionDir }).events.find(
            (event) => event.kind === 'check-result' && event.data?.name === checkName,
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
    const sessionChecks = {
      runOutsideChecks: (verifiedHead) => {
        const journalEvents = () => {
          const run = readRun({ runDir: sessionDir });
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
          attemptDir: sessionDir,
          timeoutS: config.checkTimeoutS,
          graceS: config.graceS,
        });
      },
    };
    return {
      child: sessionChild,
      checks: sessionChecks,
      unattended: {
        read: () => readUnattended(sessionFlagEnv),
        write: (entry) => writeUnattended(entry, sessionFlagEnv),
        clear: () => clearUnattended(sessionFlagEnv),
      },
      readDigest: () => JSON.parse(readFileSync(join(sessionDir, 'session-digest.json'), 'utf8')),
      effectStarted: client.effectStarted(config, sessionDir),
    };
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
  // RP-619 P8 — the pushed attempt diff, verified against the item's
  // configured scope and swept for a credential shape before any outside
  // check runs.
  // `scopeKey`/`itemConfig` are the same lookup `ctx.allow` above already made.
  const verifyAttemptDiffPort = async () => {
    // RP-683 — immediately before the pushed-diff sweep below,
    // re-read `opencodeKeyFile`: a rotation that happened strictly after
    // this process's own earlier read (above, before the session) is
    // otherwise a value the sweep has never heard of. A re-read that fails
    // the file's own rules never fails the attempt for that alone — only
    // the value already read at the start keeps being swept. The attempt
    // directory itself is already swept (`sweepAttemptRecords`, below),
    // using the un-rotated value, before this port is reached.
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

  const attemptPorts = {
    git,
    adapter: {
      comment: (commentTicket, body, options = {}) =>
        queueAdapter.comment(commentTicket, body, { ...queueOptions, ...options }),
    },
    attempts,
    realpath: realpathSync,
    observer,
    // RP-619 P4: re-derived fresh on every call (never cached), and
    // compared against the ONE snapshot `runCli` took at CLI start — see
    // the block above `runCliAttempt` for the full rationale and the tests
    // it drives.
    verifyScripts: () => ({ ok: scriptsUnchanged(root, scriptsSnapshot) }),
    // RP-683 — the attempt directory itself, swept before any terminal
    // reason is decided:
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
    journal,
    now: () => new Date().toISOString(),
    env: withoutGitLocation(),
  };
  const result = await runAttempt(ctx, {
    ...attemptPorts,
    ...makeSessionPorts({ sessionDir: attemptDir, promptFile, checkName: checkNameOf({ token }) }),
  });

  if (config.gate?.enabled !== true || result.outcome !== 'completed' || result.stop) return result;

  const itemText = ticket.body ?? ticket.title;
  const gateCtx = { item: ticket.id, itemText, branch, worktree, attemptDir, defaultBranch, configPath, config };
  const gatePorts = {
    brakeIsOn,
    git: (args, cwd) => gitResult(args, cwd, { timeoutMs: GIT_CHILD_TIMEOUT_MS }),
    runGateRound,
    verifyScripts: attemptPorts.verifyScripts,
    recordGate: (gate) => attempts.recordGate({ commonDir, item: ticket.id, token, gate }),
    recordEvent: ({ kind, data }) => journal.recordEvent({ kind, data: { token, ...data } }),
  };

  const runRound = async ({ head }) => {
    let answer = null;
    const gated = await gateAttempt(
      { ...gateCtx, head },
      { ...gatePorts, onAnswer: (value) => { answer = value; } },
    );
    return { stop: gated.stop, answer };
  };

  const mayContinue = async () => {
    const preStop = await preAttemptStop(
      { candidates: 1 },
      { brakeIsOn, readRunState: () => readStateForSelection(runDir), stopConditionOf },
    );
    return !preStop;
  };

  const buildFixPrompt = (blockers) => client.buildPrompt(itemText, branch, blockers);

  const recordHold = ({ reason, head: holdHead, round }) =>
    recordGateOutcome(
      { item: ticket.id, head: holdHead },
      { recordGate: gatePorts.recordGate, recordEvent: gatePorts.recordEvent },
      { result: 'hold', reason, round },
    );

  // One more session of the same attempt, with its own directory.
  const runFix = async ({ prompt, number }) => {
    const fixDir = join(attemptDir, `fix-${number}`);
    mkdirSync(fixDir, { recursive: true });
    const fixPromptFile = join(fixDir, 'runner-prompt.txt');
    writeFileSync(fixPromptFile, prompt, { encoding: 'utf8', mode: 0o600 });
    chmodSync(fixPromptFile, 0o600);
    const before = await observer.snapshot();
    // Last, so a failure above leaves the finished session's record as it was.
    const reopened = attempts.reopen({ commonDir, item: ticket.id, token });
    const fixPorts = {
      ...attemptPorts,
      ...makeSessionPorts({ sessionDir: fixDir, promptFile: fixPromptFile, checkName: checkNameOf(reopened) }),
    };
    const fixCtx = { ...ctx, runDir: fixDir, attemptDir: fixDir };
    const session = await runSession(fixCtx, { ...fixPorts, before });
    return finishSession(fixCtx, fixPorts, session);
  };

  const looped = await gateLoop({ head: result.verifiedHead, itemText, branch }, { runRound, mayContinue, buildFixPrompt, runFix, recordHold });
  if (looped.error) process.stderr.write(`gate loop stopped: ${sanitizeDiagnostic(looped.error.message)}\n`);
  if (!looped.answer) return { ...result, stop: looped.stop };

  const gh = (args) => runGh(args, root);
  const addToGate = (fields) =>
    gatePorts.recordGate({ ...attempts.readRecord(commonDir, ticket.id).record.gate, ...fields });
  const { requiredChecks, checkWaitS } = config.gate;
  try {
    const { message, ...pullRequest } = await openPullRequest(
      {
        item: ticket.id, title: ticket.title ?? '', branch, base: defaultBranch, head: looped.head, runDir: attemptDir,
        round: looped.answer.round, reviewers: looped.answer.reviewers, requiredChecks,
      },
      {
        remoteHead: () => originSnapshot(root, defaultBranch).refs[branch] ?? null,
        gh,
      },
    );
    const { result: prResult, number, url } = pullRequest;
    await gatePorts.recordEvent({ kind: 'pull-request', data: { item: ticket.id, ...pullRequest } });
    if (prResult !== 'hold') addToGate({ pr: { number, url } });
    if (message !== undefined) process.stderr.write(`no pull request for ${ticket.id}: ${pullRequest.reason}: ${message}\n`);
    if (prResult === 'hold' || requiredChecks.length === 0) return { ...result, stop: false };

    const checks = await awaitChecks(
      { head: looped.head, names: requiredChecks, waitS: checkWaitS },
      { gh, brakeIsOn, now: Date.now, sleep },
    );
    await gatePorts.recordEvent({ kind: 'pull-request-checks', data: { item: ticket.id, ...checks } });
    addToGate({ checks });
    return { ...result, stop: checks.result !== 'green' };
  } catch (error) {
    process.stderr.write(`pull request step stopped: ${sanitizeDiagnostic(error?.message)}\n`);
    return { ...result, stop: true };
  }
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
  // `runner-scripts-changed` hold: that hold also returns `stop: true`, which
  // ends the loop before any later item is even selected.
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
          (isKept(record) && record.terminalJournaled === true),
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
