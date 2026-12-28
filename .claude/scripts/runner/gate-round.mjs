/**
 * RP-620 — one gate round: route, reserve, launch each routed reviewer,
 * check and journal its verdict, check coverage. `repoRoot` is the checkout
 * that has `branch` at `head`.
 *
 *   runGateRound({ repoRoot, item, itemText, branch, base, head, gateRunDir,
 *                  config, configPath, run, now })
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GIT_CHILD_TIMEOUT_MS, SESSION_SAFE_GIT_FLAGS, withoutGitLocation } from '../git-env.mjs';
import { sameCommit } from '../lib/gate-coverage.mjs';
import { BLOCKING_VERDICTS } from '../lib/verdict.mjs';
import { sanitizeDiagnostic } from '../reconcile-external-prs.mjs';
import { readRun, recordDecision } from '../run-journal.mjs';
import { stopClassOf } from './stop-class.mjs';

const MAX_ATTEMPTS = 2;
// config.mjs's own default, for a config that skipped loadRunnerConfig.
const DEFAULT_CHECK_TIMEOUT_S = 300;

const GATE_CONFIG_EXACT = new Set([
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/queue.json',
  '.claude/runner.json',
  '.claude/subagent-routing.json',
]);
const GATE_CONFIG_PREFIXES = ['.claude/hooks/', '.claude/scripts/', '.claude/agents/'];
const isGateConfigPath = (raw) => {
  const lower = raw.toLowerCase();
  return GATE_CONFIG_EXACT.has(lower) || GATE_CONFIG_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

/** The rig scripts this module calls, all resolved under the reviewed checkout's own tree. */
const rigScriptPaths = (repoRoot) => {
  const scriptsDir = path.join(repoRoot, '.claude', 'scripts');
  return {
    duplicateWork: path.join(scriptsDir, 'duplicate-work.mjs'),
    revalidate: path.join(scriptsDir, 'revalidate.mjs'),
    decisionRouter: path.join(scriptsDir, 'decision-router.mjs'),
    verdict: path.join(scriptsDir, 'verdict.mjs'),
    checkRun: path.join(scriptsDir, 'check-run.mjs'),
    queueIndex: path.join(scriptsDir, 'queue', 'index.mjs'),
    reviewerDispatch: path.join(scriptsDir, 'runner', 'reviewer-dispatch.mjs'),
  };
};

/** The real `run()`: spawn argv, never a shell; `timeoutMs` kills the child and sets `timedOut`. */
const defaultRun = (file, args, { cwd, env, timeoutMs, onSpawn } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env });
    if (onSpawn && child.pid) onSpawn(child.pid);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeoutMs)
      : null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve(timedOut ? { code: 1, stdout, stderr, timedOut: true } : { code: code ?? 1, stdout, stderr });
    });
  });

const gitRun = (run, args, cwd) =>
  run('git', [...SESSION_SAFE_GIT_FLAGS, ...args], {
    cwd,
    env: withoutGitLocation({ ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }),
    timeoutMs: GIT_CHILD_TIMEOUT_MS,
  });

/** Every non-git, non-launch rig script: the one place `timeoutMs` is added. */
const runBounded = (run, config, file, args, opts = {}) =>
  run(file, args, {
    ...opts,
    timeoutMs: (Number.isFinite(config.checkTimeoutS) ? config.checkTimeoutS : DEFAULT_CHECK_TIMEOUT_S) * 1000,
  });

const gateRoundArgs = (queueIndex, branch, flags) => [queueIndex, 'gate-round', ...flags, '--branch', branch];

/** `null` on success; else the reason for a gate-round command's failure (including a timeout). */
const gateRoundFailure = (result) =>
  result.code === 2 ? 'gate-round-cap' : result.code !== 0 || result.timedOut ? 'gate-round-failed' : null;

const failureBlockers = (result, rule = 'gate-round') => [{ rule, note: (result.stderr || result.stdout || '').trim() }];

/** `{ number, max }` from the LAST `round N[ of M]` substring, or `null` if none is there to read. */
const roundOf = (stdout) => {
  const matches = [...stdout.matchAll(/round (\d+)(?: of (\d+))?/g)];
  const last = matches.at(-1);
  return last ? { number: Number(last[1]), max: last[2] === undefined ? null : Number(last[2]) } : null;
};

