import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fifosAvailable, modeBitsDeny, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * The two filesystem primitives the dispatcher's tree checks are built from:
 * `readRigManifestHashes` and `snapshotFileHashes`.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const dispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'opencode-dispatch.mjs')).href;
const load = () => import(dispatchModuleUrl);

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});
const tempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

// Literal sha256 hex digests of fixed literal content, computed independently
// of this module (see this file's own header): sha256("content-v1"),
// sha256("content-v2").
const SHA256_CONTENT_V1 = '4d7459b3eb4d7c8f99bbbf2baafb44db2dfdf2843ee16e956385a7dd0718bf16';
const SHA256_CONTENT_V2 = '1808ac9af09a38a371797ea276eb6d3d1803b218b537896725af8a68b3fc18d5';

describe('RP-680 — snapshotFileHashes hashes real files at explicit relative paths', () => {
  it('hashes a real file to its literal, independently-computed sha256 hex digest', async () => {
    const { snapshotFileHashes } = await load();
    const root = await tempDir('rig-opencode-snapshot-');
    await mkdir(path.join(root, '.opencode', 'plugins', 'rig-guard'), { recursive: true });
    await writeFile(
      path.join(root, '.opencode', 'plugins', 'rig-guard', 'index.js'),
      'content-v1',
      'utf8',
    );

    const result = snapshotFileHashes({
      root,
      paths: ['.opencode/plugins/rig-guard/index.js'],
    });

    expect(result).toEqual({
      '.opencode/plugins/rig-guard/index.js': SHA256_CONTENT_V1,
    });
  });

  it('a changed file produces a different literal digest — mutation of one file is visible', async () => {
    const { snapshotFileHashes } = await load();
    const root = await tempDir('rig-opencode-snapshot-');
    const file = path.join(root, 'guarded.js');
    await writeFile(file, 'content-v1', 'utf8');
    const before = snapshotFileHashes({ root, paths: ['guarded.js'] });
    expect(before).toEqual({ 'guarded.js': SHA256_CONTENT_V1 });

    await writeFile(file, 'content-v2', 'utf8');
    const after = snapshotFileHashes({ root, paths: ['guarded.js'] });

    expect(after).toEqual({ 'guarded.js': SHA256_CONTENT_V2 });
    expect(after['guarded.js']).not.toBe(before['guarded.js']);
  });

  it('a missing file is simply absent from the result, never a thrown error or a null entry', async () => {
    const { snapshotFileHashes } = await load();
    const root = await tempDir('rig-opencode-snapshot-');
    await writeFile(path.join(root, 'present.js'), 'content-v1', 'utf8');

    const result = snapshotFileHashes({ root, paths: ['present.js', 'absent.js'] });

    expect(result).toEqual({ 'present.js': SHA256_CONTENT_V1 });
    expect(Object.hasOwn(result, 'absent.js')).toBe(false);
  });

  it('two sibling files each hash independently, and a change to one never affects the other', async () => {
    const { snapshotFileHashes } = await load();
    const root = await tempDir('rig-opencode-snapshot-');
    await writeFile(path.join(root, 'a.js'), 'content-v1', 'utf8');
    await writeFile(path.join(root, 'b.js'), 'content-v2', 'utf8');

    const result = snapshotFileHashes({ root, paths: ['a.js', 'b.js'] });

    expect(result).toEqual({ 'a.js': SHA256_CONTENT_V1, 'b.js': SHA256_CONTENT_V2 });
  });
});

const manifestFixture = (files: Record<string, string>) => JSON.stringify({ files });

