import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aroundEach, beforeAll, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';
import { onlyOnWindows, skipUnless } from '../helpers/env.js';
import { stubCommand, type StubHandle } from '../helpers/stub-command.js';

// RP-222 — "Detect duplicate ticket branches and PRs before parallel work".
// Before a controller claims a ticket, or ships a PR for one, it checks whether
// ANOTHER branch or open PR already carries the same ticket id — using only
// bounded, native git/GitHub evidence (`git ls-remote --heads origin`, `gh pr
// list --search`), never a branch registry this rig would have to keep in sync.
//
// This file is written against `.claude/scripts/duplicate-work.mjs` and its two
// wiring points (`layers.json`, the loop/pr-ship skills). Round 1 shipped the
// script; round 2 added fail-closed caps on both sources, a third
// `not-applicable` source status, exit 1 never hiding an already-computed
// verdict, and a handful of matching/exclusion corrections (`_` as a boundary
// character, cross-repository PRs, a detached HEAD) — all of which the earlier
// tests below still pin. This round (3) replaces round 2's own applicability
// design — a regex read against the `origin` URL's text — with the tracker
// tools' own answers instead: `git remote get-url origin`'s exit code tells
// branch applicability (only "No such remote" means "no origin"; every other
// git failure fails closed as `unavailable`), and what `gh` itself reports
// tells PR applicability, never the URL's spelling. At the time this file was
// written, that replacement does not exist in the script yet — that is the
// point of the tests this pass adds.
//
// The independent oracle (`invariants.md`): every scenario's expected verdict
// comes from what the fixture itself set up — which branches were pushed to a
// REAL bare `origin`, and what a stubbed `gh` was told to answer — never from
// calling the script's own matching function to compute the "expected" value.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universalDir, '.claude', 'scripts');
const scriptPath = (name: string) => path.join(scriptsDir, name);
const load = (name: string) => import(pathToFileURL(scriptPath(name)).href);
const skillPath = (...parts: string[]) =>
  path.join(universalDir, '.claude', 'skills', ...parts, 'SKILL.md');

const { readFile } = await import('node:fs/promises');

// RP-657: a failure-only, bounded child-process record (same shape as
// revalidate.test.ts / revalidation-evidence.test.ts) — so a Windows run that
// times out or gives no match/unverifiable answer carries real subprocess
// evidence instead of nothing.
const { createStageDiagnostics } = await import(
  pathToFileURL(path.join(repoRoot, 'test', 'template', 'lib', 'stage-diagnostics.mjs')).href
);
const failureDiagnostics = createStageDiagnostics({ failureOnly: true });
const testCapture = () => failureDiagnostics.testCapture();
const testCaptureStore = new AsyncLocalStorage<ReturnType<typeof testCapture>>();

aroundEach(async (runTest, context) => {
  const capture = testCapture();
  context.onTestFailed(() => capture.captureFailure());
  await testCaptureStore.run(capture, runTest);
});

// --- git plumbing, following revalidate.test.ts's gitFixture shape ---------

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'preflight.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

const run = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string; out: string }> =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, env }, (error, stdout, stderr) => {
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        stdout,
        stderr,
        out: stdout + stderr,
      });
    });
  });

const git = async (args: string[], cwd: string): Promise<string> => {
  const result = await run(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
    cwd,
    withoutGitLocation(),
  );
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.out}`);
  return result.stdout.trim();
};

/** Clone `origin`, create `branch`, commit a trivial file, push it — a second
 *  controller's session, never touching the shared `checkout`'s own HEAD. */
const pushOtherBranch = async (root: string, origin: string, branch: string): Promise<void> => {
  const dir = await mkdtemp(path.join(root, 'other-'));
  await git(['clone', '-q', origin, dir], root);
  await git(['checkout', '-q', '-b', branch], dir);
  await writeFile(path.join(dir, 'note.txt'), `${branch}\n`);
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', `work on ${branch}`], dir);
  await git(['push', '-q', 'origin', branch], dir);
};

/**
 * Write `count` synthetic `refs/heads/<prefix><n>` entries, all pointing at
 * `sha` (a commit that already exists in `bareDir`, reused rather than
 * created `count` times), directly into the bare repo's `packed-refs` file.
 * `git ls-remote` reads the ref database, not the object graph, so this is a
 * fast, offline way to put an origin over the branch cap without spawning git
 * thousands of times or touching the network.
 */
const writeManyRefs = async (
  bareDir: string,
  sha: string,
  count: number,
  prefix: string,
): Promise<void> => {
  let body = '# pack-refs with: peeled fully-peeled sorted\n';
  for (let i = 0; i < count; i += 1) body += `${sha} refs/heads/${prefix}${i}\n`;
  await writeFile(path.join(bareDir, 'packed-refs'), body);
};

const hermeticEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('RIG_RUN_DIR' in extra)) delete env.RIG_RUN_DIR;
  return env;
};

interface DuplicateWorkMatch {
  source: string;
  ref: string;
  field: string;
  url?: string;
}
interface DuplicateWorkSourceStatus {
  name: string;
  status: string;
}
interface DuplicateWorkResult {
  ticket: string;
  verdict: string;
  matches: DuplicateWorkMatch[];
  sources: DuplicateWorkSourceStatus[];
}

const runCliOperation = (
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; out: string; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), ...args],
      { cwd, env },
      (error, stdout, stderr) => {
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          out: stdout + stderr,
          stdout,
          stderr,
        });
      },
    );
  });

const runCli = (
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; out: string; stdout: string; stderr: string }> => {
  const capture = testCaptureStore.getStore();
  return capture
    ? capture.run('node-subprocess', () => runCliOperation(cwd, args, env))
    : runCliOperation(cwd, args, env);
};

// RP-684 review round 2, item B3 (code-reviewer): a hung `duplicate-work.mjs`
// git child used to end at the bound and either parse an empty/partial
// stdout (a bare `SyntaxError` with no clue why) or — worse — the bound and
// an actual, syntactically-valid-looking verdict could coexist, and every
// caller below asserts on the PARSED verdict alone, never stderr. So a hang
// that happened to still leave a parseable JSON object on stdout would pass
// the test silently. This helper is the one place that can close that gap
// for every caller at once: any stderr line naming a git child that hit its
// own bound (`duplicate-work: git <call> did not finish within <N> ms`,
// `reportGitChildTimeout` in duplicate-work.mjs) is NEVER a normal verdict in
// this file, outside the one test below built specifically to hang a child
// and prove this helper's own rejection path — so it throws here, with that
// line included, rather than quietly returning a result whatever the hang
// happened to leave on stdout.
const DID_NOT_FINISH_WITHIN = /did not finish within \d+ ms/;

const runCliJson = async (
  cwd: string,
  ticket: string,
  env: NodeJS.ProcessEnv,
): Promise<DuplicateWorkResult> => {
  const result = await runCli(cwd, ['--ticket', ticket, '--json'], env);
  if (DID_NOT_FINISH_WITHIN.test(result.stderr)) {
    throw new Error(
      `duplicate-work's own git child hit its bound — never a normal verdict in this file:\n` +
        `stderr: ${result.stderr}\nstdout: ${result.stdout}`,
    );
  }
  try {
    return JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
  } catch (error) {
    throw new Error(
      `duplicate-work did not print valid JSON (${(error as Error).message}):\n` +
        `stdout: ${JSON.stringify(result.stdout)}\nstderr: ${JSON.stringify(result.stderr)}`,
      { cause: error },
    );
  }
};

const REST_PAGE_SIZE = 100;

/**
 * Translate the legacy `gh pr list --json` fixture shape into a REST pull row.
 * An absent or non-boolean old cross-repository marker deliberately leaves both
 * repository identities absent, so the implementation retains its fail-closed
 * unknown-identity behavior instead of treating the PR as its own.
 */
const restRow = (pr: Record<string, unknown>): Record<string, unknown> => {
  const crossRepository = pr.isCrossRepository;
  const headRepository =
    crossRepository === true ? { id: 2 } : crossRepository === false ? { id: 1 } : {};
  const baseRepository = crossRepository === true || crossRepository === false ? { id: 1 } : {};
  return {
    number: pr.number,
    title: pr.title,
    html_url: pr.url,
    head: { ref: pr.headRefName, repo: headRepository },
    base: { repo: baseRepository },
  };
};

/** A `gh` stub that serves REST pull-list pages for the legacy fixture input. */
const ghListing = (prs: Array<Record<string, unknown>>): Promise<StubHandle> =>
  stubCommand(
    'gh',
    [
      "if (args[0] !== 'api') return { exitCode: 1 };",
      "const endpoint = args.find((arg) => /repos\\/.+\\/pulls/.test(arg)) || '';",
      "const page = Number(new URL(endpoint, 'https://fixture.invalid').searchParams.get('page') || 1);",
      `const rows = ${JSON.stringify(prs.map(restRow))};`,
      `return { stdout: JSON.stringify(rows.slice((page - 1) * ${REST_PAGE_SIZE}, page * ${REST_PAGE_SIZE})) + '\\n' };`,
    ].join('\n'),
  );

/**
 * A REST-page fixture for the cap cases. It records the endpoint requests,
 * serves at most 100 rows on each page, and requires the terminal/overflow
 * second page so a one-page implementation cannot satisfy either cap test.
 */
const ghListingWithPages = (
  prs: Array<Record<string, unknown>>,
  callsPath: string,
): Promise<StubHandle> =>
  stubCommand(
    'gh',
    [
      "if (args[0] !== 'api') return { exitCode: 1 };",
      "const endpoint = args.find((arg) => /repos\\/.+\\/pulls/.test(arg)) || '';",
      `require('node:fs').appendFileSync(${JSON.stringify(callsPath)}, endpoint + '\\n');`,
      "const url = new URL(endpoint, 'https://fixture.invalid');",
      `if (url.searchParams.get('per_page') !== ${JSON.stringify(String(REST_PAGE_SIZE))}) { process.stderr.write('expected per_page=${REST_PAGE_SIZE}\\n'); return { exitCode: 2 }; }`,
      "const page = Number(url.searchParams.get('page') || 1);",
      `const rows = ${JSON.stringify(prs.map(restRow))};`,
      `return { stdout: JSON.stringify(rows.slice((page - 1) * ${REST_PAGE_SIZE}, page * ${REST_PAGE_SIZE})) + '\\n' };`,
    ].join('\n'),
  );

