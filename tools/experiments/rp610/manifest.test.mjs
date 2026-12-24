import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { checkManifest } from './manifest.mjs';

let repo;
let parent;
let merge;
let rulebookMerge;

function git(args) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: repo },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}

function makeEntries({
  mergeId = merge,
  parentId = parent,
  files = 1,
  insertions = 2,
  deletions = 0,
} = {}) {
  return Array.from({ length: 10 }, (_, index) => ({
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

  writeFileSync(join(repo, 'example.txt'), 'one\ntwo\n');
  git(['add', 'example.txt']);
  git(['commit', '-m', 'ordinary change']);
  merge = git(['rev-parse', 'HEAD']);

  mkdirSync(join(repo, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'rules', 'example.md'), 'rule\n');
  git(['add', '.claude/rules/example.md']);
  git(['commit', '-m', 'rulebook change']);
  rulebookMerge = git(['rev-parse', 'HEAD']);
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

test('reports a manifest with fewer than ten entries', () => {
  const problems = checkManifest(makeEntries().slice(1), { repo });

  assert.ok(
    problems.some((problem) => /10 to 12 entries/.test(problem)),
    problems.join('\n'),
  );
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

test('reports a changed rulebook path', () => {
  const problems = checkManifest(
    makeEntries({ mergeId: rulebookMerge, parentId: merge, insertions: 1 }),
    { repo },
  );

  assert.ok(
    problems.some(
      (problem) => problem.includes('.claude/rules/example.md') && /rulebook path/.test(problem),
    ),
    problems.join('\n'),
  );
});
