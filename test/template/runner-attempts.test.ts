import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-618 — the attempt store (design note v2, item b; trust model LOCAL: one
 * machine, one clone, sequential — RP-403 v0 scope).
 *
 * `<git-common-dir>/rig-runner/attempts/<item>.json`, created exclusively
 * (`wx`) and fsynced, reusing the run-journal lock pattern
 * (`run-journal.mjs`'s `acquireLock`/`releaseLock`). This module does not
 * exist yet — every test here imports it fresh, inside the test body, so a
 * missing-module failure in one `it` never hides the others.
 *
 * The pinned surface (report's own words, repeated here so the failing
 * import names exactly what Green has to satisfy):
 *   acquire({ commonDir, item, token, baseSha, branch, worktree, now })
 *     -> { ok: true, record } | { ok: false, reason: 'exists', record }
 *   reconcile({ commonDir, item, now, isAlive })
 *     -> { verdict: 'hold' | 'interrupted' | 'absent', reason }
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const attemptsModuleUrl = pathToFileURL(path.join(runnerDir, 'attempts.mjs')).href;
const load = () => import(attemptsModuleUrl);

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

const newStore = async (): Promise<string> => {
  // realpath: mkdtemp can return a path through a symlink (e.g. macOS
  // /var -> /private/var), and git always reports the resolved form — see
  // `queue.test.ts`'s `scratch` helper for the same fix.
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'rig-runner-attempts-')));
  tempRoots.push(dir);
  return dir;
};

/** A child process that does nothing but call `acquire` once and report the result. */
const acquireChildScript = (commonDir: string, item: string, token: string): string =>
  `import { acquire } from ${JSON.stringify(attemptsModuleUrl)};\n` +
  `const res = acquire({ commonDir: ${JSON.stringify(commonDir)}, item: ${JSON.stringify(item)}, ` +
  `token: ${JSON.stringify(token)}, baseSha: 'x', branch: 'runner/x', worktree: '/tmp/x', ` +
  `now: '2026-01-01T00:00:00.000Z' });\n` +
  `process.stdout.write(JSON.stringify(res));\n`;

const runChildScript = (script: string): Promise<{ code: number; stdout: string; out: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], {}, (error, stdout, stderr) =>
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        stdout,
        out: stdout + stderr,
      }),
    );
  });

describe('RP-618 acceptance 3 — two acquirers on one clone: exactly one wins', () => {
  it('two concurrent acquirers for the same item: exactly one reports ok:true, and the on-disk record carries its token', async () => {
    const commonDir = await newStore();
    const [a, b] = await Promise.all([
      runChildScript(acquireChildScript(commonDir, 'IT-1', 'token-a')),
      runChildScript(acquireChildScript(commonDir, 'IT-1', 'token-b')),
    ]);

    const parse = (res: { code: number; stdout: string; out: string }) => {
      expect(res.code, res.out).toBe(0);
      return JSON.parse(res.stdout) as { ok: boolean; reason?: string; record?: { token: string } };
    };
    const resA = parse(a);
    const resB = parse(b);

    const winners = [resA, resB].filter((r) => r.ok === true);
    expect(winners).toHaveLength(1);
    const losers = [resA, resB].filter((r) => r.ok === false);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.reason).toBe('exists');

    const onDisk = JSON.parse(
      await readFile(path.join(commonDir, 'rig-runner', 'attempts', 'IT-1.json'), 'utf8'),
    ) as { token: string };
    expect(onDisk.token).toBe(winners[0]?.record?.token);
  });
});

