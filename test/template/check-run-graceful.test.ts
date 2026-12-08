import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { onlyOnWindows, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

// RP-611 — graceful stop for `--timeout`.
//
// Today, `check-run.mjs`'s `--timeout` kill is SIGKILL (POSIX, whole process
// group) or `taskkill /pid <pid> /T /F` (Windows) the instant the deadline
// fires — no chance for the checked command to flush, close a lock, or shut
// a worker down cleanly. This file is written against a NEW, opt-in `--grace
// <seconds>` flag that does not exist yet (`check-run.mjs`'s `parseArgs` has
// no `--grace` branch at all today, so every scenario below that passes it
// fails immediately with `unknown flag --grace`, exit 2 — a real failure,
// not a typo in this file).
//
// The contract under test:
//   - `--grace` is only meaningful with `--timeout`; using it alone, or with
//     a missing/zero/negative/non-numeric value, exits 2.
//   - On a timeout with `--grace G`: SIGTERM (POSIX, process group) /
//     non-forced `taskkill /T` (Windows) first, wait up to G seconds, THEN
//     SIGKILL / `taskkill /T /F`.
//   - The journal's `check-result` record gains `stop` and `survivors` keys
//     ONLY when `--grace` was given AND the timeout fired. `survivors.status`
//     is NEVER `'none'` — absence can never be proven here, only "found" or
//     "unknown".
//   - Exactly one `check-run: survivors: <status>` stderr line is printed in
//     that same case, regardless of `RIG_RUN_DIR`.
//
// The independent oracle (`invariants.md`): every expected value below is
// typed by hand, and a fixture's own liveness is checked by the TEST, from a
// pid the fixture itself wrote to a file (`process.kill(pid, 0)`), never by
// asking check-run whether something is alive.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universalDir, '.claude', 'scripts');
const scriptPath = (name: string) => path.join(scriptsDir, name);

const CHECK_RUN = scriptPath('check-run.mjs');

/** The opposite of `onlyOnWindows()` — see check-run.test.ts's own copy of this helper for why it stays local rather than moving to env.ts. */
const onlyOnPosix = (): { ok: boolean; reason: string } => ({
  ok: process.platform !== 'win32',
  reason:
    'process-group SIGTERM/SIGKILL and setsid-based reparenting are POSIX process semantics; there is no Windows equivalent to measure',
});

type RunResult = { code: number; stdout: string; stderr: string; out: string };

const run = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        stdout,
        stderr,
        out: stdout + stderr,
      });
    });
  });

const hermeticEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('RIG_RUN_DIR' in extra)) delete env.RIG_RUN_DIR;
  return env;
};

const runCheckRun = (
  args: string[],
  { cwd, env = hermeticEnv() }: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<RunResult> => run(process.execPath, [CHECK_RUN, ...args], cwd, env);

const writeFixture = async (dir: string, name: string, source: string): Promise<string> => {
  const fixturePath = path.join(dir, name);
  await writeFile(fixturePath, source);
  return fixturePath;
};

const runnerCommand = (runnerPath: string, config: Record<string, unknown>): string[] => [
  process.execPath,
  runnerPath,
  JSON.stringify(config),
];

// --- fixture runners --------------------------------------------------------

/** A generic fake "test runner": reads a JSON config from argv[2] and exits as configured. */
const RUNNER_SOURCE = `
const config = JSON.parse(process.argv[2] ?? '{}');
for (const line of config.lines ?? []) {
  process.stdout.write(\`\${line}\\n\`);
}
process.exit(Number(config.exitCode ?? 0));
`;

/**
 * Writes its own pid to argv[2] immediately, traps SIGTERM by writing
 * argv[3] (the marker) and exiting cleanly, and otherwise sleeps 60s.
 */
const TERM_TRAP_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
const markerFile = process.argv[3];
process.on('SIGTERM', () => {
  writeFileSync(markerFile, 'termed');
  process.exit(0);
});
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 60000);
`;

/** Writes its own pid to argv[2] immediately, installs a no-op SIGTERM handler, and sleeps 60s. */
const IGNORE_TERM_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
process.on('SIGTERM', () => {});
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 60000);
`;

/** The RP-538 grandchild: ignores SIGTERM, writes its own pid, sleeps 900s. */
const GRANDCHILD_SOURCE = `
import { writeFileSync } from 'node:fs';
const pidFile = process.argv[2];
process.on('SIGTERM', () => {});
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, 900000);
`;

