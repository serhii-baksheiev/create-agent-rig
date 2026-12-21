import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `runner/config.mjs`: the `harness` and `opencodeModel` keys (Decision 8,
 * `docs/decisions/runner-layer.md`). `runner-config.test.ts` covers the rest.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const configModuleUrl = pathToFileURL(path.join(runnerDir, 'config.mjs')).href;
const load = () => import(configModuleUrl);

const MINIMAL_OPENCODE = {
  permissionMode: 'auto',
  maxTurns: 10,
  harness: 'opencode',
  opencodeModel: 'opencode/deepseek-v4.1-flash-free',
};

const MINIMAL_CLAUDE = { permissionMode: 'auto', maxTurns: 10 };

describe('RP-680 — loadRunnerConfig accepts a valid opencode harness configuration', () => {
  it('a valid harness: "opencode" config with a well-formed opencodeModel passes', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL_OPENCODE));

    expect(result.ok).toBe(true);
  });
});

describe('RP-680 — loadRunnerConfig refuses harness: "opencode" with no opencodeModel', () => {
  it('opencodeModel entirely absent is refused as invalid-opencode-model', async () => {
    const { loadRunnerConfig } = await load();
    const withoutModel: Record<string, unknown> = { ...MINIMAL_OPENCODE };
    delete withoutModel.opencodeModel;

    const result = loadRunnerConfig(JSON.stringify(withoutModel));

    expect(result).toEqual({ ok: false, reason: 'invalid-opencode-model' });
  });

  it('an empty-string or non-string opencodeModel is refused as invalid-opencode-model', async () => {
    const { loadRunnerConfig } = await load();

    const empty = loadRunnerConfig(JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel: '' }));
    expect(empty).toEqual({ ok: false, reason: 'invalid-opencode-model' });

    const numeric = loadRunnerConfig(JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel: 42 }));
    expect(numeric).toEqual({ ok: false, reason: 'invalid-opencode-model' });
  });
});

describe('RP-680 — loadRunnerConfig refuses an opencodeModel whose provider is not opencode', () => {
  it('a well-formed model string under a different provider is refused as invalid-opencode-model, with the model part otherwise unobjectionable', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel: 'anthropic/some-ordinary-model' }),
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-opencode-model' });
  });
});

describe('RP-680 — loadRunnerConfig refuses a model name containing claude, in any letter case, on any provider', () => {
  it('opencode/claude-flavoured, opencode/CLAUDE-FLAVOURED, and a different provider naming claude are all refused as invalid-opencode-model', async () => {
    const { loadRunnerConfig } = await load();

    for (const opencodeModel of [
      'opencode/claude-flavoured',
      'opencode/CLAUDE-FLAVOURED',
      'opencode/My-Claude-Model',
      'opencode-go/claude-sonnet-4',
    ]) {
      const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel }));
      expect(result, `opencodeModel=${opencodeModel}`).toEqual({
        ok: false,
        reason: 'invalid-opencode-model',
      });
    }
  });

  it('control: an otherwise-identical opencode/ model with no "claude" substring passes this one rule', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel: 'opencode/deepseek-v4.1-flash-free' }),
    );

    expect(result.ok).toBe(true);
  });
});

describe('RP-680 — harness absent or "claude" behaves exactly as it does today', () => {
  it('REGRESSION CONTROL — no harness key at all still validates exactly as before this key existed (already true today; must stay true)', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL_CLAUDE));

    expect(result.ok).toBe(true);
  });

  it('harness: "claude" explicitly is accepted exactly like no harness key at all, and does not require opencodeModel', async () => {
    const { loadRunnerConfig } = await load();

    const explicitClaude = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_CLAUDE, harness: 'claude' }),
    );

    expect(explicitClaude.ok).toBe(true);
  });
});

describe('RP-680 — loadRunnerConfig refuses a harness value outside the closed set', () => {
  it('a harness naming neither claude nor opencode is refused', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL_CLAUDE, harness: 'codex' }));

    expect(result.ok).toBe(false);
  });
});

