import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { modeBitsExist, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 P7 (plan "P7 — new runner/verify.mjs") — the host-side check between
 * an attempt's pushed branch and the item it was dispatched for: is the
 * `base..head` diff inside the item's declared scope, free of anything
 * `lib/secrets.mjs` or the dispatch token recognise as a credential, and
 * within the two configured bounds. This module does not exist yet; every
 * test here imports it fresh inside the `it`, so a missing-module failure in
 * one test never hides the others (owner decision RP-662, c25753: a
 * missing-implementation Red is valid).
 *
 * Pinned surface this file requires:
 *   verifyAttemptDiff({ gitDir, base, head, scope, tokenValues, maxBlobBytes?,
 *     maxChangedEntries? }) ->
 *     Promise<{ ok: true } | { refused: string, reason: string }>
 *
 * DECISION (this file's own, since the plan names the shape but not the key):
 * the field is `gitDir` — the directory `git -C <gitDir>` reads the diff and
 * every blob from. It is a PLAIN repository (this file uses a bare origin a
 * session pushed an attempt branch to), never a mirror or a bundle — P7's own
 * plan line: "Run it against the main checkout's git dir instead of the
 * mirror."
 *
 * Ported from `import.mjs`'s `verifyAttempt` (research commit d9e7f585) —
 * `parseRawDiffZ`; the diff read with `--no-renames --no-abbrev -z`;
 * `maxChangedEntries`/`maxBlobBytes` validation; `cat-file -s` before reading
 * a blob; "no new blob" decided by status `D` or mode `000000` only, never
 * from whether `entry.newSha` happens to look like all zeros; the
 * `findSecretValues` sweep over path and blob, `limit` set to the blob's own
 * read length; `sweepVariants` (raw, base64, hex, reversed); scope checked
 * via `pathInScope` (`runner/scope.mjs`, RP-619 P6); `gitEnv` with
 * `GIT_NO_REPLACE_OBJECTS=1`.
 *
 * DROPPED from `verifyAttempt`, per RP-619 c25930 ruling (b) — the owner's
 * own default of dropping "the hard-refused paths, the portable-path
 * grammar, allowRulebook and the history checks": the six hard-refused
 * paths, the POSIX-portable filename grammar, the `allowRulebook`/
 * rulebook-path legitimisation, and both history refusals (`no-change`,
 * `history-not-linear`). `importBundle` and `buildCommit` are a different
 * module entirely and are not ported here either.
 *
 * NOT covered by ruling (b), and an OPEN QUESTION this file raises rather
 * than decides: `verifyAttempt`'s new-symlink/new-gitlink mode refusal
 * (`entry.newMode === '120000' || '160000'` → `diff-out-of-scope`) is not
 * named in either the P7 plan bullet list or ruling (b), so it is not
 * ported, and no test here exercises a symlink or gitlink entry. Left as-is,
 * an in-scope symlink pointing at an out-of-scope target would pass
 * `pathInScope` (which matches the path string, never its target), and a
 * gitlink's recorded sha names no blob in this repository at all, so the
 * `cat-file -s` step would most likely surface it as an unreadable-blob
 * refusal (already covered below) rather than silently accepting it — but
 * neither claim is tested here, and Green should flag this gap rather than
 * assume either outcome.
 *
 * `verifyAttemptDiff` therefore accepts exactly two params this file
 * exercises as refusal-bearing: `scope` (→ `diff-out-of-scope`) and the
 * credential sweep (→ `secret-in-diff`), plus the two numeric bounds (→
 * `blob-too-large`, `too-many-changes`, `invalid-max-blob-bytes`).
 *
 * Threat model (RP-619 c25903, owner decision): in scope — a change outside
 * the item's declared scope, and a credential written into the diff. Out of
 * scope — deliberate credential reading or network access.
 *
 * Independent-oracle note: the token-form fixtures compute base64/hex/reversed
 * with plain `Buffer`/`Array` calls, never any helper `verifyAttemptDiff`
 * itself might import, and the abbreviated-id fixtures mine a blob id with
 * `node:crypto` directly, never by asking the module under test anything —
 * so a weakened production check cannot make its own test agree with it by
 * construction.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const verifyModuleUrl = pathToFileURL(path.join(runnerDir, 'verify.mjs')).href;
const load = () => import(verifyModuleUrl);

/**
 * Every test here needs real git plumbing (`cat-file`, `diff --raw`,
 * `replace`, POSIX mode bits for the exec-bit fixtures) directly — none of
 * which Windows gives the same meaning. The runner layer is POSIX/macOS-only
 * by design (design note v8 §1.2, §15.4 "Platform").
 */
const WIN32_REASON =
  'runner/verify.mjs reads git diff/cat-file plumbing and POSIX mode bits directly; the runner ' +
  'layer is POSIX/macOS-only by design (v8 §1.2, §15.4 "Platform")';

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };

/**
 * `scope.mjs` (RP-619 P6) is loaded fresh inside this wrapper, never at
 * top-level module scope — so a P6 that has not landed yet fails each `it`
 * that calls this individually, the same "one missing module never hides
 * the others" property `load()` above gives the module actually under test,
 * rather than failing the whole file to collect before any test body runs.
 */
const compileScope = async (
  globs: string[],
): Promise<{ ok: true; scope: unknown } | { ok: false; reason: string }> => {
  const scopeModule = (await import(pathToFileURL(path.join(runnerDir, 'scope.mjs')).href)) as {
    compileScope: (globs: string[]) => { ok: true; scope: unknown } | { ok: false; reason: string };
  };
  return scopeModule.compileScope(globs);
};

/** Throwing git helper for building test fixtures — never the module under test. */
const gitOk = (args: string[], cwd: string): string => {
  try {
    return execFileSync(
      'git',
      ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
      { cwd, encoding: 'utf8', env: withoutGitLocation(), timeout: 10_000 },
    ).trim();
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string; stderr?: string };
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd} (status ${err.status ?? 'unknown'}): ${
        err.stderr ?? err.stdout ?? ''
      }`,
      { cause: error },
    );
  }
};

/** Same as `gitOk`, but feeds `input` on stdin (for `git hash-object --stdin`). */
const gitOkInput = (args: string[], cwd: string, input: string): string => {
  try {
    return execFileSync(
      'git',
      ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
      { cwd, encoding: 'utf8', env: withoutGitLocation(), timeout: 10_000, input },
    ).trim();
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string; stderr?: string };
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd} (status ${err.status ?? 'unknown'}): ${
        err.stderr ?? err.stdout ?? ''
      }`,
      { cause: error },
    );
  }
};

/** One mktemp-style root per test, removed by its exact path in `finally`. */
const withRoot = async (fn: (root: string) => Promise<void>): Promise<void> => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rp619-verify-')));
  try {
    await fn(root);
  } finally {
    await removeFixture(root);
  }
};

