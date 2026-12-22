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
//      decision is to replace with its own named constant
//      (`GIT_STATUS_TIMEOUT_MS`), never the shared `GIT_CHILD_TIMEOUT_MS` —
//      a `git status` over a whole tree is legitimately slower than a ref
//      lookup, and narrowing it to the shared bound turned a slow status
//      into "not shippable". So the two files end up with exactly two named
//      bounds, each spelled once, rather than one shared bound everywhere.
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
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand, type StubHandle } from '../helpers/stub-command.js';

// The first run of a just-written executable can cost more than a
// steady-state call; run the stub once before it is timed (or measured,
// below), so neither reflects one-time process-creation cost rather than
// the repeated cost a bounded call actually pays.
async function warmStub(...input: Parameters<typeof stubCommand>): Promise<StubHandle> {
  const handle = await stubCommand(...input);
  try {
    execFileSync(input[0], ['version'], { stdio: 'ignore', timeout: 5000 });
  } catch {
    // the warm-up answer does not matter
  }
  return handle;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const scriptPath = (...parts: string[]) => path.join(scriptsDir, ...parts);

// A test-only, test-file-local knob for the delay proof below:
// `RIG_TEST_STUB_DELAY_MS`, read ONLY inside the generated stub handler
// bodies this file writes (never by production — `duplicate-work.mjs`,
// `queue/checkout.mjs` and `git-env.mjs` know nothing of it) so a slow
// machine's own stub start-up cost can be simulated on a fast one. Placed
// first in every handler body, hang or pass-through alike, because the real
// cost it stands in for — node spawn + preload require, before the handler
// does anything else — happens before either branch runs.
const RIG_TEST_STUB_DELAY_ENV_VAR = 'RIG_TEST_STUB_DELAY_MS';
const stubDelayPrelude = `
  const __rigTestStubDelayMs = Number(process.env.${RIG_TEST_STUB_DELAY_ENV_VAR} || 0);
  if (__rigTestStubDelayMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, __rigTestStubDelayMs);
  }
`;

/**
 * The pass-through every narrow hang stub (`narrowGitHang`, below) falls
 * back to for any argv that is not the one call under test: real git, routed
 * through the PATH captured before the stub replaced it.
 */
const gitPassThroughCore = (originalPath: string): string => `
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

/**
 * `stubDelayPrelude` + `gitPassThroughCore`, standalone — what calibration
 * (immediately below) spawns a stub with, no hang branch at all, so what it
 * measures — the delay (when the proof below sets one), stub start, preload,
 * and one pass-through to real git — is the same cost every hang fixture's
 * OTHER git calls pay.
 */
const passThroughBody = (originalPath: string): string => `
  ${stubDelayPrelude}
  ${gitPassThroughCore(originalPath)}
`;

// The bound is measured on the machine actually running these tests, not
// assumed: `CALIBRATION_SAMPLES` warm calls (after `warmStub`'s own
// one-time warm-up) give `maxObservedStubLatencyMs`; the override is that
// maximum times `CALIBRATION_MULTIPLIER`, floored at `OVERRIDE_FLOOR_MS` so
// a quiet machine still gets a safe margin, and a CI host whose own
// pass-through calls run slower than calibration still clears it.
const CALIBRATION_SAMPLES = 5;
const CALIBRATION_MULTIPLIER = 5;
const OVERRIDE_FLOOR_MS = 3000;

async function measureStubbedGitPassThroughLatenciesMs(sampleCount: number): Promise<number[]> {
  const originalPath = process.env.PATH ?? '';
  const probeDir = await mkdtemp(path.join(tmpdir(), 'rp688-calibrate-'));
  const stub = await warmStub('git', passThroughBody(originalPath));
  try {
    const latencies: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const start = Date.now();
      // 'version', not '--version': the latter is a node CLI flag the stub's
      // own node process would intercept itself (printing node's version and
      // exiting before `NODE_OPTIONS`'s `--require` preload ever runs) —
      // the same reason `warmStub`'s own one-time warm-up call, above, uses
      // the same bare word.
      execFileSync('git', ['version'], { cwd: probeDir, stdio: 'ignore', timeout: 5_000 });
      latencies.push(Date.now() - start);
    }
    return latencies;
  } finally {
    try {
      stub.restore();
    } finally {
      await removeFixture(probeDir);
    }
  }
}

const measuredStubLatenciesMs = await measureStubbedGitPassThroughLatenciesMs(CALIBRATION_SAMPLES);
const maxObservedStubLatencyMs = Math.max(...measuredStubLatenciesMs);

const OVERRIDE_MS = String(
  Math.max(OVERRIDE_FLOOR_MS, Math.ceil(CALIBRATION_MULTIPLIER * maxObservedStubLatencyMs)),
);
// `OUTER_DEADLINE_MS` keeps the same wide margin as before — ten times the
// (now calibrated) override plus a fixed allowance for node's own
// start-up — rather than a fixed figure, so a slow Windows runner's own node
// start-up time cannot by itself make a bounded call look unbounded (a false
// "it hung" red with no code change at fault). `STUB_HANG_MS` only has to
// outlast `OUTER_DEADLINE_MS` — the outer `execFile` kill always arrives
// first — so it is that deadline plus the same allowance again, never a
// fixed literal of its own.
const NODE_STARTUP_ALLOWANCE_MS = 5_000;
const OUTER_DEADLINE_MS = Number(OVERRIDE_MS) * 10 + NODE_STARTUP_ALLOWANCE_MS;
const STUB_HANG_MS = OUTER_DEADLINE_MS + NODE_STARTUP_ALLOWANCE_MS;
// Every `it` below that runs a bounded child through `runBounded` also pays
// for its own git fixture setup (init, clone, commit, push) around that
// bounded call — this is that allowance, stacked on the worst case the
// bounded call itself can take (`STUB_HANG_MS`), rather than a fixed figure
// chosen per test.
const SETUP_ALLOWANCE_MS = 10_000;
const TEST_TIMEOUT_MS = STUB_HANG_MS + SETUP_ALLOWANCE_MS;

console.info(
  `RP-688 git-child-bound calibration: stubbed git pass-through latencies(ms)=${JSON.stringify(measuredStubLatenciesMs)} max=${maxObservedStubLatencyMs} -> OVERRIDE_MS=${OVERRIDE_MS} OUTER_DEADLINE_MS=${OUTER_DEADLINE_MS} STUB_HANG_MS=${STUB_HANG_MS} TEST_TIMEOUT_MS=${TEST_TIMEOUT_MS}`,
);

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
  ${stubDelayPrelude}
  if (${hangWhen}) {
    require('node:fs').writeFileSync(process.env.RP684_GIT_MARKER, 'reached\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${STUB_HANG_MS});
    return {};
  }
  ${gitPassThroughCore(originalPath)}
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

// No real POSIX signal delivery on win32 — CreateProcess has no analogue to
// `process.kill(pid, 'SIGKILL')`. Same shape `gh-child-timeout-classification.test.ts`
// already uses for the identical reason on the `gh` side (RP-255).
const canSendRealSignals = process.platform !== 'win32';

let stubs: StubHandle[] = [];
afterEach(() => {
  for (const stub of stubs.reverse()) stub.restore();
  stubs = [];
});

describe('RP-684 round 1: currentBranch, originStatus, remoteBranches (duplicate-work.mjs) and commonDirOf (queue/checkout.mjs) are bounded', () => {
  it(
    'currentBranch: a hung "git rev-parse --abbrev-ref HEAD" still exits within the bound, not this test\'s own kill (no-origin fixture stays clean — same expectation duplicate-work.test.ts already pins for "no origin remote at all")',
    async () => {
      const repo = await mkdtemp(path.join(tmpdir(), 'rp684-current-branch-'));
      const initResult = await git(['init', '-q', '-b', 'master'], repo);
      expect(initResult.code, initResult.out).toBe(0);

      const markerPath = path.join(repo, 'git-reached.marker');
      const originalPath = process.env.PATH ?? '';
      const stub = await warmStub(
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
    },
    TEST_TIMEOUT_MS,
  );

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

    it(
      'originStatus: a hung "git remote get-url origin" fails the branch source closed as `unavailable` (exit 3, verdict unverifiable) within the bound — same expectation duplicate-work.test.ts already pins for "a non-repo cwd fails with git\'s fatal exit 128"',
      async () => {
        const markerPath = path.join(root, 'git-reached-origin.marker');
        const originalPath = process.env.PATH ?? '';
        const gitStub = await warmStub(
          'git',
          narrowGitHang(
            "args[0] === 'remote' && args.includes('get-url') && args.includes('origin')",
            originalPath,
          ),
        );
        stubs.push(gitStub);
        const ghStub = await warmStub('gh', EMPTY_GH_BODY);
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'remoteBranches: a hung "git ls-remote --heads origin" fails the branch source closed as `unavailable` (exit 3, verdict unverifiable) within the bound — same expectation duplicate-work.test.ts already pins for the ref-cap fail-closed case',
      async () => {
        const markerPath = path.join(root, 'git-reached-ls-remote.marker');
        const originalPath = process.env.PATH ?? '';
        const gitStub = await warmStub(
          'git',
          narrowGitHang("args[0] === 'ls-remote'", originalPath),
        );
        stubs.push(gitStub);
        const ghStub = await warmStub('gh', EMPTY_GH_BODY);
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'queue/checkout.mjs commonDirOf: a hung "git rev-parse --path-format=absolute --git-common-dir" still forces verdict unverifiable (exit 3) within the bound — same expectation duplicate-work.test.ts\'s own "RP-619 regression" test already pins for an immediate (non-hanging) failure of the same call',
      async () => {
        const markerPath = path.join(root, 'git-reached-common-dir.marker');
        const originalPath = process.env.PATH ?? '';
        const gitStub = await warmStub(
          'git',
          narrowGitHang("args.includes('--git-common-dir')", originalPath),
        );
        stubs.push(gitStub);
        const ghStub = await warmStub('gh', EMPTY_GH_BODY);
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
      },
      TEST_TIMEOUT_MS,
    );

    // Review round 3, sibling A of review round 2 item 2's fix (below):
    // `originStatus`'s own `noOrigin` reads ONLY `error.status ===
    // NO_ORIGIN_EXIT_CODE`, with no `error.code` check — so a child that
    // exits 2 (git's own "No such remote 'origin'") while a DETACHED
    // grandchild still holds the inherited stderr pipe open past the bound
    // reports `{ code: 'ETIMEDOUT', status: 2 }` (measured directly), and
    // this reads exactly like the real "no origin" answer: both sources fold
    // to `not-applicable` and the verdict is `clean`, never the `unverifiable`
    // every OTHER unresolved git/node failure gets. Same exit-first +
    // detached-grandchild technique as the "a check-ref-format child that
    // exits 128 immediately..." test below, adapted to this call's own exit
    // code; same expectation as this describe's own originStatus hang test
    // above, which this re-asserts for a DIFFERENT shape of git-child
    // failure.
    it(
      'originStatus: "git remote get-url origin" exiting 2 while a detached grandchild holds the inherited stderr pipe past the bound is never read as noOrigin — branch unavailable, verdict unverifiable, never the "no origin" clean verdict',
      async (ctx) => {
        skipUnless(
          ctx,
          process.platform !== 'win32',
          "a detached grandchild holding its exited parent's inherited stderr pipe open is unverified on Windows in this suite",
        );

        const markerPath = path.join(root, 'git-reached-origin-exitfirst.marker');
        const originalPath = process.env.PATH ?? '';
        const grandchildCode = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${STUB_HANG_MS}); process.exit(0);`;
        const gitStub = await warmStub(
          'git',
          `
            ${stubDelayPrelude}
            if (args[0] === 'remote' && args.includes('get-url') && args.includes('origin')) {
              require('node:fs').writeFileSync(process.env.RP684_GIT_MARKER, 'reached\\n');
              const { spawn } = require('node:child_process');
              spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], {
                stdio: ['ignore', 'ignore', 'inherit'],
                detached: true,
                env: { ...process.env, NODE_OPTIONS: '', __STUB_COMMAND: '' },
              }).unref();
              return { exitCode: 2 };
            }
            ${gitPassThroughCore(originalPath)}
          `,
        );
        stubs.push(gitStub);
        const ghStub = await warmStub('gh', EMPTY_GH_BODY);
        stubs.push(ghStub);

        const result = await runBounded(
          process.execPath,
          [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9694', '--json'],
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
      },
      TEST_TIMEOUT_MS,
    );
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
// literal instead of a named constant — a second spelling of the same fact,
// `invariants.md`'s "one mechanism, one implementation" names as the
// failure mode. The scan below requires exactly `timeout:
// GIT_CHILD_TIMEOUT_MS` at every git spawn site in both files EXCEPT
// `checkoutIsShippable`'s own two spawns, which it requires to carry
// `timeout: GIT_STATUS_TIMEOUT_MS` instead — its own, longer bound, kept
// separate because a `git status` over a whole tree is legitimately slower
// than a ref lookup.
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

