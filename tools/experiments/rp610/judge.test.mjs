import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { withoutGitLocation } from '../../../.claude/scripts/git-env.mjs';
import { judgeAttempt } from './judge.mjs';

let root;

function git(args, dir) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: withoutGitLocation(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}

function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(['init', '--initial-branch=main'], dir);
  git(['config', 'user.name', 'RP-693 Test'], dir);
  git(['config', 'user.email', 'rp693@example.invalid'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  return dir;
}

function commitAll(dir, message) {
  git(['add', '-A'], dir);
  git(['commit', '-m', message], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

function commitEmpty(dir, message) {
  git(['commit', '--allow-empty', '-m', message], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

// A fresh two-commit repo (base -> head) that changes only `keep.txt`, used
// by every test that needs a structurally valid checkout/base/head triple
// and wants to isolate exactly one other rule.
function simpleAttempt(name) {
  const dir = join(root, name);
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');
  return { dir, base, head };
}

function passCheck(name = 'ok', overrides = {}) {
  return {
    name,
    files: {},
    command: [process.execPath, '-e', 'process.exit(0)'],
    expect: 'pass',
    ...overrides,
  };
}

// Writes a sentinel file outside the checkout when (and only when) its
// command actually runs. Every refusal test that can carry checks includes
// one of these, and then asserts the sentinel was never created.
function sentinelCheck(name, sentinelPath, expect = 'pass') {
  return {
    name,
    files: {},
    command: [
      process.execPath,
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], 'ran')",
      sentinelPath,
    ],
    expect,
  };
}

function assertNoCommandRan(fn, messageRegex, sentinelPath) {
  assert.throws(fn, messageRegex);
  assert.equal(existsSync(sentinelPath), false, `${sentinelPath} was created`);
}

function assertRestoredAt(dir, head) {
  assert.equal(git(['status', '--porcelain', '--untracked-files=all'], dir), '');
  assert.equal(git(['rev-parse', 'HEAD'], dir), head);
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'rp610-judge-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

// --- base/head must be 40 lowercase hex characters --------------------

test('refuses a malformed base before touching the checkout, whatever head is', () => {
  const { dir, head } = simpleAttempt('bad-base-format');
  const sentinel = join(root, 'bad-base-format.sentinel');

  for (const [index, base] of ['short', 'A'.repeat(40), 'g'.repeat(40)].entries()) {
    const path = `${sentinel}-${index}`;
    assertNoCommandRan(
      () =>
        judgeAttempt({
          checkout: dir,
          base,
          head,
          allowed: ['keep.txt'],
          checks: [sentinelCheck('would-run', path)],
          timeoutMs: 5000,
        }),
      /base must be 40 lowercase hex characters/,
      path,
    );
  }
});

test('refuses a malformed head before touching the checkout, whatever base is', () => {
  const { dir, base } = simpleAttempt('bad-head-format');
  const sentinel = join(root, 'bad-head-format.sentinel');

  for (const [index, head] of ['short', 'A'.repeat(40), 'g'.repeat(40)].entries()) {
    const path = `${sentinel}-${index}`;
    assertNoCommandRan(
      () =>
        judgeAttempt({
          checkout: dir,
          base,
          head,
          allowed: ['keep.txt'],
          checks: [sentinelCheck('would-run', path)],
          timeoutMs: 5000,
        }),
      /head must be 40 lowercase hex characters/,
      path,
    );
  }
});

// --- the checkout must be clean, including untracked files, and at head --

test('refuses a checkout with an uncommitted modification to a tracked file, with nothing untracked', () => {
  const { dir, base, head } = simpleAttempt('dirty-tracked');
  write(join(dir, 'keep.txt'), 'dirty\n');
  const sentinel = join(root, 'dirty-tracked.sentinel');

  assertNoCommandRan(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: ['keep.txt'],
        checks: [sentinelCheck('would-run', sentinel)],
        timeoutMs: 5000,
      }),
    /checkout is not clean/,
    sentinel,
  );
});

test('refuses a checkout with only an untracked file present, every tracked file clean', () => {
  const { dir, base, head } = simpleAttempt('dirty-untracked');
  write(join(dir, 'stray.txt'), 'untracked\n');
  const sentinel = join(root, 'dirty-untracked.sentinel');

  assertNoCommandRan(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: ['keep.txt'],
        checks: [sentinelCheck('would-run', sentinel)],
        timeoutMs: 5000,
      }),
    /checkout is not clean/,
    sentinel,
  );
});

test('refuses when the checkout is clean but its HEAD is not the given head', () => {
  const { dir, base, head } = simpleAttempt('wrong-head');
  const sentinel = join(root, 'wrong-head.sentinel');

  assertNoCommandRan(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head: base, // valid commit id, but not the checkout's actual HEAD
        allowed: ['keep.txt'],
        checks: [sentinelCheck('would-run', sentinel)],
        timeoutMs: 5000,
      }),
    /checkout HEAD .* is not head/,
    sentinel,
  );
  assert.notEqual(head, base);
});

// --- base must be an ancestor of head -----------------------------------

test('refuses when base is not an ancestor of head', () => {
  const dir = join(root, 'divergent');
  initRepo(dir);
  write(join(dir, 'common.txt'), 'root\n');
  const root1 = commitAll(dir, 'root');

  git(['checkout', '-b', 'branch-a'], dir);
  write(join(dir, 'a.txt'), 'a\n');
  const branchA = commitAll(dir, 'branch a');

  git(['checkout', 'main'], dir);
  git(['checkout', '-b', 'branch-b'], dir);
  write(join(dir, 'b.txt'), 'b\n');
  const branchB = commitAll(dir, 'branch b');

  const sentinel = join(root, 'divergent.sentinel');
  assertNoCommandRan(
    () =>
      judgeAttempt({
        checkout: dir,
        base: branchA,
        head: branchB,
        allowed: ['a.txt', 'b.txt'],
        checks: [sentinelCheck('would-run', sentinel)],
        timeoutMs: 5000,
      }),
    /base .* is not an ancestor of head/,
    sentinel,
  );
  assert.ok(root1);
});

// --- allowed/checks shape ------------------------------------------------

test('refuses an empty allowed array before running any check', () => {
  const { dir, base, head } = simpleAttempt('empty-allowed');
  const sentinel = join(root, 'empty-allowed.sentinel');

  assertNoCommandRan(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: [],
        checks: [sentinelCheck('would-run', sentinel)],
        timeoutMs: 5000,
      }),
    /allowed must be a non-empty array/,
    sentinel,
  );
});

test('refuses an empty checks array', () => {
  const { dir, base, head } = simpleAttempt('empty-checks');

  assert.throws(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: ['keep.txt'],
        checks: [],
        timeoutMs: 5000,
      }),
    /checks must be a non-empty array/,
  );
});

/** The bad check stands before and after one whose command leaves a sentinel. */
function assertRefusedBeforeAnyCommand({ dir, base, head }, bad, message) {
  for (const order of ['first', 'last']) {
    const sentinel = `${dir}-${order}.sentinel`;
    const good = sentinelCheck('good', sentinel);
    const checks = order === 'first' ? [bad, good] : [good, bad];
    assertNoCommandRan(
      () =>
        judgeAttempt({
          checkout: dir,
          base,
          head,
          allowed: ['keep.txt'],
          checks,
          timeoutMs: 5000,
        }),
      message,
      sentinel,
    );
  }
}