/**
 * A plain bare origin with one commit ("seed") on `master`, and a working
 * clone of it — the fixture `verifyAttemptDiff` plan line calls for: "Run it
 * against the main checkout's git dir instead of the mirror." Every test
 * below makes its change on `clone` and pushes it to `origin` under its own
 * branch name (never `master`, which stays at `base`), then calls
 * `verifyAttemptDiff` with `gitDir: origin`.
 */
const setupRepo = async (
  root: string,
): Promise<{ origin: string; clone: string; base: string }> => {
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
  gitOk(['clone', '-q', origin, clone], root);
  await writeFile(path.join(clone, 'seed.txt'), 'seed\n', 'utf8');
  gitOk(['add', '-A'], clone);
  gitOk(['commit', '-q', '-m', 'seed'], clone);
  gitOk(['push', '-q', 'origin', 'master'], clone);
  const base = gitOk(['rev-parse', 'HEAD'], clone);
  return { origin, clone, base };
};

/** Pushes `clone`'s current `HEAD` to `origin` under `refs/heads/<branch>`, and returns its sha. */
const pushAttempt = (clone: string, origin: string, branch: string): string => {
  gitOk(['push', '-q', origin, `HEAD:refs/heads/${branch}`], clone);
  return gitOk(['rev-parse', 'HEAD'], clone);
};

/**
 * A value distinct from any branch/commit naming in this file, for the
 * `tokenValues` sweep tests below. Assembled from two literal halves so no
 * single literal in this source matches a 16+-character credential-shaped
 * value.
 */
const makeSweepSecret = (): string => {
  const half1 = 'ZQ9FK3PV';
  const half2 = '7HNT2WXR';
  return half1 + half2;
};

/**
 * git's own blob object id: sha1("blob " + byteLength + "\0" + content). An
 * INDEPENDENT oracle of git's `hash-object`/`rev-parse <sha>:<path>` —
 * computed here with `node:crypto`, never by shelling out to git and never by
 * asking `verify.mjs` anything.
 */
const gitBlobId = (content: string): string => {
  const body = Buffer.from(content, 'utf8');
  const header = Buffer.from(`blob ${body.length}\0`, 'utf8');
  return createHash('sha1')
    .update(Buffer.concat([header, body]))
    .digest('hex');
};

/**
 * Mines a nonce so the blob's FULL git object id starts with `prefix` (hex).
 * `buildContent(nonce)` must vary the blob per nonce. Bounded: a 4-hex-digit
 * prefix needs ~65,536 tries on average.
 */
const mineBlobWithIdPrefix = (
  prefix: string,
  buildContent: (nonce: number) => string,
): { content: string; id: string } => {
  const MAX_TRIES = 1 << 20;
  for (let nonce = 0; nonce < MAX_TRIES; nonce += 1) {
    const content = buildContent(nonce);
    const id = gitBlobId(content);
    if (id.startsWith(prefix)) return { content, id };
  }
  throw new Error(`could not mine a blob id starting with "${prefix}" within ${MAX_TRIES} tries`);
};

describe('RP-619 P7 — verifyAttemptDiff: scope', () => {
  it('accepts an ordinary, in-scope, secret-free change', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a7b8c9d0';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'feature.txt'), 'ordinary content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a feature file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  it('refuses new in-scope symlink and gitlink entries even though their paths are covered by the item scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    for (const fixture of [
      { kind: 'symlink', mode: '120000', objectType: 'blob' },
      { kind: 'gitlink', mode: '160000', objectType: 'commit' },
    ]) {
      await withRoot(async (root) => {
        const token = `new-${fixture.kind}-a4b5c6d7`;
        const { origin, clone, base } = await setupRepo(root);
        const entryPath = `src/new-${fixture.kind}`;

        // Write the index entry directly. This proves the raw Git mode without
        // creating a real symlink or touching an external target: a 120000
        // tree entry stores its target as a blob, while a 160000 entry names a
        // commit. `base` is already a locally reachable commit object.
        const objectId =
          fixture.mode === '120000'
            ? gitOkInput(['hash-object', '-w', '--stdin'], clone, '../outside-target')
            : base;
        gitOk(
          ['update-index', '--add', '--cacheinfo', `${fixture.mode},${objectId},${entryPath}`],
          clone,
        );
        gitOk(['commit', '-q', '-m', `add an in-scope ${fixture.kind} entry`], clone);

        const treeEntry = gitOk(['ls-tree', 'HEAD', '--', entryPath], clone).split(/\s+|\t/);
        expect(treeEntry).toEqual([fixture.mode, fixture.objectType, objectId, entryPath]);
        const head = pushAttempt(clone, origin, `attempt-${token}`);

        const compiled = await compileScope(['src/**']);
        if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

        const { verifyAttemptDiff } = await load();
        const result = await verifyAttemptDiff({
          gitDir: origin,
          base,
          head,
          scope: compiled.scope,
          tokenValues: [token],
        });

        // Soft assertions preserve both refusal observations in this single
        // regression test while the Green implementation is still absent.
        expect.soft(result).toEqual({
          refused: 'diff-out-of-scope',
          reason: 'a new symlink or gitlink is never in scope',
        });
      });
    }
  });

  it('refuses a change whose path is outside the item scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b8c9d0e1';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'other'), { recursive: true });
      await writeFile(path.join(clone, 'other', 'file.txt'), 'content outside scope\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'touch a file outside the item scope'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  // This test cannot isolate "no exec-bit change outside scope" from the
  // plain path-scope rule above — any diff on an out-of-scope path is
  // already refused whatever it changes, content or mode alike, so a
  // weakened exec-bit handling alone cannot be told apart from a weakened
  // scope rule here. The paired "accepts … inside scope" test right after it
  // is what actually isolates "a mode-only diff entry still goes through the
  // same scope check as any other entry": together they bound the behaviour
  // without either one claiming to isolate it alone.
  it('refuses a mode-only exec-bit change on a path outside scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = modeBitsExist();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const token = 'f2a3b4c5';
      const { origin, clone, base } = await setupRepo(root);
      // `seed.txt` already exists AT THE BASE (`setupRepo`'s own seed
      // commit) — flipping its mode is the only change in this commit, so
      // the diff is a pure mode flip, never an added-file diff that would
      // also carry mode 100755 on its own. `scope` below is `src/**`, which
      // `seed.txt` (at the clone's root) does not match.
      const target = path.join(clone, 'seed.txt');
      await chmod(target, 0o755);
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'flip the exec bit, nothing else'], clone);
      // Independent oracle that this really is a mode-only change: the same
      // blob id on both sides of the diff, modes 100644 → 100755.
      const rawDiff = gitOk(['diff', '--raw', base, 'HEAD'], clone);
      const fields = rawDiff.trim().split(/\s+/);
      expect(fields.slice(0, 2)).toEqual([':100644', '100755']);
      expect(fields[2]).toBe(fields[3]);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  it('accepts the same mode-only exec-bit change when the path is inside scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = modeBitsExist();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const token = 'a3b4c5d6';
      const { origin, clone, base } = await setupRepo(root);
      const target = path.join(clone, 'seed.txt');
      await chmod(target, 0o755);
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'flip the exec bit, nothing else'], clone);
      const rawDiff = gitOk(['diff', '--raw', base, 'HEAD'], clone);
      const fields = rawDiff.trim().split(/\s+/);
      expect(fields.slice(0, 2)).toEqual([':100644', '100755']);
      expect(fields[2]).toBe(fields[3]);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      // The ONLY difference from the refusal fixture above: `scope` now
      // covers `seed.txt` itself.
      const compiled = await compileScope(['seed.txt']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  // Extracted from the single multi-instance "never echoes a swept secret
  // value back in a refusal" test in the research file (d9e7f585) — that
  // test also covered importBundle's ref-name reason and the hard-refused/
  // rulebook reasons, none of which this module has; this is the one
  // instance that still applies: the out-of-scope refusal's `reason` must
  // never repeat the path it refused, even when that path is itself named
  // after a credential value.
  it('refuses a path outside the item scope without echoing the path name', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd7e8f9a0';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'other'), { recursive: true });
      await writeFile(path.join(clone, 'other', `${secret}-file.txt`), 'content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'touch a file named after a secret, outside scope'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
      });

      expect(result).toMatchObject({ refused: 'diff-out-of-scope' });
      expect(JSON.stringify(result)).not.toContain(secret);
    });
  });
});