/**
 * Spawns the grandchild `detached: true` (its own process group — `setsid`
 * on POSIX) with the caller-chosen stdio mode, then exits immediately — the
 * grandchild is reparented the instant this process exits.
 */
const INTERMEDIATE_SOURCE = `
import { spawn } from 'node:child_process';
const grandchildPath = process.argv[2];
const pidFile = process.argv[3];
const stdioMode = process.argv[4] === 'ignore' ? 'ignore' : 'inherit';
const child = spawn(process.execPath, [grandchildPath, pidFile], {
  detached: true,
  stdio: stdioMode,
});
child.unref();
process.exit(0);
`;

/**
 * The direct child check-run spawns: starts the intermediate (which itself
 * spawns and detaches the grandchild), waits until the grandchild's own pid
 * file exists, then sleeps 60s — so there is something in THIS process's own
 * group (the group `--timeout`'s SIGTERM/SIGKILL target) for the grandchild
 * to have already escaped by the time the deadline fires.
 */
const DIRECT_CHILD_SOURCE = `
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
const intermediatePath = process.argv[2];
const grandchildPath = process.argv[3];
const pidFile = process.argv[4];
const stdioMode = process.argv[5] === 'ignore' ? 'ignore' : 'inherit';
spawn(process.execPath, [intermediatePath, grandchildPath, pidFile, stdioMode], {
  stdio: 'inherit',
});
const deadline = Date.now() + 5000;
while (!existsSync(pidFile) && Date.now() < deadline) {
  // busy-wait briefly for the grandchild's own pid file
}
setTimeout(() => {}, 60000);
`;

// --- test plumbing -----------------------------------------------------------

let createdTempDirs: string[] = [];
const trackedMkdtemp = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(prefix);
  createdTempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  const dirs = createdTempDirs;
  createdTempDirs = [];
  await Promise.all(dirs.map((dir) => removeFixture(dir)));
});

const freshRunDir = async (): Promise<string> =>
  trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-'));
const freshCwd = async (): Promise<string> =>
  trackedMkdtemp(path.join(tmpdir(), 'check-run-graceful-cwd-'));

const loadRunJournal = async () =>
  (await import(pathToFileURL(scriptPath('run-journal.mjs')).href)) as {
    readRun: (input: { runDir: string }) => { decisions: unknown[]; events: CheckResultEvent[] };
  };

type StopRecord = {
  graceSeconds: number;
  termSent: boolean;
  exitedWithinGrace: boolean;
  killSent: boolean;
};

type SurvivorsRecord = {
  status: 'found' | 'unknown';
  pids: number[];
  reaped: number[];
  remaining: number[];
  processGroupEmpty: boolean | null;
  outputFileScan: 'complete' | 'unavailable' | 'failed';
  reason: string;
};

type CheckResultEvent = {
  seq: number;
  at: string;
  kind: string;
  data: {
    schema: number;
    name: string;
    command: string;
    outcome: 'pass' | 'fail';
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    failedTests: string[];
    tail?: string;
    log: string;
    stop?: StopRecord;
    survivors?: SurvivorsRecord;
  };
};

/** The single `check-result` event a run directory carries, or undefined. */
const latestCheckResult = async (runDir: string): Promise<CheckResultEvent | undefined> => {
  const { readRun } = await loadRunJournal();
  const { events } = readRun({ runDir });
  const checkResults = events.filter(
    (event): event is CheckResultEvent => event.kind === 'check-result',
  );
  return checkResults.at(-1);
};

/** Poll until `file` exists (or `timeoutMs` elapses) and return its trimmed text, `''` if it never appeared. */
const pollForFile = async (file: string, timeoutMs = 3000): Promise<string> => {
  const { readFile } = await import('node:fs/promises');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(file, 'utf8')).trim();
      if (text !== '') return text;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch {
    return '';
  }
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Poll until `pid` is no longer alive (or `timeoutMs` elapses). */
const waitUntilDead = async (pid: number, timeoutMs = 5000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  let alive = isAlive(pid);
  while (alive && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    alive = isAlive(pid);
  }
  return !alive;
};

/** Exact-pid cleanup for a fixture's own leftover process — never by name or pattern. */
const killIfAlive = (pid: number | null | undefined): void => {
  if (!pid || Number.isNaN(pid)) return;
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
};

// --- POSIX-only scenarios ----------------------------------------------------

