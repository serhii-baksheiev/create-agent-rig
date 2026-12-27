import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutGitLocation } from '../../../.claude/scripts/git-env.mjs';

const COMMIT_ID = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;
const TEST_FILE = /\.test\.(ts|mjs|js)$/;
const MARKER_PATTERNS = {
  '.skip': /\.skip(?!If)/g,
  '.only': /\.only/g,
  '.todo': /\.todo/g,
  '.skipIf': /\.skipIf/g,
  '.runIf': /\.runIf/g,
};

function oneLine(error) {
  const detail = error?.stderr?.toString().trim() || error?.message || String(error);
  return detail.replace(/\s*\n\s*/g, ' ');
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: withoutGitLocation(),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_OUTPUT,
  });
}

function lstatOrNull(path) {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function assertCommitId(value, label) {
  if (typeof value !== 'string' || !COMMIT_ID.test(value)) {
    throw new Error(`${label} must be 40 lowercase hex characters`);
  }
}

function isAncestor(repo, base, head) {
  try {
    git(repo, ['merge-base', '--is-ancestor', base, head]);
    return true;
  } catch (error) {
    // Status 1 is git's "not an ancestor"; any other failure is not an answer.
    if (error.status === 1) return false;
    throw error;
  }
}

function existsAt(repo, rev, path) {
  return git(repo, ['ls-tree', '--name-only', '-z', rev, '--', path]) !== '';
}

function showAt(repo, rev, path) {
  return git(repo, ['show', `${rev}:${path}`]);
}

function changedPaths(repo, base, head) {
  const output = git(repo, ['diff', '--name-status', '-M', '--no-ext-diff', '-z', base, head]);
  const fields = output.length === 0 ? [] : output.split('\0');
  if (fields[fields.length - 1] === '') fields.pop();

  const paths = new Set();
  for (let index = 0; index < fields.length;) {
    const status = fields[index];
    index += 1;
    paths.add(fields[index]);
    index += 1;
    if (/^[RC]/.test(status)) {
      paths.add(fields[index]);
      index += 1;
    }
  }
  return [...paths].sort();
}

function isAllowed(allowed, path) {
  return allowed.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
}

function assertFilesPath(checkout, path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('file path must be a non-empty string');
  }
  if (isAbsolute(path)) throw new Error(`file path is absolute: ${path}`);

  const segments = path.split(/[\\/]/);
  if (segments.includes('..')) throw new Error(`file path contains a .. segment: ${path}`);
  if (segments.some((part) => part.toLowerCase() === '.git')) {
    throw new Error(`file path names a .git directory: ${path}`);
  }
  if (path.includes('\\')) throw new Error(`file path contains a backslash: ${path}`);
  if (path.endsWith('/')) throw new Error(`file path ends in /: ${path}`);

  let current = checkout;
  for (const part of segments.slice(0, -1)) {
    current = join(current, part);
    if (lstatOrNull(current)?.isSymbolicLink()) {
      throw new Error(`file path goes through a symlink: ${path}`);
    }
  }
  if (lstatOrNull(join(checkout, path))?.isSymbolicLink()) {
    throw new Error(`file path is a symlink in the checkout: ${path}`);
  }
}

function assertCheckShape(check) {
  if (check?.expect !== 'pass' && check?.expect !== 'fail') {
    throw new Error('check.expect must be "pass" or "fail"');
  }
  if (
    !Array.isArray(check.command) ||
    check.command.length === 0 ||
    !check.command.every((part) => typeof part === 'string')
  ) {
    throw new Error('check.command must be a non-empty array of strings');
  }
}

function validateArgs({ checkout, base, head, allowed, checks, timeoutMs }) {
  assertCommitId(base, 'base');
  assertCommitId(head, 'head');

  if (git(checkout, ['status', '--porcelain', '--untracked-files=all']).trim() !== '') {
    throw new Error('checkout is not clean');
  }

  const actualHead = git(checkout, ['rev-parse', 'HEAD']).trim();
  if (actualHead !== head) {
    throw new Error(`checkout HEAD ${actualHead} is not head ${head}`);
  }

  if (!isAncestor(checkout, base, head)) {
    throw new Error(`base ${base} is not an ancestor of head ${head}`);
  }

  if (!Array.isArray(allowed) || allowed.length === 0) {
    throw new Error('allowed must be a non-empty array');
  }
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new Error('checks must be a non-empty array');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs must be a positive integer');
  }

  for (const check of checks) {
    assertCheckShape(check);
    for (const path of Object.keys(check.files ?? {})) {
      assertFilesPath(checkout, path);
    }
  }
}

