// RP-684 part 1 — "Bound every git child process duplicate-work.mjs spawns,
// not just its gh children." A Windows CI run of `duplicate-work.test.ts`
// hit vitest's own 15s per-test timeout because a `git` grandchild hung with
// no output. Round 1 bounded four `execFileSync('git', …)` calls reachable
// from this CLI with a shared, overridable `GIT_CHILD_TIMEOUT_MS` (from
// `.claude/scripts/git-env.mjs`, read through `RIG_GIT_CHILD_TIMEOUT_MS`) —
// the git-flavoured sibling of `gh`'s own `GH_CHILD_TIMEOUT_MS`/
// `RIG_GH_CHILD_TIMEOUT_MS`, RP-531's shape applied to `git`:
//
//   - `currentBranch`      — `git rev-parse --abbrev-ref HEAD`    (duplicate-work.mjs)
//   - `originStatus`       — `git remote get-url origin`          (duplicate-work.mjs)
//   - `remoteBranches`     — `git ls-remote --heads origin`       (duplicate-work.mjs)
//   - `commonDirOf`        — `git rev-parse --path-format=absolute --git-common-dir`
//                            (queue/checkout.mjs, reached through
//                            `readHandedBackReceipt({ commonDir: commonDirOf(cwd), … })`
//                            at this CLI's own top level)
//
// This file (round 2, the round-1 review findings) adds the four gaps that
// round left open — none of them exercised by the four hang tests above:
//
//   1. `git-env.mjs`'s own override validation/default was never tested
//      directly (only indirectly, through a hang fixture's override).
//   2. Two MORE git children `queue/checkout.mjs` spawns were never bounded
//      at all: `mainCheckoutRoot`'s own `--git-common-dir` call, and
//      `readHandedBackReceipt`'s `check-ref-format` call — plus
//      `checkoutIsShippable`'s own `timeout: 30_000` literal, which the
//      decision is to replace with the shared constant too, so every git
//      spawn in both files reads one spelling of the bound.
//   3. Once `readHandedBackReceipt`'s `check-ref-format` call IS bounded, a
//      timeout there is still swallowed by its own bare `catch { return
//      null; }` — indistinguishable from "no receipt ever existed" — which
//      can turn a timed-out receipt check into a `clean` verdict instead of
//      `unverifiable`.
//   4. No bounded call, on timing out, says so: nothing on stderr names
//      which git child timed out or what bound it hit.
//
// Each hang fixture here is a NARROW git wrapper: `stubCommand('git', …)`
// hangs only when the argv matches the one call under test and otherwise
// delegates to the real `git` binary (same trick `duplicate-work.test.ts`'s
// own "RP-619 regression" and "receipt read" fixtures already use for a
// one-shot failure) — so every other git call these scenarios need (cloning,
// pushing, reading the real branch/origin) still behaves like real git, and
// only the one call under test hangs.
//
// Independent oracle (`invariants.md`): every hang test's expected
// JSON shape/exit code is the SAME expectation `duplicate-work.test.ts`
// already pins for an immediate (non-hanging) failure of an equivalent git
// call, never computed by calling this script's own classify()/matchesTicket
// — see each test's own comment for which existing fixture it borrows from.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { stubCommand, type StubHandle } from '../helpers/stub-command.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const scriptPath = (...parts: string[]) => path.join(scriptsDir, ...parts);

// Same three scales as `gh-child-bound.test.ts`, kept well apart for the
// same reason: the override every hang test asks the shared module to
// honour; the outer safety net this test's own `execFile` applies so an
// unbounded script cannot hang the suite; and how long the stubbed `git`
// call actually blocks for.
//
// `OVERRIDE_MS` is kept small (500, not 1000) and `OUTER_DEADLINE_MS` is
// derived with a wide margin — ten times the override plus a fixed
// allowance for node's own start-up — rather than a fixed 3s, so a slow
// Windows runner's node start-up time cannot by itself make a bounded call
// look unbounded (a false "it hung" red with no code change at fault).
// Measured locally: at 300 the "RP-684 round 1" describe's own
// already-bounded calls (unrelated to this round's findings) occasionally
// missed their own marker file under load — 500 removed that across
// repeated runs; see this round's own report for the measurement.
const OVERRIDE_MS = '500';
const NODE_STARTUP_ALLOWANCE_MS = 5_000;
const OUTER_DEADLINE_MS = Number(OVERRIDE_MS) * 10 + NODE_STARTUP_ALLOWANCE_MS;
const STUB_HANG_MS = 15_000;

