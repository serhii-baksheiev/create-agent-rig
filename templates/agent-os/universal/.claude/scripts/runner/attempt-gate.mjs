/**
 * RP-620 — one gate round after a completed attempt, in the attempt's own
 * worktree. `stop: true` ends the runner. Opens no pull request.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeDiagnostic } from '../reconcile-external-prs.mjs';

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isCommitId = (value) => COMMIT_ID.test(value);
const roundError = (error) => ({
  result: 'hold', reason: 'gate-round-error', message: sanitizeDiagnostic(error?.message),
});

/** Writes one gate answer to the attempt record and the journal. */
export const recordGateOutcome = async ({ item, head }, { recordGate, recordEvent }, answer, runDir = null) => {
  const { result, reason, round = null } = answer;
  const gate = { round, head: isCommitId(head) ? head : null, result, reason, runDir };
  if (runDir !== null) writeFileSync(join(runDir, 'result.json'), JSON.stringify(answer));
  recordGate(gate);
  await recordEvent({ kind: 'gate-terminal', data: { item, ...gate } });
};

export const gateAttempt = async (
  { item, itemText, branch, worktree, attemptDir, defaultBranch, configPath, config, head },
  { brakeIsOn, git, runGateRound, verifyScripts, recordGate, recordEvent, onAnswer },
) => {
  // `onAnswer` gets the round's full answer once it is on record.
  const finish = async (answer, runDir = null) => {
    try {
      await recordGateOutcome({ item, head }, { recordGate, recordEvent }, answer, runDir);
    } catch {
      return { stop: true };
    }
    onAnswer?.(answer);
    return { stop: answer.stop === true };
  };
  const hold = (reason) => finish({ result: 'hold', reason });

  if (brakeIsOn()) return { stop: true };
  if (!isCommitId(head)) return hold('gate-head-unreadable');

  // The attempt pushed without `-u`, and the round refuses a branch with no upstream.
  const tracking = `refs/remotes/origin/${branch}`;
  if (
    git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:${tracking}`], worktree).status !== 0 ||
    git(['branch', `--set-upstream-to=origin/${branch}`, branch], worktree).status !== 0
  ) {
    return hold('gate-upstream-failed');
  }

  if (git(['fetch', '--no-tags', 'origin', `refs/heads/${defaultBranch}`], worktree).status !== 0) {
    return hold('gate-base-unreadable');
  }
  const fetched = git(['rev-parse', '--verify', 'FETCH_HEAD'], worktree);
  const base = fetched.stdout.trim();
  if (fetched.status !== 0 || !isCommitId(base)) return hold('gate-base-unreadable');

  const runDir = join(attemptDir, 'gate', `round-${randomUUID()}`);
  try {
    mkdirSync(runDir, { recursive: true });
  } catch (error) {
    return finish(roundError(error));
  }
  // What a later start reads if this process dies during the round.
  const running = (reviewerPid) => recordGate({ running: true, runDir, runnerPid: process.pid, reviewerPid });
  try {
    running(null);
  } catch {
    return { stop: true };
  }
  let answer;
  try {
    answer = await runGateRound({
      repoRoot: worktree, item, itemText, branch, base, head, gateRunDir: runDir, config, configPath,
      onReviewer: running,
    });
  } catch (error) {
    answer = roundError(error);
  }
  // A reviewer ran with no unattended flag; whatever the runner starts next must be unchanged.
  if (answer.stop !== true && !verifyScripts().ok) {
    answer = { ...answer, result: 'hold', reason: 'runner-scripts-changed', stop: true };
  }
  return finish(answer, runDir);
};
