import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  IN_REPO_FIXTURE_PREFIXES,
  SCAN_IGNORE_GLOBS,
  SKIPPED_DIRECTORY_NAMES,
  SKIPPED_REPOSITORY_PATHS,
  filesBelow,
  skipsScan,
} from '../helpers/scan-exclusions.mjs';
import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const templateTests = path.dirname(fileURLToPath(import.meta.url));

// RP-155. The `worktree-task` skill puts a session's checkout under
// `.claude/worktrees/<name>/`, and the repository scans in test/template walked
// into it: consistency.test.ts rooted a markdown walk at `.claude/` with only
// `node_modules` excluded, so a sibling checkout's
// `.claude/worktrees/<name>/journal/2026-08.md:311` was reported as THIS repo's
// chain drift — one offence per worktree present. PR #197 carried the lint half
// as a literal `'.claude/worktrees/**'` in eslint.config.mjs, stated there as a
// second copy; test/helpers/scan-exclusions.mjs is the one spelling that
// literal and every walker now take from.

describe('one exclusion list for every repository scan', () => {
  it('names node_modules and .git as skipped wherever they sit, and .claude/worktrees as a skipped subtree', () => {
    expect(SKIPPED_DIRECTORY_NAMES).toEqual(['node_modules', '.git']);
    expect(SKIPPED_REPOSITORY_PATHS).toEqual(['.claude/worktrees']);
    expect(SCAN_IGNORE_GLOBS).toEqual([
      '**/node_modules/**',
      '**/.git/**',
      '.claude/worktrees/**',
      '**/.codex-*/**',
      '**/.prepare-*/**',
      '**/rp371-vitest-worker-probe-*/**',
      '**/.doctor-authority-run-*/**',
    ]);
  });

  // RP-158: a test that must create its fixture inside the checkout names the
  // prefix in test/helpers/in-repo-fixtures.json; every scan and the root lint
  // then skip that transient directory, and only at the repository root.
  it('takes the in-repository fixture prefixes from in-repo-fixtures.json, in its order', async () => {
    const entries = JSON.parse(
      await readFile(path.join(repoRoot, 'test', 'helpers', 'in-repo-fixtures.json'), 'utf8'),
    ) as Array<{ prefix: string }>;
    expect(IN_REPO_FIXTURE_PREFIXES).toEqual(entries.map((entry) => entry.prefix));
  });

  it('skipsScan refuses a transient in-repository fixture at any depth, and nothing that merely starts like one', () => {
    const root = path.join(os.tmpdir(), 'rp158-root');
    expect(skipsScan(root, path.join(root, '.codex-symlink-add-destination-a1b2c3', 'alias'))).toBe(
      true,
    );
    expect(skipsScan(root, path.join(root, '.prepare-test-x9', 'scripts', 'prepare.mjs'))).toBe(
      true,
    );
    expect(
      skipsScan(
        root,
        path.join(
          root,
          'templates',
          'skeleton',
          'node-service',
          'packages',
          'core',
          'src',
          '.codex-gitdir-q1',
          'impure.ts',
        ),
      ),
    ).toBe(true);
    expect(skipsScan(root, path.join(root, '.codex', 'config.toml'))).toBe(false);
    expect(
      skipsScan(
        root,
        path.join(root, 'templates', 'agent-os', 'universal', '.codex', 'hooks.json'),
      ),
    ).toBe(false);
  });

  it('no tracked path carries an in-repository fixture prefix, so the skip hides nothing real', async () => {
    const { stdout } = await promisify(execFile)('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
    });
    const tracked = stdout.split('\0').filter(Boolean);
    const hidden = tracked.filter((file) =>
      file
        .split('/')
        .some((segment) => IN_REPO_FIXTURE_PREFIXES.some((prefix) => segment.startsWith(prefix))),
    );
    expect(hidden).toEqual([]);
  });

  it('skipsScan refuses a worktree path, a nested node_modules, and nothing else', () => {
    // path.join, not string concatenation: on win32 the segments are joined with
    // backslashes, which is exactly the shape the helper has to read.
    const root = path.join(os.tmpdir(), 'rp155-root');

    expect(skipsScan(root, path.join(root, '.claude', 'worktrees', 'x', 'journal', 'a.md'))).toBe(
      true,
    );
    expect(skipsScan(root, path.join(root, '.claude', 'worktrees'))).toBe(true);
    expect(
      skipsScan(root, path.join(root, 'packages', 'cli', 'node_modules', 'y', 'index.js')),
    ).toBe(true);

    expect(skipsScan(root, path.join(root, '.claude', 'scripts', 'queue', 'index.mjs'))).toBe(
      false,
    );
    expect(skipsScan(root, path.join(root, 'journal', '2026-09.md'))).toBe(false);
    expect(
      skipsScan(
        root,
        path.join(root, 'templates', 'agent-os', 'universal', '.claude', 'rules', 'autonomy.md'),
      ),
    ).toBe(false);
  });

  it('filesBelow does not report a file inside a nested checkout under .claude/worktrees/, and still reports its siblings', async () => {
    // Acceptance 1 of the item, on disk: a scratch root OUTSIDE the repository
    // carrying the shape that produced the measured offence.
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'rp155-scan-'));
    try {
      const rules = path.join(scratch, '.claude', 'rules');
      const probe = path.join(scratch, '.claude', 'worktrees', 'probe');
      await mkdir(rules, { recursive: true });
      await mkdir(path.join(probe, 'journal'), { recursive: true });
      await writeFile(path.join(rules, 'keep.md'), '# keep\n');
      // The drifted chain the consistency scan flags — it must not be seen here.
      await writeFile(
        path.join(probe, 'journal', '2026-08.md'),
        'a run once wrote payload → handler → model here\n',
      );
      await writeFile(path.join(probe, 'eslint.config.mjs'), 'export default [];\n');

      const found = await filesBelow(scratch, path.join(scratch, '.claude'), { extension: '.md' });
      const relative = found.map((file: string) =>
        path.relative(scratch, file).split(path.sep).join('/'),
      );

      expect(relative).toContain('.claude/rules/keep.md');
      expect(relative.filter((p: string) => p.startsWith('.claude/worktrees'))).toEqual([]);
    } finally {
      await removeFixture(scratch);
    }
  });

  it('the ESLint ignore globs are the same facts, not a third spelling', () => {
    const derived = [
      ...SKIPPED_DIRECTORY_NAMES.map((name: string) => `**/${name}/**`),
      ...SKIPPED_REPOSITORY_PATHS.map((repoPath: string) => `${repoPath}/**`),
      ...IN_REPO_FIXTURE_PREFIXES.map((prefix: string) => `**/${prefix}*/**`),
    ];
    expect([...SCAN_IGNORE_GLOBS].sort()).toEqual([...derived].sort());
  });
});

