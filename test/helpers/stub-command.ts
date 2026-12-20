/**
 * A command stub on PATH that works on every platform the suite runs on.
 *
 * The code under test spawns `gh` (and friends) with `execFileSync(name, …)`
 * — no shell. On POSIX a `#!/bin/sh` script named `gh` on PATH answers that.
 * On Windows it does not: CreateProcess resolves a bare name to `gh.exe`
 * only, a `.cmd` shim is not executed without a shell, and a shell script is
 * never executed at all (AR-138, AR-140 — why six test files' gh/git stubs
 * kept them on the windows-unit exclusion list; AR-93).
 *
 * So on win32 the stub IS a real executable: a link to the running node
 * binary named `<name>.exe`, plus `NODE_OPTIONS=--require <preload>` — the
 * preload runs before node resolves its main script, sees that
 * `process.execPath` names *this preload's own* `<name>.exe` (the file
 * beside the preload itself, compared ignoring case and separator),
 * answers from the handler, and exits. Any other node child under the same
 * NODE_OPTIONS — a different fixture's executable, or an ordinary node
 * invocation — does not match and returns at once. Measured in
 * `test/template/stub-command.test.ts`.
 *
 * Limit: node reads the stub's first argument before the preload runs, so an
 * invocation whose first word is a node flag (`--version`, `-c`) is answered
 * by node, not the handler. No caller here starts with one.
 *
 * The handler is JavaScript source (a function body receiving `args`, the
 * argv after the command name, and returning `{ stdout?, exitCode? }` or
 * writing to stdout itself), so one description serves both platforms.
 */
import { constants as fsConstants, rmSync as nodeRmSync } from 'node:fs';
import { chmod, copyFile, link, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FIXTURE_REMOVE_MAX_RETRIES, FIXTURE_REMOVE_RETRY_DELAY_MS } from './remove-fixture.js';

export type StubHandle = {
  /** The directory to prepend to PATH. */
  bin: string;
  /** The environment additions the stub needs (PATH prefix, NODE_OPTIONS on win32). */
  env: Record<string, string>;
  /**
   * Removes only THIS stub's own PATH entry — and, on win32, its own
   * NODE_OPTIONS token — from whatever `process.env` holds AT RESTORE TIME,
   * never a reapplied snapshot of what `process.env` held before this call
   * installed the stub (RP-684 review round 2 prose finding: this JSDoc
   * previously said "restore process.env to what it was", which is the
   * OPPOSITE contract from the one the implementation below actually keeps —
   * see `removePathEntry`/`removeNodeOptionsToken`, above, and their own
   * comments for why a reapplied snapshot would reintroduce another stub's
   * already-deleted directory or drop one a differently-ordered restore
   * already removed). Order-independent: two stubs restored out of their
   * creation order each still remove exactly their own contribution. Then
   * removes the stub directory (`bin`) this call created, including the
   * Windows executable link (RP-348: an unreleased `bin` per lifetime drove
   * the shared node binary's link count to the filesystem's limit). A busy
   * executable leaves the directory whole instead — see `leftover`.
   *
   * ⚠ Limit, measured directly against this file's own `removePathEntry`
   * (RP-684 review round 2): a pre-stub `PATH` that was already the literal
   * empty string `''` comes back UNSET after restore, never restored to
   * `''` — `removePathEntry` returns `undefined` for an empty join result
   * regardless of whether the caller's PATH was unset or merely empty
   * before this call. No caller here relies on an empty (as opposed to
   * unset) `PATH` surviving a restore.
   */
  restore: () => void;
  /**
   * Set by `restore()` when the stub directory could not be removed because
   * its executable was busy (EBUSY, or EPERM on win32); the directory is left
   * whole for the OS temp cleanup and named on stderr.
   */
  leftover?: string;
};

export type StubDependencies = {
  /** Replaces the whole removal of the stub directory. */
  remove?: (dir: string) => void;
  /** The `rmSync` the default removal calls. */
  rmSync?: (target: string, options: Parameters<typeof nodeRmSync>[1]) => void;
};

const isBusyRemoval = (code: string | undefined): boolean =>
  code === 'EBUSY' || (code === 'EPERM' && process.platform === 'win32');