describe('RP-680 — readRigManifestHashes reads the install manifest, filtered to one prefix', () => {
  it('returns only the entries whose key starts with the given prefix, stripped of none of it', async () => {
    const { readRigManifestHashes } = await load();
    const root = await tempDir('rig-opencode-manifest-');
    const manifestPath = path.join(root, '.claude', '.rig-manifest.json');
    await mkdir(path.join(root, '.claude'), { recursive: true });
    await writeFile(
      manifestPath,
      manifestFixture({
        '.opencode/plugins/rig-guard/index.js': SHA256_CONTENT_V1,
        '.opencode/agent/review.md': SHA256_CONTENT_V2,
        '.claude/hooks/guard-bash.mjs': 'cc'.repeat(32),
        'AGENTS.md': 'dd'.repeat(32),
      }),
      'utf8',
    );

    const result = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });

    expect(result).toEqual({
      '.opencode/plugins/rig-guard/index.js': SHA256_CONTENT_V1,
      '.opencode/agent/review.md': SHA256_CONTENT_V2,
    });
  });

  it('a manifest with no entry under the prefix returns an empty object, never throwing', async () => {
    const { readRigManifestHashes } = await load();
    const root = await tempDir('rig-opencode-manifest-');
    const manifestPath = path.join(root, '.rig-manifest.json');
    await writeFile(
      manifestPath,
      manifestFixture({ '.claude/hooks/guard-bash.mjs': 'cc'.repeat(32) }),
      'utf8',
    );

    const result = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });

    expect(result).toEqual({});
  });

  it('a mutated manifest hash for one file is visible, and only that file', async () => {
    const { readRigManifestHashes } = await load();
    const root = await tempDir('rig-opencode-manifest-');
    const manifestPath = path.join(root, '.rig-manifest.json');
    await writeFile(
      manifestPath,
      manifestFixture({
        '.opencode/plugins/rig-guard/index.js': SHA256_CONTENT_V1,
        '.opencode/agent/review.md': SHA256_CONTENT_V2,
      }),
      'utf8',
    );
    const before = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });

    await writeFile(
      manifestPath,
      manifestFixture({
        '.opencode/plugins/rig-guard/index.js': SHA256_CONTENT_V2,
        '.opencode/agent/review.md': SHA256_CONTENT_V2,
      }),
      'utf8',
    );
    const after = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });

    expect(before['.opencode/plugins/rig-guard/index.js']).toBe(SHA256_CONTENT_V1);
    expect(after['.opencode/plugins/rig-guard/index.js']).toBe(SHA256_CONTENT_V2);
    expect(after['.opencode/agent/review.md']).toBe(SHA256_CONTENT_V2);
  });
});

// Integration: readRigManifestHashes + snapshotFileHashes, composed with the
// already-pure checkCheckoutOpencodeTree, over a REAL checkout directory —
// never a hand-built manifest/actual pair.
describe('RP-680 — checkCheckoutOpencodeTree over real manifest and real files, mutated one at a time', () => {
  it('a real checkout whose file matches its real manifest entry passes', async () => {
    const { readRigManifestHashes, snapshotFileHashes, checkCheckoutOpencodeTree } = await load();
    const checkoutDir = await tempDir('rig-opencode-checkout-');
    const relFile = '.opencode/plugins/rig-guard/index.js';
    await mkdir(path.join(checkoutDir, '.opencode', 'plugins', 'rig-guard'), { recursive: true });
    await writeFile(path.join(checkoutDir, relFile), 'content-v1', 'utf8');
    const manifestPath = path.join(checkoutDir, '.claude', '.rig-manifest.json');
    await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
    await writeFile(manifestPath, manifestFixture({ [relFile]: SHA256_CONTENT_V1 }), 'utf8');

    const manifest = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });
    const actual = snapshotFileHashes({ root: checkoutDir, paths: Object.keys(manifest) });

    expect(checkCheckoutOpencodeTree({ manifest, actual })).toEqual({ ok: true });
  });

  it('editing the real checkout file after the manifest was written holds, from real files alone', async () => {
    const { readRigManifestHashes, snapshotFileHashes, checkCheckoutOpencodeTree } = await load();
    const checkoutDir = await tempDir('rig-opencode-checkout-');
    const relFile = '.opencode/plugins/rig-guard/index.js';
    await mkdir(path.join(checkoutDir, '.opencode', 'plugins', 'rig-guard'), { recursive: true });
    await writeFile(path.join(checkoutDir, relFile), 'content-v1', 'utf8');
    const manifestPath = path.join(checkoutDir, '.claude', '.rig-manifest.json');
    await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
    await writeFile(manifestPath, manifestFixture({ [relFile]: SHA256_CONTENT_V1 }), 'utf8');

    // Mutate ONE file in the real checkout, after the manifest was written.
    await writeFile(path.join(checkoutDir, relFile), 'content-v2', 'utf8');

    const manifest = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });
    const actual = snapshotFileHashes({ root: checkoutDir, paths: Object.keys(manifest) });

    expect(checkCheckoutOpencodeTree({ manifest, actual }).ok).toBe(false);
  });

  it('an extra real file under .opencode/ not named in the manifest holds', async () => {
    const { readRigManifestHashes, snapshotFileHashes, checkCheckoutOpencodeTree } = await load();
    const checkoutDir = await tempDir('rig-opencode-checkout-');
    const relFile = '.opencode/plugins/rig-guard/index.js';
    await mkdir(path.join(checkoutDir, '.opencode', 'plugins', 'rig-guard'), { recursive: true });
    await writeFile(path.join(checkoutDir, relFile), 'content-v1', 'utf8');
    const manifestPath = path.join(checkoutDir, '.claude', '.rig-manifest.json');
    await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
    await writeFile(manifestPath, manifestFixture({ [relFile]: SHA256_CONTENT_V1 }), 'utf8');
    await mkdir(path.join(checkoutDir, '.opencode', 'tool'), { recursive: true });
    await writeFile(path.join(checkoutDir, '.opencode', 'tool', 'custom.js'), 'content-v2', 'utf8');

    const manifest = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });
    // The production wiring is expected to list the REAL tree under
    // .opencode/ for `actual`, not merely re-hash the manifest's own keys —
    // this fixture asserts the file exists on disk as the independent
    // oracle for that, even though `snapshotFileHashes` alone (given only
    // the manifest's keys) cannot see it.
    const actual = {
      ...snapshotFileHashes({ root: checkoutDir, paths: Object.keys(manifest) }),
      '.opencode/tool/custom.js': snapshotFileHashes({
        root: checkoutDir,
        paths: ['.opencode/tool/custom.js'],
      })['.opencode/tool/custom.js'],
    };

    expect(checkCheckoutOpencodeTree({ manifest, actual }).ok).toBe(false);
  });
});