describe('RP-618 reconcile — a missing registration is not evidence of safety', () => {
  // A crash between the `effect-started` write (fsynced before the spawn) and
  // the registration the runner appends right after it must reconcile to
  // HOLD — never a re-dispatch. `isAlive` reports the pid dead here on
  // purpose: an implementation that decided hold-vs-interrupted from
  // `isAlive` alone (`isAlive() ? hold : interrupted`) would read this one
  // case as `interrupted`, so the missing registration has to be the only
  // thing that can produce `hold` for this test to be non-vacuous — see the
  // contrast case below, which is identical except for `register()`.
  it('effect-started with no registration reconciles to HOLD even when the pid reports dead', async () => {
    const { acquire, recordEffectStarted, reconcile } = await load();
    const commonDir = await newStore();
    const acquired = acquire({
      commonDir,
      item: 'IT-2',
      token: 'tok-1',
      baseSha: 'x',
      branch: 'runner/x',
      worktree: '/tmp/x',
      now: '2026-01-01T00:00:00.000Z',
    });
    expect(acquired.ok).toBe(true);
    recordEffectStarted({
      commonDir,
      item: 'IT-2',
      effectStarted: {
        token: 'tok-1',
        harness: 'claude',
        permissionMode: 'default',
        argvDigest: 'abc',
        maxTurns: 10,
      },
    });

    const verdict = reconcile({
      commonDir,
      item: 'IT-2',
      now: '2026-01-01T00:05:00.000Z',
      isAlive: () => false,
    });
    expect(verdict.verdict).toBe('hold');

    // The record still blocks a second acquirer — a HOLD is not a release.
    const second = acquire({
      commonDir,
      item: 'IT-2',
      token: 'tok-2',
      baseSha: 'x',
      branch: 'runner/y',
      worktree: '/tmp/y',
      now: '2026-01-01T00:06:00.000Z',
    });
    expect(second.ok).toBe(false);
  });

  // The contrast case, so "always HOLD regardless of input" cannot pass this
  // file: a FULLY registered attempt whose process is confirmed dead
  // reconciles to `interrupted`, carrying the observed facts — never HOLD.
  it('a registered attempt whose process is confirmed dead reconciles to interrupted, not HOLD', async () => {
    const { acquire, recordEffectStarted, register, reconcile } = await load();
    const commonDir = await newStore();
    acquire({
      commonDir,
      item: 'IT-3',
      token: 'tok-3',
      baseSha: 'x',
      branch: 'runner/x',
      worktree: '/tmp/x',
      now: '2026-01-01T00:00:00.000Z',
    });
    recordEffectStarted({
      commonDir,
      item: 'IT-3',
      effectStarted: {
        token: 'tok-3',
        harness: 'claude',
        permissionMode: 'default',
        argvDigest: 'abc',
        maxTurns: 10,
      },
    });
    register({
      commonDir,
      item: 'IT-3',
      token: 'tok-3',
      checkRunPid: 99999,
      startTime: '2026-01-01T00:01:00.000Z',
    });

    const verdict = reconcile({
      commonDir,
      item: 'IT-3',
      now: '2026-01-01T00:05:00.000Z',
      isAlive: () => false,
    });
    expect(verdict.verdict).toBe('interrupted');
  });
});

describe('RP-618 scope — the declared limit', () => {
  // Scope: "Declared limit, stated in the file and tested: two clones on one
  // machine are not protected against each other." Pinned the same way
  // `doctor.mjs`'s `UNCHECKED` is (`invariants.md`, "State the limits — and
  // test them"): the module's own source text must carry the exact header
  // phrase below, AND the behaviour it describes must really hold — both
  // checked here, so the claim cannot silently drift into overstatement OR
  // go stale once the code changes.
  const LIMIT_PHRASE = 'two clones on one machine are not protected against each other';

  it('states the two-clones-on-one-machine limit verbatim, and the behaviour matches: both clones win', async () => {
    const source = await readFile(path.join(runnerDir, 'attempts.mjs'), 'utf8');
    expect(source).toContain(LIMIT_PHRASE);

    // Two separate clones = two separate common dirs with no relationship to
    // each other at all — not two worktrees of one repo (that case is
    // covered, and is supposed to behave differently, elsewhere).
    const cloneA = await newStore();
    const cloneB = await newStore();
    const { acquire } = await load();
    const resA = acquire({
      commonDir: cloneA,
      item: 'SHARED-ID',
      token: 'tok-a',
      baseSha: 'x',
      branch: 'runner/a',
      worktree: '/tmp/a',
      now: '2026-01-01T00:00:00.000Z',
    });
    const resB = acquire({
      commonDir: cloneB,
      item: 'SHARED-ID',
      token: 'tok-b',
      baseSha: 'x',
      branch: 'runner/b',
      worktree: '/tmp/b',
      now: '2026-01-01T00:00:00.000Z',
    });
    // The declared limit, demonstrated: nothing coordinates across clones,
    // so BOTH acquirers win — the opposite of the single-clone acceptance
    // test above, on purpose.
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
  });
});