const parseJsonOrNull = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const readJsonOrNull = async (file) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The `check-result` event's own `data`, from a launch-private run directory — or `null` if none was written. */
const checkResultOf = (runDir) => {
  try {
    return readRun({ runDir }).events.find((e) => e.kind === 'check-result')?.data ?? null;
  } catch {
    return null;
  }
};

const buildReviewPrompt = ({ itemText, base, head, role }) =>
  [
    itemText,
    `Review, as the ${role} gate, what ${head} adds since its merge base with ${base} in this checkout.`,
    'End your report with exactly one fenced ```json code block naming your gate and a ' +
      'verdict of SHIP or HOLD, every blocker with a rule and a note, and the headSha you reviewed:',
    `{"gate": "${role}", "verdict": "SHIP|HOLD", "blockers": [], "advisories": [], ` +
      `"evidence": [], "headSha": "${head}"}`,
  ].join('\n\n');

const dropReviewerEnv = () => {
  const env = { ...process.env };
  delete env.RIG_GATE_RESERVATION;
  delete env.RIG_OPENCODE_ATTEMPT_DIR;
  return env;
};

const staleBlocker = (role, note) => ({ rule: 'headSha', note: `${role} ${note}`, role });

// One reviewer, one attempt. check-run gets launchDir as its own RIG_RUN_DIR
// (never gateRunDir); the reviewer's own Claude process still gets none.
const launchOnce = async ({ role, attempt, repoRoot, worktreeDir, agentsDir, configPath, config, launchDir, head, itemText, base, run, paths, onSpawn }) => {
  const outPath = path.join(launchDir, 'reviewer.json');
  const promptPath = path.join(launchDir, 'prompt.txt');
  await writeFile(promptPath, buildReviewPrompt({ itemText, base, head, role }));

  const launch = await run(
    process.execPath,
    [
      paths.checkRun, '--name', `reviewer-${role}`, '--timeout', String(config.timeoutS), '--grace', String(config.graceS), '--',
      process.execPath, paths.reviewerDispatch, 'review',
      '--role', role, '--agents-dir', agentsDir, '--config', configPath,
      '--prompt-file', promptPath, '--head', head, '--out', outPath,
    ],
    { cwd: worktreeDir, env: { ...dropReviewerEnv(), RIG_RUN_DIR: launchDir }, ...(onSpawn ? { onSpawn } : {}) },
  );

  const usageEntry = { role, attempt, usage: null };
  const record = await readJsonOrNull(outPath);
  usageEntry.usage = record?.usage ?? null;
  const stopClass = stopClassOf(checkResultOf(launchDir), { interrupted: false });
  if (stopClass.action === 'stop-runner') return { usageEntry, survivors: true };
  if (stopClass.action !== 'continue') return { usageEntry, unclean: stopClass.class };

  // The dispatcher exits 0 even for an incomplete answer; anything else is a crash or a timeout.
  if (launch.code !== 0) return { usageEntry, incomplete: record?.reason ?? 'launch-exit' };
  if (record === null || record.result === 'incomplete') {
    return { usageEntry, incomplete: record?.reason ?? 'no-record' };
  }
  if (typeof record.text !== 'string') return { usageEntry, incomplete: 'no-text' };

  const reportPath = path.join(launchDir, 'report.txt');
  await writeFile(reportPath, record.text);
  const check = await runBounded(run, config, process.execPath, [paths.verdict, 'check', reportPath, role], {
    cwd: repoRoot,
    env: process.env,
  });
  const verdict = check.code === 0 && !check.timedOut ? parseJsonOrNull(check.stdout) : null;
  if (verdict === null) return { usageEntry, incomplete: 'verdict-unreadable' };
  return { usageEntry, verdict };
};

/** `null` while the remote branch is at `head`; else `head-moved` or `head-unreadable`. */
const remoteHeadIssue = async (run, repoRoot, branch, head) => {
  const ref = `refs/heads/${branch}`;
  const lsRemote = await gitRun(run, ['ls-remote', 'origin', ref], repoRoot);
  const lines = lsRemote.stdout.split('\n').filter(Boolean);
  const [remoteHead, remoteRef] = (lines[0] ?? '').split('\t');
  if (lsRemote.code !== 0 || lsRemote.timedOut || lines.length !== 1 || remoteRef !== ref) return 'head-unreadable';
  return sameCommit(remoteHead, head) ? null : 'head-moved';
};