type BoundedRun = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  out: string;
};

const runBounded = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<BoundedRun> =>
  new Promise((resolve) => {
    execFile(file, args, { ...options, timeout: OUTER_DEADLINE_MS }, (error, stdout, stderr) => {
      const err = error as (Error & { code?: unknown; signal?: NodeJS.Signals | null }) | null;
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
        signal: err?.signal ?? null,
        stdout,
        stderr,
        out: stdout + stderr,
      });
    });
  });

const git = (args: string[], cwd: string): Promise<BoundedRun> =>
  runBounded('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
    cwd,
    env: { ...process.env },
  });

const hermeticEnv = (markerPath: string): NodeJS.ProcessEnv => {
  // `stubCommand` has already mutated this process's own PATH (and
  // NODE_OPTIONS on win32) to include the git stub — copying `process.env`
  // here picks that up without this file needing to know which platform's
  // trick was used.
  const env: NodeJS.ProcessEnv = { ...process.env, RIG_GIT_CHILD_TIMEOUT_MS: OVERRIDE_MS };
  delete env.RIG_RUN_DIR;
  // A reader of this file, not of git's own answer: proves the hung call was
  // actually reached, independent of stdout/stderr.
  env.RP684_GIT_MARKER = markerPath;
  return env;
};

/**
 * A narrow `git` stub: hangs (after writing a marker) only when `hangWhen`
 * matches the call's own argv, and otherwise delegates straight through to
 * the real `git` binary on `originalPath` — captured BEFORE this stub is
 * installed, so the delegated call does not recurse into the stub itself
 * (same ordering `duplicate-work.test.ts`'s own partial git wrapper uses).
 */
const narrowGitHang = (hangWhen: string, originalPath: string): string => `
  if (${hangWhen}) {
    require('node:fs').writeFileSync(process.env.RP684_GIT_MARKER, 'reached\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${STUB_HANG_MS});
    return {};
  }
  const cp = require('node:child_process');
  const result = cp.spawnSync('git', args, {
    cwd: process.cwd(),
    env: { ...process.env, PATH: ${JSON.stringify(originalPath)} },
    encoding: 'utf8',
  });
  if (result.error) {
    process.stderr.write(String(result.error) + '\\n');
    return { exitCode: 1 };
  }
  if (result.stderr) process.stderr.write(result.stderr);
  return { stdout: result.stdout || '', exitCode: result.status ?? 0 };
`;

/** `gh api repos/{owner}/{repo}/pulls…` always answers an empty page — the
 *  same "no open PRs" shape `duplicate-work.test.ts`'s own `ghListing([])`
 *  produces, simplified because these fixtures never need a real PR row. */
const EMPTY_GH_BODY = "if (args[0] !== 'api') return { exitCode: 1 }; return { stdout: '[]\\n' };";

interface DuplicateWorkSourceStatus {
  name: string;
  status: string;
}
interface DuplicateWorkResult {
  ticket: string;
  verdict: string;
  matches: unknown[];
  sources: DuplicateWorkSourceStatus[];
}

let stubs: StubHandle[] = [];
afterEach(() => {
  for (const stub of stubs.reverse()) stub.restore();
  stubs = [];
});