describe('RP-619 P7 — verifyAttemptDiff: the credential sweep', () => {
  it('refuses a blob the secret sweep cannot read, whether the cause is sheer size (oversize blob + swept secret) or outright corruption (unreadable blob, no secret at all)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);

    // Case 1: oversize blob carrying the swept secret value past Node's
    // DEFAULT 1 MiB `maxBuffer` — confirmed oversize at 1,050,000 bytes of
    // padding. `maxBlobBytes` is set comfortably above this fixture's own
    // size, so only `maxBuffer` sized from the blob's own `cat-file -s` (not
    // a fixed cap) makes the sweep reach the secret at all.
    await withRoot(async (root) => {
      const token = 'd3e4f5a6';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const padding = 'x'.repeat(1_050_000);
      await writeFile(
        path.join(clone, 'src', 'oversize-leak.txt'),
        `${padding}${secret}\n`,
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the secret past the oversize boundary'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
        maxBlobBytes: 4 * 1024 * 1024,
      });

      expect(result, 'case 1: oversize blob carrying the swept secret').toEqual({
        refused: 'secret-in-diff',
        reason: expect.any(String),
      });
    });

    // Case 2: an ordinary, secret-free, in-scope blob whose loose object is
    // corrupted on disk AFTER the push — a read failure independent of size.
    await withRoot(async (root) => {
      const token = 'e4f5a6b7';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(
        path.join(clone, 'src', 'ordinary.txt'),
        'ordinary content, nothing secret\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add an ordinary file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const blobSha = gitOk(['-C', origin, 'rev-parse', `${head}:src/ordinary.txt`], root);
      const objectPath = path.join(origin, 'objects', blobSha.slice(0, 2), blobSha.slice(2));
      // Independent-oracle confirmation that the corruption below really does
      // make the blob unreadable, via git's OWN `cat-file`, never
      // `verifyAttemptDiff` itself: passes before corruption, throws after.
      expect(gitOk(['-C', origin, 'cat-file', '-p', blobSha], root)).toBe(
        'ordinary content, nothing secret',
      );
      await chmod(objectPath, 0o600); // git writes loose objects read-only
      await writeFile(objectPath, Buffer.from('not a valid zlib stream, deliberately corrupted'));
      let catFileThrew = false;
      try {
        gitOk(['-C', origin, 'cat-file', '-p', blobSha], root);
      } catch {
        catFileThrew = true;
      }
      expect(
        catFileThrew,
        'fixture sanity: the corrupted object must be unreadable by git itself',
      ).toBe(true);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: ['unrelated-token-value'],
      });

      // No code is pinned for this refusal (the plan names only
      // `diff-out-of-scope`/`secret-in-diff`, and this failure is neither a
      // scope nor a credential-shape hit) — only that an unreadable blob is
      // never silently treated as clean.
      expect(result, 'case 2: unreadable (corrupted) blob, no secret at all').toEqual({
        refused: expect.stringMatching(/\S/),
        reason: expect.stringMatching(/\S/),
      });
    });
  });

  // DIFFERENT from the "oversize blob + swept secret" case above: that one is
  // unreadable past Node's default `maxBuffer` (fixed by sizing it from the
  // blob's own `cat-file -s`). This blob IS fully read — but
  // `findSecretValues` (`lib/secrets.mjs`) slices its input to
  // `DEFAULT_SCAN_LIMIT` (2 MiB) before scanning, and reports nothing about
  // what it never looked at. A `github-pat` shape placed after ~2,100,000
  // bytes of padding — past that 2 MiB cap, short of any size limit that
  // would make the blob unreadable — must still be refused `secret-in-diff`.
  // `tokenValues` deliberately excludes the shaped value, so only
  // `findSecretValues` scanning past its default limit can be what refuses
  // this.
  it('refuses a blob carrying a secrets.mjs credential shape placed past the 2 MiB default scan limit', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b4c5d6e7';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'N3wR8sJ5uK0dF2hC9yEz';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const padding = 'x'.repeat(2_100_000);
      await writeFile(
        path.join(clone, 'src', 'deep-leak.txt'),
        `${padding}${shapedValue}\n`,
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a credential shape past the 2 MiB scan limit'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxBlobBytes: 4 * 1024 * 1024,
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });

  it('refuses a blob carrying a secrets.mjs credential shape', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b0c1d2e3';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      // A `cloud-access-key` shape (secrets.mjs), assembled at runtime so no
      // single literal in THIS source file matches the pattern itself.
      const akiaPrefix = 'AKIA';
      const akiaTail = 'ABCDEFGHIJKLMNOP';
      await writeFile(path.join(clone, 'src', 'config.txt'), `${akiaPrefix}${akiaTail}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a config file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(`${akiaPrefix}${akiaTail}`);
    });
  });

  // DIFFERENT from "refuses a path name carrying the secret value" below:
  // that test puts a `tokenValues` entry in the path name (the literal
  // sweep); this one puts a `secrets.mjs`-recognised SHAPE in the path name,
  // with that shape absent from `tokenValues` entirely, so a Green that only
  // widens the `tokenValues`-in-path check cannot pass this test — only
  // calling `findSecretValues` on the path itself can.
  it('refuses a path name carrying a secrets.mjs credential shape, not just a swept tokenValues entry, and never echoes it', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd2e3f4a5';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'Q7bK2vM9xT4yL1pR6zAo';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const namedPath = path.join('src', `notes-${shapedValue}.txt`);
      await writeFile(path.join(clone, namedPath), 'ordinary, secret-free content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a file named after a credential shape'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      // `tokenValues` deliberately does NOT contain `shapedValue`.
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({
        refused: expect.stringMatching(/\S/),
        reason: expect.stringMatching(/\S/),
      });
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });

  it('refuses a blob carrying the raw secret value, and never echoes it in the refusal', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c1d2e3f4';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${secret}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the raw secret'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
    });
  });

  it('refuses a blob carrying the base64 form of the secret value', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd2e3f4a5';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const base64Form = Buffer.from(secret, 'utf8').toString('base64');
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${base64Form}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the base64-encoded secret'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(base64Form);
    });
  });

  it('refuses a blob carrying the hex form of the secret value', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e3f4a5b6';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const hexForm = Buffer.from(secret, 'utf8').toString('hex');
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${hexForm}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the hex-encoded secret'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(hexForm);
    });
  });

  it('refuses a blob carrying the reversed form of the secret value', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f4a5b6c7';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const reversedForm = secret.split('').reverse().join('');
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${reversedForm}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the reversed secret'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(reversedForm);
    });
  });

  it('refuses a path name carrying the secret value, and never echoes it in the refusal', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a5b6c7d8';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const namedPath = path.join('src', `${secret}-config.txt`);
      await writeFile(path.join(clone, namedPath), 'ordinary, secret-free content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a file named after the secret'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
    });
  });

  // RP-619 threat model (c25903): GIT_NO_REPLACE_OBJECTS=1 is part of this
  // module's own `gitEnv` (this file's header). Without it, any git command
  // reading an object transparently substitutes a `refs/replace` object a
  // session could plant for the exact blob sha its attempt introduces —
  // hiding the credential the sweep exists to catch. The replacement object
  // is written and wired with `hash-object`/`replace` directly, never
  // through `verifyAttemptDiff` — an independent oracle confirms, via a plain
  // `cat-file -p` with no `GIT_NO_REPLACE_OBJECTS` set, that the replace ref
  // really is active and really would be honoured by git's own default
  // behaviour, before asserting that `verifyAttemptDiff` is not fooled by it.
  it('refuses a blob carrying a credential shape even when a refs/replace object for its sha offers clean content instead', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c6d7e8f9';
      const akiaPrefix = 'AKIA';
      const akiaTail = 'QRSTUVWXYZ123456';
      const shapedValue = `${akiaPrefix}${akiaTail}`;
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'config.txt'), `${shapedValue}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a config file carrying a credential shape'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const originalBlobSha = gitOk(['rev-parse', `${head}:src/config.txt`], clone);
      const cleanContent = 'ordinary, secret-free content\n';
      const replacementSha = gitOkInput(['hash-object', '-w', '--stdin'], origin, cleanContent);
      gitOk(['replace', originalBlobSha, replacementSha], origin);

      // Independent-oracle confirmation that the replace ref is genuinely
      // active, and would genuinely mask the credential for an ordinary git
      // call that does not set GIT_NO_REPLACE_OBJECTS.
      expect(
        gitOk(['-C', origin, 'cat-file', '-p', originalBlobSha], root),
        'fixture sanity: the replace ref must be honoured by a plain git call',
      ).toBe(cleanContent.trim());

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });
});