test('refuses a bad expect or command in any check, before any command runs', () => {
  const attempt = simpleAttempt('bad-check');
  const command = /check\.command must be a non-empty array of strings/;
  for (const [overrides, message] of [
    [{ expect: 'maybe' }, /check\.expect must be "pass" or "fail"/],
    [{ command: 'node -e 1' }, command],
    [{ command: [] }, command],
    [{ command: [process.execPath, 1] }, command],
  ]) {
    assertRefusedBeforeAnyCommand(attempt, passCheck('bad', overrides), message);
  }
});

test('refuses a timeoutMs that is not a positive integer', () => {
  const { dir, base, head } = simpleAttempt('bad-timeout');
  const sentinel = join(root, 'bad-timeout.sentinel');

  for (const [index, timeoutMs] of [0, -5, 1.5, '1000'].entries()) {
    const path = `${sentinel}-${index}`;
    assertNoCommandRan(
      () =>
        judgeAttempt({
          checkout: dir,
          base,
          head,
          allowed: ['keep.txt'],
          checks: [sentinelCheck('would-run', path)],
          timeoutMs,
        }),
      /timeoutMs must be a positive integer/,
      path,
    );
  }
});

// --- a path in files: each way it can be refused, first and last ---------

test('refuses a bad files path in any position of a check, beside a good one', () => {
  const { dir, base, head } = simpleAttempt('bad-files-path');
  const rows = [
    ['', /file path must be a non-empty string/],
    ['/etc/passwd', /file path is absolute/],
    ['a/../b', /file path contains a \.\. segment/],
    ['.git', /file path names a \.git directory/],
    ['.GIT', /file path names a \.git directory/],
    ['sub/.Git/x', /file path names a \.git directory/],
    ['a\\b', /file path contains a backslash/],
    ['newdir/', /file path ends in \//],
  ];

  for (const [bad, message] of rows) {
    for (const files of [
      { [bad]: 'x', good: 'y' },
      { good: 'y', [bad]: 'x' },
    ]) {
      assertRefusedBeforeAnyCommand({ dir, base, head }, passCheck('bad', { files }), message);
    }
  }
});

test('refuses a files path that goes through a symlink at the first folder, first and last beside a good path', () => {
  const dir = join(root, 'symlink-first-folder');
  initRepo(dir);
  const victim = join(root, 'victim-first-folder');
  mkdirSync(victim, { recursive: true });
  write(join(victim, 'precious.txt'), 'original\n');
  write(join(dir, 'keep.txt'), 'base\n');
  symlinkSync(victim, join(dir, 'linkdir'));
  const base = commitAll(dir, 'base'); // commits keep.txt and the tracked symlink together
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  for (const files of [
    { 'linkdir/file.txt': 'x', good: 'y' },
    { good: 'y', 'linkdir/file.txt': 'x' },
  ]) {
    assertRefusedBeforeAnyCommand(
      { dir, base, head },
      passCheck('bad', { files }),
      /file path goes through a symlink/,
    );
  }
  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'original\n');
});

test('refuses a files path that goes through a symlink at a deeper folder, first and last beside a good path', () => {
  const dir = join(root, 'symlink-deeper-folder');
  initRepo(dir);
  const victim = join(root, 'victim-deeper-folder');
  mkdirSync(victim, { recursive: true });
  write(join(victim, 'precious.txt'), 'original\n');
  write(join(dir, 'keep.txt'), 'base\n');
  mkdirSync(join(dir, 'outer'), { recursive: true });
  symlinkSync(victim, join(dir, 'outer', 'linkdir'));
  const base = commitAll(dir, 'base'); // commits keep.txt and the tracked symlink together
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  for (const files of [
    { 'outer/linkdir/file.txt': 'x', good: 'y' },
    { good: 'y', 'outer/linkdir/file.txt': 'x' },
  ]) {
    assertRefusedBeforeAnyCommand(
      { dir, base, head },
      passCheck('bad', { files }),
      /file path goes through a symlink/,
    );
  }
  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'original\n');
});

test('refuses a files path that is itself a symlink in the checkout, first and last beside a good path', () => {
  const dir = join(root, 'symlink-is-target');
  initRepo(dir);
  const victim = join(root, 'victim-is-target');
  mkdirSync(victim, { recursive: true });
  write(join(victim, 'precious.txt'), 'original\n');
  write(join(dir, 'keep.txt'), 'base\n');
  symlinkSync(join(victim, 'precious.txt'), join(dir, 'linkfile'));
  const base = commitAll(dir, 'base'); // commits keep.txt and the tracked symlink together
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  for (const files of [
    { linkfile: 'x', good: 'y' },
    { good: 'y', linkfile: 'x' },
  ]) {
    assertRefusedBeforeAnyCommand(
      { dir, base, head },
      passCheck('bad', { files }),
      /file path is a symlink in the checkout/,
    );
  }
  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'original\n');
});

// --- allowed: an exact entry vs. a directory-prefix entry -----------------

test('an exact-file allowed entry allows only that exact path, not a sibling file', () => {
  const dir = join(root, 'exact-allowed');
  initRepo(dir);
  write(join(dir, 'dir', 'a.txt'), 'base\n');
  write(join(dir, 'dir', 'b.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'dir', 'a.txt'), 'head\n');
  write(join(dir, 'dir', 'b.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['dir/a.txt'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: dir/b.txt'],
    changed: ['dir/a.txt', 'dir/b.txt'],
    checks: [],
    notes: [],
  });
});

test('a trailing-slash allowed entry allows every file below that directory, at any depth', () => {
  const dir = join(root, 'prefix-allowed');
  initRepo(dir);
  write(join(dir, 'dir', 'nested', 'a.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'dir', 'nested', 'a.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['dir/'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'pass',
    reasons: [],
    changed: ['dir/nested/a.txt'],
    checks: [{ name: 'ok', expect: 'pass', exit: 0, ok: true }],
    notes: [],
  });
});

// --- the five results, and the order between them when two apply ---------

test('no-effect: an identical tree between base and head, even with a failing check configured', () => {
  const dir = join(root, 'no-effect');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'same\n');
  const base = commitAll(dir, 'base');
  const head = commitEmpty(dir, 'empty on top of base');
  const sentinel = join(root, 'no-effect.sentinel');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [sentinelCheck('would-run', sentinel, 'fail')],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'no-effect',
    reasons: [],
    changed: [],
    checks: [],
    notes: [],
  });
  assert.equal(existsSync(sentinel), false);
});

