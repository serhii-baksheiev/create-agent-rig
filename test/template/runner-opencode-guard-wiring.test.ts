// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "Shape.") —
// `defaultRunGuard`'s own wiring: which directory a guard script is read
// FROM, which directory and environment the guard CHILD runs IN, and that
// the payload reaches it on stdin with any extra argv forwarded. This file
// never asks what a guard's exit code/stdout MEANS
// (`runner-opencode-guard-verdict.test.ts` owns that) and never asks which
// guard a tool dispatches to (`runner-opencode-guard-tools.test.ts` owns
// that) — every fixture guard script here is `fixture-guard.mjs`, a name no
// real `.claude/settings.json` wiring ever names.
//
// `opencode-guard.mjs` does not exist yet. Every test below is RED for that
// reason.
//
// Pinned surface this file requires:
//   defaultRunGuard(dirs: {checkoutDir: string, worktreeDir: string}) =>
//     (hookName: string, payload: unknown, args?: string[]) =>
//       Promise<{decision: 'allow' | 'refuse', reason?: string, guard: string}>
//   `guard` is the hook script's path relative to `checkoutDir`, POSIX-style
//   (e.g. `.claude/hooks/guard-bash.mjs`) — the spelling
//   `runner-opencode-guard-attestation.test.ts`'s call records persist.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const moduleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs'),
).href;
const load = () => import(moduleUrl);

const pending: string[] = [];
afterEach(async () => {
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir) await removeFixture(dir);
  }
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), prefix)));
  pending.push(dir);
  return dir;
}

async function writeHook(dir: string, name: string, source: string): Promise<void> {
  const hooksDir = path.join(dir, '.claude', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  await writeFile(path.join(hooksDir, `${name}.mjs`), source, 'utf8');
}

describe("RP-680 Decision 8 — defaultRunGuard resolves the CHECKOUT's copy of a guard", () => {
  it("runs the checkout's script, not the worktree's, when both have a same-named hook", async () => {
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(
      checkoutDir,
      'fixture-guard',
      "process.stderr.write('refused-by-checkout-copy');process.exit(2);\n",
    );
    await writeHook(worktreeDir, 'fixture-guard', 'process.exit(0);\n');

    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });
    const result = await runGuard('fixture-guard', { any: 'payload' }, []);

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain('refused-by-checkout-copy');
    expect(result.guard).toBe('.claude/hooks/fixture-guard.mjs');
  });

  it(
    "keeps reading the checkout's copy on a second call through the SAME runGuard, even after the " +
      "worktree's copy of the hook changes mid-attempt — proving the worktree path is never cached, " +
      'because it was never the thing being read in the first place',
    async () => {
      const checkoutDir = await scratchDir('rig-opencode-checkout-');
      const worktreeDir = await scratchDir('rig-opencode-worktree-');
      await writeHook(
        checkoutDir,
        'fixture-guard',
        "process.stderr.write('checkout-still-refuses');process.exit(2);\n",
      );
      await writeHook(worktreeDir, 'fixture-guard', 'process.exit(0);\n');

      const { defaultRunGuard } = await load();
      // One runGuard CLOSURE, reused for both calls — this is what a resolved
      // path cached on first use would show through.
      const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

      const first = await runGuard('fixture-guard', {}, []);
      expect(first.decision).toBe('refuse');
      expect(first.reason).toContain('checkout-still-refuses');

      // An attempt mid-session: the worktree's own copy now always allows —
      // if the worktree ever mattered to execution, or a path to it were
      // cached from the first call, this would flip the next verdict.
      await writeHook(
        worktreeDir,
        'fixture-guard',
        "process.stdout.write(JSON.stringify({decision:'allow'}));process.exit(0);\n",
      );

      const second = await runGuard('fixture-guard', {}, []);
      expect(second.decision).toBe('refuse');
      expect(second.reason).toContain('checkout-still-refuses');
    },
  );
});