const requestedPages = async (callsPath: string): Promise<string[]> =>
  (await readFile(callsPath, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((endpoint) => new URL(endpoint, 'https://fixture.invalid').searchParams.get('page') ?? '');

/**
 * A `gh` stub that serves a valid, full first REST page, then a SECOND page
 * that is a genuine JSON array but has one row with a non-string `title` —
 * RP-607's fail-closed pin, isolated to the per-row shape check rather than
 * the array-shape catch-all: an unreadable row must still report the `pr`
 * source `unavailable`, never silently skip just that row and call the rest
 * `read`. Also records each requested endpoint to `callsPath`, so a test can
 * prove page 2 was actually reached rather than passing because the script
 * stopped at page 1.
 */
const ghListingThenMalformedRow = (
  prs: Array<Record<string, unknown>>,
  callsPath: string,
): Promise<StubHandle> =>
  stubCommand(
    'gh',
    [
      "if (args[0] !== 'api') return { exitCode: 1 };",
      "const endpoint = args.find((arg) => /repos\\/.+\\/pulls/.test(arg)) || '';",
      `require('node:fs').appendFileSync(${JSON.stringify(callsPath)}, endpoint + '\\n');`,
      "const url = new URL(endpoint, 'https://fixture.invalid');",
      "const page = Number(url.searchParams.get('page') || 1);",
      `const rows = ${JSON.stringify(prs.map(restRow))};`,
      "if (page === 1) return { stdout: JSON.stringify(rows) + '\\n' };",
      'const malformed = [{ ...rows[0], title: 42 }];',
      "return { stdout: JSON.stringify(malformed) + '\\n' };",
    ].join('\n'),
  );

/**
 * A `gh` stub that serves two full, real REST pages (page 1 carrying a
 * planted match), then on a LATER page (from `failFromPage` on) fails with
 * gh's own "not a known GitHub host" stderr — the exact message
 * `GH_NOT_A_GITHUB_REMOTE` reads. Unlike `ghSayingFailure`, this fails only
 * once at least one page has already been read successfully, which is the
 * shape the round-3 `not-applicable`-vs-`unavailable` split must tell apart
 * from a page-1 failure. Also records each requested endpoint to `callsPath`.
 */
const ghListingThenNotAGitHubRemote = (
  prs: Array<Record<string, unknown>>,
  callsPath: string,
  failFromPage: number,
): Promise<StubHandle> =>
  stubCommand(
    'gh',
    [
      "if (args[0] !== 'api') return { exitCode: 1 };",
      "const endpoint = args.find((arg) => /repos\\/.+\\/pulls/.test(arg)) || '';",
      `require('node:fs').appendFileSync(${JSON.stringify(callsPath)}, endpoint + '\\n');`,
      "const url = new URL(endpoint, 'https://fixture.invalid');",
      "const page = Number(url.searchParams.get('page') || 1);",
      `if (page >= ${failFromPage}) {`,
      "  process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');",
      '  return { exitCode: 1 };',
      '}',
      `const rows = ${JSON.stringify(prs.map(restRow))};`,
      `return { stdout: JSON.stringify(rows.slice((page - 1) * ${REST_PAGE_SIZE}, page * ${REST_PAGE_SIZE})) + '\\n' };`,
    ].join('\n'),
  );

/**
 * A `gh` stub whose FIRST REST page is always empty, with `prs` served from
 * page 2 onward (100 rows per page) — the shape RP-607's page-bound rule
 * needs: an empty/short page 1 never confirms the end of the list (that is
 * what lets a 1-row page 1 followed by the real match on page 2, as in
 * `test/template/github-rest-discovery.test.ts`'s own fixture, keep
 * reading) — only a short page from page 2 on does.
 */
const ghListingEmptyFirstPage = (
  prs: Array<Record<string, unknown>>,
  callsPath: string,
): Promise<StubHandle> =>
  stubCommand(
    'gh',
    [
      "if (args[0] !== 'api') return { exitCode: 1 };",
      "const endpoint = args.find((arg) => /repos\\/.+\\/pulls/.test(arg)) || '';",
      `require('node:fs').appendFileSync(${JSON.stringify(callsPath)}, endpoint + '\\n');`,
      "const url = new URL(endpoint, 'https://fixture.invalid');",
      "const page = Number(url.searchParams.get('page') || 1);",
      `const rows = ${JSON.stringify(prs.map(restRow))};`,
      "if (page === 1) return { stdout: '[]\\n' };",
      `return { stdout: JSON.stringify(rows.slice((page - 2) * ${REST_PAGE_SIZE}, (page - 1) * ${REST_PAGE_SIZE})) + '\\n' };`,
    ].join('\n'),
  );

/** A `gh` that always fails, the way a missing binary or a network error would
 *  look to a caller reading its exit code and stderr. */
const ghFailing = (): Promise<StubHandle> =>
  stubCommand('gh', "process.stderr.write('gh: command not found\\n'); return { exitCode: 127 };");

/**
 * A `gh` that always fails with a caller-chosen stderr message and exit code,
 * regardless of the subcommand it was invoked with — used to pin PR
 * applicability's two message-shaped branches below (the specific "not a
 * known GitHub host" / "no git remotes found" text means `not-applicable`;
 * anything else means `unavailable`) without committing this file to which
 * exact `gh` subcommand the script ends up calling.
 */
const ghSayingFailure = (stderr: string, exitCode = 1): Promise<StubHandle> =>
  stubCommand(
    'gh',
    `process.stderr.write(${JSON.stringify(`${stderr}\n`)}); return { exitCode: ${exitCode} };`,
  );

// The bound this fixture asks `openPrs`'s own gh child to honour (see
// `lib/gh.mjs`), and how long the stub blocks past it — kept well apart, the
// same shape `gh-child-bound.test.ts` already uses: the stub hangs far
// longer than the override, so what actually ends the child is node's own
// `timeout`, never the stub finishing on its own.
const GH_CHILD_TIMEOUT_OVERRIDE_MS = '300';
const GH_STUB_HANG_MS = 5_000;

/**
 * A `gh` that writes gh's own exact "not a known GitHub host" stderr line —
 * the same text `ghSayingFailure` uses above — and then HANGS, so the
 * process that actually ends it is node's own `timeout`
 * (`GH_CHILD_TIMEOUT_MS`/`RIG_GH_CHILD_TIMEOUT_MS`), not gh exiting on its
 * own. Measured directly (this Node, this platform): a execFileSync child
 * killed by `timeout` after writing to stderr reports `error.code ===
 * 'ETIMEDOUT'` with the already-written text still in `error.stderr` — so a
 * classifier that reads only the stderr text, without checking
 * `error.code`, cannot tell this apart from gh's own genuine "not a known
 * GitHub host" answer.
 */
const ghNotAGitHubRemoteThenHang = (): Promise<StubHandle> =>
  stubCommand(
    'gh',
    [
      "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');",
      `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${GH_STUB_HANG_MS});`,
      'return {};',
    ].join('\n'),
  );

/**
 * A directory on PATH that has a real, working `git` and nothing else — in
 * particular no `gh`, even where the two normally live side by side (e.g.
 * both in `/usr/bin`, which ruling `gh` out by directory alone cannot do).
 * Built by copying the `git` binary this test process itself resolves out to
 * its own directory: measured here (not assumed) to still run correctly with
 * a single-entry `PATH`, because git locates its own core programs from a
 * path compiled into the binary, not from where it sits on `PATH`.
 */
const gitOnlyPath = async (root: string): Promise<string> => {
  const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
  const dirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  const sourceDir = dirs.find((dir) => existsSync(path.join(dir, gitName)));
  if (!sourceDir) throw new Error('gitOnlyPath: no directory on PATH has a git executable');
  const bin = await mkdtemp(path.join(root, 'gitonly-'));
  const dest = path.join(bin, gitName);
  await copyFile(path.join(sourceDir, gitName), dest);
  if (process.platform !== 'win32') await chmod(dest, 0o755);
  return bin;
};

// RP-684 review round 2, item B3: proves the helper change above actually
// does what it claims — narrow-hangs ONE git call (`currentBranch`'s own
// `rev-parse --abbrev-ref HEAD`) while every other git call in the run still
// behaves normally (same "delegate to the real binary unless the argv
// matches" trick `duplicate-work-git-child-bound.test.ts`'s own
// `narrowGitHang` uses), and checks that `runCliJson` rejects — naming the
// hung call — rather than resolving with whatever a partially-run CLI left
// on stdout.
describe('runCliJson: a hung git child fails the test with the line that names it, not a bare JSON-parse error (RP-684 review round 2, item B3)', () => {
  const narrowGitHangOnCurrentBranch = (originalPath: string): string => `
    if (args[0] === 'rev-parse' && args.includes('--abbrev-ref')) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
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

  it('rejects with a message naming "did not finish within" when duplicate-work\'s own git child hits its bound (one call narrow-hung, every other git call behaves normally) — likely green already: production already writes this line on a hang (round 1), this test only pins that the HELPER now surfaces it instead of silently resolving', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'rp684-runclijson-helper-'));
    await git(['init', '-q', '-b', 'master'], repo);
    const originalPath = process.env['PATH'] ?? '';
    const stub = await stubCommand('git', narrowGitHangOnCurrentBranch(originalPath));
    try {
      await expect(runCliJson(repo, 'RP-96843', hermeticEnv())).rejects.toThrow(
        /did not finish within/,
      );
    } finally {
      stub.restore();
    }
  }, 20_000);
});

describe('matchesTicket — a token match bounded by non-alphanumerics, never fuzzy', () => {
  it.each([
    ['RP-220', 'feat/rp-220-verified-claims', true],
    ['RP-220', 'fix/RP-220', true],
    ['RP-220', 'x (RP-220)', true],
    ['RP-220', 'rp-2200', false],
    ['RP-220', 'rp-22', false],
    ['RP-220', 'xrp-220', false],
    ['RP-220', 'feat/rp-2201-x', false],
    // `_` is itself a boundary, not a continuation of the id's word run — a
    // naive `\b`-based regex treats `_` as a word character (`\w` includes
    // it), so `rp-220_fix` would fail a plain `\bRP-220\b` match even though
    // no reasonable reading takes `220_fix` as one token with `220`.
    ['RP-220', 'feat/rp-220_fix', true],
  ])('matchesTicket(%j, %j) -> %p', async (id, text, expected) => {
    const { matchesTicket } = await load('duplicate-work.mjs');
    expect(matchesTicket(id, text)).toBe(expected);
  });

  // The brief's second id shape: a bare issue number, matched only as `#<n>`
  // in a title or a `<type>/<n>-` branch token — never as a number loose in text.
  it.each([
    ['220', 'fix/220-my-work', true],
    ['220', 'closes #220', true],
    ['220', 'there were 220 of them', false],
    ['220', '2200', false],
  ])('matchesTicket(%j, %j) -> %p (bare issue number)', async (id, text, expected) => {
    const { matchesTicket } = await load('duplicate-work.mjs');
    expect(matchesTicket(id, text)).toBe(expected);
  });
});

describe('classify — precedence and the three source statuses', () => {
  // Independent oracle: these are pure-function calls against hand-built
  // `{ status, refs/items }` inputs — no acquisition, no CLI, no git/gh at
  // all — so the only thing under test is classify()'s own verdict logic.

  it('a match found from a READ source outranks an UNAVAILABLE other source', async () => {
    const { classify } = await load('duplicate-work.mjs');
    const result = classify({
      ticket: 'RP-1',
      ownBranch: 'feat/rp-9999-mine',
      branches: { status: 'unavailable', refs: [] },
      prs: {
        status: 'read',
        items: [{ headRefName: 'other/rp-1-x', title: 'x', url: 'https://example.invalid/pr/1' }],
      },
    });
    expect(result.verdict, JSON.stringify(result)).toBe('duplicate-work');
  });

  it('a NOT-APPLICABLE source contributes no matches and, alone, is still clean', async () => {
    const { classify } = await load('duplicate-work.mjs');
    const result = classify({
      ticket: 'RP-2',
      branches: { status: 'not-applicable', refs: [] },
      prs: { status: 'read', items: [] },
    });
    expect(result.verdict, JSON.stringify(result)).toBe('clean');
  });

  it('both sources not-applicable is still clean, never unverifiable', async () => {
    const { classify } = await load('duplicate-work.mjs');
    const result = classify({
      ticket: 'RP-3',
      branches: { status: 'not-applicable', refs: [] },
      prs: { status: 'not-applicable', items: [] },
    });
    expect(result.verdict, JSON.stringify(result)).toBe('clean');
  });

  it('an UNAVAILABLE source (unlike not-applicable) is unverifiable when nothing matched', async () => {
    const { classify } = await load('duplicate-work.mjs');
    const result = classify({
      ticket: 'RP-4',
      branches: { status: 'not-applicable', refs: [] },
      prs: { status: 'unavailable', items: [] },
    });
    expect(result.verdict, JSON.stringify(result)).toBe('unverifiable');
  });
});

describe('duplicate-work CLI — real git evidence, a stubbed gh', () => {
  let root: string;
  let origin: string;
  let checkout: string;
  const OWN_BRANCH = 'feat/rp-9002-my-work';

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'duplicate-work-'));
    origin = path.join(root, 'origin.git');
    checkout = path.join(root, 'checkout');
    await mkdir(origin);
    await git(['init', '--bare', '-b', 'master'], origin);
    await git(['clone', '-q', origin, checkout], root);
    await writeFile(path.join(checkout, 'README.md'), 'seed\n');
    await git(['add', '-A'], checkout);
    await git(['commit', '-q', '-m', 'seed'], checkout);
    await git(['push', '-q', '-u', 'origin', 'master'], checkout);
    // The shared checkout's own HEAD, pushed to origin — every later scenario
    // runs with this as `git rev-parse --abbrev-ref HEAD`, so it doubles as
    // the fixture for "own branch excluded" and (checked out detached,
    // below) "own branch NOT excluded" without needing a second checkout.
    await git(['checkout', '-q', '-b', OWN_BRANCH], checkout);
    await writeFile(path.join(checkout, 'a.txt'), 'a\n');
    await git(['add', '-A'], checkout);
    await git(['commit', '-q', '-m', 'own work'], checkout);
    await git(['push', '-q', '-u', 'origin', OWN_BRANCH], checkout);
  }, 30_000);

  it('exit 0, verdict clean — no other branch or PR carries the id, both sources read', async () => {
    const gh = await ghListing([]);
    try {
      const result = await runCli(checkout, ['--ticket', 'RP-9001'], hermeticEnv());
      expect(result.code, result.out).toBe(0);
      expect(result.out).toMatch(/clean/i);
    } finally {
      gh.restore();
    }
  });

  it('reports the shape { ticket, verdict, matches, sources } — a non-GitHub-looking origin still consults gh (round 3: no URL heuristic)', async () => {
    // This checkout's `origin` is a local bare-repo PATH, not a URL naming
    // `github.com` at all. An earlier design read that URL text alone as
    // proof the PR source could never apply; this suite now retires that
    // heuristic entirely — applicability is decided by what `gh` itself
    // answers, never by the origin's spelling (see "origin does not name
    // github.com but gh answers with a matching PR" below for the case where
    // that answer is a real match). Here `gh` answers normally with an empty
    // PR list, so the source is `read`, not `not-applicable`.
    const gh = await ghListing([]);
    try {
      const parsed = await runCliJson(checkout, 'RP-9012', hermeticEnv());
      expect(parsed.ticket).toBe('RP-9012');
      expect(parsed.verdict).toBe('clean');
      expect(parsed.matches).toEqual([]);
      expect(parsed.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'branch', status: 'read' }),
          expect.objectContaining({ name: 'pr', status: 'read' }),
        ]),
      );
    } finally {
      gh.restore();
    }
  });

  it('exit 2, verdict duplicate-work — another branch on origin carries the id', async () => {
    await pushOtherBranch(root, origin, 'feat/rp-9003-another-session');
    const gh = await ghListing([]);
    try {
      const parsed = await runCliJson(checkout, 'RP-9003', hermeticEnv());
      expect(parsed.verdict).toBe('duplicate-work');
      const match = parsed.matches.find((m) => m.source === 'branch');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.ref).toMatch(/rp-9003-another-session/i);
      expect(typeof match!.field).toBe('string');
      expect(match!.field.length).toBeGreaterThan(0);

      const text = await runCli(checkout, ['--ticket', 'RP-9003'], hermeticEnv());
      expect(text.code).toBe(2);
      expect(text.out).toMatch(/re-read/i);
      expect(text.out).toMatch(/take over/i);
      expect(text.out).toMatch(/tracker/i);
      expect(text.out).toMatch(/never start a second/i);
      // Text output quotes a ref via JSON.stringify, not a bare/backticked
      // interpolation — the independent oracle is JSON.stringify itself,
      // computed here by the test, never by the script under test.
      expect(text.out).toContain(JSON.stringify(match!.ref));
    } finally {
      gh.restore();
    }
  });

  it('exit 0, verdict clean — no origin remote at all makes BOTH sources not-applicable', async () => {
    // Deliberate contract change: round 1 shipped "no origin -> exit 3", which
    // code-reviewer's r1 HOLD (checklist item 4) showed makes the default
    // PLAN.md rig — the common case, no `origin` remote at all — unable to
    // ever claim anything, since the check always reports unverifiable. A rig
    // with no `origin` has nothing to compare against for either source
    // (nothing is shared, so no other controller can have pushed a branch or
    // opened a PR against it), so this suite's own expectation was changed:
    // no origin is `clean`, with both sources `not-applicable`. `git remote
    // get-url origin` here answers exit 2 ("No such remote") — the ONLY git
    // failure that means "no origin"; every other git failure is a different,
    // `unavailable` case (see "a non-repo cwd" below).
    const noRemote = await mkdtemp(path.join(root, 'no-origin-'));
    await git(['init', '-q', '-b', 'master'], noRemote);
    await writeFile(path.join(noRemote, 'x.txt'), 'x\n');
    await git(['add', '-A'], noRemote);
    await git(['commit', '-q', '-m', 'seed'], noRemote);
    // `gh` is stubbed to fail loudly — it must never even be asked when there
    // is no origin to be a GitHub remote of.
    const gh = await ghFailing();
    try {
      const parsed = await runCliJson(noRemote, 'RP-9010', hermeticEnv());
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('clean');
      expect(parsed.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'branch', status: 'not-applicable' }),
          expect.objectContaining({ name: 'pr', status: 'not-applicable' }),
        ]),
      );
      const text = await runCli(noRemote, ['--ticket', 'RP-9010'], hermeticEnv());
      expect(text.code, text.out).toBe(0);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — a non-repo cwd fails with git\'s fatal exit 128, never folded into "no origin"', async () => {
    // Measured directly (gh 2.45, git, this test's own environment):
    // `git remote get-url origin` outside any repository — or against a
    // corrupt config — answers "fatal: not a git repository ..." at exit
    // 128, a different failure from "No such remote 'origin'" at exit 2.
    // Only the exit-2 case means "no origin"; every OTHER git failure,
    // including this one, must report the branch source `unavailable`,
    // never quietly become the same clean "no origin" path the previous
    // test pins.
    const nonRepo = await mkdtemp(path.join(tmpdir(), 'duplicate-work-non-repo-'));
    const gh = await ghFailing();
    try {
      const parsed = await runCliJson(nonRepo, 'RP-9035', hermeticEnv());
      const branchSource = parsed.sources.find((s) => s.name === 'branch');
      expect(branchSource, JSON.stringify(parsed)).toBeDefined();
      expect(branchSource!.status).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');

      const text = await runCli(nonRepo, ['--ticket', 'RP-9035'], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — a git failure that is neither "no origin" (exit 2) nor "not a git repository" must not crash the CLI before any verdict is printed (RP-619 regression: commonDirOf is called unguarded, outside any try, at CLI top level)', async () => {
    // `commonDirOf`'s own catch treats only TWO git failures as permissive:
    // ENOENT (git missing) and stderr matching /not a git repository|not a
    // work tree/i — every other git failure is a rethrow. That call,
    // `commonDirOf(cwd)`, sits as a bare argument to `readHandedBackReceipt`
    // at CLI top level, outside any try/catch, so the throw is never caught:
    // the process crashes with an uncaught exception instead of reporting
    // the `unverifiable` verdict every OTHER unreadable-git-source case in
    // this file reports (see the non-repo-cwd test just above). The stub's
    // exit code is deliberately 1, not `NO_ORIGIN_EXIT_CODE` (2), so this is
    // never read as "no origin" (which would make the expected verdict
    // `clean`, not `unverifiable`), and its stderr is deliberately unrelated
    // to both of `commonDirOf`'s permissive messages — the exact gap this
    // test pins. `git` itself is stubbed, so no further real git call is
    // made against the shared `checkout` fixture after this point.
    const git = await stubCommand(
      'git',
      "process.stderr.write('fatal: unable to read current working directory: No such file or directory (simulated, unrelated to no-origin/not-a-git-repository)\\n'); return { exitCode: 1 };",
    );
    const gh = await ghListing([]);
    try {
      const result = await runCli(checkout, ['--ticket', 'RP-9036', '--json'], hermeticEnv());
      expect(result.code, result.out).toBe(3);
      const parsed = JSON.parse(result.stdout.trim()) as DuplicateWorkResult;
      expect(parsed.verdict, result.out).toBe('unverifiable');
    } finally {
      gh.restore();
      git.restore();
    }
  });

  it('exit 0, verdict clean — gh answers "not a known GitHub host", so the PR source is not-applicable (decided by gh, not URL text)', async () => {
    // The rule this pins: a `gh` failure whose stderr contains "none of the
    // git remotes configured for this repository point to a known GitHub
    // host" (or "no git remotes found") means the PR source is
    // `not-applicable` — gh's own answer, never a `/github\.com/` read of
    // the origin URL. This checkout's origin is a plain local path, exactly
    // the shape `gh` itself would refuse this way.
    const gh = await ghSayingFailure(
      'none of the git remotes configured for this repository point to a known GitHub host',
    );
    try {
      const parsed = await runCliJson(checkout, 'RP-9031', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('not-applicable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('clean');

      const text = await runCli(checkout, ['--ticket', 'RP-9031'], hermeticEnv());
      expect(text.code, text.out).toBe(0);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — a gh child that is killed by its own bound AFTER writing gh\'s exact "not a known GitHub host" line is never read as that genuine answer (a node-reported timeout, not gh\'s own refusal)', async () => {
    // Contrast with the test directly above: there, `gh` itself chose to
    // exit with this exact stderr line, and that is a real "not applicable"
    // answer. Here the SAME line reaches stderr only because this fixture
    // wrote it before hanging — `gh` never got to decide anything, and node's
    // own `timeout` is what ends the child (`error.code === 'ETIMEDOUT'`).
    // Reading the stderr text alone, with no check of that code, cannot tell
    // the two apart — which is exactly the bug this test pins: it must report
    // `unavailable`/`unverifiable`/exit 3, never the `not-applicable`/`clean`/
    // exit 0 the genuine-answer test above gets for the identical text.
    const gh = await ghNotAGitHubRemoteThenHang();
    try {
      const parsed = await runCliJson(
        checkout,
        'RP-9037',
        hermeticEnv({ RIG_GH_CHILD_TIMEOUT_MS: GH_CHILD_TIMEOUT_OVERRIDE_MS }),
      );
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status, JSON.stringify(parsed)).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');

      const text = await runCli(
        checkout,
        ['--ticket', 'RP-9037'],
        hermeticEnv({ RIG_GH_CHILD_TIMEOUT_MS: GH_CHILD_TIMEOUT_OVERRIDE_MS }),
      );
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — any OTHER gh failure means the PR source is unavailable, never not-applicable', async () => {
    // A `gh` failure whose message is NOT one of the two known-host/
    // no-remotes shapes above must fall to `unavailable`, never be misread
    // as "not a GitHub remote".
    const gh = await ghSayingFailure('error connecting to api.github.com: authentication required');
    try {
      const parsed = await runCliJson(checkout, 'RP-9032', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');

      const text = await runCli(checkout, ['--ticket', 'RP-9032'], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — gh missing from PATH entirely (a spawn error, not a message) still reports pr unavailable', async () => {
    // `gh` missing (spawn ENOENT) must fail closed as `unavailable` too —
    // there is no stderr message to read at all here, which is exactly the
    // case a naive "default to not-applicable unless the known-host message
    // matches" implementation would get wrong.
    // The origin names a scheme (`bogus://`) the test never actually
    // contacts — git refuses it locally, without the network, same trick as
    // the "GitHub-looking origin" fixture below.
    const noGhRoot = await mkdtemp(path.join(tmpdir(), 'duplicate-work-no-gh-'));
    await git(['init', '-q', '-b', 'master'], noGhRoot);
    await git(['remote', 'add', 'origin', 'bogus://example.invalid/acme/widgets.git'], noGhRoot);
    // Turns off git's similar-command scan for the unknown `remote-bogus` helper.
    await git(['config', '--local', 'help.autocorrect', 'never'], noGhRoot);
    const bin = await gitOnlyPath(noGhRoot);
    const env = hermeticEnv({ PATH: bin });

    const parsed = await runCliJson(noGhRoot, 'RP-9033', env);
    const prSource = parsed.sources.find((s) => s.name === 'pr');
    expect(prSource, JSON.stringify(parsed)).toBeDefined();
    expect(prSource!.status).toBe('unavailable');
    expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');

    const text = await runCli(noGhRoot, ['--ticket', 'RP-9033'], env);
    expect(text.code, text.out).toBe(3);
  });

  it("exit 2, verdict duplicate-work — origin does not name github.com but gh answers with a matching PR (gh's call, not the URL's spelling)", async () => {
    // The alias/GHE case security-scanner's r2 HOLD named: this checkout's
    // origin is a local path with no `github.com` in it anywhere, yet a real
    // matching PR from `gh` must still be reported — applicability is gh's
    // answer, never the origin URL's text.
    const gh = await ghListing([
      {
        number: 42,
        title: 'fix: something (RP-9034)',
        headRefName: 'fix/elsewhere',
        url: 'https://example.invalid/acme/widgets/pull/42',
        isCrossRepository: false,
      },
    ]);
    try {
      const parsed = await runCliJson(checkout, 'RP-9034', hermeticEnv());
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('duplicate-work');
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource?.status, JSON.stringify(parsed)).toBe('read');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeDefined();

      const text = await runCli(checkout, ['--ticket', 'RP-9034'], hermeticEnv());
      expect(text.code, text.out).toBe(2);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — branch source hits the ref cap and fails closed, never a silent slice', async () => {
    // A separate bare origin, over MAX_REFS (5000) real refs, written
    // directly into `packed-refs` — offline and fast (generating 5,001 refs
    // directly into a bare repo's packed-refs file is acceptable, so long as
    // it stays fast).
    // The old (round-1) behaviour sliced silently to the first 5,000 and
    // still reported `read` — security-scanner's r1 HOLD reproduced this as
    // "5,002 heads -> clean exit 0" with the duplicate past the cap. The fix
    // must report `unavailable` instead, never a truncated `read`.
    const capRoot = await mkdtemp(path.join(tmpdir(), 'duplicate-work-cap-'));
    const capOrigin = path.join(capRoot, 'origin.git');
    const capClient = path.join(capRoot, 'client');
    await mkdir(capOrigin);
    await git(['init', '--bare', '-b', 'master'], capOrigin);
    const seed = await mkdtemp(path.join(capRoot, 'seed-'));
    await git(['init', '-q', '-b', 'master'], seed);
    await writeFile(path.join(seed, 'x.txt'), 'x\n');
    await git(['add', '-A'], seed);
    await git(['commit', '-q', '-m', 'seed'], seed);
    await git(['push', '-q', capOrigin, 'master'], seed);
    const sha = await git(['rev-parse', 'master'], seed);
    await writeManyRefs(capOrigin, sha, 5001, 'cap-');

    await mkdir(capClient);
    await git(['init', '-q', '-b', 'master'], capClient);
    await git(['remote', 'add', 'origin', capOrigin], capClient);

    const gh = await ghListing([]);
    try {
      const parsed = await runCliJson(capClient, 'RP-9011', hermeticEnv());
      const branchSource = parsed.sources.find((s) => s.name === 'branch');
      expect(branchSource, JSON.stringify(parsed)).toBeDefined();
      expect(branchSource!.status).toBe('unavailable');
      expect(parsed.verdict).toBe('unverifiable');

      const text = await runCli(capClient, ['--ticket', 'RP-9011'], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  }, 30_000);

  it("detached HEAD — own-work exclusion misses, so the checkout's own branch is (mis)reported as a duplicate (pinned current behaviour)", async () => {
    // `git rev-parse --abbrev-ref HEAD` answers the literal string "HEAD" in
    // a detached checkout, which equals no real branch name, so the exact-
    // string exclusion the script documents as a design limit does not
    // recognise this checkout's own pushed branch (OWN_BRANCH) as its own —
    // pinned here as current, documented behaviour, not a bug this suite
    // treats as fixable.
    const detachedDir = await mkdtemp(path.join(root, 'detached-'));
    await git(['clone', '-q', origin, detachedDir], root);
    await git(['checkout', '-q', `origin/${OWN_BRANCH}`], detachedDir);
    const gh = await ghListing([]);
    try {
      const parsed = await runCliJson(detachedDir, 'RP-9002', hermeticEnv());
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('duplicate-work');
      const match = parsed.matches.find((m) => m.source === 'branch');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.ref).toBe(OWN_BRANCH);
    } finally {
      gh.restore();
    }
  }, 20_000);

  // 🔴 Exit code 1 alone is not evidence of the intended usage refusal: with
  // the script absent, node's own MODULE_NOT_FOUND also exits 1, and a test
  // that stopped at the exit code would "pass" against nothing. The two
  // assertions below rule that out: the output must mention the offending
  // flag/usage, and must NOT be a node stack trace.
  it('exit 1 — no --ticket given', async () => {
    const gh = await ghListing([]);
    try {
      const result = await runCli(checkout, [], hermeticEnv());
      expect(result.code, result.out).toBe(1);
      expect(result.out).not.toMatch(/MODULE_NOT_FOUND|Cannot find module|node:internal/);
      expect(result.out).toMatch(/--ticket|usage/i);
    } finally {
      gh.restore();
    }
  });

  it('exit 1 — an invalid --ticket value that is not a ticket-id or bare issue number shape', async () => {
    const gh = await ghListing([]);
    try {
      const result = await runCli(checkout, ['--ticket', 'not an id!!'], hermeticEnv());
      expect(result.code, result.out).toBe(1);
      expect(result.out).not.toMatch(/MODULE_NOT_FOUND|Cannot find module|node:internal/);
      expect(result.out).toMatch(/--ticket|usage/i);
    } finally {
      gh.restore();
    }
  });

  it('writes one duplicate-work event to events.jsonl when RIG_RUN_DIR is declared (clean path)', async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), 'duplicate-work-run-'));
    const gh = await ghListing([]);
    try {
      const result = await runCli(
        checkout,
        ['--ticket', 'RP-9013'],
        hermeticEnv({ RIG_RUN_DIR: runDir }),
      );
      expect(result.code, result.out).toBe(0);
      const journal = (await load('run-journal.mjs')) as {
        readRun: (input: { runDir: string }) => { events: Array<{ kind: string; data: unknown }> };
      };
      const { events } = journal.readRun({ runDir });
      const own = events.filter((e) => e.kind === 'duplicate-work');
      expect(own, JSON.stringify(events)).toHaveLength(1);
      expect((own[0]!.data as { ticket?: string }).ticket).toBe('RP-9013');
    } finally {
      gh.restore();
    }
  });

  it('writes nothing when RIG_RUN_DIR is undeclared', async () => {
    const gh = await ghListing([]);
    try {
      const result = await runCli(checkout, ['--ticket', 'RP-9014'], hermeticEnv());
      expect(result.code, result.out).toBe(0);
      // No default run-directory convention may be invented under the cwd —
      // silent, like every other optional trace in this rig.
      expect(existsSync(path.join(checkout, '.claude', 'runs'))).toBe(false);
    } finally {
      gh.restore();
    }
  });

  it('writes the duplicate-work event on the DUPLICATE path too, not only when clean', async () => {
    // Round 1's only journal test ran the clean path; this suite also needs
    // the duplicate path exercised explicitly, so a journal write that only
    // fires before the verdict is known cannot silently drop the
    // interesting case.
    const runDir = await mkdtemp(path.join(tmpdir(), 'duplicate-work-run-dup-'));
    const gh = await ghListing([]);
    try {
      const result = await runCli(
        checkout,
        ['--ticket', 'RP-9003'],
        hermeticEnv({ RIG_RUN_DIR: runDir }),
      );
      expect(result.code, result.out).toBe(2);
      const journal = (await load('run-journal.mjs')) as {
        readRun: (input: { runDir: string }) => { events: Array<{ kind: string; data: unknown }> };
      };
      const { events } = journal.readRun({ runDir });
      const own = events.filter((e) => e.kind === 'duplicate-work');
      expect(own, JSON.stringify(events)).toHaveLength(1);
      const data = own[0]!.data as { ticket?: string; verdict?: string };
      expect(data.ticket).toBe('RP-9003');
      expect(data.verdict).toBe('duplicate-work');
    } finally {
      gh.restore();
    }
  });

  it("a journal write failure still prints the verdict, and the exit code is the verdict's — never the usage-refusal 1", async () => {
    // The rule this pins: exit 1 never hides a verdict. Print the verdict
    // (text or JSON) BEFORE journalling; a journal write failure is a stderr
    // warning and the exit code stays the verdict's. Round 1's script wrote
    // the stderr warning and called `process.exit(1)` on any non-trace-
    // exhausted journal error, WITHOUT ever printing the verdict — so a
    // caller reading exit 1 could not tell "usage refusal" from "there may or
    // may not be a duplicate, we just don't know".
    //
    // A `RIG_RUN_DIR` that names an existing FILE, not a directory, is a
    // real, non-trace-exhausted refusal from `run-journal.mjs`'s own
    // `recordEvent` (`failure: 'run-dir-missing'`, `isTraceExhausted() ===
    // false`) — an independent oracle, not a stub of the failure this test
    // needs. (A run directory that has already ended was tried first, but
    // `isTraceExhausted` answers `true` for that one, which takes the OTHER,
    // already-correct branch — it does not exercise this bug at all.)
    const runRoot = await mkdtemp(path.join(tmpdir(), 'duplicate-work-run-notadir-'));
    const runDir = path.join(runRoot, 'not-a-directory');
    await writeFile(runDir, 'x\n');

    const gh = await ghListing([]);
    try {
      // RP-9003 already carries a real duplicate branch (pushed above), so
      // the exit code under test is 2 — the verdict's own code — never the
      // usage-refusal 1, and never the accidental-default 0.
      const result = await runCli(
        checkout,
        ['--ticket', 'RP-9003'],
        hermeticEnv({ RIG_RUN_DIR: runDir }),
      );
      expect(result.code, result.out).toBe(2);
      expect(result.out).toMatch(/duplicate-work/i);
    } finally {
      gh.restore();
    }
  });

  // RP-607: the cap must bound the WORK this check does per ticket, not the
  // old 100-row page size.
  it('exit 0, verdict clean — 101 open PRs, none naming the ticket, is clean (RP-607: a repository just over the old 100 cap is not unverifiable)', async () => {
    // The item's own stub probe: a repository with over 100 open PRs, none
    // of them touching this ticket, must stay clean. 1.7.2 (RP-524's second
    // page) instead reported `pr` `unavailable` the moment more than 100
    // were listed, turning every busy repository's `clean` tickets into
    // `unverifiable` ones.
    const prs = Array.from({ length: 101 }, (_, i) => ({
      number: i,
      title: `chore: unrelated pr ${i}`,
      headRefName: `chore/unrelated-${i}`,
      url: `https://example.invalid/acme/widgets/pull/${i}`,
      isCrossRepository: false,
    }));
    const callsPath = path.join(await mkdtemp(path.join(tmpdir(), 'rp607-cap-')), 'calls.txt');
    await writeFile(callsPath, '');
    const gh = await ghListingWithPages(prs, callsPath);
    try {
      const parsed = await runCliJson(checkout, 'RP-9050', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('read');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('clean');
      // Proves the 101st row was actually read, not that the fixture only
      // ever offered 100 and page 2 went unconsulted.
      expect(await requestedPages(callsPath)).toContain('2');

      const text = await runCli(checkout, ['--ticket', 'RP-9050'], hermeticEnv());
      expect(text.code, text.out).toBe(0);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — a malformed row on the second page fails closed', async () => {
    // Fail-closed must remain for an answer that cannot be validated: a
    // valid first page followed by a second page whose rows are a real JSON
    // array, but with one row carrying a non-string `title`, must still
    // report `pr` unavailable — never silently drop just that row and call
    // the rest `read`.
    const prs = Array.from({ length: 100 }, (_, i) => ({
      number: i,
      title: `chore: unrelated pr ${i}`,
      headRefName: `chore/unrelated-${i}`,
      url: `https://example.invalid/acme/widgets/pull/${i}`,
      isCrossRepository: false,
    }));
    const callsPath = path.join(await mkdtemp(path.join(tmpdir(), 'rp607-malrow-')), 'calls.txt');
    await writeFile(callsPath, '');
    const gh = await ghListingThenMalformedRow(prs, callsPath);
    try {
      const parsed = await runCliJson(checkout, 'RP-9051', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      // Proves page 2 was actually reached, not that the test passed
      // because the script stopped at page 1.
      expect(await requestedPages(callsPath)).toContain('2');

      const text = await runCli(checkout, ['--ticket', 'RP-9051'], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — a later page failing as not-a-GitHub-remote after page 1 was read is unverifiable, never not-applicable', async () => {
    // security-scanner's blocker on RP-607: a page >= 2 failing with gh's own
    // "not a known GitHub host" stderr must not be read the same way a
    // page-1 failure is (`not-applicable` — see the counterpart test above,
    // "gh answers 'not a known GitHub host'") — that silently drops whatever
    // was already read on earlier pages (here, the real match planted on
    // page 1) and reports a false `clean`, exit 0. Page 1 and page 2 are both
    // full, real pages; page 3 fails with gh's not-a-GitHub-host wording.
    const prs = [
      {
        number: 1,
        title: 'fix: the real duplicate (RP-9060)',
        headRefName: 'fix/rp-9060-elsewhere',
        url: 'https://example.invalid/acme/widgets/pull/1',
        isCrossRepository: false,
      },
      ...Array.from({ length: 199 }, (_, i) => ({
        number: i + 2,
        title: `chore: unrelated pr ${i}`,
        headRefName: `chore/unrelated-${i}`,
        url: `https://example.invalid/acme/widgets/pull/${i + 2}`,
        isCrossRepository: false,
      })),
    ];
    const callsPath = path.join(
      await mkdtemp(path.join(tmpdir(), 'rp607-laterpage-notahost-')),
      'calls.txt',
    );
    await writeFile(callsPath, '');
    const gh = await ghListingThenNotAGitHubRemote(prs, callsPath, 3);
    try {
      const parsed = await runCliJson(checkout, 'RP-9060', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).not.toBe('not-applicable');
      expect(prSource!.status).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      // Proves page 3 (the failing one) was actually requested, not that
      // the test passed because reading stopped at page 1 or 2.
      expect(await requestedPages(callsPath)).toContain('3');

      const text = await runCli(checkout, ['--ticket', 'RP-9060'], hermeticEnv());
      // Control: a page-1 failure of the same message is exit 0 (see the
      // "gh answers 'not a known GitHub host'" test above) — this must NOT
      // be that, and must not silently drop the page-1 match either.
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  });

  // Mirrors the script's own MAX_PRS = 1000 — deliberately a second copy
  // rather than an import, per the independent-oracle rule.
  const PR_BOUND = 1000;

  const unrelatedPrs = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_, i) => ({
      number: i,
      title: `chore: unrelated pr ${i}`,
      headRefName: `chore/unrelated-${i}`,
      url: `https://example.invalid/acme/widgets/pull/${i}`,
      isCrossRepository: false,
    }));

  it(`exit 2, verdict duplicate-work — a matching PR is found past the old 100-row/2-page cap, in a repository of exactly ${PR_BOUND} open PRs (the match is the LAST row)`, async () => {
    // The fix must not just stop reading at the old 2-page boundary, and
    // must not silently slice a wide repository down to its first pages
    // either: a real match sitting in the LAST row of a repository at
    // exactly the new bound must still be found.
    const prs = [
      ...unrelatedPrs(PR_BOUND - 1),
      {
        number: 999,
        title: 'fix: the real duplicate (RP-9052)',
        headRefName: 'fix/rp-9052-elsewhere',
        url: 'https://example.invalid/acme/widgets/pull/999',
        isCrossRepository: false,
      },
    ];
    expect(prs).toHaveLength(PR_BOUND);
    const callsPath = path.join(await mkdtemp(path.join(tmpdir(), 'rp607-wide-')), 'calls.txt');
    await writeFile(callsPath, '');
    const gh = await ghListingWithPages(prs, callsPath);
    try {
      const parsed = await runCliJson(checkout, 'RP-9052', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('read');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('duplicate-work');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.ref).toBe('fix/rp-9052-elsewhere');

      const text = await runCli(checkout, ['--ticket', 'RP-9052'], hermeticEnv());
      expect(text.code, text.out).toBe(2);
    } finally {
      gh.restore();
    }
  }, 30_000);

  it(`exit 3, verdict unverifiable — more open PRs than the ${PR_BOUND} bound fails closed, never a silent read of the first ${PR_BOUND}`, async () => {
    // Carries forward the property the old 101-cap test pinned (never a
    // silent read of a truncated list), at the NEW bound: whatever this
    // check's total-PR bound is, one more than it must still report `pr`
    // unavailable — never page on unboundedly, and never quietly stop at
    // the bound and report `read` as if that were the whole repository.
    const prs = unrelatedPrs(PR_BOUND + 1);
    const callsPath = path.join(
      await mkdtemp(path.join(tmpdir(), 'rp607-overbound-')),
      'calls.txt',
    );
    await writeFile(callsPath, '');
    const gh = await ghListingWithPages(prs, callsPath);
    try {
      const parsed = await runCliJson(checkout, 'RP-9053', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      // Proves the page holding row PR_BOUND+1 was actually requested, not
      // that the test passed because reading stopped at page 1.
      expect(await requestedPages(callsPath)).toContain(
        String(Math.ceil((PR_BOUND + 1) / REST_PAGE_SIZE)),
      );

      const text = await runCli(checkout, ['--ticket', 'RP-9053'], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  }, 30_000);

  it('exit 3, verdict unverifiable — the page bound is reached without a short page, so the end of the list is unconfirmed', async () => {
    // Controller design decision: a short page only confirms the end of the
    // list from page 2 on (page 1's own length never does — see
    // `ghListingEmptyFirstPage`'s header). So an empty page 1 followed by
    // ${PR_BOUND / REST_PAGE_SIZE} full 100-row pages (2..11), none naming
    // the ticket, exhausts the page bound WITHOUT the loop ever seeing a
    // short page — the end of the list is never confirmed, and that must
    // fail closed even though the total rows actually served (PR_BOUND)
    // does not exceed it.
    const prs = unrelatedPrs(PR_BOUND);
    const callsPath = path.join(
      await mkdtemp(path.join(tmpdir(), 'rp607-noshortpage-')),
      'calls.txt',
    );
    await writeFile(callsPath, '');
    const gh = await ghListingEmptyFirstPage(prs, callsPath);
    try {
      const parsed = await runCliJson(checkout, 'RP-9054', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('unavailable');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      // Proves the LAST page of the bound was actually requested, not that
      // the test passed because reading stopped early.
      expect(await requestedPages(callsPath)).toContain(
        String(Math.ceil(PR_BOUND / REST_PAGE_SIZE) + 1),
      );

      const text = await runCli(checkout, ['--ticket', 'RP-9054'], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gh.restore();
    }
  }, 30_000);

  it('exit 0, verdict clean — a PR closing between page calls can shift the matching row past the read boundary (declared offset-paging limit)', async () => {
    // Pins the declared limit (controller decision): offset paging is not
    // fixed in this PR, so this documents current behaviour at this head.
    const originalPrs = unrelatedPrs(150);
    originalPrs[4] = {
      number: 5,
      title: 'chore: unrelated pr 5 (closes mid-listing)',
      headRefName: 'chore/unrelated-5',
      url: 'https://example.invalid/acme/widgets/pull/5',
      isCrossRepository: false,
    };
    originalPrs[100] = {
      number: 9999,
      title: 'fix: the real duplicate (RP-9070)',
      headRefName: 'fix/rp-9070-elsewhere',
      url: 'https://example.invalid/acme/widgets/pull/9999',
      isCrossRepository: false,
    };
    const newPrs = originalPrs.filter((_, i) => i !== 4);
    const callsPath = path.join(await mkdtemp(path.join(tmpdir(), 'rp607-pagerace-')), 'calls.txt');
    await writeFile(callsPath, '');
    const gh = await stubCommand(
      'gh',
      [
        "if (args[0] !== 'api') return { exitCode: 1 };",
        "const endpoint = args.find((arg) => /repos\\/.+\\/pulls/.test(arg)) || '';",
        `require('node:fs').appendFileSync(${JSON.stringify(callsPath)}, endpoint + '\\n');`,
        "const url = new URL(endpoint, 'https://fixture.invalid');",
        "const page = Number(url.searchParams.get('page') || 1);",
        `const originalRows = ${JSON.stringify(originalPrs.map(restRow))};`,
        `const newRows = ${JSON.stringify(newPrs.map(restRow))};`,
        'const rows = page === 1 ? originalRows : newRows;',
        `return { stdout: JSON.stringify(rows.slice((page - 1) * ${REST_PAGE_SIZE}, page * ${REST_PAGE_SIZE})) + '\\n' };`,
      ].join('\n'),
    );
    try {
      const parsed = await runCliJson(checkout, 'RP-9070', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('read');
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('clean');
      expect(
        parsed.matches.find((m) => m.source === 'pr'),
        JSON.stringify(parsed),
      ).toBeUndefined();

      const text = await runCli(checkout, ['--ticket', 'RP-9070'], hermeticEnv());
      expect(text.code, text.out).toBe(0);
    } finally {
      gh.restore();
    }
  }, 30_000);
});

// RP-619 round 6: a receipted own branch whose origin head has moved is the
// real CLI shape `runner-resume-admission.test.ts` ›
// "keeps a moved receipted branch as duplicate-work when that branch is the
// current checkout" pins with a READABLE receipt (real git throughout: exit 2
// duplicate-work) — asserted again below, as this test's own control, before
// a narrow failure is introduced. This describe isolates that narrower case:
// a git wrapper that fails ONLY the `--git-common-dir` call `commonDirOf`
// makes, and passes every other git invocation through to the real binary —
// the existing "a git failure that is neither ... must not crash the CLI"
// regression test above stubs ALL git calls, so it can never isolate this
// one-call failure from "every source is unavailable" (and indeed stays
// `unverifiable` for that other, broader reason).
describe('duplicate-work CLI — only --git-common-dir fails, every other git call reaches the real binary (RP-619 R6)', () => {
  it('reports unverifiable, never clean, for a receipted own branch whose origin head moved past the receipt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'duplicate-work-narrow-commondir-'));
    const origin = path.join(root, 'origin.git');
    const checkout = path.join(root, 'checkout');
    const ticket = 'RP-9099';
    const ownBranch = `runner/${ticket}-owned`;

    await mkdir(origin);
    await git(['init', '--bare', '-b', 'master'], origin);
    await git(['clone', '-q', origin, checkout], root);
    await writeFile(path.join(checkout, 'README.md'), 'seed\n');
    await git(['add', '-A'], checkout);
    await git(['commit', '-q', '-m', 'seed'], checkout);
    await git(['push', '-q', '-u', 'origin', 'master'], checkout);

    await git(['checkout', '-q', '-b', ownBranch], checkout);
    await writeFile(path.join(checkout, 'receipt.txt'), 'receipt head\n');
    await git(['add', '-A'], checkout);
    await git(['commit', '-q', '-m', 'receipt head'], checkout);
    const receiptHead = await git(['rev-parse', 'HEAD'], checkout);
    await git(['push', '-q', '-u', 'origin', ownBranch], checkout);

    // Origin's head for ownBranch moves PAST the receipted head, same "stale
    // receipt" shape as the admitted-resume test cited above.
    await writeFile(path.join(checkout, 'moved.txt'), 'moved head\n');
    await git(['add', '-A'], checkout);
    await git(['commit', '-q', '-m', 'moved receipt branch'], checkout);
    await git(['push', '-q'], checkout);

    await mkdir(path.join(checkout, '.git', 'rig-runner', 'handed-back'), { recursive: true });
    await writeFile(
      path.join(checkout, '.git', 'rig-runner', 'handed-back', `${ticket}.json`),
      JSON.stringify({ branch: ownBranch, headSha: receiptHead }),
    );

    let gh: Awaited<ReturnType<typeof stubCommand>> | null = null;
    let gitWrapper: Awaited<ReturnType<typeof stubCommand>> | null = null;
    try {
      gh = await ghListing([]);
      // Control, with real git throughout and no narrow failure yet: the
      // fixture's stale receipt must itself be read as duplicate-work, the
      // same shape runner-resume-admission.test.ts's cited test pins. Without
      // this, a fixture mistake (e.g. the receipt not actually being stale)
      // could make the assertion below pass for the wrong reason.
      const control = await runCliJson(checkout, ticket, hermeticEnv());
      expect(control.verdict, JSON.stringify(control)).toBe('duplicate-work');

      // Captured BEFORE stubbing `git`, so the wrapper below can hand the
      // real binary a PATH that does not include the stub directory it is
      // about to prepend — otherwise its own delegated call would recurse
      // into itself.
      const originalPath = process.env.PATH ?? '';
      gitWrapper = await stubCommand(
        'git',
        [
          // `args` here is the argv AFTER the command name itself
          // (`stub-command.ts`'s own documented handler shape) —
          // `commonDirOf`'s call is the only one in this run whose args
          // include `--git-common-dir`.
          "if (args.includes('--git-common-dir')) {",
          "  process.stderr.write('fatal: simulated failure, only --git-common-dir (RP-619 R6 narrow probe)\\n');",
          '  return { exitCode: 128 };',
          '}',
          "const cp = require('node:child_process');",
          `const result = cp.spawnSync('git', args, { cwd: process.cwd(), env: { ...process.env, PATH: ${JSON.stringify(originalPath)} }, encoding: 'utf8' });`,
          'if (result.error) {',
          "  process.stderr.write(String(result.error) + '\\n');",
          '  return { exitCode: 1 };',
          '}',
          'if (result.stderr) process.stderr.write(result.stderr);',
          "return { stdout: result.stdout || '', exitCode: result.status ?? 0 };",
        ].join('\n'),
      );

      const parsed = await runCliJson(checkout, ticket, hermeticEnv());
      // The receipted branch's remote head moved, same as the control run
      // above — here only the receipt read itself fails, narrowly. That
      // narrow failure must not be read as `clean`.
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
      // Distinguishes this from "every git call fails": the branch source
      // itself must still be `read` — only the receipt lookup failed.
      const branchSource = parsed.sources.find((s) => s.name === 'branch');
      expect(branchSource, JSON.stringify(parsed)).toBeDefined();
      expect(branchSource!.status, JSON.stringify(parsed)).toBe('read');

      const text = await runCli(checkout, ['--ticket', ticket], hermeticEnv());
      expect(text.code, text.out).toBe(3);
    } finally {
      gitWrapper?.restore();
      gh?.restore();
    }
  }, 30_000);
});

describe('duplicate-work CLI — a GitHub-looking origin', () => {
  // Round 3 retires the URL-text heuristic — `gh` alone decides PR
  // applicability now (see the "round 3: no URL heuristic" tests above), so
  // this fixture's `bogus://github.com/...` origin is no longer what makes
  // the PR source reachable. It earns its keep on a narrower, still-useful
  // property instead: a `bogus://` scheme fails locally, without the network
  // ("git: 'remote-bogus' is not a git command"), so `git ls-remote --heads
  // origin` (the branch source) fails without it too. The fixture also sets
  // `help.autocorrect=never`, which turns off git's similar-command scan.
  // These tests only assert on the `pr` source and the overall verdict/exit
  // code, never on the `branch` source's status, for exactly that reason.
  let ghRoot: string;
  let ghCheckout: string;
  const GH_OWN_BRANCH = 'feat/rp-9020-github-fixture';

  beforeAll(async () => {
    ghRoot = await mkdtemp(path.join(tmpdir(), 'duplicate-work-gh-'));
    ghCheckout = path.join(ghRoot, 'checkout');
    await mkdir(ghCheckout);
    await git(['init', '-q', '-b', 'master'], ghCheckout);
    await writeFile(path.join(ghCheckout, 'README.md'), 'seed\n');
    await git(['add', '-A'], ghCheckout);
    await git(['commit', '-q', '-m', 'seed'], ghCheckout);
    await git(['checkout', '-q', '-b', GH_OWN_BRANCH], ghCheckout);
    await git(['remote', 'add', 'origin', 'bogus://github.com/acme/widgets.git'], ghCheckout);
    await git(['config', '--local', 'help.autocorrect', 'never'], ghCheckout);
  }, 20_000);

  // Windows-only evidence, not an assertion: the time of a bogus-origin
  // `ls-remote` with and without git's similar-command scan, interleaved,
  // the scan-off call first. The test's own limit bounds it.
  it('evidence only: bogus-origin ls-remote timing, scan on vs off', async (ctx) => {
    skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);
    const MEASURE_TIMEOUT_MS = 30_000;
    const scratch = await mkdtemp(path.join(tmpdir(), 'duplicate-work-gh-timing-'));
    await git(['init', '-q', '-b', 'master'], scratch);
    await git(['remote', 'add', 'origin', 'bogus://github.com/acme/widgets.git'], scratch);

    const timedLsRemote = (extraArgs: string[]): Promise<string> =>
      new Promise((resolve) => {
        const start = Date.now();
        execFile(
          'git',
          [...extraArgs, 'ls-remote', '--heads', 'origin'],
          { cwd: scratch, env: withoutGitLocation(), timeout: MEASURE_TIMEOUT_MS },
          (error) => {
            const timedOut = Boolean(error) && (error as { killed?: boolean }).killed;
            resolve(timedOut ? `>${MEASURE_TIMEOUT_MS}` : String(Date.now() - start));
          },
        );
      });

    const never = ['-c', 'help.autocorrect=never'];
    const neverMs: string[] = [];
    const defaultMs: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      neverMs.push(await timedLsRemote(never));
      defaultMs.push(await timedLsRemote([]));
    }
    await removeFixture(scratch);
    console.info(
      `bogus-origin ls-remote ms: default=[${defaultMs.join(',')}] never=[${neverMs.join(',')}]`,
    );
  }, 140_000);

  it("exit 0 — the checkout's own open PR (same repository) is excluded", async () => {
    const gh = await ghListing([
      {
        number: 1,
        title: 'chore: my own work',
        headRefName: GH_OWN_BRANCH,
        url: 'https://example.invalid/acme/widgets/pull/1',
        isCrossRepository: false,
      },
    ]);
    try {
      // Only the `pr` source and its matches are asserted on here — this
      // fixture's `branch` source is deliberately unreachable (see the
      // describe-block header), so the overall verdict/exit code is not a
      // property of the own-PR-exclusion logic this test exists to pin.
      const parsed = await runCliJson(ghCheckout, 'RP-9020', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource?.status, JSON.stringify(parsed)).toBe('read');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeUndefined();
    } finally {
      gh.restore();
    }
  });

  it('exit 2 — a FORK PR with the same head branch name is NOT excluded (cross-repository)', async () => {
    // Own-PR exclusion also requires the PR not be cross-repository, so a
    // fork PR with the same branch name is not hidden. `headRefName` alone
    // is not enough to prove "this is my PR" —
    // a fork can name its branch anything, including this checkout's own.
    const gh = await ghListing([
      {
        number: 2,
        title: 'chore: a fork working the same ticket',
        headRefName: GH_OWN_BRANCH,
        url: 'https://example.invalid/someone-else/widgets/pull/2',
        isCrossRepository: true,
      },
    ]);
    try {
      // Same reasoning as the previous test: assert on the `pr` source's own
      // match, not the overall verdict (this fixture's `branch` source is
      // deliberately unreachable — see the describe-block header).
      const parsed = await runCliJson(ghCheckout, 'RP-9020', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource?.status, JSON.stringify(parsed)).toBe('read');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.ref).toBe(GH_OWN_BRANCH);
    } finally {
      gh.restore();
    }
  });

  it('exit 2, source pr — an open PR from another branch carries the id in its title', async () => {
    const gh = await ghListing([
      {
        number: 7,
        title: 'fix: add a route (RP-9021)',
        headRefName: 'fix/some-other-branch',
        url: 'https://example.invalid/acme/widgets/pull/7',
        isCrossRepository: false,
      },
    ]);
    try {
      const parsed = await runCliJson(ghCheckout, 'RP-9021', hermeticEnv());
      expect(parsed.verdict).toBe('duplicate-work');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.field).toBe('title');
      expect(match!.url).toBe('https://example.invalid/acme/widgets/pull/7');
    } finally {
      gh.restore();
    }
  });

  it("exit 0 — gh's fuzzy search returns a PR whose title/head do not carry the exact token, filtered out client-side", async () => {
    const gh = await ghListing([
      {
        number: 8,
        title: 'chore: unrelated RP-90220 cleanup',
        headRefName: 'chore/rp-90220-cleanup',
        url: 'https://example.invalid/acme/widgets/pull/8',
        isCrossRepository: false,
      },
    ]);
    try {
      // Assert on the `pr` source and its matches only — see the
      // describe-block header on why the overall verdict is not asserted here.
      const parsed = await runCliJson(ghCheckout, 'RP-9022', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource?.status, JSON.stringify(parsed)).toBe('read');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeUndefined();
    } finally {
      gh.restore();
    }
  });

  it('exit 3, verdict unverifiable — gh is missing/failing on a GitHub origin, never reported as clean', async () => {
    const gh = await ghFailing();
    try {
      const parsed = await runCliJson(ghCheckout, 'RP-9023', hermeticEnv());
      expect(parsed.verdict).toBe('unverifiable');
      expect(parsed.verdict).not.toBe('clean');
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource, JSON.stringify(parsed)).toBeDefined();
      expect(prSource!.status).toBe('unavailable');

      const text = await runCli(ghCheckout, ['--ticket', 'RP-9023'], hermeticEnv());
      expect(text.code).toBe(3);
    } finally {
      gh.restore();
    }
  });

  it('exit 2 — exactly 100 open PRs is under the cap: pr source stays read, and a real match is still found', async () => {
    const prs = [
      ...Array.from({ length: 99 }, (_, i) => ({
        number: i,
        title: `chore: unrelated pr ${i}`,
        headRefName: `chore/unrelated-${i}`,
        url: `https://example.invalid/acme/widgets/pull/${i}`,
        isCrossRepository: false,
      })),
      {
        number: 999,
        title: 'fix: the real duplicate (RP-9025)',
        headRefName: 'fix/rp-9025-elsewhere',
        url: 'https://example.invalid/acme/widgets/pull/999',
        isCrossRepository: false,
      },
    ];
    expect(prs).toHaveLength(100);
    const callsPath = path.join(await mkdtemp(path.join(tmpdir(), 'rp524-terminal-')), 'calls.txt');
    await writeFile(callsPath, '');
    const gh = await ghListingWithPages(prs, callsPath);
    try {
      // Assert on the `pr` source and its matches only — see the
      // describe-block header on why the overall verdict is not asserted here.
      const parsed = await runCliJson(ghCheckout, 'RP-9025', hermeticEnv());
      const prSource = parsed.sources.find((s) => s.name === 'pr');
      expect(prSource?.status, JSON.stringify(parsed)).toBe('read');
      const match = parsed.matches.find((m) => m.source === 'pr');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.ref).toBe('fix/rp-9025-elsewhere');
      expect(await requestedPages(callsPath)).toEqual(['1', '2']);
    } finally {
      gh.restore();
    }
  });
});

// RP-300 part B — round 2. Round 1 tried a code-level fix (excluding a
// candidate branch that matched the current checkout's `@{upstream}`) and
// code-reviewer HOLD it: `git checkout -b <local> origin/<remote>` sets
// `@{u}` to WHATEVER remote branch is named, including a rival controller's
// own branch (autoSetupMerge) — so an upstream-based exclusion can hide a
// genuine duplicate just as easily as it recognises a real resumption, and a
// non-`origin` upstream strips to a name that can collide with a same-named
// branch that really is on `origin`. No mechanical "own" proof survives
// scrutiny here — another controller's branch can satisfy every one of them
// the same way this checkout's own resumed branch can. So the fix is
// procedural, not a new matching rule: `duplicate-work.mjs` itself is
// unchanged, and a resuming controller checks out the continuation note's
// `branch:` line BY ITS OWN NAME (`git checkout <branch>`, which creates a
// local branch of that same name tracking `origin/<branch>` — no `-b`, no
// rename) — the ALREADY-EXISTING exact-string exclusion then covers it, for
// both the `branch` source (`ref === ownBranch`) and the `pr` source
// (`isOwnPr`: `headRefName === ownBranch && !isCrossRepository`), with no
// script change at all. The two tests below characterise that existing,
// unchanged behaviour — they are expected to pass today, and stay green once
// the loop skill's resumption prose (pinned in the describe block below)
// tells a resuming
// session to check out that way.
describe("own-work exclusion, via the procedural fix: checking out the continuation note's branch BY ITS OWN NAME (RP-300 round 2)", () => {
  let root: string;
  let origin: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'duplicate-work-resume-'));
    origin = path.join(root, 'origin.git');
    await mkdir(origin);
    await git(['init', '--bare', '-b', 'master'], origin);
    const seed = await mkdtemp(path.join(root, 'seed-'));
    await git(['init', '-q', '-b', 'master'], seed);
    await writeFile(path.join(seed, 'README.md'), 'seed\n');
    await git(['add', '-A'], seed);
    await git(['commit', '-q', '-m', 'seed'], seed);
    await git(['push', '-q', origin, 'master'], seed);
  }, 30_000);

  it('exit 0, verdict clean — a resumed checkout on the SAME branch name (no -b, no rename) is excluded on both the branch AND the pr source', async () => {
    // Session 1's own prior work, pushed under its original name — and its
    // own open PR from that same branch, exactly what a resuming session
    // would find still open.
    await pushOtherBranch(root, origin, 'feat/rp-9040-original');

    // Session 2's resumption, the procedure the loop skill will prescribe:
    // a FRESH clone, then `git checkout <branch>` with NO `-b` and NO
    // rename — git's own DWIM checkout creates a local branch of the exact
    // same name, tracking `origin/feat/rp-9040-original`.
    const resumeDir = await mkdtemp(path.join(root, 'resume-'));
    await git(['clone', '-q', origin, resumeDir], root);
    await git(['checkout', '-q', 'feat/rp-9040-original'], resumeDir);

    const gh = await ghListing([
      {
        number: 55,
        title: 'fix: continue RP-9040',
        headRefName: 'feat/rp-9040-original',
        url: 'https://example.invalid/acme/widgets/pull/55',
        isCrossRepository: false,
      },
    ]);
    try {
      const parsed = await runCliJson(resumeDir, 'RP-9040', hermeticEnv());
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('clean');
      expect(parsed.matches, JSON.stringify(parsed)).toEqual([]);
      expect(parsed.sources, JSON.stringify(parsed)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'branch', status: 'read' }),
          expect.objectContaining({ name: 'pr', status: 'read' }),
        ]),
      );

      const text = await runCli(resumeDir, ['--ticket', 'RP-9040'], hermeticEnv());
      expect(text.code, text.out).toBe(0);
    } finally {
      gh.restore();
    }
  });

  it('exit 2, verdict duplicate-work — a checkout on a DIFFERENTLY NAMED branch that only TRACKS the original is still reported (the documented limit, unchanged)', async () => {
    await pushOtherBranch(root, origin, 'feat/rp-9041-original');

    // The procedure the previous test pins is NOT followed here — the
    // resuming checkout renames the branch locally instead of reusing the
    // original name. Own-work exclusion is exact-string by design (see the
    // module header's own Limits), so this stays a reported duplicate —
    // pinning that the round-1 code fix is genuinely gone, not silently
    // still excluding a rename.
    const resumeDir = await mkdtemp(path.join(root, 'resume-'));
    await git(['clone', '-q', origin, resumeDir], root);
    await git(['fetch', '-q', 'origin'], resumeDir);
    await git(
      ['checkout', '-q', '-b', 'feat/rp-9041-resumed', '--track', 'origin/feat/rp-9041-original'],
      resumeDir,
    );

    const gh = await ghListing([]);
    try {
      const parsed = await runCliJson(resumeDir, 'RP-9041', hermeticEnv());
      expect(parsed.verdict, JSON.stringify(parsed)).toBe('duplicate-work');
      const match = parsed.matches.find((m) => m.source === 'branch');
      expect(match, JSON.stringify(parsed)).toBeDefined();
      expect(match!.ref).toBe('feat/rp-9041-original');

      const text = await runCli(resumeDir, ['--ticket', 'RP-9041'], hermeticEnv());
      expect(text.code, text.out).toBe(2);
    } finally {
      gh.restore();
    }
  });
});

