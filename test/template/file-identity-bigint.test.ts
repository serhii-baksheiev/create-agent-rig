// RP-690: several filesystem-safety gates compare file identity
// (`dev`/`ino`) as plain JavaScript Numbers. An NTFS file id is 64 bits,
// with a sequence number in the top 16; two distinct ids above 2**53 can
// round to the same Number. This file pins the defect, using the exact
// mechanism the owner asked for: `fs.lstatSync`/`fs.fstatSync` patched on
// the CJS `fs` module and re-synced into this file's already-imported ESM
// `node:fs` bindings (`syncBuiltinESMExports`), so the module under test
// sees two ids that are equal as Number and distinct as BigInt when asked
// `{ bigint: true }`. Independent oracle (`invariants.md`): `Number(a) ===
// Number(b)` is asserted directly in every test below, never inferred from
// the module under test.
//
// `appendItemRecordLine` (item-records.test.ts), `hashLocalArtifact`
// (evidence-attach.test.ts) and `findOutputHolders` (check-run-graceful.test.ts)
// carry their own RP-690 tests next to the existing tests for those modules,
// reusing those files' own fixtures. This file covers:
//
//  1. `run-state.mjs`'s `readStateForSelection` — the pre-open `lstatSync`
//     read compared against the first post-open `fstatSync` read.
//  2. `claim-records.mjs`'s `readRepositoryFile` (via the exported
//     `readClaimForTicket`) — two post-open `fstatSync` reads compared
//     against each other.
//  3. `claim-records.mjs`'s exported `assertRepositoryDirectory`, directly.
//     `recordClaimTransition` (~line 754-770) and `revalidateClaim`'s
//     baseline path (~line 894-910) each compare two of this function's own
//     return values, taken on either side of a spawned-child write — which
//     is why its return type is tested here rather than through either
//     caller's own two-call comparison.
//  4. `claim-records.mjs`'s `writeClaimExclusive` and `replaceClaim` child
//     scripts' own `String(statSync('.', { bigint: true }).ino)` comparison
//     against the parent's id (one test per script, via `revalidateClaim`'s
//     baseline-create path and `recordClaimTransition` respectively).
//     `withoutGitLocation()` strips only `GIT_LOCATION_VARS`, never
//     `NODE_OPTIONS`, so a `--require` preload set on `process.env.NODE_OPTIONS`
//     before the call fakes the child's own `statSync('.')` the same way the
//     parent's `lstatSync` is faked, in lock-step with it.
import { execFileSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universalDir, '.claude', 'scripts');
const runStateModulePath = path.join(scriptsDir, 'run-state.mjs');
const claimRecordsModulePath = path.join(scriptsDir, 'lib', 'claim-records.mjs');

const INO_BEFORE = 2n ** 60n + 1n;
const INO_AFTER = 2n ** 60n + 2n;
const FAKE_DEV = 9n;

/**
 * Patches `fs.lstatSync`/`fs.fstatSync` for ONE target path so that every
 * `fstatSync` of an fd opened against it, keyed by the N-th such open
 * (0-based), returns `beforeAfter[N]` (clamped to the last entry for any
 * further open) — `before`/`after` equal as Number, distinct as BigInt when
 * asked `{ bigint: true }`. `lstatSync(target)` itself is left real: neither
 * site this file tests reads `ino`/`dev` off an `lstatSync` call. Every
 * other path/fd, and this one asked with `{ bigint: true }`, goes to the
 * real implementation. Returns a `restore()` to undo the patch.
 */
