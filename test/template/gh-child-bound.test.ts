// RP-531 part 1 — "Bound all gh child processes and test hang/timeout
// behavior." (part 2, the Stop-check diet, is out of scope here — RP-536.)
//
// `preflight.mjs` and `queue/github-issues.mjs` already bound their own `gh`
// child under a `GH_CHILD_TIMEOUT_MS` each (RP-255) — but each file declares
// its OWN copy of that constant, which is exactly the "two spellings of the
// same fact disagree eventually" shape `invariants.md` names. Three other
// spawn sites never bound their `gh` child at all:
// `duplicate-work.mjs`'s `openPrs`, `detect-missed-gate.mjs`'s `restJson`,
// and `reconcile-external-prs.mjs`'s `execGh`. A sixth site,
// `queue/spec-kit-import.mjs`'s `gh()`, hardcodes its own `timeout: 10_000`
// literal rather than reading the shared constant.
//
// This file pins the interface the fix is expected to introduce — a single
// shared module, `.claude/scripts/lib/gh.mjs`, exporting one
// `GH_CHILD_TIMEOUT_MS` (default 10_000, overridable for tests only through
// `RIG_GH_CHILD_TIMEOUT_MS`) — and proves every real spawn site is bounded by
// it, by running each affected script as a real child process against a
// `gh` stub that hangs, and insisting the script exits ON ITS OWN within a
// short bound rather than being killed by this test's own outer safety net.
//
// Independent oracle (`invariants.md`): each hang test's expected outcome
// (exit code, which source is reported, the stderr wording) is copied from
// this repository's OWN existing passing fixture for "gh is unreachable" on
// the same script — never computed by calling the script's own matcher.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { stubCommand, type StubHandle } from '../helpers/stub-command.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const scriptPath = (...parts: string[]) => path.join(scriptsDir, ...parts);
const ghLibPath = scriptPath('lib', 'gh.mjs');

// Three scales, kept well apart: the override every hang test asks the
// (not-yet-existing) shared module to honour; the outer safety net this
// test's own `execFile` applies so a still-unbounded script cannot hang the
// suite; and how long the stubbed `gh` actually blocks for. In the GREEN
// state the script's own bound fires at OVERRIDE_MS, long before
// OUTER_DEADLINE_MS; in the current RED state nothing fires before
// OUTER_DEADLINE_MS, which is exactly the failure these tests pin.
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

const hermeticEnv = (markerPath: string): NodeJS.ProcessEnv => {
  // `stubCommand` has already mutated this process's own PATH (and
  // NODE_OPTIONS on win32) to include the stub — copying `process.env` here
  // picks that up without this file needing to know which platform's trick
  // was used.
  const env: NodeJS.ProcessEnv = { ...process.env, RIG_GH_CHILD_TIMEOUT_MS: OVERRIDE_MS };
  delete env.RIG_RUN_DIR;
  // A reader of this file, not of `gh`'s own answer: proves the stub was
  // actually reached, independent of stdout/stderr (which the duplicate-work
  // fixture below must keep clean — it reads applicability from `gh`'s
  // stderr).
  env.RP531_MARKER = markerPath;
  return env;
};

/**
 * A `gh` stub that proves it was reached (a marker file, never stdout or
 * stderr — `duplicate-work.mjs` decides "not a GitHub remote" from `gh`'s
 * OWN stderr wording, so a hang fixture that wrote there could flip that
 * script's verdict instead of exercising the timeout at all), then blocks
 * synchronously for a bounded but long time. Bounded, not infinite: the
 * outer `execFile` timeout below kills the SCRIPT under test, not this
 * grandchild, so an unbounded sleep here would leak a process past the test
 * that started it.
 */
const HANG_HANDLER = `
  require('node:fs').writeFileSync(process.env.RP531_MARKER, 'reached\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${STUB_HANG_MS});
  return {};
`;

const git = (args: string[], cwd: string): Promise<BoundedRun> =>
  runBounded('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
    cwd,
    env: { ...process.env },
  });

let stubs: StubHandle[] = [];
afterEach(() => {
  for (const stub of stubs.reverse()) stub.restore();
  stubs = [];
});

