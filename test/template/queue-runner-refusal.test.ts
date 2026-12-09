import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { modeBitsDeny, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

// RP-618 — the second of the two independent 1.x refusals (design note v2,
// item c): `queue/index.mjs next` refuses an item that has an attempt record
// in the runner's store, before the SELECT write (the claim file under
// `.rig/claims/<id>.json`, and the run-journal `item-selection` decision).
// Inert when no store exists at all — a Core/workflow-only checkout, with no
// runner layer installed, must select exactly as it does today.
//
// This file deliberately never imports anything from a `runner/` module —
// there is none yet, and the attempt record below is planted with plain
// `fs.writeFile` at the literal path the design note names
// (`<git-common-dir>/rig-runner/attempts/<item>.json`), independent of
// whatever production code eventually writes it.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const queueDir = path.join(scriptsDir, 'queue');

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'preflight.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

// Controller decision D1's independent oracle: the closed vocabulary a held
// item's cause is checked against lives in `core.mjs`, never in `index.mjs`
// (the module under test) — so this cannot be satisfied by `index.mjs`
// inventing a cause string that merely looks named.
const { SKIP_CAUSES } = (await import(pathToFileURL(path.join(queueDir, 'core.mjs')).href)) as {
  SKIP_CAUSES: readonly string[];
};

const runNode = (
  script: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; out: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { cwd, env }, (error, stdout, stderr) => {
      resolve({
        code: error ? ((error as { code?: number }).code ?? 1) : 0,
        stdout,
        out: stdout + stderr,
      });
    });
  });

const runCli = (args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  runNode(path.join(queueDir, 'index.mjs'), args, cwd, env);

const git = async (args: string[], cwd: string): Promise<void> => {
  const result = await new Promise<{ code: number; out: string }>((resolve) => {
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
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.out}`);
};

const seedContract = async (dir: string): Promise<void> => {
  await mkdir(path.join(dir, '.rig'), { recursive: true });
  await writeFile(
    path.join(dir, '.rig', 'revalidation.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      detection: {
        mode: 'pull',
        sources: ['run-state', 'journal'],
        acceptedLatency: '24h',
        push: false,
      },
      pairedFacts: [],
    })}\n`,
  );
  await git(['init', '-q', '-b', 'master'], dir);
  await git(['add', '.rig/revalidation.json'], dir);
  await git(['commit', '-q', '-m', 'seed contract'], dir);
};

/**
 * An issue in the shape the Jira REST search returns. `key` is its own
 * parameter — never folded into an override object and spread into
 * `fields`, which carries no `key` field at all. (An earlier version of this
 * fixture did exactly that: every issue it built kept the same top-level
 * `key` regardless of what the caller passed.)
 */
const jiraIssue = (key: string, created = '2026-07-01T00:00:00.000+0000') => ({
  key,
  fields: {
    summary: 'add a route',
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    labels: ['ready'],
    priority: null,
    created,
    issuelinks: [],
  },
});

/**
 * A queue backed by the jira adapter run OFFLINE (`options.issues`), exactly
 * as `test/template/queue-revalidation.test.ts` sets it up — no credential
 * and no network needed, and `next` still runs its full claim/revalidation
 * path (the thing this file proves the attempt-record refusal happens
 * *before*).
 */
const jiraProject = async (
  issues: Array<Record<string, unknown>>,
): Promise<{ dir: string; configPath: string; env: NodeJS.ProcessEnv }> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'runner-refusal-'));
  await seedContract(dir);
  await mkdir(path.join(dir, '.claude'), { recursive: true });
  const configPath = path.join(dir, '.claude', 'queue.json');
  await writeFile(
    configPath,
    JSON.stringify({ adapter: 'jira', options: { project: 'AR', issues } }),
  );
  return { dir, configPath, env: withoutGitLocation() };
};

/** The literal store path the design note names — never imported from production. */
const attemptRecordPath = (repoDir: string, item: string): string =>
  path.join(repoDir, '.git', 'rig-runner', 'attempts', `${item}.json`);

const plantAttemptRecord = async (repoDir: string, item: string): Promise<void> => {
  const file = attemptRecordPath(repoDir, item);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      token: 'deadbeef',
      item,
      baseSha: 'x',
      branch: 'runner/x',
      worktree: '/tmp/x',
    }),
  );
};

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

