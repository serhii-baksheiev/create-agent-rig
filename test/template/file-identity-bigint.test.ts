// RP-690: several filesystem-safety gates compare file identity
// (`dev`/`ino`) as plain JavaScript Numbers. An NTFS file id is 64 bits,
// with a sequence number in the top 16; two distinct ids above 2**53 can
// round to the same Number. This file pins the defect for the two sites
// below that reach it purely in-process (no spawned child's own stat
// call sits between the two reads being compared), using the exact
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
// reusing those files' own fixtures. This file covers the two remaining
// production sites that have neither a dedicated test file nor a reachable
// in-process seam, in each case stating which:
//
//  1. `claim-records.mjs`'s `readRepositoryFile` (the `currentOpened.dev
//     !== opened.dev || currentOpened.ino !== opened.ino` check, ~line
//     119-120) — reachable in-process through the exported
//     `readClaimForTicket`, same mechanism as above.
//  2. `claim-records.mjs`'s `assertRepositoryDirectory` (~line 141, feeding
//     the identical comparisons at `recordClaimTransition` ~line 764-765 and
//     `revalidateClaim`'s baseline path ~line 904-905) is NOT exported, and
//     every exported function that reaches it (`recordClaimTransition`,
//     `revalidateClaim`) calls a SPAWNED CHILD PROCESS in between the two
//     reads being compared (`replaceClaim`/`writeClaimExclusive`, which do
//     their own, separately-vulnerable `String(ino)` comparison inside that
//     child — see the header note below). Faking the parent-process reads
//     consistently while leaving the child's own real `statSync('.')` call
//     satisfied would require a SECOND preload injected into that child via
//     `NODE_OPTIONS` (which `withoutGitLocation()` does not strip) kept in
//     lock-step with the parent's fakes; that is a real seam, but building
//     and cross-checking two independently-faked processes for one test was
//     judged not to pay for itself here, given `assertRepositoryDirectory`
//     is the exact same one-line comparison already proven defective by test
//     1 above and by `readStateForSelection`'s test below. Proposed smallest
//     signature so a test CAN target it directly: export
//     `assertRepositoryDirectory` from `claim-records.mjs` with its existing
//     signature unchanged. The test below targets exactly that export; it
//     fails now because the export does not exist.
//
// `claim-records.mjs`'s own `writeClaimExclusive`/`replaceClaim` child
// script (~line 172, 186-187, 211, 231-232) compares `String(cwdStat.ino)`
// against `String(expectedDirectory.ino)` — both sides already-rounded
// Numbers stringified, the SAME kind of stat on both sides, so (per the
// item's own framing) the risk is a collision, not a false mismatch: two
// distinct large ids both round to the same Number and so to the same
// decimal string. This is the same defect class as `assertRepositoryDirectory`
// one level up, not a second independent one — fixing `assertRepositoryDirectory`
// (and the directory `statSync` the child script runs) to use `{ bigint: true }`
// throughout, comparing BigInts instead of decimal strings of a Number,
// closes both. Not independently tested here for the reason given above.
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

describe('run-state.mjs readStateForSelection — a 64-bit id collapse at the Number-compared identity check (RP-690)', () => {
  it('refuses when the two post-open reads of state.json collapse to equal Numbers but differ as BigInt', async () => {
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

describe('claim-records.mjs assertRepositoryDirectory — proposed export (RP-690)', () => {
  it('is not exported yet — the smallest signature to add so a direct test can target this site', async () => {
    const mod = (await import(pathToFileURL(claimRecordsModulePath).href)) as Record<
      string,
      unknown
    >;
    expect(
      mod.assertRepositoryDirectory,
      'assertRepositoryDirectory is not exported yet; the proposed signature is ' +
        'assertRepositoryDirectory(projectRoot: string, path: string, label: string) ' +
        '-> { resolved: string, dev: number, ino: number } (unchanged from its current ' +
        'private shape), exported with no other change',
    ).toBeTypeOf('function');
  });
});