// RP-300 round 2 — the procedural half of the fix above: the loop skill's
// continuation-note section (§6a) currently only tells a session how to
// PUBLISH a note when it stops. Nothing there yet tells a RESUMING session
// how to pick the item back up so `duplicate-work.mjs` (unchanged, see the
// round-2 tests above) recognises the resumed branch as its own — the
// procedural fix pinned by this file's CLI-level characterisation is only
// real once the skill actually prescribes it.
describe('loop skill §6a — resuming from a continuation note checks out its branch BY ITS OWN NAME (RP-300 round 2)', () => {
  const continuationSection = async (): Promise<string> => {
    const content = await readFile(skillPath('loop'), 'utf8');
    const start = content.indexOf('## 6a. Continuation notes');
    const end = content.indexOf('## 7. The journal');
    expect(start, 'anchor "## 6a. Continuation notes" not found in loop/SKILL.md').toBeGreaterThan(
      -1,
    );
    expect(end, 'anchor "## 7. The journal" not found in loop/SKILL.md').toBeGreaterThan(start);
    return content.slice(start, end);
  };

  it("tells a resuming session to check out the note's branch BY ITS OWN NAME — no -b, no rename", async () => {
    const section = await continuationSection();
    expect(section).toMatch(/git checkout[^\n]*<?branch>?/i);
    expect(section).toMatch(/(?:by |under )?its own name|same name|no rename/i);
  });

  it('says WHY: so duplicate-work.mjs recognises the resumed branch as own work', async () => {
    const section = await continuationSection();
    expect(section).toMatch(/duplicate-work\.mjs/);
    expect(section).toMatch(/own work|own branch|own-work exclusion/i);
  });
});