describe('RP-684 round 1: currentBranch, originStatus, remoteBranches (duplicate-work.mjs) and commonDirOf (queue/checkout.mjs) are bounded', () => {
  it('currentBranch: a hung "git rev-parse --abbrev-ref HEAD" still exits within the bound, not this test\'s own kill (no-origin fixture stays clean — same expectation duplicate-work.test.ts already pins for "no origin remote at all")', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'rp684-current-branch-'));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const stub = await stubCommand(
      'git',
      narrowGitHang("args[0] === 'rev-parse' && args.includes('--abbrev-ref')", originalPath),
    );
    stubs.push(stub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9684', '--json'],
      { cwd: repo, env: hermeticEnv(markerPath) },
    );

    expect(existsSync(markerPath), `git was never invoked with --abbrev-ref: ${result.out}`).toBe(
      true,
    );
    expect(
      result.signal,
      `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
    ).toBeNull();
    expect(result.code, result.out).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
    expect(parsed.verdict, JSON.stringify(parsed)).toBe('clean');
  });

  describe('with a real bare origin and a clone (branch/pr otherwise read clean)', () => {
    let root: string;
    let origin: string;
    let checkout: string;

    beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'rp684-git-bound-'));
      origin = path.join(root, 'origin.git');
      checkout = path.join(root, 'checkout');
      await mkdir(origin);
      const initBare = await git(['init', '--bare', '-q', '-b', 'master'], origin);
      expect(initBare.code, initBare.out).toBe(0);
      const clone = await git(['clone', '-q', origin, checkout], root);
      expect(clone.code, clone.out).toBe(0);
      await writeFile(path.join(checkout, 'README.md'), 'seed\n');
      const add = await git(['add', '-A'], checkout);
      expect(add.code, add.out).toBe(0);
      const commit = await git(['commit', '-q', '-m', 'seed'], checkout);
      expect(commit.code, commit.out).toBe(0);
      const push = await git(['push', '-q', '-u', 'origin', 'master'], checkout);
      expect(push.code, push.out).toBe(0);
    }, 30_000);

    it('originStatus: a hung "git remote get-url origin" fails the branch source closed as `unavailable` (exit 3, verdict unverifiable) within the bound — same expectation duplicate-work.test.ts already pins for "a non-repo cwd fails with git\'s fatal exit 128"', async () => {
      const markerPath = path.join(root, 'git-reached-origin.marker');
      const originalPath = process.env.PATH ?? '';
      const gitStub = await stubCommand(
        'git',
        narrowGitHang(
          "args[0] === 'remote' && args.includes('get-url') && args.includes('origin')",
          originalPath,
        ),
      );
      stubs.push(gitStub);
      const ghStub = await stubCommand('gh', EMPTY_GH_BODY);
      stubs.push(ghStub);

      const result = await runBounded(
        process.execPath,
        [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9685', '--json'],
        { cwd: checkout, env: hermeticEnv(markerPath) },
      );

      expect(
        existsSync(markerPath),
        `git was never invoked with remote get-url origin: ${result.out}`,
      ).toBe(true);
      expect(
        result.signal,
        `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
      ).toBeNull();
      expect(result.code, result.out).toBe(3);
      const parsed = JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      const branchSource = parsed.sources.find((s) => s.name === 'branch');
      expect(branchSource?.status, JSON.stringify(parsed)).toBe('unavailable');
    });

    it('remoteBranches: a hung "git ls-remote --heads origin" fails the branch source closed as `unavailable` (exit 3, verdict unverifiable) within the bound — same expectation duplicate-work.test.ts already pins for the ref-cap fail-closed case', async () => {
      const markerPath = path.join(root, 'git-reached-ls-remote.marker');
      const originalPath = process.env.PATH ?? '';
      const gitStub = await stubCommand(
        'git',
        narrowGitHang("args[0] === 'ls-remote'", originalPath),
      );
      stubs.push(gitStub);
      const ghStub = await stubCommand('gh', EMPTY_GH_BODY);
      stubs.push(ghStub);

      const result = await runBounded(
        process.execPath,
        [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9686', '--json'],
        { cwd: checkout, env: hermeticEnv(markerPath) },
      );

      expect(existsSync(markerPath), `git was never invoked with ls-remote: ${result.out}`).toBe(
        true,
      );
      expect(
        result.signal,
        `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
      ).toBeNull();
      expect(result.code, result.out).toBe(3);
      const parsed = JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      const branchSource = parsed.sources.find((s) => s.name === 'branch');
      expect(branchSource?.status, JSON.stringify(parsed)).toBe('unavailable');
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource?.status, JSON.stringify(parsed)).toBe('read');
    });

    it('queue/checkout.mjs commonDirOf: a hung "git rev-parse --path-format=absolute --git-common-dir" still forces verdict unverifiable (exit 3) within the bound — same expectation duplicate-work.test.ts\'s own "RP-619 regression" test already pins for an immediate (non-hanging) failure of the same call', async () => {
      const markerPath = path.join(root, 'git-reached-common-dir.marker');
      const originalPath = process.env.PATH ?? '';
      const gitStub = await stubCommand(
        'git',
        narrowGitHang("args.includes('--git-common-dir')", originalPath),
      );
      stubs.push(gitStub);
      const ghStub = await stubCommand('gh', EMPTY_GH_BODY);
      stubs.push(ghStub);

      const result = await runBounded(
        process.execPath,
        [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9687', '--json'],
        { cwd: checkout, env: hermeticEnv(markerPath) },
      );

      expect(
        existsSync(markerPath),
        `git was never invoked with --git-common-dir: ${result.out}`,
      ).toBe(true);
      expect(
        result.signal,
        `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
      ).toBeNull();
      expect(result.code, result.out).toBe(3);
      const parsed = JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
    });
  });
});