describe('the scanners that can reach .claude/ use the shared list, and the rest are recorded', () => {
  it('consistency.test.ts imports filesBelow from the helper and carries no walker of its own', async () => {
    const source = await readFile(path.join(templateTests, 'consistency.test.ts'), 'utf8');
    expect(source).toMatch(/from '\.\.\/helpers\/scan-exclusions\.mjs'/);
    expect(source).not.toMatch(/withFileTypes/);
  });

  it('command-contract.test.ts, which roots under .claude/scripts and .claude/hooks, walks through the helper too', async () => {
    const source = await readFile(path.join(templateTests, 'command-contract.test.ts'), 'utf8');
    expect(source).toMatch(/from '\.\.\/helpers\/scan-exclusions\.mjs'/);
    expect(source).not.toMatch(/withFileTypes/);
  });

  it('eslint.config.mjs takes its ignores from the helper, not from literals', async () => {
    const source = await readFile(path.join(repoRoot, 'eslint.config.mjs'), 'utf8');
    expect(source).toMatch(/scan-exclusions\.mjs/);
    expect(source).not.toContain("'.claude/worktrees/**'");
  });

  // The record below is measured, not remembered. The item's premise — that only
  // consistency.test.ts walked a tree — was false: sixteen files here still call
  // readdir with `withFileTypes: true` or `recursive: true` themselves (the regex
  // tolerates one level of parentheses in the first argument, so a call whose
  // directory is itself a path.join(...) expression counts). Every one of
  // them roots inside templates/, packages/, test/, contracts/, journal/ or a
  // scratch fixture, where a sibling checkout cannot sit, so they are recorded
  // here rather than rewritten; the two that root under THIS repository's
  // `.claude/` — consistency.test.ts at `.claude` itself, command-contract.test.ts
  // at `.claude/scripts` and `.claude/hooks` — walk through the helper and so are
  // absent from the record. The next assertion reads the roots spelled as a
  // path.join of repoRoot with the single-quoted ".claude" segment, alone or
  // followed by one more single-quoted segment — the two spellings its walkers
  // use; a multi-segment, double-quoted or path.resolve root is not read: only
  // consistency.test.ts may root at `.claude` exactly, and nothing may root at
  // `.claude/worktrees`. A new walker added later must either join the recorded
  // list with such a root, or import the helper.
  //
  // The item enumerated twenty-two test/template files that "resolve a path
  // into .claude/" and asked that the twenty-one besides consistency "either use
  // the helper or are shown not to walk a tree at all". The last assertion is
  // that answer, per file: of the twenty-one, command-contract walks and uses
  // the helper; decision-records walks, rooted at templates/agent-os/universal,
  // and is in the record above; the other nineteen open known files and carry
  // no recursive readdir at all. Tree-walkers outside test/template —
  // packages/cli/src/lib/copy-tree.ts (the generator's own copy, with its own
  // node_modules skip), scripts/sync-agent-os.mjs and scripts/sync-codex-adapter.mjs
  // (the composers, under an elevated path), test/e2e/init.test.ts (a generated
  // fixture) — are outside the item's enumeration and this record; none roots
  // at this repository's .claude/.
  it('every other recursive walker in test/template roots outside .claude/, and the list is the record', async () => {
    const RECURSIVE_READDIR =
      /readdir(Sync)?\((?:[^()]|\([^()]*\))*(withFileTypes|recursive): true/;
    const DOT_CLAUDE_ROOT = /path\.join\(repoRoot,\s*'\.claude'(?:,\s*'([^']+)')?\)/g;

    const names = (await readdir(templateTests)).filter((name) => name.endsWith('.test.ts'));
    const walkers: string[] = [];
    const rootedAtDotClaude: string[] = [];
    const rootedUnderDotClaude: Record<string, string[]> = {};
    for (const name of names) {
      const source = await readFile(path.join(templateTests, name), 'utf8');
      if (RECURSIVE_READDIR.test(source)) walkers.push(name);
      for (const match of source.matchAll(DOT_CLAUDE_ROOT)) {
        if (match[1] === undefined) rootedAtDotClaude.push(name);
        else (rootedUnderDotClaude[name] ??= []).push(match[1]);
      }
    }

    expect(walkers.sort()).toEqual([
      'composition.test.ts',
      'correspondence.test.ts',
      'decision-records.test.ts',
      'decision-router.test.ts',
      'discipline-providers.test.ts', // RP-316: walks the template's .claude/scripts and hooks
      'e2e-install-network.test.ts',
      'e2e-pack.test.ts',
      'generator-neutrality.test.ts',
      'gh-child-bound.test.ts', // RP-531: walks the template's own .claude/scripts, not this repo's
      'git-env.test.ts',
      'hash-history.test.ts',
      'invariants.test.ts',
      'journal.test.ts',
      'layers-split.test.ts',
      'no-vendored-plugins.test.ts',
      'platform-skips.test.ts',
      'preflight-authority.test.ts', // RP-343: walks its own temp fixture
      'release-evidence.test.ts',
      'run-journal.test.ts',
      'runner-claude-key-attempt-records.test.ts', // RP-683: walks a private mkdtemp fixture's run dir
      'runner-cli-run-dir.test.ts', // RP-619: walks a private mkdtemp fixture
      'runner-cli.test.ts', // RP-619: recursively reads only a private mkdtemp fixture
      'runner-gate-wiring.test.ts', // walks a private mkdtemp fixture's run dir
      'runner-interrupt.test.ts', // RP-619: inspects a private mkdtemp fixture's attempt directory
      'runner-opencode-key-attempt-records.test.ts', // RP-683: walks a private mkdtemp fixture's run dir
      'runner-opencode-key-diff.test.ts', // walks a private mkdtemp fixture
      'runner-opencode-key-exec.test.ts', // walks a private mkdtemp fixture
      'runner-opencode-key-rotation.test.ts', // RP-683: walks a private mkdtemp fixture's run dir
      'token-report.test.ts',
      'tracker-credentials-correspondence.test.ts',
    ]);
    expect([...new Set(rootedAtDotClaude)]).toEqual(['consistency.test.ts']);
    for (const [name, segments] of Object.entries(rootedUnderDotClaude)) {
      expect(
        segments,
        `${name} roots a path at .claude/${segments.join(', .claude/')}`,
      ).not.toContain('worktrees');
    }

    // The item's own twenty-two, by name, and the answer for each.
    const ITEM_SITES = [
      'codex',
      'command-contract',
      'consistency',
      'content-blind-revalidation',
      'decision-records',
      'dogfood',
      'gate-rounds',
      'guard-hardening',
      'guard-rulebook',
      'owner-directed-revalidation',
      'proposal-asof',
      'queue-board',
      'queue-lifecycle',
      'queue-owner',
      'queue-revalidation',
      'revalidate',
      'revalidate-adapter',
      'revalidation-baseline',
      'revalidation-evidence',
      'self-inflicted-marker',
      'shell-tools',
      'validate-no-secrets',
    ].map((stem) => `${stem}.test.ts`);
    const HELPER_IMPORT = /from '\.\.\/helpers\/scan-exclusions\.mjs'/;
    const usesHelper: string[] = [];
    const walksWithoutHelper: string[] = [];
    for (const name of ITEM_SITES) {
      const source = await readFile(path.join(templateTests, name), 'utf8');
      if (HELPER_IMPORT.test(source)) usesHelper.push(name);
      else if (RECURSIVE_READDIR.test(source)) walksWithoutHelper.push(name);
    }
    expect(usesHelper).toEqual(['command-contract.test.ts', 'consistency.test.ts']);
    expect(walksWithoutHelper).toEqual(['decision-records.test.ts']);
    expect(walkers).toContain('decision-records.test.ts');
  });
});
