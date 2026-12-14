/**
 * RP-619 S1 — the runner-owned bare mirror and the phase clones made from it
 * (plan "S1. Mirror and phase clones"; design note draft §2.2, §12.1, §13.4 —
 * that draft is a working file under `.claude/runs/`, not a tracked path in
 * this repository, so it is named here for the reader's orientation only).
 *
 * `createMirror` makes `<stateDir>/mirror.git`, a bare repository.
 * `fetchBase` fetches one named branch from `originUrl` into it. `cloneAt`
 * makes a clone from the mirror over the `file://` protocol with a plain
 * `git fetch` — never `git clone --local` — so the clone's object files are
 * a real, independent copy rather than hardlinks of the mirror's: see
 * `test/template/runner-mirror.test.ts` (absent in a generated rig) › "a
 * clone's object files share no inode (dev+ino) with the mirror's" and ›
 * "corrupting the clone's own objects leaves the mirror's fsck clean and its
 * pack bytes byte-for-byte unchanged".
 *
 * Two different git environments are used, by call site:
 *   - `fetchBase` (origin-facing) sets `GIT_NO_REPLACE_OBJECTS=1` and `-c
 *     core.hooksPath=/dev/null -c core.fsmonitor=false`, and passes only the
 *     allowlisted environment `minimalChildEnv` exports.
 *   - `cloneAt` (mirror-local) sets `GIT_CONFIG_GLOBAL` to an empty,
 *     runner-owned config file and `GIT_CONFIG_NOSYSTEM=1`, plus `-c
 *     protocol.allow=never -c protocol.file.allow=always`.
 *
 * Neither caller is this module's own concern yet: nothing in this
 * repository imports `createMirror`, `fetchBase` or `cloneAt` outside this
 * file's tests.
 *
 * ⚠ Limit: `protocol.file.allow=always` is a process-wide git setting, not
 * one git can scope to a single path — nothing here stops the command from
 * reading a file:// URL outside `<stateDir>`.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, stat, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withoutGitLocation } from '../git-env.mjs';
import { minimalChildEnv } from './claude-dispatch.mjs';

/** Every file under `dir`, recursively, as absolute paths. */
async function listFilesRecursive(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFilesRecursive(abs)));
    else if (entry.isFile()) files.push(abs);
  }
  return files;
}

/**
 * `<stateDir>` (mode 0700) and a bare `<stateDir>/mirror.git` inside it.
 * `mkdir`'s own `mode` option is subject to the process umask, so the
 * directory is `chmod`ed explicitly afterwards to guarantee 0700 regardless
 * of umask.
 */
export async function createMirror({ stateDir }) {
  await mkdir(stateDir, { recursive: true });
  await chmod(stateDir, 0o700);
  const mirror = path.join(stateDir, 'mirror.git');
  execFileSync('git', ['init', '--quiet', '--bare', mirror], {
    encoding: 'utf8',
    env: withoutGitLocation(minimalChildEnv()),
  });
}

/**
 * An origin-facing fetch of `originUrl`'s `defaultBranch` head into
 * `refs/rig/base/<token>`. Returns that head's sha.
 */
export async function fetchBase({ mirror, originUrl, defaultBranch, token }) {
  const baseEnv = withoutGitLocation(minimalChildEnv());
  const originFacingEnv = { ...baseEnv, GIT_NO_REPLACE_OBJECTS: '1' };
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-C',
      mirror,
      'fetch',
      '--no-tags',
      originUrl,
      `refs/heads/${defaultBranch}:refs/rig/base/${token}`,
    ],
    { encoding: 'utf8', env: originFacingEnv },
  );
  return execFileSync('git', ['-C', mirror, 'rev-parse', `refs/rig/base/${token}`], {
    encoding: 'utf8',
    env: baseEnv,
  }).trim();
}

/**
 * A fresh clone at `dest`, made entirely mirror-local: `git init`, then
 * `git fetch --no-tags file://<mirror> <ref>`, then `git checkout -b
 * <branch> FETCH_HEAD`. Writes `.rig-session-run/` into the clone's
 * `.git/info/exclude` afterwards.
 */
export async function cloneAt({ mirror, ref, dest, branch }) {
  const stateDir = path.dirname(mirror);
  const emptyConfig = path.join(stateDir, 'runner-empty.gitconfig');
  await writeFile(emptyConfig, '', 'utf8');
  await mkdir(dest, { recursive: true });

  const mirrorLocalEnv = {
    ...withoutGitLocation(minimalChildEnv()),
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  };

  execFileSync('git', ['-C', dest, 'init', '--quiet'], {
    encoding: 'utf8',
    env: mirrorLocalEnv,
  });

  const mirrorUrl = pathToFileURL(mirror).href;
  execFileSync(
    'git',
    [
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.file.allow=always',
      '-C',
      dest,
      'fetch',
      '--no-tags',
      mirrorUrl,
      ref,
    ],
    { encoding: 'utf8', env: mirrorLocalEnv },
  );

  execFileSync('git', ['-C', dest, 'checkout', '--quiet', '-b', branch, 'FETCH_HEAD'], {
    encoding: 'utf8',
    env: mirrorLocalEnv,
  });

  await appendFile(path.join(dest, '.git', 'info', 'exclude'), '.rig-session-run/\n', 'utf8');
}

/**
 * Throws unless every file under `<mirror>/objects/` has `nlink === 1` —
 * the mirror owns every one of its own object files, shared with nothing.
 */
export async function assertMirrorUnshared({ mirror }) {
  const objectsDir = path.join(mirror, 'objects');
  const files = await listFilesRecursive(objectsDir);
  for (const file of files) {
    const info = await stat(file);
    if (info.nlink !== 1) {
      throw new Error(`mirror object is shared (nlink=${info.nlink}): ${file}`);
    }
  }
}