// --- Review round 1, item 1: git-env.mjs's own override validation/default ---
//
// Exercised only indirectly above (through a hang fixture's override) until
// now. These tests import `git-env.mjs` fresh (cache-busted) per case, the
// same shape `gh-child-bound.test.ts`'s own `importFresh` uses for
// `lib/gh.mjs`'s `GH_CHILD_TIMEOUT_MS`.
describe('git-env.mjs: GIT_CHILD_TIMEOUT_MS default and override validation (review round 1, item 1)', () => {
  const gitEnvPath = scriptPath('git-env.mjs');

  const importFresh = async (
    value: string | undefined,
  ): Promise<{ GIT_CHILD_TIMEOUT_MS?: unknown }> => {
    const previous = process.env.RIG_GIT_CHILD_TIMEOUT_MS;
    if (value === undefined) delete process.env.RIG_GIT_CHILD_TIMEOUT_MS;
    else process.env.RIG_GIT_CHILD_TIMEOUT_MS = value;
    try {
      return (await import(`${pathToFileURL(gitEnvPath).href}?rp684review1=${Math.random()}`)) as {
        GIT_CHILD_TIMEOUT_MS?: unknown;
      };
    } finally {
      if (previous === undefined) delete process.env.RIG_GIT_CHILD_TIMEOUT_MS;
      else process.env.RIG_GIT_CHILD_TIMEOUT_MS = previous;
    }
  };

  it('defaults to 10_000 when RIG_GIT_CHILD_TIMEOUT_MS is unset', async () => {
    const mod = await importFresh(undefined);
    expect(mod.GIT_CHILD_TIMEOUT_MS).toBe(10_000);
  });

  for (const invalid of ['0', '', '-5', 'abc', '1.5', ' 5']) {
    it(`falls back to the 10_000 default for an invalid override ${JSON.stringify(invalid)}`, async () => {
      const mod = await importFresh(invalid);
      expect(
        mod.GIT_CHILD_TIMEOUT_MS,
        `RIG_GIT_CHILD_TIMEOUT_MS=${JSON.stringify(invalid)} must not unbound the git child`,
      ).toBe(10_000);
    });
  }

  it('honours a valid strict-positive-integer override (250)', async () => {
    const mod = await importFresh('250');
    expect(mod.GIT_CHILD_TIMEOUT_MS).toBe(250);
  });
});

