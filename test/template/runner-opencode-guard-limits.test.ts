import { chmod, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';
import { modeBitsDeny, skipUnless } from '../helpers/env.js';

/**
 * RP-680 round 2 (code review, "resolveGuardedPaths fail-closed untested")
 * — `resolveGuardedPaths` in `opencode-guard.mjs` has three fail-closed
 * bounds (more than `MAX_GUARDED_IMPORT_FILES` files, a guard script over
 * `MAX_GUARDED_IMPORT_FILE_BYTES`, an unreadable/missing wired script) with
 * no test of its own — the review's own mutation probe found all three
 * mutated away together still leaves the whole suite green. Each test below
 * mutates a FRESH copy of the real `.claude` tree (never the repository's
 * own `templates/agent-os/universal`) so the real `settings.json` wiring
 * this module reads is exercised, not a hand-built stand-in.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const moduleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs'),
).href;
const load = () => import(moduleUrl);

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const buildCheckout = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'rig-opencode-guarded-paths-'));
  roots.push(root);
  const checkoutDir = path.join(root, 'checkout');
  await cp(path.join(universal, '.claude'), path.join(checkoutDir, '.claude'), { recursive: true });
  return checkoutDir;
};

const settingsPath = (checkoutDir: string) => path.join(checkoutDir, '.claude', 'settings.json');

const addBashHook = async (checkoutDir: string, command: string): Promise<void> => {
  const settings = JSON.parse(await readFile(settingsPath(checkoutDir), 'utf8'));
  const bashEntry = settings.hooks.PreToolUse.find((entry: { matcher?: string }) =>
    (entry.matcher ?? '').split('|').includes('Bash'),
  );
  bashEntry.hooks.push({ type: 'command', command });
  await writeFile(settingsPath(checkoutDir), JSON.stringify(settings, null, 2), 'utf8');
};

describe('RP-680 — resolveGuardedPaths refuses, returning null, past the file-count bound', () => {
  it('a guard script statically importing more than the file cap worth of sibling modules returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    // 70 trivial sibling modules — comfortably past MAX_GUARDED_IMPORT_FILES
    // (64) however many files the shipped guard chain already visits on its
    // own.
    const importLines: string[] = [];
    for (let i = 0; i < 70; i += 1) {
      await writeFile(
        path.join(hooksDir, `fixture-dep-${i}.mjs`),
        '// trivial fixture dep\n',
        'utf8',
      );
      importLines.push(`import './fixture-dep-${i}.mjs';`);
    }
    await writeFile(
      path.join(hooksDir, 'fixture-many-imports.mjs'),
      `${importLines.join('\n')}\n`,
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-many-imports.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });
});

describe('RP-680 — resolveGuardedPaths refuses, returning null, past the per-file size bound', () => {
  it('a wired guard script whose own file is over the size cap returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    // 256 * 1024 is the production cap (MAX_GUARDED_IMPORT_FILE_BYTES); one
    // byte over it, as a single padding comment line, never executed.
    const padding = `// ${'x'.repeat(256 * 1024 + 1)}\n`;
    await writeFile(path.join(hooksDir, 'fixture-huge-guard.mjs'), padding, 'utf8');
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-huge-guard.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });
});

describe('RP-680 — resolveGuardedPaths refuses, returning null, when a wired script cannot be read', () => {
  it('a wired guard script with no file on disk returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    // `fixture-missing-guard.mjs` is parseable as a hook command, but no
    // such file is ever created under .claude/hooks — statSync fails and
    // the whole resolution must fail closed rather than silently omit it.
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-missing-guard.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });

  // A file that EXISTS (statSync succeeds) but cannot be opened for
  // reading isolates the `readFileSync` catch alone — a missing file, by
  // contrast, fails `statSync` first and never even reaches this one, so
  // disabling only this catch would leave a missing-file test green by
  // coincidence (the `statSync` catch right above it still answers null).
  it('a wired guard script that exists but cannot be read (permission denied) returns null', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hookPath = path.join(checkoutDir, '.claude', 'hooks', 'fixture-unreadable-guard.mjs');
    await writeFile(hookPath, '// unreadable fixture guard\n', 'utf8');
    await chmod(hookPath, 0o000);
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-unreadable-guard.mjs"',
    );

    try {
      expect(resolveGuardedPaths(checkoutDir)).toBeNull();
    } finally {
      // Restored before the fixture's own cleanup removes the directory —
      // an unreadable-by-everyone file left behind is otherwise a nuisance
      // for whatever deletes this temp tree afterward.
      await chmod(hookPath, 0o644);
    }
  });
});

describe('RP-689 — resolveGuardedPaths follows every re-export form', () => {
  it('export {...} from, export * from, and export * as ns from are each followed, including a module one of them imports', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    await writeFile(
      path.join(hooksDir, 'fixture-reexport-named-dep.mjs'),
      '// transitively imported by fixture-reexport-named.mjs\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-reexport-named.mjs'),
      "import './fixture-reexport-named-dep.mjs';\nexport const namedReexportTarget = true;\n",
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-reexport-star.mjs'),
      '// exported via export * from\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-reexport-star-as.mjs'),
      '// exported via export * as ns from\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-reexports.mjs'),
      [
        "export { namedReexportTarget } from './fixture-reexport-named.mjs';",
        "export * from './fixture-reexport-star.mjs';",
        "export * as ns from './fixture-reexport-star-as.mjs';",
        '',
      ].join('\n'),
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-reexports.mjs"',
    );

    const result = resolveGuardedPaths(checkoutDir);

    expect(result).toEqual(
      expect.arrayContaining([
        '.claude/hooks/fixture-reexports.mjs',
        '.claude/hooks/fixture-reexport-named.mjs',
        '.claude/hooks/fixture-reexport-named-dep.mjs',
        '.claude/hooks/fixture-reexport-star.mjs',
        '.claude/hooks/fixture-reexport-star-as.mjs',
      ]),
    );
  });
});

describe('RP-689 — resolveGuardedPaths follows every dynamic import() form', () => {
  it('a single-quoted, a double-quoted, and a whitespace/line-broken dynamic import() are each followed', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    await writeFile(
      path.join(hooksDir, 'fixture-dynamic-single.mjs'),
      '// dynamically imported, single-quoted\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-dynamic-double.mjs'),
      '// dynamically imported, double-quoted\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-dynamic-broken.mjs'),
      '// dynamically imported, with whitespace and a line break inside the parentheses\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-dynamic-imports.mjs'),
      [
        "await import('./fixture-dynamic-single.mjs');",
        'await import("./fixture-dynamic-double.mjs");',
        'await import(',
        "  './fixture-dynamic-broken.mjs'",
        ');',
        '',
      ].join('\n'),
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-dynamic-imports.mjs"',
    );

    const result = resolveGuardedPaths(checkoutDir);

    expect(result).toEqual(
      expect.arrayContaining([
        '.claude/hooks/fixture-dynamic-imports.mjs',
        '.claude/hooks/fixture-dynamic-single.mjs',
        '.claude/hooks/fixture-dynamic-double.mjs',
        '.claude/hooks/fixture-dynamic-broken.mjs',
      ]),
    );
  });
});

describe('RP-689 — resolveGuardedPaths still follows every existing static import form', () => {
  it('named, multi-line named, default, namespace and bare side-effect imports each resolve to their target', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    await writeFile(
      path.join(hooksDir, 'fixture-static-named.mjs'),
      'export const namedTarget = true;\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-static-multiline.mjs'),
      'export const a = 1;\nexport const b = 2;\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-static-default.mjs'),
      'export default 1;\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-static-namespace.mjs'),
      'export const c = 3;\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-static-sideeffect.mjs'),
      '// side-effect only\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-static-forms.mjs'),
      [
        "import { namedTarget } from './fixture-static-named.mjs';",
        'import {',
        '  a,',
        '  b,',
        "} from './fixture-static-multiline.mjs';",
        "import defaultTarget from './fixture-static-default.mjs';",
        "import * as ns from './fixture-static-namespace.mjs';",
        "import './fixture-static-sideeffect.mjs';",
        '',
      ].join('\n'),
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-static-forms.mjs"',
    );

    const result = resolveGuardedPaths(checkoutDir);

    expect(result).toEqual(
      expect.arrayContaining([
        '.claude/hooks/fixture-static-forms.mjs',
        '.claude/hooks/fixture-static-named.mjs',
        '.claude/hooks/fixture-static-multiline.mjs',
        '.claude/hooks/fixture-static-default.mjs',
        '.claude/hooks/fixture-static-namespace.mjs',
        '.claude/hooks/fixture-static-sideeffect.mjs',
      ]),
    );
  });
});

describe('RP-689 — resolveGuardedPaths never follows a bare or node: specifier reached through a new import form', () => {
  it('a bare export * from and a node: dynamic import() are skipped, while a relative one of each is still followed', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');

    await writeFile(
      path.join(hooksDir, 'fixture-bareguard-reexport-ok.mjs'),
      '// a real relative re-export target\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-bareguard-dynamic-ok.mjs'),
      '// a real relative dynamic import target\n',
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'fixture-bareguard.mjs'),
      [
        "export * from './fixture-bareguard-reexport-ok.mjs';",
        "export * from 'left-pad';",
        "await import('./fixture-bareguard-dynamic-ok.mjs');",
        "await import('node:fs');",
        '',
      ].join('\n'),
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-bareguard.mjs"',
    );

    const result = resolveGuardedPaths(checkoutDir);

    expect(result).not.toBeNull();
    expect(result).toEqual(
      expect.arrayContaining([
        '.claude/hooks/fixture-bareguard.mjs',
        '.claude/hooks/fixture-bareguard-reexport-ok.mjs',
        '.claude/hooks/fixture-bareguard-dynamic-ok.mjs',
      ]),
    );
    for (const entry of result ?? []) {
      expect(entry.endsWith('left-pad')).toBe(false);
      expect(entry.endsWith('node:fs')).toBe(false);
    }
  });
});

describe('RP-689 — resolveGuardedPaths fails closed when a new import form names a missing file', () => {
  it('a relative export * from target with no file on disk returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    await writeFile(
      path.join(checkoutDir, '.claude', 'hooks', 'fixture-missing-reexport.mjs'),
      "export * from './fixture-missing-reexport-target.mjs';\n",
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-missing-reexport.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });

  it('a relative dynamic import() target with no file on disk returns null', async () => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    await writeFile(
      path.join(checkoutDir, '.claude', 'hooks', 'fixture-missing-dynamic.mjs'),
      "await import('./fixture-missing-dynamic-target.mjs');\n",
      'utf8',
    );
    await addBashHook(
      checkoutDir,
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-missing-dynamic.mjs"',
    );

    expect(resolveGuardedPaths(checkoutDir)).toBeNull();
  });
});

describe('RP-689 — what the specifier scan does not see', () => {
  const resolveWith = async (content: string) => {
    const { resolveGuardedPaths } = await load();
    const checkoutDir = await buildCheckout();
    await writeFile(path.join(checkoutDir, '.claude', 'hooks', 'fixture-limit.mjs'), content);
    await addBashHook(checkoutDir, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-limit.mjs"');
    return resolveGuardedPaths(checkoutDir);
  };

  it.each([
    ['a computed specifier', 'await import(name);'],
    ['a comment before the quote', "export * from /* c */ './fixture-unseen.mjs';"],
    ['an escaped specifier', "import '.\\/fixture-unseen.mjs';"],
    ['an absolute path or URL', "import 'file:///fixture-unseen.mjs';"],
    ['a bare name', "import 'pkg/fixture-unseen.mjs';"],
    ['a loader under another name', "load('./fixture-unseen.mjs');"],
  ])('%s is not seen', async (_name, line) => {
    const result = await resolveWith(`${line}\n`);
    expect(result).toContain('.claude/hooks/fixture-limit.mjs');
    expect(result?.filter((p: string) => p.includes('unseen'))).toEqual([]);
  });

  it.each([
    ['after a string ending in "import"', "const k = 'import'; import './TARGET';"],
    ['after a string ending in "from"', "const k = 'taken from'; import { x } from './TARGET';"],
    ['in backticks', 'await import(`./TARGET`);'],
    ['through require()', "require('./TARGET');"],
  ])('a specifier %s is followed', async (_name, line) => {
    const spare = 'lib/fixture-followed.mjs';
    const checkoutDir = await buildCheckout();
    const hooks = path.join(checkoutDir, '.claude', 'hooks');
    await writeFile(path.join(hooks, spare), '// target\n');
    await writeFile(path.join(hooks, 'fixture-form.mjs'), `${line.replace('TARGET', spare)}\n`);
    await addBashHook(checkoutDir, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-form.mjs"');
    const { resolveGuardedPaths } = await load();
    expect(resolveGuardedPaths(checkoutDir)).toContain(`.claude/hooks/${spare}`);
  });

  it('a "#" specifier returns null', async () => {
    expect(await resolveWith("import '#lib/x.mjs';\n")).toBeNull();
  });

  it('a specifier inside a comment is followed, so one with no file returns null', async () => {
    expect(await resolveWith("// export * from './fixture-unseen.mjs'\n")).toBeNull();
  });
});

