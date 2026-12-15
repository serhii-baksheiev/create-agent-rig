/**
 * RP-619 S2 — the zero-dependency glob grammar an operator writes into
 * `runner.json`'s `items[].scope` (plan "S2. Scope grammar, import, verify,
 * build"; design note v8 §4). Literal segments match themselves, `*` matches
 * within one segment (never crossing `/`), and `**` matches zero or more
 * whole segments. Comparison is case-folded and NFC-normalised, so a pattern
 * and a path written in different Unicode normal forms or cases still agree.
 *
 * `compileScope` refuses three shapes of a bad pattern itself (not of a path
 * being tested against it): `empty-pattern`, `absolute-path`,
 * `dotdot-segment`. A refusal on any one pattern refuses the whole call —
 * scope is never partially compiled.
 */

const REGEX_SPECIAL = /[.+^${}()|[\]\\?]/g;
const GLOBSTAR_MARKER = '\u0000';

/** Escapes everything regex-special except `*`, then turns `*` into a
 * single-segment wildcard that can never match a `/`. */
function segmentToRegexSource(segment) {
  return segment.replace(REGEX_SPECIAL, '\\$&').replace(/\*/g, '[^/]*');
}

/**
 * Builds the regex *source* (no anchors) for one already-normalised,
 * already-validated pattern. `**` segments are replaced with a private
 * marker first, segment by segment, then the marker's adjoining slashes are
 * folded into a "zero or more whole segments" group — the group itself
 * supplies the separating slash, so none is duplicated around it.
 */
function patternToRegexSource(pattern) {
  const segments = pattern
    .split('/')
    .map((segment) => (segment === '**' ? GLOBSTAR_MARKER : segmentToRegexSource(segment)));
  let joined = segments.join('/');

  // `a/**/b` — zero or more whole segments between two literals.
  joined = joined.replaceAll(`/${GLOBSTAR_MARKER}/`, '/(?:[^/]+/)*');
  // `**/b` — zero or more leading whole segments.
  joined = joined.replace(new RegExp(`^${GLOBSTAR_MARKER}/`), '(?:[^/]+/)*');
  // `a/**` — zero or more trailing whole segments.
  joined = joined.replace(new RegExp(`/${GLOBSTAR_MARKER}$`), '(?:/[^/]+)*');
  // `**` alone — the whole pattern is a single globstar.
  if (joined === GLOBSTAR_MARKER) joined = '.*';

  return joined;
}

/**
 * @param {string[]} globs
 * @returns {{ ok: true, scope: { patterns: RegExp[] } } | { ok: false, reason: string }}
 */
export function compileScope(globs) {
  const patterns = [];
  for (const raw of globs) {
    if (raw === '') return { ok: false, reason: 'empty-pattern' };
    if (raw.startsWith('/')) return { ok: false, reason: 'absolute-path' };
    if (raw.split('/').some((segment) => segment === '..')) {
      return { ok: false, reason: 'dotdot-segment' };
    }
    const normalised = raw.normalize('NFC').toLowerCase();
    patterns.push(new RegExp(`^${patternToRegexSource(normalised)}$`));
  }
  return { ok: true, scope: { patterns } };
}

/**
 * @param {{ patterns: RegExp[] }} scope
 * @param {string} filePath
 * @returns {boolean}
 */
export function pathInScope(scope, filePath) {
  const normalised = filePath.normalize('NFC').toLowerCase();
  return scope.patterns.some((pattern) => pattern.test(normalised));
}