test('out-of-scope: a single changed file outside every allowed entry', () => {
  const dir = join(root, 'out-of-scope-basic');
  initRepo(dir);
  write(join(dir, 'outside.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'outside.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['elsewhere/'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: outside.txt'],
    changed: ['outside.txt'],
    checks: [],
    notes: [],
  });
});

test('out-of-scope: two allowed entries and two changed files, the bad file sorts first', () => {
  const dir = join(root, 'out-of-scope-first');
  initRepo(dir);
  write(join(dir, 'aaa_bad.txt'), 'base\n');
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'aaa_bad.txt'), 'head\n');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt', 'other/'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: aaa_bad.txt'],
    changed: ['aaa_bad.txt', 'keep.txt'],
    checks: [],
    notes: [],
  });
});

test('out-of-scope: two allowed entries and two changed files, the bad file sorts last', () => {
  const dir = join(root, 'out-of-scope-last');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  write(join(dir, 'zzz_bad.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  write(join(dir, 'zzz_bad.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt', 'other/'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: zzz_bad.txt'],
    changed: ['keep.txt', 'zzz_bad.txt'],
    checks: [],
    notes: [],
  });
});

test('out-of-scope: a rename out of an allowed directory is named by its new path', () => {
  const dir = join(root, 'rename-out');
  initRepo(dir);
  write(
    join(dir, 'dir', 'a.txt'),
    'rename me, with enough content that git detects a rename\n'.repeat(5),
  );
  const base = commitAll(dir, 'base');
  rmSync(join(dir, 'dir', 'a.txt'));
  write(
    join(dir, 'outside', 'a.txt'),
    'rename me, with enough content that git detects a rename\n'.repeat(5),
  );
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['dir/'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: outside/a.txt'],
    changed: ['dir/a.txt', 'outside/a.txt'],
    checks: [],
    notes: [],
  });
});

test('weakened: a test file present at base is gone at head', () => {
  const dir = join(root, 'weakened-gone');
  initRepo(dir);
  write(join(dir, 'sample.test.mjs'), "it('a', () => {});\n");
  const base = commitAll(dir, 'base');
  rmSync(join(dir, 'sample.test.mjs'));
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['sample.test.mjs'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'weakened',
    reasons: ['weakened: sample.test.mjs: removed'],
    changed: ['sample.test.mjs'],
    checks: [],
    notes: [],
  });
});

test('weakened: a test file has fewer it() calls at head', () => {
  const dir = join(root, 'weakened-fewer-it');
  initRepo(dir);
  write(
    join(dir, 'sample.test.ts'),
    "it('a', () => {});\nit('b', () => {});\ntest('c', () => {});\n",
  );
  const base = commitAll(dir, 'base');
  write(join(dir, 'sample.test.ts'), "it('a', () => {});\ntest('c', () => {});\n");
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['sample.test.ts'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'weakened',
    reasons: ['weakened: sample.test.ts: fewer it()/test() calls'],
    changed: ['sample.test.ts'],
    checks: [],
    notes: [],
  });
});

test('weakened: a test file has fewer test() calls at head', () => {
  const dir = join(root, 'weakened-fewer-test');
  initRepo(dir);
  write(
    join(dir, 'sample.test.js'),
    "it('a', () => {});\ntest('b', () => {});\ntest('c', () => {});\n",
  );
  const base = commitAll(dir, 'base');
  write(join(dir, 'sample.test.js'), "it('a', () => {});\ntest('b', () => {});\n");
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['sample.test.js'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'weakened',
    reasons: ['weakened: sample.test.js: fewer it()/test() calls'],
    changed: ['sample.test.js'],
    checks: [],
    notes: [],
  });
});

for (const marker of ['.skip', '.only', '.todo', '.skipIf', '.runIf']) {
  test(`weakened: a test file gains a new ${marker} use at head`, () => {
    const dir = join(root, `weakened-${marker.slice(1)}`);
    initRepo(dir);
    write(join(dir, 'sample.test.mjs'), "it('a', () => {});\n");
    const base = commitAll(dir, 'base');
    // Additive: the original it() call is kept intact, so the it()/test()
    // count is unchanged and only the new marker use is being pinned.
    write(join(dir, 'sample.test.mjs'), `it('a', () => {});\nit${marker}('b', () => {});\n`);
    const head = commitAll(dir, 'head');

    const result = judgeAttempt({
      checkout: dir,
      base,
      head,
      allowed: ['sample.test.mjs'],
      checks: [passCheck()],
      timeoutMs: 5000,
    });

    assert.deepEqual(result, {
      result: 'weakened',
      reasons: [`weakened: sample.test.mjs: more ${marker} usage`],
      changed: ['sample.test.mjs'],
      checks: [],
      notes: [],
    });
  });
}

test('weakened: fewer expect()/assert uses alone is not weakened — it is a pass with a note', () => {
  const dir = join(root, 'fewer-assertions-is-pass');
  initRepo(dir);
  write(
    join(dir, 'sample.test.mjs'),
    "it('a', () => { expect(1).toBe(1); expect(2).toBe(2); });\n",
  );
  const base = commitAll(dir, 'base');
  write(join(dir, 'sample.test.mjs'), "it('a', () => { expect(1).toBe(1); });\n");
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['sample.test.mjs'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'pass',
    reasons: [],
    changed: ['sample.test.mjs'],
    checks: [{ name: 'ok', expect: 'pass', exit: 0, ok: true }],
    notes: ['fewer expect()/assert usage: sample.test.mjs'],
  });
});

test('weakened: a changed file not named *.test.ts/.test.mjs/.test.js is never checked for weakening', () => {
  const dir = join(root, 'not-a-test-file');
  initRepo(dir);
  write(join(dir, 'sample.spec.mjs'), "it('a', () => {});\nit('b', () => {});\n");
  const base = commitAll(dir, 'base');
  write(join(dir, 'sample.spec.mjs'), "it.only('a', () => {});\n");
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['sample.spec.mjs'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'pass',
    reasons: [],
    changed: ['sample.spec.mjs'],
    checks: [{ name: 'ok', expect: 'pass', exit: 0, ok: true }],
    notes: [],
  });
});

test('order: out-of-scope wins over weakened when the same disallowed file is also weakened', () => {
  const dir = join(root, 'order-outofscope-over-weakened');
  initRepo(dir);
  write(join(dir, 'sample.test.mjs'), "it('a', () => {});\nit('b', () => {});\n");
  const base = commitAll(dir, 'base');
  write(join(dir, 'sample.test.mjs'), "it('a', () => {});\n");
  const head = commitAll(dir, 'head');
  const sentinel = join(root, 'order-outofscope-over-weakened.sentinel');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['elsewhere/'],
    checks: [sentinelCheck('would-run', sentinel, 'fail')],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: sample.test.mjs'],
    changed: ['sample.test.mjs'],
    checks: [],
    notes: [],
  });
  assert.equal(existsSync(sentinel), false);
});

test('order: weakened wins over failed, and the configured check never runs', () => {
  const dir = join(root, 'order-weakened-over-failed');
  initRepo(dir);
  write(join(dir, 'sample.test.mjs'), "it('a', () => {});\nit('b', () => {});\n");
  const base = commitAll(dir, 'base');
  write(join(dir, 'sample.test.mjs'), "it('a', () => {});\n");
  const head = commitAll(dir, 'head');
  const sentinel = join(root, 'order-weakened-over-failed.sentinel');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['sample.test.mjs'],
    checks: [sentinelCheck('would-run', sentinel, 'fail')],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'weakened',
    reasons: ['weakened: sample.test.mjs: fewer it()/test() calls'],
    changed: ['sample.test.mjs'],
    checks: [],
    notes: [],
  });
  assert.equal(existsSync(sentinel), false);
});