describe('RP-618 — the store survives removing a linked worktree', () => {
  const git = (args: string[], cwd: string): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      execFile(
        'git',
        ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
        { cwd, env: withoutGitLocation() },
        (error, stdout, stderr) =>
          resolve({
            code: error ? ((error as { code?: number }).code ?? 1) : 0,
            out: stdout + stderr,
          }),
      );
    });
  const gitOk = async (args: string[], cwd: string): Promise<string> => {
    const result = await git(args, cwd);
    if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.out}`);
    return result.out;
  };

  // The pinned interface takes `commonDir` explicitly (never resolves it from
  // `cwd` internally) — so the resolver is its own, separately pinned export:
  // `commonDirOf(cwd)`, read with `git rev-parse --path-format=absolute
  // --git-common-dir`, exactly as `queue/checkout.mjs`'s `mainCheckoutRoot`
  // resolves the repository root (but returning the common dir itself, not
  // its parent).
  it('acquiring from inside a linked worktree lands the record under the MAIN repo, and it survives `git worktree remove`', async () => {
    const mainRepo = await newStore();
    await gitOk(['init', '-q', '-b', 'master'], mainRepo);
    await gitOk(['commit', '-q', '--allow-empty', '-m', 'seed'], mainRepo);
    const linked = path.join(mainRepo, '..', `${path.basename(mainRepo)}-wt`);
    tempRoots.push(linked);
    await gitOk(['worktree', 'add', linked, '-b', 'runner/x'], mainRepo);

    const { commonDirOf, acquire } = await load();
    const commonDir = commonDirOf(linked);
    // The common dir resolved from inside the WORKTREE is the MAIN repo's
    // `.git` — never the worktree's own `.git/worktrees/<name>` gitdir.
    expect(commonDir).toBe(path.join(mainRepo, '.git'));

    const acquired = acquire({
      commonDir,
      item: 'WT-1',
      token: 'tok-wt',
      baseSha: 'x',
      branch: 'runner/x',
      worktree: linked,
      now: '2026-01-01T00:00:00.000Z',
    });
    expect(acquired.ok).toBe(true);
    const recordPath = path.join(mainRepo, '.git', 'rig-runner', 'attempts', 'WT-1.json');
    expect(existsSync(recordPath)).toBe(true);
    // Never under the worktree's own private gitdir.
    expect(existsSync(path.join(mainRepo, '.git', 'worktrees'))).toBe(true);
    expect(
      existsSync(path.join(mainRepo, '.git', 'worktrees', path.basename(linked), 'rig-runner')),
    ).toBe(false);

    await gitOk(['worktree', 'remove', linked], mainRepo);
    expect(existsSync(linked)).toBe(false);
    expect(existsSync(recordPath)).toBe(true);
  });
});

