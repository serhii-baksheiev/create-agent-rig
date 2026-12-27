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
 * Closed key set (plan section 1, narrowed by RP-685's removal of the
 * top-level `allow`): permissionMode, allowedTools, timeoutS, graceS,
 * maxTurns, maxBudgetUsd, checkTimeoutS, maxAttemptsPerRun,
 * allowedMcpServers. RP-685 adds `allow` back only as a sibling of `scope`
 * inside an `items` entry — see that section further down this file.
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

describe('RP-620 — loadRunnerConfig validates the optional gate object', () => {
  const gateTokenPath = ['', 'abs', 'path', 'to', 'gate', 'token'].join('/');

  it('refuses a gate that is not a plain object', async () => {
    const { loadRunnerConfig } = await load();

    for (const gate of ['x', 1, [], null]) {
      const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL, gate }));
      expect(result, `gate: ${JSON.stringify(gate)}`).toEqual({
        ok: false,
        reason: 'invalid-gate',
      });
    }
  });

  it('refuses an unknown key inside gate', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { claudeTokenFile: gateTokenPath, extraKnob: true } }),
    );
    expect(result).toEqual({ ok: false, reason: 'unknown-gate-key' });
  });

  it('refuses a relative, empty, or non-string gate.claudeTokenFile', async () => {
    const { loadRunnerConfig } = await load();

    for (const claudeTokenFile of ['', 'rel/gatetoken', 1, null]) {
      const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL, gate: { claudeTokenFile } }));
      expect(result, `gate.claudeTokenFile: ${JSON.stringify(claudeTokenFile)}`).toEqual({
        ok: false,
        reason: 'invalid-gate-claude-token-file',
      });
    }
  });

  it('accepts a well-formed gate.claudeTokenFile under harness "claude", and an empty gate object', async () => {
    const { loadRunnerConfig } = await load();

    const withToken = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { claudeTokenFile: gateTokenPath } }),
    );
    expect(withToken).toMatchObject({
      ok: true,
      config: { gate: { claudeTokenFile: gateTokenPath } },
    });

    const empty = loadRunnerConfig(JSON.stringify({ ...MINIMAL, gate: {} }));
    expect(empty.ok).toBe(true);
  });

  it('accepts a well-formed gate.claudeTokenFile under harness "opencode", alongside opencodeModel', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({
        permissionMode: 'auto',
        maxTurns: 10,
        harness: 'opencode',
        opencodeModel: 'opencode/deepseek-v4.1-flash-free',
        gate: { claudeTokenFile: gateTokenPath },
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      config: { gate: { claudeTokenFile: gateTokenPath } },
    });
  });

  it('still refuses the TOP-LEVEL claudeTokenFile under harness "opencode", even with gate.claudeTokenFile also set', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({
        permissionMode: 'auto',
        maxTurns: 10,
        harness: 'opencode',
        opencodeModel: 'opencode/deepseek-v4.1-flash-free',
        claudeTokenFile: gateTokenPath,
        gate: { claudeTokenFile: gateTokenPath },
      }),
    );
    expect(result).toEqual({ ok: false, reason: 'invalid-claude-token-file' });
  });
});

