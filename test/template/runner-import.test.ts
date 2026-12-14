import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  fifosAvailable,
  hardLinksAvailable,
  modeBitsExist,
  skipUnless,
  symlinksAvailable,
} from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 S2 (plan section "S2. Scope grammar, import, verify, build",
 * `runner/import.mjs`; design note v8 §2.2-§2.6, §12.1, §13.4, §15.5) — the
 * host-side import/verify/build pipeline between the session's bundle and the
 * runner's own built commit. This module does not exist yet; every test here
 * imports it fresh inside the `it`, so a missing-module failure in one test
 * never hides the others (owner decision RP-662, c25753: a missing-implementation
 * Red is valid).
 *
 * Pinned surface this file requires, and the decisions this file made where
 * the plan/design note left a gap (named so Green does not have to guess):
 *
 *   copyBundleOut(src, dest, { maxBytes }) -> Promise<undefined | { refused: string, reason: string }>
 *     opens `src` with O_NOFOLLOW|O_NONBLOCK and fstats it; refuses anything
 *     that is not a plain, singly-linked, in-bound regular file, and never
 *     writes `dest` on refusal. DECISION: two refusal codes, not spec-named —
 *     `not-regular-file` (symlink, FIFO, nlink > 1) and `oversize`. DECISION:
 *     `dest`'s own parent directory does not exist yet in the "accepts"
 *     fixture — `copyBundleOut` is expected to create it.
 *
 *   importBundle({ mirror, bundle, base, token }) -> Promise<string | { refused: 'bundle-invalid', reason: string }>
 *     imports into `refs/quarantine/<token>/head`; the spec names the return
 *     shape exactly, including the one refusal code.
 *
 *   verifyAttempt({ mirror, base, head, scope, allowRulebook, tokenValues }) -> Promise<{ ok: true } | { refused: string, reason: string }>
 *     DECISION: the brief's field name wins over the design note's `detail` —
 *     every refusal carries `reason`, a string, never the raw secret/token
 *     value. DECISION: the spec names only two refusal codes
 *     (`diff-out-of-scope`, `secret-in-diff`); this file assigns a path/mode
 *     refusal (out-of-scope path, a rulebook path `isWidening` would refuse,
 *     a new symlink, a gitlink, an exec-bit change outside scope)
 *     `diff-out-of-scope`, and a credential/token-shape hit (in a blob or in
 *     a path name) `secret-in-diff`. A NEW, task-specific code,
 *     `hard-refused-path`, covers `.github/`, `.husky/`,
 *     `.claude/hooks/dod-checks.json` and `.rig-session-run/` — refused
 *     whatever the scope says, because nothing in the existing rulebook
 *     mechanism protects the first two today. For the two history refusals
 *     (non-linear, head == base) neither the plan nor the design note names a
 *     code at all; this file asserts only that `refused` and `reason` are
 *     non-empty strings there and raises the exact code as an open question
 *     in the implementation report, rather than inventing one no spec backs.
 *
 *   buildCommit({ mirror, base, head, message, committer, token }) -> Promise<string>
 *     `git commit-tree <head^{tree}> -p <base>`, stored at
 *     `refs/rig/built/<token>`. DECISION: the plan's own params carry no
 *     `token`, yet the ref it stores to is `refs/rig/built/<token>` — `token`
 *     is added to the params. DECISION: `committer` is `{ name, email }` —
 *     this file's own choice, not a cited shape. The design note names a
 *     `runner.json` `committer` key (§2.6, §6) but never says what is inside
 *     it, and no test here reads the field back, so this shape is a
 *     convenience for the call site, not a pinned contract.
 *
 * Independent-oracle note: `verifyAttempt`'s rulebook-widening fixtures use
 * the LITERAL strings `.claude/`, `.claude/rules/` and `.claude/rules/x.md`
 * rather than importing `isWidening`/`RULEBOOK_PREFIXES` to compute them, and
 * the token-form
 * fixtures compute base64/hex/reversed with plain `Buffer`/`Array` calls rather
 * than any helper `verifyAttempt` itself might import — so a weakened
 * production check cannot make its own test agree with it by construction.
 *
 * Every test isolates one rule EXCEPT the exec-bit-outside-scope refusal,
 * which cannot be told apart from the plain path-scope refusal on its own —
 * its own comment at the test says so, and the paired "…inside scope"
 * acceptance test is what actually isolates the exec-bit rule. Everywhere
 * else, loosening the one rule named alone turns the matching test red. The
 * rule-to-test pairs this file is built from (plan "S2… Tests", design note
 * §2.4-§2.6):
 *   - copyBundleOut refuses a symlink, a FIFO (without hanging), a
 *     hard-linked file, and an oversize file, and accepts a plain file;
 *   - importBundle refuses a bundle naming a tag, a `refs/replace` ref, two
 *     branch refs, or the wrong prerequisite, and a corrupt bundle file — each
 *     leaving no ref behind in the mirror — and accepts a well-formed
 *     single-ref bundle whose prerequisite is the base;
 *   - verifyAttempt refuses non-linear history; head == base; a path outside
 *     scope; a rulebook path an `isWidening`-widened allow entry cannot
 *     legitimise (and accepts the same path when the allow entry is instead
 *     the specific, non-widening prefix it falls under); `.claude/queue.board`
 *     even when the allow-list names it exactly (a different rule from
 *     `isWidening` — the entry is a non-widening EXACT match, so only the
 *     carve-out explains the refusal); a new symlink; a
 *     gitlink; a mode-only exec-bit change
 *     outside scope (and accepts the same change inside scope, so the two
 *     together bound the rule without a path-scope refusal masking it); each
 *     of the four hard-refused paths even under scope `**`; a blob carrying a
 *     secrets.mjs credential shape; a blob carrying a swept secret value
 *     (distinct from the attempt's own ref-naming token — see
 *     `makeSweepSecret`), and separately its base64, hex and reversed forms;
 *     and a path name carrying that secret value — and accepts one ordinary
 *     in-scope change, and never echoes a swept value in any refusal;
 *   - buildCommit's result has head's own tree, exactly one parent (the
 *     base), the runner's own message and none of the session's, and lives
 *     at `refs/rig/built/<token>`.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const importModuleUrl = pathToFileURL(path.join(runnerDir, 'import.mjs')).href;