describe('duplicate-work.mjs is wired into the workflow layer', () => {
  it('layers.json lists the script under the workflow array', async () => {
    const manifest = JSON.parse(
      await readFile(path.join(universalDir, 'layers.json'), 'utf8'),
    ) as Record<string, string[]>;
    expect(manifest['workflow']).toContain('.claude/scripts/duplicate-work.mjs');
  });

  it('the loop skill names duplicate-work.mjs before a claim', async () => {
    const content = await readFile(skillPath('loop'), 'utf8');
    expect(content).toMatch(/duplicate-work\.mjs/);
  });

  it('the pr-ship skill names duplicate-work.mjs as a HOLD blocker before the PR', async () => {
    const content = await readFile(skillPath('pr-ship'), 'utf8');
    expect(content).toMatch(/duplicate-work\.mjs/);
  });

  // The assertions below read only the "Opening" bullet of loop §9 (where
  // round 1 already placed the duplicate-work call) and the "Duplicate work"
  // step of pr-ship (same), not the whole file — `plan-md`, `adapter` and
  // `owner-directed` are common words elsewhere in both skills for unrelated
  // reasons, so a whole-file `.toMatch` would pass today by coincidence and
  // prove nothing about this mechanism's own wiring text.
  describe('loop §9 Opening — the applicability caveat and the any-exit-but-0 rule', () => {
    const openingSection = async (): Promise<string> => {
      const content = await readFile(skillPath('loop'), 'utf8');
      const start = content.indexOf('Before that claim, run');
      const end = content.indexOf('- **Closing:**');
      expect(start, 'anchor "Before that claim, run" not found in loop/SKILL.md').toBeGreaterThan(
        -1,
      );
      expect(end, 'anchor "- **Closing:**" not found in loop/SKILL.md').toBeGreaterThan(start);
      return content.slice(start, end);
    };

    it('says the check is not run under plan-md, whose item ids are list positions', async () => {
      const section = await openingSection();
      expect(section).toMatch(/plan-md/i);
      expect(section).toMatch(/list position/i);
      expect(section).toMatch(/not run/i);
    });

    it('says any exit other than 0 is not clean', async () => {
      const section = await openingSection();
      expect(section).toMatch(/any exit/i);
      expect(section).toMatch(/other than 0/i);
      expect(section).toMatch(/not clean/i);
    });

    it('names escalating through the adapter, and deleting the uncommitted SELECT baseline', async () => {
      const section = await openingSection();
      expect(section).toMatch(/adapter/i);
      expect(section).toMatch(/escalat/i);
      expect(section).toMatch(/uncommitted/i);
      expect(section).toMatch(/baseline/i);
    });
  });

  describe('pr-ship step 1 — anything but 0 is a HOLD, owner-directed branches skip it', () => {
    const step1Section = async (): Promise<string> => {
      const content = await readFile(skillPath('pr-ship'), 'utf8');
      const start = content.indexOf('Duplicate work, before anything else');
      const end = content.indexOf('**The diff first');
      expect(
        start,
        'anchor "Duplicate work, before anything else" not found in pr-ship/SKILL.md',
      ).toBeGreaterThan(-1);
      expect(end, 'anchor "**The diff first" not found in pr-ship/SKILL.md').toBeGreaterThan(start);
      return content.slice(start, end);
    };

    it('says anything but 0 is a HOLD', async () => {
      const section = await step1Section();
      expect(section).toMatch(/anything but 0/i);
      expect(section).toMatch(/HOLD/);
    });

    it('says an owner-directed branch (no ticket id) skips the check', async () => {
      const section = await step1Section();
      expect(section).toMatch(/owner-directed/i);
      expect(section).toMatch(/skip/i);
    });
  });
});

