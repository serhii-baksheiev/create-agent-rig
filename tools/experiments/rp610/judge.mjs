import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull } from 'node:os';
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

/** Settings, ignore lists and attributes come from the checkout, never from the machine. */
function git(repo, args) {
  const env = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const own = ['-c', 'core.excludesFile=', '-c', 'core.attributesFile='];
  return execFileSync('git', ['-C', repo, ...own, ...args], {
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(env),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
    },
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
  const output = git(repo, [
    'diff',
    '--name-status',
    '-M',
    '--no-ext-diff',
    '--ignore-submodules=none',
    '-z',
    base,
    head,
  ]);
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
  const { files = {} } = check;
  if (
    files === null ||
    typeof files !== 'object' ||
    Array.isArray(files) ||
    !Object.values(files).every((text) => typeof text === 'string')
  ) {
    throw new Error('check.files must be an object from path to text');
  }
}

function validateArgs({ checkout, base, head, allowed, checks, timeoutMs }) {
  assertCommitId(base, 'base');
  assertCommitId(head, 'head');

  const status = ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'];
  if (git(checkout, status).trim() !== '') {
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

const kindOf = (entry) =>
  entry.isDirectory() ? 'folder' : entry.isSymbolicLink() ? 'link' : 'file';

/**
 * Path to kind, and to permission bits for a folder, for everything below the
 * checkout except its own `.git`; links are not followed. With `step`, a folder
 * its owner cannot fully use is opened first, and a failure skips only itself.
 */
function entriesOf(checkout, step) {
  const found = new Map();
  const pending = [''];
  while (pending.length > 0) {
    const folder = pending.pop();
    const path = join(checkout, folder);
    const list = () => {
      const { mode } = lstatSync(path);
      found.set(folder, { kind: 'folder', mode });
      if (step && (mode & 0o700) !== 0o700) chmodSync(path, 0o700);
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(folder, entry.name);
        if (child === '.git') continue;
        if (entry.isDirectory()) pending.push(child);
        else found.set(child, { kind: kindOf(entry) });
      }
    };
    if (step) step(list);
    else list();
  }
  return found;
}

/**
 * Ignored files that were there before, such as installed dependencies, stay;
 * a change a command made inside one of them is not undone. A step that fails
 * does not stop the others; the first failure is thrown at the end.
 */
function restoreCheckout(checkout, head, before, overwritten) {
  const failures = [];
  const step = (run) => {
    try {
      run();
    } catch (error) {
      failures.push(error);
    }
  };
  for (const [path, { kind }] of entriesOf(checkout, step)) {
    if (before.get(path)?.kind === kind) continue;
    step(() => rmSync(join(checkout, path), { recursive: true, force: true }));
  }
  step(() => git(checkout, ['reset', '--hard', head]));
  for (const [path, { contents, mode }] of overwritten) {
    step(() => {
      assertFilesPath(checkout, path);
      const target = join(checkout, path);
      rmSync(target, { force: true });
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
      chmodSync(target, mode);
    });
  }
  // Folders get their old access back last. `before` names a folder ahead of
  // what is in it, so nothing below a link is reached.
  const folders = new Set(['.']);
  for (const [path, { kind, mode }] of before) {
    if (kind !== 'folder' || !folders.has(dirname(path))) continue;
    step(() => {
      const target = join(checkout, path);
      const now = lstatOrNull(target);
      if (!now?.isDirectory()) return;
      folders.add(path);
      if (now.mode !== mode) chmodSync(target, mode);
    });
  }
  if (failures.length > 0) throw failures[0];
}

function runCheck(checkout, check, head, timeoutMs) {
  const before = entriesOf(checkout);
  const overwritten = new Map();
  try {
    for (const [path, contents] of Object.entries(check.files ?? {})) {
      const target = join(checkout, path);
      const old = lstatOrNull(target);
      if (old?.isFile()) overwritten.set(path, { contents: readFileSync(target), mode: old.mode });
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
    return { result: 'weakened', reasons: weakenedReasons, changed, checks: [], notes };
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