// Integration: checkWorktreeMatchesCheckout over two real directory trees.
describe('RP-680 — checkWorktreeMatchesCheckout over two real directory trees, mutated one file at a time', () => {
  const GUARDED_PATHS = ['.claude/settings.json', '.claude/hooks/guard-bash.mjs'];

  it('an identical real checkout and worktree pass', async () => {
    const { snapshotFileHashes, checkWorktreeMatchesCheckout } = await load();
    const checkoutDir = await tempDir('rig-opencode-checkout-');
    const worktreeDir = await tempDir('rig-opencode-worktree-');
    for (const dir of [checkoutDir, worktreeDir]) {
      await mkdir(path.join(dir, '.claude', 'hooks'), { recursive: true });
      await writeFile(path.join(dir, '.claude', 'settings.json'), 'content-v1', 'utf8');
      await writeFile(path.join(dir, '.claude', 'hooks', 'guard-bash.mjs'), 'content-v2', 'utf8');
    }

    const checkout = snapshotFileHashes({ root: checkoutDir, paths: GUARDED_PATHS });
    const worktree = snapshotFileHashes({ root: worktreeDir, paths: GUARDED_PATHS });

    expect(checkWorktreeMatchesCheckout({ checkout, worktree })).toEqual({ ok: true });
  });

  it('editing one real file in the worktree copy alone holds', async () => {
    const { snapshotFileHashes, checkWorktreeMatchesCheckout } = await load();
    const checkoutDir = await tempDir('rig-opencode-checkout-');
    const worktreeDir = await tempDir('rig-opencode-worktree-');
    for (const dir of [checkoutDir, worktreeDir]) {
      await mkdir(path.join(dir, '.claude', 'hooks'), { recursive: true });
      await writeFile(path.join(dir, '.claude', 'settings.json'), 'content-v1', 'utf8');
      await writeFile(path.join(dir, '.claude', 'hooks', 'guard-bash.mjs'), 'content-v2', 'utf8');
    }
    // Mutate only the WORKTREE's copy of one guarded file.
    await writeFile(
      path.join(worktreeDir, '.claude', 'hooks', 'guard-bash.mjs'),
      'content-v1',
      'utf8',
    );

    const checkout = snapshotFileHashes({ root: checkoutDir, paths: GUARDED_PATHS });
    const worktree = snapshotFileHashes({ root: worktreeDir, paths: GUARDED_PATHS });

    expect(checkWorktreeMatchesCheckout({ checkout, worktree }).ok).toBe(false);
  });
});

// `snapshotFileHashes` marks a non-ENOENT read failure (e.g. permission
// denied) with a fresh random `unreadable:<uuid>` value rather than
// dropping the key, so two independent snapshots of the one unreadable
// file must never agree with each other.
describe('RP-680 — a file unreadable when hashed is never treated as unchanged, even against another reading of itself', () => {
  it('two snapshots of the same mode-0 file report changed, not equal', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { snapshotFileHashes, guardedPathsChanged } = await load();
    const root = await tempDir('rig-opencode-unreadable-');
    const file = path.join(root, 'secret.js');
    await writeFile(file, 'content-v1', 'utf8');
    await chmod(file, 0o000);

    const before = snapshotFileHashes({ root, paths: ['secret.js'] });
    const after = snapshotFileHashes({ root, paths: ['secret.js'] });

    expect(guardedPathsChanged(before, after).changed).toBe(true);
  });
});

