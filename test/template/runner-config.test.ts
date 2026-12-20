import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 group G1 — `runner/config.mjs`'s `loadRunnerConfig(text)` (plan
 * section 1, "scripts/runner/config.mjs"): validates `.claude/runner.json`
 * (read from the MAIN checkout only, per the controller's decision) against
 * a closed set of keys and refuses anything else. This module does not
 * exist yet; every test here loads it fresh inside the `it`, so one missing
 * module failure never hides the others.
 *
 * Pinned surface this file requires:
 *   loadRunnerConfig(text: string) ->
 *     { ok: true, config } | { ok: false, reason }
 *   `reason` is a short kebab code, one of:
 *     'invalid-json', 'not-an-object', 'invalid-permission-mode',
 *     'unknown-key', 'invalid-max-turns'.
 *
 * Closed key set (plan section 1): permissionMode, allowedTools, timeoutS,
 * graceS, maxTurns, maxBudgetUsd, checkTimeoutS, maxAttemptsPerRun,
 * allowedMcpServers, allow.
 *
 * `MINIMAL` is the one valid base every refusal test mutates by exactly one
 * field, so a refusal can only come from the rule under test.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const configModuleUrl = pathToFileURL(path.join(runnerDir, 'config.mjs')).href;
const load = () => import(configModuleUrl);

const MINIMAL = { permissionMode: 'auto', maxTurns: 10 };

describe('RP-619 G1 — loadRunnerConfig refuses an unsafe or unreadable permission mode', () => {
  it('refuses permissionMode bypassPermissions, and any mode other than acceptEdits or auto, while accepting both of those', async () => {
    const { loadRunnerConfig } = await load();

    const bypass = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, permissionMode: 'bypassPermissions' }),
    );
    expect(bypass).toEqual({ ok: false, reason: 'invalid-permission-mode' });

    const unknownMode = loadRunnerConfig(JSON.stringify({ ...MINIMAL, permissionMode: 'default' }));
    expect(unknownMode).toEqual({ ok: false, reason: 'invalid-permission-mode' });

    const notAString = loadRunnerConfig(JSON.stringify({ ...MINIMAL, permissionMode: 1 }));
    expect(notAString).toEqual({ ok: false, reason: 'invalid-permission-mode' });

    // The two modes the spec permits must both pass this one rule (other
    // rules may still refuse them, but never for this reason).
    const acceptEdits = loadRunnerConfig(
      JSON.stringify({
        ...MINIMAL,
        permissionMode: 'acceptEdits',
        allowedTools: ['Edit'],
      }),
    );
    expect(acceptEdits.ok).toBe(true);
    const auto = loadRunnerConfig(JSON.stringify({ ...MINIMAL, permissionMode: 'auto' }));
    expect(auto.ok).toBe(true);
  });
});

describe('RP-619 G1 — acceptEdits requires its explicit tool allowlist', () => {
  it('refuses absent or empty allowedTools for acceptEdits while allowing auto with its empty default', async () => {
    const { loadRunnerConfig } = await load();

    const missing = loadRunnerConfig(
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1 }),
    );
    expect(missing).toEqual({ ok: false, reason: 'invalid-allowed-tools' });

    const empty = loadRunnerConfig(
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1, allowedTools: [] }),
    );
    expect(empty).toEqual({ ok: false, reason: 'invalid-allowed-tools' });

    const auto = loadRunnerConfig(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }));
    expect(auto).toMatchObject({ ok: true, config: { allowedTools: [], permissionMode: 'auto' } });
  });
});