describe('RP-531: every gh child process is bounded, not just preflight.mjs and github-issues.mjs', () => {
  it("duplicate-work.mjs: a hung gh fails the pr source closed as `unavailable` (exit 3, verdict unverifiable) within the bound, not this test's own kill", async () => {
    // Same trick as the existing "gh missing from PATH entirely" fixture in
    // duplicate-work.test.ts: a `bogus://` origin makes git refuse LOCALLY
    // and immediately, so this stays fast and offline while still giving
    // `openPrs` a real `origin` to call `gh` against (an absent origin would
    // make the pr source `not-applicable` without ever spawning `gh` at all,
    // which would pass vacuously).
    const root = await mkdtemp(path.join(tmpdir(), 'rp531-duplicate-work-'));
    const initResult = await git(['init', '-q', '-b', 'master'], root);
    expect(initResult.code, initResult.out).toBe(0);
    const remoteResult = await git(
      ['remote', 'add', 'origin', 'bogus://example.invalid/acme/widgets.git'],
      root,
    );
    expect(remoteResult.code, remoteResult.out).toBe(0);

    const markerPath = path.join(root, 'gh-reached.marker');
    const stub = await stubCommand('gh', HANG_HANDLER);
    stubs.push(stub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('duplicate-work.mjs'), '--ticket', 'RP-9531', '--json'],
      { cwd: root, env: hermeticEnv(markerPath) },
    );

    expect(existsSync(markerPath), `gh was never invoked: ${result.out}`).toBe(true);
    expect(
      result.signal,
      `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
    ).toBeNull();
    expect(result.code, result.out).toBe(3);
    const parsed = JSON.parse(result.stdout.trim()) as {
      verdict: string;
      sources: Array<{ name: string; status: string }>;
    };
    expect(parsed.verdict, JSON.stringify(parsed)).toBe('unverifiable');
    const prSource = parsed.sources.find((s) => s.name === 'pr');
    expect(prSource?.status, JSON.stringify(parsed)).toBe('unavailable');
  });

  it('detect-missed-gate.mjs: a hung gh fails the sweep closed (exit 1, "could not list merged PRs") within the bound, not this test\'s own kill', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp531-detect-missed-gate-'));
    const markerPath = path.join(root, 'gh-reached.marker');
    const stub = await stubCommand('gh', HANG_HANDLER);
    stubs.push(stub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('detect-missed-gate.mjs'), '--since', '2020-01-01'],
      { cwd: root, env: hermeticEnv(markerPath) },
    );

    expect(existsSync(markerPath), `gh was never invoked: ${result.out}`).toBe(true);
    expect(
      result.signal,
      `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
    ).toBeNull();
    expect(result.code, result.out).toBe(1);
    expect(result.stderr, result.out).toMatch(/could not list merged prs/i);
    expect(result.stdout, 'a timed-out sweep must never render as a clean sweep').toBe('');
  });

  it('reconcile-external-prs.mjs: a hung gh fails lane acquisition closed (exit 1, "could not list merged PRs") within the bound, not this test\'s own kill', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp531-reconcile-external-prs-'));
    const markerPath = path.join(root, 'gh-reached.marker');
    const stub = await stubCommand('gh', HANG_HANDLER);
    stubs.push(stub);

    const result = await runBounded(
      process.execPath,
      [scriptPath('reconcile-external-prs.mjs'), '--since', '2020-01-01'],
      { cwd: root, env: hermeticEnv(markerPath) },
    );

    expect(existsSync(markerPath), `gh was never invoked: ${result.out}`).toBe(true);
    expect(
      result.signal,
      `must exit on its own bound, not this test's outer kill (signal ${result.signal}): ${result.out}`,
    ).toBeNull();
    expect(result.code, result.out).toBe(1);
    expect(result.stderr, result.out).toMatch(/could not list merged prs/i);
    expect(
      result.stdout,
      'a timed-out acquisition must never render as a clean reconciliation',
    ).toBe('');
  });
});