// --- Review round 1, item 2: the remaining git children are bounded too ---
//
// `mainCheckoutRoot` and `readHandedBackReceipt`'s own `check-ref-format`
// call (both in queue/checkout.mjs) were never given the shared bound at
// all, and `checkoutIsShippable` (same file) has its own `timeout: 30_000`
// literal instead of it — a second spelling of the same fact,
// `invariants.md`'s "one mechanism, one implementation" names as the
// failure mode. The scan below requires exactly `timeout:
// GIT_CHILD_TIMEOUT_MS` at every git spawn site in both files.
const GIT_SPAWN_FN = /(execFileSync|spawnSync)\(/g;

/** Every balanced `execFileSync(...)`/`spawnSync(...)` call in `source`, as
 *  `{ index, text }` — a plain depth counter over parens, not a full parser,
 *  but enough for this file's own calls. */
function extractCalls(source: string): Array<{ index: number; text: string }> {
  const calls: Array<{ index: number; text: string }> = [];
  const regex = new RegExp(GIT_SPAWN_FN);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source))) {
    const openParenIdx = match.index + match[0].length - 1;
    let depth = 0;
    let i = openParenIdx;
    for (; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    calls.push({ index: match.index, text: source.slice(match.index, i) });
    regex.lastIndex = i;
  }
  return calls;
}

/** The nearest TOP-LEVEL `const NAME = …` (optionally `export`) declared at
 *  column 0 before `index` — deliberately excludes an inner helper const
 *  (e.g. `checkoutIsShippable`'s own `const git = (args) => …`, which is
 *  indented) so each call is attributed to the function that owns it. */
function nearestTopLevelNameBefore(source: string, index: number): string | null {
  const regex = /^(?:export )?const (\w+)/gm;
  let name: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source))) {
    if (match.index > index) break;
    name = match[1] ?? null;
  }
  return name;
}

/** Only the calls whose first argument is the literal string `git` — the
 *  same "literal first argument only" limit `gh-child-bound.test.ts`'s own
 *  `GH_SPAWN_CALL` states for `gh`. */