/** `null` while the reviewed checkout is clean at `head`; the scripts run from its files. */
const checkoutIssue = async (run, repoRoot, head) => {
  const at = await gitRun(run, ['rev-parse', 'HEAD'], repoRoot);
  if (at.code !== 0 || at.timedOut || !sameCommit(at.stdout.trim(), head)) {
    return { reason: 'checkout-mismatch', blockers: [] };
  }
  const status = await gitRun(run, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], repoRoot);
  return status.code !== 0 || status.timedOut || status.stdout !== ''
    ? { reason: 'checkout-dirty', blockers: failureBlockers(status, 'checkout') }
    : null;
};

/** Reviewers in order, each launch in a worktree and a run directory no earlier reviewer could have touched. */
const runReviewers = async (ctx) => {
  const { reviewers, gateRunDir, head, branch, repoRoot, now, run, addWorktree, onReviewer } = ctx;
  let { worktreeDir } = ctx;
  const usage = [];
  const heldBlockers = [];
  let incompleteRole = null;
  let incompleteReason = null;
  let headIssue = null;
  let survivors = false;
  let unclean = null;
  let held = false; // a reviewer stopped THIS commit
  let unrecorded = null; // the caller could not record which reviewer runs
  const seen = (value) => {
    try {
      onReviewer?.(value);
    } catch (error) {
      unrecorded ??= sanitizeDiagnostic(error?.message);
    }
  };
  const answer = (extra = {}) => ({ usage, heldBlockers, held, incompleteRole, incompleteReason, headIssue, survivors, unclean, unrecorded, ...extra });
  outer: for (const role of reviewers) {
    let outcome = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (worktreeDir === null) {
        const added = await addWorktree();
        if (added.dir === null) return answer({ worktreeFailure: added.why });
        worktreeDir = added.dir;
      }
      const launchDir = path.join(gateRunDir, 'reviews', `${role}-${attempt}-${randomUUID()}`);
      await mkdir(launchDir, { recursive: true });
      seen('starting');
      if (unrecorded !== null) break outer;
      outcome = await launchOnce({ ...ctx, worktreeDir, launchDir, role, attempt, onSpawn: onReviewer && seen });
      seen(null);
      worktreeDir = null;
      usage.push(outcome.usageEntry);
      if (outcome.survivors) {
        survivors = true;
        break outer;
      }
      if (outcome.unclean) {
        unclean = { rule: 'reviewer', note: `launch ended ${outcome.unclean}`, role };
        break outer;
      }
      if (unrecorded !== null) break outer;
      if (outcome.verdict) break;
    }
    if (!outcome.verdict) {
      incompleteRole = role;
      incompleteReason = outcome.incomplete;
      break;
    }
    const { verdict } = outcome;
    recordDecision({
      runDir: gateRunDir, gate: role, verdict: verdict.verdict, blockers: verdict.blockers,
      ...(verdict.headSha !== undefined ? { headSha: verdict.headSha } : {}),
      now: now(),
    });
    const stale = verdict.headSha === undefined || !sameCommit(verdict.headSha, head);
    if (stale) {
      heldBlockers.push(
        staleBlocker(role, verdict.headSha === undefined ? 'answered with no headSha' : 'answered for another commit'),
      );
    }
    if (BLOCKING_VERDICTS.includes(verdict.verdict)) {
      held ||= !stale;
      heldBlockers.push(...verdict.blockers.map((b) => ({ ...b, role })));
    }
    const moved = await remoteHeadIssue(run, repoRoot, branch, head);
    headIssue = moved ? { reason: moved, blockers: [] } : await checkoutIssue(run, repoRoot, head);
    if (headIssue) break;
  }
  return answer();
};

