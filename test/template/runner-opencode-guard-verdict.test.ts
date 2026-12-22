// RP-680 Decision 8 — the guard verdict rule, through `defaultRunGuard` and
// hand-written fixture guard scripts.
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

// Reads stdin to EOF first, so the parent's write cannot fail.
const DRAIN_STDIN = "import { readFileSync } from 'node:fs';\ntry { readFileSync(0); } catch {}\n";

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

/** A checkout/worktree pair with one fixture guard script under `.claude/hooks/fixture-guard.mjs`. */
async function withFixtureGuard(
  source: string,
  options: Record<string, unknown> = {},
): Promise<{
  runGuard: (
    hookName: string,
    payload: unknown,
    args?: string[],
  ) => Promise<{
    decision: 'allow' | 'refuse';
    reason?: string;
    guard: string;
  }>;
  worktreeDir: string;
}> {
  const checkoutDir = await scratchDir('rig-opencode-checkout-');
  const worktreeDir = await scratchDir('rig-opencode-worktree-');
  const hooksDir = path.join(checkoutDir, '.claude', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  await writeFile(path.join(hooksDir, 'fixture-guard.mjs'), source, 'utf8');
  const { defaultRunGuard } = await load();
  return { runGuard: defaultRunGuard({ checkoutDir, worktreeDir }, options), worktreeDir };
}

/** 'alive' | 'absent', asked of the OS itself — never inferred from this module's own promise. */
function pidState(pid: number): 'alive' | 'absent' {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'absent';
    throw error;
  }
}

/**
 * Polls `pidState` until it reports `absent` or `deadlineMs` elapses. Not a
 * blind sleep: it re-checks the OS's own answer on every tick and returns as
 * soon as the condition is observed, the same bounded-poll shape
 * `test-launcher.test.ts` uses for the identical "is this pid gone yet"
 * question.
 */
async function waitUntilGone(pid: number, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (pidState(pid) === 'absent') return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return pidState(pid) === 'absent';
}