describe('--grace gives a TERM-handling child its grace period', () => {
  it(
    "gives a child that exits on TERM its grace: the TERM handler's marker exists",
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const start = Date.now();
      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      const pidText = await pollForFile(pidFile, 500);
      const checkedPid = pidText === '' ? null : Number(pidText);

      try {
        expect(
          existsSync(markerFile),
          `the TERM handler marker was never written — the child was never given its grace ` +
            `period: ${result.out}`,
        ).toBe(true);
        expect(elapsedMs).toBeLessThan(8_000);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.outcome).toBe('fail');
        expect(record!.data.timedOut).toBe(true);
        expect(record!.data.stop).toEqual({
          graceSeconds: 10,
          termSent: true,
          exitedWithinGrace: true,
          killSent: false,
        });
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});

// Reproduced defect (controller report): check-run's own exit code is taken
// straight from the CHECKED COMMAND's exit code (`return exitCode !== null ?
// exitCode : 1` — both the RIG_RUN_DIR and no-RIG_RUN_DIR return paths), with
// no regard for `timedOut`. A child that traps SIGTERM and exits 0 during its
// grace period (exactly test A's own fixture and flags) makes check-run ITSELF
// exit 0 even though the recorded outcome is 'fail' and timedOut is true — a
// required check that timed out would read as green to anything that only
// looks at the process exit code (a CI job, `gate-stop-dod`), never reaching
// the journal at all.
describe('--grace never lets a gracefully-exited child mask a timeout in check-run’s own exit code', () => {
  it(
    'a timed-out check exits non-zero even when the child exits 0 from its TERM handler under --grace',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile, 500);
      const checkedPid = pidText === '' ? null : Number(pidText);

      try {
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.outcome).toBe('fail');
        expect(record!.data.timedOut).toBe(true);

        expect(
          result.code,
          `check-run exited 0 — the journal says outcome 'fail'/timedOut true, but the ` +
            `process exit code came straight from the child's own exit(0): ${result.out}`,
        ).not.toBe(0);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );

  it(
    'the same holds without RIG_RUN_DIR — that early-return path also forwards the exit code unexamined',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv() },
      );

      const pidText = await pollForFile(pidFile, 500);
      const checkedPid = pidText === '' ? null : Number(pidText);

      try {
        expect(
          result.code,
          `check-run exited 0 with no RIG_RUN_DIR even though the check timed out: ${result.out}`,
        ).not.toBe(0);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});