/**
 * Removes EVERY occurrence of `entry` from the DELIMITED list `current`
 * (never a stale snapshot) and returns the result, or `undefined` when
 * nothing is left — so "unset" stays unset rather than becoming an empty
 * string. For `PATH`, where no entry ever contains the delimiter itself, a
 * plain split/filter/join is exact — this is how `restore()` removes this
 * stub's own `bin` directory, below; `entry` is always that one unique
 * directory, so removing every occurrence and removing one read the same in
 * practice, but the filter itself keeps none of them.
 */
const removePathEntry = (current: string | undefined, entry: string): string | undefined => {
  if (current === undefined) return undefined;
  const next = current
    .split(path.delimiter)
    .filter((part) => part !== entry)
    .join(path.delimiter);
  return next === '' ? undefined : next;
};

/**
 * Removes exactly ONE occurrence of `token` from `current` (never a stale
 * snapshot) and returns the result, or `undefined` when nothing is left — so
 * "unset" stays unset rather than becoming an empty string. Used only for
 * win32's `NODE_OPTIONS`, whose own entries are themselves space-separated —
 * `--require "<preload>"` contains a space — so a plain split-by-space/filter
 * (the trick that works for `PATH`, above) would fragment the very token
 * this is trying to match and never find it. A plain substring removal is
 * exact instead, since each stub's token embeds its own unique temp-directory
 * path and nothing else in a realistic `NODE_OPTIONS` can collide with it.
 * Checked against a leading space first (this token was appended after
 * whatever came before it — see `stubCommand`'s own composition, below) and
 * falls back to a trailing space, so removing it never leaves a double space
 * or a stray leading/trailing one, whichever position it was found in.
 */
const removeNodeOptionsToken = (current: string | undefined, token: string): string | undefined => {
  if (current === undefined) return undefined;
  let next: string;
  if (current.includes(` ${token}`)) next = current.replace(` ${token}`, '');
  else if (current.includes(`${token} `)) next = current.replace(`${token} `, '');
  else if (current === token) next = '';
  else return current; // not present — never seen in practice, left untouched
  return next === '' ? undefined : next;
};

// On Windows, CreateHardLink can report an exhausted link count either as
// EMLINK or as UNKNOWN with the original link syscall (RP-468). Keep UNKNOWN
// narrow: it is only a fallback when the failed operation was the hard link.
const shouldCopyAfterLinkFailure = (error: unknown): boolean => {
  const { code, syscall } = error as NodeJS.ErrnoException;
  return code === 'EXDEV' || code === 'EMLINK' || (code === 'UNKNOWN' && syscall === 'link');
};

// See stub-command.test.ts: same-volume identity, copy fallbacks, and other errors.
export const materializeStubExecutable = async (
  source: string,
  destination: string,
  dependencies: { linkFile?: typeof link; copyFile?: typeof copyFile } = {},
): Promise<void> => {
  try {
    await (dependencies.linkFile ?? link)(source, destination);
  } catch (error) {
    if (!shouldCopyAfterLinkFailure(error)) throw error;
    await (dependencies.copyFile ?? copyFile)(source, destination, fsConstants.COPYFILE_EXCL);
  }
};

const preloadSource = (name: string, handlerBody: string): string => `'use strict';
const path = require('node:path');
// win32: process.execPath must name THIS preload's own fixture executable
// (the file beside the preload, __dirname/<name>.exe), compared ignoring
// case and separator. POSIX: the shell wrapper marks the exec with an
// environment variable. Either way an ordinary node child under the same
// NODE_OPTIONS matches neither.
const normalize = (p) => p.toLowerCase().replace(/\\//g, '\\\\');
const isStub =
  normalize(process.execPath) ===
    normalize(path.join(__dirname, ${JSON.stringify(`${name}.exe`)})) ||
  process.env.__STUB_COMMAND === ${JSON.stringify(name)};
if (!isStub) {
  // not the stub
} else {
  // node has already turned argv[1] into an absolute path; the command's own
  // first word is its basename
  const raw = process.argv.slice(1);
  const args = raw.length ? [path.basename(raw[0]), ...raw.slice(1)] : [];
  const handler = (args) => { ${handlerBody}
  };
  const out = handler(args) || {};
  if (out.stdout) process.stdout.write(out.stdout);
  process.exit(out.exitCode ?? 0);
}
`;

/**
 * Install a stub for `name` on PATH for the rest of the test, with a handler
 * written as a JS function body over `args`. Returns the handle; call
 * `restore()` in `finally`.
 */