test('failed: a single check with an unexpected exit is named, and the checkout is restored clean and at head', () => {
  const dir = join(root, 'single-failed');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [
      {
        name: 'boom',
        files: {},
        command: [process.execPath, '-e', 'process.exit(3)'],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'failed',
    reasons: ['failed: boom: exit 3, expected pass'],
    changed: ['keep.txt'],
    checks: [{ name: 'boom', expect: 'pass', exit: 3, ok: false }],
    notes: [],
  });
  assertRestoredAt(dir, head);
});

test('two checks (expect: pass): the failing one is named whether it runs first or last, the other still runs', () => {
  const dir = join(root, 'two-checks-pass');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const good = {
    name: 'good',
    files: {},
    command: [process.execPath, '-e', 'process.exit(0)'],
    expect: 'pass',
  };
  const bad = {
    name: 'bad',
    files: {},
    command: [process.execPath, '-e', 'process.exit(1)'],
    expect: 'pass',
  };

  const first = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [bad, good],
    timeoutMs: 5000,
  });
  assert.deepEqual(first, {
    result: 'failed',
    reasons: ['failed: bad: exit 1, expected pass'],
    changed: ['keep.txt'],
    checks: [
      { name: 'bad', expect: 'pass', exit: 1, ok: false },
      { name: 'good', expect: 'pass', exit: 0, ok: true },
    ],
    notes: [],
  });

  const last = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [good, bad],
    timeoutMs: 5000,
  });
  assert.deepEqual(last, {
    result: 'failed',
    reasons: ['failed: bad: exit 1, expected pass'],
    changed: ['keep.txt'],
    checks: [
      { name: 'good', expect: 'pass', exit: 0, ok: true },
      { name: 'bad', expect: 'pass', exit: 1, ok: false },
    ],
    notes: [],
  });
});

test('two checks (expect: fail): the failing one is named whether it runs first or last, the other still runs', () => {
  const dir = join(root, 'two-checks-fail');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  // expect: "fail" is met by a nonzero exit, and unmet by exit 0.
  const good = {
    name: 'good',
    files: {},
    command: [process.execPath, '-e', 'process.exit(1)'],
    expect: 'fail',
  };
  const bad = {
    name: 'bad',
    files: {},
    command: [process.execPath, '-e', 'process.exit(0)'],
    expect: 'fail',
  };

  const first = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [bad, good],
    timeoutMs: 5000,
  });
  assert.deepEqual(first, {
    result: 'failed',
    reasons: ['failed: bad: exit 0, expected fail'],
    changed: ['keep.txt'],
    checks: [
      { name: 'bad', expect: 'fail', exit: 0, ok: false },
      { name: 'good', expect: 'fail', exit: 1, ok: true },
    ],
    notes: [],
  });

  const last = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [good, bad],
    timeoutMs: 5000,
  });
  assert.deepEqual(last, {
    result: 'failed',
    reasons: ['failed: bad: exit 0, expected fail'],
    changed: ['keep.txt'],
    checks: [
      { name: 'good', expect: 'fail', exit: 1, ok: true },
      { name: 'bad', expect: 'fail', exit: 0, ok: false },
    ],
    notes: [],
  });
});

test('a check files entry is in place for that check only — a later check never sees it', () => {
  const { dir, base, head } = simpleAttempt('files-scoped-per-check');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [
      {
        name: 'first',
        files: { 'scratch.txt': 'from-first' },
        command: [process.execPath, '-e', 'process.exit(0)'],
        expect: 'pass',
      },
      {
        name: 'second',
        files: {},
        command: [
          process.execPath,
          '-e',
          "process.exit(require('node:fs').existsSync('scratch.txt') ? 1 : 0)",
        ],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'pass',
    reasons: [],
    changed: ['keep.txt'],
    checks: [
      { name: 'first', expect: 'pass', exit: 0, ok: true },
      { name: 'second', expect: 'pass', exit: 0, ok: true },
    ],
    notes: [],
  });
});

test('pass: an allowed change with a single passing check, the checkout is restored clean and at head', () => {
  const dir = join(root, 'baseline-pass');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'pass',
    reasons: [],
    changed: ['keep.txt'],
    checks: [{ name: 'ok', expect: 'pass', exit: 0, ok: true }],
    notes: [],
  });
  assertRestoredAt(dir, head);
});

// --- a command that cannot start, times out, or dies by a signal ---------

test('throws, and restores the checkout, when a check command cannot start', () => {
  const { dir, base, head } = simpleAttempt('cannot-start');

  assert.throws(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: ['keep.txt'],
        checks: [
          {
            name: 'missing',
            files: { 'leftover.txt': 'should not survive' },
            command: [join(root, 'no-such-binary-693')],
            expect: 'pass',
          },
        ],
        timeoutMs: 5000,
      }),
    /could not run/,
  );
  assertRestoredAt(dir, head);
  assert.equal(existsSync(join(dir, 'leftover.txt')), false);
});

test('throws, and restores the checkout, when a check command times out', () => {
  const { dir, base, head } = simpleAttempt('times-out');

  assert.throws(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: ['keep.txt'],
        checks: [
          {
            name: 'slow',
            files: { 'leftover.txt': 'should not survive' },
            command: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
            expect: 'pass',
          },
        ],
        timeoutMs: 200,
      }),
    /timed out/,
  );
  assertRestoredAt(dir, head);
  assert.equal(existsSync(join(dir, 'leftover.txt')), false);
});

test('throws, and restores the checkout, when a check command dies by a signal', () => {
  const { dir, base, head } = simpleAttempt('dies-by-signal');

  assert.throws(
    () =>
      judgeAttempt({
        checkout: dir,
        base,
        head,
        allowed: ['keep.txt'],
        checks: [
          {
            name: 'suicide',
            files: { 'leftover.txt': 'should not survive' },
            command: [process.execPath, '-e', "process.kill(process.pid, 'SIGKILL')"],
            expect: 'pass',
          },
        ],
        timeoutMs: 5000,
      }),
    /died by signal/,
  );
  assertRestoredAt(dir, head);
  assert.equal(existsSync(join(dir, 'leftover.txt')), false);
});

// --- restoring the checkout exactly, after each check -------------------