describe('RP-531: one shared GH_CHILD_TIMEOUT_MS, not a copy per spawn site', () => {
  /** Every `.mjs` file under the scripts tree whose source spawns `gh` by
   *  passing the literal string `'gh'` (or `"gh"`) as a call's first
   *  argument — `execFileSync('gh', …)`, `exec('gh', …)`, `run('gh', …)`,
   *  whatever the local helper happens to be named. Discovered by scanning
   *  the tree, not by naming files, so a new spawn site this list does not
   *  yet know about still gets caught. Limit, same shape queue.test.ts's own
   *  import sweep states: only a call whose first argument is the LITERAL
   *  string `gh` is seen; a `gh` reached only through a variable (`exec(cmd,
   *  …)`) is invisible to it. */
  const GH_SPAWN_CALL = /\(\s*(['"])gh\1\s*,/;

  async function findGhSpawnFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = await Promise.all(
      entries.map(async (entry) => {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) return findGhSpawnFiles(abs);
        if (!entry.name.endsWith('.mjs') || abs === ghLibPath) return [];
        const source = await readFile(abs, 'utf8');
        return GH_SPAWN_CALL.test(source) ? [abs] : [];
      }),
    );
    return files.flat();
  }

  it('discovers at least the six known gh spawn sites (a sanity check on the scan itself)', async () => {
    const found = (await findGhSpawnFiles(scriptsDir)).map((abs) =>
      path.relative(scriptsDir, abs).split(path.sep).join('/'),
    );
    expect(found.sort()).toEqual(
      [
        'duplicate-work.mjs',
        'preflight.mjs',
        'detect-missed-gate.mjs',
        'reconcile-external-prs.mjs',
        'queue/github-issues.mjs',
        'queue/spec-kit-import.mjs',
      ].sort(),
    );
  });

  it('no discovered spawn site defines its own GH_CHILD_TIMEOUT_MS, hardcodes a numeric timeout literal, or skips importing the shared lib/gh.mjs module', async () => {
    const files = await findGhSpawnFiles(scriptsDir);
    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      const rel = path.relative(scriptsDir, file).split(path.sep).join('/');
      if (/\bGH_CHILD_TIMEOUT_MS\s*=\s*\d/.test(source)) {
        offenders.push(
          `${rel}: declares its own GH_CHILD_TIMEOUT_MS instead of importing the shared one`,
        );
      }
      if (/\btimeout\s*:\s*\d/.test(source)) {
        offenders.push(
          `${rel}: hardcodes a numeric timeout literal instead of the shared constant`,
        );
      }
      if (!/from\s+['"][^'"]*lib\/gh\.mjs['"]/.test(source)) {
        offenders.push(`${rel}: does not import from lib/gh.mjs`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('lib/gh.mjs exports one GH_CHILD_TIMEOUT_MS, defaulting to 10_000 and overridable only through RIG_GH_CHILD_TIMEOUT_MS (0, empty and non-numeric fall back to the default — timeout:0 means "no timeout" to node)', async () => {
    const importFresh = async (
      value: string | undefined,
    ): Promise<{ GH_CHILD_TIMEOUT_MS?: unknown }> => {
      const previous = process.env.RIG_GH_CHILD_TIMEOUT_MS;
      if (value === undefined) delete process.env.RIG_GH_CHILD_TIMEOUT_MS;
      else process.env.RIG_GH_CHILD_TIMEOUT_MS = value;
      try {
        return (await import(`${pathToFileURL(ghLibPath).href}?rp531=${Math.random()}`)) as {
          GH_CHILD_TIMEOUT_MS?: unknown;
        };
      } finally {
        if (previous === undefined) delete process.env.RIG_GH_CHILD_TIMEOUT_MS;
        else process.env.RIG_GH_CHILD_TIMEOUT_MS = previous;
      }
    };

    const defaultModule = await importFresh(undefined);
    expect(defaultModule.GH_CHILD_TIMEOUT_MS).toBe(10_000);

    for (const unbounding of ['0', '', 'abc']) {
      const overridden = await importFresh(unbounding);
      expect(
        overridden.GH_CHILD_TIMEOUT_MS,
        `RIG_GH_CHILD_TIMEOUT_MS=${JSON.stringify(unbounding)} must not unbound the gh child`,
      ).toBe(10_000);
    }

    const raised = await importFresh('250');
    expect(raised.GH_CHILD_TIMEOUT_MS).toBe(250);
  });
});