// Controller decision D3: a shared, validated record-path builder — never a
// second, unvalidated spelling of the path — is what every store operation
// goes through, and an item id outside the strict pattern
// (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, no `..`) is refused rather than
// joined into a filesystem path. Today `recordPathOf` validates nothing, so
// `item: '../../../evil'` with `commonDir` escapes the store entirely — this
// is the exact probe `security-scanner`'s report ran. The expected malicious
// path below is computed independently of `recordPathOf` (plain `path.join`
// arithmetic on the same traversal), so this cannot pass merely because
// production's own path builder agrees with itself.
describe('RP-618 controller decision D3 — an invalid item id is refused, never joined into a store path', () => {
  it('acquire refuses a path-traversal item id, and never creates a file outside the store', async () => {
    const { acquire } = await load();
    // `commonDir` is nested two levels inside the owned mkdtemp root, so the
    // traversal below stays inside the root `afterEach` removes.
    const storeRoot = await newStore();
    const commonDir = path.join(storeRoot, 'a', 'b');
    await mkdir(commonDir, { recursive: true });
    const maliciousItem = '../../../evil';
    const escapedPath = path.join(commonDir, 'rig-runner', 'attempts', `${maliciousItem}.json`);

    expect(() =>
      acquire({
        commonDir,
        item: maliciousItem,
        token: 'tok',
        baseSha: 'x',
        branch: 'runner/x',
        worktree: '/tmp/x',
        now: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow();
    expect(existsSync(escapedPath)).toBe(false);
  });
});

// Controller decision D4: a record that EXISTS but cannot be parsed —
// truncated by a crash mid-rewrite, or simply empty — reconciles to `hold`,
// never `absent`. `absent` tells a future caller there is nothing to
// reconcile, which is exactly the "missing registration is not evidence of
// safety" case the item itself names (a crash leaves `writeRecordSync`'s
// truncate-then-write with only the truncate having landed).
describe('RP-618 controller decision D4 — a present but unparseable record reconciles to hold, never absent', () => {
  it('an existing but empty record file reconciles to hold, not absent', async () => {
    const { reconcile } = await load();
    const commonDir = await newStore();
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', 'IT-4.json');
    await mkdir(path.dirname(recordPath), { recursive: true });
    await writeFile(recordPath, '');

    const verdict = reconcile({
      commonDir,
      item: 'IT-4',
      now: '2026-01-01T00:05:00.000Z',
      isAlive: () => false,
    });

    expect(verdict.verdict).toBe('hold');
  });
});

// Controller decision D5: `recordEffectStarted` refuses when the
// `effectStarted.token` it is given differs from the record's own token on
// disk — a loser from a lost `acquire` race must not be able to overwrite
// the winner's record. Today's `{ ...record, effectStarted }` spread compares
// nothing, so the loser's write silently lands.
describe('RP-618 controller decision D5 — recordEffectStarted refuses a token that does not match the record', () => {
  it('a token mismatch is refused, and the on-disk record is left exactly as the winner wrote it', async () => {
    const { acquire, recordEffectStarted } = await load();
    const commonDir = await newStore();
    acquire({
      commonDir,
      item: 'IT-5',
      token: 'winner-token',
      baseSha: 'x',
      branch: 'runner/x',
      worktree: '/tmp/x',
      now: '2026-01-01T00:00:00.000Z',
    });

    expect(() =>
      recordEffectStarted({
        commonDir,
        item: 'IT-5',
        effectStarted: {
          token: 'loser-token',
          harness: 'claude',
          permissionMode: 'default',
          argvDigest: 'abc',
          maxTurns: 10,
        },
      }),
    ).toThrow();

    const onDisk = JSON.parse(
      await readFile(path.join(commonDir, 'rig-runner', 'attempts', 'IT-5.json'), 'utf8'),
    ) as { token: string; effectStarted?: unknown };
    expect(onDisk.token).toBe('winner-token');
    expect(onDisk.effectStarted).toBeUndefined();
  });
});

// code-reviewer round-2 finding N3b (`runner/attempts.mjs:142`): the B6 fix
// has only its token-mismatch branch under test (D5, above) — the OTHER half,
// `existing.status !== 'ok'` refusing a record that was never acquired (or
// was already released), has no test at all; its own docstring at :159-160
// concedes the sibling `register` path is uncovered, and the same gap exists
// here. Independent oracle: the record file's absence is asserted with plain
// `existsSync` on the literal path, never through this module's own reader.
describe('RP-618 gate-round-2 blocker N3b — recordEffectStarted refuses on a record that was never acquired', () => {
  it('recordEffectStarted on a missing record throws and creates no file', async () => {
    const { recordEffectStarted } = await load();
    const commonDir = await newStore();
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', 'IT-6.json');

    expect(() =>
      recordEffectStarted({
        commonDir,
        item: 'IT-6',
        effectStarted: {
          token: 'tok',
          harness: 'claude',
          permissionMode: 'default',
          argvDigest: 'abc',
          maxTurns: 10,
        },
      }),
    ).toThrow();
    expect(existsSync(recordPath)).toBe(false);
  });
});

// code-reviewer round-2 finding N3a (`runner/attempts.mjs:164`): the B6 fix
// has no test for `register` refusing a record that was never acquired —
// its own docstring (:159-160) says so explicitly. Independent oracle: the
// record file's absence is asserted with plain `existsSync` on the literal
// path, never through this module's own reader.
describe('RP-618 gate-round-2 blocker N3a — register refuses on a record that was never acquired', () => {
  it('register on a missing record throws and creates no file', async () => {
    const { register } = await load();
    const commonDir = await newStore();
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', 'IT-7.json');

    expect(() =>
      register({
        commonDir,
        item: 'IT-7',
        token: 'tok',
        checkRunPid: 12345,
        startTime: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow();
    expect(existsSync(recordPath)).toBe(false);
  });
});

// security-scanner round-2 finding B2c (`runner/attempts.mjs:162`): `register`
// compares no token, unlike its sibling `recordEffectStarted` — so a foreign
// caller holding no token can overwrite the winner's registration. Probed by
// the scanner: a foreign `register({checkRunPid:999999})` over a live winner
// flipped `reconcile` from `hold` to `interrupted` while the winner's process
// was still alive. Independent oracle: the on-disk record is read with plain
// `readFile`/`JSON.parse`, never through this module's own reader.
describe('RP-618 gate-round-2 blocker B2c — register refuses a token that does not match the record', () => {
  it('a token mismatch is refused, and the on-disk record is left exactly as the winner wrote it', async () => {
    const { acquire, register } = await load();
    const commonDir = await newStore();
    acquire({
      commonDir,
      item: 'IT-8',
      token: 'winner-token',
      baseSha: 'x',
      branch: 'runner/x',
      worktree: '/tmp/x',
      now: '2026-01-01T00:00:00.000Z',
    });

    expect(() =>
      register({
        commonDir,
        item: 'IT-8',
        token: 'loser-token',
        checkRunPid: 999999,
        startTime: '2026-01-01T00:01:00.000Z',
      }),
    ).toThrow();

    const onDisk = JSON.parse(
      await readFile(path.join(commonDir, 'rig-runner', 'attempts', 'IT-8.json'), 'utf8'),
    ) as { token: string; registration?: unknown };
    expect(onDisk.token).toBe('winner-token');
    expect(onDisk.registration).toBeUndefined();
  });
});

// security-scanner round-2 finding — the JSON-`null` record shape (B2c's
// "null spread" half, and advisory 4): a record file containing valid JSON
// `null` parses as `{status: 'ok', record: null}`, so `reconcile` crashes
// reading `.registration` off `null` (a TypeError, not an answer), and
// `recordEffectStarted` with a TOKEN-LESS `effectStarted` spreads `null`
// into `{}` and writes a token-less record silently — `undefined !==
// undefined` is false, so the mismatch check this file already pins (D5)
// cannot catch it; a tokened `effectStarted` would be caught by that same
// mismatch check and would not isolate this shape rule, which is why this
// probe is token-less. Independent oracle: the on-disk bytes are read with
// plain `readFile`, never through this module's own reader.
describe('RP-618 gate-round-2 blocker — a JSON-null record reconciles to hold (no crash) and refuses register/recordEffectStarted', () => {
  it('a null record reconciles to hold without throwing a TypeError, and a token-less recordEffectStarted is refused rather than silently written', async () => {
    const { reconcile, recordEffectStarted } = await load();
    const commonDir = await newStore();
    const item = 'IT-9';
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    await mkdir(path.dirname(recordPath), { recursive: true });
    await writeFile(recordPath, 'null');

    let verdict: { verdict: string } | undefined;
    let reconcileThrew: unknown;
    try {
      verdict = reconcile({
        commonDir,
        item,
        now: '2026-01-01T00:05:00.000Z',
        isAlive: () => false,
      });
    } catch (error) {
      reconcileThrew = error;
    }
    expect(reconcileThrew, String(reconcileThrew)).toBeUndefined();
    expect(verdict?.verdict).toBe('hold');

    expect(() =>
      recordEffectStarted({
        commonDir,
        item,
        effectStarted: {
          harness: 'claude',
          permissionMode: 'default',
          argvDigest: 'abc',
          maxTurns: 10,
        },
      }),
    ).toThrow();

    const onDiskAfter = await readFile(recordPath, 'utf8');
    expect(onDiskAfter).toBe('null');
  });
});

describe('RP-619 r4 S3 — the attempt store never follows a symlinked ancestor', () => {
  it('a symlinked rig-runner/ directory: acquire, listRecords and release each refuse, never reaching through it', async () => {
    const { acquire, listRecords, release } = await load();
    const commonDir = await newStore();
    const item = 'RP-901';
    const token = 'tok-901';

    // The REAL attempts dir lives OUTSIDE commonDir; `rig-runner` inside
    // commonDir is a symlink to it. A hand-written fixture record proves
    // listRecords is reading through the symlink today, not production's
    // own write.
    const outsideRealDir = await newStore();
    const realAttemptsDir = path.join(outsideRealDir, 'attempts');
    await mkdir(realAttemptsDir, { recursive: true });
    const realRecordPath = path.join(realAttemptsDir, `${item}.json`);
    await writeFile(
      realRecordPath,
      JSON.stringify({ item, token, baseSha: 'b', branch: 'runner/901', worktree: '/w' }),
    );
    const { symlink } = await import('node:fs/promises');
    await symlink(outsideRealDir, path.join(commonDir, 'rig-runner'));

    // Read: listRecords must FAIL CLOSED (throw) rather than silently
    // return an empty list — `runner.mjs:1049` reads
    // `listRecords(...).length > 0` to decide whether an attempt is already
    // in flight, so a silent `[]` here is read as "nothing in flight" even
    // though a real record exists behind the symlink. That is not safe, so
    // this must be a throw, not merely an empty answer.
    expect
      .soft(() => listRecords({ commonDir }), 'listRecords must throw, not silently return []')
      .toThrow();

    // Write: acquire for a DIFFERENT item must refuse — by throwing — rather
    // than create a record inside the symlink target.
    const otherItem = 'RP-902';
    expect
      .soft(
        () =>
          acquire({
            commonDir,
            item: otherItem,
            token: 'tok-902',
            baseSha: 'b',
            branch: 'runner/902',
            worktree: '/w',
            now: '2026-01-01T00:00:00.000Z',
          }),
        'acquire must throw, not silently write through the symlink',
      )
      .toThrow();
    expect.soft(existsSync(path.join(realAttemptsDir, `${otherItem}.json`))).toBe(false);

    // Delete: release must refuse — by throwing — rather than reach through
    // the symlink to delete the real, pre-existing record.
    expect
      .soft(
        () => release({ commonDir, item }),
        'release must throw, not silently delete through the symlink',
      )
      .toThrow();
    expect.soft(existsSync(realRecordPath)).toBe(true);
  });

  it('a symlinked attempts/ directory (rig-runner itself real): acquire, listRecords and release each refuse', async () => {
    const { acquire, listRecords, release } = await load();
    const commonDir = await newStore();
    const item = 'RP-903';
    const token = 'tok-903';

    await mkdir(path.join(commonDir, 'rig-runner'), { recursive: true });
    const outsideRealDir = await newStore();
    const realRecordPath = path.join(outsideRealDir, `${item}.json`);
    await writeFile(
      realRecordPath,
      JSON.stringify({ item, token, baseSha: 'b', branch: 'runner/903', worktree: '/w' }),
    );
    const { symlink } = await import('node:fs/promises');
    await symlink(outsideRealDir, path.join(commonDir, 'rig-runner', 'attempts'));

    // Read: listRecords must FAIL CLOSED (throw), not silently return [].
    expect
      .soft(() => listRecords({ commonDir }), 'listRecords must throw, not silently return []')
      .toThrow();

    // Write: acquire for a DIFFERENT item must refuse — by throwing.
    const otherItem = 'RP-904';
    expect
      .soft(
        () =>
          acquire({
            commonDir,
            item: otherItem,
            token: 'tok-904',
            baseSha: 'b',
            branch: 'runner/904',
            worktree: '/w',
            now: '2026-01-01T00:00:00.000Z',
          }),
        'acquire must throw, not silently write through the symlink',
      )
      .toThrow();
    expect.soft(existsSync(path.join(outsideRealDir, `${otherItem}.json`))).toBe(false);

    // Delete: release must refuse — by throwing.
    expect
      .soft(
        () => release({ commonDir, item }),
        'release must throw, not silently delete through the symlink',
      )
      .toThrow();
    expect.soft(existsSync(realRecordPath)).toBe(true);
  });
});

describe('recordGate', () => {
  const first = {
    item: 'IT-9',
    token: 'winner-token',
    baseSha: 'x',
    branch: 'runner/x',
    worktree: '/tmp/x',
    now: '2026-01-01T00:00:00.000Z',
  };

  it('adds the round result and keeps the rest of the record', async () => {
    const { acquire, readRecord, recordGate } = await load();
    const commonDir = await newStore();
    acquire({ commonDir, ...first });
    const before = readRecord(commonDir, 'IT-9').record;
    const gate = { round: 1, result: 'ship' };
    recordGate({ commonDir, item: 'IT-9', token: 'winner-token', gate });
    expect(readRecord(commonDir, 'IT-9').record).toEqual({ ...before, gate });
  });

  it('refuses another token and leaves the record as it was', async () => {
    const { acquire, readRecord, recordGate } = await load();
    const commonDir = await newStore();
    acquire({ commonDir, ...first });
    const before = readRecord(commonDir, 'IT-9').record;
    expect(() => recordGate({ commonDir, item: 'IT-9', token: 'loser-token', gate: {} })).toThrow(
      /token mismatch/,
    );
    expect(readRecord(commonDir, 'IT-9').record).toEqual(before);
  });

  it('refuses a missing record and creates none', async () => {
    const { readRecord, recordGate } = await load();
    const commonDir = await newStore();
    expect(() => recordGate({ commonDir, item: 'IT-9', token: 't', gate: {} })).toThrow();
    expect(readRecord(commonDir, 'IT-9').status).not.toBe('ok');
  });
});