describe('RP-620 — loadRunnerConfig reads gate.enabled, gate.requiredChecks, gate.checkWaitS', () => {
  const VALID_GATE = { enabled: true, requiredChecks: ['ci', 'e2e'], checkWaitS: 1800 };
  const gateTokenPath = ['', 'abs', 'path', 'to', 'gate', 'token'].join('/');

  it('refuses a non-boolean gate.enabled, while true and false both pass this one rule', async () => {
    const { loadRunnerConfig } = await load();

    for (const enabled of ['true', 1, 0, null, [], {}]) {
      const result = loadRunnerConfig(
        JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, enabled } }),
      );
      expect(result, `gate.enabled: ${JSON.stringify(enabled)}`).toEqual({
        ok: false,
        reason: 'invalid-gate-enabled',
      });
    }

    for (const enabled of [true, false]) {
      const result = loadRunnerConfig(
        JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, enabled } }),
      );
      expect(result, `gate.enabled: ${enabled}`).toMatchObject({
        ok: true,
        config: { gate: { enabled } },
      });
    }
  });

  it('refuses a gate.requiredChecks that is not an array of non-empty strings', async () => {
    const { loadRunnerConfig } = await load();

    for (const requiredChecks of ['ci', 1, null, {}, [1], [''], ['ci', '']]) {
      const result = loadRunnerConfig(
        JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, requiredChecks } }),
      );
      expect(result, `gate.requiredChecks: ${JSON.stringify(requiredChecks)}`).toEqual({
        ok: false,
        reason: 'invalid-gate-required-checks',
      });
    }
  });

  it('refuses a duplicate entry in gate.requiredChecks, case-sensitively distinct names passing', async () => {
    const { loadRunnerConfig } = await load();

    const duplicate = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, requiredChecks: ['ci', 'ci'] } }),
    );
    expect(duplicate).toEqual({ ok: false, reason: 'invalid-gate-required-checks' });

    const distinct = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, requiredChecks: ['ci', 'CI'] } }),
    );
    expect(distinct).toMatchObject({
      ok: true,
      config: { gate: { requiredChecks: ['ci', 'CI'] } },
    });
  });

  it('defaults gate.requiredChecks to [] when gate.enabled is set and the key is absent', async () => {
    const { loadRunnerConfig } = await load();

    const withoutRequiredChecks = {
      enabled: VALID_GATE.enabled,
      checkWaitS: VALID_GATE.checkWaitS,
    };
    const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL, gate: withoutRequiredChecks }));
    expect(result).toMatchObject({ ok: true, config: { gate: { requiredChecks: [] } } });
  });

  it('refuses a non-positive-integer gate.checkWaitS, while a positive integer passes', async () => {
    const { loadRunnerConfig } = await load();

    for (const checkWaitS of [0, -1, 1.5, '3600', null, []]) {
      const result = loadRunnerConfig(
        JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, checkWaitS } }),
      );
      expect(result, `gate.checkWaitS: ${JSON.stringify(checkWaitS)}`).toEqual({
        ok: false,
        reason: 'invalid-gate-check-wait-s',
      });
    }

    const valid = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, checkWaitS: 7200 } }),
    );
    expect(valid).toMatchObject({ ok: true, config: { gate: { checkWaitS: 7200 } } });
  });

  it('defaults gate.checkWaitS to 3600 when gate.enabled is set and the key is absent', async () => {
    const { loadRunnerConfig } = await load();

    const withoutCheckWaitS = {
      enabled: VALID_GATE.enabled,
      requiredChecks: VALID_GATE.requiredChecks,
    };
    const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL, gate: withoutCheckWaitS }));
    expect(result).toMatchObject({ ok: true, config: { gate: { checkWaitS: 3600 } } });
  });

  it('refuses an unknown key inside gate even when every other gate key is valid', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, somethingElse: 1 } }),
    );
    expect(result).toEqual({ ok: false, reason: 'unknown-gate-key' });
  });

  it('gate.claudeTokenFile alone — no enabled, no requiredChecks, no checkWaitS — stays valid and means enabled: false', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { claudeTokenFile: gateTokenPath } }),
    );
    expect(result).toMatchObject({
      ok: true,
      config: {
        gate: {
          claudeTokenFile: gateTokenPath,
          enabled: false,
          requiredChecks: [],
          checkWaitS: 3600,
        },
      },
    });
  });

  it('gate.claudeTokenFile may still be combined with enabled, requiredChecks and checkWaitS', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, gate: { ...VALID_GATE, claudeTokenFile: gateTokenPath } }),
    );
    expect(result).toMatchObject({
      ok: true,
      config: { gate: { ...VALID_GATE, claudeTokenFile: gateTokenPath } },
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
// `allowRulebook` is deliberately exercised here as an UNKNOWN key: RP-685
// adds `allow` (not `allowRulebook`) as the one sibling key `scope` gets, so
// an items entry is `{ scope, allow? }` — `allowRulebook` names neither and
// stays refused. RP-685's own `allow` shape is pinned separately, below.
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

// RP-685 — "Per-item allow-list: let a runner item name the rulebook paths
// its session may edit." `items[<key>].allow` is the one new sibling key
// `scope` gets (never a top-level key — that spelling is removed below).
// Every violation here collapses into the SAME `invalid-items` reason the
// P6 block above already uses for every other `items` shape violation —
// this module has never minted a second reason for a second violation
// inside the same nested shape, and `allow` does not start now.
//
// `NEVER_ALLOWED` is a literal table, independent of this module's own
// `isWidening`/`RULEBOOK_PREFIXES` (`.claude/scripts/unattended-flag.mjs`)
// and of any directory/glob rule below — each entry here is instead an
// EXACT path the design names by hand as never nameable on an item's list:
// a guard, the hook wiring, a script, the runner config itself, the queue
// configuration or selector, the integrity manifest, the exemption file,
// the revalidation contract file, and one example path each under
// `.codex/`, `.agents/` and `.opencode/` (named in the design even though
// `.opencode/` is not yet one of `unattended-flag.mjs`'s own
// `RULEBOOK_PREFIXES` entries — this list is the owner's own enumeration,
// not a derivation from that module, so it does not wait for that module to
// catch up).
const NEVER_ALLOWED = Object.freeze([
  '.claude/hooks/guard-bash.mjs',
  '.claude/settings.json',
  '.claude/scripts/doctor.mjs',
  '.claude/runner.json',
  '.claude/queue.json',
  '.claude/queue.board',
  '.claude/.rig-manifest.json',
  '.claude/doctor-exemptions.json',
  '.rig/revalidation.json',
  '.codex/config.toml',
  '.agents/skills/foo/SKILL.md',
  '.opencode/plugin.js',
]);

/** One exact, otherwise-valid file in each of the five families the design
 * names as allow-eligible — used below both as individual valid entries and
 * combined into one accepted list. */
const VALID_ALLOW_ENTRIES = Object.freeze([
  '.claude/rules/workflow.md',
  '.claude/skills/new-invariant/SKILL.md',
  '.claude/agents/code-reviewer.md',
  'AGENTS.md',
  'CLAUDE.md',
]);

/** `{ ...MINIMAL, items: { 'RP-1': { scope: ['a/b.ts'], allow } } }`, the one
 * minimal, otherwise-valid base every case below mutates by exactly the
 * `allow` array — so a refusal can only come from the rule under test. */
const withAllow = (allow: unknown) =>
  JSON.stringify({ ...MINIMAL, items: { 'RP-1': { scope: ['a/b.ts'], allow } } });

describe('RP-685 — loadRunnerConfig refuses a top-level allow key', () => {
  it('refuses allow at the top level now that the per-item list replaced it, even as a plain string array', async () => {
    const { loadRunnerConfig } = await load();

    const topLevelAllow = loadRunnerConfig(JSON.stringify({ ...MINIMAL, allow: ['fixture'] }));
    expect(topLevelAllow).toEqual({ ok: false, reason: 'unknown-key' });

    // Contrast: the same payload minus the removed key passes this rule.
    const withoutAllow = loadRunnerConfig(JSON.stringify(MINIMAL));
    expect(withoutAllow.ok).toBe(true);
  });
});

describe('RP-685 — loadRunnerConfig refuses a directory, a glob, and a non-string items[].allow entry', () => {
  it('refuses a trailing-slash directory and two glob shapes, while a non-string entry is refused by the existing list-shape rule', async () => {
    const { loadRunnerConfig } = await load();

    const directory = loadRunnerConfig(withAllow(['.claude/rules/']));
    expect(directory).toEqual({ ok: false, reason: 'invalid-items' });

    const starGlob = loadRunnerConfig(withAllow(['.claude/rules/*.md']));
    expect(starGlob).toEqual({ ok: false, reason: 'invalid-items' });

    const globstar = loadRunnerConfig(withAllow(['.claude/skills/**']));
    expect(globstar).toEqual({ ok: false, reason: 'invalid-items' });

    const nonString = loadRunnerConfig(withAllow([1]));
    expect(nonString).toEqual({ ok: false, reason: 'invalid-items' });

    // Contrast: the same family, named as one exact file, passes this rule.
    const exactFile = loadRunnerConfig(withAllow(['.claude/rules/workflow.md']));
    expect(exactFile.ok).toBe(true);
  });
});

describe('RP-685 — loadRunnerConfig refuses an items[].allow entry that widens the rulebook', () => {
  // `isWidening` (`unattended-flag.mjs`) refuses a candidate that is a
  // PROPER PREFIX of a protected rulebook entry — e.g. `.claude/scripts`
  // (missing the trailing slash) is a proper prefix of the directory entry
  // `.claude/scripts/`. Neither of these two fixtures is a directory
  // (no trailing slash), a glob, or a literal in `NEVER_ALLOWED` above
  // (which spells the real, slash-terminated or fully-named paths, never a
  // truncated one).
  //
  // Full isolation from "outside the rulebook altogether" is not reachable
  // here: `canonicalRulebookPath`'s own matching rule for a directory entry
  // requires something AFTER the trailing slash ("no trailing slash,
  // nothing after" is itself a non-match — `canonicalRulebookPath`'s own
  // comment), and a FILE entry's match requires the candidate to be AT
  // LEAST as long as the full segment — so every proper-prefix candidate
  // `isWidening` flags is, by that same module's own matching logic, never
  // ALSO recognised as a rulebook path by `canonicalRulebookPath`. The two
  // rules are expected to overlap on every case reachable through these
  // primitives; this test exercises `isWidening`'s own documented family of
  // inputs rather than claiming to isolate it from every other rule.
  it('refuses a proper-prefix truncation of a protected rulebook directory or file, the shape isWidening exists to catch', async () => {
    const { loadRunnerConfig } = await load();

    const missingSlash = loadRunnerConfig(withAllow(['.claude/scripts']));
    expect(missingSlash).toEqual({ ok: false, reason: 'invalid-items' });

    const truncatedFile = loadRunnerConfig(withAllow(['.claude/doctor-exemptions.jso']));
    expect(truncatedFile).toEqual({ ok: false, reason: 'invalid-items' });

    // Contrast, in the SAME test: today, before `allow` is implemented at
    // all, every value under this key is refused alike (`allow` is simply
    // an unrecognised item-entry key yet), so the two refusals above would
    // otherwise pass for the wrong reason. This acceptance line is what
    // makes the whole test red until `allow` is implemented, and keeps it
    // red if the widening rule is ever the one dropped — a Green that
    // accepts truncated prefixes alongside the legitimate file would fail
    // only the two lines above, never this one; a Green that forgets to
    // accept `allow` at all would fail only this one.
    const exactFile = loadRunnerConfig(withAllow(['.claude/rules/workflow.md']));
    expect(exactFile.ok).toBe(true);
  });
});

describe('RP-685 — loadRunnerConfig refuses every never-allowed rulebook path named by the design', () => {
  // Each row also re-checks ONE fixed, legitimate entry alongside the
  // never-allowed one under test — see the previous describe block's
  // comment for why: before `allow` exists at all, `{ ok: false,
  // reason: 'invalid-items' }` alone is already the result for every value
  // under this key, so the never-allowed assertion by itself would pass
  // today for the wrong reason. Pairing it with the fixed accepted entry in
  // the SAME row makes every row red until `allow` is implemented, and
  // keeps each row red on its own if that one specific path is ever the one
  // a future change lets through.
  it.each(NEVER_ALLOWED)('refuses %s as an items[].allow entry', async (neverAllowed) => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(withAllow([neverAllowed]));
    expect(result).toEqual({ ok: false, reason: 'invalid-items' });

    const legitimate = loadRunnerConfig(withAllow(['AGENTS.md']));
    expect(legitimate.ok).toBe(true);
  });
});

describe('RP-685 — loadRunnerConfig refuses an items[].allow entry outside the allow-eligible rulebook families', () => {
  it('refuses an entry outside the rulebook altogether, and one inside the rulebook but outside the three named subdirectories and two named files', async () => {
    const { loadRunnerConfig } = await load();

    // Not a rulebook path at all — ordinary source, which belongs in
    // `scope`, never in `allow`.
    const ordinarySource = loadRunnerConfig(withAllow(['src/foo.ts']));
    expect(ordinarySource).toEqual({ ok: false, reason: 'invalid-items' });

    // A real rulebook file — protected by `RULEBOOK_PREFIXES` — but not one
    // of the five families the design names as allow-eligible: it is the
    // nested CLAUDE.md coexistence shim under `.claude/`, not `.claude/rules/`,
    // `.claude/skills/`, `.claude/agents/`, `AGENTS.md` or `CLAUDE.md`.
    const insideRulebookWrongFamily = loadRunnerConfig(withAllow(['.claude/CLAUDE.md']));
    expect(insideRulebookWrongFamily).toEqual({ ok: false, reason: 'invalid-items' });

    // Contrast, in the SAME test — see the sibling describe blocks above for
    // why this is what makes the whole test red today.
    const exactFile = loadRunnerConfig(withAllow(['.claude/agents/code-reviewer.md']));
    expect(exactFile.ok).toBe(true);
  });
});

describe('RP-685 — loadRunnerConfig accepts items[].allow entries in every allow-eligible family, and an empty list', () => {
  it('accepts one exact file from each of the five allow-eligible families, together in one list, and accepts an empty list', async () => {
    const { loadRunnerConfig } = await load();

    for (const entry of VALID_ALLOW_ENTRIES) {
      const result = loadRunnerConfig(withAllow([entry]));
      expect(result, `single entry ${entry} must be accepted`).toMatchObject({
        ok: true,
        config: { items: { 'RP-1': { allow: [entry] } } },
      });
    }

    const combined = loadRunnerConfig(withAllow(VALID_ALLOW_ENTRIES));
    expect(combined).toMatchObject({
      ok: true,
      config: { items: { 'RP-1': { allow: VALID_ALLOW_ENTRIES } } },
    });

    // An item may validly have no edits to the rulebook at all.
    const empty = loadRunnerConfig(withAllow([]));
    expect(empty).toMatchObject({ ok: true, config: { items: { 'RP-1': { allow: [] } } } });

    // `allow` stays genuinely optional: an items entry naming only `scope`
    // is unaffected by this whole describe block.
    const withoutAllowAtAll = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, items: { 'RP-1': { scope: ['a/b.ts'] } } }),
    );
    expect(withoutAllowAtAll.ok).toBe(true);
  });
});