const patchFstatByOpenOrder = (
  target: string,
  beforeAfter: readonly [bigint, bigint] = [INO_BEFORE, INO_AFTER],
): (() => void) => {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const originalOpenSync = fs.openSync;
  const originalFstatSync = fs.fstatSync;
  const fdToIndex = new Map<number, number>();
  let openIndex = 0;
  const fakeStat = (ino: bigint, bigint?: boolean) => ({
    isFile: () => true,
    isSymbolicLink: () => false,
    isDirectory: () => false,
    nlink: 1,
    size: 2,
    dev: bigint ? FAKE_DEV : Number(FAKE_DEV),
    ino: bigint ? ino : Number(ino),
  });
  fs.openSync = (...args: Parameters<typeof originalOpenSync>) => {
    const fd = originalOpenSync(...args);
    if (args[0] === target) {
      fdToIndex.set(fd, openIndex);
      openIndex += 1;
    }
    return fd;
  };
  // @ts-expect-error -- intentionally widening the CJS export's type for the fake branch
  fs.fstatSync = (fd: number, options?: { bigint?: boolean }) => {
    if (fdToIndex.has(fd)) {
      const idx = Math.min(fdToIndex.get(fd)!, beforeAfter.length - 1);
      return fakeStat(idx === 0 ? beforeAfter[0] : beforeAfter[1], options?.bigint);
    }
    return originalFstatSync(fd, options as never);
  };
  syncBuiltinESMExports();
  return () => {
    fs.openSync = originalOpenSync;
    fs.fstatSync = originalFstatSync;
    syncBuiltinESMExports();
  };
};

/**
 * Patches `fs.lstatSync`/`fs.fstatSync` for ONE target path for a different
 * shape of comparison: a pre-open `lstatSync(target)` read against a
 * post-open `fstatSync(fd)` read. The FIRST `lstatSync(target)` call returns
 * `before`; every later `lstatSync(target)` call and every `fstatSync` of an
 * fd opened against `target` return `after` — `before`/`after` equal as
 * Number, distinct as BigInt when asked `{ bigint: true }`. Returning the
 * SAME `after` id from every post-open read keeps any second, independent
 * identity re-check downstream internally consistent, so only the single
 * pre-open-vs-post-open comparison this file targets is exercised. Every
 * other path/fd, and this one asked with `{ bigint: true }`, goes to the
 * real implementation. Returns a `restore()` to undo the patch.
 */
const patchLstatThenFstat = (
  target: string,
  [before, after]: readonly [bigint, bigint] = [INO_BEFORE, INO_AFTER],
): (() => void) => {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const originalOpenSync = fs.openSync;
  const originalLstatSync = fs.lstatSync;
  const originalFstatSync = fs.fstatSync;
  const openedFds = new Set<number>();
  let lstatCalls = 0;
  const fakeStat = (ino: bigint, bigint?: boolean) => ({
    isFile: () => true,
    isSymbolicLink: () => false,
    isDirectory: () => false,
    nlink: 1,
    size: 2,
    dev: bigint ? FAKE_DEV : Number(FAKE_DEV),
    ino: bigint ? ino : Number(ino),
  });
  fs.openSync = (...args: Parameters<typeof originalOpenSync>) => {
    const fd = originalOpenSync(...args);
    if (args[0] === target) openedFds.add(fd);
    return fd;
  };
  // @ts-expect-error -- intentionally widening the CJS export's type for the fake branch
  fs.lstatSync = (p: string, options?: { bigint?: boolean }) => {
    if (p === target) {
      lstatCalls += 1;
      return fakeStat(lstatCalls === 1 ? before : after, options?.bigint);
    }
    return originalLstatSync(p, options as never);
  };
  // @ts-expect-error -- intentionally widening the CJS export's type for the fake branch
  fs.fstatSync = (fd: number, options?: { bigint?: boolean }) => {
    if (openedFds.has(fd)) return fakeStat(after, options?.bigint);
    return originalFstatSync(fd, options as never);
  };
  syncBuiltinESMExports();
  return () => {
    fs.openSync = originalOpenSync;
    fs.lstatSync = originalLstatSync;
    fs.fstatSync = originalFstatSync;
    syncBuiltinESMExports();
  };
};

const newProjectDir = async (prefix: string): Promise<string> =>
  realpath(await mkdtemp(path.join(tmpdir(), prefix)));

const git = (args: string[], cwd: string): string =>
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

const T0 = '2026-11-28T00:00:00.000Z';
const TARGET_SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const ticket = {
  id: 'RP-1',
  title: 'rp690 claim fixture',
  state: 'open',
  labels: [],
  blockedBy: [],
  blocks: [],
  priority: 1,
  createdAt: T0,
  updatedAt: T0,
  commentary: { count: 0, ids: [], complete: true },
};