describe('RP-619 G1 — loadRunnerConfig refuses a key outside the closed set', () => {
  it('refuses an unknown key, and leaves the minimal valid config unaffected', async () => {
    const { loadRunnerConfig } = await load();

    const withUnknown = loadRunnerConfig(JSON.stringify({ ...MINIMAL, extraKnob: true }));
    expect(withUnknown).toEqual({ ok: false, reason: 'unknown-key' });

    // Contrast: the same payload minus the unknown key passes this rule —
    // proves the refusal above is about the EXTRA key, not something else
    // in the payload.
    const minimalOnly = loadRunnerConfig(JSON.stringify(MINIMAL));
    expect(minimalOnly.ok).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig refuses a missing or non-positive-integer maxTurns', () => {
  it('refuses a missing maxTurns, and every non-positive-integer shape, while a positive integer passes', async () => {
    const { loadRunnerConfig } = await load();

    const missing = loadRunnerConfig(JSON.stringify({ permissionMode: MINIMAL.permissionMode }));
    expect(missing).toEqual({ ok: false, reason: 'invalid-max-turns' });

    for (const bad of [0, -1, 1.5, '10', null]) {
      const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL, maxTurns: bad }));
      expect(result, `maxTurns: ${JSON.stringify(bad)} must be refused`).toEqual({
        ok: false,
        reason: 'invalid-max-turns',
      });
    }

    // Contrast: a positive integer passes this rule (same payload shape,
    // only the value differs).
    const positive = loadRunnerConfig(JSON.stringify({ ...MINIMAL, maxTurns: 1 }));
    expect(positive.ok).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig validates every numeric execution bound', () => {
  it('refuses invalid timeout, grace, attempt and budget values while retaining the documented valid boundary values', async () => {
    const { loadRunnerConfig } = await load();

    // Each row changes one field from a valid base. The three deadline/count
    // fields must be positive whole seconds/attempts; grace may additionally
    // be zero. JSON permits 1e999 and JSON.parse turns it into Infinity, so
    // that row proves budget is finite as well as positive.
    const invalid = [
      ['timeoutS', 0],
      ['checkTimeoutS', 1.5],
      ['maxAttemptsPerRun', -1],
      ['graceS', -1],
      ['graceS', 0.5],
      ['maxBudgetUsd', 0],
      ['maxBudgetUsd', -0.01],
    ] as const;
    for (const [field, value] of invalid) {
      expect(loadRunnerConfig(JSON.stringify({ ...MINIMAL, [field]: value })).ok).toBe(false);
    }
    expect(
      loadRunnerConfig('{"permissionMode":"acceptEdits","maxTurns":10,"maxBudgetUsd":1e999}').ok,
    ).toBe(false);

    const valid = loadRunnerConfig(
      JSON.stringify({
        ...MINIMAL,
        timeoutS: 1,
        checkTimeoutS: 1,
        maxAttemptsPerRun: 1,
        graceS: 0,
        maxBudgetUsd: null,
      }),
    );
    expect(valid.ok).toBe(true);
    expect(loadRunnerConfig(JSON.stringify({ ...MINIMAL, maxBudgetUsd: 0.01 })).ok).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig accepts only safe string allowlists', () => {
  it('refuses non-string list entries and an allowedTools entry that could be parsed as a Claude flag', async () => {
    const { loadRunnerConfig } = await load();

    // A string array is required for every allowlist. The final case is
    // still a string array: it isolates the extra CLI-injection rule from
    // the list-shape rule.
    for (const config of [
      { ...MINIMAL, allowedTools: ['Edit', 1] },
      { ...MINIMAL, allowedMcpServers: ['fixture', null] },
      { ...MINIMAL, allow: 'fixture' },
      { ...MINIMAL, allowedTools: ['--max-turns'] },
    ]) {
      expect(loadRunnerConfig(JSON.stringify(config)).ok).toBe(false);
    }

    expect(
      loadRunnerConfig(
        JSON.stringify({
          ...MINIMAL,
          allowedTools: ['Edit'],
          allowedMcpServers: ['fixture'],
          allow: ['fixture'],
        }),
      ).ok,
    ).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig accepts an auto minimal config and fills the documented defaults', () => {
  // Chosen defaults (not sourced from any existing file — none ships one
  // yet): empty allow-lists for the three list-shaped keys (an explicit,
  // narrow allowlist is the spec's own requirement, never an implicit
  // wide-open one), no spending cap, one attempt per run, and the
  // timeout/grace numbers `tools/experiments/rp615` already used on this
  // same fixture (600s session timeout, 20s grace, 300s per outside check).
  it('accepts auto with maxTurns alone and fills every other closed key with its default', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL));

    expect(result).toEqual({
      ok: true,
      config: {
        permissionMode: 'auto',
        maxTurns: 10,
        allowedTools: [],
        allowedMcpServers: [],
        allow: [],
        timeoutS: 600,
        graceS: 20,
        checkTimeoutS: 300,
        maxBudgetUsd: null,
        maxAttemptsPerRun: 1,
      },
    });
  });
});

describe('RP-619 G1 — loadRunnerConfig validates claudeTokenFile as an absolute path', () => {
  // RP-619 P5 (owner decision c25903): `claudeTokenFile` is the one new
  // top-level key this step adds — the dispatcher reads it at exec time and
  // passes its content to the `claude` child only. A relative or empty path
  // can never be resolved safely before that read, so it is refused here,
  // before the dispatcher ever sees it. Every path value below is short and
  // free of the words `.claude/scripts/lib/secrets.mjs`'s `CREDENTIAL_WORDS`
  // scans for, on purpose: this test fixes a file PATH, never a credential
  // value.
  it('refuses a relative or empty claudeTokenFile', async () => {
    const { loadRunnerConfig } = await load();

    const empty = loadRunnerConfig(JSON.stringify({ ...MINIMAL, claudeTokenFile: '' }));
    expect(empty).toEqual({ ok: false, reason: 'invalid-claude-token-file' });

    const relative = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, claudeTokenFile: 'rel/claudeauth' }),
    );
    expect(relative).toEqual({ ok: false, reason: 'invalid-claude-token-file' });

    const notAString = loadRunnerConfig(JSON.stringify({ ...MINIMAL, claudeTokenFile: 1 }));
    expect(notAString).toEqual({ ok: false, reason: 'invalid-claude-token-file' });

    // Contrast: an absolute path passes this rule (same payload shape, only
    // the value differs), and the accepted config carries it unchanged.
    const absolute = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, claudeTokenFile: '/etc/claudeauth' }),
    );
    expect(absolute).toMatchObject({
      ok: true,
      config: { claudeTokenFile: '/etc/claudeauth' },
    });
  });
});

