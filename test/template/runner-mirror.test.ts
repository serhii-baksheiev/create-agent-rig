import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 S1 (plan section "S1. Mirror and phase clones", `runner/mirror.mjs`)
 * — the runner-owned bare mirror and the clones made from it. This module
 * does not exist yet; every test here imports it fresh inside the `it`, so a
 * missing-module failure in one test never hides the others (owner decision
 * RP-662, c25753: a missing-implementation Red is valid).
 *
 * Pinned surface this file requires (design note v8 §12.1, §13.4; plan S1):
 *   createMirror({ stateDir }) -> Promise<void>
 *     creates `<stateDir>` (mode 0700) and `<stateDir>/mirror.git`, bare.
 *     This file never trusts a return-value shape beyond that — it computes
 *     `<stateDir>/mirror.git` itself, which pins the one location the plan
 *     actually names.
 *   fetchBase({ mirror, originUrl, defaultBranch, token }) -> Promise<string>
 *     an origin-facing fetch of `originUrl`'s `defaultBranch` head into
 *     `refs/rig/base/<token>`; returns that head's sha.
 *   cloneAt({ mirror, ref, dest, branch }) -> Promise<void>
 *     `git init` at `dest`, `git fetch --no-tags file://<mirror> <ref>`,
 *     checks out `branch` at the fetched sha, and writes `.rig-session-run/`
 *     into `dest/.git/info/exclude`.
 *   assertMirrorUnshared({ mirror }) -> Promise<void>
 *     throws (directly or by rejecting) unless every file under
 *     `<mirror>/objects/` has `nlink === 1`.
 *
 * Each test isolates one rule from the design note, so loosening it alone
 * turns the matching test red:
 *   - `createMirror` makes a bare repo under a 0700 state directory;
 *   - `fetchBase` reads a real origin's named branch — proven against a
 *     SECOND branch at a different commit, so reading "any branch" would
 *     fail the test, not just reading "no branch";
 *   - `cloneAt` checks out the right content, on the right branch, with the
 *     exclude entry written;
 *   - `assertMirrorUnshared` throws the moment any mirror object is shared;
 *   - a clone's objects never share an inode with the mirror's;
 *   - an object reachable only from a quarantine ref never reaches a clone;
 *   - corrupting bytes `cloneAt` itself wrote into the clone never touches
 *     the mirror's bytes or its own `fsck`;
 *   - a `refs/replace` planted in the mirror never changes what `cloneAt`
 *     checks out — pinned at the checkout boundary: the checked-out content,
 *     the checked-out tree sha, and the clone having no `refs/replace` of
 *     its own (§13.4, "every other ref" is never fetched).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const mirrorModuleUrl = pathToFileURL(path.join(runnerDir, 'mirror.mjs')).href;
const load = () => import(mirrorModuleUrl);

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

/**
 * Every test here needs real POSIX mode bits (0700), real hardlinks (nlink)
 * and `git fsck`/`cat-file` semantics this suite checks directly — none of
 * which Windows gives the same meaning. The runner layer is POSIX/macOS-only
 * by design (design note v8 §1.2, §15.4 "Platform"; the existing
 * `runner-cli.test.ts` convention skips runner-layer tests on win32 the same
 * way).
 */
const WIN32_REASON =
  'runner/mirror.mjs checks POSIX mode bits (0700) and hardlink nlink counts directly; ' +
  'the runner layer is POSIX/macOS-only by design (v8 §1.2, §15.4 "Platform")';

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
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rp619-mirror-')));
  try {
    await fn(root);
  } finally {
    await removeFixture(root);
  }
};

/**
 * A bare origin with one commit ("seed") on `master`, plus a SECOND,
 * unrelated branch ("other") at a different commit — so a test reading
 * `defaultBranch` can tell "read the right branch" apart from "read any
 * branch". Returns `master`'s sha and tree sha (captured before anything
 * ever plants a `refs/replace` against it) and `other`'s sha.
 */