/**
 * RP-685 round-1 review finding (C) — `isAllowEligiblePath` (`config.mjs`)
 * only checks `entry.endsWith('/')`, the glob-character set, and a prefix
 * match on one of the three directory families (or exact equality for the
 * two named files). It never rejects a `..`/`.`/empty path component, a
 * backslash, a trailing space or dot, an embedded control character, or a
 * component ending in a dot or space mid-path — every one of these passes
 * `entry.startsWith(prefix)` today exactly like an ordinary exact file name
 * does, so the config accepts an allow entry that is NOT the exact-file
 * spelling the design (this file's own header, RP-685) calls for.
 */
const NON_EXACT_ALLOW_SPELLINGS: Array<[string, string]> = [
  ['a ".." component naming a sibling of .claude/rules/', '.claude/rules/../settings.json'],
  [
    'a ".." component reaching .claude/hooks/ from .claude/rules/',
    '.claude/rules/../hooks/guard-bash.mjs',
  ],
  ['a ".." component inside .claude/skills/', '.claude/skills/../scripts/runner/runner.mjs'],
  ['a ".." component inside .claude/agents/', '.claude/agents/../runner.json'],
  ['a "../.." component escaping to .codex/', '.claude/rules/../../.codex/config.toml'],
  ['a "../.." component escaping to ordinary source', '.claude/rules/../../src/x.ts'],
  ['a "." component', '.claude/rules/./x.md'],
  ['a bare "." as the final component', '.claude/rules/.'],
  ['a bare ".." as the final component', '.claude/rules/..'],
  ['an empty component from a doubled slash', '.claude/rules//x.md'],
  ['a backslash', '.claude/rules/x\\..\\hooks\\g.mjs'],
  ['a trailing space', '.claude/rules/x.md '],
  ['a trailing dot', '.claude/rules/x.md.'],
  ['an embedded newline control character', '.claude/rules/x\n.md'],
  ['an embedded NUL control character', '.claude/rules/x\u0000.md'],
  ['a mid-path component ending in a dot', '.claude/rules/sub./x.md'],
];