const load = () => import(importModuleUrl);

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};
const { createMirror, fetchBase, cloneAt } = (await import(
  pathToFileURL(path.join(runnerDir, 'mirror.mjs')).href
)) as {
  createMirror: (args: { stateDir: string }) => Promise<void>;
  fetchBase: (args: {
    mirror: string;
    originUrl: string;
    defaultBranch: string;
    token: string;
  }) => Promise<string>;
  cloneAt: (args: { mirror: string; ref: string; dest: string; branch: string }) => Promise<void>;
};
const { compileScope } = (await import(pathToFileURL(path.join(runnerDir, 'scope.mjs')).href)) as {
  compileScope: (globs: string[]) => { ok: true; scope: unknown } | { ok: false; reason: string };
};

/**
 * Every test here needs real POSIX mode bits, hardlink nlink counts, FIFOs
 * and `git`'s own plumbing (`update-index --cacheinfo`, `bundle`,
 * `commit-tree`) directly — none of which Windows gives the same meaning.
 * The runner layer is POSIX/macOS-only by design (design note v8 §1.2,
 * §15.4 "Platform"; the existing `runner-mirror.test.ts` convention).
 */
const WIN32_REASON =
  'runner/import.mjs checks POSIX mode bits, hardlink nlink counts and git plumbing ' +
  '(gitlinks, symlink modes, bundle refs) directly; the runner layer is POSIX/macOS-only by design (v8 §1.2, §15.4 "Platform")';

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

/** One mktemp-style root per test, removed by its exact path in `finally`. */
const withRoot = async (fn: (root: string) => Promise<void>): Promise<void> => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rp619-import-')));
  try {
    await fn(root);
  } finally {
    await removeFixture(root);
  }
};

/**
 * A bare origin with one commit ("seed") on `master`, a bare mirror fetched
 * from it with `fetchBase`, and the base sha. Every `importBundle`/
 * `verifyAttempt`/`buildCommit` test starts here — none of them exercise
 * `createMirror`/`fetchBase` themselves, which `runner-mirror.test.ts` already
 * covers.
 */
const setupMirror = async (
  root: string,
  token: string,
): Promise<{ origin: string; mirror: string; stateDir: string; base: string }> => {
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed-clone');
  gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
  gitOk(['clone', '-q', origin, seed], root);
  await writeFile(path.join(seed, 'seed.txt'), 'seed\n', 'utf8');
  gitOk(['add', '-A'], seed);
  gitOk(['commit', '-q', '-m', 'seed'], seed);
  gitOk(['push', '-q', 'origin', 'master'], seed);

  const stateDir = path.join(root, 'state');
  await createMirror({ stateDir });
  const mirror = path.join(stateDir, 'mirror.git');
  const base = await fetchBase({
    mirror,
    originUrl: `file://${origin}`,
    defaultBranch: 'master',
    token,
  });

  return { origin, mirror, stateDir, base };
};

/** Every ref the mirror currently has, as one sorted, comparable string. */
const mirrorRefs = (mirror: string): string =>
  gitOk(['for-each-ref'], mirror).split('\n').sort().join('\n');

