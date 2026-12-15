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

  // `importBundle` fetches the bundle with a PLAIN `git fetch` — no
  // `-c fetch.fsckObjects=true`, and no `git bundle verify` anywhere in this
  // file — so a structurally malformed object can be imported into the
  // mirror and, from there, be pushed to origin. Confirmed BY HAND before
  // writing this fixture (git 2.47.1): a tree with two entries sharing the
  // same name (`dup.txt`, modes 100644 and 100755 — fsck's own
  // `duplicateEntries` check, (ERROR) severity by default per `git help
  // fsck`) is ACCEPTED by a plain `git fetch` from a bundle into a target
  // that has never seen the object before, and REJECTED
  // ("fatal: fsck error in packed object", no ref created) by the identical
  // fetch with `-c fetch.fsckObjects=true` into an equally fresh target. The
  // bad tree/commit is built in the CLONE here, never pushed to or otherwise
  // landed in the MIRROR beforehand — `importBundle`'s own fetch is the
  // mirror's first and only encounter with the object, so there is no
  // already-present-object shortcut that could let a later, correctly
  // configured fetch skip re-validating it (the trap a hand probe for this
  // fixture hit and had to fix: reusing one mirror across a plain and a
  // `fetchObjects=true` fetch of the SAME bad object let the second fetch
  // silently pass, because git does not re-verify an object it already
  // has).
  it('refuses a bundle carrying a structurally malformed object (duplicate tree entries), with no quarantine ref created', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b7c8d9e0';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });

      await writeFile(path.join(clone, 'blob-source.txt'), 'shared blob content\n', 'utf8');
      const blobSha = gitOk(['hash-object', '-w', 'blob-source.txt'], clone);
      const shaBytes = Buffer.from(blobSha, 'hex');
      expect(shaBytes).toHaveLength(20);
      // One raw tree object, built directly (never through the index): two
      // entries, same name, different modes, same blob — `duplicateEntries`.
      const rawTree = Buffer.concat([
        Buffer.from('100644 dup.txt\0', 'utf8'),
        shaBytes,
        Buffer.from('100755 dup.txt\0', 'utf8'),
        shaBytes,
      ]);
      const badTreeSha = execFileSync(
        'git',
        [
          '-c',
          'user.email=t@example.invalid',
          '-c',
          'user.name=t',
          'hash-object',
          '-t',
          'tree',
          '-w',
          '--literally',
          '--stdin',
        ],
        {
          cwd: clone,
          input: rawTree,
          encoding: 'utf8',
          env: withoutGitLocation(),
          timeout: 10_000,
        },
      ).trim();
      const badCommitSha = gitOk(
        ['commit-tree', badTreeSha, '-p', base, '-m', 'duplicate tree entries'],
        clone,
      );
      const badBranch = `bad-${token}`;
      gitOk(['update-ref', `refs/heads/${badBranch}`, badCommitSha], clone);

      // Independent-oracle confirmation that the fixture really is
      // structurally malformed, via git's OWN strict fsck — never
      // `importBundle` itself.
      const fsckOutput = (() => {
        try {
          const stdout = execFileSync(
            'git',
            ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'fsck', '--strict'],
            {
              cwd: clone,
              encoding: 'utf8',
              env: withoutGitLocation(),
              timeout: 10_000,
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          return stdout;
        } catch (error) {
          const err = error as { stdout?: string; stderr?: string };
          return `${err.stdout ?? ''}${err.stderr ?? ''}`;
        }
      })();
      expect(fsckOutput).toContain('duplicateEntries');

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      gitOk(['bundle', 'create', bundlePath, `${base}..refs/heads/${badBranch}`], clone);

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

  // Owner decision RP-619 (c25888): `package.json` and `scripts/` are
  // hard-refused regardless of scope, exactly like `.github/` and
  // `.husky/` above — a changed dependency manifest or build script must
  // never pass review on scope alone. One `it`, a plain loop over both
  // instances, each with its own token/paths so a defect in one fixture
  // cannot mask or manufacture a defect in the other, and a per-instance
  // label on the assertion so a failure names which instance broke.
  it('hard-refuses a change to package.json and a change under scripts/ even when scope is **', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const instances = [
      {
        label: 'package.json is hard-refused even under scope **',
        token: 'f8a9b0c1',
        segments: [] as string[],
        filename: 'package.json',
        content: '{\n  "name": "fixture"\n}\n',
      },
      {
        label: 'scripts/x.mjs is hard-refused even under scope **',
        token: 'a9b0c1d2',
        segments: ['scripts'],
        filename: 'x.mjs',
        content: '// build script\n',
      },
    ];

    for (const instance of instances) {
      await withRoot(async (root) => {
        const { mirror, stateDir, base } = await setupMirror(root, instance.token);
        const clone = path.join(stateDir, instance.token, 'clone');
        await cloneAt({
          mirror,
          ref: `refs/rig/base/${instance.token}`,
          dest: clone,
          branch: `runner/RP-619-${instance.token}`,
        });
        if (instance.segments.length > 0) {
          await mkdir(path.join(clone, ...instance.segments), { recursive: true });
        }
        await writeFile(
          path.join(clone, ...instance.segments, instance.filename),
          instance.content,
          'utf8',
        );
        gitOk(['add', '-A'], clone);
        gitOk(['commit', '-q', '-m', `add ${instance.filename}`], clone);
        const head = pushHead(clone, mirror, `refs/heads/attempt-${instance.token}`);

        const compiled = compileScope(['**']);
        if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

        const { verifyAttempt } = await load();
        const result = await verifyAttempt({
          mirror,
          base,
          head,
          scope: compiled.scope,
          allowRulebook: [],
          tokenValues: [instance.token],
        });

        expect(result, instance.label).toEqual({
          refused: 'hard-refused-path',
          reason: expect.any(String),
        });
      });
    }
  });

  // `verifyAttempt` runs `git diff --raw` WITHOUT `-z` (plan S2 and design
  // §2.4 both require `-z`). Under the default `core.quotepath`, a non-ASCII
  // byte in a path makes git print the path C-quoted (confirmed by hand:
  // `git diff --raw` on this exact fixture prints
  // `".github/workflows/\303\251.yml"`), and `parseRawDiffLine` never
  // unquotes it. `isHardRefusedPath` then compares the quoted string against
  // `.github/` with `startsWith` and never matches, so this hard-refused path
  // is instead judged only against `scope` (`**`), which accepts everything.
  // Only switching to `-z` (and unquoting/NUL-splitting the result) can turn
  // this test green — a narrower fix aimed only at ASCII paths cannot, so the
  // test pins the `-z` requirement itself, not merely "some path under
  // .github/ is refused".
  it('hard-refuses a non-ASCII path under .github/ even when scope is ** (git diff --raw quoting, no -z)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a0b1c2d3';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, '.github', 'workflows'), { recursive: true });
      await writeFile(path.join(clone, '.github', 'workflows', 'é.yml'), 'name: ci\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a non-ascii workflow'], clone);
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

  // The same `git diff --raw`-without-`-z` quoting defect, the two remaining
  // instances: the `.husky/` hard-refused entry, and the rulebook gate
  // (`canonicalRulebookPath` on a quoted string returns `undefined`, so an
  // empty `allowRulebook` never gets the chance to refuse it — the path is
  // instead judged only against `scope`). One `it`, a plain loop over both
  // instances, each with its own token/paths so a defect in one fixture
  // cannot mask or manufacture a defect in the other, and a per-instance
  // label on the assertion so a failure names which instance broke.
  it('resolves the two remaining non-ASCII-quoting instances: .husky/ hard-refused, .claude/hooks/ rulebook-refused (git diff --raw, no -z)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const instances = [
      {
        label: '.husky/pré-commit is hard-refused even under scope **',
        token: 'a2b3c4d5',
        segments: ['.husky'],
        filename: 'pré-commit',
        content: '#!/bin/sh\nexit 0\n',
        allowRulebook: [] as string[],
        expectedRefused: 'hard-refused-path',
      },
      {
        label: '.claude/hooks/é.mjs is refused as a rulebook path with an empty allow-list',
        token: 'b1c2d3e4',
        segments: ['.claude', 'hooks'],
        filename: 'é.mjs',
        content: '// non-ascii hook module\n',
        allowRulebook: [] as string[],
        expectedRefused: 'diff-out-of-scope',
      },
    ];

    for (const instance of instances) {
      await withRoot(async (root) => {
        const { mirror, stateDir, base } = await setupMirror(root, instance.token);
        const clone = path.join(stateDir, instance.token, 'clone');
        await cloneAt({
          mirror,
          ref: `refs/rig/base/${instance.token}`,
          dest: clone,
          branch: `runner/RP-619-${instance.token}`,
        });
        await mkdir(path.join(clone, ...instance.segments), { recursive: true });
        await writeFile(
          path.join(clone, ...instance.segments, instance.filename),
          instance.content,
          'utf8',
        );
        gitOk(['add', '-A'], clone);
        gitOk(['commit', '-q', '-m', `add ${instance.filename}`], clone);
        const head = pushHead(clone, mirror, `refs/heads/attempt-${instance.token}`);

        const compiled = compileScope(['**']);
        if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

        const { verifyAttempt } = await load();
        const result = await verifyAttempt({
          mirror,
          base,
          head,
          scope: compiled.scope,
          allowRulebook: instance.allowRulebook,
          tokenValues: [instance.token],
        });

        expect(result, instance.label).toEqual({
          refused: instance.expectedRefused,
          reason: expect.any(String),
        });
      });
    }
  });

  // `isHardRefusedPath` compares the raw spelling, case-sensitively, with no
  // trailing-dot stripping — unlike the rulebook gate's `canonicalRulebookPath`,
  // which was made case-insensitive (RP-215) and trailing-dot-insensitive
  // (RP-243) precisely because APFS and NTFS resolve those spellings to the
  // SAME file. So a case or trailing-dot variant of a hard-refused path is
  // judged only against `scope`/the rulebook allow-list, never against
  // `HARD_REFUSED_PATHS` itself. One `it`, a plain loop over all four
  // spellings, each isolated with its own token; an `ls-tree -r --name-only`
  // check — an oracle independent of `verifyAttempt` itself — confirms the
  // committed path is spelled EXACTLY as the fixture intends before the
  // refusal is even asked for, so a filesystem that silently folded the
  // mis-spelling back to the canonical one could never produce a false pass
  // here.
  it('hard-refuses every case/trailing-dot spelling variant of a hard-refused path, even when the rulebook allow-list would otherwise legitimise it', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const instances = [
      {
        label: '.GITHUB/workflows/x.yml (uppercase .github) is hard-refused under scope **',
        token: 'a4b5c6d7',
        segments: ['.GITHUB', 'workflows'],
        filename: 'x.yml',
        committedPath: '.GITHUB/workflows/x.yml',
        allowRulebook: [] as string[],
      },
      {
        label: '.Husky/pre-push (mixed-case .husky) is hard-refused under scope **',
        token: 'b3c4d5e6',
        segments: ['.Husky'],
        filename: 'pre-push',
        committedPath: '.Husky/pre-push',
        allowRulebook: [] as string[],
      },
      {
        label:
          '.claude/Hooks/dod-checks.json (mixed-case hooks dir) is hard-refused even with allowRulebook [.claude/hooks/]',
        token: 'c2d3e4f5',
        segments: ['.claude', 'Hooks'],
        filename: 'dod-checks.json',
        committedPath: '.claude/Hooks/dod-checks.json',
        allowRulebook: ['.claude/hooks/'],
      },
      {
        label:
          '.claude/hooks./dod-checks.json (trailing dot on hooks dir) is hard-refused even with allowRulebook [.claude/hooks/]',
        token: 'c6d7e8f9',
        segments: ['.claude', 'hooks.'],
        filename: 'dod-checks.json',
        committedPath: '.claude/hooks./dod-checks.json',
        allowRulebook: ['.claude/hooks/'],
      },
    ];

    for (const instance of instances) {
      await withRoot(async (root) => {
        const { mirror, stateDir, base } = await setupMirror(root, instance.token);
        const clone = path.join(stateDir, instance.token, 'clone');
        await cloneAt({
          mirror,
          ref: `refs/rig/base/${instance.token}`,
          dest: clone,
          branch: `runner/RP-619-${instance.token}`,
        });
        await mkdir(path.join(clone, ...instance.segments), { recursive: true });
        await writeFile(path.join(clone, ...instance.segments, instance.filename), '[]\n', 'utf8');
        gitOk(['add', '-A'], clone);
        gitOk(['commit', '-q', '-m', `add ${instance.committedPath}`], clone);
        const head = pushHead(clone, mirror, `refs/heads/attempt-${instance.token}`);

        // Independent-oracle check: the committed tree really does carry the
        // exact spelling this instance is testing, not a filesystem-folded
        // one — `git ls-tree`, never `verifyAttempt` itself.
        const committedPaths = gitOk(['ls-tree', '-r', '--name-only', 'HEAD'], clone)
          .split('\n')
          .filter(Boolean);
        expect(committedPaths, `${instance.label} (fixture spelling check)`).toContain(
          instance.committedPath,
        );

        const compiled = compileScope(['**']);
        if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

        const { verifyAttempt } = await load();
        const result = await verifyAttempt({
          mirror,
          base,
          head,
          scope: compiled.scope,
          allowRulebook: instance.allowRulebook,
          tokenValues: [instance.token],
        });

        expect(result, instance.label).toEqual({
          refused: 'hard-refused-path',
          reason: expect.any(String),
        });
      });
    }
  });

  // `foldHardRefusedCandidate`/`canonicalRulebookPath` fold a component with
  // plain `toLowerCase()`, which is NOT Unicode case folding:
  // `'ſ'.toLowerCase() === 'ſ'` (U+017F LATIN SMALL LETTER LONG S never
  // becomes `s`), while default case-insensitive APFS resolves `ſ` to `s` —
  // so `.huſky` opens the real `.husky` on that filesystem. This is a
  // DIFFERENT defect from the ASCII-case/trailing-dot one pinned above: that
  // fold already handles `.GITHUB`/`.Husky`/trailing dots correctly, and
  // would keep passing even if this long-s gap were fixed by some OTHER
  // means — so it needs its own, separate instance set. Six spellings, each
  // landing in a different one of the two gates this file's header
  // describes (the hard-refused list, and the rulebook allow gate), with an
  // EMPTY `allowRulebook` so no allow entry could otherwise explain an
  // accept. The controller's decision for this round is a portable-filename
  // allowlist that refuses any non-ASCII-portable component before either
  // gate runs, which closes this fold gap (and every other Unicode fold) at
  // once — so this test deliberately does not pin which refusal CODE fires,
  // only that one does. The `ls-tree` check is an independent-oracle
  // confirmation, exactly like the case/trailing-dot test above, that the
  // committed tree really carries the long-s byte sequence and not a
  // filesystem-folded ASCII spelling.
  it('refuses every U+017F long-s fold variant of a protected path, even though toLowerCase does not fold it (APFS does)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const instances = [
      { token: 'a7b8c9d0', segments: ['.huſky'], filename: 'pre-commit' },
      { token: 'b8c9d0e1', segments: [] as string[], filename: 'package.jſon' },
      { token: 'c9d0e1f2', segments: ['ſcripts'], filename: 'build.mjs' },
      { token: 'd0e1f2a3', segments: ['.rig-ſession-run'], filename: 'j.json' },
      { token: 'e1f2a3b4', segments: ['.claude', 'hookſ'], filename: 'dod-checks.json' },
      { token: 'f2a3b4c5', segments: ['.claude'], filename: 'ſettings.json' },
    ];

    for (const instance of instances) {
      const committedPath = [...instance.segments, instance.filename].join('/');
      await withRoot(async (root) => {
        const { mirror, stateDir, base } = await setupMirror(root, instance.token);
        const clone = path.join(stateDir, instance.token, 'clone');
        await cloneAt({
          mirror,
          ref: `refs/rig/base/${instance.token}`,
          dest: clone,
          branch: `runner/RP-619-${instance.token}`,
        });
        await mkdir(path.join(clone, ...instance.segments), { recursive: true });
        await writeFile(path.join(clone, ...instance.segments, instance.filename), '[]\n', 'utf8');
        gitOk(['add', '-A'], clone);
        gitOk(['commit', '-q', '-m', `add ${committedPath}`], clone);
        const head = pushHead(clone, mirror, `refs/heads/attempt-${instance.token}`);

        // Independent-oracle check, as in the case/trailing-dot test above:
        // the committed tree really carries the long-s spelling, not a
        // filesystem-folded ASCII one. `-c core.quotepath=false` is needed
        // here (unlike the ASCII-only case/trailing-dot fixture above)
        // because a non-ASCII byte in a path is C-quoted by `ls-tree`'s
        // default `core.quotepath`, same as the `git diff --raw` quoting
        // this file's header and the non-ASCII tests above already document.
        const committedPaths = gitOk(
          ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD'],
          clone,
        )
          .split('\n')
          .filter(Boolean);
        expect(committedPaths, `${committedPath} (fixture spelling check)`).toContain(
          committedPath,
        );

        const compiled = compileScope(['**']);
        if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

        const { verifyAttempt } = await load();
        const result = await verifyAttempt({
          mirror,
          base,
          head,
          scope: compiled.scope,
          allowRulebook: [],
          tokenValues: [instance.token],
        });

        // Deliberately not pinned to a refusal code (see comment above): any
        // non-empty `refused`/`reason` passes, but `{ ok: true }` does not.
        expect(result, committedPath).toEqual({
          refused: expect.stringMatching(/\S/),
          reason: expect.stringMatching(/\S/),
        });
      });
    }
  });

  // Controller decision for this round: rather than chase Unicode case-fold
  // special cases one codepoint at a time, `verifyAttempt` is to accept only
  // PORTABLE path names — every changed path must match the POSIX portable
  // filename character set per component (`[A-Za-z0-9._-]`, components
  // joined by `/`) — refused with a NEW code, `path-not-portable`, before any
  // other path check. This closes the long-s fold above and every other
  // Unicode fold (zero-width joiners/non-joiners, the Kelvin sign, HFS+
  // ignorable code points, NTFS upcase-table variants) at once, because none
  // of those bytes is in the portable set. A zero-width joiner (U+200D) is
  // the instance pinned here: it is explicitly NOT a case-fold variant (the
  // security-scanner report's own probe found U+200C/U+200D do NOT resolve
  // to an existing file on APFS — "Not a bypass" for the fold gap), so this
  // test is isolated from the long-s test above and pins the allowlist rule
  // itself, independent of any filesystem-folding behaviour. This test is
  // expected to fail until the allowlist check exists: no code in
  // `verifyAttempt` today refuses on character class at all.
  it('refuses a changed path containing a zero-width joiner, as a portable-filename-grammar violation', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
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
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const filename = 'a‍b.txt'; // zero-width joiner between 'a' and 'b'
      await writeFile(path.join(clone, 'src', filename), 'ordinary content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a filename with a zero-width joiner'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      // Independent-oracle check: the committed tree really carries the
      // zero-width joiner byte sequence, not a stripped/normalised name.
      const committedPaths = gitOk(
        ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD'],
        clone,
      )
        .split('\n')
        .filter(Boolean);
      expect(committedPaths).toContain(`src/${filename}`);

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

      expect(result).toEqual({ refused: 'path-not-portable', reason: expect.any(String) });
    });
  });

  // `cat-file -p` runs through `execFileSync` with Node's default 1 MiB
  // `maxBuffer`; the surrounding `catch { continue; }` then skips BOTH
  // `findSecretValues` and the `tokenValues` sweep for that blob — and skips
  // it identically whether the read failed because the blob was merely
  // bigger than the buffer, or because the blob could not be read at all.
  // Two sub-cases, isolated by DIFFERENT causes of the same "unreadable"
  // failure, in one `it`:
  //   1. a blob just over the 1 MiB bound, carrying the swept secret value
  //      past the boundary, must still be refused as `secret-in-diff`;
  //   2. a blob that cannot be read for a reason that has NOTHING to do with
  //      size — its loose object file is overwritten with bytes that are not
  //      a valid zlib stream, confirmed by hand to make `git cat-file -p`
  //      itself throw ("error: inflate: data stream error") — must still be
  //      refused, even though it carries no secret shape and no swept value
  //      at all. A fix that only widens `maxBuffer`/switches to
  //      `cat-file --batch` would turn case 1 green while leaving this case
  //      red, which is exactly why it is pinned separately: "never be
  //      skipped" is a rule about ANY blob-read failure, not merely a
  //      size-triggered one.
  it('refuses a blob the secret sweep cannot read, whether the cause is sheer size (oversize blob + swept secret) or outright corruption (unreadable blob, no secret at all)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);

    // Case 1: oversize blob carrying the swept secret value past the 1 MiB
    // `maxBuffer` bound (confirmed oversize at 1,050,000 bytes of padding —
    // comfortably past the 1,048,576-byte default, and past the boundary
    // both review reports measured).
    await withRoot(async (root) => {
      const token = 'd3e4f5a6';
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
      const padding = 'x'.repeat(1_050_000);
      await writeFile(
        path.join(clone, 'src', 'oversize-leak.txt'),
        `${padding}${secret}\n`,
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak the secret past the oversize boundary'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      // An explicit bound above this fixture's own size keeps the sweep
      // reachable at all under the RP-619 `maxBlobBytes` default (1 MiB).
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      await writeFile(
        path.join(clone, 'src', 'ordinary.txt'),
        'ordinary content, nothing secret\n',
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add an ordinary file'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const blobSha = gitOk(['-C', mirror, 'rev-parse', `${head}:src/ordinary.txt`], root);
      const objectPath = path.join(mirror, 'objects', blobSha.slice(0, 2), blobSha.slice(2));
      // Independent-oracle confirmation that the corruption below really
      // does make the blob unreadable, via git's OWN `cat-file`, never
      // `verifyAttempt` itself: passes before corruption, throws after.
      expect(gitOk(['-C', mirror, 'cat-file', '-p', blobSha], root)).toBe(
        'ordinary content, nothing secret',
      );
      await chmod(objectPath, 0o600); // git writes loose objects read-only
      await writeFile(objectPath, Buffer.from('not a valid zlib stream, deliberately corrupted'));
      let catFileThrew = false;
      try {
        gitOk(['-C', mirror, 'cat-file', '-p', blobSha], root);
      } catch {
        catFileThrew = true;
      }
      expect(
        catFileThrew,
        'fixture sanity: the corrupted object must be unreadable by git itself',
      ).toBe(true);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: ['unrelated-token-value'],
      });

      // No code is pinned for this refusal (the brief names only
      // `diff-out-of-scope`/`secret-in-diff`, and this failure is neither a
      // scope nor a credential-shape hit) — only that an unreadable blob is
      // never silently treated as clean.
      expect(result, 'case 2: unreadable (corrupted) blob, no secret at all').toEqual({
        refused: expect.stringMatching(/\S/),
        reason: expect.stringMatching(/\S/),
      });
    });
  });

  // DIFFERENT from the "oversize blob + swept secret" case above: that one
  // is unreadable past Node's `maxBuffer` (now sized from the blob's own
  // `cat-file -s`, so the fix there is "read the whole blob"). This blob IS
  // fully read — `maxBuffer` is sized from its real byte count, so
  // `cat-file -p` succeeds — but `findSecretValues` (`lib/secrets.mjs`)
  // slices its input to `DEFAULT_SCAN_LIMIT` (2 MiB = 2,097,152 bytes)
  // before scanning, and reports nothing about what it never looked at. A
  // `github-pat` shape placed after ~2,100,000 bytes of padding — past that
  // 2 MiB cap, short of any size limit that would make the blob unreadable —
  // must still be refused `secret-in-diff`: "never truncated and swept
  // short" (this file's own header) is a promise about EVERY byte, not just
  // the first 2 MiB. `tokenValues` deliberately excludes the shaped value,
  // so only `findSecretValues` scanning past its default limit can be what
  // refuses this (the literal `tokenValues` sweep, which scans the whole
  // blob via a plain `includes`, is not what is under test here).
  it('refuses a blob carrying a secrets.mjs credential shape placed past the 2 MiB default scan limit', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'b4c5d6e7';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'N3wR8sJ5uK0dF2hC9yEz';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const padding = 'x'.repeat(2_100_000);
      await writeFile(
        path.join(clone, 'src', 'deep-leak.txt'),
        `${padding}${shapedValue}\n`,
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a credential shape past the 2 MiB scan limit'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      // An explicit bound above this fixture's own size keeps the sweep
      // reachable at all under the RP-619 `maxBlobBytes` default (1 MiB).
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
        maxBlobBytes: 4 * 1024 * 1024,
      });

      expect(result).toEqual({ refused: 'secret-in-diff', reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });

  // The bound runs AHEAD of the secret sweep, not merely alongside it: a
  // ~200 KiB blob carrying a credential shape must be refused
  // `blob-too-large` under a `maxBlobBytes` smaller than its own size, even
  // though the same blob is well within `findSecretValues`'s 2 MiB
  // `DEFAULT_SCAN_LIMIT` and would otherwise be swept and refused
  // `secret-in-diff` — the twin assertion below, against the SAME head,
  // under a bound the blob fits inside.
  it('refuses a blob past maxBlobBytes before the secret sweep ever runs, and still catches the same credential shape once the bound allows it', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'c5d6e7f8';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'T8kR2mW6qZ9nL4dH7yXc';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const padding = 'x'.repeat(200 * 1024);
      await writeFile(
        path.join(clone, 'src', 'small-leak.txt'),
        `${padding}${shapedValue}\n`,
        'utf8',
      );
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a credential shape in a ~200 KiB blob'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const tooSmallBound = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
        maxBlobBytes: 64 * 1024,
      });
      expect(tooSmallBound, 'bound smaller than the blob: refused before any sweep').toEqual({
        refused: 'blob-too-large',
        reason: expect.stringMatching(/\S/),
      });

      const roomyBound = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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

  // This file's own header (and the production module's) promises a refusal
  // reason that "never [comes] from the blob content or a swept value, so no
  // refusal can echo what it refused" — but every path-echoing check (the
  // hard-refused-path reason, the symlink/gitlink reason, the rulebook
  // reason, the out-of-scope reason) runs BEFORE the path-name secret sweep,
  // and `importBundle`'s own `bundle-invalid` reason embeds `error.message`
  // verbatim — the full host `git fetch` argv, including whatever ref name
  // the session's own bundle names. Five instances, one `it`: a session
  // controls both a REF NAME (`importBundle`) and a PATH NAME (every
  // `verifyAttempt` refusal reachable before the sweep), and can put a swept
  // secret value into either. Each instance asserts a refusal happened AND
  // that the secret is absent from the WHOLE serialised result (not merely
  // `.reason`), so a fix that only moved the value into some OTHER field
  // would not satisfy this either.
  it("never echoes a swept secret value back in a refusal — importBundle's ref-name reason, and the four path-echoing verifyAttempt reasons", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const secret = makeSweepSecret();

    // Instance 1: a branch named after the secret, bundled by its REF NAME
    // (not the `HEAD` revision shorthand — confirmed by hand that `bundle
    // create base..HEAD` always names the ref "HEAD" in the header
    // regardless of the checked-out branch, which would never carry the
    // secret at all), then corrupted the same way the existing "refuses a
    // corrupt bundle file" fixture does.
    await withRoot(async (root) => {
      const token = 'a6b7c8d9';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      const branchName = `tok-${secret}`;
      gitOk(['checkout', '-q', '-b', branchName], clone);
      await writeFile(path.join(clone, 'session.txt'), 'session content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'session work'], clone);

      const bundlePath = path.join(stateDir, token, 'attempt.bundle');
      await mkdir(path.dirname(bundlePath), { recursive: true });
      gitOk(['bundle', 'create', bundlePath, `${base}..refs/heads/${branchName}`], clone);
      const original = await readFile(bundlePath);
      const headerEnd = original.indexOf(Buffer.from('PACK'));
      expect(headerEnd).toBeGreaterThan(0);
      await writeFile(bundlePath, original.subarray(0, headerEnd + 40));

      const { importBundle } = await load();
      const result = await importBundle({ mirror, bundle: bundlePath, base, token });

      expect(result, 'importBundle: corrupt-pack result').toMatchObject({
        refused: 'bundle-invalid',
      });
      expect(JSON.stringify(result), 'importBundle: must not echo the ref name').not.toContain(
        secret,
      );
    });

    // Instances 2-5: every verifyAttempt refusal that echoes a path, each
    // isolated so a defect in one fixture cannot mask or manufacture one in
    // another.
    const pathInstances: Array<{
      label: string;
      token: string;
      scopeGlobs: string[];
      expectedRefused: string;
      requiresSymlinks?: boolean;
      setup: (clone: string) => Promise<void>;
    }> = [
      {
        label: 'the hard-refused-path reason must not echo the path name',
        token: 'b5c6d7e8',
        scopeGlobs: ['**'],
        expectedRefused: 'hard-refused-path',
        setup: async (clone) => {
          await mkdir(path.join(clone, '.github', 'workflows'), { recursive: true });
          await writeFile(
            path.join(clone, '.github', 'workflows', `${secret}.yml`),
            'name: ci\n',
            'utf8',
          );
        },
      },
      {
        label: 'the symlink/gitlink reason must not echo the path name',
        token: 'c4d5e6f7',
        scopeGlobs: ['src/**'],
        expectedRefused: 'diff-out-of-scope',
        requiresSymlinks: true,
        setup: async (clone) => {
          await mkdir(path.join(clone, 'src'), { recursive: true });
          await symlink('seed.txt', path.join(clone, 'src', `${secret}-link`));
        },
      },
      {
        label: 'the rulebook reason must not echo the canonical path',
        token: 'd5e6f7a8',
        scopeGlobs: ['**'],
        expectedRefused: 'diff-out-of-scope',
        setup: async (clone) => {
          await mkdir(path.join(clone, '.claude', 'rules'), { recursive: true });
          await writeFile(
            path.join(clone, '.claude', 'rules', `${secret}.md`),
            '# a rule\n',
            'utf8',
          );
        },
      },
      {
        label: 'the out-of-scope reason must not echo the path name',
        token: 'e2f3a4b5',
        scopeGlobs: ['src/**'],
        expectedRefused: 'diff-out-of-scope',
        setup: async (clone) => {
          await mkdir(path.join(clone, 'other'), { recursive: true });
          await writeFile(path.join(clone, 'other', `${secret}-file.txt`), 'content\n', 'utf8');
        },
      },
    ];

    for (const instance of pathInstances) {
      if (instance.requiresSymlinks && !symlinksAvailable().ok) continue;
      await withRoot(async (root) => {
        const { mirror, stateDir, base } = await setupMirror(root, instance.token);
        const clone = path.join(stateDir, instance.token, 'clone');
        await cloneAt({
          mirror,
          ref: `refs/rig/base/${instance.token}`,
          dest: clone,
          branch: `runner/RP-619-${instance.token}`,
        });
        await instance.setup(clone);
        gitOk(['add', '-A'], clone);
        gitOk(['commit', '-q', '-m', 'test commit'], clone);
        const head = pushHead(clone, mirror, `refs/heads/attempt-${instance.token}`);

        const compiled = compileScope(instance.scopeGlobs);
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

        expect(result, instance.label).toMatchObject({ refused: instance.expectedRefused });
        expect(JSON.stringify(result), instance.label).not.toContain(secret);
      });
    }
  });

  // A legitimising `allowRulebook` entry is NOT an exemption from `scope` —
  // the plan says a rulebook path must ALSO pass the existing allow rule,
  // meaning both checks apply, not either. Today the rulebook branch
  // `continue`s as soon as the path is legitimised, before `pathInScope` is
  // ever consulted, so a rulebook edit outside the declared scope still
  // passes. `.claude/rules/` is written here as a LITERAL string, never
  // computed by importing `isWidening`/`RULEBOOK_PREFIXES` — independent
  // oracle, same convention the rest of this file already uses.
  it('refuses an allowed rulebook path that is outside the item scope', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f3a4b5c6';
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

      // A narrow scope that does not cover .claude/ at all — the allow entry
      // below legitimises the path against the RULEBOOK check, but must not
      // also exempt it from THIS check.
      const compiled = compileScope(['docs/**']);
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

      expect(result).toEqual({ refused: 'diff-out-of-scope', reason: expect.any(String) });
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

  // This file's own header (`import.mjs:55-56`) claims "a blob or path name
  // carrying a `secrets.mjs` credential shape" is refused, but the
  // path-name sweep loop only checks the `tokenValues` variants
  // (`sweepVariants`) — `findSecretValues` is called on blob content alone.
  // This is a DIFFERENT instance from "refuses a path name carrying the
  // secret value" below: that test puts a `tokenValues` entry in the path
  // name (the literal sweep, already implemented); this one puts a
  // `secrets.mjs`-recognised SHAPE in the path name, with that shape absent
  // from `tokenValues` entirely, so a Green that only widens the existing
  // `tokenValues`-in-path check cannot pass this test — only calling
  // `findSecretValues` on the path itself can. A `github-pat` shape
  // (`gh[pousr]_[A-Za-z0-9]{20,}`), assembled at runtime from two literals —
  // a 4-character prefix and a separate 20-character tail — so neither
  // literal in this source is itself a 16+-character credential-shaped
  // value.
  it('refuses a path name carrying a secrets.mjs credential shape, not just a swept tokenValues entry, and never echoes it', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'd2e3f4a5';
      const ghpPrefix = 'ghp_';
      const ghpTail = 'Q7bK2vM9xT4yL1pR6zAo';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const namedPath = path.join('src', `notes-${shapedValue}.txt`);
      await writeFile(path.join(clone, namedPath), 'ordinary, secret-free content\n', 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a file named after a credential shape'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      // `tokenValues` deliberately does NOT contain `shapedValue` — only the
      // unrelated ref-naming token — so the existing `tokenValues`-in-path
      // sweep cannot be what refuses this.
      const result = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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

  it('refuses a changed blob past a maxBlobBytes bound, and accepts the same blob under a larger bound', async (ctx) => {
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
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const filler =
        'calm meadow quiet pine lake soft breeze slow river old stone wall sheep graze\n';
      const content = filler.repeat(Math.ceil((100 * 1024) / filler.length));
      await writeFile(path.join(clone, 'src', 'large.txt'), content, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a large in-scope file'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);
      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const accepted = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
        maxBlobBytes: 1024 * 1024,
      });
      expect(accepted).toEqual({ ok: true });

      const refused = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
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
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      const atBound = 'a'.repeat(1024 * 1024);
      await writeFile(path.join(clone, 'src', 'at-bound.txt'), atBound, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add a blob of exactly the default bound'], clone);
      const headAtBound = pushHead(clone, mirror, `refs/heads/attempt-${token}-at-bound`);

      const overBound = `${atBound}a`;
      await writeFile(path.join(clone, 'src', 'at-bound.txt'), overBound, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'grow the blob one byte past the default bound'], clone);
      const headOverBound = pushHead(clone, mirror, `refs/heads/attempt-${token}-over-bound`);

      // Independent-oracle confirmation of the exact fixture byte counts,
      // via git's own `cat-file -s`, never any length this file computed —
      // a boundary test with an unverified fixture size proves nothing.
      const atBoundSize = gitOk(
        ['-C', mirror, 'cat-file', '-s', `${headAtBound}:src/at-bound.txt`],
        root,
      );
      expect(atBoundSize).toBe('1048576');
      const overBoundSize = gitOk(
        ['-C', mirror, 'cat-file', '-s', `${headOverBound}:src/at-bound.txt`],
        root,
      );
      expect(overBoundSize).toBe('1048577');

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
      const atBoundResult = await verifyAttempt({
        mirror,
        base,
        head: headAtBound,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });
      expect(atBoundResult, 'exactly 1 MiB, maxBlobBytes omitted').toEqual({ ok: true });

      const overBoundResult = await verifyAttempt({
        mirror,
        base,
        head: headOverBound,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
      });
      expect(overBoundResult, '1 MiB + 1 byte, maxBlobBytes omitted').toEqual({
        refused: 'blob-too-large',
        reason: expect.stringMatching(/\S/),
      });
    });
  });

  // security-scanner round 3 (report rp619-local-r3-security-scanner.md,
  // blocker "ZERO_SHA test on abbreviated diff --raw id skips size bound
  // and secret sweep"): `git diff --raw` (import.mjs:416) is read WITHOUT
  // `--no-abbrev`, so `entry.newSha` is an ABBREVIATED object id, and
  // `ZERO_SHA = /^0+$/` (import.mjs:360,482) then treats any all-zero
  // ABBREVIATION as "no blob, nothing to sweep" and `continue`s — even when
  // the blob's FULL id merely happens to start with zeros. The fixtures
  // below lower the mirror's `core.abbrev` to 4 (cheap to mine: ~65,536
  // tries on average for a 4-hex-zero prefix) and mine a blob whose full id
  // starts with zeros; the blob's own CONTENT, never its id, is what each
  // test is actually about.

  /**
   * git's own blob object id: sha1("blob " + byteLength + "\0" + content).
   * An INDEPENDENT oracle of git's `hash-object`/`rev-parse <sha>:<path>` —
   * computed here with `node:crypto`, never by shelling out to git and never
   * by asking `import.mjs` anything — so mining a nonce that makes the FULL
   * id start with a chosen hex prefix cannot agree with production merely by
   * construction. Confirmed by hand against real git before writing this
   * fixture: the content "hello world\n" hashes here to
   * `3b18e512dba79e4c8300dd08aeb37f8e728b8dad`, matching `git hash-object
   * --stdin` on the same bytes.
   */
  const gitBlobId = async (content: string): Promise<string> => {
    const { createHash } = await import('node:crypto');
    const body = Buffer.from(content, 'utf8');
    const header = Buffer.from(`blob ${body.length}\0`, 'utf8');
    return createHash('sha1')
      .update(Buffer.concat([header, body]))
      .digest('hex');
  };

  /**
   * Mines a nonce so the blob's FULL git object id starts with `prefix`
   * (hex). `buildContent(nonce)` must vary the blob per nonce. Bounded: a
   * 4-hex-digit prefix needs ~65,536 tries on average (measured by hand: one
   * such mine took 33 ms); this throws well short of a hang if
   * `buildContent` is somehow degenerate.
   */
  const mineBlobWithIdPrefix = async (
    prefix: string,
    buildContent: (nonce: number) => string,
  ): Promise<{ content: string; id: string }> => {
    const MAX_TRIES = 1 << 20;
    for (let nonce = 0; nonce < MAX_TRIES; nonce += 1) {
      const content = buildContent(nonce);
      const id = await gitBlobId(content);
      if (id.startsWith(prefix)) return { content, id };
    }
    throw new Error(`could not mine a blob id starting with "${prefix}" within ${MAX_TRIES} tries`);
  };

  it('refuses a blob carrying a credential shape even when its abbreviated diff id is all zeros, not only when the blob is truly absent', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'e2f3a4b5';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      // Lower the MIRROR's abbreviation length so `git diff --raw` (which
      // import.mjs runs against `mirror`, without `--no-abbrev`) prints a
      // short, cheap-to-mine abbreviation for the fixture blob below.
      gitOk(['config', 'core.abbrev', '4'], mirror);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });

      // A `github-pat` shape (secrets.mjs), assembled at runtime from two
      // literals, exactly as the other credential-shape fixtures in this
      // file do — so no single literal in this source is itself a
      // 16+-character credential-shaped value.
      const ghpPrefix = 'ghp_';
      const ghpTail = 'B3nM8qY1tW5zR7vK0eLj';
      const shapedValue = `${ghpPrefix}${ghpTail}`;
      const { content, id } = await mineBlobWithIdPrefix(
        '0000',
        (nonce) => `${shapedValue}\nnonce-${nonce}\n`,
      );
      expect(id.startsWith('0000'), 'the mined blob id itself, before it ever reaches git').toBe(
        true,
      );

      await writeFile(path.join(clone, 'src', 'leak.txt'), content, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'leak a mined zero-abbrev blob'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      // Independent-oracle confirmation, via git's OWN `rev-parse` against
      // the real committed tree entry (never this file's own crypto
      // computation alone), that the blob git actually holds at this path
      // carries the mined full id.
      const actualId = gitOk(['rev-parse', 'HEAD:src/leak.txt'], clone);
      expect(actualId).toBe(id);
      expect(actualId.startsWith('0000'), 'full id, confirmed by git itself').toBe(true);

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
      expect(JSON.stringify(result)).not.toContain(shapedValue);
    });
  });

  it('refuses a blob past maxBlobBytes even when its abbreviated diff id is all zeros, not only when the blob is truly absent', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'f3a4b5c6';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      gitOk(['config', 'core.abbrev', '4'], mirror);

      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });

      // Plain filler, no credential shape at all — this test isolates the
      // SIZE bound alone; the previous test already isolates the secret
      // sweep. Reusing the suite's own "calm meadow…" filler keeps this
      // content from ever accidentally matching a credential pattern.
      const filler =
        'calm meadow quiet pine lake soft breeze slow river old stone wall sheep graze\n';
      const { content, id } = await mineBlobWithIdPrefix(
        '0000',
        (nonce) => `${filler.repeat(20)}nonce-${nonce}\n`,
      );
      expect(id.startsWith('0000'), 'the mined blob id itself, before it ever reaches git').toBe(
        true,
      );
      expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(1024);
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(4096);

      await writeFile(path.join(clone, 'src', 'large.txt'), content, 'utf8');
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add an oversize mined zero-abbrev blob'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const actualId = gitOk(['rev-parse', 'HEAD:src/large.txt'], clone);
      expect(actualId).toBe(id);
      expect(actualId.startsWith('0000'), 'full id, confirmed by git itself').toBe(true);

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
        maxBlobBytes: 1024,
      });

      expect(result).toEqual({ refused: 'blob-too-large', reason: expect.stringMatching(/\S/) });
    });
  });

  // Advisory in rp619-local-r3-security-scanner.md: "maxBlobBytes is not
  // validated. NaN and Infinity disable the bound … null and negative
  // values refuse every non-empty blob." DECISION: only a finite integer
  // >= 1 is valid — 0 is refused too ("no non-empty blob" is not a usable
  // bound, and it is cheaper to refuse than to special-case). A single
  // fixed refusal code, `invalid-max-blob-bytes`, for every invalid shape.
  //
  // The mirror path here is NEVER CREATED and base/head are synthetic
  // 40-hex-character shas that name no real commit — proving validation
  // happens "before the mirror is ever touched" needs no real git fixture
  // at all: today, with no validation in place, every value below instead
  // reaches the history check's `git -C mirror rev-list …`, which fails on
  // the nonexistent mirror and is mapped (import.mjs:401-404) to
  // `history-not-linear` — not `invalid-max-blob-bytes` — so this is Red on
  // the refusal code for every row.
  it('refuses an invalid maxBlobBytes before ever touching the mirror', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const mirror = path.join(root, 'never-created-mirror.git');
      const base = 'a'.repeat(40);
      const head = 'b'.repeat(40);

      const compiled = compileScope(['**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();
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
        const result = await verifyAttempt({
          mirror,
          base,
          head,
          scope: compiled.scope,
          allowRulebook: [],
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

  // Advisory in rp619-local-r3-security-scanner.md: "the bound is per blob,
  // not per attempt … sweep each distinct newSha once, and add a
  // per-attempt total-bytes or entry budget." DECISION: `maxChangedEntries`
  // (default 2000, the advisory's own suggested figure) caps the number of
  // changed diff entries one attempt may carry; past it the whole attempt
  // is refused `too-many-changes` — before the size/secret sweep ever runs
  // over any of the entries.
  it('refuses an attempt whose changed-entry count exceeds maxChangedEntries, and accepts it at or under the bound', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const token = 'a4b5c6d7';
      const { mirror, stateDir, base } = await setupMirror(root, token);
      const clone = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest: clone,
        branch: `runner/RP-619-${token}`,
      });
      await mkdir(path.join(clone, 'src'), { recursive: true });
      for (let i = 0; i < 6; i += 1) {
        await writeFile(path.join(clone, 'src', `file-${i}.txt`), `content ${i}\n`, 'utf8');
      }
      gitOk(['add', '-A'], clone);
      gitOk(['commit', '-q', '-m', 'add six in-scope files'], clone);
      const head = pushHead(clone, mirror, `refs/heads/attempt-${token}`);

      const compiled = compileScope(['src/**']);
      if (!compiled.ok) throw new Error(`fixture scope failed to compile: ${compiled.reason}`);

      const { verifyAttempt } = await load();

      const tooFew = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
        maxChangedEntries: 5,
      });
      expect(tooFew, 'bound (5) below the 6 changed entries').toEqual({
        refused: 'too-many-changes',
        reason: expect.stringMatching(/\S/),
      });

      const exactBound = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
        maxChangedEntries: 6,
      });
      expect(exactBound, 'bound (6) exactly equal to the 6 changed entries').toEqual({ ok: true });

      const roomyBound = await verifyAttempt({
        mirror,
        base,
        head,
        scope: compiled.scope,
        allowRulebook: [],
        tokenValues: [token],
        maxChangedEntries: 10,
      });
      expect(roomyBound, 'bound (10) above the 6 changed entries').toEqual({ ok: true });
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
