// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "A guard passes a
// call only when..."): "This is the required-integration exception to
// fail-open that `.claude/rules/invariants.md` names for Probity, taken for
// the same reason ... That rule says its exception changes no other guard's
// error handling, so the change that ships the plugin amends the rule to
// name this second case."
//
// `.claude/rules/invariants.md` currently names exactly one such exception
// (Probity) — this test asserts the rig-guard OpenCode plugin is named
// beside it as the second fail-closed availability exception, in the same
// section, once the rule is amended. It is intentionally narrow (regex, not
// an exact string) because the implementer's exact wording is not this
// test-writer's to dictate — but the three facts Decision 8 requires of the
// amendment are not optional: a SECOND case is named, it names THIS plugin
// (by its own id, `rig-guard`, or by `opencode`), and it sits in the same
// "availability exception" section Probity's own sentence already occupies.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const invariantsPath = path.join(
  repoRoot,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'rules',
  'invariants.md',
);

describe('RP-680 Decision 8 — invariants.md names rig-guard as a second availability exception', () => {
  it("names a SECOND fail-closed availability exception for the rig-guard/OpenCode plugin, in the same section as Probity's", async () => {
    const text = await readFile(invariantsPath, 'utf8');

    const anchor = text.indexOf('An explicitly required integration is an availability exception');
    expect(
      anchor,
      'the existing Probity availability-exception section was not found',
    ).toBeGreaterThanOrEqual(0);

    // Decision 8's own text: "amends the rule to name this second case" —
    // read a generous window after the anchor so the amendment can be its
    // own paragraph rather than an edit squeezed into Probity's sentence.
    const window = text.slice(anchor, anchor + 4000);

    expect(window).toMatch(/second/i);
    expect(window).toMatch(/rig-guard|opencode/i);
    expect(window).toMatch(/fail.?closed|fail-open/i);
  });
});

// RP-680 round-2 prose review (blocker: "the refusal clause 'cannot be
// started' / 'a spawn error' has no test pointer though a test exists")
// — `invariants.md`'s own rule, "State the limits — and test them", requires
// direct evidence for exactly this kind of refusal assertion: a pointer to
// the test that proves it, by its whole, quoted name, so a reader can grep
// it. The amendment names four tests by their whole names already
// (`refuses any exit code other than 0 or 2`, the two timeout/wiring cases,
// and the unreadable-stdout case) but never the one that proves "cannot be
// started" itself — `runner-opencode-guard-verdict.test.ts`'s own `refuses a
// guard script that does not exist, as a spawn/stat failure`.
describe('RP-680 round-2 prose review — "cannot be started" cites the spawn/stat-failure test', () => {
  it('cites runner-opencode-guard-verdict.test.ts\'s "refuses a guard script that does not exist, as a spawn/stat failure" test, by its whole quoted name', async () => {
    const text = await readFile(invariantsPath, 'utf8');

    const start = text.indexOf('a guard it runs cannot be\nstarted');
    expect(start, 'the "cannot be started" refusal clause was not found').toBeGreaterThanOrEqual(0);

    const window = text.slice(start, start + 2500);
    expect(window).toMatch(/runner-opencode-guard-verdict\.test\.ts/);
    expect(window).toContain('refuses a guard script that does not exist, as a spawn/stat failure');
  });
});