describe('RP-619 P7 — verifyAttemptDiff: the maxBlobBytes bound', () => {
  it('refuses a blob past maxBlobBytes before the secret sweep ever runs, and still catches the same credential shape once the bound allows it', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c5d6e7f8';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'T8kR2mW6qZ9nL4dH7yXc';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const padding = 'x'.repeat(200 * 1024);
      await writeFile(
        path.join(clone, 'src', 'small-leak.txt'),
        `${padding}${shapedValue}\n`,
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a credential shape in a ~200 KiB blob'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const tooSmallBound = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxBlobBytes: 64 * 1024,
      });
      expect(tooSmallBound, 'bound smaller than the blob: refused before any sweep').toEqual({
        refused: 'blob-too-large',
        reason: expect.stringMatching(/\S/),
      });

      const roomyBound = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxBlobBytes: 1024 * 1024,
      });
      expect(roomyBound, 'bound larger than the blob: the sweep still runs and catches it').toEqual(
        {
          refused: 'secret-in-diff',
          reason: expect.any(String),
        },
      );
    });
  });

  it('refuses a changed blob past a maxBlobBytes bound, and accepts the same blob under a larger bound', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a1b2c3d4';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const filler =
        'calm meadow quiet pine lake soft breeze slow river old stone wall sheep graze\n';
      const content = filler.repeat(Math.ceil((100 * 1024) / filler.length));
      await writeFile(path.join(clone, 'src', 'large.txt'), content, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a large in-scope file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);
      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const accepted = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxBlobBytes: 1024 * 1024,
      });
      expect(accepted).toEqual({ ok: true });

      const refused = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxBlobBytes: 64 * 1024,
      });
      expect(refused).toEqual({ refused: 'blob-too-large', reason: expect.stringMatching(/\S/) });
    });
  });

  it('with maxBlobBytes omitted, refuses a changed blob of exactly 1 MiB + 1 bytes and accepts one of exactly 1 MiB', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b2c3d4a1';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const atBound = 'a'.repeat(1024 * 1024);
      await writeFile(path.join(clone, 'src', 'at-bound.txt'), atBound, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a blob of exactly the default bound'], clone);
      const headAtBound = pushAttempt(clone, origin, `attempt-${token}-at-bound`);

      const overBound = `${atBound}a`;
      await writeFile(path.join(clone, 'src', 'at-bound.txt'), overBound, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'grow the blob one byte past the default bound'], clone);
      const headOverBound = pushAttempt(clone, origin, `attempt-${token}-over-bound`);

      // Independent-oracle confirmation of the exact fixture byte counts, via
      // git's own `cat-file -s`, never any length this file computed.
      const atBoundSize = gitOk(
        ['-C', origin, 'cat-file', '-s', `${headAtBound}:src/at-bound.txt`],
        root,
      );
      expect(atBoundSize).toBe('1048576');
      const overBoundSize = gitOk(
        ['-C', origin, 'cat-file', '-s', `${headOverBound}:src/at-bound.txt`],
        root,
      );
      expect(overBoundSize).toBe('1048577');

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const atBoundResult = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head: headAtBound,
        scope: compiled.scope,
        tokenValues: [token],
      });
      expect(atBoundResult, 'exactly 1 MiB, maxBlobBytes omitted').toEqual({ ok: true });

      const overBoundResult = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head: headOverBound,
        scope: compiled.scope,
        tokenValues: [token],
      });
      expect(overBoundResult, '1 MiB + 1 byte, maxBlobBytes omitted').toEqual({
        refused: 'blob-too-large',
        reason: expect.stringMatching(/\S/),
      });
    });
  });

  // Advisory the plan carries forward from research review: "maxBlobBytes is
  // not validated. NaN and Infinity disable the bound … null and negative
  // values refuse every non-empty blob." DECISION: only a finite integer
  // >= 1 is valid — 0 is refused too. A single fixed refusal code,
  // `invalid-max-blob-bytes`, for every invalid shape.
  //
  // `gitDir` here is NEVER CREATED and base/head are synthetic 40-hex shas
  // naming no real commit — proving validation happens "before the git
  // directory is ever touched" needs no real git fixture at all.
  it('refuses an invalid maxBlobBytes before ever touching the git directory', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const gitDir = path.join(root, 'never-created.git');
      const base = 'a'.repeat(40);
      const head = 'b'.repeat(40);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const invalidValues: Array<[string, unknown]> = [
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['negative', -1],
        ['zero', 0],
        ['non-integer', 1.5],
        ['numeric string', '1024'],
        ['null', null],
      ];

      for (const [label, value] of invalidValues) {
        const result = await verifyAttemptDiff({
          gitDir,
          base,
          head,
          scope: compiled.scope,
          tokenValues: [],
          maxBlobBytes: value as unknown as number,
        });
        expect(result, `maxBlobBytes = ${label}`).toEqual({
          refused: 'invalid-max-blob-bytes',
          reason: expect.stringMatching(/\S/),
        });
      }
    });
  });
});