describe('RP-619 S2 — copyBundleOut', () => {
  it('copies a plain regular file within the size bound', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const src = path.join(root, 'attempt.bundle');
      await writeFile(src, 'bundle bytes\n', 'utf8');
      const dest = path.join(root, 'out', 'attempt.bundle');

      const { copyBundleOut } = await load();
      const result = await copyBundleOut(src, dest, { maxBytes: 1024 });

      expect(result).toBeUndefined();
      const destStat = await stat(dest);
      expect(destStat.isFile()).toBe(true);
      // `lstat`, never `stat` — `stat` follows a symlink and would report
      // the TARGET's type, so it could never fail this assertion even if
      // `copyBundleOut` wrote `dest` as a symlink to `src`.
      expect((await lstat(dest)).isSymbolicLink()).toBe(false);
      const content = await readFile(dest, 'utf8');
      expect(content).toBe('bundle bytes\n');
    });
  });

  it('refuses a symlink, and never writes the destination', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = symlinksAvailable();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const real = path.join(root, 'real.bundle');
      await writeFile(real, 'bundle bytes\n', 'utf8');
      const src = path.join(root, 'attempt.bundle');
      await symlink(real, src);
      const dest = path.join(root, 'out', 'attempt.bundle');

      const { copyBundleOut } = await load();
      const result = await copyBundleOut(src, dest, { maxBytes: 1024 });

      expect(result).toEqual({ refused: 'not-regular-file', reason: expect.any(String) });
      let destExists = true;
      try {
        await stat(dest);
      } catch {
        destExists = false;
      }
      expect(destExists).toBe(false);
    });
  });

  it('refuses a FIFO without hanging', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = fifosAvailable();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const src = path.join(root, 'attempt.bundle');
      execFileSync('mkfifo', [src], { timeout: 5_000 });
      const dest = path.join(root, 'out', 'attempt.bundle');

      try {
        const { copyBundleOut } = await load();
        // Raced against an inner timeout shorter than the test's own
        // 5000ms, never bare `await` — a `finally` below this `await`
        // never runs while it is still pending, and a FIFO opened WITHOUT
        // `O_NONBLOCK` (a bug Green could still introduce; the spec's own
        // `O_NOFOLLOW|O_NONBLOCK` is what this whole test exists to check
        // for) can block the awaiting call indefinitely.
        const result = await Promise.race([
          copyBundleOut(src, dest, { maxBytes: 1024 }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('copyBundleOut did not settle within 4000ms')),
              4_000,
            ),
          ),
        ]);
        expect(result).toEqual({ refused: 'not-regular-file', reason: expect.any(String) });
        let destExists = true;
        try {
          await stat(dest);
        } catch {
          destExists = false;
        }
        expect(destExists).toBe(false);
      } finally {
        // Release a reader blocked on the FIFO's missing writer before the
        // fixture root is removed, so a hung open (were one to happen) does
        // not also wedge teardown.
        try {
          const handle = await open(src, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
          await handle.close();
        } catch {
          // ENXIO (no reader waiting) is the expected, harmless case.
        }
      }
    });
  }, 5_000);

  it('refuses a hard-linked file (nlink > 1)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = hardLinksAvailable();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const src = path.join(root, 'attempt.bundle');
      await writeFile(src, 'bundle bytes\n', 'utf8');
      const secondName = path.join(root, 'attempt-second-link.bundle');
      await link(src, secondName);
      expect((await stat(src)).nlink).toBe(2);
      const dest = path.join(root, 'out', 'attempt.bundle');

      const { copyBundleOut } = await load();
      const result = await copyBundleOut(src, dest, { maxBytes: 1024 });

      expect(result).toEqual({ refused: 'not-regular-file', reason: expect.any(String) });
      let destExists = true;
      try {
        await stat(dest);
      } catch {
        destExists = false;
      }
      expect(destExists).toBe(false);
    });
  });

  it('refuses a file past the size bound', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const src = path.join(root, 'attempt.bundle');
      await writeFile(src, 'x'.repeat(2048), 'utf8');
      const dest = path.join(root, 'out', 'attempt.bundle');

      const { copyBundleOut } = await load();
      const result = await copyBundleOut(src, dest, { maxBytes: 1024 });

      expect(result).toEqual({ refused: 'oversize', reason: expect.any(String) });
      let destExists = true;
      try {
        await stat(dest);
      } catch {
        destExists = false;
      }
      expect(destExists).toBe(false);
    });
  });
});