const makeOrigin = async (
  root: string,
): Promise<{ origin: string; seedSha: string; seedTreeSha: string; otherSha: string }> => {
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed-clone');
  gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
  gitOk(['clone', '-q', origin, seed], root);
  await writeFile(path.join(seed, 'seed.txt'), 'seed\n', 'utf8');
  gitOk(['add', '-A'], seed);
  gitOk(['commit', '-q', '-m', 'seed'], seed);
  gitOk(['push', '-q', 'origin', 'master'], seed);
  const seedSha = gitOk(['rev-parse', 'master'], seed);
  const seedTreeSha = gitOk(['rev-parse', 'master^{tree}'], seed);

  gitOk(['checkout', '-q', '-b', 'other'], seed);
  await writeFile(path.join(seed, 'other.txt'), 'other\n', 'utf8');
  gitOk(['add', '-A'], seed);
  gitOk(['commit', '-q', '-m', 'other'], seed);
  gitOk(['push', '-q', 'origin', 'other'], seed);
  const otherSha = gitOk(['rev-parse', 'other'], seed);

  return { origin, seedSha, seedTreeSha, otherSha };
};

/** Every file's absolute path, recursively, under `dir`. */
const listFiles = async (dir: string): Promise<string[]> => {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) files.push(abs);
    }
  };
  await walk(dir);
  return files;
};

/** sha256 over every file's bytes under `dir`, keyed by its path relative to `dir`. */
const hashTree = async (dir: string): Promise<Map<string, string>> => {
  const hashes = new Map<string, string>();
  for (const file of await listFiles(dir)) {
    const bytes = await readFile(file);
    hashes.set(path.relative(dir, file), createHash('sha256').update(bytes).digest('hex'));
  }
  return hashes;
};

const inodeOf = async (file: string): Promise<string> => {
  const info = await stat(file);
  return `${info.dev}:${info.ino}`;
};

describe('RP-619 S1 — createMirror', () => {
  it('creates a bare mirror repository under a mode-0700 state directory', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror } = await load();
      const stateDir = path.join(root, 'state');

      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');

      const stateStat = await stat(stateDir);
      expect(stateStat.isDirectory()).toBe(true);
      expect(stateStat.mode & 0o777).toBe(0o700);

      const isBare = gitOk(['-C', mirror, 'rev-parse', '--is-bare-repository'], root);
      expect(isBare).toBe('true');
    });
  });
});

describe('RP-619 S1 — fetchBase', () => {
  it("fetches a temporary local bare origin's default-branch head into refs/rig/base/<token>, and not its other branch", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase } = await load();
      const { origin, seedSha, otherSha } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';

      const returnedSha = await fetchBase({
        mirror,
        originUrl: `file://${origin}`,
        defaultBranch: 'master',
        token,
      });

      expect(returnedSha).toBe(seedSha);
      expect(returnedSha).not.toBe(otherSha);
      const recorded = gitOk(['-C', mirror, 'rev-parse', `refs/rig/base/${token}`], root);
      expect(recorded).toBe(seedSha);
    });
  });
});

describe('RP-619 S1 — cloneAt', () => {
  it('checks out the fetched sha on the requested branch, with the session journal excluded', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase, cloneAt } = await load();
      const { origin, seedSha } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';
      await fetchBase({ mirror, originUrl: `file://${origin}`, defaultBranch: 'master', token });

      // §1.3: clone directories live under `<state>/<token>/`.
      const dest = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest,
        branch: `runner/RP-619-${token}`,
      });

      const headSha = gitOk(['-C', dest, 'rev-parse', 'HEAD'], root);
      expect(headSha).toBe(seedSha);
      const branchName = gitOk(['-C', dest, 'symbolic-ref', '--short', 'HEAD'], root);
      expect(branchName).toBe(`runner/RP-619-${token}`);
      const content = await readFile(path.join(dest, 'seed.txt'), 'utf8');
      expect(content).toBe('seed\n');

      const excludeText = await readFile(path.join(dest, '.git', 'info', 'exclude'), 'utf8');
      expect(excludeText.split('\n')).toContain('.rig-session-run/');
    });
  });
});

describe('RP-619 S1 — assertMirrorUnshared', () => {
  it('passes on a pristine mirror and throws the moment one of its objects is shared (nlink > 1)', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase, assertMirrorUnshared } = await load();
      const { origin } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';
      await fetchBase({ mirror, originUrl: `file://${origin}`, defaultBranch: 'master', token });

      // A freshly fetched mirror owns every one of its own object files.
      // Checked with a manual try/catch, not `.resolves`/`.rejects`, so a
      // plain synchronous throw (which the plan's own wording allows) is
      // caught exactly like a rejected promise.
      let threwPristine = false;
      try {
        await assertMirrorUnshared({ mirror });
      } catch {
        threwPristine = true;
      }
      expect(threwPristine).toBe(false);

      // Hard-link one real object file elsewhere on the same filesystem,
      // raising its nlink to 2 without changing its content or its path.
      const objectFiles = await listFiles(path.join(mirror, 'objects'));
      expect(objectFiles.length).toBeGreaterThan(0);
      const victim = objectFiles[0] as string;
      const sharedCopy = path.join(root, 'shared-hardlink');
      await link(victim, sharedCopy);

      let threwShared = false;
      try {
        await assertMirrorUnshared({ mirror });
      } catch {
        threwShared = true;
      }
      expect(threwShared).toBe(true);
    });
  });
});