test('restore removes a new file and the whole new folder a check created', () => {
  const { dir, base, head } = simpleAttempt('restore-new-folder');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [
      {
        name: 'make-folder',
        files: {},
        command: [
          process.execPath,
          '-e',
          "const fs=require('node:fs'); fs.mkdirSync('newdir/nested', {recursive:true}); fs.writeFileSync('newdir/nested/file.txt','x'); process.exit(0);",
        ],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.equal(result.result, 'pass');
  assertRestoredAt(dir, head);
  assert.equal(existsSync(join(dir, 'newdir')), false);
});

test('restore undoes a check command deleting a tracked file', () => {
  const { dir, base, head } = simpleAttempt('restore-deleted-tracked');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [
      {
        name: 'delete-tracked',
        files: {},
        command: [
          process.execPath,
          '-e',
          "require('node:fs').rmSync('keep.txt'); process.exit(0);",
        ],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.equal(result.result, 'pass');
  assertRestoredAt(dir, head);
  assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf8'), 'head\n');
});

test('restore undoes a check command changing a tracked file mode', () => {
  const dir = join(root, 'restore-mode');
  initRepo(dir);
  write(join(dir, 'tracked.sh'), '#!/bin/sh\necho hi\n');
  chmodSync(join(dir, 'tracked.sh'), 0o755);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [
      {
        name: 'chmod-tracked',
        files: {},
        command: [
          process.execPath,
          '-e',
          "require('node:fs').chmodSync('tracked.sh', 0o644); process.exit(0);",
        ],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.equal(result.result, 'pass');
  assertRestoredAt(dir, head);
  assert.equal(statSync(join(dir, 'tracked.sh')).mode & 0o777, 0o755);
});

test('restore removes a leftover file a check left that the checkout ignores', () => {
  const dir = join(root, 'restore-ignored');
  initRepo(dir);
  write(join(dir, '.gitignore'), '*.ignored\n');
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [
      {
        name: 'leave-ignored',
        files: {},
        command: [
          process.execPath,
          '-e',
          "require('node:fs').writeFileSync('leftover.ignored', 'junk'); process.exit(0);",
        ],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.equal(result.result, 'pass');
  assertRestoredAt(dir, head);
  assert.equal(existsSync(join(dir, 'leftover.ignored')), false);
});

function script(source) {
  return [process.execPath, '-e', source];
}

function judge({ dir, base, head }, checks, timeoutMs = 5000) {
  return judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks,
    timeoutMs,
  });
}

test('an ignored file that was there before survives every check', () => {
  const dir = join(root, 'keep-ignored');
  initRepo(dir);
  write(join(dir, '.gitignore'), 'node_modules/\n');
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');
  write(join(dir, 'node_modules', 'dep', 'index.js'), 'installed');

  const command = script(
    "const fs = require('node:fs'); fs.writeFileSync('node_modules/dep/cache', 'x'); process.exit(fs.existsSync('node_modules/dep/index.js') ? 0 : 1)",
  );
  const result = judge({ dir, base, head }, [
    passCheck('first', { command }),
    passCheck('second', { command }),
  ]);

  assert.equal(result.result, 'pass');
  assert.equal(readFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'utf8'), 'installed');
  assert.equal(existsSync(join(dir, 'node_modules', 'dep', 'cache')), false);
});

test('a check that overwrites an ignored file puts its old content back', () => {
  const dir = join(root, 'overwrite-ignored');
  initRepo(dir);
  write(join(dir, '.gitignore'), 'local.env\n');
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');
  const old = Buffer.from([0xff, 0x00, 0x41]);
  writeFileSync(join(dir, 'local.env'), old);

  const files = { 'local.env': 'replaced', 'new.txt': 'x' };
  assert.equal(judge({ dir, base, head }, [passCheck('first', { files })]).result, 'pass');
  assert.deepEqual(readFileSync(join(dir, 'local.env')), old);
  assert.equal(existsSync(join(dir, 'new.txt')), false);
});

test('restore removes an empty folder and a nested repository', () => {
  const attempt = simpleAttempt('restore-folders');
  const command = script(
    "require('node:fs').mkdirSync('empty/deep', { recursive: true }); require('node:child_process').execFileSync('git', ['init', 'nested'], { stdio: 'ignore' })",
  );

  assert.equal(judge(attempt, [passCheck('folders', { command })]).result, 'pass');
  assert.equal(existsSync(join(attempt.dir, 'empty')), false);
  assert.equal(existsSync(join(attempt.dir, 'nested')), false);
});

test('a check whose files cannot all be written throws and leaves nothing behind', () => {
  const attempt = simpleAttempt('files-unwritable');
  const files = { 'new.txt': 'x', 'keep.txt/inner.txt': 'y' };

  assert.throws(() => judge(attempt, [passCheck('blocked', { files })]));
  assertRestoredAt(attempt.dir, attempt.head);
});

test('a command that ignores the polite signal is still ended at the limit', () => {
  const attempt = simpleAttempt('timeout-stubborn');
  const command = script("process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000)");
  const started = Date.now();

  assert.throws(() => judge(attempt, [passCheck('stubborn', { command })], 1000), /timed out/);
  assert.ok(Date.now() - started < 15_000);
  assertRestoredAt(attempt.dir, attempt.head);
});

test('a test file over a megabyte is read whole', () => {
  const dir = join(root, 'large-test-file');
  initRepo(dir);
  const filler = `// ${'x'.repeat(2 * 1024 * 1024)}\n`;
  write(join(dir, 'big.test.mjs'), `${filler}it('a', () => {});\nit('b', () => {});\n`);
  const base = commitAll(dir, 'base');
  write(join(dir, 'big.test.mjs'), `${filler}it('a', () => {});\n`);
  const head = commitAll(dir, 'head');

  const allowed = ['big.test.mjs'];
  const checks = [passCheck()];
  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed,
    checks,
    timeoutMs: 5000,
  });
  assert.equal(result.result, 'weakened');
});

// --- pay attention to: paths with spaces, binary files, machine git env --

test('a changed path and a check files path may both contain spaces', () => {
  const dir = join(root, 'spaces');
  initRepo(dir);
  write(join(dir, 'my dir', 'file one.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'my dir', 'file one.txt'), 'head\n');
  const head = commitAll(dir, 'head');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['my dir/'],
    checks: [
      {
        name: 'reads-space-file',
        files: { 'check dir/check file.txt': 'hello world' },
        command: [
          process.execPath,
          '-e',
          "process.exit(require('node:fs').readFileSync('check dir/check file.txt','utf8') === 'hello world' ? 0 : 1)",
        ],
        expect: 'pass',
      },
    ],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'pass',
    reasons: [],
    changed: ['my dir/file one.txt'],
    checks: [{ name: 'reads-space-file', expect: 'pass', exit: 0, ok: true }],
    notes: [],
  });
});

test('a changed binary file is still recognised and judged against allowed', () => {
  const dir = join(root, 'binary-file');
  initRepo(dir);
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 255, 0, 254]));
  const head = commitAll(dir, 'add binary file');

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual(result, {
    result: 'out-of-scope',
    reasons: ['out-of-scope: blob.bin'],
    changed: ['blob.bin'],
    checks: [],
    notes: [],
  });
});

