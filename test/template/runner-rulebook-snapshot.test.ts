import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-685 round 2 (security finding) — `snapshotRunnerScripts(root)` must
 * watch the WHOLE protected set, not a hand-picked subset: every
 * `RULEBOOK_PREFIXES` entry (`.claude/scripts/unattended-flag.mjs`), plus the
 * shared git config it already reads. `snapshotRunnerScripts` is exported for
 * this file to call directly; today it is not, so every test below fails on
 * that ground alone.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const runnerModuleUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'runner.mjs',
  ),
).href;
const unattendedFlagModuleUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'unattended-flag.mjs',
  ),
).href;
const loadRunner = () => import(runnerModuleUrl);
const loadUnattendedFlag = () => import(unattendedFlagModuleUrl);

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const initRepo = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-rulebook-snapshot-'));
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
};

const writeAt = async (root: string, relPath: string, content: string) => {
  const full = path.join(root, relPath);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
};

/**
 * One representative file per `RULEBOOK_PREFIXES` entry — a hand-written
 * list, deliberately a second copy rather than a derivation from the
 * production constant, so the correspondence check below can tell the two
 * apart. Keep this in exact correspondence with `RULEBOOK_PREFIXES`.
 */
const PREFIX_TO_REPRESENTATIVE_PATH: Record<string, string> = {
  '.agents/': '.agents/skills/x/SKILL.md',
  '.claude/.rig-manifest.json': '.claude/.rig-manifest.json',
  '.claude/doctor-exemptions.json': '.claude/doctor-exemptions.json',
  '.claude/runner.json': '.claude/runner.json',
  '.claude/subagent-routing.json': '.claude/subagent-routing.json',
  '.claude/agents/': '.claude/agents/a.md',
  '.claude/CLAUDE.md': '.claude/CLAUDE.md',
  '.claude/hooks/': '.claude/hooks/h.mjs',
  '.claude/settings.json': '.claude/settings.json',
  '.claude/queue.json': '.claude/queue.json',
  '.claude/queue.board': '.claude/queue.board',
  '.claude/scripts/': '.claude/scripts/s.mjs',
  '.claude/rules/': '.claude/rules/r.md',
  '.claude/skills/': '.claude/skills/k/SKILL.md',
  '.codex/': '.codex/config.toml',
  '.opencode/': '.opencode/plugins/p/index.js',
  'AGENTS.md': 'AGENTS.md',
  'CLAUDE.md': 'CLAUDE.md',
  '.rig/revalidation.json': '.rig/revalidation.json',
};

describe('RP-685 round 2 — snapshotRunnerScripts watches every RULEBOOK_PREFIXES entry', () => {
  for (const [prefix, relPath] of Object.entries(PREFIX_TO_REPRESENTATIVE_PATH)) {
    it(`modifying ${relPath} (prefix ${prefix}) changes the digest`, async () => {
      const { snapshotRunnerScripts } = await loadRunner();
      const root = await initRepo();
      await writeAt(root, relPath, 'before\n');

      const before = await snapshotRunnerScripts(root);
      await writeAt(root, relPath, 'after\n');
      const after = await snapshotRunnerScripts(root);

      expect(after.digest).not.toBe(before.digest);
    });

    it(`creating ${relPath} (prefix ${prefix}) when it was absent changes the digest`, async () => {
      const { snapshotRunnerScripts } = await loadRunner();
      const root = await initRepo();

      const before = await snapshotRunnerScripts(root);
      await writeAt(root, relPath, 'freshly created\n');
      const after = await snapshotRunnerScripts(root);

      expect(after.digest).not.toBe(before.digest);
    });
  }
});

describe('RP-685 round 2 — snapshotRunnerScripts correspondence with RULEBOOK_PREFIXES', () => {
  it('every imported RULEBOOK_PREFIXES entry is covered by exactly one representative test path', async () => {
    const { RULEBOOK_PREFIXES } = await loadUnattendedFlag();
    const covered = Object.keys(PREFIX_TO_REPRESENTATIVE_PATH);

    for (const prefix of RULEBOOK_PREFIXES as string[]) {
      expect(
        covered,
        `RULEBOOK_PREFIXES entry ${prefix} has no representative test path`,
      ).toContain(prefix);
    }
    expect(covered.length).toBe((RULEBOOK_PREFIXES as string[]).length);
  });

  it('every representative test path names an imported RULEBOOK_PREFIXES entry and falls under it', async () => {
    const { RULEBOOK_PREFIXES } = await loadUnattendedFlag();
    const imported = new Set(RULEBOOK_PREFIXES as string[]);

    for (const [prefix, relPath] of Object.entries(PREFIX_TO_REPRESENTATIVE_PATH)) {
      expect(
        imported,
        `test path ${relPath} names ${prefix}, which RULEBOOK_PREFIXES does not have`,
      ).toContain(prefix);
      const underPrefix = prefix.endsWith('/') ? relPath.startsWith(prefix) : relPath === prefix;
      expect(underPrefix, `${relPath} does not fall under its own declared prefix ${prefix}`).toBe(
        true,
      );
    }
  });
});

describe('RP-685 round 2 — snapshotRunnerScripts controls', () => {
  it('gives an equal digest for an unchanged root', async () => {
    const { snapshotRunnerScripts } = await loadRunner();
    const root = await initRepo();
    await writeAt(root, '.claude/scripts/s.mjs', 'unchanged\n');

    const first = await snapshotRunnerScripts(root);
    const second = await snapshotRunnerScripts(root);

    expect(second.digest).toBe(first.digest);
  });

  it('does not change when a file is added under .claude/worktrees/', async () => {
    const { snapshotRunnerScripts } = await loadRunner();
    const root = await initRepo();

    const before = await snapshotRunnerScripts(root);
    await writeAt(
      root,
      path.join('.claude', 'worktrees', 'x', 'bar.txt'),
      'attempt worktree content\n',
    );
    const after = await snapshotRunnerScripts(root);

    expect(after.digest).toBe(before.digest);
  });

  it('does not change when a file is added under .claude/runs/', async () => {
    const { snapshotRunnerScripts } = await loadRunner();
    const root = await initRepo();

    const before = await snapshotRunnerScripts(root);
    await writeAt(root, path.join('.claude', 'runs', 'x', 'trace.json'), '{"ok":true}\n');
    const after = await snapshotRunnerScripts(root);

    expect(after.digest).toBe(before.digest);
  });
});

describe('RP-685 round 2 — snapshotRunnerScripts byte ceiling', () => {
  it('throws before reading a watched file larger than the per-snapshot byte ceiling', async () => {
    const { snapshotRunnerScripts } = await loadRunner();
    const root = await initRepo();
    const MAX_RUNNER_SCRIPT_BYTES = 200 * 1024 * 1024;
    const bigFile = path.join(root, '.claude', 'scripts', 'big.mjs');
    await mkdir(path.dirname(bigFile), { recursive: true });
    await writeFile(bigFile, '');
    // A sparse file: the filesystem need not allocate real data for the hole,
    // only its logical size grows — no 200 MiB of real content is written.
    await truncate(bigFile, MAX_RUNNER_SCRIPT_BYTES + 1);

    expect(() => snapshotRunnerScripts(root)).toThrow(/refusing to hash more than/);
  });
});