describe('RP-685 round 1 — loadRunnerConfig refuses a non-exact items[].allow spelling', () => {
  it.each(NON_EXACT_ALLOW_SPELLINGS)('refuses an allow entry with %s', async (_label, entry) => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(withAllow([entry]));
    expect(result).toEqual({ ok: false, reason: 'invalid-items' });

    // Contrast, in the same test — see the sibling describe blocks above for
    // why this is what keeps the row red only on the rule under test: the
    // canonical, exact spelling of the same family still passes.
    const canonical = loadRunnerConfig(withAllow(['.claude/rules/workflow.md']));
    expect(canonical.ok).toBe(true);
  });
});

/**
 * RP-685 round-1 review finding (D) — the owner-accepted amendment text says
 * an item's allow list may NOT name a script, even one that otherwise sits in
 * an allow-eligible family: `allow` names rulebook DOCUMENTS only, never an
 * executable file, so an entry whose name ends in one of the six script
 * extensions below must be refused even though its directory family is
 * otherwise allow-eligible. (Superseded by RP-685 round 2's positive `.md`
 * rule further down this file — these six extensions stay refused under that
 * rule too, so this table and its test are kept rather than replaced.)
 */
const SCRIPT_EXTENSION_ALLOW_ENTRIES = Object.freeze([
  '.claude/skills/new-invariant/guard-invariant.example.mjs',
  '.claude/skills/x/run.sh',
  '.claude/rules/x.cjs',
  '.claude/agents/x.js',
  '.claude/skills/x/x.ts',
  '.claude/skills/x/x.py',
]);