describe('--grace kills a TERM-ignoring child only after the grace elapses', () => {
  it(
    'kills a child that ignores TERM after the grace, within a bound',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'ignore-term.mjs', IGNORE_TERM_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');

      const start = Date.now();
      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '2',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the checked command never wrote its pid file: ${result.out}`).not.toBe('');
      const checkedPid = Number(pidText);

      try {
        expect(elapsedMs).toBeGreaterThanOrEqual(2_500);
        expect(elapsedMs).toBeLessThan(13_000);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        expect(record!.data.stop?.killSent).toBe(true);
        expect(record!.data.stop?.exitedWithinGrace).toBe(false);

        expect(
          await waitUntilDead(checkedPid),
          `checked command pid ${checkedPid} is still alive`,
        ).toBe(true);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});

describe('--grace reports and reaps a setsid grandchild that outlived the group kill', () => {
  it(
    'reports a setsid grandchild that outlived the kill as a survivor, never as none, and reaps it by exact pid',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
      const directChildPath = await writeFixture(cwd, 'direct-child.mjs', DIRECT_CHILD_SOURCE);
      const pidFile = path.join(cwd, 'grandchild.pid');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '2',
          '--grace',
          '1',
          '--',
          process.execPath,
          directChildPath,
          intermediatePath,
          grandchildPath,
          pidFile,
          'inherit',
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
      const grandchildPid = Number(pidText);

      try {
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('found');
        expect(survivors!.pids).toContain(grandchildPid);
        expect(survivors!.reaped).toContain(grandchildPid);
        expect(survivors!.outputFileScan).toBe('complete');

        expect(
          await waitUntilDead(grandchildPid),
          `grandchild pid ${grandchildPid} is still alive`,
        ).toBe(true);
      } finally {
        killIfAlive(grandchildPid);
      }
    },
  );
});

describe('--grace reports unknown, never none, for a survivor it cannot see', () => {
  it(
    'reports unknown, not none, for a setsid grandchild that also closed its output, and does not reap what it cannot identify',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
      const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
      const directChildPath = await writeFixture(cwd, 'direct-child.mjs', DIRECT_CHILD_SOURCE);
      const pidFile = path.join(cwd, 'grandchild.pid');

      const result = await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '2',
          '--grace',
          '1',
          '--',
          process.execPath,
          directChildPath,
          intermediatePath,
          grandchildPath,
          pidFile,
          'ignore',
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      const pidText = await pollForFile(pidFile);
      expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
      const grandchildPid = Number(pidText);

      try {
        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('unknown');
        expect(survivors!.pids).toEqual([]);
        expect(typeof survivors!.reason, 'no reason was given for the unknown status').toBe(
          'string',
        );
        expect(
          survivors!.reason.length,
          'the reason given for the unknown status is empty',
        ).toBeGreaterThan(0);

        expect(
          isAlive(grandchildPid),
          `grandchild pid ${grandchildPid} should still be alive`,
        ).toBe(true);
      } finally {
        killIfAlive(grandchildPid);
      }
    },
  );
});

describe('without --grace, a timed-out run stays exactly today’s behaviour (regression)', () => {
  it("without --grace a timed-out run is exactly today's", { timeout: 60_000 }, async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
    const pidFile = path.join(cwd, 'checked.pid');
    const markerFile = path.join(cwd, 'marker.txt');

    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '1',
        '--',
        process.execPath,
        fixturePath,
        pidFile,
        markerFile,
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    const pidText = await pollForFile(pidFile, 500);
    const checkedPid = pidText === '' ? null : Number(pidText);

    try {
      // Proves the child actually started (so "no marker" below means SIGKILL
      // was immediate, not that the command never ran at all).
      expect(pidText, `the checked command never wrote its pid file: ${result.out}`).not.toBe('');
      expect(existsSync(markerFile), 'the TERM handler ran — SIGKILL was not immediate').toBe(
        false,
      );

      const record = await latestCheckResult(runDir);
      expect(record, 'no check-result event was recorded').toBeDefined();
      expect(record!.data.outcome).toBe('fail');
      expect(record!.data.timedOut).toBe(true);
      expect(Object.keys(record!.data).sort()).toEqual([
        'command',
        'exitCode',
        'failedTests',
        'log',
        'name',
        'outcome',
        'schema',
        'signal',
        'tail',
        'timedOut',
      ]);

      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines).toEqual([]);
    } finally {
      killIfAlive(checkedPid);
    }
  });
});

describe('--grace adds no report when the check finishes on its own', () => {
  it('a run that completes on its own gets no survivor report', { timeout: 60_000 }, async () => {
    const cwd = await freshCwd();
    const runDir = await freshRunDir();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);

    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '30',
        '--grace',
        '5',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
    );

    expect(result.code, result.out).toBe(0);

    const record = await latestCheckResult(runDir);
    expect(record, 'no check-result event was recorded').toBeDefined();
    expect(record!.data).not.toHaveProperty('stop');
    expect(record!.data).not.toHaveProperty('survivors');

    const survivorLines = result.stderr
      .split('\n')
      .filter((line) => line.startsWith('check-run: survivors: '));
    expect(survivorLines).toEqual([]);
  });
});

describe('an interrupt to check-run itself still kills at once, even under --grace', () => {
  it(
    'an interrupt sent to check-run itself still kills at once, even with --grace',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'term-trap.mjs', TERM_TRAP_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');
      const markerFile = path.join(cwd, 'marker.txt');

      const checkRunProcess = spawn(
        process.execPath,
        [
          CHECK_RUN,
          '--name',
          'unit',
          '--timeout',
          '30',
          '--grace',
          '10',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
          markerFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );

      let checkedPid: number | null = null;
      let checkRunExited = false;
      checkRunProcess.on('close', () => {
        checkRunExited = true;
      });
      try {
        const pidText = await pollForFile(pidFile);
        expect(pidText, 'the checked command never wrote its pid file').not.toBe('');
        checkedPid = Number(pidText);

        process.kill(checkRunProcess.pid!, 'SIGINT');

        const code: number | null = await new Promise<number | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 10_000);
          checkRunProcess.on('close', (exitCode) => {
            clearTimeout(timer);
            resolve(exitCode);
          });
        });
        expect(code, 'check-run did not exit within 10s of being interrupted').toBe(130);
        expect(
          existsSync(markerFile),
          'the checked command finished its grace-period handler instead of being killed at once',
        ).toBe(false);
      } finally {
        killIfAlive(checkedPid);
        if (!checkRunExited) killIfAlive(checkRunProcess.pid ?? null);
      }
    },
  );
});

describe('the survivor report is printed even without RIG_RUN_DIR', () => {
  it('the survivor report is visible without RIG_RUN_DIR', { timeout: 60_000 }, async (ctx) => {
    skipUnless(ctx, onlyOnPosix().ok, onlyOnPosix().reason);

    const cwd = await freshCwd();
    const grandchildPath = await writeFixture(cwd, 'grandchild.mjs', GRANDCHILD_SOURCE);
    const intermediatePath = await writeFixture(cwd, 'intermediate.mjs', INTERMEDIATE_SOURCE);
    const directChildPath = await writeFixture(cwd, 'direct-child.mjs', DIRECT_CHILD_SOURCE);
    const pidFile = path.join(cwd, 'grandchild.pid');

    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '2',
        '--grace',
        '1',
        '--',
        process.execPath,
        directChildPath,
        intermediatePath,
        grandchildPath,
        pidFile,
        'inherit',
      ],
      { cwd, env: hermeticEnv() },
    );

    const pidText = await pollForFile(pidFile);
    expect(pidText, `the grandchild never wrote its pid file: ${result.out}`).not.toBe('');
    const grandchildPid = Number(pidText);

    try {
      const survivorLines = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('check-run: survivors: '));
      expect(survivorLines, result.stderr).toHaveLength(1);
      expect(survivorLines[0]).toMatch(/^check-run: survivors: found\b/);
    } finally {
      killIfAlive(grandchildPid);
    }
  });
});

describe('--grace argument validation', () => {
  it('rejects --grace without --timeout, naming both flags', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      ['--name', 'unit', '--grace', '5', '--', ...runnerCommand(runnerPath, { exitCode: 0 })],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).toContain('--grace');
    expect(result.stderr).toContain('--timeout');
  });

  it('rejects a zero --grace value even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        '0',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    // Today --grace is entirely unrecognised, so this currently fails with
    // exactly "unknown flag --grace" — once --grace is a recognised flag,
    // a bad VALUE must be refused by a different message than "unrecognised
    // flag", or this flag is still not actually being validated.
    expect(result.stderr).not.toContain('unknown flag');
  });

  it('rejects a non-numeric --grace value even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        'abc',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).not.toContain('unknown flag');
  });

  it('rejects a negative --grace value even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        '-1',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).not.toContain('unknown flag');
  });

  it('rejects a --grace flag with no value at all, even with --timeout present', async () => {
    const cwd = await freshCwd();
    const runnerPath = await writeFixture(cwd, 'runner.mjs', RUNNER_SOURCE);
    const result = await runCheckRun(
      [
        '--name',
        'unit',
        '--timeout',
        '5',
        '--grace',
        '--',
        ...runnerCommand(runnerPath, { exitCode: 0 }),
      ],
      { cwd },
    );
    expect(result.code, result.out).toBe(2);
    expect(result.stderr).not.toContain('unknown flag');
  });
});

// --- Windows-only scenario ---------------------------------------------------

describe('--grace on Windows', () => {
  it(
    'on Windows a TERM-ignoring child is killed within the bound and the report is unknown',
    { timeout: 60_000 },
    async (ctx) => {
      skipUnless(ctx, onlyOnWindows().ok, onlyOnWindows().reason);

      const cwd = await freshCwd();
      const runDir = await freshRunDir();
      const fixturePath = await writeFixture(cwd, 'ignore-term.mjs', IGNORE_TERM_SOURCE);
      const pidFile = path.join(cwd, 'checked.pid');

      const start = Date.now();
      await runCheckRun(
        [
          '--name',
          'unit',
          '--timeout',
          '1',
          '--grace',
          '2',
          '--',
          process.execPath,
          fixturePath,
          pidFile,
        ],
        { cwd, env: hermeticEnv({ RIG_RUN_DIR: runDir }) },
      );
      const elapsedMs = Date.now() - start;

      const pidText = await pollForFile(pidFile);
      expect(pidText, 'the checked command never wrote its pid file').not.toBe('');
      const checkedPid = Number(pidText);

      try {
        expect(elapsedMs).toBeLessThan(18_000);
        expect(
          await waitUntilDead(checkedPid),
          `checked command pid ${checkedPid} is still alive`,
        ).toBe(true);

        const record = await latestCheckResult(runDir);
        expect(record, 'no check-result event was recorded').toBeDefined();
        const survivors = record!.data.survivors;
        expect(survivors, 'no survivors record was added').toBeDefined();
        expect(survivors!.status).toBe('unknown');
        expect(survivors!.processGroupEmpty).toBeNull();
        expect(survivors!.outputFileScan).toBe('unavailable');
        expect(record!.data.stop?.killSent).toBe(true);
      } finally {
        killIfAlive(checkedPid);
      }
    },
  );
});
