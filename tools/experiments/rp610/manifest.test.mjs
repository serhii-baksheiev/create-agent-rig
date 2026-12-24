import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { withoutGitLocation } from '../../../.claude/scripts/git-env.mjs';
import { checkManifest } from './manifest.mjs';

let repo;
let parent;
let merge;
let rulebookMerge;
let rigMerge;

function git(args, dir = repo) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: withoutGitLocation({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir }),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}

// Defaults are the hand-computed numstat truth for parent..merge below (base.txt
// 1+1, example.txt 2+0: 2 files, 3 insertions, 1 deletion) — not derived from
// running checkManifest itself.
function makeEntries({
  mergeId = merge,
  parentId = parent,
  files = 2,
  insertions = 3,
  deletions = 1,
  count = 10,
} = {}) {
  return Array.from({ length: count }, (_, index) => ({
    pr: 6100 + index,
    merge: mergeId,
    parent: parentId,
    files,
    insertions,
    deletions,
  }));
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'rp610-manifest-'));
  git(['init', '--initial-branch=main']);
  git(['config', 'user.name', 'RP-610 Test']);
  git(['config', 'user.email', 'rp610@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);

  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(['add', 'base.txt']);
  git(['commit', '-m', 'base']);
  parent = git(['rev-parse', 'HEAD']);

  // The ordinary change carries both an insertion and a deletion (base.txt
  // rewritten) plus a pure addition (example.txt), so a swapped or zeroed
  // insertions/deletions count is caught rather than hidden by a diff that
  // only ever adds.
  writeFileSync(join(repo, 'base.txt'), 'updated\n');
  writeFileSync(join(repo, 'example.txt'), 'one\ntwo\n');
  git(['add', 'base.txt', 'example.txt']);
  git(['commit', '-m', 'ordinary change']);
  merge = git(['rev-parse', 'HEAD']);

  mkdirSync(join(repo, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'rules', 'example.md'), 'rule\n');
  git(['add', '.claude/rules/example.md']);
  git(['commit', '-m', 'rulebook change']);
  rulebookMerge = git(['rev-parse', 'HEAD']);

  // A commit mixing an ordinary file with a .rig/ one, to prove the .rig/
  // path is excluded from the size rather than merely under-counted.
  mkdirSync(join(repo, '.rig', 'claims'), { recursive: true });
  writeFileSync(join(repo, 'sized.txt'), 'alpha\nbeta\n');
  writeFileSync(join(repo, '.rig', 'claims', 'example.json'), '{}\n');
  git(['add', 'sized.txt', '.rig/claims/example.json']);
  git(['commit', '-m', 'size test']);
  rigMerge = git(['rev-parse', 'HEAD']);
});

after(() => {
  rmSync(repo, { recursive: true, force: true });
});

test('accepts a valid manifest', () => {
  assert.deepEqual(checkManifest(makeEntries(), { repo }), []);
});