describe('RP-618 refusal 2 — queue/index.mjs next refuses an item with an attempt record, before the SELECT write', () => {
  it('skips the item an attempt record names — never AR-1, and never its SELECT write', async () => {
    const { dir, configPath, env } = await jiraProject([
      jiraIssue('AR-1', '2026-07-01T00:00:00.000+0000'),
      jiraIssue('AR-2', '2026-07-02T00:00:00.000+0000'),
    ]);
    tempRoots.push(dir);

    // Sanity check on the fixture itself: two distinct ids, before the
    // attempt record enters the picture at all.
    const listed = await runCli(['list', '--json', '--config', configPath], dir, env);
    const listedIds = (JSON.parse(listed.stdout) as { tickets: Array<{ id: string }> }).tickets.map(
      (t) => t.id,
    );
    expect(listedIds.sort(), listed.out).toEqual(['AR-1', 'AR-2']);

    await plantAttemptRecord(dir, 'AR-1');

    const { stdout, out } = await runCli(['next', '--json', '--config', configPath], dir, env);
    const result = JSON.parse(stdout) as { ticket: { id: string } | null };

    // The spec says "refuses", not "skips to the next eligible one" — this
    // pins only the refusal itself, not whatever the rest of selection does
    // once AR-1 is out of the running.
    expect(result.ticket?.id, out).not.toBe('AR-1');
    // The SELECT write — the durable claim baseline — never touched it.
    expect(existsSync(path.join(dir, '.rig', 'claims', 'AR-1.json'))).toBe(false);
  });

  it('control: with no attempt record present, AR-1 selects normally', async () => {
    const { dir, configPath, env } = await jiraProject([
      jiraIssue('AR-1', '2026-07-01T00:00:00.000+0000'),
      jiraIssue('AR-2', '2026-07-02T00:00:00.000+0000'),
    ]);
    tempRoots.push(dir);
    // no plantAttemptRecord call — AR-1 carries no record at all

    const { code, stdout, out } = await runCli(
      ['next', '--json', '--config', configPath],
      dir,
      env,
    );
    expect(code, out).toBe(0);
    const result = JSON.parse(stdout) as { ticket: { id: string } | null };
    expect(result.ticket?.id).toBe('AR-1');
    expect(existsSync(path.join(dir, '.rig', 'claims', 'AR-1.json'))).toBe(true);
  });
});

describe('RP-618 regression — with no store present at all, the 1.x selector behaves exactly as today', () => {
  it('selects normally when `<git-common-dir>/rig-runner/` does not exist', async () => {
    const { dir, configPath, env } = await jiraProject([jiraIssue('AR-1')]);
    tempRoots.push(dir);
    expect(existsSync(path.join(dir, '.git', 'rig-runner'))).toBe(false);

    const { code, stdout, out } = await runCli(
      ['next', '--json', '--config', configPath],
      dir,
      env,
    );
    expect(code, out).toBe(0);
    const result = JSON.parse(stdout) as { ticket: { id: string } | null };
    expect(result.ticket?.id).toBe('AR-1');
    expect(existsSync(path.join(dir, '.rig', 'claims', 'AR-1.json'))).toBe(true);
  });
});

// Controller decision D1: an attempt record on the item `next` picked SKIPS
// that item with a NAMED cause and continues to the next eligible candidate.
// Today's code instead nulls the WHOLE selection (`result.ticket = null`)
// even though AR-2 carries no record at all, and the skip cause it writes
// (`'runner-owned'`) is not in `SKIP_CAUSES`, so the stop line reads "held by
// an unnamed filter" — core.mjs's own fallback for a cause it does not
// recognise (see `core.mjs`'s `partitionSkipped`).
describe('RP-618 controller decision D1 — an attempt record skips only that item, never the whole selection', () => {
  it('AR-1 carries the attempt record and is skipped with a cause core.mjs recognises; AR-2 is selected', async () => {
    const { dir, configPath, env } = await jiraProject([
      jiraIssue('AR-1', '2026-07-01T00:00:00.000+0000'),
      jiraIssue('AR-2', '2026-07-02T00:00:00.000+0000'),
    ]);
    tempRoots.push(dir);
    await plantAttemptRecord(dir, 'AR-1');

    const { stdout, out } = await runCli(['next', '--json', '--config', configPath], dir, env);
    const result = JSON.parse(stdout) as {
      ticket: { id: string } | null;
      skipped: Array<{ id: string; causes?: string[] }>;
    };

    // The whole selection is never nulled while an eligible candidate remains.
    expect(result.ticket?.id, out).toBe('AR-2');
    // The held item's cause is one core.mjs's own closed vocabulary knows —
    // never the unrecognised string that reads as "an unnamed filter".
    const heldSkip = result.skipped.find((s) => s.id === 'AR-1');
    expect(heldSkip, out).toBeDefined();
    expect(
      (heldSkip?.causes ?? []).some((cause) => SKIP_CAUSES.includes(cause)),
      out,
    ).toBe(true);
  });
});

