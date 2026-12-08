// RP-531: one shared bound for every `gh` child this rig spawns, instead of
// a `GH_CHILD_TIMEOUT_MS` copy per spawn site — see
// test/template/gh-child-bound.test.ts (absent in a generated rig) for the
// override's exact behaviour.
const STRICT_POSITIVE_INTEGER = /^[1-9]\d*$/;

const override = process.env.RIG_GH_CHILD_TIMEOUT_MS;

export const GH_CHILD_TIMEOUT_MS =
  typeof override === 'string' && STRICT_POSITIVE_INTEGER.test(override) ? Number(override) : 10_000;
