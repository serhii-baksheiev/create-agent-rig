/** Outside Definition-of-Done checks for a runner attempt. */
import { isRunnableDodEntry } from '../lib/dod-checks.mjs';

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
        { cwd: worktree, env: { ...process.env, RIG_RUN_DIR: attemptDir } },
      );
      if (result.status !== 0) {
        results.push({ name, ok: false, reason: `check-run-exit-${result.status}` });
        continue;
      }

      const report = typeof readCheckResult === 'function' && afterSeq !== null
        ? await readCheckResult({ attemptDir, name, afterSeq })
        : null;
      if (report === null || report === undefined) {
        results.push({ name, ok: false, reason: 'check-run-report-missing' });
        continue;
      }
      if (!Number.isSafeInteger(report.seq) || report.seq <= afterSeq) {
        results.push({ name, ok: false, reason: 'check-run-report-stale' });
        continue;
      }
      const survivors = report.kind === 'check-result' && report.data?.name === name
        ? report.data.survivors
        : null;
      if (!survivors || typeof survivors !== 'object' || !Array.isArray(survivors.remaining)) {
        results.push({ name, ok: false, reason: 'check-run-report-missing' });
      } else if (
        survivors.outputFileScan === 'unavailable' ||
        survivors.outputFileScan === 'failed'
      ) {
        results.push({ name, ok: false, reason: 'check-run-survivor-scan-unavailable' });
      } else if (survivors.remaining.length > 0 || survivors.processGroupEmpty === false) {
        results.push({ name, ok: false, reason: 'check-run-survivors' });
      } else if (survivors.outputFileScan !== 'complete' || survivors.processGroupEmpty !== true) {
        results.push({ name, ok: false, reason: 'check-run-report-missing' });
      } else {
        results.push({ name, ok: true });
      }
    } catch (error) {
      results.push({ name, ok: false, reason: `check-run-unavailable: ${error.message}` });
    }
  }

  return { ran: true, results };
}
