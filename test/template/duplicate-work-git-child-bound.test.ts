// RP-684 part 1 — "Bound every git child process duplicate-work.mjs spawns,
// not just its gh children." A Windows CI run of `duplicate-work.test.ts`
// hit vitest's own 15s per-test timeout because a `git` grandchild hung with
// no output; reading the code (round 1, no implementation change yet) found
// four unbounded `execFileSync('git', …)` calls reachable from this CLI:
//
//   - `currentBranch`      — `git rev-parse --abbrev-ref HEAD`    (duplicate-work.mjs)
//   - `originStatus`       — `git remote get-url origin`          (duplicate-work.mjs)
//   - `remoteBranches`     — `git ls-remote --heads origin`       (duplicate-work.mjs)
//   - `commonDirOf`        — `git rev-parse --path-format=absolute --git-common-dir`
//                            (queue/checkout.mjs, reached through
//                            `readHandedBackReceipt({ commonDir: commonDirOf(cwd), … })`
//                            at this CLI's own top level)
//
// None of them pass a `timeout` — unlike this same script's `gh` child, which
// RP-531 already bounded with the shared `GH_CHILD_TIMEOUT_MS` from
// `lib/gh.mjs`. This file assumes the fix mirrors that shape for `git`: ONE
// shared, overridable bound, read the same way `GH_CHILD_TIMEOUT_MS` is —
// this file's own tests ask for it through `RIG_GIT_CHILD_TIMEOUT_MS`, the
// git-flavoured sibling of `RIG_GH_CHILD_TIMEOUT_MS`. That name is this
// file's own assumption, not yet produced anywhere in the template; see this
// repository's report on RP-684 for the exact module/constant the
// implementation step is free to choose instead, as long as these tests
// still pass.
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
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { stubCommand, type StubHandle } from '../helpers/stub-command.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const scriptPath = (...parts: string[]) => path.join(scriptsDir, ...parts);

// Same three scales as `gh-child-bound.test.ts`, kept well apart for the
// same reason: the override every hang test asks the (assumed) shared
// module to honour; the outer safety net this test's own `execFile` applies
// so an unbounded script cannot hang the suite; and how long the stubbed
// `git` call actually blocks for.
const OVERRIDE_MS = '1000';
const OUTER_DEADLINE_MS = 3_000;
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

describe('RP-684: every git child duplicate-work.mjs (and queue/checkout.mjs behind it) spawns is bounded', () => {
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