describe('RP-619 S1 — cloneAt makes a real object copy', () => {
  it("a clone's object files share no inode (dev+ino) with the mirror's", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase, cloneAt } = await load();
      const { origin } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';
      await fetchBase({ mirror, originUrl: `file://${origin}`, defaultBranch: 'master', token });

      // §1.3: clone directories live under `<state>/<token>/`.
      const dest = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest,
        branch: `runner/RP-619-${token}`,
      });

      const mirrorFiles = await listFiles(path.join(mirror, 'objects'));
      const cloneFiles = await listFiles(path.join(dest, '.git', 'objects'));
      expect(mirrorFiles.length).toBeGreaterThan(0);
      expect(cloneFiles.length).toBeGreaterThan(0);

      const mirrorInodes = new Set(await Promise.all(mirrorFiles.map(inodeOf)));
      for (const file of cloneFiles) {
        expect(mirrorInodes.has(await inodeOf(file))).toBe(false);
      }
    });
  });
});

describe('RP-619 S1 — cloneAt fetches only the named ref', () => {
  it('an object reachable only from refs/quarantine/x/head in the mirror never reaches a clone', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase, cloneAt } = await load();
      const { origin, seedSha } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';
      await fetchBase({ mirror, originUrl: `file://${origin}`, defaultBranch: 'master', token });

      // Plant a commit reachable only from a quarantine ref, via an
      // independent repository that only ever PUSHES into the mirror —
      // never a local-path clone FROM the mirror, which would hard-link the
      // mirror's own object files into the fixture (and defeat the very
      // "no sharing" invariant this suite otherwise checks).
      const scratch = path.join(root, 'scratch');
      await mkdir(scratch, { recursive: true });
      gitOk(['init', '-q', scratch], root);
      await writeFile(path.join(scratch, 'held.txt'), 'held content\n', 'utf8');
      gitOk(['add', '-A'], scratch);
      gitOk(['commit', '-q', '-m', 'held'], scratch);
      const quarantineSha = gitOk(['rev-parse', 'HEAD'], scratch);
      gitOk(['push', '-q', `file://${mirror}`, 'HEAD:refs/quarantine/x/head'], scratch);

      // §1.3: clone directories live under `<state>/<token>/`.
      const dest = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest,
        branch: `runner/RP-619-${token}`,
      });

      // Positive control: the clone really is a working repository that has
      // the BASE commit — this rules out the vacuous pass of a `cloneAt`
      // that does nothing at all, which would also fail to contain the
      // quarantine object, for the wrong reason (owner decision RP-662: a
      // missing-implementation Red is valid for the module as a whole, but
      // a placeholder that merely does nothing must not pass THIS test).
      execFileSync('git', ['-C', dest, 'cat-file', '-e', `${seedSha}^{commit}`], {
        env: withoutGitLocation(),
      });

      let hasObject = true;
      try {
        execFileSync('git', ['-C', dest, 'cat-file', '-e', `${quarantineSha}^{commit}`], {
          env: withoutGitLocation(),
        });
      } catch {
        hasObject = false;
      }
      expect(hasObject).toBe(false);
    });
  });
});