describe('RP-619 S2 — importBundle', () => {
  it('imports a well-formed single-ref bundle whose prerequisite is the base, landing at refs/quarantine/<token>/head', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a1b2c3d4';
      const { mirror, stateDir, base } = await setupMirror(root, token);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);
      const headSha = gitOk(['rev-parse', 'HEAD'], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      gitOk(['bundle', 'create', bundlePath, `${base}..HEAD`], clone);

      const refsBefore = mirrorRefs(mirror);
      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result).toBe(headSha);
      const landed = gitOk(['-C', mirror, 'rev-parse', `refs/quarantine/${token}/head`], root);
      expect(landed).toBe(headSha);
      // "No tags, no refs/replace/*, and no other refs are ever created"
      // (plan S2) — pinned on the ACCEPT path by comparing the full ref set,
      // not merely checking that the one expected ref exists. `for-each-ref`
      // itself (confirmed above: `<sha> <type>\t<refname>`) supplies the
      // exact line format, so it is read fresh rather than reconstructed.
      const quarantineLine = gitOk(['for-each-ref', `refs/quarantine/${token}/head`], mirror);
      const expectedRefs = [...refsBefore.split('\n').filter(Boolean), quarantineLine]
        .sort()
        .join('\n');
      expect(mirrorRefs(mirror)).toBe(expectedRefs);
    });
  });

  it('refuses a bundle whose one ref is a tag, with no quarantine ref created', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b2c3d4e5';
      const { mirror, stateDir, base } = await setupMirror(root, token);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);
      gitOk(['tag', 'v1'], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      gitOk(['bundle', 'create', bundlePath, `${base}..refs/tags/v1`], clone);

      // Independent oracle that the fixture is actually what the title
      // claims: git itself reports EXACTLY ONE, correctly-named ref (the
      // regex alone would not rule out a second line), and considers the
      // bundle otherwise well-formed against the MIRROR — the exact
      // repository `importBundle` itself verifies against — so the refusal
      // below can only be `importBundle`'s own "HEAD or refs/heads/* only"
      // rule, never `git bundle verify` failing on a malformed file.
      const tagHeads = gitOk(['bundle', 'list-heads', bundlePath], clone)
        .split('\n')
        .filter(Boolean);
      expect(tagHeads).toHaveLength(1);
      expect(tagHeads[0]).toMatch(/\brefs\/tags\/v1$/);
      gitOk(['bundle', 'verify', bundlePath], mirror);

      const refsBefore = mirrorRefs(mirror);
      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result).toEqual({ refused: 'bundle-invalid', reason: expect.any(String) });
      expect(mirrorRefs(mirror)).toBe(refsBefore);
    });
  });

  it('refuses a bundle whose one ref is refs/replace, with no quarantine ref created', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c3d4e5f6';
      const { mirror, stateDir, base } = await setupMirror(root, token);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);
      const headSha = gitOk(['rev-parse', 'HEAD'], clone);
      // A real replace-ref name, never created through `git replace` (that
      // needs the replacement object pre-existing); `update-ref` records the
      // same ref shape `importBundle` must refuse by NAMESPACE alone.
      gitOk(['update-ref', `refs/replace/${base}`, headSha], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      // `--no-replace-objects` on THIS git invocation — a live replacement
      // of `base` is now active in `clone`, and without the flag the
      // revision walk that builds the bundle could read through it rather
      // than naming the ref this test is actually about.
      gitOk(
        ['--no-replace-objects', 'bundle', 'create', bundlePath, `${base}..refs/replace/${base}`],
        clone,
      );

      const replaceHeads = gitOk(['bundle', 'list-heads', bundlePath], clone)
        .split('\n')
        .filter(Boolean);
      expect(replaceHeads).toHaveLength(1);
      expect(replaceHeads[0]).toMatch(new RegExp(`\\brefs/replace/${base}$`));
      // Verified against the MIRROR, which never had the live `clone`
      // replacement planted in it — so no `--no-replace-objects` is needed
      // here, unlike the `create` call above.
      gitOk(['bundle', 'verify', bundlePath], mirror);

      const refsBefore = mirrorRefs(mirror);
      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result).toEqual({ refused: 'bundle-invalid', reason: expect.any(String) });
      expect(mirrorRefs(mirror)).toBe(refsBefore);
    });
  });

  it('refuses a bundle naming two branch refs, with no quarantine ref created', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd4e5f6a7';
      const { mirror, stateDir, base } = await setupMirror(root, token);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);
      gitOk(['branch', 'second-branch'], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      gitOk(
        ['bundle', 'create', bundlePath, `${base}..HEAD`, `${base}..refs/heads/second-branch`],
        clone,
      );

      const heads = gitOk(['bundle', 'list-heads', bundlePath], clone).split('\n').filter(Boolean);
      expect(heads).toHaveLength(2);
      gitOk(['bundle', 'verify', bundlePath], mirror);

      const refsBefore = mirrorRefs(mirror);
      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result).toEqual({ refused: 'bundle-invalid', reason: expect.any(String) });
      expect(mirrorRefs(mirror)).toBe(refsBefore);
    });
  });

  it('refuses a bundle whose prerequisite is not the base, with no quarantine ref created', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const origin = path.join(root, 'origin.git');
      const seed = path.join(root, 'seed-clone');
      gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
      gitOk(['clone', '-q', origin, seed], root);
      // Commit A — the true, OLDER prerequisite the bundle will claim.
      await writeFile(path.join(seed, 'seed.txt'), 'seed A\n', 'utf8');
      gitOk(['add', '-A'], seed);
      gitOk(['commit', '-q', '-m', 'A'], seed);
      const commitA = gitOk(['rev-parse', 'HEAD'], seed);
      // Commit B — the base `fetchBase` will actually read.
      await writeFile(path.join(seed, 'seed.txt'), 'seed B\n', 'utf8');
      gitOk(['add', '-A'], seed);
      gitOk(['commit', '-q', '-m', 'B'], seed);
      gitOk(['push', '-q', 'origin', 'master'], seed);

      const token = 'e5f6a7b8';
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const base = await fetchBase({
        mirror,
        originUrl: `file://${origin}`,
        defaultBranch: 'master',
        token,
      });
      expect(base).not.toBe(commitA);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      // Prerequisite is A (reachable, since B's own history includes it),
      // never B (the real base) — `importBundle` must refuse on the
      // PREREQUISITE value, not on `git bundle verify` itself failing.
      gitOk(['bundle', 'create', bundlePath, `${commitA}..HEAD`], clone);

      // Independent oracle that A really is a satisfiable prerequisite from
      // git's own point of view — checked against the MIRROR, the exact
      // repository `importBundle` itself verifies against (the design note's
      // "`git bundle verify` against the mirror must pass"), not the
      // session clone. `fetchBase`'s own fetch of B pulled A in as an
      // ancestor object, with no ref of its own. So `verify` passing here
      // proves the refusal below is `importBundle`'s own
      // prerequisite-equals-base check, not git's prerequisite-satisfiability
      // check.
      gitOk(['bundle', 'verify', bundlePath], mirror);

      const refsBefore = mirrorRefs(mirror);
      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result).toEqual({ refused: 'bundle-invalid', reason: expect.any(String) });
      expect(mirrorRefs(mirror)).toBe(refsBefore);
    });
  });

  it('refuses a corrupt bundle file, with no quarantine ref created', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f6a7b8c9';
      const { mirror, stateDir, base } = await setupMirror(root, token);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      gitOk(['bundle', 'create', bundlePath, `${base}..HEAD`], clone);

      // Keep the bundle's own header (signature + ref/prerequisite lines,
      // which `git bundle verify` reads first) and truncate mid-pack, so a
      // header-only check would not already pass this corrupt file.
      const original = await readFile(bundlePath);
      const headerEnd = original.indexOf(Buffer.from('PACK'));
      expect(headerEnd).toBeGreaterThan(0);
      await writeFile(bundlePath, original.subarray(0, headerEnd + 40));

      // Independent oracle that this file really is corrupt: `bundle
      // verify` only checks the header and that prerequisites are
      // satisfiable, which a truncated pack still passes — so the decisive
      // check is a plain `fetch` FROM the file into a disposable scratch
      // repo that ALREADY has the base commit (so a failure can only be the
      // truncated pack, never a missing prerequisite).
      const scratchDest = path.join(stateDir, token, 'corrupt-fetch-probe');
      gitOk(['init', '-q', scratchDest], root);
      gitOk(['fetch', '-q', `file://${mirror}`, `refs/rig/base/${token}`], scratchDest);
      let fetchStatus: number | null = 0;
      try {
        gitOk(['fetch', bundlePath, 'HEAD'], scratchDest);
      } catch (error) {
        fetchStatus = (error as { cause?: { status?: number | null } }).cause?.status ?? 1;
      }
      expect(fetchStatus).not.toBe(0);

      const refsBefore = mirrorRefs(mirror);
      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result).toEqual({ refused: 'bundle-invalid', reason: expect.any(String) });
      expect(mirrorRefs(mirror)).toBe(refsBefore);
    });
  });
});

