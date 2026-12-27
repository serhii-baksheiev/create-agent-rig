/**
 * One runner session on a prepared worktree, from arming the unattended flag
 * to clearing it (RP-620). Writes no attempt terminal and nothing to the
 * tracker: the caller does both from what `runSession` returns.
 */
import { clientOf } from './clients.mjs';
import { stopClassOf } from './stop-class.mjs';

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

export const hasCompleteCleanSurvivorReceipt = (checkResult) => {
  const survivors = checkResult?.survivors;
  return (
    (survivors?.status === 'found' || survivors?.status === 'unknown') &&
    Array.isArray(survivors.remaining) &&
    survivors.remaining.length === 0 &&
    survivors.processGroupEmpty === true &&
    survivors.outputFileScan === 'complete'
  );
};

/**
 * `cleared: false`: the flag may still be on; keep `outcome` as the terminal
 * and return `result`. `cleared: true`: project and reconcile `outcome` first.
 */
export const runSession = async (ctx, ports) => {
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
    return { cleared: false, outcome, result: { ...outcome, stop: true } };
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
    return { cleared: false, outcome, result: { ...outcome, stop: true } };
  }
  let terminalOutcome;
  let digest;
  if (interrupted) {
    terminalOutcome = { outcome: 'interrupted', reason: 'interrupted', stopClass: stopClass.class };
  } else {
    try {
      digest = await ports.readDigest();
    } catch {
      terminalOutcome = clientOf(ctx.config).digestMissing(checkResult, ctx.attemptDir);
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
        const ceiling = clientOf(ctx.config).ceilingCheck(digest.usage, ctx.config);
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
  // own header comment, in `runner.mjs`, above `handBackNativeAttempt`).
  // Re-checking HERE, before `ports.checks.runOutsideChecks()` spawns
  // anything AND before any early hold below is returned, means a mismatch
  // holds the attempt as `runner-scripts-changed` — superseding whatever
  // reason an early hold would otherwise carry, except a credential already
  // found in the attempt's own records above, which stays
  // `credential-in-attempt-records` — and runs not even ONE configured DoD
  // check (`test/template/runner-cli.test.ts`, absent in a generated rig, ›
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
    return { cleared: false, outcome, result: { ...outcome, stop: true } };
  }

  if (terminalOutcome) {
    if (!terminalOutcome.stopClass) terminalOutcome = { ...terminalOutcome, stopClass: stopClass.class };
    const cleanInterruptedReceipt = interrupted && hasCompleteCleanSurvivorReceipt(checkResult);
    const primaryReceiptRequiresOwnership = !interrupted && stopClass.action === 'stop-runner';
    if ((interrupted && !cleanInterruptedReceipt) || primaryReceiptRequiresOwnership) {
      return { cleared: false, outcome: terminalOutcome, result: { ...terminalOutcome, stop: true } };
    }
    const cleared = await clearUnattendedAttempt(ctx, {
      unattended: ports.unattended,
      realpath: ports.realpath,
    });
    if (cleared.verdict !== 'cleared') {
      const outcome = { outcome: 'hold', reason: cleared.reason ?? 'unattended-flag-not-owned', stopClass: stopClass.class };
      return { cleared: false, outcome, result: { ...outcome, stop: true } };
    }

    return { cleared: true, kind: 'terminal', outcome: terminalOutcome, recordsOutcomeFields, interrupted, stopClass };
  }

  // RP-619 P8 — a native attempt's pushed diff is verified against the
  // item's configured scope and swept for a credential shape BEFORE any
  // outside check runs, never after (`verifyAttemptDiff`, `runner/verify.mjs`).
  // `ports.verifyAttemptDiff` is optional: only the native CLI wiring
  // (`runCliAttempt`) supplies it, so every other caller of this generic
  // session (the ports-driven unit tests) keeps its unchanged behaviour.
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
        return { cleared: false, outcome, result: { ...outcome, stop: true } };
      }
      return { cleared: true, kind: 'diff-refusal', outcome: refusalOutcome, verification };
    }
    verifiedHead = verification?.head ?? null;
  }

  const checks = await ports.checks.runOutsideChecks(verifiedHead);
  const outcome = await ports.observer.outcomeOf({
    before: ports.before,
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
    return {
      cleared: false,
      outcome: normalTerminal,
      result: { outcome: outcome.outcome, stop: true },
    };
  }

  const cleared = await clearUnattendedAttempt(ctx, {
    unattended: ports.unattended,
    realpath: ports.realpath,
  });
  if (cleared.verdict !== 'cleared') {
    const clearedOutcome = { outcome: 'hold', reason: cleared.reason ?? 'unattended-flag-not-owned', stopClass: stopClass.class };
    return { cleared: false, outcome: clearedOutcome, result: { ...clearedOutcome, stop: true } };
  }

  return { cleared: true, kind: 'normal', outcome: normalTerminal, outcomeValue: outcome.outcome, verifiedHead };
};
