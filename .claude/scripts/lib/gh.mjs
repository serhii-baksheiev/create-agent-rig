// The one timeout every `gh` child this rig spawns is given. All pointers
// here name the generator's test/template/gh-child-bound.test.ts (absent in
// a generated rig): › "no discovered spawn site defines its own
// GH_CHILD_TIMEOUT_MS, hardcodes a numeric timeout literal, or skips
// importing the shared lib/gh.mjs module" and › "lib/gh.mjs exports one
// GH_CHILD_TIMEOUT_MS, defaulting to 10_000 and overridable only through
// RIG_GH_CHILD_TIMEOUT_MS (0, empty and non-numeric fall back to the default
// — timeout:0 means "no timeout" to node)".
const STRICT_POSITIVE_INTEGER = /^[1-9]\d*$/;

const override = process.env.RIG_GH_CHILD_TIMEOUT_MS;

export const GH_CHILD_TIMEOUT_MS =
  typeof override === 'string' && STRICT_POSITIVE_INTEGER.test(override) ? Number(override) : 10_000;