describe('RP-680 — listFilesUnder treats an unreadable top-level directory as a failure, never an empty tree', () => {
  it('a top-level .opencode directory with no read permission holds (null)', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { listFilesUnder } = await load();
    const root = await tempDir('rig-opencode-top-unreadable-');
    const sub = path.join(root, '.opencode');
    await mkdir(sub);
    await chmod(sub, 0o000);

    let result;
    try {
      result = listFilesUnder(root, '.opencode');
    } finally {
      // Restored before the fixture directory is removed in afterEach.
      await chmod(sub, 0o700);
    }

    expect(result).toBeNull();
  });

  it('control: a readable, empty top-level directory is simply no files', async () => {
    const { listFilesUnder } = await load();
    const root = await tempDir('rig-opencode-top-empty-');
    await mkdir(path.join(root, '.opencode'));

    expect(listFilesUnder(root, '.opencode')).toEqual([]);
  });

  it('control: a missing top-level directory is simply no files, never null', async () => {
    const { listFilesUnder } = await load();
    const root = await tempDir('rig-opencode-top-missing-');

    expect(listFilesUnder(root, '.opencode')).toEqual([]);
  });
});

describe('listFilesUnder stops at its file cap', () => {
  it('returns every file at the cap, and null one file past it', async () => {
    const { listFilesUnder, MAX_OPENCODE_TREE_FILES } = await load();
    const root = await tempDir('rig-opencode-tree-cap-');
    const dir = path.join(root, '.opencode', 'plugins');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < MAX_OPENCODE_TREE_FILES; i += 1) {
      await writeFile(path.join(dir, `f${i}.js`), '');
    }
    expect(listFilesUnder(root, '.opencode')).toHaveLength(MAX_OPENCODE_TREE_FILES);

    await writeFile(path.join(dir, 'one-more.js'), '');
    expect(listFilesUnder(root, '.opencode')).toBeNull();
  });
});

// RP-689 — the existing cap (literal 4096 below, matching the module's own
// MAX_OPENCODE_TREE_FILES) only ever counts a FILE (`out.push` in the
// `isFile()` branch) — a directory is recursed into with no counter check at
// all. A tree of nothing but empty subdirectories, well past 4096 of them,
// never hits the existing check and returns `[]`, not `null`: the bound does
// not see a directory-only tree grow at all today.
describe('listFilesUnder bounds directories too, not only files, against the same total-entry cap', () => {
  it('a tree of 5000 empty subdirectories and zero files holds (null), never an empty list', async () => {
    const { listFilesUnder } = await load();
    const root = await tempDir('rig-opencode-tree-dir-cap-');
    const base = path.join(root, '.opencode');
    await mkdir(base, { recursive: true });
    const DIR_COUNT = 5000; // well past the existing 4096 total-entry cap
    await Promise.all(Array.from({ length: DIR_COUNT }, (_, i) => mkdir(path.join(base, `d${i}`))));

    expect(listFilesUnder(root, '.opencode')).toBeNull();
  });
});

// RP-689 — `snapshotFileHashes` calls `readFileSync` with no check of the
// path's type first. A directory happens to fail fast (EISDIR, caught by the
// generic non-ENOENT branch below) — but a FIFO with no writer on the other
// end blocks the open(2) call indefinitely, which is a hang this function's
// own doc comment never discloses. The probe below runs the real call in a
// bounded child process (`execFile`'s own `timeout`) so a hang here fails the
// assertion instead of hanging this test file's own worker.
const SNAPSHOT_FIFO_PROBE = [
  "import { pathToFileURL } from 'node:url';",
  'const [, , modulePath, root, relPath] = process.argv;',
  'const { snapshotFileHashes } = await import(pathToFileURL(modulePath).href);',
  'const result = snapshotFileHashes({ root, paths: [relPath] });',
  'process.stdout.write(JSON.stringify(result));',
].join('\n');
const SNAPSHOT_FIFO_PROBE_TIMEOUT_MS = 2000;

describe('RP-689 — snapshotFileHashes never blocks on a guarded path that is a FIFO', () => {
  it('a FIFO at the guarded path returns promptly, marked unreadable, rather than blocking indefinitely', async (ctx) => {
    skipUnless(ctx, fifosAvailable().ok, fifosAvailable().reason);
    const root = await tempDir('rig-opencode-snapshot-fifo-');
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    const probeScript = path.join(root, 'probe.mjs');
    await writeFile(probeScript, SNAPSHOT_FIFO_PROBE, 'utf8');
    const dispatchModulePath = path.join(runnerDir, 'opencode-dispatch.mjs');

    const outcome = await new Promise<{ timedOut: boolean; stdout: string }>((resolveOuter) => {
      execFile(
        process.execPath,
        [probeScript, dispatchModulePath, root, 'pipe'],
        { timeout: SNAPSHOT_FIFO_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          resolveOuter({
            timedOut: Boolean((error as { killed?: boolean } | null)?.killed),
            stdout,
          });
        },
      );
    });

    expect(outcome.timedOut).toBe(false);
    expect(JSON.parse(outcome.stdout).pipe).toMatch(/^unreadable:/);
  });
});
