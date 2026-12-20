/**
 * What this environment can and cannot run — so a test that needs a git
 * checkout or a non-root uid SKIPS with its reason instead of going red for a
 * reason no report names (AR-107).
 *
 * Measured on a .git-less copy at 693f5e8: 68 tests in 8 files went red, none
 * a defect — `git ls-files` / `check-ignore` / `check-attr` / `rev-parse`, and
 * the apply_patch guards, which resolve the repository root with git and fail
 * closed on move and path inspection without one. Seven cases rely on a mode
 * bit denying root — six on `chmod 0o500` refusing a write, one on `0o000`
 * refusing a read —
 * which root ignores; measured as uid 0 in a node:22 container: all seven skip
 * with their reason, nothing else changes.
 *
 * The skip is `ctx.skip(reason)` (vitest ≥ 2 `TestContext.skip(note)`), so the
 * reason travels into the report. Pinned in
 * `test/template/test-env-helpers.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import type { TestContext } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';

/**
 * True when `dir` is inside a git work tree — asked of git itself, with any
 * hook-exported location removed. Memoised per directory: the answer is asked
 * once per test file, not once per test. Limit: `rev-parse` walks upward, so
 * a `.git`-less copy placed inside another repository answers true and the
 * skips do not fire there — measure on a copy outside any checkout.
 */
const known = new Map<string, boolean>();
export const hasGitRepo = (dir: string): boolean => {
  const cached = known.get(dir);
  if (cached !== undefined) return cached;
  const answer = probeGit(dir);
  known.set(dir, answer);
  return answer;
};

const probeGit = (dir: string): boolean => {
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
};

/** True under uid 0; false where `getuid` does not exist (Windows). */
export const isRoot = (): boolean => process.getuid?.() === 0;

/** Skip this test with `reason` when `condition` is false. */
export const skipUnless = (ctx: TestContext, condition: boolean, reason: string): void => {
  if (!condition) ctx.skip(reason);
};

export const needsGit = (repoRoot: string): { ok: boolean; reason: string } => ({
  ok: hasGitRepo(repoRoot),
  reason: `no git repository at ${repoRoot} (git ls-files / check-ignore / check-attr need one)`,
});

export const needsNonRoot = (): { ok: boolean; reason: string } => ({
  ok: !isRoot(),
  reason:
    'running as root: chmod 0o500 does not deny root, so an EACCES the test needs never happens',
});

/** The guards resolve the repository root with git and refuse without one. */
export const needsGitRoot = (repoRoot: string): { ok: boolean; reason: string } => ({
  ok: hasGitRepo(repoRoot),
  reason: `no git repository at ${repoRoot}: the apply_patch guard resolves the root with git rev-parse, and its move and path inspection refuses without one — this case would pass vacuously`,
});

/**
 * Can a mode bit deny this process? Not as root (modes are ignored) and not
 * on Windows (chmod is a no-op for directories and there is no execute bit),
 * so a test that needs an EACCES, or an executable bit that survives a copy,
 * names this as its reason — a capability genuinely absent there, counted
 * rather than silently green.
 */
export const modeBitsDeny = (): { ok: boolean; reason: string } => ({
  ok: !isRoot() && process.platform !== 'win32',
  reason:
    process.platform === 'win32'
      ? 'on Windows a chmod mode bit denies nothing and there is no execute bit, so the refusal the test needs never happens'
      : 'running as root: a chmod mode bit does not deny root, so the EACCES the test needs never happens',
});

/**
 * Can this process create a symlink? On Windows that needs a privilege an
 * ordinary CI account does not have, so a fixture built on one fails for a
 * reason that has nothing to do with the code under test.
 */
export const symlinksAvailable = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'on Windows creating a symlink needs a privilege an ordinary CI account lacks; the fixture cannot be built',
});

/** The opposite direction: behaviour that exists only on Windows. */
export const onlyOnWindows = (): { ok: boolean; reason: string } => ({
  ok: process.platform === 'win32',
  reason: 'this behaviour exists only on Windows; there is nothing to measure elsewhere',
});

/** Is the POSIX shell used by generated hook commands available on this host? */
export const posixShellAvailable = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'the generated POSIX hook command requires /bin/sh; Windows wiring is decoded and asserted separately',
});

