// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — the install
// bullets near the end of "Shape."): the OpenCode guard module and plugin
// ship ONLY with the opt-in `runner` layer, never with `process` or
// `workflow`, and `.opencode/` joins the protected rulebook paths so an
// unattended session may not edit it. Mirrors the existing patterns in
// `test/template/runner-install.test.ts` ("protects runner.json through the
// existing exported rulebook-path mechanism") and
// `test/template/layers-split.test.ts`.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const unattendedModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs'),
).href;
const loadUnattended = () => import(unattendedModuleUrl);

async function layers(): Promise<Record<string, string[]>> {
  return JSON.parse(await readFile(path.join(universal, 'layers.json'), 'utf8')) as Record<
    string,
    string[]
  >;
}

describe('RP-680 — the OpenCode guard module and plugin are runner-layer payload', () => {
  it('assigns the guard module to the runner layer only', async () => {
    const manifest = await layers();

    expect(manifest.runner).toContain('.claude/scripts/runner/opencode-guard.mjs');
    expect(manifest.process ?? []).not.toContain('.claude/scripts/runner/opencode-guard.mjs');
    expect(manifest.workflow ?? []).not.toContain('.claude/scripts/runner/opencode-guard.mjs');
  });

  it('assigns the plugin shell to the runner layer only', async () => {
    const manifest = await layers();

    expect(manifest.runner).toContain('.opencode/plugins/rig-guard/index.js');
    expect(manifest.process ?? []).not.toContain('.opencode/plugins/rig-guard/index.js');
    expect(manifest.workflow ?? []).not.toContain('.opencode/plugins/rig-guard/index.js');
  });

  it('protects .opencode/ through the existing exported rulebook-path mechanism', async () => {
    const { RULEBOOK_PREFIXES, isRulebookPath } = await loadUnattended();

    expect(RULEBOOK_PREFIXES).toContain('.opencode/');
    expect(isRulebookPath('.opencode/plugins/rig-guard/index.js')).toBe(true);
  });
});