describe('RP-685 round 1 — loadRunnerConfig refuses an items[].allow entry that names a script', () => {
  it.each(SCRIPT_EXTENSION_ALLOW_ENTRIES)(
    'refuses %s, a script file name, even though its family is otherwise allow-eligible',
    async (entry) => {
      const { loadRunnerConfig } = await load();

      const result = loadRunnerConfig(withAllow([entry]));
      expect(result).toEqual({ ok: false, reason: 'invalid-items' });
    },
  );

  it('still accepts a plain document in each allow-eligible family', async () => {
    const { loadRunnerConfig } = await load();

    const documents = [
      '.claude/skills/loop/SKILL.md',
      '.claude/rules/workflow.md',
      '.claude/agents/code-reviewer.md',
      'AGENTS.md',
      'CLAUDE.md',
    ];
    for (const entry of documents) {
      const result = loadRunnerConfig(withAllow([entry]));
      expect(result, `document ${entry} must still be accepted`).toMatchObject({
        ok: true,
        config: { items: { 'RP-1': { allow: [entry] } } },
      });
    }
  });
});

/**
 * RP-685 round 2 — code review finding (contract drift) and security review
 * finding (broken authorization): the six-extension denylist round 1 shipped
 * in `config.mjs` (since removed) was not what either the header comment or
 * the amendment actually promises. `allow` must name a rulebook DOCUMENT and
 * nothing else — a POSITIVE rule, decided from the final component alone:
 * it must end in the literal, lowercase three characters `.md`. Everything
 * below is refused under THAT rule. Under the removed denylist most of these
 * rows validated (reproduced by the security reviewer at the round-2 head:
 * `.bash`, `.mts`, `.ps1`, `.zsh`, an extensionless file and the two
 * directory entries all validated `ok`). Each row is paired with the same canonical,
 * accepted `.claude/rules/workflow.md` entry as every other table in this
 * file, so a refusal here can only be about THIS entry.
 */