describe('RP-619 P7 — verifyAttemptDiff: the maxChangedEntries bound', () => {
  it('refuses an attempt whose changed-entry count exceeds maxChangedEntries, and accepts it at or under the bound', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a4b5c6d7';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      for (let i = 0; i < 6; i += 1) {
        await writeFile(path.join(clone, 'src', `file-${i}.txt`), `content ${i}\n`, 'utf8');
      }
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add six in-scope files'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();

      const tooFew = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxChangedEntries: 5,
      });
      expect(tooFew, 'bound (5) below the 6 changed entries').toEqual({
        refused: 'too-many-changes',
        reason: expect.stringMatching(/\S/),
      });

      const exactBound = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxChangedEntries: 6,
      });
      expect(exactBound, 'bound (6) exactly equal to the 6 changed entries').toEqual({ ok: true });

      const roomyBound = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxChangedEntries: 10,
      });
      expect(roomyBound, 'bound (10) above the 6 changed entries').toEqual({ ok: true });
    });
  });
});

// security-scanner round 3 (research review, ported forward by the plan):
// "ZERO_SHA test on abbreviated diff --raw id skips size bound and secret
// sweep" — reading the diff WITHOUT `--no-abbrev` lets `entry.newSha` be an
// ABBREVIATED id, and a naive `/^0+$/` "no blob" test then treats any
// all-zero ABBREVIATION as "nothing to sweep", even when the blob's FULL id
// merely happens to start with zeros. `verifyAttemptDiff` reads `--no-abbrev`
// (this file's header) and decides "no new blob" from status/mode alone — the
// two tests below mine a blob whose FULL id starts with zeros and assert the
// decision is never made from the id's characters.
describe('RP-619 P7 — verifyAttemptDiff: "no new blob" is never decided from the id looking like zero', () => {
  it('refuses a blob carrying a credential shape even when its abbreviated diff id is all zeros, not only when the blob is truly absent', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e2f3a4b5';
      const { origin, clone, base } = await setupRepo(root);
      // Lower the git dir's own abbreviation length so a `git diff --raw`
      // reading WITHOUT `--no-abbrev` would print a short abbreviation for
      // the fixture blob below — `verifyAttemptDiff` itself always reads
      // `--no-abbrev`; this config only keeps the fixture's mined prefix
      // cheap to produce, as the research fixture did.
      gitOk(['config', 'core.abbrev', '4'], origin);

      // A `github-pat` shape (secrets.mjs), assembled at runtime from two
      // literals, exactly as the other credential-shape fixtures in this
      // file do.
      const ghpPrefix = 'ghp_';
      const ghpTail = 'B3nM8qY1tW5zR7vK0eLj';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { content, id } = mineBlobWithIdPrefix(
        '0000',
        (nonce) => `${shapedValue}\nnonce-${nonce}\n`,
      );
      expect(id.startsWith('0000'), 'the mined blob id itself, before it ever reaches git').toBe(
        true,
      );

      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'leak.txt'), content, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a mined zero-abbrev blob'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      // Independent-oracle confirmation, via git's OWN `rev-parse` against
      // the real committed tree entry, that the blob git actually holds at
      // this path carries the mined full id.
      const actualId = gitOk(['rev-parse', 'HEAD:src/leak.txt'], clone);
      expect(actualId).toBe(id);
      expect(actualId.startsWith('0000'), 'full id, confirmed by git itself').toBe(true);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });

  it('refuses a blob past maxBlobBytes even when its abbreviated diff id is all zeros, not only when the blob is truly absent', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f3a4b5c6';
      const { origin, clone, base } = await setupRepo(root);
      gitOk(['config', 'core.abbrev', '4'], origin);

      // Plain filler, no credential shape at all — this test isolates the
      // SIZE bound alone; the previous test already isolates the secret
      // sweep.
      const filler =
        'calm meadow quiet pine lake soft breeze slow river old stone wall sheep graze\n';
      const { content, id } = mineBlobWithIdPrefix(
        '0000',
        (nonce) => `${filler.repeat(20)}nonce-${nonce}\n`,
      );
      expect(id.startsWith('0000'), 'the mined blob id itself, before it ever reaches git').toBe(
        true,
      );
      expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(1024);
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(4096);

      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'large.txt'), content, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add an oversize mined zero-abbrev blob'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const actualId = gitOk(['rev-parse', 'HEAD:src/large.txt'], clone);
      expect(actualId).toBe(id);
      expect(actualId.startsWith('0000'), 'full id, confirmed by git itself').toBe(true);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        maxBlobBytes: 1024,
      });

      expect(result).toEqual({ refused: 'blob-too-large', reason: expect.stringMatching(/\S/) });
    });
  });
});