describe('RP-680 Decision 8 — no shell ever starts a guard', () => {
  /** Writes its own argv/stdin to the file named by argv[2], then exits 0. */
  const RECORD_SCRIPT = `
import { readFileSync, writeFileSync } from 'node:fs';
const out = process.argv[2];
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch {}
writeFileSync(out, JSON.stringify({ argv: process.argv.slice(3), stdin }));
process.exit(0);
`;

  it(
    'forwards shell metacharacters in the payload and in argv as literal text — they never run, ' +
      'because the child is spawned with shell:false',
    async () => {
      const checkoutDir = await scratchDir('rig-opencode-checkout-');
      const worktreeDir = await scratchDir('rig-opencode-worktree-');
      await writeHook(checkoutDir, 'fixture-guard', RECORD_SCRIPT);
      const outDir = await scratchDir('rig-opencode-out-');
      const outFile = path.join(outDir, 'dump.json');
      const markerFile = path.join(outDir, 'marker-should-not-exist');

      const { defaultRunGuard } = await load();
      const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

      const metacharPayload = {
        command: `echo hi; touch '${markerFile}'`,
        backticked: `\`touch ${markerFile}\``,
        substituted: `$(touch ${markerFile})`,
      };
      const result = await runGuard('fixture-guard', metacharPayload, [
        outFile,
        `--flag=$(touch ${markerFile})`,
      ]);

      expect(result.decision).toBe('allow');
      await expect(readFile(markerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      const record = JSON.parse(await readFile(outFile, 'utf8')) as {
        argv: string[];
        stdin: string;
      };
      expect(record.argv).toEqual([`--flag=$(touch ${markerFile})`]);
      expect(JSON.parse(record.stdin)).toEqual(metacharPayload);
    },
  );
});

describe("RP-680 Decision 8 — defaultRunGuard's guard-child environment and working directory", () => {
  /** Writes its own argv/env/cwd/stdin to the file named by argv[2], then exits 0. */
  const DUMP_SCRIPT = `
import { readFileSync, writeFileSync } from 'node:fs';
const out = process.argv[2];
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch {}
writeFileSync(out, JSON.stringify({
  env: process.env,
  cwd: process.cwd(),
  argv: process.argv.slice(3),
  stdin,
}));
process.exit(0);
`;

  async function runDump(): Promise<{ record: Record<string, unknown>; worktreeDir: string }> {
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    await writeHook(checkoutDir, 'fixture-guard', DUMP_SCRIPT);
    const outFile = path.join(await scratchDir('rig-opencode-out-'), 'dump.json');

    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });
    const result = await runGuard('fixture-guard', { marker: 'payload-reaches-stdin' }, [
      outFile,
      '--harness=claude',
    ]);
    expect(result.decision).toBe('allow');

    const record = JSON.parse(await readFile(outFile, 'utf8')) as Record<string, unknown>;
    return { record, worktreeDir };
  }

  /**
   * A child's own `process.env` is not purely what its parent passed it — on
   * macOS, the OS itself injects `__CF_USER_TEXT_ENCODING` into any spawned
   * process, whatever environment the parent gave it (measured directly:
   * `spawn(process.execPath, ['-e', ...], { env: {} })` on this machine still
   * reports that name — see this file's own run). An oracle that lists the
   * six names literally therefore fails on an OS-added name the module never
   * put there and never could remove. So the oracle is measured once, from a
   * node child started with a genuinely EMPTY environment on this same
   * platform, and the guard child's names are required to equal the six
   * names this module adds, plus exactly that measured baseline — never a
   * subset check, and never a baked-in exception for one literal name.
   */
  async function emptyEnvBaselineKeys(): Promise<string[]> {
    const { spawn } = await import('node:child_process');
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'],
        { env: {}, shell: false, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`baseline child exited ${String(code)}`));
          return;
        }
        resolve(JSON.parse(out) as string[]);
      });
    });
  }

  it('gives the guard child exactly PATH, TMPDIR, LANG, USER, HOME and CLAUDE_PROJECT_DIR, nothing else', async () => {
    const ambientKey = 'RIG_TEST_AMBIENT_SHOULD_NOT_REACH_GUARD';
    process.env[ambientKey] = 'ambient-value-should-not-leak';
    try {
      const { record } = await runDump();
      const env = record.env as Record<string, string | undefined>;
      const baseline = await emptyEnvBaselineKeys();

      const expectedKeys = [
        ...new Set(['HOME', 'CLAUDE_PROJECT_DIR', 'PATH', 'TMPDIR', 'LANG', 'USER', ...baseline]),
      ].filter(
        (key) =>
          key === 'HOME' ||
          key === 'CLAUDE_PROJECT_DIR' ||
          baseline.includes(key) ||
          process.env[key] !== undefined,
      );
      expect(Object.keys(env).sort()).toEqual([...new Set(expectedKeys)].sort());
      expect(env[ambientKey]).toBeUndefined();
      for (const key of ['PATH', 'TMPDIR', 'LANG', 'USER']) {
        if (process.env[key] !== undefined) expect(env[key]).toBe(process.env[key]);
      }
    } finally {
      delete process.env[ambientKey];
    }
  });

  it('sets CLAUDE_PROJECT_DIR to the worktree, not the checkout', async () => {
    const { record, worktreeDir } = await runDump();
    const env = record.env as Record<string, string | undefined>;

    expect(env.CLAUDE_PROJECT_DIR).toBe(worktreeDir);
  });

  it("sets HOME to the session's own HOME", async () => {
    const { record } = await runDump();
    const env = record.env as Record<string, string | undefined>;

    expect(env.HOME).toBe(process.env.HOME);
  });

  it('runs the guard child with the worktree as its working directory', async () => {
    const { record, worktreeDir } = await runDump();

    expect(realpathSync(record.cwd as string)).toBe(realpathSync(worktreeDir));
  });

  it('forwards extra argv to the guard child, after the translated payload on stdin', async () => {
    const { record } = await runDump();

    expect(record.argv).toEqual(['--harness=claude']);
    expect(JSON.parse(record.stdin as string)).toEqual({ marker: 'payload-reaches-stdin' });
  });
});
