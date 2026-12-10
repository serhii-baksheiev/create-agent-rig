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
      results.push(result.status === 0
        ? { name, ok: true }
        : { name, ok: false, reason: `check-run-exit-${result.status}` });
    } catch (error) {
      results.push({ name, ok: false, reason: `check-run-unavailable: ${error.message}` });
    }
  }

  return { ran: true, results };
}