describe('RP-689 — resolveGuardedPaths does bounded work against pathological input', () => {
  const sizeCap = 256 * 1024;
  const headroom = 1024; // the settings.json wiring line itself, plus the hooks tree's own files

  const timeFor = async (fixtureName: string, content: string): Promise<number> => {
    const checkoutDir = await buildCheckout();
    await writeFile(path.join(checkoutDir, '.claude', 'hooks', fixtureName), content, 'utf8');
    await addBashHook(checkoutDir, `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${fixtureName}"`);

    const { resolveGuardedPaths } = await load();
    const runs = [1, 2, 3].map(() => {
      const start = process.hrtime.bigint();
      resolveGuardedPaths(checkoutDir);
      return Number(process.hrtime.bigint() - start) / 1e6;
    });
    return Math.min(...runs);
  };

  // Best of three; a quadratic scan of these files takes over a second.
  const boundMs = 500;

  it.each([
    ['repeated "import a " with no quote', 'import a '],
    ['repeated "from" with a whitespace run and no quote', `import a from${' '.repeat(20)}\n`],
    ['repeated unclosed quotes', "from 'a\n"],
    ['repeated "import(" with no quote', 'import( '],
  ])('%s, just under the size cap, resolves within the bound', async (_name, unit) => {
    const content = unit.repeat(Math.floor((sizeCap - headroom) / unit.length));
    expect(await timeFor('fixture-pathological.mjs', content)).toBeLessThan(boundMs);
  });

  it('files that import each other thousands of times resolve within the bound', async () => {
    const checkoutDir = await buildCheckout();
    const hooks = path.join(checkoutDir, '.claude', 'hooks');
    const names = Array.from({ length: 12 }, (_, i) => `fixture-c${i}.mjs`);
    const fill = "from'./fixture-c11.mjs'\n".repeat(10_000);
    const all = names.map((n) => `import './${n}';\n`).join('');
    await Promise.all(names.map((n) => writeFile(path.join(hooks, n), all + fill)));
    await addBashHook(checkoutDir, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-c0.mjs"');
    const { resolveGuardedPaths } = await load();
    const start = process.hrtime.bigint();
    const result = resolveGuardedPaths(checkoutDir);
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(boundMs);
    expect(result).toEqual(expect.arrayContaining(names.map((n) => `.claude/hooks/${n}`)));
  });

  it.each(['from', 'import('])(
    'one whitespace run after "%s" filling the file resolves within the bound',
    async (head) => {
      const content = head + ' '.repeat(sizeCap - headroom);
      expect(await timeFor('fixture-pathological.mjs', content)).toBeLessThan(boundMs);
    },
  );
});

describe('RP-689 — resolveGuardedPaths on the real template tree equals a literal list', () => {
  it('is the settings file plus the 13 real guard/import modules the template tree wires today', async () => {
    const { resolveGuardedPaths } = await load();

    const result = resolveGuardedPaths(universal);

    expect(result).toEqual([
      '.claude/hooks/block-no-verify.mjs',
      '.claude/hooks/guard-bash.mjs',
      '.claude/hooks/guard-rulebook.mjs',
      '.claude/hooks/guard-secret-file.mjs',
      '.claude/hooks/lib/canonical-path.mjs',
      '.claude/hooks/lib/edit-input.mjs',
      '.claude/hooks/lib/hook-input.mjs',
      '.claude/hooks/probity-gate.mjs',
      '.claude/scripts/git-env.mjs',
      '.claude/scripts/lib/secrets.mjs',
      '.claude/scripts/lib/shell-tools.mjs',
      '.claude/scripts/stop-flag.mjs',
      '.claude/scripts/unattended-flag.mjs',
      '.claude/settings.json',
    ]);
  });
});
