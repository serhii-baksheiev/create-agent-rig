import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 G20 / D7 — runner configuration is opt-in runner-layer payload,
 * loaded by the main-checkout runner path (the runtime ownership test belongs
 * to that entry point). This file pins only what installation can establish:
 * the shipped template is safe and parseable, the runner layer owns it, and
 * the existing unattended rulebook mechanism protects it.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerConfigPath = path.join(universal, '.claude', 'runner.json');
const configModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'config.mjs'),
).href;
const unattendedModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const loadConfig = () => import(configModuleUrl);
const loadUnattended = () => import(unattendedModuleUrl);

async function layers(): Promise<Record<string, string[]>> {
  return JSON.parse(await readFile(path.join(universal, 'layers.json'), 'utf8')) as Record<
    string,
    string[]
  >;
}

describe('RP-619 G20 — shipped runner configuration', () => {
  it('ships a parseable safe default configuration accepted by the existing config loader', async () => {
    const { loadRunnerConfig } = await loadConfig();
    const result = loadRunnerConfig(await readFile(runnerConfigPath, 'utf8'));

    expect(result).toMatchObject({
      ok: true,
      config: {
        permissionMode: 'auto',
        allowedTools: [],
        allowedMcpServers: [],
        maxAttemptsPerRun: 1,
      },
    });
    if (!result.ok) throw new Error(`shipped runner config was rejected: ${result.reason}`);
    expect(result.config.maxTurns).toEqual(expect.any(Number));
    expect(result.config.maxTurns).toBeGreaterThan(0);
  });

  it('leaves every optional execution bound to the existing config defaults', async () => {
    const { loadRunnerConfig, RUNNER_CONFIG_DEFAULTS } = await loadConfig();
    const result = loadRunnerConfig(await readFile(runnerConfigPath, 'utf8'));

    if (!result.ok) throw new Error(`shipped runner config was rejected: ${result.reason}`);
    expect(result.config).toMatchObject(RUNNER_CONFIG_DEFAULTS);
  });

  it('assigns runner.json only to the opt-in runner layer, leaving process and workflow installations unchanged', async () => {
    const manifest = await layers();
    expect(manifest.runner).toContain('.claude/runner.json');
    expect(manifest.process ?? []).not.toContain('.claude/runner.json');
    expect(manifest.workflow ?? []).not.toContain('.claude/runner.json');
  });

  it('protects runner.json through the existing exported rulebook-path mechanism', async () => {
    const { RULEBOOK_PREFIXES, isRulebookPath } = await loadUnattended();

    expect(RULEBOOK_PREFIXES).toContain('.claude/runner.json');
    expect(isRulebookPath('.claude/runner.json')).toBe(true);
  });
});

/**
 * RP-603 slice 1 (case 10, design-603.md): the project role-routing file
 * joins the protected rulebook paths the same way `.claude/runner.json`
 * does above, and its reader ships only with the opt-in runner layer, the
 * same way `.claude/scripts/runner/config.mjs` does.
 */
describe('RP-603 — the project role-routing file is runner-layer payload', () => {
  it('assigns the role-routing reader to the runner layer only', async () => {
    const manifest = await layers();
    expect(manifest.runner).toContain('.claude/scripts/runner/role-routing.mjs');
    expect(manifest.process ?? []).not.toContain('.claude/scripts/runner/role-routing.mjs');
    expect(manifest.workflow ?? []).not.toContain('.claude/scripts/runner/role-routing.mjs');
  });

  it('protects .claude/subagent-routing.json through the existing exported rulebook-path mechanism', async () => {
    const { RULEBOOK_PREFIXES, isRulebookPath } = await loadUnattended();

    expect(RULEBOOK_PREFIXES).toContain('.claude/subagent-routing.json');
    expect(isRulebookPath('.claude/subagent-routing.json')).toBe(true);
  });
});