describe('RP-680 Decision 8 — the guard verdict rule', () => {
  it('passes when the guard exits 0 and prints nothing', async () => {
    const { runGuard } = await withFixtureGuard(DRAIN_STDIN + 'process.exit(0);\n');

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('allow');
  });

  it('passes when the guard exits 0 and prints nothing to stdout, even after writing to stderr', async () => {
    const { runGuard } = await withFixtureGuard(
      DRAIN_STDIN + "process.stderr.write('a warning, not a refusal');process.exit(0);\n",
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('allow');
  });

  it('passes when the guard exits 0 and prints an explicit allow decision', async () => {
    const { runGuard } = await withFixtureGuard(
      DRAIN_STDIN + "process.stdout.write(JSON.stringify({decision:'allow'}));process.exit(0);\n",
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('allow');
  });

  it("refuses on exit 2, carrying the guard's own stderr as the reason", async () => {
    const { runGuard } = await withFixtureGuard(
      DRAIN_STDIN + "process.stderr.write('refused: no.');process.exit(2);\n",
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain('refused: no.');
  });

  it('refuses a printed deny decision even though the guard exited 0', async () => {
    const { runGuard } = await withFixtureGuard(
      DRAIN_STDIN +
        "process.stdout.write(JSON.stringify({decision:'deny',reason:'nope'}));process.exit(0);\n",
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain('nope');
  });

  it('refuses a printed ask decision — there is nobody to ask in a headless session', async () => {
    const { runGuard } = await withFixtureGuard(
      "process.stdout.write(JSON.stringify({decision:'ask'}));process.exit(0);\n",
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('refuse');
  });

  it('refuses stdout the plugin cannot read, even on exit 0', async () => {
    const { runGuard } = await withFixtureGuard(
      "process.stdout.write('not json at all {{{');process.exit(0);\n",
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('refuse');
  });

  it('refuses any exit code other than 0 or 2', async () => {
    const { runGuard } = await withFixtureGuard('process.exit(1);\n');

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('refuse');
  });

  it('refuses a guard script that does not exist, because node exits 1 unable to find it', async () => {
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const { defaultRunGuard } = await load();
    const runGuard = defaultRunGuard({ checkoutDir, worktreeDir });

    const result = await runGuard('does-not-exist', {});

    expect(result.decision).toBe('refuse');
    expect(result.reason).toBe('guard exited with code 1');
  });

  it('refuses a guard that never exits, once its own bounded timeout elapses, and leaves no child behind', async () => {
    // Exercises `defaultRunGuard`'s own `options.timeoutMs` override, not
    // the module's own (much longer) default, with a fixture that outlives
    // the override so only the module's own bound can resolve this.
    const timeoutMs = 300;
    const outDir = await scratchDir('rig-opencode-out-');
    const pidFile = path.join(outDir, 'pid');
    const { runGuard } = await withFixtureGuard(
      `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => process.exit(0), 20000);
`,
      { timeoutMs },
    );

    const start = Date.now();
    const result = await runGuard('fixture-guard', {}, [pidFile]);
    const elapsedMs = Date.now() - start;

    expect(result.decision).toBe('refuse');
    expect(result.reason).toContain(String(timeoutMs));
    // Resolved by the override, not by the fixture's own 20s exit nor by the
    // module's own (much longer) unoverridden default.
    expect(elapsedMs).toBeLessThan(5_000);

    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(
      await waitUntilGone(pid, 2_000),
      `pid ${pid} is still alive after the guard timed out`,
    ).toBe(true);
  });
});

describe('RP-680 Decision 8 — the output cap refuses before the plugin reads a truncated answer as the whole one', () => {
  /**
   * Generates enough output, in small chunks written in a tight loop (never
   * one write large enough to need its own special-casing, and never a
   * `setTimeout`/sleep), to cross `MAX_GUARD_OUTPUT_BYTES` quickly and then
   * exit on its own — so the test is bound by how fast the fixture can write
   * past the cap, never by a wait for "forever".
   */
  function overCapScript(stream: 'stdout' | 'stderr', totalBytes: number): string {
    return `
const chunk = 'x'.repeat(4096);
const total = ${totalBytes};
let written = 0;
function loop() {
  if (written >= total) { process.exit(0); return; }
  written += chunk.length;
  process.${stream}.write(chunk, () => loop());
}
loop();
`;
  }

  it('refuses output over the cap on stdout, naming the cap, without waiting for the guard to print forever', async () => {
    const { MAX_GUARD_OUTPUT_BYTES } = await load();
    const { runGuard } = await withFixtureGuard(
      overCapScript('stdout', MAX_GUARD_OUTPUT_BYTES + 4096),
    );

    const start = Date.now();
    const result = await runGuard('fixture-guard', {});
    const elapsedMs = Date.now() - start;

    expect(result.decision).toBe('refuse');
    expect(result.reason).toBe(`guard output exceeded ${MAX_GUARD_OUTPUT_BYTES} bytes`);
    // The fixture exits on its own well before the module's 5000ms timeout
    // bound — this is the cap refusing, not the timeout.
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it('refuses output over the cap on stderr too, naming the same cap', async () => {
    const { MAX_GUARD_OUTPUT_BYTES } = await load();
    const { runGuard } = await withFixtureGuard(
      overCapScript('stderr', MAX_GUARD_OUTPUT_BYTES + 4096),
    );

    const result = await runGuard('fixture-guard', {});

    expect(result.decision).toBe('refuse');
    expect(result.reason).toBe(`guard output exceeded ${MAX_GUARD_OUTPUT_BYTES} bytes`);
  });
});

// RP-680 — GUARD_TIMEOUT_MS must outlast probity-gate's own default timeout.
describe("RP-680 — the guard timeout outlasts probity-gate's own bound", () => {
  /**
   * `probity-gate.mjs`'s own default timeout, read from its SOURCE TEXT with
   * a regex this file owns — never by importing the hook (which would run
   * its module-level code) and never by re-deriving the number from
   * `opencode-guard.mjs` itself. An independent oracle, per
   * `.claude/rules/invariants.md`'s "independent-oracle invariant": this
   * test must not ask the module under test what the right answer is.
   */
  async function probityGateDefaultTimeoutMs(): Promise<number> {
    const probityGatePath = path.join(universal, '.claude', 'hooks', 'probity-gate.mjs');
    const source = await readFile(probityGatePath, 'utf8');
    const match = source.match(/const\s+DEFAULT_TIMEOUT_MS\s*=\s*([\d_]+)\s*;/);
    const digits = match?.[1];
    if (!digits) throw new Error('could not find DEFAULT_TIMEOUT_MS in probity-gate.mjs');
    return Number(digits.replace(/_/g, ''));
  }

  it('GUARD_TIMEOUT_MS is 60000', async () => {
    const { GUARD_TIMEOUT_MS } = await load();

    expect(GUARD_TIMEOUT_MS).toBe(60_000);
  });

  it("GUARD_TIMEOUT_MS is strictly greater than probity-gate's own default timeout", async () => {
    const { GUARD_TIMEOUT_MS } = await load();
    const probityTimeoutMs = await probityGateDefaultTimeoutMs();

    expect(probityTimeoutMs).toBeGreaterThan(0);
    expect(GUARD_TIMEOUT_MS).toBeGreaterThan(probityTimeoutMs);
  });
});