describe('RP-619 G1 — loadRunnerConfig refuses text that is not a JSON object', () => {
  it('refuses invalid JSON and every valid-JSON shape that is not a plain object', async () => {
    const { loadRunnerConfig } = await load();

    const invalidJson = loadRunnerConfig('{not valid json');
    expect(invalidJson).toEqual({ ok: false, reason: 'invalid-json' });

    // `null` and an array both pass a naive `typeof x === 'object'` check,
    // which is exactly why each gets its own case here rather than being
    // folded into "obviously not an object".
    for (const text of ['null', '[]', '"a string"', '42']) {
      const result = loadRunnerConfig(text);
      expect(result, `${text} must be refused`).toEqual({ ok: false, reason: 'not-an-object' });
    }
  });
});

// RP-619 P6 (plan "P6 — scope config") adds the OPTIONAL `items` key: a map
// of item key -> { scope: string[] } that `runner/scope.mjs` later compiles
// per item. `isValidItems` validates shape only here — it never compiles or
// checks the globs themselves (that is `compileScope`'s job, pinned
// separately in `runner-scope.test.ts`). Each case below changes exactly one
// thing from a minimal, otherwise-valid `items` map, so a refusal can only
// come from the rule under test.
//
// `allowRulebook` is deliberately exercised here as an UNKNOWN key: an items
// entry is `{ scope }` only, per the brief's own shape for this key.
describe('RP-619 P6 — loadRunnerConfig validates the optional items map', () => {
  it('refuses an items entry with an empty scope or an unknown key', async () => {
    const { loadRunnerConfig } = await load();

    const emptyScope = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, items: { 'RP-1': { scope: [] } } }),
    );
    expect(emptyScope).toEqual({ ok: false, reason: 'invalid-items' });

    const unknownKey = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, items: { 'RP-1': { scope: ['a/b.ts'], allowRulebook: [] } } }),
    );
    expect(unknownKey).toEqual({ ok: false, reason: 'invalid-items' });

    const nonStringScope = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, items: { 'RP-1': { scope: ['a/b.ts', 1] } } }),
    );
    expect(nonStringScope).toEqual({ ok: false, reason: 'invalid-items' });

    const itemsNotAnObject = loadRunnerConfig(JSON.stringify({ ...MINIMAL, items: ['RP-1'] }));
    expect(itemsNotAnObject).toEqual({ ok: false, reason: 'invalid-items' });

    const entryNotAnObject = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, items: { 'RP-1': ['a/b.ts'] } }),
    );
    expect(entryNotAnObject).toEqual({ ok: false, reason: 'invalid-items' });

    // Contrast: the same shape, minus the violation, passes this rule — and
    // `items` is absent from every other test's config, so this also proves
    // the key stays genuinely optional.
    const valid = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, items: { 'RP-1': { scope: ['a/b.ts'] } } }),
    );
    expect(valid).toMatchObject({ ok: true, config: { items: { 'RP-1': { scope: ['a/b.ts'] } } } });
  });
});