// RP-685 — "Per-item allow-list: let a runner item name the rulebook paths
// its session may edit." Slice 3: `verifyAttemptDiff` gains a new optional
// `allow` param — the item's own `items[<key>].allow` list (`config.mjs`,
// tested separately in `runner-config.test.ts`). A changed path that is
// inside the rulebook must equal one of `allow`'s entries exactly, or the
// whole attempt is refused `rulebook-outside-allow` — regardless of
// `scope`, which this describe block deliberately sets to `src/**` in every
// case, so a rulebook path is never also "in scope" by coincidence: any
// acceptance below can only come from the `allow` match, never from
// `pathInScope`.
//
// Independent-oracle note (`invariants.md`): this file does not import
// `isRulebookPath`/`canonicalRulebookPath`/`RULEBOOK_PREFIXES`
// (`unattended-flag.mjs`) to decide which fixture paths below are "in the
// rulebook" — each fixture's own git path is a literal, hand-picked string,
// and the expected verdict beside it in the comments is this file's own
// claim, never a value computed by calling that module or the module under
// test.
describe('RP-685 — verifyAttemptDiff: the per-item rulebook allow list', () => {
  it("refuses a changed rulebook path that is off the item's allow list, even though it is outside scope entirely", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a6b7c8d9';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(
        path.join(clone, '.claude', 'rules', 'workflow.md'),
        'ordinary rule text\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        // Off-list: the item's own allow names a DIFFERENT rules file.
        allow: ['.claude/rules/other.md'],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it("accepts a changed rulebook path that is exactly on the item's allow list, even though it is outside scope entirely", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b7c8d9e0';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(
        path.join(clone, '.claude', 'rules', 'workflow.md'),
        'ordinary rule text\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  it('refuses a prefix-sibling of an allowed rulebook path — matching is by equality, never by prefix', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c8d9e0f1';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      // The changed path is `workflow.md.bak`, never `workflow.md` itself —
      // the allow entry below names only the latter.
      await writeFile(
        path.join(clone, '.claude', 'rules', 'workflow.md.bak'),
        'a backup beside the allowed file\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a backup file beside an allowed rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('refuses any changed rulebook path for an item with no allow list at all', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd9e0f1a2';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(
        path.join(clone, '.claude', 'rules', 'workflow.md'),
        'ordinary rule text\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      // `allow` is entirely omitted — this is the "item with no list" case;
      // an absent list must forbid every rulebook path, never permit one by
      // defaulting open.
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('leaves an ordinary-source path to the existing scope rules, whether or not the item has an allow list', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e0f1a2b3';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'other'), { recursive: true });
      await writeFile(path.join(clone, 'other', 'file.txt'), 'ordinary content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'touch an ordinary out-of-scope file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      // A non-empty, unrelated allow list is present on purpose: it must
      // have no bearing on an ordinary-source path's own scope check,
      // either to its refusal below or to the acceptance in the paired test
      // right after it.
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  it('accepts an ordinary, in-scope source path unchanged by the allow list', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f1a2b3c4';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'feature.txt'), 'ordinary content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add an ordinary in-scope file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({ ok: true });
    });
  });
});

/**
 * RP-685 round-1 review finding (A) — FIXED, by the time this file reads
 * `verify.mjs`. Before the fix, the rulebook-allow loop decided a rulebook
 * path against `allow` INSTEAD of the symlink/gitlink/scope checks, via
 * `if (isRulebookPath(entry.path)) continue;` inside the scope loop. That
 * `continue` skipped the `entry.newMode === '120000' || '160000'` refusal for
 * every rulebook path — including one that IS on the item's own allow list —
 * so a symlink or gitlink written at an allow-listed rulebook path was swept
 * for secrets like any other blob and accepted. The fix moved the
 * symlink/gitlink refusal ahead of the rulebook-allow loop, over every entry
 * unconditionally — see `verify.mjs`'s own header and its "RP-685 round 1 —
 * the symlink/gitlink refusal runs first" comment, immediately above the loop
 * that does it, rather than a line number here that the next edit would make
 * stale. The fixtures below mirror "refuses new in-scope symlink and gitlink
 * entries…" above (same `update-index --cacheinfo` technique), but
 * allow-listed rather than scoped.
 */
describe('RP-685 round 1 — verifyAttemptDiff: a symlink or gitlink at an allow-listed rulebook path', () => {
  it('refuses an existing allow-listed rule file type-changed to a symlink', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '1a2b3c4d';
      const { origin, clone } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(
        path.join(clone, '.claude', 'rules', 'workflow.md'),
        'ordinary rule text\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add the rule file as an ordinary file'], clone);
      const baseWithFile = gitOk(['rev-parse', 'HEAD'], clone);

      const targetBlobId = gitOkInput(['hash-object', '-w', '--stdin'], clone, '../outside-target');
      gitOk(
        [
          'update-index',
          '--add',
          '--cacheinfo',
          `120000,${targetBlobId},.claude/rules/workflow.md`,
        ],
        clone,
      );
      gitOk(['commit', '-q', '-m', 'type-change the rule file to a symlink'], clone);
      const treeEntry = gitOk(['ls-tree', 'HEAD', '--', '.claude/rules/workflow.md'], clone).split(
        /\s+|\t/,
      );
      expect(treeEntry).toEqual(['120000', 'blob', targetBlobId, '.claude/rules/workflow.md']);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base: baseWithFile,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({
        refused: 'diff-out-of-scope',
        reason: 'a new symlink or gitlink is never in scope',
      });
    });
  });

  it('refuses a new symlink written at an allow-listed CLAUDE.md', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '2b3c4d5e';
      const { origin, clone, base } = await setupRepo(root);
      const objectId = gitOkInput(['hash-object', '-w', '--stdin'], clone, '../outside-target');
      gitOk(['update-index', '--add', '--cacheinfo', `120000,${objectId},CLAUDE.md`], clone);
      gitOk(['commit', '-q', '-m', 'add a new symlink at CLAUDE.md'], clone);
      const treeEntry = gitOk(['ls-tree', 'HEAD', '--', 'CLAUDE.md'], clone).split(/\s+|\t/);
      expect(treeEntry).toEqual(['120000', 'blob', objectId, 'CLAUDE.md']);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['CLAUDE.md'],
      });

      expect(result).toEqual({
        refused: 'diff-out-of-scope',
        reason: 'a new symlink or gitlink is never in scope',
      });
    });
  });

  it('refuses a gitlink written at an allow-listed AGENTS.md', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '3c4d5e6f';
      const { origin, clone, base } = await setupRepo(root);
      gitOk(['update-index', '--add', '--cacheinfo', `160000,${base},AGENTS.md`], clone);
      gitOk(['commit', '-q', '-m', 'add a gitlink at AGENTS.md'], clone);
      const treeEntry = gitOk(['ls-tree', 'HEAD', '--', 'AGENTS.md'], clone).split(/\s+|\t/);
      expect(treeEntry).toEqual(['160000', 'commit', base, 'AGENTS.md']);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['AGENTS.md'],
      });

      expect(result).toEqual({
        refused: 'diff-out-of-scope',
        reason: 'a new symlink or gitlink is never in scope',
      });
    });
  });
});