/**
 * Patches `fs.lstatSync` for ONE directory path so each successive call on
 * it returns the next entry of `beforeAfter` (clamped to the last), as a
 * directory (`isDirectory` true, `isSymbolicLink` false) — equal as Number,
 * distinct as BigInt when asked `{ bigint: true }`. Every other path goes to
 * the real implementation. Returns a `restore()` to undo the patch.
 */
const patchDirectoryLstatByCallOrder = (
  target: string,
  beforeAfter: readonly [bigint, bigint] = [INO_BEFORE, INO_AFTER],
): (() => void) => {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const originalLstatSync = fs.lstatSync;
  let callIndex = 0;
  const fakeStat = (ino: bigint, bigint?: boolean) => ({
    isFile: () => false,
    isSymbolicLink: () => false,
    isDirectory: () => true,
    nlink: 1,
    size: 2,
    dev: bigint ? FAKE_DEV : Number(FAKE_DEV),
    ino: bigint ? ino : Number(ino),
  });
  // @ts-expect-error -- intentionally widening the CJS export's type for the fake branch
  fs.lstatSync = (p: string, options?: { bigint?: boolean }) => {
    if (p !== target) return originalLstatSync(p, options as never);
    const idx = Math.min(callIndex, beforeAfter.length - 1);
    callIndex += 1;
    return fakeStat(idx === 0 ? beforeAfter[0] : beforeAfter[1], options?.bigint);
  };
  syncBuiltinESMExports();
  return () => {
    fs.lstatSync = originalLstatSync;
    syncBuiltinESMExports();
  };
};

/**
 * Patches `fs.lstatSync` for ONE directory path to always return the SAME
 * directory identity (`isDirectory` true, `isSymbolicLink` false, the given
 * `ino`/`dev`) on every call — equal as Number, distinct as BigInt from its
 * own Number form when asked `{ bigint: true }`. Every other path goes to
 * the real implementation. Returns a `restore()` to undo the patch.
 */
const patchDirectoryIdentity = (
  target: string,
  { ino = INO_BEFORE, dev = FAKE_DEV }: { ino?: bigint; dev?: bigint } = {},
): (() => void) => {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const originalLstatSync = fs.lstatSync;
  const fakeStat = (bigint?: boolean) => ({
    isFile: () => false,
    isSymbolicLink: () => false,
    isDirectory: () => true,
    nlink: 1,
    size: 2,
    dev: bigint ? dev : Number(dev),
    ino: bigint ? ino : Number(ino),
  });
  // @ts-expect-error -- intentionally widening the CJS export's type for the fake branch
  fs.lstatSync = (p: string, options?: { bigint?: boolean }) => {
    if (p === target) return fakeStat(options?.bigint);
    return originalLstatSync(p, options as never);
  };
  syncBuiltinESMExports();
  return () => {
    fs.lstatSync = originalLstatSync;
    syncBuiltinESMExports();
  };
};

/**
 * Writes a CJS preload that fakes `statSync('.')` the same way
 * `patchDirectoryIdentity` fakes the parent's `lstatSync`: BigInt `ino`/`dev`
 * when asked `{ bigint: true }`, their Number form otherwise. Loaded into a
 * child via `NODE_OPTIONS=--require <path>`, which reaches the child because
 * `withoutGitLocation()` strips only `GIT_LOCATION_VARS`.
 */
const writeCwdStatPreload = async (ino: bigint, dev: bigint): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rp690-preload-'));
  const preloadPath = path.join(dir, 'fake-cwd-stat.cjs');
  await writeFile(
    preloadPath,
    [
      "'use strict';",
      "const fs = require('node:fs');",
      'const original = fs.statSync;',
      `const INO = ${ino}n;`,
      `const DEV = ${dev}n;`,
      'fs.statSync = function (target, options) {',
      "  if (target !== '.') return original.call(this, target, options);",
      '  return options && options.bigint',
      '    ? { dev: DEV, ino: INO }',
      '    : { dev: Number(DEV), ino: Number(INO) };',
      '};',
      '',
    ].join('\n'),
  );
  return preloadPath;
};