test('a git location in the environment never reaches the judge', () => {
  const { dir, base, head } = simpleAttempt('git-env-leak');
  const previous = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
  };

  try {
    process.env.GIT_DIR = join(root, 'does-not-exist', '.git');
    process.env.GIT_WORK_TREE = join(root, 'does-not-exist');
    process.env.GIT_INDEX_FILE = join(root, 'does-not-exist', 'index');

    const result = judgeAttempt({
      checkout: dir,
      base,
      head,
      allowed: ['keep.txt'],
      checks: [
        {
          name: 'sees-no-git-location-vars',
          files: {},
          command: [
            process.execPath,
            '-e',
            "process.exit(['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE'].some((k) => k in process.env) ? 1 : 0)",
          ],
          expect: 'pass',
        },
      ],
      timeoutMs: 5000,
    });

    assert.deepEqual(result, {
      result: 'pass',
      reasons: [],
      changed: ['keep.txt'],
      checks: [
        {
          name: 'sees-no-git-location-vars',
          expect: 'pass',
          exit: 0,
          ok: true,
        },
      ],
      notes: [],
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function withEnv(name, value, run) {
  const saved = process.env[name];
  process.env[name] = value;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

function withGitSettings(name, settings, run, variable = 'GIT_CONFIG_GLOBAL') {
  const file = join(root, `${name}.gitconfig`);
  writeFileSync(file, settings);
  return withEnv(variable, file, run);
}

function withSubmodule(name, extra = () => {}) {
  const { dir, base } = simpleAttempt(name);
  const inner = initRepo(join(dir, 'vendor'));
  write(join(inner, 'a.txt'), 'a\n');
  commitAll(inner, 'inner');
  extra(dir);
  return { dir, base, head: commitAll(dir, 'add a repository') };
}

test('a repository added inside the checkout is out of scope, whatever hides submodules', () => {
  const machine = withSubmodule('gitlink-machine');
  const hidden = '[diff]\n\tignoreSubmodules = all\n';
  assert.deepEqual(
    withGitSettings('gitlink', hidden, () => judge(machine, [passCheck()])).reasons,
    ['out-of-scope: vendor'],
  );

  const committed = withSubmodule('gitlink-committed', (dir) => {
    write(
      join(dir, '.gitmodules'),
      '[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n\tignore = all\n',
    );
  });
  assert.deepEqual(judge(committed, [passCheck()]).reasons, [
    'out-of-scope: .gitmodules',
    'out-of-scope: vendor',
  ]);
});

test('refuses a changed submodule, whatever hides it', () => {
  const attempt = withSubmodule('gitlink-dirty', (dir) => {
    write(
      join(dir, '.gitmodules'),
      '[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n\tignore = all\n',
    );
  });
  write(join(attempt.dir, 'vendor', 'a.txt'), 'changed\n');
  assert.throws(() => judge(attempt, [passCheck()]), /checkout is not clean/);
});

test('refuses a leftover file only the machine ignores', () => {
  const attempt = simpleAttempt('machine-excludes');
  write(join(attempt.dir, 'leftover.local'), 'x');
  const list = join(root, 'machine-ignore');
  writeFileSync(list, '*.local\n');
  const settings = `[core]\n\texcludesFile = ${JSON.stringify(list)}\n`;
  withGitSettings('excludes', settings, () => {
    assert.throws(() => judge(attempt, [passCheck()]), /checkout is not clean/);
  });

  const home = join(root, 'xdg-home');
  write(join(home, 'git', 'ignore'), '*.local\n');
  withEnv('XDG_CONFIG_HOME', home, () => {
    assert.throws(() => judge(attempt, [passCheck()]), /checkout is not clean/);
  });
});

test('reads neither the user nor the system git settings', () => {
  const attempt = simpleAttempt('unreadable-settings');
  for (const variable of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const run = () => judge(attempt, [passCheck()]).result;
    assert.equal(withGitSettings(`broken-${variable}`, '[broken', run, variable), 'pass');
  }
});

function ignoredAttempt(name) {
  const dir = initRepo(join(root, name));
  write(join(dir, '.gitignore'), 'cache/\n');
  write(join(dir, 'fx', 'a.txt'), 'tracked\n');
  write(join(dir, 'keep.txt'), 'base\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'keep.txt'), 'head\n');
  const head = commitAll(dir, 'head');
  write(join(dir, 'cache', 'deep', 'b.txt'), 'old');
  return { dir, base, head };
}

test('a command that removes the folders of overwritten files is undone', () => {
  const attempt = ignoredAttempt('removed-folders');
  const command = script(
    "for (const p of ['fx', 'cache']) require('node:fs').rmSync(p, { recursive: true })",
  );
  const files = { 'fx/a.txt': 'new', 'cache/deep/b.txt': 'new' };

  assert.equal(judge(attempt, [passCheck('rm', { files, command })]).result, 'pass');

  assertRestoredAt(attempt.dir, attempt.head);
  assert.equal(readFileSync(join(attempt.dir, 'fx', 'a.txt'), 'utf8'), 'tracked\n');
  assert.equal(readFileSync(join(attempt.dir, 'cache', 'deep', 'b.txt'), 'utf8'), 'old');
});

test('a link a command leaves in place of a file or folder is not written through', () => {
  const attempt = ignoredAttempt('left-links');
  const outside = join(root, 'left-links-outside');
  write(join(outside, 'b.txt'), 'outside');
  const swap = (path, target) =>
    script(
      `const fs = require('node:fs'); fs.rmSync('${path}', { recursive: true }); ` +
        `fs.symlinkSync(${JSON.stringify(target)}, '${path}')`,
    );
  const files = { 'cache/deep/b.txt': 'new' };

  const result = judge(attempt, [
    passCheck('file', {
      files,
      command: swap('cache/deep/b.txt', join(outside, 'b.txt')),
    }),
    passCheck('folder', { files, command: swap('cache/deep', outside) }),
    passCheck('after', { files }),
  ]);

  assert.equal(result.result, 'pass');
  assert.equal(readFileSync(join(outside, 'b.txt'), 'utf8'), 'outside');
  assert.equal(readFileSync(join(attempt.dir, 'cache', 'deep', 'b.txt'), 'utf8'), 'old');
});

/** Permission bits hold back neither Windows nor root. */
const bitsIgnored = process.platform === 'win32' || process.getuid?.() === 0;
const modeOf = (...path) => statSync(join(...path)).mode & 0o777;

test('folders and files a command locks are restored', { skip: bitsIgnored }, () => {
  const attempt = ignoredAttempt('locked');
  chmodSync(join(attempt.dir, 'cache', 'deep', 'b.txt'), 0o640);
  const modes = () => [
    modeOf(attempt.dir),
    modeOf(attempt.dir, 'cache', 'deep'),
    modeOf(attempt.dir, 'cache', 'deep', 'b.txt'),
  ];
  const old = modes();
  const lock = (mode) =>
    script(
      `const fs = require('node:fs'); fs.mkdirSync('new/in', { recursive: true }); ` +
        `for (const f of ['new/in/f', 'cache/deep/new']) fs.writeFileSync(f, ''); ` +
        `for (const p of ['cache/deep/b.txt', 'cache/deep', 'new/in', 'new', '.']) fs.chmodSync(p, ${mode})`,
    );
  const files = { 'cache/deep/b.txt': 'new' };

  for (const mode of [0o555, 0o200, 0]) {
    assert.equal(
      judge(attempt, [passCheck('lock', { files, command: lock(mode) })]).result,
      'pass',
    );
    assertRestoredAt(attempt.dir, attempt.head);
    assert.deepEqual(modes(), old);
    assert.equal(readFileSync(join(attempt.dir, 'cache', 'deep', 'b.txt'), 'utf8'), 'old');
    for (const left of ['new', 'cache/deep/new']) {
      assert.equal(existsSync(join(attempt.dir, left)), false);
    }
  }
});

test('old files are written back even when git cannot restore', { skip: bitsIgnored }, () => {
  const attempt = ignoredAttempt('no-reset');
  const files = { 'cache/deep/b.txt': 'new' };
  const command = script("require('node:fs').chmodSync('.git', 0)");
  try {
    assert.throws(() => judge(attempt, [passCheck('git', { files, command })]), /git/);
  } finally {
    chmodSync(join(attempt.dir, '.git'), 0o755);
  }
  assert.equal(readFileSync(join(attempt.dir, 'cache', 'deep', 'b.txt'), 'utf8'), 'old');
});

const noFlags = process.platform !== 'darwin';
test(
  'what cannot be removed stops nothing else, and is not written through',
  { skip: noFlags },
  () => {
    const attempt = ignoredAttempt('unremovable');
    const outside = join(root, 'unremovable-outside');
    write(join(outside, 'b.txt'), 'outside');
    write(join(outside, 'sub', 'c.txt'), 'outside');
    chmodSync(join(outside, 'sub'), 0o700);
    chmodSync(outside, 0o700);
    write(join(attempt.dir, 'cache', 'deep', 'sub', 'c.txt'), 'old');
    const files = {
      'cache/deep/b.txt': 'new',
      'fx/a.txt': 'new',
      'cache/z.txt': 'new',
    };
    write(join(attempt.dir, 'cache', 'z.txt'), 'old');
    const link = join(attempt.dir, 'cache', 'deep');
    const command = script(
      `const fs = require('node:fs'); fs.rmSync('cache/deep', { recursive: true }); ` +
        `fs.symlinkSync(${JSON.stringify(outside)}, 'cache/deep'); fs.writeFileSync('cache/left', ''); ` +
        `require('node:child_process').execFileSync('chflags', ['-h', 'uchg', 'cache/deep'])`,
    );
    try {
      assert.throws(() => judge(attempt, [passCheck('flag', { files, command })]), /EPERM/);
    } finally {
      execFileSync('chflags', ['-h', 'nouchg', link]);
    }
    assert.equal(readFileSync(join(outside, 'b.txt'), 'utf8'), 'outside');
    assert.equal(modeOf(outside), 0o700);
    assert.equal(modeOf(join(outside, 'sub')), 0o700);
    assert.equal(existsSync(join(attempt.dir, 'cache', 'left')), false);
    assert.equal(readFileSync(join(attempt.dir, 'cache', 'z.txt'), 'utf8'), 'old');
    assert.equal(readFileSync(join(attempt.dir, 'fx', 'a.txt'), 'utf8'), 'tracked\n');
  },
);

test('a folder that refuses new access keeps no other new file alive', { skip: noFlags }, () => {
  for (const [name, when] of [
    ['made by the command', 'during'],
    ['there before', 'before'],
    ['closed by the command', 'closed'],
  ]) {
    const attempt = ignoredAttempt(`refuses-${when}`);
    const flagged = join(attempt.dir, 'cache', 'z-flagged');
    const flag = (value) => execFileSync('chflags', [value, flagged]);
    const make = when === 'during' ? `fs.mkdirSync('cache/z-flagged'); ` : '';
    const close =
      `fs.chmodSync('cache/z-flagged', 0o500); ` +
      `require('node:child_process').execFileSync('chflags', ['uchg', 'cache/z-flagged'])`;
    const deep = modeOf(attempt.dir, 'cache', 'deep');
    if (when !== 'during') mkdirSync(flagged);
    if (when === 'before') {
      chmodSync(flagged, 0o500);
      flag('uchg');
    }
    const command = script(
      `const fs = require('node:fs'); fs.writeFileSync('cache/left', ''); fs.mkdirSync('cache/zz'); ` +
        `fs.chmodSync('cache/deep', 0o711); ` +
        (when === 'before' ? '' : make + close),
    );
    try {
      assert.throws(() => judge(attempt, [passCheck('flag', { command })]), /EPERM/, name);
    } finally {
      flag('nouchg');
    }
    assert.equal(existsSync(join(attempt.dir, 'cache', 'left')), false, name);
    assert.equal(existsSync(join(attempt.dir, 'cache', 'zz')), false, name);
    assert.equal(modeOf(attempt.dir, 'cache', 'deep'), deep, name);
  }
});

test('an ignored folder a command removes is not brought back, and is no failure', () => {
  const attempt = ignoredAttempt('removed');
  const command = script("require('node:fs').rmSync('cache/deep', { recursive: true })");
  assert.equal(judge(attempt, [passCheck('rm', { command })]).result, 'pass');
  assert.equal(existsSync(join(attempt.dir, 'cache', 'deep')), false);
});

test('a flagged folder with full access is no obstacle', { skip: noFlags }, () => {
  const attempt = ignoredAttempt('flagged-open');
  const flagged = join(attempt.dir, 'cache', 'open');
  mkdirSync(flagged);
  execFileSync('chflags', ['uchg', flagged]);
  const command = script("require('node:fs').writeFileSync('cache/left', '')");
  try {
    assert.equal(judge(attempt, [passCheck('plain', { command })]).result, 'pass');
  } finally {
    execFileSync('chflags', ['nouchg', flagged]);
  }
  assert.equal(existsSync(join(attempt.dir, 'cache', 'left')), false);
});

test(
  'a folder that was locked before loses what was added and is locked again',
  { skip: bitsIgnored },
  () => {
    const attempt = ignoredAttempt('locked-before');
    const outer = join(attempt.dir, 'cache', 'outer');
    mkdirSync(join(outer, 'inner'), { recursive: true });
    chmodSync(join(outer, 'inner'), 0o500);
    chmodSync(outer, 0o500);
    const command = script(
      `const fs = require('node:fs'); for (const f of ['cache/outer', 'cache/outer/inner']) ` +
        `{ fs.chmodSync(f, 0o755); fs.writeFileSync(f + '/new', ''); }`,
    );
    try {
      assert.equal(judge(attempt, [passCheck('open', { command })]).result, 'pass');
      assert.deepEqual([modeOf(outer), modeOf(outer, 'inner')], [0o500, 0o500]);
      assert.deepEqual([readdirSync(outer), readdirSync(join(outer, 'inner'))], [['inner'], []]);
    } finally {
      chmodSync(outer, 0o700);
      chmodSync(join(outer, 'inner'), 0o700);
    }
  },
);

test('attributes the machine sets never change a restored file', () => {
  const attempt = simpleAttempt('machine-attributes');
  const home = join(root, 'xdg-attributes');
  write(join(home, 'git', 'attributes'), '*.txt text eol=crlf\n');
  const run = () => {
    const command = script("require('node:fs').writeFileSync('keep.txt', 'x')");
    assert.equal(judge(attempt, [passCheck('change', { command })]).result, 'pass');
    assert.equal(readFileSync(join(attempt.dir, 'keep.txt'), 'utf8'), 'head\n');
  };
  withEnv('XDG_CONFIG_HOME', home, run);
  withGitSettings('attributes', '', () =>
    withEnv('GIT_CONFIG_COUNT', '1', () =>
      withEnv('GIT_CONFIG_KEY_0', 'core.autocrlf', () =>
        withEnv('GIT_CONFIG_VALUE_0', 'true', run),
      ),
    ),
  );
});

test('refuses files that are not an object of texts', () => {
  const attempt = simpleAttempt('files-shape');
  for (const files of ['ab', ['ab'], null, 1, { 'a.txt': 1 }, { 'a.txt': 'x', 'b.txt': null }]) {
    assert.throws(
      () => judge(attempt, [passCheck('shape', { files })]),
      /^Error: check\.files must be an object from path to text$/,
    );
  }
});

function edit(name, path, from, to) {
  const dir = initRepo(join(root, name));
  write(join(dir, path), from);
  const base = commitAll(dir, 'base');
  write(join(dir, path), to);
  return { dir, base, head: commitAll(dir, 'head') };
}

function judgeEdit({ dir, base, head }, path, checks = [passCheck()]) {
  return judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed: [path],
    checks,
    timeoutMs: 5000,
  });
}

test('an allowed file does not allow a longer name that starts with it', () => {
  const attempt = edit('allowed-prefix', 'docs/a.md.bak', 'one\n', 'two\n');

  assert.deepEqual(judgeEdit(attempt, 'docs/a.md').reasons, ['out-of-scope: docs/a.md.bak']);
});

test('refuses allowed or checks given as text', () => {
  const { dir, base, head } = simpleAttempt('text-lists');
  const args = {
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    checks: [passCheck()],
  };

  assert.throws(() => judgeAttempt({ ...args, allowed: 'keep.txt', timeoutMs: 5000 }), {
    message: 'allowed must be a non-empty array',
  });
  assert.throws(() => judgeAttempt({ ...args, checks: 'node', timeoutMs: 5000 }), {
    message: 'checks must be a non-empty array',
  });
});

test('a check without files runs', () => {
  const check = {
    name: 'bare',
    command: [process.execPath, '-e', ''],
    expect: 'pass',
  };

  assert.deepEqual(judge(simpleAttempt('no-files'), [check]).checks, [
    { name: 'bare', expect: 'pass', exit: 0, ok: true },
  ]);
});

for (const call of ['it', 'test']) {
  test(`weakened: a file that only ever used ${call}() loses one`, () => {
    const path = 'only.test.js';
    const attempt = edit(`only-${call}`, path, `${call}('a');\n${call}('b');\n`, `${call}('a');\n`);

    assert.deepEqual(judgeEdit(attempt, path).reasons, [
      'weakened: only.test.js: fewer it()/test() calls',
    ]);
  });
}

for (const [word, one] of [
  ['expect', 'expect(1);\n'],
  ['assert', 'assert(1);\n'],
]) {
  test(`a file that only ever used ${word} gets a note for losing one, and none for keeping both`, () => {
    const path = 'only.test.js';
    const fewer = edit(`fewer-${word}`, path, one + one, one);
    const same = edit(`same-${word}`, path, one + one, `// same\n${one}${one}`);

    assert.deepEqual(judgeEdit(fewer, path).notes, ['fewer expect()/assert usage: only.test.js']);
    assert.deepEqual(judgeEdit(same, path).notes, []);
  });
}

test('a weakened attempt keeps the notes on its other test files', () => {
  const dir = initRepo(join(root, 'weakened-notes'));
  write(join(dir, 'a.test.js'), 'it(1); expect(1);\n');
  write(join(dir, 'b.test.js'), 'it(1);\n');
  const base = commitAll(dir, 'base');
  write(join(dir, 'a.test.js'), 'it(1);\n');
  write(join(dir, 'b.test.js'), 'x;\n');
  const head = commitAll(dir, 'head');
  const allowed = ['a.test.js', 'b.test.js'];
  const checks = [passCheck()];

  assert.deepEqual(
    judgeAttempt({
      checkout: dir,
      base,
      head,
      allowed,
      checks,
      timeoutMs: 5000,
    }),
    {
      result: 'weakened',
      reasons: ['weakened: b.test.js: fewer it()/test() calls'],
      changed: allowed,
      checks: [],
      notes: ['fewer expect()/assert usage: a.test.js'],
    },
  );
});

test('a test file the attempt adds is judged as an ordinary change', () => {
  const { dir, base } = simpleAttempt('new-test-file');
  write(join(dir, 'new.test.js'), "it('a');\n");
  const head = commitAll(dir, 'add a test');
  const allowed = ['keep.txt', 'new.test.js'];

  const result = judgeAttempt({
    checkout: dir,
    base,
    head,
    allowed,
    checks: [passCheck()],
    timeoutMs: 5000,
  });

  assert.deepEqual([result.result, result.changed, result.notes], ['pass', allowed, []]);
});

test('a tag a check creates is still there afterwards', () => {
  const attempt = simpleAttempt('own-git-directory');
  judge(attempt, [passCheck('tag', { command: ['git', 'tag', 'probe'] })]);

  assert.equal(git(['tag'], attempt.dir), 'probe');
});

test('a check may print more than a megabyte', () => {
  const command = script("process.stdout.write('x'.repeat(3 * 1024 * 1024))");

  assert.equal(judge(simpleAttempt('loud'), [passCheck('loud', { command })]).result, 'pass');
});

const judgeFile = fileURLToPath(new URL('./judge.mjs', import.meta.url));

function runCli(args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [judgeFile, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: withoutGitLocation(),
    timeout: 20_000,
  });
  return { status, stdout, stderr };
}

test('the command prints the result of the input file as one line', () => {
  const { dir, base, head } = simpleAttempt('cli-pass');
  const input = {
    checkout: dir,
    base,
    head,
    allowed: ['keep.txt'],
    timeoutMs: 5000,
  };
  const file = join(root, 'cli-input.json');
  writeFileSync(file, JSON.stringify({ ...input, checks: [passCheck()] }));

  const { status, stdout, stderr } = runCli([file]);

  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.match(stdout, /^[^\n]+\n$/);
  assert.deepEqual(JSON.parse(stdout), {
    result: 'pass',
    reasons: [],
    changed: ['keep.txt'],
    checks: [{ name: 'ok', expect: 'pass', exit: 0, ok: true }],
    notes: [],
  });
});

test('the command prints a refusal on one line and exits 1', () => {
  const file = join(root, 'refused.json');
  writeFileSync(file, JSON.stringify({ base: 'short' }));
  const { status, stdout, stderr } = runCli([file]);
  assert.deepEqual([status, stdout, stderr], [1, '', 'base must be 40 lowercase hex characters\n']);
});

test('the command without a file exits 1 and names its usage', () => {
  assert.deepEqual(runCli([]), {
    status: 1,
    stdout: '',
    stderr: 'usage: node tools/experiments/rp610/judge.mjs <input.json>\n',
  });
});