const NON_MARKDOWN_ALLOW_ENTRIES: Array<[string, string]> = [
  ['a .bash script extension', '.claude/skills/x/run.bash'],
  ['a .zsh script extension', '.claude/skills/x/run.zsh'],
  ['a .ps1 script extension', '.claude/skills/x/run.ps1'],
  ['an .mts script extension', '.claude/skills/x/run.mts'],
  ['a .cts script extension', '.claude/skills/x/run.cts'],
  ['a .jsx script extension', '.claude/skills/x/run.jsx'],
  ['a .rb script extension', '.claude/skills/x/run.rb'],
  ['a .pl script extension', '.claude/skills/x/run.pl'],
  ['no extension at all', '.claude/skills/x/run'],
  [
    'a directory entry with no trailing slash (.claude/skills/new-invariant)',
    '.claude/skills/new-invariant',
  ],
  ['a directory entry with no trailing slash (.claude/skills/loop)', '.claude/skills/loop'],
  ['an uppercase .MD extension', '.claude/rules/x.MD'],
  ['a .md.mjs double extension', '.claude/rules/x.md.mjs'],
  ['an .mdx extension', '.claude/rules/x.mdx'],
  ['a trailing U+00A0 (NBSP) after .md', '.claude/rules/x.md\u00a0'],
  ['an NTFS-ADS-shaped suffix after .mjs', '.claude/skills/x/run.mjs::$DATA'],
];