// The ONE regex both the scan below and its own mutation-proof describe
// (further down this file) test against — a module-level function rather
// than two separately maintained copies, so a change to the matcher cannot
// drift between the scan and the proof that characterises it.
const exactTimeoutToken = (name: string): RegExp =>
  new RegExp(`timeout\\s*:\\s*${name}\\s*(?:,|\\}|\\r?\\n)`);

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

  // RP-684 review round 2, item 3: `checkoutIsShippable` keeps its own,
  // longer bound (`GIT_STATUS_TIMEOUT_MS`, 30_000) rather than the shared
  // `GIT_CHILD_TIMEOUT_MS` (10_000 by default) — `git status` over a whole
  // tree is legitimately slower than a ref lookup. So the exact-match
  // requirement below excludes `checkoutIsShippable` and the test after it
  // requires `checkoutIsShippable`'s own two spawns to carry
  // `GIT_STATUS_TIMEOUT_MS` instead. The regex itself is also tightened
  // (round 2): the token must be followed by `,`, a closing `}`, or a
  // newline — an expression built from the constant, e.g. `timeout:
  // GIT_CHILD_TIMEOUT_MS * 3`, must NOT satisfy it. The describe below this
  // one proves that tightening on synthetic source, independent of these
  // two files.
  const EXACT_GIT_CHILD_TIMEOUT = exactTimeoutToken('GIT_CHILD_TIMEOUT_MS');
  const EXACT_GIT_STATUS_TIMEOUT = exactTimeoutToken('GIT_STATUS_TIMEOUT_MS');

  it('every discovered git spawn site OTHER than checkoutIsShippable carries exactly `timeout: GIT_CHILD_TIMEOUT_MS` — never a missing bound, a numeric literal, or an expression built from it', async () => {
    const offenders: string[] = [];
    for (const file of gitSpawnFiles) {
      const source = await readFile(file.abs, 'utf8');
      for (const call of extractCalls(source).filter(isGitSpawn)) {
        const owner = nearestTopLevelNameBefore(source, call.index);
        if (owner === 'checkoutIsShippable') continue; // its own, longer bound — see below
        if (!EXACT_GIT_CHILD_TIMEOUT.test(call.text)) {
          offenders.push(
            `${file.rel}#${owner}: no exact \`timeout: GIT_CHILD_TIMEOUT_MS\` on this git spawn`,
          );
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("checkoutIsShippable's own git spawns carry exactly `timeout: GIT_STATUS_TIMEOUT_MS` — its own, longer bound, never the shared GIT_CHILD_TIMEOUT_MS (review round 2, item 3)", async () => {
    const offenders: string[] = [];
    let sawCheckoutIsShippable = false;
    for (const file of gitSpawnFiles) {
      const source = await readFile(file.abs, 'utf8');
      for (const call of extractCalls(source).filter(isGitSpawn)) {
        const owner = nearestTopLevelNameBefore(source, call.index);
        if (owner !== 'checkoutIsShippable') continue;
        sawCheckoutIsShippable = true;
        if (!EXACT_GIT_STATUS_TIMEOUT.test(call.text)) {
          offenders.push(
            `${file.rel}#${owner}: no exact \`timeout: GIT_STATUS_TIMEOUT_MS\` on this git spawn`,
          );
        }
      }
    }
    // Guards against a vacuous pass if the scan ever stops finding
    // checkoutIsShippable's own spawns at all.
    expect(
      sawCheckoutIsShippable,
      "the scan must still find checkoutIsShippable's own git spawns",
    ).toBe(true);
    expect(offenders).toEqual([]);
  });
});

// The tightening itself, proven on synthetic source — never on the two real
// files above, so this is a mutation proof of the MATCHER, independent of
// whether either production file complies.
describe('the exact-match timeout regex rejects an expression built from the shared constant, not just a bare numeric literal (review round 2 tightening)', () => {
  const EXACT_GIT_CHILD_TIMEOUT = exactTimeoutToken('GIT_CHILD_TIMEOUT_MS');

  it('accepts the token followed by a comma, a closing brace, or a newline', () => {
    expect(EXACT_GIT_CHILD_TIMEOUT.test('timeout: GIT_CHILD_TIMEOUT_MS,')).toBe(true);
    expect(EXACT_GIT_CHILD_TIMEOUT.test('{ timeout: GIT_CHILD_TIMEOUT_MS }')).toBe(true);
    expect(EXACT_GIT_CHILD_TIMEOUT.test('timeout: GIT_CHILD_TIMEOUT_MS\n')).toBe(true);
  });

  it('rejects an expression built from the token, e.g. `GIT_CHILD_TIMEOUT_MS * 3`', () => {
    expect(EXACT_GIT_CHILD_TIMEOUT.test('timeout: GIT_CHILD_TIMEOUT_MS * 3,')).toBe(false);
    expect(EXACT_GIT_CHILD_TIMEOUT.test('timeout: GIT_CHILD_TIMEOUT_MS2,')).toBe(false);
  });

  // A stated limit (`invariants.md`, "state the limits — and test them"):
  // the newline terminator accepted above does not rule out an expression
  // that CONTINUES on the next line — `timeout: GIT_CHILD_TIMEOUT_MS\n  *
  // 3,` is valid JS (no semicolon is inserted inside an object literal's
  // property value) and is still an expression built from the token, but
  // this regex matches the token's own line and stops there, so it reads
  // this shape the same as a bare token.
  it('a stated limit: an expression continuing on the next line still matches, indistinguishable from a bare token', () => {
    expect(EXACT_GIT_CHILD_TIMEOUT.test('timeout: GIT_CHILD_TIMEOUT_MS\n  * 3,')).toBe(true);
  });
});

// The OTHER half of the round-2 scan tightening: a git spawn whose command
// argument is not a plain string literal is invisible to `isGitSpawn` above
// (it only matches a literal `'git'`/`"git"` first argument), so a call
// written through a variable or a template literal would silently carry no
// bound at all while this file reports the scan clean. The check below
// widens the net to the spawn CALL ITSELF, independent of what its first
// argument is.
const SPAWN_CALL_FIRST_ARG = /\b(execFileSync|spawnSync|spawn|execFile)\(\s*([^,)]*)/g;
const isPlainStringLiteral = (arg: string): boolean => /^(['"])[^'"]*\1\s*$/.test(arg.trim());

/** Every `execFileSync`/`spawnSync`/`spawn`/`execFile` call in `source` whose
 *  command argument is NOT a plain single/double-quoted string literal —
 *  `[]` when every such call names its command as a literal. */
function findNonLiteralCommandSpawns(source: string): string[] {
  const offenders: string[] = [];
  const regex = new RegExp(SPAWN_CALL_FIRST_ARG);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source))) {
    const fn = match[1] ?? '';
    const firstArg = (match[2] ?? '').trim();
    if (!isPlainStringLiteral(firstArg)) offenders.push(`${fn}(${firstArg}`);
  }
  return offenders;
}

describe('duplicate-work.mjs and queue/checkout.mjs: every execFileSync/spawnSync/spawn/execFile call names its command as a plain string literal (review round 2 tightening — a template literal or variable command is otherwise invisible to the scan above)', () => {
  it('reports no offenders in the two real files', async () => {
    const offenders: string[] = [];
    for (const file of gitSpawnFiles) {
      const source = await readFile(file.abs, 'utf8');
      offenders.push(
        ...findNonLiteralCommandSpawns(source).map((offender) => `${file.rel}: ${offender}`),
      );
    }
    expect(offenders).toEqual([]);
  });

  it('flags a planted non-literal command on synthetic source (mutation proof — never run against the real files)', () => {
    const synthetic =
      "const cmd = 'git'; execFileSync(cmd, ['status'], { timeout: GIT_CHILD_TIMEOUT_MS });";
    expect(findNonLiteralCommandSpawns(synthetic)).toEqual(['execFileSync(cmd']);
  });

  it('accepts a plain string literal command under every one of the four spawn forms', () => {
    const synthetic =
      "spawnSync('git', []); spawn(\"git\", []); execFile('git', [], () => {}); execFileSync('git', []);";
    expect(findNonLiteralCommandSpawns(synthetic)).toEqual([]);
  });
});

// RP-684 review round 2, item 3: `GIT_STATUS_TIMEOUT_MS` itself.
describe('git-env.mjs: GIT_STATUS_TIMEOUT_MS — checkoutIsShippable keeps its own, longer bound, with no override variable (review round 2, item 3)', () => {
  it('is exactly 30_000', async () => {
    const mod = (await import(
      `${pathToFileURL(scriptPath('git-env.mjs')).href}?rp684review2gitstatus=${Math.random()}`
    )) as { GIT_STATUS_TIMEOUT_MS?: unknown };
    expect(mod.GIT_STATUS_TIMEOUT_MS).toBe(30_000);
  });
});

describe('queue/checkout.mjs mainCheckoutRoot: a hung "git rev-parse --path-format=absolute --git-common-dir" is bounded too (review round 1, item 2)', () => {
  /** A tiny standalone script, so this test exercises `mainCheckoutRoot`
   *  through a real child process — not a direct in-process call, which
   *  would block this test file's own thread for as long as the stub hangs
   *  if the production call has no bound (the exact failure this test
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

  it(
    'returns/throws within the bound rather than hanging, and matches its own closed path for a non-ENOENT, non-"not a git repository" git failure (a thrown Error naming "could not determine the main checkout for")',
    async () => {
      const repo = await mkdtemp(path.join(tmpdir(), 'rp684-main-checkout-root-'));
      const initResult = await git(['init', '-q', '-b', 'master'], repo);
      expect(initResult.code, initResult.out).toBe(0);

      const markerPath = path.join(repo, 'git-reached.marker');
      const originalPath = process.env.PATH ?? '';
      const stub = await warmStub(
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
    },
    TEST_TIMEOUT_MS,
  );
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
  it(
    "reports unverifiable (exit 3), never clean (exit 0), for a receipted own branch whose origin head moved past the receipt, when the receipt's own check-ref-format call hangs",
    async () => {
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
      const gitStub = await warmStub(
        'git',
        narrowGitHang("args[0] === 'check-ref-format'", originalPath),
      );
      stubs.push(gitStub);
      const ghStub = await warmStub('gh', EMPTY_GH_BODY);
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
    },
    TEST_TIMEOUT_MS,
  );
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

// RP-688: a calibrated `OVERRIDE_MS` still bounds every OTHER stubbed git
// call `duplicate-work.mjs` makes before reaching the one call under
// test — a `currentBranch` call ahead of the `remoteBranches` one under
// test here, say — and any one of them can itself print a timeout line.
// Picking the FIRST line matching `did not finish within … ms` therefore
// is not necessarily the line FOR THE CALL UNDER TEST; `callPattern` narrows
// to that one.
const timeoutLine = (stderr: string, callPattern: RegExp): string | undefined =>
  stderr
    .split('\n')
    .find((line) => /did not finish within \d+ ms/.test(line) && callPattern.test(line));

describe('duplicate-work.mjs: a timed-out git child is named on stderr with its bound, never a path or a URL (review round 1, item 4)', () => {
  it(
    'currentBranch: names "rev-parse"/"abbrev-ref" and the configured bound, never the checkout directory',
    async () => {
      const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-currentbranch-`));
      const initResult = await git(['init', '-q', '-b', 'master'], repo);
      expect(initResult.code, initResult.out).toBe(0);

      const markerPath = path.join(repo, 'git-reached.marker');
      const originalPath = process.env.PATH ?? '';
      const stub = await warmStub(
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
      const line = timeoutLine(result.stderr, /rev-parse --abbrev-ref/);
      expect(line, result.out).toBeDefined();
      expect(line, result.out).toMatch(/rev-parse|abbrev-ref/);
      expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
      expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'originStatus: names "remote"/"get-url" and the configured bound, never the origin URL or the checkout directory',
    async () => {
      const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-originstatus-`));
      const initResult = await git(['init', '-q', '-b', 'master'], repo);
      expect(initResult.code, initResult.out).toBe(0);
      const remoteResult = await git(
        [
          'remote',
          'add',
          'origin',
          `bogus://${STDERR_URL_MARKER}.example.invalid/acme/widgets.git`,
        ],
        repo,
      );
      expect(remoteResult.code, remoteResult.out).toBe(0);

      const markerPath = path.join(repo, 'git-reached.marker');
      const originalPath = process.env.PATH ?? '';
      const gitStub = await warmStub(
        'git',
        narrowGitHang(
          "args[0] === 'remote' && args.includes('get-url') && args.includes('origin')",
          originalPath,
        ),
      );
      stubs.push(gitStub);
      const ghStub = await warmStub('gh', EMPTY_GH_BODY);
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
      const line = timeoutLine(result.stderr, /remote get-url/);
      expect(line, result.out).toBeDefined();
      expect(line, result.out).toMatch(/remote|get-url/);
      expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
      expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
      expect(result.stderr, result.out).not.toContain(STDERR_URL_MARKER);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'remoteBranches: names "ls-remote" and the configured bound, never the origin URL or the checkout directory',
    async () => {
      const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-remotebranches-`));
      const initResult = await git(['init', '-q', '-b', 'master'], repo);
      expect(initResult.code, initResult.out).toBe(0);
      const remoteResult = await git(
        [
          'remote',
          'add',
          'origin',
          `bogus://${STDERR_URL_MARKER}.example.invalid/acme/widgets.git`,
        ],
        repo,
      );
      expect(remoteResult.code, remoteResult.out).toBe(0);

      const markerPath = path.join(repo, 'git-reached.marker');
      const originalPath = process.env.PATH ?? '';
      const gitStub = await warmStub('git', narrowGitHang("args[0] === 'ls-remote'", originalPath));
      stubs.push(gitStub);
      const ghStub = await warmStub('gh', EMPTY_GH_BODY);
      stubs.push(ghStub);

      const result = await runBounded(
        process.execPath,
        [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9691', '--json'],
        { cwd: repo, env: hermeticEnv(markerPath) },
      );

      expect(existsSync(markerPath), `git was never invoked with ls-remote: ${result.out}`).toBe(
        true,
      );
      const line = timeoutLine(result.stderr, /ls-remote/);
      expect(line, result.out).toBeDefined();
      expect(line, result.out).toMatch(/ls-remote/);
      expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
      expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
      expect(result.stderr, result.out).not.toContain(STDERR_URL_MARKER);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'commonDirOf: names "git-common-dir"/"rev-parse" and the configured bound, never the checkout directory',
    async () => {
      const repo = await mkdtemp(path.join(tmpdir(), `${STDERR_DIR_MARKER}-commondirof-`));
      const initResult = await git(['init', '-q', '-b', 'master'], repo);
      expect(initResult.code, initResult.out).toBe(0);

      const markerPath = path.join(repo, 'git-reached.marker');
      const originalPath = process.env.PATH ?? '';
      const gitStub = await warmStub(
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
      const line = timeoutLine(result.stderr, /rev-parse --git-common-dir/);
      expect(line, result.out).toBeDefined();
      expect(line, result.out).toMatch(/git-common-dir|rev-parse/);
      expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
      expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'receipt check: names "check-ref-format" and the configured bound, never the checkout directory',
    async () => {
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
      const gitStub = await warmStub(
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
      const line = timeoutLine(result.stderr, /check-ref-format/);
      expect(line, result.out).toBeDefined();
      expect(line, result.out).toMatch(/check-ref-format/);
      expect(line, result.out).toContain(`${OVERRIDE_MS} ms`);
      expect(result.stderr, result.out).not.toContain(STDERR_DIR_MARKER);
    },
    TEST_TIMEOUT_MS,
  );
});

// --- Review round 2 (code/security/prose reviewers), item 2 ----------------
//
// `readHandedBackReceipt`'s own confirmation reads "no receipt" only for an
// ORDINARY exit (no `error.code`) at status 128 carrying git's own exact "is
// not a valid branch name" text — not every numeric exit status its
// `check-ref-format` call could come back with. Measured directly on this
// machine (git 2.54.0):
//
//   $ git check-ref-format --branch 'bad..name'; echo $?
//   fatal: 'bad..name' is not a valid branch name
//   128
//
// Any OTHER exit/stderr pairing — a plain 1 or 2, a 128 for an unrelated
// reason, a signal-killed child, a spawn error, or a timeout — THROWS
// instead, so `duplicate-work.mjs`'s own `receiptReadFailed`/`unverifiable`
// forcing around this call actually applies to them, rather than reading as
// plain `null`, indistinguishable from "this item was never handed back at
// all". The `check-ref-format` child's stderr is CAPTURED
// (`stdio: ['ignore', 'ignore', 'pipe']`, bounded by
// `CHECK_REF_FORMAT_STDERR_MAX_BUFFER`), since the exact-message check needs
// it.
//
// Independent oracle: every stub below answers with a FIXED exit/stderr pair
// the test itself chose, never anything `classify()`/`readHandedBackReceipt`
// computes.
const checkoutUrlForReceipts = pathToFileURL(scriptPath('queue', 'checkout.mjs')).href;

type ReadHandedBackReceiptFn = (args: { commonDir: string; item: string }) => unknown;

const freshReadHandedBackReceipt = async (): Promise<ReadHandedBackReceiptFn> => {
  const mod = (await import(
    `${checkoutUrlForReceipts}?rp684review2readreceipt=${Math.random()}`
  )) as { readHandedBackReceipt: ReadHandedBackReceiptFn };
  return mod.readHandedBackReceipt;
};

const writeValidSchemaReceipt = async (
  commonDir: string,
  item: string,
  branch: string,
): Promise<void> => {
  const dir = path.join(commonDir, 'rig-runner', 'handed-back');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${item}.json`),
    JSON.stringify({ branch, headSha: '0'.repeat(40) }),
  );
};

describe('queue/checkout.mjs readHandedBackReceipt: only git\'s own invalid-branch-name answer reads as "no receipt" (review round 2, item 2)', () => {
  const item = 'RP-9700';
  const branch = `runner/${item}-owned`;

  // A detached grandchild continuing to hold a pipe handle its already-exited
  // direct parent inherited is unverified on Windows in this suite — RP-680's
  // own analogous fixture (`runner-opencode-session.test.ts`) stays
  // POSIX-only too.
  const detachedGrandchildPipeHoldAvailable = (): { ok: boolean; reason: string } => ({
    ok: process.platform !== 'win32',
    reason:
      "a detached grandchild holding its exited direct parent's inherited stderr pipe open is unverified on Windows in this suite",
  });

  const redCases: Array<{ name: string; body: string }> = [
    { name: 'exit 1 with no stderr at all', body: 'return { exitCode: 1 };' },
    {
      name: 'exit 2 with an unrelated stderr message',
      body: "process.stderr.write('fatal: something else entirely\\n'); return { exitCode: 2 };",
    },
    {
      name: 'exit 128 for a DIFFERENT fatal reason (not the invalid-branch-name text)',
      body:
        "process.stderr.write('fatal: detected dubious ownership in repository\\n'); " +
        'return { exitCode: 128 };',
    },
    {
      name: 'exit 128 with no stderr at all (git said nothing about the name)',
      body: 'return { exitCode: 128 };',
    },
  ];

  for (const testCase of redCases) {
    it(`${testCase.name}: throws, never reads as "no receipt"`, async () => {
      const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-'));
      await writeValidSchemaReceipt(commonDir, item, branch);
      const readHandedBackReceipt = await freshReadHandedBackReceipt();
      const stub = await warmStub('git', testCase.body);
      stubs.push(stub);
      expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
    });
  }

  it('exit 128 with the EXACT "is not a valid branch name" message still reads as "no receipt"', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-exact-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    const stub = await warmStub(
      'git',
      `process.stderr.write(${JSON.stringify(`fatal: '${branch}' is not a valid branch name\n`)}); return { exitCode: 128 };`,
    );
    stubs.push(stub);
    expect(readHandedBackReceipt({ commonDir, item })).toBeNull();
  });

  // Another part of the same three-part rule: the EXACT invalid-branch-name
  // text alone is not enough either. Only an ORDINARY exit (no `error.code`)
  // at status 128 together with that text reads as "no receipt" — the same
  // text at any OTHER exit status still throws. Each case below writes git's
  // own exact wording (the one string the "exit 128" pin above also uses)
  // and varies only the exit code, so the single variable each test
  // introduces is that status.
  const statusMismatchWithExactTextCases: Array<{ name: string; status: number }> = [
    { name: 'exit 1', status: 1 },
    { name: 'exit 129', status: 129 },
  ];

  for (const testCase of statusMismatchWithExactTextCases) {
    it(`${testCase.name} with the EXACT "is not a valid branch name" text still throws — the text alone is not enough; only an ordinary exit (no error.code) at status 128 together with it reads as "no receipt"`, async () => {
      const commonDir = await mkdtemp(
        path.join(tmpdir(), 'rp684-receipt-classify-status-mismatch-'),
      );
      await writeValidSchemaReceipt(commonDir, item, branch);
      const readHandedBackReceipt = await freshReadHandedBackReceipt();
      const stub = await warmStub(
        'git',
        `process.stderr.write(${JSON.stringify(`fatal: '${branch}' is not a valid branch name\n`)}); return { exitCode: ${testCase.status} };`,
      );
      stubs.push(stub);
      expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
    });
  }

  // Exceeding the capture buffer must not turn into a silent match: the
  // EXACT invalid-branch-name line, followed by far more stderr than
  // `CHECK_REF_FORMAT_STDERR_MAX_BUFFER` holds, still throws at exit 128 —
  // because node reports a maxBuffer overflow as a killed child here
  // (measured directly: `error.status` is `null`, not `128`, when the child
  // is still alive at the moment the overflow is detected). A classifier
  // that matched on text alone, without the status check, would read the
  // TRUNCATED stderr — which still trims to exactly the one line once the
  // trailing filler is stripped — as a match.
  it('exit 128 with the exact text followed by stderr far larger than the capture buffer still throws, never reads as "no receipt"', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-overflow-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    const stub = await warmStub(
      'git',
      `process.stderr.write(${JSON.stringify(`fatal: '${branch}' is not a valid branch name\n`)}); process.stderr.write(' '.repeat(100 * 1024)); return { exitCode: 128 };`,
    );
    stubs.push(stub);
    expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
  });

  // The ordering the diagnosis actually found: when the check-ref-format
  // child itself exits 128 BEFORE the maxBuffer overflow is detected — here,
  // because a detached grandchild, not the child, is still holding the
  // inherited stderr pipe open — node preserves the real exit status (128)
  // on the thrown error instead of reporting a killed (`status: null`)
  // child. The captured text still trims to the exact invalid-branch-name
  // line, so a check that reads `error.status === 128` together with that
  // text, without also reading `error.code`, cannot tell this apart from the
  // ordinary "no receipt" answer the pin earlier in this describe reads as
  // `null`.
  it('a check-ref-format child that exits 128 immediately, while a detached grandchild holding its inherited stderr writes the exact invalid-branch-name text afterwards, still throws — the exit-first ordering must not read as "no receipt"', async (ctx) => {
    const availability = detachedGrandchildPipeHoldAvailable();
    skipUnless(ctx, availability.ok, availability.reason);
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-exit-first-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    const line = `fatal: '${branch}' is not a valid branch name\n`;
    const grandchildCode =
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); ' +
      `process.stderr.write(${JSON.stringify(line)}); ` +
      "process.stderr.write(' '.repeat(100 * 1024)); " +
      'process.exit(0);';
    const stub = await warmStub(
      'git',
      // NODE_OPTIONS/__STUB_COMMAND are cleared for the grandchild: left
      // inherited, the preload this stub itself runs under would re-fire
      // inside the grandchild's own node and exit it before its eval code
      // ever ran.
      `const { spawn } = require('node:child_process');
         spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], {
           stdio: ['ignore', 'ignore', 'inherit'],
           detached: true,
           env: { ...process.env, NODE_OPTIONS: '', __STUB_COMMAND: '' },
         }).unref();
         return { exitCode: 128 };`,
    );
    stubs.push(stub);
    expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
  }, 20_000);

  // The capture itself is bounded, not merely the classification above it: a
  // child that writes several MEGABYTES of stderr before hanging must still
  // fail promptly, well inside the git bound, rather than this call
  // buffering all of it first. Measured directly: node's own maxBuffer
  // enforcement kills a child like this in tens of milliseconds, nowhere
  // near the 10s `GIT_CHILD_TIMEOUT_MS` default this suite runs under — so
  // the assertion below is generous (half that bound) while still ruling
  // out "it only returned because the 10s timeout itself fired".
  it('a check-ref-format child that writes several megabytes of stderr before hanging throws promptly, well inside the git bound — the capture is bounded, not just the classification', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-bigbuffer-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    const stub = await warmStub(
      'git',
      "const chunk = ' '.repeat(1024 * 1024); for (let i = 0; i < 5; i++) process.stderr.write(chunk); " +
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); return {};',
    );
    stubs.push(stub);
    const gitEnv = (await import(pathToFileURL(scriptPath('git-env.mjs')).href)) as {
      GIT_CHILD_TIMEOUT_MS: number;
    };
    const start = Date.now();
    expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
    const elapsed = Date.now() - start;
    expect(
      elapsed,
      `must not buffer the full several-MB stderr before failing (took ${elapsed} ms against a ${gitEnv.GIT_CHILD_TIMEOUT_MS} ms git bound)`,
    ).toBeLessThan(gitEnv.GIT_CHILD_TIMEOUT_MS / 2);
  }, 20_000);

  it('a genuinely invalid branch name, through REAL git (no stub), still reads as "no receipt"', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-real-'));
    // Includes the item id (passes the schema check) AND is an invalid git
    // ref (contains "..", which real git's check-ref-format refuses).
    const invalidBranch = `runner/${item}..bad`;
    await writeValidSchemaReceipt(commonDir, item, invalidBranch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    expect(readHandedBackReceipt({ commonDir, item })).toBeNull();
  });

  it.skipIf(!canSendRealSignals)(
    'a child killed by its own external signal throws, never reads as "no receipt"',
    async () => {
      const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-signal-'));
      await writeValidSchemaReceipt(commonDir, item, branch);
      const readHandedBackReceipt = await freshReadHandedBackReceipt();
      const stub = await warmStub('git', "process.kill(process.pid, 'SIGKILL'); return {};");
      stubs.push(stub);
      expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
    },
  );

  it('git missing entirely (a spawn ENOENT) throws, never reads as "no receipt"', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-enoent-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    const emptyBin = await mkdtemp(path.join(tmpdir(), 'rp684-empty-path-'));
    const savedPath = process.env['PATH'];
    process.env['PATH'] = emptyBin;
    try {
      expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
    }
  });

  it('a timed-out check-ref-format throws, never reads as "no receipt"', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-timeout-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const readHandedBackReceipt = await freshReadHandedBackReceipt();
    const stub = await warmStub(
      'git',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); return {};',
    );
    stubs.push(stub);
    expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
  }, 20_000);

  // The LANG/LC_ALL independence the task calls for: the fix is to run this
  // one call under `LC_ALL: 'C'`. Two angles on the same requirement — the
  // environment the child actually receives, and the end-to-end behaviour
  // under a locale-sensitive stub — same idiom `queue.test.ts`'s own
  // `mainCheckoutRoot` describe already uses for the sibling `--git-common-dir`
  // call ("asks git for its failures in a language it can classify",
  // "falls back whatever language git refuses in").
  it("forces LC_ALL=C on the check-ref-format child regardless of the parent shell's own locale", async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-locale-env-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const dump = path.join(commonDir, 'env-received.txt');
    const saved: Record<string, string | undefined> = {
      LC_ALL: process.env['LC_ALL'],
      LANGUAGE: process.env['LANGUAGE'],
    };
    process.env['LC_ALL'] = 'fr_FR.UTF-8';
    process.env['LANGUAGE'] = 'fr';
    const stub = await warmStub(
      'git',
      `require('node:fs').writeFileSync(${JSON.stringify(dump)}, (process.env.LC_ALL || '') + '\\n'); return { exitCode: 128 };`,
    );
    stubs.push(stub);
    try {
      const readHandedBackReceipt = await freshReadHandedBackReceipt();
      // The stub says nothing on stderr, so the read itself refuses (the
      // "exit 128 with no stderr at all" case above); this test is only
      // about the environment the child was started with.
      expect(() => readHandedBackReceipt({ commonDir, item })).toThrow();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const received = (await readFile(dump, 'utf8')).trim();
    expect(
      received,
      'the check-ref-format child must see LC_ALL=C regardless of the parent shell',
    ).toBe('C');
  });

  it('still reads a genuinely invalid branch name as "no receipt" even when the parent shell\'s own LC_ALL/LANGUAGE name another language, through a locale-sensitive stub', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp684-receipt-classify-locale-'));
    await writeValidSchemaReceipt(commonDir, item, branch);
    const saved: Record<string, string | undefined> = {
      LC_ALL: process.env['LC_ALL'],
      LANGUAGE: process.env['LANGUAGE'],
    };
    process.env['LC_ALL'] = 'fr_FR.UTF-8';
    process.env['LANGUAGE'] = 'fr';
    // Answers by locale rather than always in French: a fix that forces the
    // child's message locale passes this, and a fix that teaches the
    // classifier one more language still fails it.
    const localisedCheckRefFormat =
      "const lang = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'C';" +
      `process.stderr.write(/^(C|POSIX)(\\.|$)/.test(lang) ? ${JSON.stringify(
        `fatal: '${branch}' is not a valid branch name\n`,
      )} : 'fatale : ceci ne ressemble pas a un nom de branche valide\\n');` +
      'return { exitCode: 128 };';
    const stub = await warmStub('git', localisedCheckRefFormat);
    stubs.push(stub);
    try {
      const readHandedBackReceipt = await freshReadHandedBackReceipt();
      expect(readHandedBackReceipt({ commonDir, item })).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

// --- Review round 2, item 5 -------------------------------------------------
//
// `isGitChildTimeout` (git-env.mjs) ORs two branches: `error.code ===
// 'ETIMEDOUT'`, or `error.killed === true && typeof error.signal ===
// 'string'`. Measured directly on this machine (Node v22.24.0,
// `execFileSync`): a real timeout, a spawn ENOENT, an ordinary non-zero exit,
// and a child killed on its OWN external signal all report `error.killed ===
// undefined` — never `true` — so the second branch cannot fire for
// `execFileSync` on this Node at all. The tests below pin the four shapes
// `isGitChildTimeout` must tell apart, through a fresh (cache-busted) import
// of `git-env.mjs` so this describe's own assertions never depend on which
// other test in this file happened to import it first.
describe('isGitChildTimeout: what node actually reports, measured directly (review round 2, item 5)', () => {
  type IsGitChildTimeoutFn = (error: unknown) => boolean;
  const freshIsGitChildTimeout = async (): Promise<IsGitChildTimeoutFn> => {
    const mod = (await import(
      `${pathToFileURL(scriptPath('git-env.mjs')).href}?rp684review2isct=${Math.random()}`
    )) as { isGitChildTimeout: IsGitChildTimeoutFn };
    return mod.isGitChildTimeout;
  };

  it('recognises a real execFileSync timeout (error.code === "ETIMEDOUT")', async () => {
    const isGitChildTimeout = await freshIsGitChildTimeout();
    const stub = await warmStub(
      'git',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); return {};',
    );
    stubs.push(stub);
    let caught: (Error & { code?: string; killed?: unknown }) | undefined;
    try {
      execFileSync('git', ['status'], { timeout: 200, stdio: ['ignore', 'ignore', 'ignore'] });
    } catch (error) {
      caught = error as Error & { code?: string; killed?: unknown };
    }
    expect(caught, 'the stubbed git must actually have hit the timeout').toBeDefined();
    expect(caught?.code).toBe('ETIMEDOUT');
    expect(caught?.killed, 'measured: execFileSync never sets .killed on this Node').not.toBe(true);
    expect(isGitChildTimeout(caught)).toBe(true);
  }, 20_000);

  it('does not recognise a spawn error (the command is missing) as a timeout', async () => {
    const isGitChildTimeout = await freshIsGitChildTimeout();
    let caught: (Error & { code?: string }) | undefined;
    try {
      execFileSync('rp684-nonexistent-command-xyz', [], { timeout: 1000 });
    } catch (error) {
      caught = error as Error & { code?: string };
    }
    expect(caught?.code).toBe('ENOENT');
    expect(isGitChildTimeout(caught)).toBe(false);
  });

  it('does not recognise an ordinary non-zero exit as a timeout', async () => {
    const isGitChildTimeout = await freshIsGitChildTimeout();
    const stub = await warmStub('git', 'return { exitCode: 1 };');
    stubs.push(stub);
    let caught: (Error & { status?: number }) | undefined;
    try {
      execFileSync('git', ['status'], { timeout: 5000 });
    } catch (error) {
      caught = error as Error & { status?: number };
    }
    expect(caught?.status).toBe(1);
    expect(isGitChildTimeout(caught)).toBe(false);
  });

  it.skipIf(!canSendRealSignals)(
    'does not recognise a child killed by its own external signal as a timeout — and the dead `killed && signal` branch cannot be what makes this pass, since execFileSync never sets .killed',
    async () => {
      const isGitChildTimeout = await freshIsGitChildTimeout();
      const stub = await warmStub('git', "process.kill(process.pid, 'SIGKILL'); return {};");
      stubs.push(stub);
      let caught: (Error & { signal?: string; killed?: unknown; code?: string }) | undefined;
      try {
        execFileSync('git', ['status'], { timeout: 5000 });
      } catch (error) {
        caught = error as Error & { signal?: string; killed?: unknown; code?: string };
      }
      expect(caught?.signal).toBe('SIGKILL');
      // The measurement this pins: if `.killed` were ever `true` here, the
      // OR'd branch this item removes would make this test's own NEXT
      // assertion pass for the wrong reason.
      expect(caught?.killed, 'measured: execFileSync never sets .killed on this Node').not.toBe(
        true,
      );
      expect(isGitChildTimeout(caught)).toBe(false);
    },
  );
});

// --- Review round 3: siblings B and C of review round 2 item 2's fix ------
//
// `commonDirOf` and `mainCheckoutRoot` (queue/checkout.mjs) carry the same
// defect class `readHandedBackReceipt`'s own classifier (review round 2,
// item 2, above) was fixed for: each catch reads ONLY the child's stderr
// text (`/not a git repository|not a work tree/i`), with no check of
// `error.status`/`error.code`, so a child this suite's own
// `GIT_CHILD_TIMEOUT_MS` bound kills — after it has already written git's
// own fatal line to stderr, then hung — reads exactly like a real "no git
// repository above here" answer and FALLS BACK to `cwd`/`startDir` instead
// of throwing. The fixture is the simplest deterministic shape for this:
// write the line, then never exit — no detached descendant needed, since
// neither function distinguishes a timeout from an ordinary kill the way
// `readHandedBackReceipt`'s own maxBuffer-overflow case did.
//
// No override is set here: queue/checkout.mjs imports GIT_CHILD_TIMEOUT_MS
// from git-env.mjs through a plain (un-cache-busted) specifier, and that
// module is already resident in this file's own module registry by the time
// this describe runs — the readHandedBackReceipt describe above is the
// first in-process import of queue/checkout.mjs in this file, and node's
// ESM cache resolves every later "fresh" (query-busted) import's own
// internal `../git-env.mjs` import to that SAME already-loaded module
// regardless of the query string on checkout.mjs's own URL. Measured
// directly: importing checkout.mjs fresh under one
// `RIG_GIT_CHILD_TIMEOUT_MS`, then fresh again under a different one, both
// report the value read at the FIRST import — so overriding it here would be
// inert. These two tests instead run under the production default
// (10_000 ms), the same bound the sibling "a timed-out check-ref-format
// throws" test (above) already runs under, with the same generous
// 20_000 ms test timeout.
//
// Independent oracle: the stub's stderr text and the fact that it never
// exits are both fixed values this test chose directly, never anything
// `commonDirOf`/`mainCheckoutRoot` compute.
type CommonDirOfFn = (cwd: string) => string;
type MainCheckoutRootFn = (startDir: string) => string;

const freshCommonDirOfAndMainCheckoutRoot = async (): Promise<{
  commonDirOf: CommonDirOfFn;
  mainCheckoutRoot: MainCheckoutRootFn;
}> =>
  (await import(`${checkoutUrlForReceipts}?rp684review3=${Math.random()}`)) as {
    commonDirOf: CommonDirOfFn;
    mainCheckoutRoot: MainCheckoutRootFn;
  };

const NOT_A_GIT_REPO_LINE =
  'fatal: not a git repository (or any of the parent directories): .git\n';

/** Writes git's own exact "not a git repository" line, then hangs until this
 *  suite's own bound kills it. Unconditional (every argv matches) because
 *  each function under test makes exactly one git call — no pass-through
 *  branch is needed, unlike the narrow hang fixtures above that run the full
 *  CLI. */
const writeNotAGitRepoLineThenHang = (): string => `
  process.stderr.write(${JSON.stringify(NOT_A_GIT_REPO_LINE)});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
  return {};
`;

describe('queue/checkout.mjs commonDirOf and mainCheckoutRoot: a timed-out child must not be read as git\'s own "not a git repository" answer', () => {
  it('commonDirOf throws, never silently falls back to cwd, when the child writes the exact "not a git repository" line and then hangs past the bound', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'rp684-commondirof-timeout-'));
    const stub = await stubCommand('git', writeNotAGitRepoLineThenHang());
    stubs.push(stub);
    const { commonDirOf } = await freshCommonDirOfAndMainCheckoutRoot();
    expect(() => commonDirOf(cwd)).toThrow();
  }, 20_000);

  it('mainCheckoutRoot throws, never silently falls back to startDir, when the child writes the exact "not a git repository" line and then hangs past the bound', async () => {
    const startDir = await mkdtemp(path.join(tmpdir(), 'rp684-maincheckoutroot-timeout-'));
    const stub = await stubCommand('git', writeNotAGitRepoLineThenHang());
    stubs.push(stub);
    const { mainCheckoutRoot } = await freshCommonDirOfAndMainCheckoutRoot();
    expect(() => mainCheckoutRoot(startDir)).toThrow();
  }, 20_000);
});