export async function runGateRound(params) {
  const { repoRoot, item, itemText, branch, base, head, gateRunDir, config, configPath, onReviewer, run = defaultRun, now = () => new Date().toISOString() } = params;
  const paths = rigScriptPaths(repoRoot);
  const runDirEnv = () => ({ ...process.env, RIG_RUN_DIR: gateRunDir });
  let round = null; // set once the reservation is consumed; null before then
  const hold = (reason, extra = {}) => ({ result: 'hold', reason, blockers: [], reviewers: [], usage: [], round, ...extra });

  // Git only: these scripts come from this checkout, so none runs before it is known to leave them alone.
  const diff = await gitRun(run, ['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`], repoRoot);
  if (diff.code !== 0 || diff.timedOut) return hold('diff-failed', { blockers: failureBlockers(diff, 'diff') });
  const changedPaths = diff.stdout.split('\0').filter(Boolean);
  if (changedPaths.some(isGateConfigPath)) return hold('gate-config-changed');

  const checkout = await checkoutIssue(run, repoRoot, head);
  if (checkout) return hold(checkout.reason, { blockers: checkout.blockers });

  const checkResult = await runBounded(run, config, process.execPath, gateRoundArgs(paths.queueIndex, branch, ['--check']), {
    cwd: repoRoot,
    env: runDirEnv(),
  });
  const checkFailure = gateRoundFailure(checkResult);
  if (checkFailure) return hold(checkFailure, checkFailure === 'gate-round-failed' ? { blockers: failureBlockers(checkResult) } : {});

  const dup = await runBounded(run, config, process.execPath, [paths.duplicateWork, '--ticket', item, '--json'], {
    cwd: repoRoot,
    env: runDirEnv(),
  });
  if (dup.code !== 0 || dup.timedOut) return hold('duplicate-work', { blockers: failureBlockers(dup, 'duplicate-work') });

  const rev = await runBounded(
    run, config, process.execPath,
    [paths.revalidate, '--point', 'BEFORE_PR', '--runner-attempt', item, '--base', base],
    { cwd: repoRoot, env: runDirEnv() },
  );
  if (rev.code !== 0 || rev.timedOut) return hold('revalidation', { blockers: failureBlockers(rev, 'revalidation') });

  const routed = await runBounded(run, config, process.execPath, [paths.decisionRouter, '--base', base, '--head', head, '--json'], {
    cwd: repoRoot,
    env: runDirEnv(),
  });
  const routeInfo = routed.code === 0 && !routed.timedOut ? parseJsonOrNull(routed.stdout) : null;
  if (routeInfo === null || !Array.isArray(routeInfo.reviewers)) {
    return hold('route-failed', { blockers: failureBlockers(routed, 'route') });
  }
  const reviewers = routeInfo.reviewers;
  if (reviewers.length === 0) return hold('no-reviewers');
  const earlyHeadIssue = await remoteHeadIssue(run, repoRoot, branch, head);
  if (earlyHeadIssue) return hold(earlyHeadIssue, { reviewers });

  const reserve = await runBounded(run, config, process.execPath, gateRoundArgs(paths.queueIndex, branch, ['--reserve']), {
    cwd: repoRoot,
    env: runDirEnv(),
  });
  const reserveFailure = gateRoundFailure(reserve);
  if (reserveFailure) {
    const blockers = reserve.timedOut
      ? [{ rule: 'gate-round', note: '--reserve timed out; the reservation may exist — check before retrying, do not assume either way' }]
      : reserveFailure === 'gate-round-failed'
        ? failureBlockers(reserve)
        : [];
    return hold(reserveFailure, { reviewers, blockers });
  }
  const tokenMatch = /reservation (\S+) created/.exec(reserve.stdout);
  const token = tokenMatch ? tokenMatch[1] : null;
  if (!token) return hold('gate-round-failed', { reviewers, blockers: [{ rule: 'gate-round', note: 'no reservation token in output' }] });

  const maybeHeld = { rule: 'gate-round', note: `reservation ${token} may still be held` };
  let tmpParent = null;
  const worktrees = [];
  const addWorktree = async () => {
    const dir = path.join(tmpParent, `review-${worktrees.length + 1}`);
    const entry = { dir, added: true };
    worktrees.push(entry);
    const add = await gitRun(run, ['worktree', 'add', '--detach', dir, head], repoRoot);
    entry.added = add.code === 0 || add.timedOut === true;
    return add.code === 0 && !add.timedOut ? { dir } : { dir: null, why: (add.stderr || '').trim() };
  };
  const worktreeFailed = (why) => [{ rule: 'gate-round', note: `review worktree: ${why}` }];
  let consumed = false;
  const reviewed = async () => {
    tmpParent = await mkdtemp(path.join(tmpdir(), 'gate-round-'));
    const first = await addWorktree();
    if (first.dir === null) {
      const release = await runBounded(run, config, process.execPath, gateRoundArgs(paths.queueIndex, branch, ['--release', '--reservation', token]), { cwd: repoRoot, env: runDirEnv() }).catch(() => null);
      const released = release !== null && release.code === 0 && !release.timedOut;
      return hold('worktree-failed', {
        reviewers,
        blockers: [
          ...worktreeFailed(first.why),
          ...(released ? [] : [{ rule: 'gate-round', note: 'the reservation was not released and may still be held' }]),
        ],
      });
    }

    // Journaled, then consumed, before the first launch: a crash past this point never costs a free round.
    recordDecision({
      runDir: gateRunDir, gate: 'reviewer-fan-out', verdict: 'launched', headSha: head,
      reviewers, why: `gate-round reservation: ${token}`, now: now(),
    });

    const consume = await runBounded(run, config, process.execPath, gateRoundArgs(paths.queueIndex, branch, ['--reservation', token]), {
      cwd: repoRoot,
      env: runDirEnv(),
    });
    if (consume.code !== 0 || consume.timedOut) {
      return hold('gate-round-failed', { reviewers, blockers: [...failureBlockers(consume), maybeHeld] });
    }
    consumed = true;
    round = roundOf(consume.stdout);
    if (round === null) {
      return {
        result: 'hold', reason: 'gate-round-failed', reviewers, usage: [], round: null,
        blockers: [{ rule: 'gate-round', note: 'could not read the consumed round number from queue/index.mjs output' }, maybeHeld],
      };
    }

    const agentsDir = path.join(repoRoot, '.claude', 'agents');
    const { usage, heldBlockers, held, incompleteRole, incompleteReason, headIssue, survivors, unclean, unrecorded, worktreeFailure } = await runReviewers({
      reviewers, gateRunDir, head, branch, repoRoot, worktreeDir: first.dir, addWorktree, agentsDir, configPath, config, itemText, base, run, now, paths, onReviewer,
    });

    if (survivors) {
      return { result: 'hold', reason: 'reviewer-survivors', stop: true, blockers: heldBlockers, reviewers, usage, round };
    }
    if (unclean) {
      return { result: 'hold', reason: 'reviewer-unclean', blockers: [...heldBlockers, unclean], reviewers, usage, round };
    }
    if (unrecorded !== null) {
      const blocker = { rule: 'gate-round', note: `the running reviewer was not recorded: ${unrecorded}` };
      return { result: 'hold', reason: 'gate-record-failed', blockers: [...heldBlockers, blocker], reviewers, usage, round };
    }
    if (worktreeFailure !== undefined) {
      return { result: 'hold', reason: 'worktree-failed', blockers: [...heldBlockers, ...worktreeFailed(worktreeFailure)], reviewers, usage, round };
    }
    if (incompleteRole) {
      return {
        result: 'incomplete', reason: 'reviewer-incomplete', reviewers, usage, round,
        blockers: [...heldBlockers, { rule: 'reviewer', note: incompleteReason, role: incompleteRole }],
      };
    }
    if (headIssue) return { result: 'hold', reason: headIssue.reason, blockers: [...heldBlockers, ...headIssue.blockers], reviewers, usage, round };
    if (heldBlockers.length > 0) {
      return { result: 'hold', reason: held ? 'reviewer-hold' : 'reviewer-stale', blockers: heldBlockers, reviewers, usage, round };
    }

    const coverage = await runBounded(run, config, process.execPath, [paths.verdict, 'coverage', head], { cwd: repoRoot, env: runDirEnv() });
    if (coverage.code !== 0 || coverage.timedOut) return { result: 'hold', reason: 'not-covered', blockers: failureBlockers(coverage), reviewers, usage, round };

    return { result: 'ship', reason: 'ship', blockers: [], reviewers, usage, round };
  };

  const leftWorktrees = [];
  let outcome;
  try {
    outcome = await reviewed();
  } catch (error) {
    if (consumed) throw error;
    outcome = hold('gate-round-failed', {
      reviewers, blockers: [{ rule: 'gate-round', note: sanitizeDiagnostic(error?.message) }, maybeHeld],
    });
  } finally {
    // Best effort: cleanup must never replace the round's own result or error.
    for (const { dir, added } of worktrees) {
      const removed = await gitRun(run, ['worktree', 'remove', '--force', dir], repoRoot).catch(() => null);
      if (added && (removed === null || removed.code !== 0 || removed.timedOut)) leftWorktrees.push(dir);
    }
    if (tmpParent !== null) await rm(tmpParent, { recursive: true, force: true }).catch(() => {});
  }
  return leftWorktrees.length > 0 ? { ...outcome, leftWorktrees } : outcome;
}