describe('RP-685 round 2 — loadRunnerConfig refuses an items[].allow entry whose final component is not exactly ".md", replacing the six-extension denylist (code/security review finding)', () => {
  it.each(NON_MARKDOWN_ALLOW_ENTRIES)('refuses an allow entry with %s', async (_label, entry) => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(withAllow([entry]));
    expect(result).toEqual({ ok: false, reason: 'invalid-items' });

    // Contrast, in the same row — see the sibling describe blocks above for
    // why this is what keeps the row red only on the rule under test.
    const canonical = loadRunnerConfig(withAllow(['.claude/rules/workflow.md']));
    expect(canonical.ok).toBe(true);
  });

  it('still accepts a plain, lowercase-.md document in each allow-eligible family (unchanged by this rule)', async () => {
    const { loadRunnerConfig } = await load();

    const documents = [
      '.claude/skills/loop/SKILL.md',
      '.claude/rules/workflow.md',
      '.claude/agents/code-reviewer.md',
      'AGENTS.md',
      'CLAUDE.md',
    ];
    for (const entry of documents) {
      const result = loadRunnerConfig(withAllow([entry]));
      expect(result, `document ${entry} must still be accepted`).toMatchObject({
        ok: true,
        config: { items: { 'RP-1': { allow: [entry] } } },
      });
    }
  });
});

/**
 * RP-685 round 2 — security review finding (broken authorization), the
 * "printable ASCII only" half of the same fix: an entry's final component
 * can end in the literal characters `.md` while still carrying a character
 * nothing above refuses — none of these seven is a control character
 * (U+0000–U+001F and U+007F, which round 1 already refused) and none of them is caught by the `.md`-only rule above,
 * since every entry below genuinely ends in `.md`. Each one is embedded
 * INSIDE a path component (never at the family-prefix or extension
 * boundary) so this table is isolated from the `NON_MARKDOWN_ALLOW_ENTRIES`
 * table above: a Green that only replaces the six-extension denylist with a
 * `.md`-suffix check, and refuses nothing else, leaves every row here
 * accepted.
 */
const NON_PRINTABLE_ASCII_ALLOW_ENTRIES: Array<[string, string]> = [
  ['an embedded non-breaking space (U+00A0)', '.claude/rules/x\u00a0y.md'],
  ['an embedded zero-width space (U+200B)', '.claude/rules/x\u200by.md'],
  ['an embedded line separator (U+2028)', '.claude/rules/x\u2028y.md'],
  ['an embedded soft hyphen (U+00AD)', '.claude/rules/x\u00ady.md'],
  ['an embedded NEL control character (U+0085)', '.claude/rules/x\u0085y.md'],
  ['an embedded fullwidth solidus (U+FF0F)', '.claude/rules/x\uff0fy.md'],
  ['an embedded LATIN SMALL LETTER LONG S (U+017F)', '.claude/rules/x\u017fy.md'],
];

describe('RP-685 round 2 — loadRunnerConfig refuses an items[].allow entry carrying a non-ASCII or non-printable character anywhere, even when the family and the .md extension are otherwise valid (security review finding)', () => {
  it.each(NON_PRINTABLE_ASCII_ALLOW_ENTRIES)(
    'refuses an allow entry with %s',
    async (_label, entry) => {
      const { loadRunnerConfig } = await load();

      const result = loadRunnerConfig(withAllow([entry]));
      expect(result).toEqual({ ok: false, reason: 'invalid-items' });

      // Contrast, in the same row — a plain-ASCII entry one character shorter
      // (no inserted character at all) still passes.
      const canonical = loadRunnerConfig(withAllow(['.claude/rules/xy.md']));
      expect(canonical.ok).toBe(true);
    },
  );
});

