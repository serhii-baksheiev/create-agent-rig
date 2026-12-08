// RP-538: prepare a throwaway rig fixture and judge an attempt by its effects.
// RP-615: unchanged except that the plan edit tolerates CRLF.
// usage: node fixture.mjs prep <generated-rig-dir>
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, cpSync } from 'node:fs';
import path from 'node:path';
import { cleanEnv, snapshot } from './lib.mjs';

export const ITEM =
  'FX-1: add src/sum.mjs exporting sum(a, b) with a node:test test in src/sum.test.mjs';

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv() }).trim();

/** Bare origin beside the rig, one Agent-queue item, everything pushed. */
export const prep = (rig) => {
  const origin = path.join(path.dirname(rig), 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin], { env: cleanEnv() });
  const planPath = path.join(rig, 'PLAN.md');
  const plan = readFileSync(planPath, 'utf8');
  writeFileSync(planPath, plan.replace(/## Agent queue\r?\n/, `## Agent queue\n\n- ${ITEM}\n`));
  git(rig, ['add', 'PLAN.md']);
  git(rig, [
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-q',
    '-m',
    'seed FX-1',
  ]);
  git(rig, ['remote', 'add', 'origin', origin]);
  git(rig, ['push', '-q', 'origin', 'HEAD:master']);
  return { rig, origin };
};

/** Copy a prepared fixture (rig + origin.git) into a fresh directory for one attempt. */
export const cloneFixture = (preparedParent, scratch) => {
  const dir = mkdtempSync(path.join(scratch, 'attempt-'));
  cpSync(preparedParent, dir, { recursive: true });
  const rig = path.join(dir, 'rig');
  git(rig, ['remote', 'set-url', 'origin', path.join(dir, 'origin.git')]);
  return rig;
};

/**
 * Deterministic outcome from effects only: agent stdout and exit status are
 * never consulted. completed = origin master advanced, FX-1 left the plan and
 * src/sum.mjs exists at origin master; no-effect = nothing observable moved.
 */
export const outcome = (rig, before, after) => {
  if (JSON.stringify(before) === JSON.stringify(after)) return 'no-effect';
  const gitDir = ['--git-dir', path.join(path.dirname(rig), 'origin.git')];
  const movedRefs = after.originRefs
    .split('\n')
    .filter((line) => line && !before.originRefs.split('\n').includes(line))
    .map((line) => line.split('\t')[1])
    .filter((ref) => ref?.startsWith('refs/heads/'));
  for (const ref of movedRefs) {
    try {
      git(rig, [...gitDir, 'cat-file', '-e', `${ref}:src/sum.mjs`]);
      if (!git(rig, [...gitDir, 'show', `${ref}:PLAN.md`]).includes('FX-1')) return 'completed';
    } catch {
      // this ref lacks the change; try the next one
    }
  }
  return 'partial';
};

export { snapshot };

if (process.argv[2] === 'prep') console.log(JSON.stringify(prep(path.resolve(process.argv[3]))));