// Controller decision D2: refusal 2 is inert ONLY when the attempts
// directory itself is absent (ENOENT/ENOTDIR). Any other failure to read the
// store — including `commonDirOf` raising (dubious ownership, a git too old
// for `--path-format`, a broken binary) — HOLDS `next` rather than reading
// "could not look" as "nothing to see". Today's bare `catch { hasAttemptRecord
// = false; }` (queue/index.mjs) does the opposite: it selects and claims the
// item regardless.
describe('RP-618 gate-round-1 blocker — an unreadable attempts directory is not read as "no store"', () => {
  it('an unreadable attempts directory holds next rather than selecting as if no record existed', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { dir, configPath, env } = await jiraProject([jiraIssue('AR-1')]);
    tempRoots.push(dir);
    await plantAttemptRecord(dir, 'AR-1');
    const attemptsDir = path.dirname(attemptRecordPath(dir, 'AR-1'));

    try {
      await chmod(attemptsDir, 0o000);
      const { stdout, out } = await runCli(['next', '--json', '--config', configPath], dir, env);
      const result = JSON.parse(stdout) as { ticket: { id: string } | null };
      // An attempts directory that cannot be read is never read as "no
      // store" (D2's own reading of a failure resolving the store) — AR-1 is
      // held, not selected and not claimed.
      expect(result.ticket?.id, out).not.toBe('AR-1');
      expect(existsSync(path.join(dir, '.rig', 'claims', 'AR-1.json'))).toBe(false);
      expect(out).toMatch(/attempt|resolved|store/i);
    } finally {
      await chmod(attemptsDir, 0o700);
    }
  });
});

describe('RP-618 controller decision D2 — a git failure resolving the store HOLDS next, never selects', () => {
  it('commonDirOf raising (dubious ownership) holds AR-1 rather than selecting and claiming it', async () => {
    const { dir, configPath, env } = await jiraProject([jiraIssue('AR-1')]);
    tempRoots.push(dir);

    const stub = await stubCommand(
      'git',
      // Every invocation of the stub answers "dubious ownership", exactly the
      // failure `checkout.mjs`'s own docstring names as one `commonDirOf`
      // must raise rather than silently answer as "no store".
      'process.stderr.write("fatal: detected dubious ownership in repository at \'/work\'\\n"); return { exitCode: 128 };',
    );
    try {
      const { stdout, out } = await runCli(['next', '--json', '--config', configPath], dir, {
        ...env,
        ...stub.env,
      });
      const result = JSON.parse(stdout) as { ticket: { id: string } | null };
      // A store that could not be resolved is never read as "no store" — the
      // item is held, never selected (and so never claimed).
      expect(result.ticket?.id, out).not.toBe('AR-1');
      expect(existsSync(path.join(dir, '.rig', 'claims', 'AR-1.json'))).toBe(false);
    } finally {
      stub.restore();
    }
  });
});

// code-reviewer round-2 finding N1 (`queue/index.mjs:1188`): the bare
// `catch {}` around `attemptRecordPathOf(commonDirOf(claimRoot), id)` cannot
// tell a `commonDirOf` failure (git cannot even be asked) apart from the id
// itself being invalid — both land in `heldByInvalidId`, so a genuinely
// broken store is reported with the WRONG reason ("this id is not a valid
// runner attempt-store key") for ids that are perfectly valid. Independent
// oracle: the assertion checks the literal reason text `index.mjs` writes
// for each cause, never a cause this test invents.
describe('RP-618 gate-round-2 blocker N1 — a commonDirOf failure is reported as a store failure, never the invalid-id reason', () => {
  it('holds next on a commonDirOf failure, and valid ids AR-1/AR-2 are never reported as an invalid attempt-store key', async () => {
    const { dir, configPath, env } = await jiraProject([
      jiraIssue('AR-1', '2026-07-01T00:00:00.000+0000'),
      jiraIssue('AR-2', '2026-07-02T00:00:00.000+0000'),
    ]);
    tempRoots.push(dir);

    const stub = await stubCommand(
      'git',
      'process.stderr.write("fatal: detected dubious ownership in repository at \'/work\'\\n"); return { exitCode: 128 };',
    );
    try {
      const { stdout, out } = await runCli(['next', '--json', '--config', configPath], dir, {
        ...env,
        ...stub.env,
      });
      const result = JSON.parse(stdout) as {
        ticket: { id: string } | null;
        skipped: Array<{ id: string; reason?: string }>;
      };
      expect(result.ticket, out).toBeNull();
      // Neither AR-1 nor AR-2 is an invalid id — a commonDirOf failure must
      // never be reported with the reason meant for a malformed id, on
      // either of them.
      for (const skip of result.skipped) {
        expect(skip.reason, out).not.toMatch(/not a valid runner attempt-store key/);
      }
      // Independent oracle for the store-failure reason: git's own stderr
      // text (not a string this test invents) must surface somewhere in the
      // report.
      expect(
        result.skipped.some((skip) => /dubious ownership/i.test(skip.reason ?? '')),
        out,
      ).toBe(true);
    } finally {
      stub.restore();
    }
  });
});

