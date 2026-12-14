/** Outside Definition-of-Done checks for a runner attempt. */
import { isRunnableDodEntry } from '../lib/dod-checks.mjs';
import { minimalChildEnv } from './claude-dispatch.mjs';

export async function runOutsideChecks({
  git,
  spawn,
  worktree,
  baseSha,
  pushedHead,
  checkRun,
  attemptDir,
  timeoutS,
  graceS,
  readCheckCursor,
  readCheckResult,
}) {
  const dirty = git(['status', '--porcelain'], { cwd: worktree });
  if (dirty.status !== 0 || dirty.stdout.trim() !== '') {
    return { ran: false, reason: 'worktree-not-clean', results: [] };
  }

  const head = git(['rev-parse', 'HEAD'], { cwd: worktree });
  if (head.status !== 0 || head.stdout.trim() !== pushedHead) {
    return { ran: false, reason: 'worktree-head-does-not-match-pushed-head', results: [] };
  }

  const configured = git(['show', `${baseSha}:.claude/hooks/dod-checks.json`], { cwd: worktree });
  if (configured.status !== 0) {
    return { ran: false, reason: 'no-dod-checks-at-base', results: [] };
  }

  let commands;
  try {
    commands = JSON.parse(configured.stdout);
  } catch {
    return { ran: false, reason: 'invalid-dod-checks-at-base', results: [] };
  }
  if (!Array.isArray(commands) || !commands.every(isRunnableDodEntry)) {
    return { ran: false, reason: 'invalid-dod-checks-at-base', results: [] };
  }
  if (commands.length === 0) {
    return { ran: false, reason: 'no-dod-checks-at-base', results: [] };
  }

  const results = [];
  for (const [index, command] of commands.entries()) {
    const name = `dod-${index}`;
    const afterSeq = typeof readCheckCursor === 'function'
      ? await readCheckCursor({ attemptDir })
      : null;
    try {
      const result = await spawn(
        [
          'node',
          checkRun,
          '--name',
          name,
          '--timeout',
          String(timeoutS),
          '--grace',
          String(graceS),
          '--',
          '/bin/sh',
          '-c',
          command,
        ],
        { cwd: worktree, env: minimalChildEnv({ RIG_RUN_DIR: attemptDir }) },
      );
      const canReadReport = typeof readCheckResult === 'function' && afterSeq !== null;
      const report = canReadReport
        ? await readCheckResult({ attemptDir, name, afterSeq })
        : null;
      let receiptReason = null;
      if (!canReadReport || report === null || report === undefined) {
        receiptReason = 'check-run-report-missing';
      } else if (!Number.isSafeInteger(report.seq) || report.seq <= afterSeq) {
        receiptReason = 'check-run-report-stale';
      }
      const survivors = receiptReason === null && report.kind === 'check-result' && report.data?.name === name
        ? report.data.survivors
        : null;
      if (receiptReason === null && (!survivors || typeof survivors !== 'object' || !Array.isArray(survivors.remaining))) {
        receiptReason = 'check-run-report-missing';
      } else if (receiptReason === null && result.status !== 0 && survivors.remaining.length > 0) {
        receiptReason = 'check-run-survivors';
      } else if (
        receiptReason === null &&
        (survivors.outputFileScan === 'unavailable' || survivors.outputFileScan === 'failed')
      ) {
        receiptReason = 'check-run-survivor-scan-unavailable';
      } else if (receiptReason === null && (survivors.remaining.length > 0 || survivors.processGroupEmpty === false)) {
        receiptReason = 'check-run-survivors';
      } else if (
        receiptReason === null &&
        (survivors.outputFileScan !== 'complete' || survivors.processGroupEmpty !== true)
      ) {
        receiptReason = 'check-run-report-missing';
      }

      if (receiptReason !== null) {
        results.push({ name, ok: false, reason: receiptReason });
        break;
      }
      if (result.status !== 0) {
        results.push({ name, ok: false, reason: `check-run-exit-${result.status}` });
        continue;
      }
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, reason: `check-run-unavailable: ${error.message}` });
      break;
    }
  }

  return { ran: true, results };
}
