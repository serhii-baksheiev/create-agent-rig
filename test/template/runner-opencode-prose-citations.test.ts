// RP-680 round-2 reviews — prose claims about the `rig-guard` plugin that
// need either direct evidence (`.claude/rules/invariants.md`, "State the
// limits — and test them": a normative/refusal/limit assertion is a
// `prose-reviewer` blocker by rule when it cites no test) or a correction
// because the measured facts moved past them. Each `describe` below pins
// one finding from the round-2 security/code/prose reports.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const modulePath = path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs');
const runnerLayerAdrPath = path.join(universal, 'docs', 'decisions', 'runner-layer.md');
const commandContractPath = path.join(repoRoot, 'docs', 'command-contract.md');

const SPAWN_STAT_TEST_NAME = 'refuses a guard script that does not exist, as a spawn/stat failure';

// RP-680 round-2 prose review — the SAME unbacked "cannot be started" /
// "a spawn error" refusal clause also appears in `opencode-guard.mjs`'s own
// module-header "Verdict rule" paragraph (the report's second location,
// line 16), not only in `invariants.md` (pinned separately in
// `runner-opencode-invariants.test.ts`). Both copies of the clause need the
// same evidence.
describe('RP-680 round-2 prose review — the module header\'s "Verdict rule" paragraph cites the spawn/stat-failure test', () => {
  it("cites runner-opencode-guard-verdict.test.ts's spawn/stat-failure test by its whole quoted name", async () => {
    const source = await readFile(modulePath, 'utf8');

    const start = source.indexOf('Verdict rule (Decision 8)');
    expect(start, 'the "Verdict rule" header paragraph was not found').toBeGreaterThanOrEqual(0);

    const window = source.slice(start, start + 2000);
    expect(window).toMatch(/runner-opencode-guard-verdict\.test\.ts/);
    expect(window).toContain(SPAWN_STAT_TEST_NAME);
  });
});

// RP-680 round-2 code review (blocker B3) — "'No guard shipped here does'
// spawn a grandchild" is false: `probity-gate.mjs` spawns the Probity
// launcher detached, and `hooks/lib/edit-input.mjs` runs git. The limit
// comment above `GUARD_TIMEOUT_MS` needs correcting, not merely softening —
// the false absolute claim is gone, and the guard whose own child can
// outlive the kill is named.
describe('RP-680 round-2 code review — the GUARD_TIMEOUT_MS limit no longer claims no shipped guard spawns a grandchild', () => {
  it('removes the false "No guard shipped here does" sentence and names probity-gate as a guard whose own child can outlive the kill', async () => {
    const source = await readFile(modulePath, 'utf8');

    const start = source.indexOf('Bounded work: a guard child gets this long');
    expect(start, 'the GUARD_TIMEOUT_MS doc comment was not found').toBeGreaterThanOrEqual(0);
    const end = source.indexOf('export const GUARD_TIMEOUT_MS', start);
    expect(end).toBeGreaterThan(start);
    const docComment = source.slice(start, end);

    expect(docComment).not.toContain('No guard shipped here does');
    expect(docComment).toMatch(/probity-gate/);
  });
});

// RP-680 round-2 code review advisory — "calls refused before acceptance /
// without RIG_RUN_DIR / on load error write no call record, vs Decision 8
// 'one per call'". Decision 8's own "The plugin attests" bullet claims one
// call record per call with no exception named; the exception (a call
// refused before the dispatcher has accepted the load record writes no
// record at all — there is nowhere to attest to yet) needs to be stated
// next to that claim.
describe('RP-680 round-2 code review — Decision 8 states the before-acceptance exception to "one record ... per call"', () => {
  it('names "refused before acceptance" near the "one record ... per call" attestation claim', async () => {
    const adr = await readFile(runnerLayerAdrPath, 'utf8');

    const start = adr.indexOf('The plugin attests.');
    expect(start, 'the "The plugin attests" bullet was not found').toBeGreaterThanOrEqual(0);

    const window = adr.slice(start, start + 1200);
    expect(window).toMatch(/refused before acceptance/i);
  });
});

// RP-680 round-2 code review (blocker B2) — installing the runner layer
// makes the plugin refuse every OpenCode tool call in the checkout outside
// a runner attempt; this was undocumented in all three places an operator
// or a reader of the contract would look. One exact phrase, required in all
// three, so the implementer has one target and a drifted copy is visible by
// grep: "inert outside a runner attempt".
describe('RP-680 round-2 code review — "inert outside a runner attempt" is documented everywhere the runner layer is', () => {
  it('Decision 8 of runner-layer.md says the plugin is inert outside a runner attempt', async () => {
    const adr = await readFile(runnerLayerAdrPath, 'utf8');
    const decision8Start = adr.indexOf(
      '## Decision 8 — an OpenCode executor under the same contract',
    );
    expect(decision8Start, 'Decision 8 was not found').toBeGreaterThanOrEqual(0);
    const decision8 = adr.slice(decision8Start, decision8Start + 20000);

    expect(decision8).toMatch(/inert outside a runner attempt/i);
  });

  it('docs/command-contract.md\'s "The runner layer" entry says the plugin is inert outside a runner attempt', async () => {
    const commandContract = await readFile(commandContractPath, 'utf8');
    const start = commandContract.indexOf('- **The runner layer.**');
    expect(start, 'the "The runner layer." bullet was not found').toBeGreaterThanOrEqual(0);
    const rest = commandContract.slice(start + '- **The runner layer.**'.length);
    const nextBulletMarkers = ['\n- **', '\n### ', '\n## '];
    let end = rest.length;
    for (const marker of nextBulletMarkers) {
      const idx = rest.indexOf(marker);
      if (idx !== -1 && idx < end) end = idx;
    }
    const entry = rest.slice(0, end);

    expect(entry).toMatch(/inert outside a runner attempt/i);
  });
});