describe('RP-685 — verifyAttemptDiff: an allow-listed rulebook path pushed with an unexpected mode', () => {
  it('refuses an allow-listed rule file pushed with its exec bit set', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = modeBitsExist();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const token = 'd9e0f1a2';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(
        path.join(clone, '.claude', 'rules', 'workflow.md'),
        'ordinary rule text\n',
        'utf8',
      );
      await chmod(path.join(clone, '.claude', 'rules', 'workflow.md'), 0o755);
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add an executable rule file'], clone);
      const treeEntry = gitOk(['ls-tree', 'HEAD', '--', '.claude/rules/workflow.md'], clone).split(
        /\s+|\t/,
      );
      expect(treeEntry[0]).toBe('100755');
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result.refused).toBe('rulebook-unexpected-mode');
    });
  });

  // RP-685 round 1 (code finding) — a DELETION is also a mode ≠ 100644, and
  // the check above returns rulebook-unexpected-mode for it too, with a
  // reason that describes an unexpected mode rather than a removed file.
  it('refuses the deletion of an allow-listed rule file as rulebook-deleted, not rulebook-unexpected-mode', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e1f2a3b4';
      const { origin, clone } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'workflow.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add the rule file'], clone);
      const baseWithFile = gitOk(['rev-parse', 'HEAD'], clone);

      await unlink(path.join(clone, '.claude', 'rules', 'workflow.md'));
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'delete the allow-listed rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base: baseWithFile,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({ refused: 'rulebook-deleted', reason: expect.any(String) });
    });
  });
});

/**
 * RP-685 round-1 review finding (B) — these pin behaviour the suite above
 * does not demonstrate: the rulebook-allow loop runs and refuses BEFORE
 * `scope` is even consulted (so a scope of `['**']` is no wider a door than
 * any other), and the match against `allow` is always a literal comparison
 * of the diff's own path text — never a canonicalised one — so a deletion, a
 * mode-only change, a moved-away path (the diff is read with
 * `--no-renames`), a miscased path, and a trailing-dot path are all judged
 * exactly like an ordinary edit at the same text. Each test below is
 * independently proven non-vacuous: every one of them was run once against a
 * one-line mutation of `verify.mjs`'s rulebook-allow loop and observed to
 * fail, then the mutation was reverted byte-for-byte before this file was
 * committed.
 */
describe('RP-685 round 1 — verifyAttemptDiff: pinning the existing allow-list behaviour against broad scope and diff edge cases', () => {
  it('holds an off-list rulebook path to rulebook-outside-allow even when scope is the single globstar **', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '4d5e6f7a';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'x.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/other.md'],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('completes an on-list rulebook path even when scope is the single globstar **', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '5e6f7a8b';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'x.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/x.md'],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  it('holds an off-list .claude/rules/x.md to rulebook-outside-allow under the narrower scope .claude/rules/**', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '6f7a8b9c';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'x.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['.claude/rules/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/other.md'],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('holds the deletion of an off-list rulebook file to rulebook-outside-allow', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '7a8b9c0d';
      const { origin, clone } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'workflow.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add the rule file'], clone);
      const baseWithFile = gitOk(['rev-parse', 'HEAD'], clone);

      await unlink(path.join(clone, '.claude', 'rules', 'workflow.md'));
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'delete the rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base: baseWithFile,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('holds the deletion side of a rulebook-path move to rulebook-outside-allow, since the diff is read with --no-renames', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '8b9c0d1e';
      const { origin, clone } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'workflow.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add the rule file'], clone);
      const baseWithFile = gitOk(['rev-parse', 'HEAD'], clone);

      await mkdir(path.join(clone, 'docs'), { recursive: true });
      await unlink(path.join(clone, '.claude', 'rules', 'workflow.md'));
      await writeFile(path.join(clone, 'docs', 'workflow.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'move the rule file out of the rulebook'], clone);

      // Independent confirmation this really is read as a delete + an add,
      // never a rename: `--no-renames` is exactly the flag `verify.mjs`
      // itself diffs with.
      const rawDiff = gitOk(['diff', '--raw', '--no-renames', baseWithFile, 'HEAD'], clone);
      const paths = rawDiff
        .trim()
        .split('\n')
        .map((line) => line.split(/\s+|\t/).pop());
      expect(paths.slice().sort()).toEqual(
        ['.claude/rules/workflow.md', 'docs/workflow.md'].sort(),
      );

      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base: baseWithFile,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('holds a mode-only exec-bit change on an off-list rulebook file to rulebook-outside-allow', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = modeBitsExist();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const token = '9c0d1e2f';
      const { origin, clone } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'workflow.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add the rule file'], clone);
      const baseWithFile = gitOk(['rev-parse', 'HEAD'], clone);

      await chmod(path.join(clone, '.claude', 'rules', 'workflow.md'), 0o755);
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'flip the exec bit on the rule file, nothing else'], clone);
      // Independent oracle this really is a mode-only change, same technique
      // as the exec-bit tests above.
      const rawDiff = gitOk(['diff', '--raw', baseWithFile, 'HEAD'], clone);
      const fields = rawDiff.trim().split(/\s+/);
      expect(fields.slice(0, 2)).toEqual([':100644', '100755']);
      expect(fields[2]).toBe(fields[3]);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base: baseWithFile,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('holds a miscased rulebook path in the diff to rulebook-outside-allow even when the allow list names the canonical spelling', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '0d1e2f3a';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.Claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.Claude', 'rules', 'x.md'), 'rule text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a miscased rule file'], clone);

      const rawDiff = gitOk(['diff', '--raw', '--no-renames', base, 'HEAD'], clone);
      expect(rawDiff).toContain('.Claude/rules/x.md');
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/rules/x.md'],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });

  it('holds a trailing-dot rulebook path in the diff to rulebook-outside-allow even when the allow list names the canonical spelling', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = '1e2f3a4b';
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude.', 'hooks'), { recursive: true });
      await writeFile(
        path.join(clone, '.claude.', 'hooks', 'x.mjs'),
        'export const x = 1;\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a trailing-dot-spelled hook file'], clone);

      const rawDiff = gitOk(['diff', '--raw', '--no-renames', base, 'HEAD'], clone);
      expect(rawDiff).toContain('.claude./hooks/x.mjs');
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: ['.claude/hooks/x.mjs'],
      });

      expect(result).toEqual({ refused: 'rulebook-outside-allow', reason: expect.any(String) });
    });
  });
});

/**
 * RP-685 round 2 — code review finding (test integrity): the two secret-sweep
 * loops in `verify.mjs` (path-name, then blob content) iterate EVERY changed
 * entry unconditionally — neither the rulebook-allow loop above nor the
 * scope loop's `if (isRulebookPath(entry.path)) continue;` ever reaches
 * either sweep loop, so a rulebook path that IS on the item's own allow list
 * is swept for secrets exactly like any other path. Both tests below are
 * green today. Mutation evidence (applied, observed, reverted byte-for-byte
 * with `git checkout --`, confirmed by `git status --short` showing only
 * this project's test-file changes): adding
 * `if (isRulebookPath(entry.path)) continue;` to the head of the path-name
 * sweep loop (`verify.mjs`, the `for (const entry of entries) { if
 * (findSecretValues(entry.path).length > 0) … }` loop) turned the second
 * test below from `refused: 'secret-in-diff'` to `{ ok: true }`; the same
 * mutation at the head of the blob-content sweep loop (the `sweptClean`
 * loop) turned the first test below from `refused: 'secret-in-diff'` to
 * `{ ok: true }`.
 */