describe('RP-619 S1 — the clone and the mirror never share bytes', () => {
  it("corrupting the clone's own objects leaves the mirror's fsck clean and its pack bytes byte-for-byte unchanged", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase, cloneAt } = await load();
      const { origin } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';
      await fetchBase({ mirror, originUrl: `file://${origin}`, defaultBranch: 'master', token });

      // Give the MIRROR real pack bytes to protect — a single small commit
      // would otherwise stay loose, and there would be nothing to compare.
      gitOk(['repack', '-q', '-a', '-d'], mirror);
      const mirrorObjects = path.join(mirror, 'objects');
      const packBefore = (await listFiles(path.join(mirrorObjects, 'pack'))).filter((f) =>
        f.endsWith('.pack'),
      );
      expect(packBefore.length).toBeGreaterThan(0);
      const before = await hashTree(mirrorObjects);

      // §1.3: clone directories live under `<state>/<token>/`.
      const dest = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest,
        branch: `runner/RP-619-${token}`,
      });

      // Corrupt every object file `cloneAt` ITSELF wrote into the clone —
      // never a freshly repacked file, which would always be a brand-new,
      // independent inode regardless of whether `cloneAt` shared anything,
      // and so would prove nothing about sharing.
      const cloneObjectFiles = await listFiles(path.join(dest, '.git', 'objects'));
      expect(cloneObjectFiles.length).toBeGreaterThan(0);
      for (const file of cloneObjectFiles) {
        await chmod(file, 0o644); // git writes object files read-only
        const handle = await open(file, 'r+');
        try {
          await handle.write(Buffer.from([0xff, 0xff, 0xff, 0xff]), 0, 4, 0);
        } finally {
          await handle.close();
        }
      }

      // Independent oracle that the corruption actually took effect: the
      // clone's OWN fsck must now complain about its own objects.
      let cloneFsckStatus: number | null = 0;
      try {
        execFileSync('git', ['-C', dest, 'fsck'], { env: withoutGitLocation() });
      } catch (error) {
        cloneFsckStatus = (error as { status?: number | null }).status ?? 1;
      }
      expect(cloneFsckStatus).not.toBe(0);

      let fsckStatus: number | null = 0;
      try {
        execFileSync('git', ['-C', mirror, 'fsck'], { env: withoutGitLocation() });
      } catch (error) {
        fsckStatus = (error as { status?: number | null }).status ?? 1;
      }
      expect(fsckStatus).toBe(0);

      const after = await hashTree(mirrorObjects);
      expect(after).toEqual(before);
    });
  });
});

describe('RP-619 S1 — cloneAt ignores refs/replace', () => {
  it('a refs/replace planted in the mirror never changes what cloneAt checks out', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const { createMirror, fetchBase, cloneAt } = await load();
      const { origin, seedSha, seedTreeSha } = await makeOrigin(root);
      const stateDir = path.join(root, 'state');
      await createMirror({ stateDir });
      const mirror = path.join(stateDir, 'mirror.git');
      const token = 'f0e1d2c3';
      await fetchBase({ mirror, originUrl: `file://${origin}`, defaultBranch: 'master', token });

      // An unrelated commit with different content, planted as the base
      // commit's replacement — pushed INTO the mirror, never cloned FROM it.
      const replacement = path.join(root, 'replacement-scratch');
      await mkdir(replacement, { recursive: true });
      gitOk(['init', '-q', replacement], root);
      await writeFile(path.join(replacement, 'seed.txt'), 'REPLACED CONTENT\n', 'utf8');
      gitOk(['add', '-A'], replacement);
      gitOk(['commit', '-q', '-m', 'replacement'], replacement);
      const replacementSha = gitOk(['rev-parse', 'HEAD'], replacement);
      gitOk(['push', '-q', `file://${mirror}`, 'HEAD:refs/heads/replacement-holder'], replacement);
      gitOk(['replace', seedSha, replacementSha], mirror);

      // Independent oracle that the replace is actually live in the
      // mirror: a direct, default read of the base commit there resolves
      // to the REPLACEMENT's tree, not the seed commit's own.
      const treeSeenInMirror = gitOk(
        ['log', '-1', '--format=%T', `refs/rig/base/${token}`],
        mirror,
      );
      expect(treeSeenInMirror).not.toBe(seedTreeSha);

      // §1.3: clone directories live under `<state>/<token>/`.
      const dest = path.join(stateDir, token, 'clone');
      await cloneAt({
        mirror,
        ref: `refs/rig/base/${token}`,
        dest,
        branch: `runner/RP-619-${token}`,
      });

      const content = await readFile(path.join(dest, 'seed.txt'), 'utf8');
      expect(content).toBe('seed\n');
      const headTree = gitOk(['-C', dest, 'rev-parse', 'HEAD^{tree}'], root);
      expect(headTree).toBe(seedTreeSha);

      // §13.4: "quarantine refs, other attempts' refs and every other ref
      // are never fetched" — `refs/replace` is "every other ref" too.
      const replaceRefs = gitOk(['-C', dest, 'for-each-ref', 'refs/replace'], root);
      expect(replaceRefs).toBe('');
    });
  });
});
