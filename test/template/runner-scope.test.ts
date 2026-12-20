import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 S2 (plan section "S2. Scope grammar, import, verify, build",
 * `runner/scope.mjs`) — the zero-dependency glob grammar an operator writes
 * into `runner.json`'s `items[].scope`: literal segments, `*` within one
 * segment, `**` across segments, compared case-folded and NFC-normalised.
 * This module does not exist yet; every test here imports it fresh inside
 * the `it`, so a missing-module failure in one test never hides the others.
 *
 * Pinned surface this file requires:
 *   compileScope(globs: string[]) ->
 *     { ok: true, scope: Scope } | { ok: false, reason }
 *   pathInScope(scope: Scope, filePath: string) -> boolean
 *
 * `reason` is a short kebab code, one of: 'empty-pattern', 'absolute-path',
 * 'dotdot-segment' — the three refusals the spec names for a glob pattern
 * itself (the operator's `runner.json` entry), not for a path being tested.
 *
 * Each test below isolates one rule, so loosening that rule alone turns the
 * matching test red:
 *   - a literal segment matches only itself;
 *   - `*` matches within one segment and never crosses a `/`;
 *   - `**` matches across segments, including zero of them;
 *   - the comparison case-folds;
 *   - the comparison normalises to NFC;
 *   - a `..` segment in a pattern is refused;
 *   - an absolute pattern is refused;
 *   - an empty pattern is refused.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const scopeModuleUrl = pathToFileURL(path.join(runnerDir, 'scope.mjs')).href;
const load = () => import(scopeModuleUrl);

describe('RP-619 S2 — compileScope/pathInScope: literal segments', () => {
  it('matches a literal path exactly, and refuses any other path', async () => {
    const { compileScope, pathInScope } = await load();

    const compiled = compileScope(['a/b/c.ts']);
    expect(compiled.ok).toBe(true);
    const { scope } = compiled;

    expect(pathInScope(scope, 'a/b/c.ts')).toBe(true);
    expect(pathInScope(scope, 'a/b/d.ts')).toBe(false);
    expect(pathInScope(scope, 'a/b/c.ts.bak')).toBe(false);
    expect(pathInScope(scope, 'a/b')).toBe(false);
  });
});

describe('RP-619 S2 — compileScope/pathInScope: `*` within one segment', () => {
  it('matches any run of characters inside one segment, and never crosses a slash', async () => {
    const { compileScope, pathInScope } = await load();

    const compiled = compileScope(['src/*.ts']);
    expect(compiled.ok).toBe(true);
    const { scope } = compiled;

    expect(pathInScope(scope, 'src/foo.ts')).toBe(true);
    expect(pathInScope(scope, 'src/.ts')).toBe(true);
    // `*` must not cross the `/` into a deeper segment.
    expect(pathInScope(scope, 'src/sub/foo.ts')).toBe(false);
    // The literal suffix still has to match exactly.
    expect(pathInScope(scope, 'src/foo.js')).toBe(false);
  });
});

describe('RP-619 S2 — compileScope/pathInScope: `**` across segments', () => {
  it('matches zero or more whole segments, but never leaves the scoped directory', async () => {
    const { compileScope, pathInScope } = await load();

    const compiled = compileScope(['src/**/*.ts']);
    expect(compiled.ok).toBe(true);
    const { scope } = compiled;

    // `**` spans multiple segments...
    expect(pathInScope(scope, 'src/a/b/c.ts')).toBe(true);
    // ...and zero segments too.
    expect(pathInScope(scope, 'src/c.ts')).toBe(true);
    // A sibling directory outside `src/` is never in scope.
    expect(pathInScope(scope, 'other/c.ts')).toBe(false);
    // The literal suffix after `**` still has to match.
    expect(pathInScope(scope, 'src/a/b/c.js')).toBe(false);
  });
});

describe('RP-619 S2 — compileScope/pathInScope: case-folding', () => {
  it('compares the pattern and the path case-folded', async () => {
    const { compileScope, pathInScope } = await load();

    const compiled = compileScope(['Src/File.TS']);
    expect(compiled.ok).toBe(true);
    const { scope } = compiled;

    expect(pathInScope(scope, 'src/file.ts')).toBe(true);
    expect(pathInScope(scope, 'SRC/FILE.TS')).toBe(true);
    // A character that is genuinely different, not just a different case,
    // still has to fail.
    expect(pathInScope(scope, 'src/filex.ts')).toBe(false);
  });
});

describe('RP-619 S2 — compileScope/pathInScope: NFC normalisation', () => {
  it('matches a path and a pattern written in different Unicode normal forms', async () => {
    const { compileScope, pathInScope } = await load();

    // 'é' precomposed (NFC, one code point) vs 'e' + combining acute (NFD,
    // two code points) — the same rendered text, two different byte
    // sequences. The pattern is written NFD; the path is written NFC.
    const nfd = 'café.ts';
    const nfc = 'café.ts';
    expect(nfd.normalize('NFC')).toBe(nfc);
    expect(nfd).not.toBe(nfc);

    const compiled = compileScope([nfd]);
    expect(compiled.ok).toBe(true);
    const { scope } = compiled;

    expect(pathInScope(scope, nfc)).toBe(true);
    // And the reverse direction: an NFC pattern against an NFD path.
    const compiledOther = compileScope([nfc]);
    expect(compiledOther.ok).toBe(true);
    expect(pathInScope(compiledOther.scope, nfd)).toBe(true);
  });
});

describe('RP-619 S2 — compileScope: refuses a `..` segment', () => {
  it('refuses a pattern containing a `..` segment, leading, trailing or in the middle', async () => {
    const { compileScope } = await load();

    expect(compileScope(['../a/b'])).toEqual({ ok: false, reason: 'dotdot-segment' });
    expect(compileScope(['a/../b'])).toEqual({ ok: false, reason: 'dotdot-segment' });
    expect(compileScope(['a/b/..'])).toEqual({ ok: false, reason: 'dotdot-segment' });
    // A sibling, otherwise-valid pattern in the same call must not be
    // rescued by, or blamed for, another entry's violation.
    expect(compileScope(['a/b.ts', '../c.ts']).ok).toBe(false);
  });
});

describe('RP-619 S2 — compileScope: refuses an absolute pattern', () => {
  it('refuses a pattern that starts with a leading slash', async () => {
    const { compileScope } = await load();

    expect(compileScope(['/a/b.ts'])).toEqual({ ok: false, reason: 'absolute-path' });
    expect(compileScope(['/'])).toEqual({ ok: false, reason: 'absolute-path' });
    // A relative pattern that merely contains a slash elsewhere is fine by
    // this rule (other rules may still accept or refuse it, but never for
    // being absolute).
    expect(compileScope(['a/b.ts'])).toEqual({ ok: true, scope: expect.anything() });
  });
});

describe('RP-619 S2 — compileScope: refuses an empty pattern', () => {
  it('refuses an empty-string pattern, even as one entry among otherwise-valid ones', async () => {
    const { compileScope } = await load();

    expect(compileScope([''])).toEqual({ ok: false, reason: 'empty-pattern' });
    expect(compileScope(['a/b.ts', ''])).toEqual({ ok: false, reason: 'empty-pattern' });
  });
});