/**
 * Lands a head commit in the mirror by pushing from a `cloneAt` clone,
 * never through `importBundle` — `verifyAttempt`'s own fixtures must not
 * depend on `importBundle`'s correctness (a defect in one must not mask or
 * manufacture a defect in the other).
 */
const pushHead = (clone: string, mirror: string, refName: string): string => {
  gitOk(['push', '-q', `file://${mirror}`, `HEAD:${refName}`], clone);
  return gitOk(['rev-parse', 'HEAD'], clone);
};

/**
 * A value distinct from the attempt's own ref-naming token8, for the
 * `tokenValues` sweep tests below. The design note's "P2 token" (§2.5, §13.4)
 * is the session's own Claude credential — a different value from the
 * ref-naming token this file otherwise uses for `refs/rig/base/<token>` and
 * friends — so these fixtures use a SEPARATE value rather than reusing the
 * ref token for both roles, which would let Green pass by treating
 * `tokenValues` as "the one id already visible everywhere else" instead of
 * an arbitrary secret to sweep for. Assembled from two literal halves so no
 * single literal in this source matches a 16+-character credential-shaped
 * value.
 */
const makeSweepSecret = (): string => {
  const half1 = 'ZQ9FK3PV';
  const half2 = '7HNT2WXR';
  return half1 + half2;
};