test('reports a wrong parent', () => {
  const problems = checkManifest(makeEntries({ parentId: '0'.repeat(40) }), { repo });

  assert.ok(
    problems.some((problem) => /parent/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a wrong parent naming both the real and the stated id', () => {
  // rulebookMerge is a real commit of this repository, and it is not
  // merge^1 (parent is) — so this exercises the mismatch branch with an id
  // that would otherwise resolve fine, rather than with all-zeros.
  const problems = checkManifest(makeEntries({ parentId: rulebookMerge }), { repo });

  assert.ok(
    problems.some((problem) => problem.includes(parent) && problem.includes(rulebookMerge)),
    problems.join('\n'),
  );
});

test('reports a manifest with fewer than ten entries', () => {
  const problems = checkManifest(makeEntries().slice(1), { repo });

  assert.ok(
    problems.some((problem) => /10 to 12 entries/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a manifest with more than twelve entries, exactly once, without running any per-entry check', () => {
  // 13 otherwise-valid entries, against a repo path that does not exist: if
  // a per-entry check ran after the count problem, it would need git and
  // would add its own failure for every entry.
  const problems = checkManifest(makeEntries({ count: 13 }), {
    repo: join(repo, 'not-a-repository'),
  });

  assert.deepEqual(problems, ['manifest must contain 10 to 12 entries; found 13']);
});

test('reports a repeated pr', () => {
  const entries = makeEntries();
  entries[1].pr = entries[0].pr;
  const problems = checkManifest(entries, { repo });

  assert.ok(
    problems.some((problem) => /repeated pr 6100/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a short id without passing it to git', () => {
  const entries = makeEntries().map((entry) => ({ ...entry, merge: entry.merge.slice(0, 8) }));
  const problems = checkManifest(entries, { repo: join(repo, 'not-a-repository') });

  assert.equal(problems.length, 10);
  assert.ok(
    problems.every((problem) => /merge.*40 lowercase hex characters/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a merge id carried in an array, without passing it to git', () => {
  const entries = makeEntries().map((entry) => ({ ...entry, merge: [entry.merge] }));
  const problems = checkManifest(entries, { repo: join(repo, 'not-a-repository') });

  assert.equal(problems.length, 10);
  assert.ok(
    problems.every((problem) => /merge must be 40 lowercase hex characters/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a parent id carried in an array, without passing it to git', () => {
  const entries = makeEntries().map((entry) => ({ ...entry, parent: [entry.parent] }));
  const problems = checkManifest(entries, { repo: join(repo, 'not-a-repository') });

  assert.equal(problems.length, 10);
  assert.ok(
    problems.every((problem) => /parent must be 40 lowercase hex characters/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a wrong files count, naming the field, the stated value and git\u2019s value', () => {
  const problems = checkManifest(makeEntries({ files: 5 }), { repo });

  assert.equal(problems.length, 10);
  assert.ok(
    problems.every((problem) => /files is 5, git reports 2/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a wrong insertions count, naming the field, the stated value and git\u2019s value', () => {
  const problems = checkManifest(makeEntries({ insertions: 10 }), { repo });

  assert.equal(problems.length, 10);
  assert.ok(
    problems.every((problem) => /insertions is 10, git reports 3/.test(problem)),
    problems.join('\n'),
  );
});

test('reports a wrong deletions count, naming the field, the stated value and git\u2019s value', () => {
  const problems = checkManifest(makeEntries({ deletions: 9 }), { repo });

  assert.equal(problems.length, 10);
  assert.ok(
    problems.every((problem) => /deletions is 9, git reports 1/.test(problem)),
    problems.join('\n'),
  );
});

test('excludes a path under .rig/ from the size, counting only the ordinary file', () => {
  // rulebookMerge -> rigMerge touches sized.txt (2 insertions) and
  // .rig/claims/example.json (1 insertion); only sized.txt should count.
  const problems = checkManifest(
    makeEntries({
      mergeId: rigMerge,
      parentId: rulebookMerge,
      files: 1,
      insertions: 2,
      deletions: 0,
    }),
    { repo },
  );

  assert.deepEqual(problems, []);
});

test('reports a changed rulebook path', () => {
  const problems = checkManifest(
    makeEntries({
      mergeId: rulebookMerge,
      parentId: merge,
      files: 1,
      insertions: 1,
      deletions: 0,
    }),
    { repo },
  );

  assert.ok(
    problems.some(
      (problem) => problem.includes('.claude/rules/example.md') && /rulebook path/.test(problem),
    ),
    problems.join('\n'),
  );
});

test('checkManifest still reads the repo it was given when GIT_DIR points elsewhere', () => {
  const elsewhere = mkdtempSync(join(tmpdir(), 'rp610-elsewhere-'));
  git(['init', '--initial-branch=main'], elsewhere);
  const previousGitDir = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(elsewhere, '.git');
    assert.deepEqual(checkManifest(makeEntries(), { repo }), []);
  } finally {
    if (previousGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGitDir;
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
