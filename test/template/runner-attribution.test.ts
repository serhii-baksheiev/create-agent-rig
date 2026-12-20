import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 group G7 (default-branch attribution, owner refinement 1) —
 * `runner/attribution.mjs`. This module does not exist yet; every test here
 * imports it fresh, inside the test body, so a missing-module failure in one
 * `it` never hides the others.
 *
 * Pinned surface this file requires:
 *   attributeDefaultMove({ git, worktree, oldSha, newSha }) ->
 *     'none' | 'attempt' | 'external' | 'unknown'
 * where `git` is a port `(args, { cwd }) => { status, stdout }` — tests here
 * pass a real adapter over `execFileSync`.
 *
 * **The attribution rule this file pins** (chosen to be decidable from one
 * worktree's own git state alone, with no cross-repo reachability check):
 *   - `oldSha === newSha` -> `'none'`, without reading the worktree at all;
 *   - otherwise, read the attempt worktree's own `HEAD` reflog
 *     (`git reflog show HEAD --format=%H`, run with `cwd: worktree`). Each
 *     line is the resulting sha of a local `HEAD`-moving operation in THAT
 *     worktree (`commit`, `merge`, `checkout`, …) — and a linked worktree
 *     keeps its own `HEAD` reflog, separate from every other worktree of the
 *     same repository (`<git-common-dir>/worktrees/<name>/logs/HEAD`), so a
 *     commit made by another clone or another worktree never appears in it.
 *     If the git call fails (nonzero status: a missing worktree, a git
 *     error) -> `'unknown'`;
 *   - if it succeeds and `newSha` appears among the reflog's shas ->
 *     `'attempt'` (the attempt's own worktree produced that commit, even
 *     though the push landed it on the default branch rather than the
 *     attempt's own branch);
 *   - if it succeeds and `newSha` does not appear -> `'external'` (some
 *     other clone or process moved the default branch).
 *
 * The rules this file pins, each isolated so loosening it alone turns the
 * matching test red:
 *   - a commit made (and pushed) from inside the attempt worktree is
 *     `'attempt'`;
 *   - a commit made in an unrelated clone of the same origin, then pushed to
 *     the default branch, is `'external'` — even though the attempt
 *     worktree's repository can still resolve the object once fetched;
 *   - no move at all (`oldSha === newSha`) is `'none'`;
 *   - a git error reading the evidence (a worktree path that does not exist)
 *     is `'unknown'`, and specifically never `'external'` — the absence of
 *     proof of "attempt" must not be read as proof of "someone else".
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const attributionModuleUrl = pathToFileURL(path.join(runnerDir, 'attribution.mjs')).href;
const load = () => import(attributionModuleUrl);

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

/** The real `git` port `attributeDefaultMove` is handed: `(args, { cwd }) => { status, stdout }`. */
const gitPort = (args: string[], { cwd }: { cwd: string }): { status: number; stdout: string } => {
  try {
    const stdout = execFileSync(
      'git',
      ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
      { cwd, encoding: 'utf8', env: withoutGitLocation(), timeout: 10_000 },
    );
    return { status: 0, stdout };
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string };
    return { status: typeof err.status === 'number' ? err.status : 1, stdout: err.stdout ?? '' };
  }
};

/** Throwing variant for test setup, so a broken fixture fails loudly rather than silently. */
const gitOk = (args: string[], cwd: string): string => {
  const result = gitPort(args, { cwd });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd} (status ${result.status}): ${result.stdout}`,
    );
  }
  return result.stdout.trim();
};

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const dir = roots.pop();
    if (dir) await removeFixture(dir);
  }
});

/**
 * A bare `origin`, a `main` clone with one seed commit pushed to `master`,
 * and the attempt's own linked worktree (`git worktree add`) branched off
 * that commit — the three repos the plan names: "a bare origin + a main
 * clone + the attempt worktree".
 */
const makeProject = async (): Promise<{
  root: string;
  origin: string;
  main: string;
  worktree: string;
}> => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rp619-attribution-')));
  const origin = path.join(root, 'origin.git');
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'worktree');

  gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
  gitOk(['clone', '-q', origin, main], root);
  await writeFile(path.join(main, 'seed.txt'), 'seed\n');
  gitOk(['add', '-A'], main);
  gitOk(['commit', '-q', '-m', 'seed'], main);
  gitOk(['push', '-q', '-u', 'origin', 'master'], main);
  gitOk(['worktree', 'add', '-q', '-b', 'runner/rp900-ab12cd34', worktree], main);

  return { root, origin, main, worktree };
};

describe('RP-619 G7 — attributeDefaultMove: the attempt is its own mover', () => {
  it("a commit made in the attempt worktree and pushed to the default branch is the attempt's move", async () => {
    const { attributeDefaultMove } = await load();
    const { root, main, worktree } = await makeProject();
    roots.push(root);

    const oldSha = gitOk(['rev-parse', 'master'], main);

    await writeFile(path.join(worktree, 'change.txt'), 'attempt change\n');
    gitOk(['add', '-A'], worktree);
    gitOk(['commit', '-q', '-m', 'attempt change'], worktree);
    const newSha = gitOk(['rev-parse', 'HEAD'], worktree);
    gitOk(['push', '-q', 'origin', 'HEAD:master'], worktree);

    const result = await attributeDefaultMove({ git: gitPort, worktree, oldSha, newSha });
    expect(result).toBe('attempt');
  });
});

describe('RP-619 G7 — attributeDefaultMove: someone else moved it', () => {
  it('a push to the default branch from another clone is external', async () => {
    const { attributeDefaultMove } = await load();
    const { root, origin, main, worktree } = await makeProject();
    roots.push(root);

    const oldSha = gitOk(['rev-parse', 'master'], main);

    const other = path.join(root, 'other-clone');
    gitOk(['clone', '-q', origin, other], root);
    await writeFile(path.join(other, 'external.txt'), 'external change\n');
    gitOk(['add', '-A'], other);
    gitOk(['commit', '-q', '-m', 'external change'], other);
    const newSha = gitOk(['rev-parse', 'HEAD'], other);
    gitOk(['push', '-q', 'origin', 'master'], other);

    const result = await attributeDefaultMove({ git: gitPort, worktree, oldSha, newSha });
    expect(result).toBe('external');
  });
});

describe('RP-619 G7 — attributeDefaultMove: no move at all', () => {
  it('an unchanged default branch is none', async () => {
    const { attributeDefaultMove } = await load();
    const { root, main, worktree } = await makeProject();
    roots.push(root);

    const sha = gitOk(['rev-parse', 'master'], main);

    const result = await attributeDefaultMove({ git: gitPort, worktree, oldSha: sha, newSha: sha });
    expect(result).toBe('none');
  });
});

describe('RP-619 G7 — attributeDefaultMove: unreadable evidence', () => {
  it('unreadable evidence (a git error, a missing worktree) is unknown, never external', async () => {
    const { attributeDefaultMove } = await load();
    const { root, main } = await makeProject();
    roots.push(root);

    const oldSha = gitOk(['rev-parse', 'master'], main);
    // Never created: the worktree the runner would have made is simply not
    // there, e.g. after a crash before `git worktree add` ran.
    const missingWorktree = path.join(root, 'no-such-worktree-dir');

    const result = await attributeDefaultMove({
      git: gitPort,
      worktree: missingWorktree,
      oldSha,
      newSha: 'deadbeef00000000000000000000000000000000',
    });
    expect(result).toBe('unknown');
    expect(result).not.toBe('external');
  });
});

describe('RP-619 — attributeDefaultMove: the reflog read cap fails closed', () => {
  it('a reflog longer than the read cap that does not show the new sha is unknown, never external', async () => {
    const { attributeDefaultMove } = await load();

    // A fake git port, not the real binary: this pins the module's own
    // `MAX_REFLOG_LINES` cap (today 10000, `attribution.mjs`) deterministically,
    // without spawning a real git history thousands of commits deep just to
    // grow its reflog past that size. The module currently slices the reflog
    // to the cap and then checks membership, so a sha that genuinely never
    // appears anywhere in an over-cap reflog reads as `'external'` today —
    // the invariants.md rule is that a bound being hit must fail CLOSED
    // rather than let a truncated view stand in for a complete one, so a
    // reflog whose own line count exceeds the cap must answer `'unknown'`
    // here, never affirmatively `'external'`, regardless of whether the
    // missing sha would also have been missing from the untruncated log.
    const reflogLines = Array.from({ length: 10001 }, (_, i) => `sha-reflog-${i}`);
    const fakeGit = (args: string[]) => {
      if (args[0] === 'reflog') {
        return { status: 0, stdout: `${reflogLines.join('\n')}\n` };
      }
      throw new Error(`unexpected git call in this fake: ${args.join(' ')}`);
    };

    const result = await attributeDefaultMove({
      git: fakeGit,
      worktree: '/fake/worktree/not-read-by-this-fake',
      oldSha: 'sha-old0001',
      newSha: 'sha-new-not-in-reflog',
    });

    expect(result).toBe('unknown');
    expect(result).not.toBe('external');
  });
});
