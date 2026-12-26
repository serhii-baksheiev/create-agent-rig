import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutGitLocation } from '../../../.claude/scripts/git-env.mjs';

const COMMIT_ID = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 60_000;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

function oneLine(error) {
  const detail = error?.stderr?.toString().trim() || error?.message || String(error);
  return detail.replace(/\s*\n\s*/g, ' ');
}

function git(repo, args, options = {}) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: withoutGitLocation(),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
    ...options,
  });
}

function unpack(archive, checkout) {
  execFileSync('tar', ['-x', '-f', '-', '-C', checkout], {
    input: archive,
    env: withoutGitLocation(),
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
  });
}

// lstat, so that a dangling symlink counts as existing.
function lstatOrNull(path) {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function validate(entry, overlayPaths, out) {
  for (const field of ['merge', 'parent']) {
    if (typeof entry?.[field] !== 'string' || !COMMIT_ID.test(entry[field])) {
      throw new Error(`entry.${field} must be 40 lowercase hex characters`);
    }
  }

  if (lstatOrNull(out)) throw new Error(`out already exists: ${out}`);
  if (!Array.isArray(overlayPaths) || overlayPaths.length === 0) {
    throw new Error('overlayPaths must be a non-empty array');
  }

  for (const path of overlayPaths) {
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) {
      throw new Error('overlay path must be a non-empty string without NUL characters');
    }
    if (isAbsolute(path)) throw new Error(`overlay path is absolute: ${path}`);
    if (path.split(/[\\/]/).includes('..')) {
      throw new Error(`overlay path contains a .. segment: ${path}`);
    }
    if (path.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) {
      throw new Error(`overlay path names a .git directory: ${path}`);
    }
    if (path.startsWith('-')) throw new Error(`overlay path starts with -: ${path}`);
    if (path.includes('\\')) throw new Error(`overlay path contains a backslash: ${path}`);
  }
}

function refuseWrongParent(repo, entry) {
  const firstParent = git(repo, ['rev-parse', '--verify', `${entry.merge}^1`]).trim();
  if (firstParent !== entry.parent) {
    throw new Error(`entry.parent ${entry.parent} is not the first parent of ${entry.merge}`);
  }
}

function refuseSymlinkAbove(checkout, path) {
  let current = checkout;
  for (const part of posix.dirname(path).split('/')) {
    current = join(current, part);
    if (lstatOrNull(current)?.isSymbolicLink()) {
      throw new Error(`overlay path goes through a symlink: ${path}`);
    }
  }
}

function covers(changedPath, overlayPath) {
  return (
    overlayPath === '.' || changedPath === overlayPath || changedPath.startsWith(`${overlayPath}/`)
  );
}

function refuseSolutionOverlays(repo, entry, overlayPaths) {
  const output = git(repo, [
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    entry.parent,
    entry.merge,
    '--',
  ]);
  const changedPaths = output.split('\0').filter(Boolean);

  for (const changedPath of changedPaths) {
    for (const overlayPath of overlayPaths) {
      if (covers(changedPath, overlayPath)) {
        throw new Error(
          `overlay path ${overlayPath} would carry the solution: ${changedPath} changed between parent and merge`,
        );
      }
    }
  }
}

function hasObject(repo, id) {
  try {
    git(repo, ['cat-file', '-e', id]);
    return true;
  } catch (error) {
    // Status 1 is git's "no such object"; any other failure is not an answer.
    if (error.status === 1) return false;
    throw error;
  }
}

export function prepareReplay({ repo, entry, overlayFrom, overlayPaths, out }) {
  const source = resolve(repo);
  const output = resolve(out);
  const checkout = join(output, 'checkout');
  const origin = join(output, 'origin.git');

  validate(entry, overlayPaths, output);
  // A trailing slash would make rmSync follow a symlink.
  const overlays = overlayPaths.map((path) => posix.normalize(path).replace(/\/+$/, ''));
  refuseWrongParent(source, entry);
  refuseSolutionOverlays(source, entry, overlays);

  try {
    mkdirSync(checkout, { recursive: true });
    git(checkout, ['init', '--initial-branch=master']);
    git(checkout, ['fetch', '--no-tags', '--no-write-fetch-head', source, entry.parent]);
    git(checkout, ['reset', '--hard', entry.parent]);

    const overlayCommit = git(source, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${overlayFrom}^{commit}`,
    ]).trim();

    for (const path of overlays) {
      refuseSymlinkAbove(checkout, path);
      rmSync(join(checkout, path), { recursive: true, force: true });
      const listed = git(source, [
        'ls-tree',
        '-z',
        '--name-only',
        overlayCommit,
        '--',
        `:(literal)${path}`,
      ]);
      if (listed.length === 0) continue;

      const archive = git(
        source,
        ['archive', '--format=tar', overlayCommit, '--', `:(literal)${path}`],
        { encoding: 'buffer', maxBuffer: MAX_ARCHIVE_BYTES },
      );
      unpack(archive, checkout);
    }

    git(checkout, ['add', '-A']);
    if (git(checkout, ['diff', '--cached', '--name-only', '-z']).length > 0) {
      git(checkout, [
        '-c',
        'user.name=prepare-replay',
        '-c',
        'user.email=prepare-replay@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        'Apply replay overlay',
      ]);
    }

    const base = git(checkout, ['rev-parse', 'master']).trim();
    git(output, ['init', '--bare', '--initial-branch=master', origin]);
    git(checkout, ['remote', 'add', 'origin', origin]);
    git(checkout, ['push', 'origin', 'master:master']);

    if (git(origin, ['rev-parse', 'master']).trim() !== base) {
      throw new Error('origin master does not match checkout master');
    }

    const checkoutHasMerge = hasObject(checkout, entry.merge);
    const originHasMerge = hasObject(origin, entry.merge);
    if (checkoutHasMerge || originHasMerge) {
      throw new Error(`merge commit ${entry.merge} is present in the prepared repository`);
    }

    return { origin, checkout, base };
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

function invokedDirectly() {
  return process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
}

if (invokedDirectly()) {
  try {
    const [pr, out, overlayFrom, ...overlayPaths] = process.argv.slice(2);
    if (!pr || !out || !overlayFrom || overlayPaths.length === 0) {
      throw new Error(
        'usage: node tools/experiments/rp610/prepare-replay.mjs <pr> <out> <overlay-from> <overlay-path>...',
      );
    }

    const entries = JSON.parse(readFileSync(new URL('./replays.json', import.meta.url), 'utf8'));
    const entry = entries.find((candidate) => String(candidate.pr) === pr);
    if (!entry) throw new Error(`pull request ${pr} is not in replays.json`);

    const result = prepareReplay({
      repo: process.cwd(),
      entry,
      overlayFrom,
      overlayPaths,
      out,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${oneLine(error)}\n`);
    process.exitCode = 1;
  }
}
