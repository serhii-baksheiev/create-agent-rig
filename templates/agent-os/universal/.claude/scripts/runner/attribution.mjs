/**
 * Default-branch-move attribution (RP-619 plan section 1, group G7, owner
 * refinement 1): decides whether a default-branch move landed from the
 * attempt's own worktree, from somewhere else, or could not be read —
 * `observer.mjs`'s `outcomeOf` only acts on the result.
 *
 * Pinned by `test/template/runner-attribution.test.ts` (absent in a
 * generated rig):
 *   › "a commit made in the attempt worktree and pushed to the default
 *     branch is the attempt's move"
 *   › "a push to the default branch from another clone is external"
 *   › "an unchanged default branch is none"
 *   › "unreadable evidence (a git error, a missing worktree) is unknown,
 *     never external"
 */

/** Caps the reflog lines read before checking for `newSha`. */
const MAX_REFLOG_LINES = 10000;

/**
 * @param {{
 *   git: (args: string[], options: { cwd: string }) => { status: number, stdout: string },
 *   worktree: string,
 *   oldSha: string,
 *   newSha: string,
 * }} input
 * @returns {'none' | 'attempt' | 'external' | 'unknown'}
 */
export function attributeDefaultMove({ git, worktree, oldSha, newSha }) {
  if (oldSha === newSha) {
    return 'none';
  }

  const result = git(['reflog', 'show', 'HEAD', '--format=%H'], { cwd: worktree });
  if (result.status !== 0) {
    return 'unknown';
  }

  const shas = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (shas.length > MAX_REFLOG_LINES) {
    return 'unknown';
  }

  return shas.includes(newSha) ? 'attempt' : 'external';
}