/** Sets `NODE_OPTIONS` for the duration of `fn`, restoring whatever was there before. */
const withNodeOptionsPreload = async <T>(preloadPath: string, fn: () => T): Promise<T> => {
  const original = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${preloadPath}`;
  try {
    return fn();
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
  }
};

describe('run-state.mjs readStateForSelection — a 64-bit id collapse at the Number-compared identity check (RP-690)', () => {
  it('refuses when the pre-open lstat and the post-open fstat of state.json collapse to equal Numbers but differ as BigInt', async () => {
    const runDir = await newProjectDir('rp690-run-state-');
    const { statePathIn, readStateForSelection } = (await import(
      pathToFileURL(runStateModulePath).href
    )) as {
      statePathIn: (runDir: string) => string;
      readStateForSelection: (runDir: string) => Record<string, unknown>;
    };
    const statePath = statePathIn(runDir);
    await writeFile(statePath, '{}\n');

    // The oracle this test relies on: the two ids really do collapse.
    expect(Number(INO_BEFORE)).toBe(Number(INO_AFTER));

    const restore = patchLstatThenFstat(statePath);
    try {
      // Desired/fixed behaviour: the two reads differ as BigInt, so this
      // throws "run state changed during validation" instead of returning
      // the parsed state.
      expect(() => readStateForSelection(runDir)).toThrow(/run state changed during validation/);
    } finally {
      restore();
    }
  });
});

describe('claim-records.mjs readRepositoryFile (via readClaimForTicket) — a 64-bit id collapse at the Number-compared identity check (RP-690)', () => {
  it('refuses when the two post-open reads of the claim record collapse to equal Numbers but differ as BigInt', async () => {
    const projectRoot = await newProjectDir('rp690-claim-records-');
    const claimsDir = path.join(projectRoot, '.rig', 'claims');
    await mkdir(claimsDir, { recursive: true });
    const claimPath = path.join(claimsDir, 'RP-1.json');
    const validClaim = {
      schemaVersion: 1,
      ticket: 'RP-1',
      fingerprints: {
        scope: { algorithm: 'sha256', value: '0'.repeat(64), targetSha: null },
        commentary: { algorithm: 'sha256', value: '0'.repeat(64), count: 0 },
      },
    };
    await writeFile(claimPath, `${JSON.stringify(validClaim, null, 2)}\n`);

    // The oracle this test relies on: the two ids really do collapse.
    expect(Number(INO_BEFORE)).toBe(Number(INO_AFTER));

    const { readClaimForTicket } = (await import(pathToFileURL(claimRecordsModulePath).href)) as {
      readClaimForTicket: (input: { projectRoot: string; ticket: { id: string } }) => unknown;
    };
    const restore = patchFstatByOpenOrder(claimPath);
    try {
      // Desired/fixed behaviour: the two reads differ as BigInt, so this
      // throws "claim record changed during validation" instead of
      // returning the parsed claim.
      expect(() => readClaimForTicket({ projectRoot, ticket: { id: 'RP-1' } })).toThrow(
        /claim record changed during validation/,
      );
    } finally {
      restore();
    }
  });
});

// `recordClaimTransition` and `revalidateClaim`'s baseline path take both
// comparison sides from this function's return value, which is why its
// return type is what is tested here, not either caller's own comparison.
describe('claim-records.mjs assertRepositoryDirectory — a 64-bit id collapse at the Number-compared identity check (RP-690)', () => {
  it('returns a distinct BigInt ino for two successive calls on the same directory, equal only as Number', async () => {
    const projectRoot = await newProjectDir('rp690-assert-repo-dir-');
    const target = path.join(projectRoot, 'child');
    await mkdir(target, { recursive: true });
    const { assertRepositoryDirectory } = (await import(
      pathToFileURL(claimRecordsModulePath).href
    )) as {
      assertRepositoryDirectory: (
        projectRoot: string,
        dirPath: string,
        label: string,
      ) => { resolved: string; dev: bigint; ino: bigint };
    };

    // The oracle this test relies on: the two ids really do collapse.
    expect(Number(INO_BEFORE)).toBe(Number(INO_AFTER));

    const restore = patchDirectoryLstatByCallOrder(target);
    try {
      const first = assertRepositoryDirectory(projectRoot, target, 'claim directory .rig/claims');
      const second = assertRepositoryDirectory(projectRoot, target, 'claim directory .rig/claims');
      // Desired/fixed behaviour: each call's `ino` is the exact BigInt fed
      // to it, so the two differ even though they collapse to one Number.
      expect(first.ino).toBe(INO_BEFORE);
      expect(second.ino).toBe(INO_AFTER);
      expect(first.ino).not.toBe(second.ino);
    } finally {
      restore();
    }
  });
});

describe("claim-records.mjs writeClaimExclusive — the child script's own String(ino) comparison (RP-690)", () => {
  it('creates the baseline claim when the spawned child\'s statSync(".", { bigint: true }) matches the parent\'s own 64-bit id', async () => {
    const projectRoot = await newProjectDir('rp690-write-claim-exclusive-');
    git(['init', '-q', '-b', 'master'], projectRoot);
    await mkdir(path.join(projectRoot, '.rig'), { recursive: true });
    await writeFile(
      path.join(projectRoot, '.rig', 'revalidation.json'),
      JSON.stringify({
        schemaVersion: 1,
        detection: {
          mode: 'pull',
          sources: ['run-state', 'journal'],
          acceptedLatency: '24h',
          push: false,
        },
        pairedFacts: [],
      }),
    );
    git(['add', '.rig/revalidation.json'], projectRoot);
    git(['commit', '-q', '-m', 'seed contract'], projectRoot);

    const claimsDir = path.join(projectRoot, '.rig', 'claims');
    const restoreParent = patchDirectoryIdentity(claimsDir);
    try {
      const preloadPath = await writeCwdStatPreload(INO_BEFORE, FAKE_DEV);
      const { revalidateClaim } = (await import(pathToFileURL(claimRecordsModulePath).href)) as {
        revalidateClaim: (input: Record<string, unknown>) => { result: string };
      };
      const result = await withNodeOptionsPreload(preloadPath, () =>
        revalidateClaim({
          projectRoot,
          ticket,
          point: 'SELECT',
          claimedState: 'in-progress',
          targetSha: TARGET_SHA,
          allowCreate: true,
          isResume: false,
        }),
      );
      // Desired/fixed behaviour: the child's bigint stat stringifies to the
      // same 64-bit id the parent passed, so the baseline write succeeds.
      expect(result.result, JSON.stringify(result)).toBe('BASELINE_CREATED');
    } finally {
      restoreParent();
    }
  });
});

describe("claim-records.mjs replaceClaim — the child script's own String(ino) comparison (RP-690)", () => {
  it('records a claim transition when the spawned child\'s statSync(".", { bigint: true }) matches the parent\'s own 64-bit id', async () => {
    const projectRoot = await newProjectDir('rp690-replace-claim-');
    const claimsDir = path.join(projectRoot, '.rig', 'claims');
    await mkdir(claimsDir, { recursive: true });
    const claimPath = path.join(claimsDir, 'RP-1.json');
    const validClaim = {
      schemaVersion: 1,
      ticket: 'RP-1',
      fingerprints: {
        scope: { algorithm: 'sha256', value: '0'.repeat(64), targetSha: null },
        commentary: { algorithm: 'sha256', value: '0'.repeat(64), count: 0 },
      },
    };
    await writeFile(claimPath, `${JSON.stringify(validClaim, null, 2)}\n`);

    const restoreParent = patchDirectoryIdentity(claimsDir);
    try {
      const preloadPath = await writeCwdStatPreload(INO_BEFORE, FAKE_DEV);
      const { recordClaimTransition } = (await import(
        pathToFileURL(claimRecordsModulePath).href
      )) as {
        recordClaimTransition: (input: Record<string, unknown>) => { claimedState: string } | null;
      };
      const result = await withNodeOptionsPreload(preloadPath, () =>
        recordClaimTransition({ projectRoot, ticket: { id: 'RP-1' }, claimedState: 'in-progress' }),
      );
      // Desired/fixed behaviour: same mechanism as above — the transition persists.
      expect(result).toEqual({ claimedState: 'in-progress' });
    } finally {
      restoreParent();
    }
  });
});