/**
 * RP-685 round 2 — code review finding (test integrity): two spellings each
 * for the backslash rule and the leading-space rule, every one of them
 * ending in `.md` so the NEW positive rule above never refuses it first (the
 * round-1 table's own backslash row, `.claude/rules/x\..\hooks\g.mjs`, is
 * refused by the extension rule alone — the review's own finding). Mutation
 * evidence for each row (each mutation applied to `config.mjs`, observed,
 * then reverted; repeated by the round-3 code review in an out-of-tree copy):
 *
 *   - `.claude/rules/x\y.md` (a backslash inside the final component): with
 *     the `code === 0x5c` branch removed from
 *     `hasBackslashOrNonPrintableAsciiCharacter` (config.mjs), this ONE row alone
 *     turns green — every other check still passes this entry (the family
 *     prefix, the `.md` suffix, no ineligible component) — so this row
 *     isolates the backslash rule by itself.
 *   - `.claude\rules\x.md` (backslash used AS the path separator, so the
 *     whole string is a single component): the SAME removal leaves this row
 *     red — with no `/` anywhere the string never matches
 *     `.claude/rules/`'s own `startsWith` family-prefix test, so the family
 *     check refuses it regardless of the backslash rule. This row does not
 *     isolate the backslash check on its own; it is kept because it is the
 *     literal "otherwise eligible" spelling the round-2 brief names, and the
 *     non-isolation is itself the reported evidence.
 *   - `.claude/rules/ x.md` (a leading space on a later component): with the
 *     `component.startsWith(' ')` branch removed from
 *     `hasIneligibleComponent` (config.mjs), this ONE row alone turns
 *     green — isolating the leading-space rule.
 *   - ` .claude/rules/x.md` (a leading space on the WHOLE entry, i.e. on its
 *     first component): the SAME removal leaves this row red too, but for
 *     the SAME branch — the leading space sits on the path's first
 *     component (` .claude`), which the very same `startsWith(' ')` check
 *     also catches; once it is removed, the family-prefix check is what
 *     refuses it next (the entry no longer starts with the literal text
 *     `.claude/rules/`). Both rows exercise one branch, not two; kept for
 *     the same literal-spelling reason as the backslash pair above.
 */
describe('RP-685 round 2 — loadRunnerConfig refuses a backslash or a leading space on an otherwise-eligible, .md-ending allow entry (test integrity finding)', () => {
  it('refuses a backslash inside the final component, and a backslash used as the family separator', async () => {
    const { loadRunnerConfig } = await load();

    const backslashInComponent = loadRunnerConfig(withAllow(['.claude/rules/x\\y.md']));
    expect(backslashInComponent).toEqual({ ok: false, reason: 'invalid-items' });

    const backslashAsSeparator = loadRunnerConfig(withAllow(['.claude\\rules\\x.md']));
    expect(backslashAsSeparator).toEqual({ ok: false, reason: 'invalid-items' });

    const canonical = loadRunnerConfig(withAllow(['.claude/rules/workflow.md']));
    expect(canonical.ok).toBe(true);
  });

  it('refuses a leading space inside a later component, and a leading space on the whole entry', async () => {
    const { loadRunnerConfig } = await load();

    const leadingSpaceComponent = loadRunnerConfig(withAllow(['.claude/rules/ x.md']));
    expect(leadingSpaceComponent).toEqual({ ok: false, reason: 'invalid-items' });

    const leadingSpaceWholeEntry = loadRunnerConfig(withAllow([' .claude/rules/x.md']));
    expect(leadingSpaceWholeEntry).toEqual({ ok: false, reason: 'invalid-items' });

    const canonical = loadRunnerConfig(withAllow(['.claude/rules/workflow.md']));
    expect(canonical.ok).toBe(true);
  });
});

describe("RP-685 — loadRunnerConfig caps items[].allow at the flag writer's own MAX_ALLOW_ENTRIES", () => {
  it('matches the exported constant unattended-flag.mjs caps writes at', async () => {
    const { MAX_ALLOW_ENTRIES } = await import(
      pathToFileURL(path.join(runnerDir, '..', 'unattended-flag.mjs')).href
    );
    expect(MAX_ALLOW_ENTRIES).toBe(64);
  });

  it('refuses an allow list one entry past the cap, and accepts one at the cap', async () => {
    const { loadRunnerConfig } = await load();
    const { MAX_ALLOW_ENTRIES } = await import(
      pathToFileURL(path.join(runnerDir, '..', 'unattended-flag.mjs')).href
    );
    const listOf = (n: number) => Array.from({ length: n }, (_, i) => `.claude/rules/r${i}.md`);

    const atCap = loadRunnerConfig(withAllow(listOf(MAX_ALLOW_ENTRIES)));
    expect(atCap.ok).toBe(true);

    const overCap = loadRunnerConfig(withAllow(listOf(MAX_ALLOW_ENTRIES + 1)));
    expect(overCap).toEqual({ ok: false, reason: 'invalid-items' });
  });
});