const isGitSpawn = (call: { text: string }): boolean =>
  /^(execFileSync|spawnSync)\(\s*['"]git['"]\s*,/.test(call.text);

const gitSpawnFiles = [
  { abs: scriptPath('duplicate-work.mjs'), rel: 'duplicate-work.mjs' },
  { abs: scriptPath('queue', 'checkout.mjs'), rel: 'queue/checkout.mjs' },
];

describe('duplicate-work.mjs and queue/checkout.mjs: every git spawn site shares one GIT_CHILD_TIMEOUT_MS (review round 1, item 2)', () => {
  it('discovers exactly the seven known git spawn sites (a sanity check on the scan itself)', async () => {
    const found: string[] = [];
    for (const file of gitSpawnFiles) {
      const source = await readFile(file.abs, 'utf8');
      for (const call of extractCalls(source).filter(isGitSpawn)) {
        found.push(`${file.rel}#${nearestTopLevelNameBefore(source, call.index)}`);
      }
    }
    expect(found.sort()).toEqual(
      [
        'duplicate-work.mjs#currentBranch',
        'duplicate-work.mjs#originStatus',
        'duplicate-work.mjs#remoteBranches',
        'queue/checkout.mjs#mainCheckoutRoot',
        'queue/checkout.mjs#commonDirOf',
        'queue/checkout.mjs#readHandedBackReceipt',
        'queue/checkout.mjs#checkoutIsShippable',
      ].sort(),
    );
  });

  it('every discovered git spawn site carries exactly `timeout: GIT_CHILD_TIMEOUT_MS` — never a missing bound or a numeric literal', async () => {
    const offenders: string[] = [];
    for (const file of gitSpawnFiles) {
      const source = await readFile(file.abs, 'utf8');
      for (const call of extractCalls(source).filter(isGitSpawn)) {
        const owner = nearestTopLevelNameBefore(source, call.index);
        if (!/timeout\s*:\s*GIT_CHILD_TIMEOUT_MS\b/.test(call.text)) {
          offenders.push(
            `${file.rel}#${owner}: no \`timeout: GIT_CHILD_TIMEOUT_MS\` on this git spawn`,
          );
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('queue/checkout.mjs mainCheckoutRoot: a hung "git rev-parse --path-format=absolute --git-common-dir" is bounded too (review round 1, item 2)', () => {
  /** A tiny standalone script, so this test exercises `mainCheckoutRoot`
   *  through a real child process — not a direct in-process call, which
   *  would block this test file's own thread for as long as the stub hangs
   *  if the production call has no bound (today's exact failure this test
   *  is written to catch). */
  const writeProbeScript = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rp684-main-checkout-root-probe-'));
    const probePath = path.join(dir, 'probe.mjs');
    const checkoutUrl = pathToFileURL(scriptPath('queue', 'checkout.mjs')).href;
    await writeFile(
      probePath,
      [
        `import { mainCheckoutRoot } from ${JSON.stringify(checkoutUrl)};`,
        'try {',
        '  const result = mainCheckoutRoot(process.argv[2]);',
        '  process.stdout.write(JSON.stringify({ ok: true, result }));',
        '} catch (error) {',
        '  process.stdout.write(JSON.stringify({ ok: false, message: String((error && error.message) || error) }));',
        '}',
      ].join('\n'),
    );
    return probePath;
  };

  it('returns/throws within the bound rather than hanging, and matches its own closed path for today\'s non-ENOENT, non-"not a git repository" git failure (a thrown Error naming "could not determine the main checkout for")', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'rp684-main-checkout-root-'));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const stub = await stubCommand(
      'git',
      narrowGitHang("args.includes('--git-common-dir')", originalPath),
    );
    stubs.push(stub);

    const probePath = await writeProbeScript();
    const result = await runBounded(process.execPath, [probePath, repo], {
      cwd: repo,
      env: hermeticEnv(markerPath),
    });

    expect(
      existsSync(markerPath),
      `git was never invoked with --git-common-dir: ${result.out}`,
    ).toBe(true);
    expect(
      result.signal,
      `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
    ).toBeNull();
    const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean; message?: string };
    expect(parsed.ok, result.out).toBe(false);
    expect(parsed.message, result.out).toMatch(/could not determine the main checkout for/);
  });
});

// --- Review round 1, item 3: a timed-out receipt check must not read as "no
// receipt" ---
//
// `readHandedBackReceipt`'s own `check-ref-format` call is wrapped in a bare
// `catch { return null; }` (queue/checkout.mjs) — built for an INVALID
// branch name, but indistinguishable from a TIMED-OUT call once that call is
// bounded (item 2, above): both return `null`, and `null` is read by
// `duplicate-work.mjs`'s own CLI exactly like "never handed back", never
// like "the receipt could not be confirmed". The fixture below is the same
// stale-receipt shape `duplicate-work.test.ts`'s own "RP-619 regression"
// describe builds (a receipted own branch whose origin head has moved past
// the receipt) — reused here rather than re-derived, so the only variable
// this test introduces is the one hung call.
describe('duplicate-work.mjs: a timed-out "git check-ref-format" receipt check must not be read as "no receipt" (review round 1, item 3)', () => {
  it("reports unverifiable (exit 3), never clean (exit 0), for a receipted own branch whose origin head moved past the receipt, when the receipt's own check-ref-format call hangs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-timeout-'));
    const origin = path.join(root, 'origin.git');
    const checkout = path.join(root, 'checkout');
    const ticket = 'RP-9688';
    const ownBranch = `runner/${ticket}-owned`;

    await mkdir(origin);
    const initBare = await git(['init', '--bare', '-q', '-b', 'master'], origin);
    expect(initBare.code, initBare.out).toBe(0);
    const clone = await git(['clone', '-q', origin, checkout], root);
    expect(clone.code, clone.out).toBe(0);
    await writeFile(path.join(checkout, 'README.md'), 'seed\n');
    const add1 = await git(['add', '-A'], checkout);
    expect(add1.code, add1.out).toBe(0);
    const commit1 = await git(['commit', '-q', '-m', 'seed'], checkout);
    expect(commit1.code, commit1.out).toBe(0);
    const push1 = await git(['push', '-q', '-u', 'origin', 'master'], checkout);
    expect(push1.code, push1.out).toBe(0);

    const ownBranchResult = await git(['checkout', '-q', '-b', ownBranch], checkout);
    expect(ownBranchResult.code, ownBranchResult.out).toBe(0);
    await writeFile(path.join(checkout, 'receipt.txt'), 'receipt head\n');
    const add2 = await git(['add', '-A'], checkout);
    expect(add2.code, add2.out).toBe(0);
    const commit2 = await git(['commit', '-q', '-m', 'receipt head'], checkout);
    expect(commit2.code, commit2.out).toBe(0);
    const headResult = await git(['rev-parse', 'HEAD'], checkout);
    expect(headResult.code, headResult.out).toBe(0);
    const receiptHead = headResult.stdout.trim();
    const push2 = await git(['push', '-q', '-u', 'origin', ownBranch], checkout);
    expect(push2.code, push2.out).toBe(0);

    // Origin's head for ownBranch moves PAST the receipted head — the stale
    // receipt shape the control fixture this borrows from reads as
    // `duplicate-work` with a real, unstubbed git.
    await writeFile(path.join(checkout, 'moved.txt'), 'moved head\n');
    const add3 = await git(['add', '-A'], checkout);
    expect(add3.code, add3.out).toBe(0);
    const commit3 = await git(['commit', '-q', '-m', 'moved receipt branch'], checkout);
    expect(commit3.code, commit3.out).toBe(0);
    const push3 = await git(['push', '-q'], checkout);
    expect(push3.code, push3.out).toBe(0);

    await mkdir(path.join(checkout, '.git', 'rig-runner', 'handed-back'), { recursive: true });
    await writeFile(
      path.join(checkout, '.git', 'rig-runner', 'handed-back', `${ticket}.json`),
      JSON.stringify({ branch: ownBranch, headSha: receiptHead }),
    );

    const markerPath = path.join(root, 'git-reached-check-ref-format.marker');
    const originalPath = process.env.PATH ?? '';
    const gitStub = await stubCommand(
      'git',
      narrowGitHang("args[0] === 'check-ref-format'", originalPath),
    );
    stubs.push(gitStub);
    const ghStub = await stubCommand('gh', EMPTY_GH_BODY);
    stubs.push(ghStub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', ticket, '--json'],
      { cwd: checkout, env: hermeticEnv(markerPath) },
    );

    expect(
      existsSync(markerPath),
      `git was never invoked with check-ref-format: ${result.out}`,
    ).toBe(true);
    expect(
      result.signal,
      `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
    ).toBeNull();
    expect(result.code, result.out).toBe(3);
    const parsed = JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
    expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
  }, 20_000);
});

// --- Review round 1, item 4: a timed-out call is named, with its bound,
// never a path or a URL ---
//
// Today NOTHING writes such a line — every one of the five calls below
// catches its own timeout silently (a `null`/`unavailable` return, or a
// swallowed exception), so each test here is red simply because no matching
// stderr line exists yet. The decided format is `duplicate-work: git <call>
// did not finish within <N> ms`; these tests check only that a line exists
// naming the call's own subcommand and the configured bound, and that
// neither this fixture's distinctive directory name nor its distinctive
// origin URL appears anywhere on stderr — never the line's exact wording
// beyond that.
const STDERR_DIR_MARKER = 'RP684STDERRDIRMARKER';
const STDERR_URL_MARKER = 'RP684URLMARKER';

const timeoutLine = (stderr: string): string | undefined =>
  stderr.split('\n').find((line) => /did not finish within \d+ ms/.test(line));

describe('duplicate-work.mjs: a timed-out git child is named on stderr with its bound, never a path or a URL (review round 1, item 4)', () => {
  it('currentBranch: names "rev-parse"/"abbrev-ref" and the configured bound, never the checkout directory', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-currentbranch-`));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const stub = await stubCommand(
      'git',
      narrowGitHang("args[0] === 'rev-parse' && args.includes('--abbrev-ref')", originalPath),
    );
    stubs.push(stub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9689', '--json'],
      { cwd: repo, env: hermeticEnv(markerPath) },
    );

    expect(existsSync(markerPath), `git was never invoked with --abbrev-ref: ${result.out}`).toBe(
      true,
    );
    const line = timeoutLine(result.stderr);
    expect(line, result.out).toBeDefined();
    expect(line, result.out).toMatch(/rev-parse|abbrev-ref/);
    expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
    expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
  });

  it('originStatus: names "remote"/"get-url" and the configured bound, never the origin URL or the checkout directory', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-originstatus-`));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);
    const remoteResult = await git(
      ['remote', 'add', 'origin', `bogus://${STDERR_URL_MARKER}.example.invalid/acme/widgets.git`],
      repo,
    );
    expect(remoteResult.code, remoteResult.out).toBe(0);

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const gitStub = await stubCommand(
      'git',
      narrowGitHang(
        "args[0] === 'remote' && args.includes('get-url') && args.includes('origin')",
        originalPath,
      ),
    );
    stubs.push(gitStub);
    const ghStub = await stubCommand('gh', EMPTY_GH_BODY);
    stubs.push(ghStub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9690', '--json'],
      { cwd: repo, env: hermeticEnv(markerPath) },
    );

    expect(
      existsSync(markerPath),
      `git was never invoked with remote get-url origin: ${result.out}`,
    ).toBe(true);
    const line = timeoutLine(result.stderr);
    expect(line, result.out).toBeDefined();
    expect(line, result.out).toMatch(/remote|get-url/);
    expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
    expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
    expect(result.stderr, result.out).not.toContain(STDERR_URL_MARKER);
  });

  it('remoteBranches: names "ls-remote" and the configured bound, never the origin URL or the checkout directory', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-remotebranches-`));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);
    const remoteResult = await git(
      ['remote', 'add', 'origin', `bogus://${STDERR_URL_MARKER}.example.invalid/acme/widgets.git`],
      repo,
    );
    expect(remoteResult.code, remoteResult.out).toBe(0);

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const gitStub = await stubCommand(
      'git',
      narrowGitHang("args[0] === 'ls-remote'", originalPath),
    );
    stubs.push(gitStub);
    const ghStub = await stubCommand('gh', EMPTY_GH_BODY);
    stubs.push(ghStub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9691', '--json'],
      { cwd: repo, env: hermeticEnv(markerPath) },
    );

    expect(existsSync(markerPath), `git was never invoked with ls-remote: ${result.out}`).toBe(
      true,
    );
    const line = timeoutLine(result.stderr);
    expect(line, result.out).toBeDefined();
    expect(line, result.out).toMatch(/ls-remote/);
    expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
    expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
    expect(result.stderr, result.out).not.toContain(STDERR_URL_MARKER);
  });

  it('commonDirOf: names "git-common-dir"/"rev-parse" and the configured bound, never the checkout directory', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-commondirof-`));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const gitStub = await stubCommand(
      'git',
      narrowGitHang("args.includes('--git-common-dir')", originalPath),
    );
    stubs.push(gitStub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9692', '--json'],
      { cwd: repo, env: hermeticEnv(markerPath) },
    );

    expect(
      existsSync(markerPath),
      `git was never invoked with --git-common-dir: ${result.out}`,
    ).toBe(true);
    const line = timeoutLine(result.stderr);
    expect(line, result.out).toBeDefined();
    expect(line, result.out).toMatch(/git-common-dir|rev-parse/);
    expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
    expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
  });

  it('receipt check: names "check-ref-format" and the configured bound, never the checkout directory', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-checkrefformat-`));
    const initResult = await git(['init', '-q', '-b', 'master'], repo);
    expect(initResult.code, initResult.out).toBe(0);
    const ticket = 'RP-9693';
    await mkdir(path.join(repo, '.git', 'rig-runner', 'handed-back'), { recursive: true });
    await writeFile(
      path.join(repo, '.git', 'rig-runner', 'handed-back', `${ticket}.json`),
      JSON.stringify({ branch: `runner/${ticket}-owned`, headSha: '0'.repeat(40) }),
    );

    const markerPath = path.join(repo, 'git-reached.marker');
    const originalPath = process.env.PATH ?? '';
    const gitStub = await stubCommand(
      'git',
      narrowGitHang("args[0] === 'check-ref-format'", originalPath),
    );
    stubs.push(gitStub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', ticket, '--json'],
      { cwd: repo, env: hermeticEnv(markerPath) },
    );

    expect(
      existsSync(markerPath),
      `git was never invoked with check-ref-format: ${result.out}`,
    ).toBe(true);
    const line = timeoutLine(result.stderr);
    expect(line, result.out).toBeDefined();
    expect(line, result.out).toMatch(/check-ref-format/);
    expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
    expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
  }, 20_000);
});