function countItTest(text) {
  return (text.match(/\bit\(/g)?.length ?? 0) + (text.match(/\btest\(/g)?.length ?? 0);
}

function countMarker(text, marker) {
  return text.match(MARKER_PATTERNS[marker])?.length ?? 0;
}

function countAssertions(text) {
  return (text.match(/expect\(/g)?.length ?? 0) + (text.match(/\bassert\b/g)?.length ?? 0);
}

function evaluateTestFile(path, baseText, headText) {
  if (countItTest(headText) < countItTest(baseText)) {
    return { reason: 'fewer it()/test() calls', note: null };
  }

  for (const marker of Object.keys(MARKER_PATTERNS)) {
    if (countMarker(headText, marker) > countMarker(baseText, marker)) {
      return { reason: `more ${marker} usage`, note: null };
    }
  }

  const note =
    countAssertions(headText) < countAssertions(baseText)
      ? `fewer expect()/assert usage: ${path}`
      : null;
  return { reason: null, note };
}

/** Every path below the checkout except its own `.git`; links are not followed. */
function entriesOf(checkout) {
  const found = [];
  const pending = [''];
  while (pending.length > 0) {
    const folder = pending.pop();
    for (const entry of readdirSync(join(checkout, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (path === '.git') continue;
      found.push(path);
      if (entry.isDirectory()) pending.push(path);
    }
  }
  return found;
}

/**
 * Ignored files that were there before, such as installed dependencies, stay;
 * a change a command made inside one of them is not undone.
 */
function restoreCheckout(checkout, head, before, overwritten) {
  for (const path of entriesOf(checkout)) {
    if (!before.has(path)) rmSync(join(checkout, path), { recursive: true, force: true });
  }
  for (const [target, contents] of overwritten) writeFileSync(target, contents);
  git(checkout, ['reset', '--hard', head]);
}

function runCheck(checkout, check, head, timeoutMs) {
  const before = new Set(entriesOf(checkout));
  const overwritten = new Map();
  try {
    for (const [path, contents] of Object.entries(check.files ?? {})) {
      const target = join(checkout, path);
      if (lstatOrNull(target)?.isFile()) overwritten.set(target, readFileSync(target));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }

    // Only the command itself is ended at the limit, not what it started.
    const result = spawnSync(check.command[0], check.command.slice(1), {
      cwd: checkout,
      env: withoutGitLocation(),
      shell: false,
      stdio: 'ignore',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });

    if (result.error?.code === 'ETIMEDOUT') {
      throw new Error(`check ${check.name} timed out after ${timeoutMs}ms`);
    }
    if (result.error) {
      throw new Error(`check ${check.name} could not run: ${oneLine(result.error)}`);
    }
    if (result.signal) {
      throw new Error(`check ${check.name} died by signal ${result.signal}`);
    }

    const exit = result.status;
    const ok = check.expect === 'pass' ? exit === 0 : exit !== 0;
    return { name: check.name, expect: check.expect, exit, ok };
  } finally {
    restoreCheckout(checkout, head, before, overwritten);
  }
}

export function judgeAttempt({ checkout, base, head, allowed, checks, timeoutMs }) {
  validateArgs({ checkout, base, head, allowed, checks, timeoutMs });

  const changed = changedPaths(checkout, base, head);
  if (changed.length === 0) {
    return { result: 'no-effect', reasons: [], changed: [], checks: [], notes: [] };
  }

  const outOfScope = changed.filter((path) => !isAllowed(allowed, path));
  if (outOfScope.length > 0) {
    return {
      result: 'out-of-scope',
      reasons: outOfScope.map((path) => `out-of-scope: ${path}`),
      changed,
      checks: [],
      notes: [],
    };
  }

  const weakenedReasons = [];
  const notes = [];
  for (const path of changed) {
    if (!TEST_FILE.test(path) || !existsAt(checkout, base, path)) continue;

    if (!existsAt(checkout, head, path)) {
      weakenedReasons.push(`weakened: ${path}: removed`);
      continue;
    }

    const { reason, note } = evaluateTestFile(
      path,
      showAt(checkout, base, path),
      showAt(checkout, head, path),
    );
    if (reason) weakenedReasons.push(`weakened: ${path}: ${reason}`);
    if (note) notes.push(note);
  }

  if (weakenedReasons.length > 0) {
    return { result: 'weakened', reasons: weakenedReasons, changed, checks: [], notes: [] };
  }

  const ran = checks.map((check) => runCheck(checkout, check, head, timeoutMs));
  const failedReasons = ran
    .filter((entry) => !entry.ok)
    .map((entry) => `failed: ${entry.name}: exit ${entry.exit}, expected ${entry.expect}`);

  if (failedReasons.length > 0) {
    return { result: 'failed', reasons: failedReasons, changed, checks: ran, notes };
  }
  return { result: 'pass', reasons: [], changed, checks: ran, notes };
}

function invokedDirectly() {
  return process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
}

if (invokedDirectly()) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error('usage: node tools/experiments/rp610/judge.mjs <input.json>');
    const input = JSON.parse(readFileSync(file, 'utf8'));
    const result = judgeAttempt(input);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${oneLine(error)}\n`);
    process.exitCode = 1;
  }
}