describe('no shipped file or test cites a gitignored per-run artifact', () => {
  // This ticket's own working notes — a brief, and one report per round —
  // are gitignored and specific to one run: a citation to one of them, in a
  // file that ships or in this suite itself, is a dead reference the moment
  // that run's directory is gone. The reason for a rule belongs inline, or a
  // pointer to a test name, never a pointer to an ephemeral run artifact.
  // The exact names are spelled, split, only in the array below — spelling
  // one whole out in this comment would make this describe-block's own
  // "this test file" target fail the very check it defines.
  const RUN_ARTIFACT_NAMES = ['brief' + '.md', 'round' + '2.md', 'round' + '3.md'];
  // A citation to a SPECIFIC run's own subdirectory (its id is a
  // date-plus-time stamp, e.g. `20260924-070359-rp-222`) — never the bare,
  // permanent `.claude/runs/` convention the loop skill documents (e.g.
  // `export RIG_RUN_DIR="$PWD/.claude/runs/$(date …)"`), which names the
  // feature itself, not one run's artifact.
  const RUN_DIR_CITATION = /\.claude\/runs\/\d{8}-\d{6}/;

  const targets: Array<[string, () => Promise<string>]> = [
    ['duplicate-work.mjs', () => readFile(scriptPath('duplicate-work.mjs'), 'utf8')],
    ['the loop skill', () => readFile(skillPath('loop'), 'utf8')],
    ['the pr-ship skill', () => readFile(skillPath('pr-ship'), 'utf8')],
    [
      'this test file, duplicate-work.test.ts',
      () => readFile(fileURLToPath(import.meta.url), 'utf8'),
    ],
  ];

  it.each(targets)('%s cites no gitignored run-note file by name', async (_label, read) => {
    const content = await read();
    for (const name of RUN_ARTIFACT_NAMES) {
      expect(content, `unexpected "${name}" reference`).not.toContain(name);
    }
  });

  it.each(targets)(
    '%s cites no specific run directory under .claude/runs/',
    async (_label, read) => {
      const content = await read();
      expect(content).not.toMatch(RUN_DIR_CITATION);
    },
  );
});