export const stubCommand = async (
  name: string,
  handlerBody: string,
  dependencies: StubDependencies = {},
): Promise<StubHandle> => {
  // The name reaches a shell line and NODE_OPTIONS unquoted; a word is all a
  // command name needs to be.
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(`stubCommand: a command name is a word, got ${JSON.stringify(name)}`);
  }
  const bin = await realpath(await mkdtemp(path.join(tmpdir(), `stub-${name}-`)));
  const preload = path.join(bin, `${name}.preload.cjs`);
  await writeFile(preload, preloadSource(name, handlerBody));
  const savedPath = process.env['PATH'];
  const savedNodeOptions = process.env['NODE_OPTIONS'];
  const env: Record<string, string> = {};
  // The exact token THIS call adds to `NODE_OPTIONS` — `undefined` on POSIX,
  // where nothing is ever written to `process.env.NODE_OPTIONS` at all (see
  // the module header). `restore()`, below, removes this exact token from
  // whatever `NODE_OPTIONS` holds AT RESTORE TIME, never by reapplying
  // `savedNodeOptions` — reapplying a snapshot captured here would also
  // reintroduce any OTHER stub's token this call's own snapshot happened to
  // carry, or drop one a differently-ordered restore already removed.
  let ownNodeOptionsToken: string | undefined;
  if (process.platform === 'win32') {
    await materializeStubExecutable(process.execPath, path.join(bin, `${name}.exe`));
    // Forward slashes: NODE_OPTIONS strips a backslash inside its quotes —
    // measured on windows-latest at 9c0eb9c, where the preload path arrived as
    // `C:UsersrunneradminAppData...` (AR-93) — and node accepts a forward-slash
    // path there.
    const preloadForOptions = preload.replace(/\\/g, '/');
    ownNodeOptionsToken = `--require "${preloadForOptions}"`;
    env['NODE_OPTIONS'] = [savedNodeOptions, ownNodeOptionsToken].filter(Boolean).join(' ');
  } else {
    // exec, not `node`: the handler runs in the same binary the test runs in
    await writeFile(
      path.join(bin, name),
      `#!/bin/sh\n__STUB_COMMAND=${name} NODE_OPTIONS="${[savedNodeOptions, `--require \\"${preload}\\"`].filter(Boolean).join(' ')}" exec "${process.execPath}" "$@"\n`,
    );
    await chmod(path.join(bin, name), 0o755);
  }
  env['PATH'] = `${bin}${path.delimiter}${savedPath ?? ''}`;
  Object.assign(process.env, env);
  // Synchronous because every caller restores from a `finally` without
  // awaiting, so this cannot go through the async removeFixture; it takes the
  // same retry bounds instead. force: a caller may restore() more than once,
  // and the second call finds nothing left to remove. The stub executable
  // goes first, so a busy executable leaves the directory whole rather than
  // without its preload.
  const retries = {
    maxRetries: FIXTURE_REMOVE_MAX_RETRIES,
    retryDelay: FIXTURE_REMOVE_RETRY_DELAY_MS,
  };
  const rmSync = dependencies.rmSync ?? nodeRmSync;
  const executable = path.join(bin, process.platform === 'win32' ? `${name}.exe` : name);
  const removeDefault = (dir: string): void => {
    rmSync(executable, { force: true, ...retries });
    rmSync(dir, { recursive: true, force: true, ...retries });
  };
  const remove = dependencies.remove ?? removeDefault;
  const handle: StubHandle = {
    bin,
    env,
    restore: () => {
      // Removes only THIS stub's own contribution from whatever PATH/
      // NODE_OPTIONS hold right now — never a reapplied snapshot (RP-684):
      // two stubs restored out of their creation order would otherwise walk
      // process.env back to a STALE snapshot, one that still names the
      // OTHER stub's (by then already-deleted) directory.
      const nextPath = removePathEntry(process.env['PATH'], bin);
      if (nextPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = nextPath;
      if (ownNodeOptionsToken !== undefined) {
        const nextNodeOptions = removeNodeOptionsToken(
          process.env['NODE_OPTIONS'],
          ownNodeOptionsToken,
        );
        if (nextNodeOptions === undefined) delete process.env['NODE_OPTIONS'];
        else process.env['NODE_OPTIONS'] = nextNodeOptions;
      }
      try {
        remove(bin);
        handle.leftover = undefined;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (isBusyRemoval(code)) {
          handle.leftover = bin;
          process.stderr.write(`stub-command: left ${bin} in place (${code} removing it)\n`);
          return;
        }
        throw error;
      }
    },
  };
  return handle;
};