describe('RP-685 round 2 — verifyAttemptDiff: the secret sweep still runs on an allow-listed rulebook path', () => {
  it('refuses an allow-listed rule file whose new content carries a credential value, with the same blob-sweep reason an ordinary file would get', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a9b8c7d6';
      const secret = makeSweepSecret();
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'workflow.md'), `${secret}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a secret into an allow-listed rule file'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [secret],
        allow: ['.claude/rules/workflow.md'],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
    });
  });

  // RP-685's five allow-eligible families, narrowed by round 2's own `.md`
  // rule, cannot name a credential FILE (no allow-eligible path can end in
  // one of `lib/secrets.mjs`'s own credential extensions/basenames and ALSO
  // end in `.md`) — but the path-name sweep below is `findSecretValues`, a
  // credential-SHAPE text scan, never `isCredentialPath`'s name-based check,
  // and a `.md`-ending path can still carry a recognised credential shape as
  // part of its own text. This is therefore the real case, not a fallback to
  // an off-list or non-rulebook path.
  it('refuses an allow-listed rulebook path whose own name carries a secrets.mjs credential shape, proving the path-name sweep is not skipped for a rulebook path either', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd6c7b8a9';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'X4mP9kQ2wZ8tN3dH6qLy';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { origin, clone, base } = await setupRepo(root);
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      const allowEntry = `.claude/rules/${shapedValue}.md`;
      await writeFile(
        path.join(clone, '.claude', 'rules', `${shapedValue}.md`),
        'ordinary, secret-free rule text\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a rule file named after a credential shape'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      // `tokenValues` deliberately does NOT contain `shapedValue` — only
      // `findSecretValues` scanning the path text itself can be what refuses
      // this, same isolation as "refuses a path name carrying a secrets.mjs
      // credential shape…" far above.
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        allow: [allowEntry],
      });

      expect(result).toEqual({
        refused: 'secret-in-diff',
        reason: 'a changed path name carries a recognised credential shape',
      });
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });
});

/**
 * RP-685 round 2 — prose review finding: `verify.mjs`'s own header names a
 * documented classification limit — `isRulebookPath` compares case-folded
 * ASCII only, so it does not fold a character the way APFS's own
 * case-insensitive comparison folds it (APFS folds U+017F LATIN SMALL LETTER
 * LONG S to plain "s"). This test is the direct evidence for that bullet
 * (quoted by name from `verify.mjs`'s header pointer): `isRulebookPath` is
 * tested directly, independently, in `unattended-flag.test.ts` — see
 * "isRulebookPath: does not fold U+017F (LATIN SMALL LETTER LONG S) to a
 * plain "s" — the documented classification limit (RP-685 round 2)" — and
 * this test is the behavioural half: `verifyAttemptDiff` treats a path
 * spelled with U+017F by `scope` ALONE, never by `allow`, because it is not
 * classified as a rulebook path at all. Green today — it pins a documented
 * limit, not a gap this suite claims to close.
 */
describe('RP-685 round 2 — verifyAttemptDiff: the isRulebookPath classification limit (APFS/U+017F)', () => {
  it('refuses a changed path spelled with U+017F (LATIN SMALL LETTER LONG S) in "skills" by scope alone, never rulebook-outside-allow', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a1b2c3d4';
      const { origin, clone, base } = await setupRepo(root);
      const longSDir = path.join(clone, '.claude', '\u017fkills', 's');
      await mkdir(longSDir, { recursive: true });
      await writeFile(path.join(longSDir, 'SKILL.md'), 'ordinary skill text\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a skill file under a long-s spelled directory'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
        // No `allow` at all: if this path were (mis-)classified as a
        // rulebook path, an absent `allow` would refuse it
        // `rulebook-outside-allow` (see "refuses any changed rulebook path
        // for an item with no allow list at all" above) — it must not.
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });
});

/**
 * RP-685 round 2 — security review finding (deliberate evasion, pre-existing):
 * before this fix `verify.mjs`'s own `git diff --raw` call did not pass
 * `--ignore-submodules=none`, so a repository that configures
 * `diff.ignoreSubmodules=all` makes a newly added gitlink vanish from the raw
 * diff entirely — confirmed independently of `verifyAttemptDiff`, with a
 * plain `git diff --raw` against the same two commits, that the gitlink line
 * disappears with this config set and reappears with
 * `--ignore-submodules=none` appended. Without the flag there are no entries
 * at all to inspect and `verifyAttemptDiff` returns `{ ok: true }` instead of
 * refusing the gitlink the symlink/gitlink rule above exists to catch.
 */
describe('RP-685 round 2 — verifyAttemptDiff: the raw diff argv must not be fooled by a configured diff.ignoreSubmodules', () => {
  it('still refuses a new gitlink even when the gitDir repository sets diff.ignoreSubmodules=all', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e5f6a7b8';
      const { origin, clone, base } = await setupRepo(root);
      const entryPath = 'src/new-gitlink';

      gitOk(['update-index', '--add', '--cacheinfo', `160000,${base},${entryPath}`], clone);
      gitOk(['commit', '-q', '-m', 'add an in-scope gitlink entry'], clone);
      const head = pushAttempt(clone, origin, `attempt-${token}`);

      // A deliberate evasion: a repository config that tells `git diff` to
      // ignore every submodule/gitlink change entirely.
      gitOk(['config', 'diff.ignoreSubmodules', 'all'], origin);

      // Independent-oracle confirmation, via a plain `git diff --raw` with no
      // `--ignore-submodules` override at all — never `verifyAttemptDiff`
      // itself — that this config really does hide the gitlink from the
      // exact diff invocation `verify.mjs` otherwise uses.
      expect(
        gitOk(['diff', '--raw', '--no-renames', '--no-abbrev', '-z', base, head], origin),
        'fixture sanity: a plain git diff --raw must be fooled by this config',
      ).toBe('');
      expect(
        gitOk(
          [
            'diff',
            '--raw',
            '--no-renames',
            '--no-abbrev',
            '-z',
            '--ignore-submodules=none',
            base,
            head,
          ],
          origin,
        ),
        'fixture sanity: --ignore-submodules=none must still show the gitlink',
      ).toContain(entryPath);

      const compiled = await compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttemptDiff } = await load();
      const result = await verifyAttemptDiff({
        gitDir: origin,
        base,
        head,
        scope: compiled.scope,
        tokenValues: [token],
      });

      expect(result).toEqual({
        refused: 'diff-out-of-scope',
        reason: 'a new symlink or gitlink is never in scope',
      });
    });
  });
});
