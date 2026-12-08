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