/**
 * Is a `/bin/sh` script usable as a stub `node` on PATH? RP-680's PATH-filter
 * fixtures write a shebang script standing in for the `node` interpreter;
 * Windows resolves `node.exe` by extension, not a shebang, so that stub is
 * never invoked there.
 */
export const shellScriptStubsAvailable = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason: 'the stub interpreter is a /bin/sh script; Windows resolves node.exe',
});

/** Do mode bits exist at all here? Windows has none; root sees them, so this is not `modeBitsDeny`. */
export const modeBitsExist = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason: 'on Windows a file has no POSIX mode bits to read',
});

/** Can a FIFO be created here? `mkfifo` has no Windows counterpart. */
export const fifosAvailable = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason: 'on Windows there is no mkfifo; the FIFO fixture cannot be built',
});

/**
 * Can this process spawn a child whose working directory is very deep?
 * Windows refuses to start a process whose cwd exceeds MAX_PATH (about 260
 * characters), and macOS refuses to create a path longer than its PATH_MAX
 * (1024 bytes). A fixture that builds a cwd hundreds of levels deep to push
 * `resolve()` past a component bound therefore fails there before the guard
 * runs, for a reason that has nothing to do with the guard under test — not a
 * guard defect to report.
 */
export const deepCwdSpawnAvailable = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32' && process.platform !== 'darwin',
  reason:
    'Windows cannot start a process whose cwd exceeds MAX_PATH (about 260 characters) and macOS ' +
    'cannot create a path past PATH_MAX (1024 bytes); this fixture builds a cwd hundreds of ' +
    'levels deep, so it fails before the guard runs',
});

/**
 * Can a `git` stub be built and put on PATH? The fixture writes a POSIX shell
 * script (`#!/bin/sh`, a `sleep`, then `exec` into the real binary found
 * through `which git`) and marks it executable — none of which Windows can do
 * the same way: no shebang interpretation, no POSIX `exec`, and `which` is not
 * a native command. RP-322's slow-git fixtures need this to make `git` itself
 * slow without touching the guard's own code.
 */
export const gitStubAvailable = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'building a `git` stub (shebang script + chmod +x + `which git` to find the real binary) needs a ' +
    'POSIX shell; Windows has no shebang interpretation and no native `which`',
});

/**
 * Can this process create a hard link? Ordinary NTFS accounts usually can,
 * but not always — some Windows configurations (and some restricted
 * filesystems) require a privilege an ordinary CI account lacks, the same
 * shape of gap `symlinksAvailable` names for symlinks. RP-256 slice 2,
 * round 2's hard-link atomic-write fixture needs this so a Windows runner
 * where `fs.link` is refused skips with its reason rather than going red for
 * a cause that has nothing to do with the code under test.
 */
export const hardLinksAvailable = (): { ok: boolean; reason: string } => {
  if (process.platform !== 'win32') return { ok: true, reason: '' };
  return {
    ok: false,
    reason:
      'on some Windows configurations creating a hard link needs a privilege an ordinary CI ' +
      'account lacks; the fixture cannot be built',
  };
};

/**
 * Can a test drive the runner's real CLI/session end-to-end here? RP-619's
 * `main` in `runner.mjs` refuses every platform but macOS (owner decision
 * c25903) — a test that spawns the real CLI (or calls its exported `main`
 * without injecting a `platform`) only exercises its intended behaviour on
 * darwin; everywhere else the CLI refuses before reaching that behaviour at
 * all. Shared here because four `runner-*.test.ts` files need the identical
 * reason (`runner-cli`, `runner-cli-reconcile`, `runner-round2-recovery`,
 * `runner-handback-native`) — past the "nothing else here needs it yet" line
 * the per-file copies named in `check-run.test.ts`'s own `onlyOnPosix` stayed
 * under.
 */
export const onlyOnDarwin = (): { ok: boolean; reason: string } => ({
  ok: process.platform === 'darwin',
  reason:
    "the runner refuses to run on any platform but darwin (runner.mjs's own configuration " +
    'gate rejects it before dispatch), and these tests drive a real runner session ' +
    'end-to-end rather than exercising the unsupported-platform refusal itself',
});