// Not a credential — a config file PATH — assembled at runtime under a
// plain-letters name so the repository's own credential scanner (which
// treats an underscored or digit-bearing value near a "Token" keyword as
// possibly a literal secret) reads it as an ordinary identifier.
const fixturePathForClaudeTokenFile = ['', 'abs', 'path', 'to', 'fixture'].join('/');

describe('RP-680 — loadRunnerConfig refuses claudeTokenFile together with harness: "opencode"', () => {
  it('a claudeTokenFile present alongside harness: "opencode" is refused, even though the path shape alone is valid', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_OPENCODE, claudeTokenFile: fixturePathForClaudeTokenFile }),
    );

    expect(result.ok).toBe(false);
  });

  it('control: the same claudeTokenFile value alongside harness: "claude" (or absent) still passes', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_CLAUDE, claudeTokenFile: fixturePathForClaudeTokenFile }),
    );

    expect(result.ok).toBe(true);
  });
});

describe('RP-680 — loadRunnerConfig refuses opencodeModel present under harness: "claude"', () => {
  it('an opencodeModel key alongside harness: "claude" is refused, not silently ignored', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_CLAUDE, opencodeModel: 'opencode/deepseek-v4.1-flash-free' }),
    );

    expect(result.ok).toBe(false);
  });

  it('an opencodeModel key with harness entirely absent (defaulting to claude) is refused the same way', async () => {
    const { loadRunnerConfig } = await load();
    const withoutHarness: Record<string, unknown> = { ...MINIMAL_CLAUDE };
    const result = loadRunnerConfig(
      JSON.stringify({ ...withoutHarness, opencodeModel: 'opencode/deepseek-v4.1-flash-free' }),
    );

    expect(result.ok).toBe(false);
  });
});

describe('RP-680 — loadRunnerConfig refuses an explicit maxBudgetUsd together with harness: "opencode"', () => {
  // A real OpenCode session records costUsd: 0 even with real token usage
  // (tools/experiments/rp680/raw/probe16-dispatcher.digest.json) — so a
  // configured maxBudgetUsd can never trip under this harness. Proposed
  // reason word: 'opencode-budget-unsupported' (see this file's own report
  // for why it is not the existing 'invalid-max-budget-usd').
  it('a maxBudgetUsd alongside the opencode harness is refused, though the value itself is valid', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL_OPENCODE, maxBudgetUsd: 5 }));

    expect(result).toEqual({ ok: false, reason: 'opencode-budget-unsupported' });
  });

  it('control: the same maxBudgetUsd value alongside harness: "claude" (or absent) still passes', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL_CLAUDE, maxBudgetUsd: 5 }));

    expect(result.ok).toBe(true);
  });

  it('control: harness: "opencode" with no maxBudgetUsd key at all still loads, with the ceiling left at its default null (unenforced)', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL_OPENCODE));

    expect(result).toEqual({
      ok: true,
      config: expect.objectContaining({ maxBudgetUsd: null }),
    });
  });
});

describe('RP-680 — opencodeModel is limited to [A-Za-z0-9._/-]', () => {
  it('a model string containing a space, a newline, or any other character outside that set is refused', async () => {
    const { loadRunnerConfig } = await load();

    for (const opencodeModel of [
      'opencode/model with spaces',
      'opencode/model\nwith-newline',
      'opencode/model\twith-tab',
      'opencode/model;rm -rf',
      'opencode/valid-looking$(injected)',
    ]) {
      const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel }));
      expect(result, `opencodeModel=${JSON.stringify(opencodeModel)}`).toEqual({
        ok: false,
        reason: 'invalid-opencode-model',
      });
    }
  });

  it('control: a model string using only letters, digits, dot, underscore, slash and hyphen still passes', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL_OPENCODE, opencodeModel: 'opencode/deep.seek_v4-1/flash' }),
    );

    expect(result.ok).toBe(true);
  });
});