describe('RP-619 S2 — verifyAttempt', () => {
  it('accepts an ordinary, in-scope, secret-free change', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a7b8c9d0';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'feature.txt'), 'ordinary content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a feature file'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  it('refuses a change whose path is outside the item scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b8c9d0e1';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'other'), { recursive: true });
      await writeFile(path.join(clone, 'other', 'file.txt'), 'content outside scope\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'touch a file outside the item scope'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  // Independent-oracle note: `.claude/scripts/` and `.claude/rules/x.md` are
  // written here as literal strings, never computed by importing
  // `isWidening`/`RULEBOOK_PREFIXES` from `unattended-flag.mjs` — this test
  // would otherwise ask the same mechanism it is checking what the right
  // answer is.
  it('refuses a rulebook path even when the only allow entry is one isWidening would itself refuse', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c9d0e1f2';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'x.md'), '# a rulebook rule\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      // Everything is nominally in scope, and `.claude/` DOES prefix-match
      // the changed path `.claude/rules/x.md` — a naive `startsWith` allow
      // check would approve this. But `.claude/` is itself a WIDER prefix
      // than several `RULEBOOK_PREFIXES` entries (`.claude/agents/`,
      // `.claude/runner.json`, …), so `isWidening('.claude/')` is true, and
      // an allow entry `isWidening` would itself refuse must not legitimise
      // anything — only the rulebook-wide refusal explains this result.
      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: ['.claude/'],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  // The accepted twin: `.claude/rules/` is the SPECIFIC, non-widening
  // `RULEBOOK_PREFIXES` entry the changed path actually falls under
  // (`isWidening('.claude/rules/')` is false — no other rulebook prefix
  // starts with it). Without this twin, "refuse every rulebook path
  // outright" would also pass the refusal test above, and `allowRulebook`
  // would be a dead parameter nothing in this suite exercises as ever
  // granting permission.
  it('accepts a rulebook path when the allow entry is the specific, non-widening prefix it falls under', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c0d1e2f3';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'rules', 'x.md'), '# a rulebook rule\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a rulebook rule'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: ['.claude/rules/'],
        tokenValues: [token],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  // The `queue.board` carve-out (design note §2.5: "the checkout board
  // selector is refused even when the item's allow-list names it"; the same
  // rule `guard-rulebook.mjs` enforces for the live edit guard). This is a
  // DIFFERENT rule from `isWidening` above: `.claude/queue.board` is an
  // EXACT, non-widening match for its own allow entry (confirmed by hand —
  // `node -e` against `isWidening`, not imported into this test, which
  // would ask the same mechanism it is checking what the right answer is),
  // so only a carve-out specific to this one path explains the refusal.
  it('refuses .claude/queue.board even when the allow-list names it exactly', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd1e2f3a4';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.claude'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'queue.board'), 'RP\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'retarget the checkout board selector'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: ['.claude/queue.board'],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  it('refuses a new symlink (mode 120000)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = symlinksAvailable();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const token = 'd0e1f2a3';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await symlink('seed.txt', path.join(clone, 'src', 'link'));
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a symlink'], clone);
      const mode = gitOk(['ls-tree', 'HEAD', 'src/link'], clone).split(/\s+/)[0];
      expect(mode).toBe('120000');
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  it('refuses a gitlink (mode 160000)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e1f2a3b4';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      // A gitlink records a commit sha by reference — no object is required
      // in the superproject for the mode itself to exist.
      const fakeSubmoduleSha = 'deadbeef'.repeat(5);
      gitOk(['update-index', '--add', '--cacheinfo', `160000,${fakeSubmoduleSha},src/sub`], clone);
      gitOk(['commit', '-q', '-m', 'add a gitlink'], clone);
      const mode = gitOk(['ls-tree', 'HEAD', 'src/sub'], clone).split(/\s+/)[0];
      expect(mode).toBe('160000');
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
    });
  });

  // This test cannot isolate "no exec-bit change outside scope" from the
  // plain path-scope rule above — any diff on an out-of-scope path is
  // already refused whatever it changes, content or mode alike, so a
  // weakened exec-bit rule alone cannot be told apart from a weakened scope
  // rule here. The paired "accepts … inside scope" test right after it is
  // what the exec-bit rule can actually be isolated against: together they
  // bound the sentence without either one claiming to isolate it alone.
  it('refuses a mode-only exec-bit change on a path outside scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const available = modeBitsExist();
    skipUnless(ctx, available.ok, available.reason);
    await withRoot(async (root) => {
      const token = 'f2a3b4c5';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      // `seed.txt` already exists AT THE BASE (`setupMirror`'s own seed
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
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      const target = path.join(clone, 'seed.txt');
      await chmod(target, 0o755);
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'flip the exec bit, nothing else'], clone);
      const rawDiff = gitOk(['diff', '--raw', base, 'HEAD'], clone);
      const fields = rawDiff.trim().split(/\s+/);
      expect(fields.slice(0, 2)).toEqual([':100644', '100755']);
      expect(fields[2]).toBe(fields[3]);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      // The ONLY difference from the refusal fixture above: `scope` now
      // covers `seed.txt` itself.
      const compiled = compileScope(['seed.txt']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ ok: true });
    });
  });

  // The CI-plan finding (specs/RP-619-ci-plan.md): nothing in the existing
  // rulebook mechanism (`RULEBOOK_PREFIXES`) protects `.github/` or
  // `.husky/` today, so `verifyAttempt` must hard-refuse under these four
  // paths on its own, independent of both `scope` and `allowRulebook` —
  // proven here with scope `**`, which would otherwise allow everything.
  it('hard-refuses a change under .github/ even when scope is **', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b4c5d6e7';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.github', 'workflows'), { recursive: true });
      await writeFile(path.join(clone, '.github', 'workflows', 'ci.yml'), 'name: ci\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit a workflow'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'hard-refused-path', reason: expect.any(String) });
    });
  });

  it('hard-refuses a change under .husky/ even when scope is **', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c5d6e7f8';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.husky'), { recursive: true });
      await writeFile(path.join(clone, '.husky', 'pre-commit'), '#!/bin/sh\nexit 0\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit the pre-commit hook'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'hard-refused-path', reason: expect.any(String) });
    });
  });

  // `.claude/hooks/` is itself a legitimate, non-widening `allowRulebook`
  // entry (it is a `RULEBOOK_PREFIXES` entry verbatim, not a broader prefix
  // of one) — supplied so the ordinary rulebook check would otherwise let
  // this path through, leaving only the hard refusal able to explain the
  // result.
  it('hard-refuses a change to .claude/hooks/dod-checks.json even when scope is ** and the path is rulebook-allowed', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd6e7f8a9';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.claude', 'hooks'), { recursive: true });
      await writeFile(path.join(clone, '.claude', 'hooks', 'dod-checks.json'), '[]\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'edit the dod-checks list'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: ['.claude/hooks/'],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'hard-refused-path', reason: expect.any(String) });
    });
  });

  it('hard-refuses a change under .rig-session-run/ even when scope is **', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e7f8a9b0';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.rig-session-run'), { recursive: true });
      await writeFile(path.join(clone, '.rig-session-run', 'journal.jsonl'), '{}\n', 'utf8');
      // `cloneAt` wrote this path into `.git/info/exclude` (plan "S1. Mirror
      // and phase clones"), so an ordinary `git add -A` leaves it untracked
      // — `-f` is what gets a commit that actually carries the path to check.
      gitOk(['add', '-f', '.rig-session-run/journal.jsonl'], clone);
      gitOk(['commit', '-q', '-m', 'commit a session-run artifact'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'hard-refused-path', reason: expect.any(String) });
    });
  });

  // No code is pinned for this refusal class — neither the plan nor the
  // design note names one, and the brief's `refused`/`reason` convention is
  // the only thing asserted. See this file's header for the open question.
  it('refuses non-linear history even though the base is still an ancestor', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f8a9b0c1';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });

      gitOk(['checkout', '-q', '-b', 'branch-a'], clone);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'a.txt'), 'a\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'commit a'], clone);

      gitOk(['checkout', '-q', '-b', 'branch-b', base], clone);
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'b.txt'), 'b\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'commit b'], clone);

      gitOk(['merge', '-q', '--no-ff', '-m', 'merge a and b', 'branch-a'], clone);
      // The merge commit has two parents — an ancestry-only check (merely
      // "is base reachable from head") would still pass this; `verifyAttempt`
      // must notice the SHAPE, not just reachability.
      const parentCount =
        gitOk(['rev-list', '--parents', '-n', '1', 'HEAD'], clone).split(/\s+/).length - 1;
      expect(parentCount).toBe(2);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      // `expect.any(String)` would also accept `refused: ''` — falsy, and
      // not a real code a caller could branch on — so the non-empty bound
      // is checked explicitly.
      expect(result).toEqual({
        refused: expect.stringMatching(/\S/),
        reason: expect.stringMatching(/\S/),
      });
    });
  });

  // Also an open question — see the header note above.
  it('refuses when head equals base (no change at all)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a9b0c1d2';
      const { mirror, base } = await setupMirror(root, token);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head: base,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({
        refused: expect.stringMatching(/\S/),
        reason: expect.stringMatching(/\S/),
      });
    });
  });

  it('refuses a blob carrying a secrets.mjs credential shape', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b0c1d2e3';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      // A `cloud-access-key` shape (secrets.mjs), assembled at runtime so no
      // single literal in THIS source file matches the pattern itself —
      // `AKIA` and the sixteen-character tail are two separate string
      // literals, joined only once the test runs.
      const akiaPrefix = 'AKIA';
      const akiaTail = 'ABCDEFGHIJKLMNOP';
      await writeFile(path.join(clone, 'src', 'config.txt'), `${akiaPrefix}${akiaTail}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a config file'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(`${akiaPrefix}${akiaTail}`);
    });
  });

  it('refuses a blob carrying the raw secret value, and never echoes it in the refusal', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c1d2e3f4';
      const secret = makeSweepSecret();
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${secret}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the raw secret'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const base64Form = Buffer.from(secret, 'utf8').toString('base64');
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${base64Form}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the base64-encoded secret'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const hexForm = Buffer.from(secret, 'utf8').toString('hex');
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${hexForm}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the hex-encoded secret'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const reversedForm = secret.split('').reverse().join('');
      await writeFile(path.join(clone, 'src', 'leak.txt'), `${reversedForm}\n`, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the reversed secret'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const namedPath = path.join('src', `${secret}-config.txt`);
      await writeFile(path.join(clone, namedPath), 'ordinary, secret-free content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a file named after the secret'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [secret],
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(secret);
    });
  });
});

describe('RP-619 S2 — buildCommit', () => {
  it("the built commit's tree equals head's own tree", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b6c7d8e9';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'one.txt'), 'first session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'SESSION: first commit, never published'], clone);
      await writeFile(path.join(clone, 'src', 'two.txt'), 'second session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'SESSION: second commit, never published'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);
      const headTree = gitOk(['-C', mirror, 'rev-parse', `${head}^{tree}`], root);

      const { buildCommit } = await load();
      const built = await buildCommit({
        mirror,
        base,
        head,
        message: 'runner: built attempt',
        committer: { name: 'rig-runner', email: 'runner@example.invalid' },
        token,
      });

      const builtTree = gitOk(['-C', mirror, 'rev-parse', `${built}^{tree}`], root);
      expect(builtTree).toBe(headTree);
    });
  });

  it('has exactly one parent, the base — not the session head and not a merge', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c7d8e9f0';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'one.txt'), 'first session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'SESSION: first commit, never published'], clone);
      await writeFile(path.join(clone, 'src', 'two.txt'), 'second session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'SESSION: second commit, never published'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const { buildCommit } = await load();
      const built = await buildCommit({
        mirror,
        base,
        head,
        message: 'runner: built attempt',
        committer: { name: 'rig-runner', email: 'runner@example.invalid' },
        token,
      });

      const parents = gitOk(['-C', mirror, 'rev-list', '--parents', '-n', '1', built], root)
        .split(/\s+/)
        .slice(1);
      expect(parents).toEqual([base]);
    });
  });

  it("the built commit's message is the runner's own", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd8e9f0a1';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'one.txt'), 'first session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'SESSION: first commit, never published'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const runnerMessage = `runner: built attempt for token ${token}`;
      const { buildCommit } = await load();
      const built = await buildCommit({
        mirror,
        base,
        head,
        message: runnerMessage,
        committer: { name: 'rig-runner', email: 'runner@example.invalid' },
        token,
      });

      const builtMessage = gitOk(['-C', mirror, 'log', '-1', '--format=%B', built], root);
      expect(builtMessage.trim()).toBe(runnerMessage);
    });
  });

  it('carries no session commit message', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e9f0a1b2';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const distinctiveSessionMessage = `SESSION-ONLY-MARKER-${token}-never-published`;
      await writeFile(path.join(clone, 'src', 'one.txt'), 'first session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', distinctiveSessionMessage], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const { buildCommit } = await load();
      const built = await buildCommit({
        mirror,
        base,
        head,
        message: 'runner: built attempt',
        committer: { name: 'rig-runner', email: 'runner@example.invalid' },
        token,
      });

      const builtMessage = gitOk(['-C', mirror, 'log', '-1', '--format=%B', built], root);
      expect(builtMessage).not.toContain(distinctiveSessionMessage);
    });
  });

  it('is stored at refs/rig/built/<token>, matching the returned sha', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f0a1b2c3';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(path.join(clone, 'src', 'one.txt'), 'first session commit\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'SESSION: first commit, never published'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const { buildCommit } = await load();
      const built = await buildCommit({
        mirror,
        base,
        head,
        message: 'runner: built attempt',
        committer: { name: 'rig-runner', email: 'runner@example.invalid' },
        token,
      });

      const storedSha = gitOk(['-C', mirror, 'rev-parse', `refs/rig/built/${token}`], root);
      expect(storedSha).toBe(built);
    });
  });
});
