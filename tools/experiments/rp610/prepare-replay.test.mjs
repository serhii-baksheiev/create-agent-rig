import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

import { withoutGitLocation } from '../../../.claude/scripts/git-env.mjs';
import { prepareReplay } from './prepare-replay.mjs';

let root;
let repo;
let entry;
let overlayFrom;
let mergeOnlyBlob;
let prepared;

function git(args, dir = repo) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: withoutGitLocation({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir }),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}

function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

// A second, throwaway source repository for a scenario the shared fixture above does not cover.
function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(['init', '--initial-branch=main'], dir);
  git(['config', 'user.name', 'RP-610 Test'], dir);
  git(['config', 'user.email', 'rp610@example.invalid'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  return dir;
}

function commitAll(dir, message) {
  git(['add', '-A'], dir);
  git(['commit', '-m', message], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

// Shared by every "symlink already in the parent commit" scenario: a fresh
// victim directory (with precious.txt inside), a repo whose parent commit
// tracks `name` as a symlink to that victim, and a merge commit that only
// adds an unrelated marker file.
function buildSymlinkParentRepo(testName, name) {
  const victim = join(root, `victim-${testName}`);
  mkdirSync(victim, { recursive: true });
  write(join(victim, 'precious.txt'), `original-${testName}\n`);

  const dir = join(root, `symlink-parent-repo-${testName}`);
  initRepo(dir);
  symlinkSync(victim, join(dir, name));
  const parent = commitAll(dir, `parent tracks ${name} as a symlink`);

  write(join(dir, 'marker.txt'), 'merge marker\n');
  const merge = commitAll(dir, 'merge');

  return { dir, victim, parent, merge };
}

// Shared by every "overlay turns a tracked directory into a symlink" scenario:
// a fresh victim directory (with precious.txt inside), a repo whose parent
// commit tracks `name` as a plain directory, a merge commit that only adds an
// unrelated marker file, and an overlayFrom commit that replaces `name` with
// a symlink to the victim.
function buildSymlinkOverlayRepo(testName, name) {
  const victim = join(root, `victim-${testName}`);
  mkdirSync(victim, { recursive: true });
  write(join(victim, 'precious.txt'), `original-${testName}\n`);

  const dir = join(root, `symlink-dir-repo-${testName}`);
  initRepo(dir);
  write(join(dir, name, 'keep.txt'), 'keep\n');
  const parent = commitAll(dir, `parent tracks ${name} as a directory`);

  write(join(dir, 'marker.txt'), 'merge marker\n');
  const merge = commitAll(dir, 'merge');

  rmSync(join(dir, name), { recursive: true, force: true });
  symlinkSync(victim, join(dir, name));
  const overlayFrom = commitAll(dir, `overlay turns ${name} into a symlink`);

  return { dir, victim, parent, merge, overlayFrom };
}

function prepare(out, overrides = {}) {
  return prepareReplay({
    repo,
    entry,
    overlayFrom,
    overlayPaths: ['overlay'],
    out,
    ...overrides,
  });
}

function assertRefusal(out, overrides, message) {
  assert.throws(() => prepare(out, overrides), message);
  assert.equal(existsSync(out), false, `${out} was created`);
}

const REAL_GIT_MISSING_OBJECT_STATUS = 1;
const UNEXPECTED_CAT_FILE_STATUS = 2;

// Forwards every call to the real git except `cat-file -e <merge>`.
// mode 'presentIn' reports the merge commit present only when invoked with
// `-C <presentIn>`, and forwards every other invocation (including the same
// cat-file check against a different -C directory) to the real git.
function writeGitWrapper(dir, realGitPath, { merge, mode, status, presentIn }) {
  const wrapperPath = join(dir, 'git');
  const sabotage =
    mode === 'signal'
      ? "process.kill(process.pid, 'SIGKILL'); while (true) {}"
      : mode === 'presentIn'
        ? `
const cIndex = args.indexOf('-C');
if (args[cIndex + 1] === ${JSON.stringify(presentIn)}) {
  process.exit(0);
} else {
  const result = spawnSync(${JSON.stringify(realGitPath)}, args, { stdio: 'inherit' });
  process.exit(result.status === null || result.status === undefined ? 1 : result.status);
}`
        : `process.exit(${status});`;
  const script = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const intercepts = args.includes('cat-file') && args.includes('-e') && args.includes(${JSON.stringify(merge)});
if (intercepts) {
  ${sabotage}
} else {
  const result = spawnSync(${JSON.stringify(realGitPath)}, args, { stdio: 'inherit' });
  process.exit(result.status === null || result.status === undefined ? 1 : result.status);
}
`;
  writeFileSync(wrapperPath, script);
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function withFakeGit(wrapperDir, fn) {
  const originalPath = process.env.PATH;
  process.env.PATH = `${wrapperDir}${delimiter}${originalPath}`;
  try {
    fn();
  } finally {
    process.env.PATH = originalPath;
  }
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'rp610-prepare-replay-'));
  repo = join(root, 'source');
  mkdirSync(repo);
  git(['init', '--initial-branch=main']);
  git(['config', 'user.name', 'RP-610 Test']);
  git(['config', 'user.email', 'rp610@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);

  write(join(repo, 'README.md'), 'base\n');
  write(join(repo, 'overlay', 'keep.txt'), 'parent content\n');
  write(join(repo, 'overlay', 'remove.txt'), 'remove at overlay\n');
  git(['add', '-A']);
  git(['commit', '-m', 'parent']);
  const parent = git(['rev-parse', 'HEAD']);

  git(['checkout', '-b', 'solution']);
  write(join(repo, 'solution.txt'), 'the merged solution\n');
  write(join(repo, 'src', 'secret.txt'), 'another merged file\n');
  git(['add', '-A']);
  git(['commit', '-m', 'solution']);
  git(['checkout', 'main']);
  git(['merge', '--no-ff', 'solution', '-m', 'merge solution']);
  const merge = git(['rev-parse', 'HEAD']);
  mergeOnlyBlob = git(['rev-parse', `${merge}:solution.txt`]);

  write(join(repo, 'overlay', 'keep.txt'), 'overlay content\n');
  write(join(repo, 'overlay', 'new.txt'), 'new at overlay\n');
  rmSync(join(repo, 'overlay', 'remove.txt'));
  git(['add', '-A']);
  git(['commit', '-m', 'overlay']);
  overlayFrom = git(['rev-parse', 'HEAD']);

  entry = { pr: 610, merge, parent };
  prepared = prepare(join(root, 'valid'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

test('the merge commit is absent from both repositories and the parent is present', () => {
  for (const dir of [prepared.checkout, prepared.origin]) {
    assert.throws(() => git(['cat-file', '-e', entry.merge], dir));
    git(['cat-file', '-e', entry.parent], dir);
  }
});

test('a file added only by the merge and its blob are absent from both repositories', () => {
  assert.equal(existsSync(join(prepared.checkout, 'solution.txt')), false);
  assert.equal(existsSync(join(prepared.checkout, 'src', 'secret.txt')), false);

  for (const dir of [prepared.checkout, prepared.origin]) {
    assert.throws(() => git(['cat-file', '-e', mergeOnlyBlob], dir));
    assert.equal(git(['rev-list', '--objects', '--all'], dir).includes('solution.txt'), false);
  }
});

test('overlay content matches overlayFrom and deleted overlay files are gone', () => {
  assert.equal(
    readFileSync(join(prepared.checkout, 'overlay', 'keep.txt'), 'utf8'),
    'overlay content\n',
  );
  assert.equal(
    readFileSync(join(prepared.checkout, 'overlay', 'new.txt'), 'utf8'),
    'new at overlay\n',
  );
  assert.equal(existsSync(join(prepared.checkout, 'overlay', 'remove.txt')), false);
});

test('origin is the only remote and no configured remote names the source repository', () => {
  assert.deepEqual(git(['remote'], prepared.checkout).split('\n'), ['origin']);
  assert.equal(git(['remote', 'get-url', 'origin'], prepared.checkout), prepared.origin);

  const config = readFileSync(join(prepared.checkout, '.git', 'config'), 'utf8');
  assert.equal(config.includes(repo), false, config);
});

test('base is the head of master in both repositories', () => {
  assert.match(prepared.base, /^[0-9a-f]{40}$/);
  assert.equal(git(['rev-parse', 'master'], prepared.checkout), prepared.base);
  assert.equal(git(['rev-parse', 'master'], prepared.origin), prepared.base);
  assert.equal(git(['rev-parse', 'HEAD'], prepared.checkout), prepared.base);
});

test('refuses a malformed merge id before using git or creating out', () => {
  for (const [index, merge] of ['short', 'A'.repeat(40), 'g'.repeat(40)].entries()) {
    assertRefusal(
      join(root, `bad-merge-${index}`),
      { entry: { ...entry, merge }, repo: join(root, 'not-a-repository') },
      /merge.*40 lowercase hex characters/,
    );
  }
});

test('refuses a malformed parent id before using git or creating out', () => {
  for (const [index, parent] of ['short', 'F'.repeat(40), 'z'.repeat(40)].entries()) {
    assertRefusal(
      join(root, `bad-parent-${index}`),
      { entry: { ...entry, parent }, repo: join(root, 'not-a-repository') },
      /parent.*40 lowercase hex characters/,
    );
  }
});

test('refuses an existing out without changing it', () => {
  const out = join(root, 'existing');
  mkdirSync(out);
  write(join(out, 'sentinel'), 'keep\n');

  assert.throws(() => prepare(out), /out already exists/);
  assert.equal(readFileSync(join(out, 'sentinel'), 'utf8'), 'keep\n');
  assert.equal(existsSync(join(out, 'checkout')), false);
});

test('refuses an empty overlay path list without creating out', () => {
  assertRefusal(join(root, 'empty-overlays'), { overlayPaths: [] }, /overlayPaths.*empty/);
});

test('refuses an absolute overlay path without creating out', () => {
  assertRefusal(
    join(root, 'absolute-overlay'),
    { overlayPaths: [join(root, 'overlay')] },
    /overlay path.*absolute/,
  );
});

test('refuses an overlay path with a parent-directory segment without creating out', () => {
  assertRefusal(
    join(root, 'parent-overlay'),
    { overlayPaths: ['overlay/../solution'] },
    /overlay path.*\.\. segment/,
  );
});

test('refuses an overlay path beginning with a dash without creating out', () => {
  assertRefusal(
    join(root, 'dash-overlay'),
    { overlayPaths: ['-overlay'] },
    /overlay path.*starts with -/,
  );
});

test('refuses an overlay path equal to a file changed by the merge without creating out', () => {
  assertRefusal(
    join(root, 'equal-overlay'),
    { overlayPaths: ['solution.txt'] },
    /overlay.*solution\.txt.*changed/,
  );
});

test('refuses an overlay directory containing a file changed by the merge without creating out', () => {
  assertRefusal(
    join(root, 'containing-overlay'),
    { overlayPaths: ['src'] },
    /overlay.*src\/secret\.txt.*changed/,
  );
});

test('a failure after the refusals removes out', () => {
  const out = join(root, 'failed');
  assert.throws(() => prepare(out, { overlayFrom: 'does-not-exist' }));
  assert.equal(existsSync(out), false);
});

test('an overlay that changes nothing makes no commit', () => {
  const result = prepare(join(root, 'unchanged'), { overlayFrom: entry.parent });

  assert.equal(result.base, entry.parent);
  assert.equal(git(['rev-list', '--count', 'master'], result.checkout), '1');
});

test('refuses an overlay path matching a changed file after normalisation', () => {
  assertRefusal(
    join(root, 'normalised-overlay'),
    { overlayPaths: ['./solution.txt'] },
    /overlay.*solution\.txt.*changed/,
  );
});

test('refuses an overlay path naming the git directory without creating out', () => {
  for (const [index, path] of ['.git', '.git/hooks', './.git', '.GIT', 'overlay/.git'].entries()) {
    assertRefusal(
      join(root, `git-overlay-${index}`),
      { overlayPaths: [path] },
      /overlay path.*\.git/,
    );
  }
});

test('throws, rather than treating the object as absent, when cat-file -e dies by signal', (t) => {
  if (process.platform === 'win32') {
    t.skip(
      'the fake git is a #!/usr/bin/env node shebang script; Windows does not execute it as "git"',
    );
    return;
  }

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapperDir = mkdtempSync(join(tmpdir(), 'rp610-git-wrapper-signal-'));
  writeGitWrapper(wrapperDir, realGit, { merge: entry.merge, mode: 'signal' });
  const out = join(root, 'signal-killed-cat-file');

  try {
    withFakeGit(wrapperDir, () => {
      assert.throws(() => prepare(out));
    });
    assert.equal(existsSync(out), false, `${out} was created`);
  } finally {
    rmSync(wrapperDir, { recursive: true, force: true });
  }
});

test('throws when cat-file -e exits with an unexpected status, distinct from a real missing-object exit', (t) => {
  if (process.platform === 'win32') {
    t.skip(
      'the fake git is a #!/usr/bin/env node shebang script; Windows does not execute it as "git"',
    );
    return;
  }
  assert.notEqual(UNEXPECTED_CAT_FILE_STATUS, REAL_GIT_MISSING_OBJECT_STATUS);

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapperDir = mkdtempSync(join(tmpdir(), 'rp610-git-wrapper-status-'));
  writeGitWrapper(wrapperDir, realGit, {
    merge: entry.merge,
    mode: 'status',
    status: UNEXPECTED_CAT_FILE_STATUS,
  });
  const out = join(root, 'unexpected-status-cat-file');

  try {
    withFakeGit(wrapperDir, () => {
      assert.throws(() => prepare(out));
    });
    assert.equal(existsSync(out), false, `${out} was created`);
  } finally {
    rmSync(wrapperDir, { recursive: true, force: true });
  }
});

test('refuses a parent that is not the first parent of merge, before creating out', () => {
  const secondParent = git(['rev-parse', `${entry.merge}^2`]);

  for (const [index, parent] of [secondParent, overlayFrom].entries()) {
    assertRefusal(
      join(root, `not-first-parent-${index}`),
      { entry: { ...entry, parent } },
      /parent.*first parent/,
    );
  }
});

test('a symlink the parent commit tracks never lets the overlay escape the checkout', (t) => {
  if (process.platform === 'win32') {
    t.skip('committing and resolving a symlink this way needs POSIX symlink semantics');
    return;
  }

  const { dir, victim, parent, merge } = buildSymlinkParentRepo('a', 'link');

  rmSync(join(dir, 'link'), { force: true });
  write(join(dir, 'link', 'precious.txt'), 'malicious\n');
  const overlayFromSymlink = commitAll(dir, 'overlay replaces the symlink with a file');

  const out = join(root, 'symlink-escape-a');
  assert.throws(
    () =>
      prepareReplay({
        repo: dir,
        entry: { merge, parent },
        overlayFrom: overlayFromSymlink,
        overlayPaths: ['link/precious.txt'],
        out,
      }),
    /symlink/,
  );

  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'original-a\n');
  assert.equal(existsSync(out), false);
});

test('an overlay that turns a tracked directory into a symlink never lets a later overlay path escape', (t) => {
  if (process.platform === 'win32') {
    t.skip('committing and resolving a symlink this way needs POSIX symlink semantics');
    return;
  }

  const {
    dir,
    victim,
    parent,
    merge,
    overlayFrom: overlayFromDirSymlink,
  } = buildSymlinkOverlayRepo('b', 'cfg');

  const out = join(root, 'symlink-escape-b');
  assert.throws(
    () =>
      prepareReplay({
        repo: dir,
        entry: { merge, parent },
        overlayFrom: overlayFromDirSymlink,
        overlayPaths: ['cfg', 'cfg/precious.txt'],
        out,
      }),
    /symlink/,
  );

  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'original-b\n');
  assert.equal(existsSync(out), false);
});

test('a trailing slash on a symlinked overlay path never lets the victim be destroyed', (t) => {
  if (process.platform === 'win32') {
    t.skip('committing and resolving a symlink this way needs POSIX symlink semantics');
    return;
  }

  // Rows 1-2: the overlay path IS the parent-tracked symlink itself, named
  // with one or two trailing slashes.
  for (const [index, overlayPath] of ['vendor/', 'vendor//'].entries()) {
    const testName = `trailing-${index}`;
    const { dir, victim, parent, merge } = buildSymlinkParentRepo(testName, 'vendor');
    const out = join(root, `symlink-trailing-slash-${index}`);

    try {
      prepareReplay({
        repo: dir,
        entry: { merge, parent },
        overlayFrom: parent,
        overlayPaths: [overlayPath],
        out,
      });
    } catch {
      // Either outcome is acceptable here; only the victim's survival is pinned.
    }

    assert.equal(existsSync(victim), true, `${overlayPath}: victim directory was destroyed`);
    assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), `original-${testName}\n`);
  }

  // Row 3: the overlay turns the directory into a symlink, then a second
  // overlay path names it again with a trailing slash.
  const {
    dir: cfgDir,
    victim: cfgVictim,
    parent: cfgParent,
    merge: cfgMerge,
    overlayFrom: cfgOverlayFrom,
  } = buildSymlinkOverlayRepo('trailing-c', 'cfg');
  const cfgOut = join(root, 'symlink-trailing-slash-c');

  try {
    prepareReplay({
      repo: cfgDir,
      entry: { merge: cfgMerge, parent: cfgParent },
      overlayFrom: cfgOverlayFrom,
      overlayPaths: ['cfg', 'cfg/'],
      out: cfgOut,
    });
  } catch {
    // Either outcome is acceptable here; only the victim's survival is pinned.
  }

  assert.equal(existsSync(cfgVictim), true, 'cfg/: victim directory was destroyed');
  assert.equal(readFileSync(join(cfgVictim, 'precious.txt'), 'utf8'), 'original-trailing-c\n');
});

test('refuses a symlink below the first overlay path folder, not only at the top', (t) => {
  if (process.platform === 'win32') {
    t.skip('committing and resolving a symlink this way needs POSIX symlink semantics');
    return;
  }

  const victim = join(root, 'victim-nested');
  mkdirSync(victim, { recursive: true });
  write(join(victim, 'precious.txt'), 'original-nested\n');

  const dir = join(root, 'symlink-nested-repo');
  initRepo(dir);
  mkdirSync(join(dir, 'a'), { recursive: true });
  symlinkSync(victim, join(dir, 'a', 'link'));
  const parent = commitAll(dir, 'parent tracks a/link as a symlink');

  write(join(dir, 'marker.txt'), 'merge marker\n');
  const merge = commitAll(dir, 'merge');

  const out = join(root, 'symlink-nested-escape');
  assert.throws(
    () =>
      prepareReplay({
        repo: dir,
        entry: { merge, parent },
        overlayFrom: parent,
        overlayPaths: ['a/link/precious.txt'],
        out,
      }),
    /symlink/,
  );

  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'original-nested\n');
  assert.equal(existsSync(out), false);
});

test('the solution never reaches the copy through a Unicode-normalization mismatch', () => {
  const NFC = 'caf\u00e9'; // precomposed: e with combining acute folded into one code point
  const NFD = 'cafe\u0301'; // decomposed: plain e followed by a combining acute accent

  const dir = join(root, 'unicode-mismatch-repo');
  initRepo(dir);
  git(['config', 'core.precomposeunicode', 'true'], dir);

  write(join(dir, NFC, 'keep.txt'), 'keep\n');
  const parent = commitAll(dir, 'parent');

  write(join(dir, NFC, 'solution.txt'), 'solution\n');
  const merge = commitAll(dir, 'merge');
  const solutionBlob = git(['rev-parse', `${merge}:${NFC}/solution.txt`], dir);

  const out = join(root, 'unicode-mismatch-out');
  let threw = null;
  let result = null;
  try {
    result = prepareReplay({
      repo: dir,
      entry: { merge, parent },
      overlayFrom: merge,
      overlayPaths: [NFD],
      out,
    });
  } catch (error) {
    threw = error;
  }

  if (threw) {
    assert.match(threw.message, /would carry the solution/);
    assert.equal(existsSync(out), false);
  } else {
    assert.equal(existsSync(join(result.checkout, NFC, 'solution.txt')), false);
    for (const target of [result.checkout, result.origin]) {
      assert.throws(() => git(['cat-file', '-e', solutionBlob], target));
    }
  }
});

test('refuses a bad overlay path in any position of the list', () => {
  const rows = [
    ['src', /would carry the solution/],
    ['', /non-empty string/],
    [join(root, 'overlay'), /absolute/],
    ['a/../b', /\.\. segment/],
    ['.git', /\.git directory/],
    ['-a', /starts with -/],
    ['a\\b', /backslash/],
  ];
  for (const [index, [bad, message]] of rows.entries()) {
    assertRefusal(join(root, `bad-first-${index}`), { overlayPaths: [bad, 'overlay'] }, message);
    assertRefusal(join(root, `bad-last-${index}`), { overlayPaths: ['overlay', bad] }, message);
  }
});

test('refuses an overlay path with backslash parent-directory segments, on every platform', () => {
  assertRefusal(
    join(root, 'backslash-parent-overlay'),
    { overlayPaths: ['overlay\\..\\..\\victim'] },
    /overlay path.*\.\. segment/,
  );
});

test('refuses an overlay path containing a backslash that is not already refused, on every platform', () => {
  assertRefusal(
    join(root, 'backslash-overlay'),
    { overlayPaths: ['src\\secret.txt'] },
    /overlay path.*backslash/,
  );
});

test('refuses an overlay path naming a changed file through an exact nested path (guard)', () => {
  assertRefusal(
    join(root, 'nested-exact-overlay'),
    { overlayPaths: ['src/secret.txt'] },
    /overlay.*src\/secret\.txt.*changed/,
  );
});

test('refuses an overlay directory path with a trailing slash that contains a changed file (guard)', () => {
  assertRefusal(
    join(root, 'trailing-slash-overlay'),
    { overlayPaths: ['src/'] },
    /overlay.*src\/secret\.txt.*changed/,
  );
});

test('refuses an overlay directory covering a file the merge moved out of it (guard)', () => {
  const dir = join(root, 'rename-repo');
  initRepo(dir);
  write(join(dir, 'overlay', 'moved.txt'), 'rename me\n');
  const parent = commitAll(dir, 'parent');

  rmSync(join(dir, 'overlay', 'moved.txt'));
  write(join(dir, 'src', 'moved.txt'), 'rename me\n');
  const merge = commitAll(dir, 'merge renames the file');

  assertRefusal(
    join(root, 'rename-overlay-out'),
    { repo: dir, entry: { merge, parent }, overlayFrom: parent },
    /overlay.*overlay\/moved\.txt.*changed/,
  );
});

test('refuses a dangling symlink at out, and leaves the symlink in place', (t) => {
  if (process.platform === 'win32') {
    t.skip('creating a dangling symlink this way needs POSIX symlink semantics');
    return;
  }

  const out = join(root, 'dangling-out');
  symlinkSync(join(root, 'does-not-exist-target'), out);

  assert.throws(() => prepare(out), /out already exists/);
  assert.equal(lstatSync(out).isSymbolicLink(), true);
});

test('throws when the fake git reports the merge commit present only in checkout, and removes out', (t) => {
  if (process.platform === 'win32') {
    t.skip(
      'the fake git is a #!/usr/bin/env node shebang script; Windows does not execute it as "git"',
    );
    return;
  }

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapperDir = mkdtempSync(join(tmpdir(), 'rp610-git-wrapper-present-checkout-'));
  const out = join(root, 'present-in-checkout');
  const presentIn = join(resolve(out), 'checkout');
  writeGitWrapper(wrapperDir, realGit, { merge: entry.merge, mode: 'presentIn', presentIn });

  try {
    withFakeGit(wrapperDir, () => {
      assert.throws(() => prepare(out), /merge commit .* is present/);
    });
    assert.equal(existsSync(out), false, `${out} was created`);
  } finally {
    rmSync(wrapperDir, { recursive: true, force: true });
  }
});

test('throws when the fake git reports the merge commit present only in origin.git, and removes out', (t) => {
  if (process.platform === 'win32') {
    t.skip(
      'the fake git is a #!/usr/bin/env node shebang script; Windows does not execute it as "git"',
    );
    return;
  }

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapperDir = mkdtempSync(join(tmpdir(), 'rp610-git-wrapper-present-origin-'));
  const out = join(root, 'present-in-origin');
  const presentIn = join(resolve(out), 'origin.git');
  writeGitWrapper(wrapperDir, realGit, { merge: entry.merge, mode: 'presentIn', presentIn });

  try {
    withFakeGit(wrapperDir, () => {
      assert.throws(() => prepare(out), /merge commit .* is present/);
    });
    assert.equal(existsSync(out), false, `${out} was created`);
  } finally {
    rmSync(wrapperDir, { recursive: true, force: true });
  }
});