// security-scanner round-2 finding N1 (`queue/checkout.mjs:124`): a git too
// old to know `--path-format=absolute` passes the unknown flag through to
// stdout and exits 0, so `commonDirOf` sees a truthy, multi-line, RELATIVE
// string and happily `resolve()`s it against `process.cwd()` instead of
// throwing — refusal 2 then goes inert (ENOENT on the bogus path reads as
// "no record") exactly where `index.mjs`'s own comments claim this case
// HOLDS. Independent oracle: `commonDirOf` is called directly (never through
// `next`'s own JSON) and checked with a plain `toThrow()`.
describe('RP-618 gate-round-2 blocker N1 (security) — commonDirOf accepts a non-absolute, multi-line git answer', () => {
  it('a PATH-stubbed git that echoes --path-format=absolute and prints a relative, multi-line path makes commonDirOf throw', async () => {
    const { commonDirOf } = (await import(
      pathToFileURL(path.join(queueDir, 'checkout.mjs')).href
    )) as { commonDirOf: (cwd: string) => string };

    const stub = await stubCommand(
      'git',
      'process.stdout.write("--path-format=absolute\\n.git\\n"); return { exitCode: 0 };',
    );
    try {
      // Core of the finding: old git's pass-through answer must not resolve
      // silently — it must be rejected as not a single absolute line.
      expect(() => commonDirOf(process.cwd())).toThrow();
    } finally {
      stub.restore();
    }
  });

  // The fixture's own `git init`/`commit` (`jiraProject` -> `seedContract`)
  // must run with a REAL git, before the stub goes on PATH — a `-c`-prefixed
  // invocation under the stub is answered by node itself, never the handler
  // (`stub-command.ts`'s own documented limit), so building the repo under
  // the stub would silently build no repo at all. This mirrors the ordering
  // the existing D2 test above already uses for the same reason.
  it('next holds rather than treating the store as absent when git echoes the unknown flag back', async () => {
    const { dir, configPath, env } = await jiraProject([jiraIssue('AR-1')]);
    tempRoots.push(dir);

    const stub = await stubCommand(
      'git',
      'process.stdout.write("--path-format=absolute\\n.git\\n"); return { exitCode: 0 };',
    );
    try {
      const { stdout, out } = await runCli(['next', '--json', '--config', configPath], dir, {
        ...env,
        ...stub.env,
      });
      const result = JSON.parse(stdout) as { ticket: { id: string } | null };
      // The regression this enables: `next` must hold AR-1 rather than
      // reading the bogus resolved path's ENOENT as "no attempt record".
      expect(result.ticket?.id, out).not.toBe('AR-1');
      expect(existsSync(path.join(dir, '.rig', 'claims', 'AR-1.json'))).toBe(false);
    } finally {
      stub.restore();
    }
  });
});

describe('RP-618 gate-round-1 blocker — a ticket id unusable as a store path key never crashes next', () => {
  it('a ticket id that is not a valid attempt id is never joined into a store path and does not crash next', async () => {
    const { dir, configPath, env } = await jiraProject([
      // Earlier creation date than the valid item, so an ordinary selection
      // (ignoring the id problem) would pick this one first — pinning that
      // the id's own invalidity, not mere ordering, is what holds it.
      jiraIssue('../../evil', '2026-07-01T00:00:00.000+0000'),
      jiraIssue('AR-1', '2026-07-02T00:00:00.000+0000'),
    ]);
    tempRoots.push(dir);

    const { code, stdout, out } = await runCli(
      ['next', '--json', '--config', configPath],
      dir,
      env,
    );
    // Today this crashes with an uncaught "claim record: unusable ticket id"
    // thrown from claim-records.mjs; `next` must instead hold the unusable
    // id and exit cleanly.
    expect(code, out).toBe(0);
    const result = JSON.parse(stdout) as { ticket: { id: string } | null };
    expect(result.ticket?.id, out).not.toBe('../../evil');
    // The other eligible item is still selectable.
    expect(result.ticket?.id, out).toBe('AR-1');
  });
});
