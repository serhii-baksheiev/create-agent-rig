import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 P10 — the runner's exported `RUNNER_LIMITS_LINE` (`runner.mjs`) is
 * the one spelling of the threat-model limits the owner approved (c25903):
 * not a sandbox, operator privileges, operator-chosen items only. Three
 * documents promise the same text to a reader who never runs the CLI — the
 * template ADR, the template `AGENTS.md` runner section, and this
 * repository's own `docs/command-contract.md` "The runner layer" entry.
 * Per `invariants.md`'s "one mechanism, one implementation", each of those
 * three is checked against the constant itself, never against a
 * hand-copied string here, so a document that drifts from the constant
 * fails this test rather than silently disagreeing with it.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerModuleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'runner.mjs'),
).href;

/** Slice `text` from `startMarker` up to (not including) whichever of
 * `nextMarkers` occurs first after it — a plain substring cut, not a parser,
 * good enough to isolate one section of a markdown file for this check. */
const sliceSection = (text: string, startMarker: string, nextMarkers: string[]): string => {
  const start = text.indexOf(startMarker);
  if (start === -1) throw new Error(`section marker not found: ${startMarker}`);
  const rest = text.slice(start + startMarker.length);
  let end = rest.length;
  for (const marker of nextMarkers) {
    const idx = rest.indexOf(marker);
    if (idx !== -1 && idx < end) end = idx;
  }
  return startMarker + rest.slice(0, end);
};

describe('RP-619 P10 — the runner limits line is quoted verbatim in its own documentation', () => {
  it("the ADR, the template AGENTS.md runner section, and docs/command-contract.md's runner-layer entry all carry RUNNER_LIMITS_LINE verbatim", async () => {
    const { RUNNER_LIMITS_LINE } = await import(runnerModuleUrl);
    expect(typeof RUNNER_LIMITS_LINE).toBe('string');
    expect(RUNNER_LIMITS_LINE.length).toBeGreaterThan(0);

    const adr = await readFile(
      path.join(universal, 'docs', 'decisions', 'runner-layer.md'),
      'utf8',
    );
    const agents = await readFile(path.join(universal, 'AGENTS.md'), 'utf8');
    const commandContract = await readFile(
      path.join(repoRoot, 'docs', 'command-contract.md'),
      'utf8',
    );

    const agentsRunnerSection = sliceSection(agents, '## The opt-in runner layer', ['\n## ']);
    const commandContractRunnerEntry = sliceSection(commandContract, '- **The runner layer.**', [
      '\n- **',
      '\n### ',
      '\n## ',
    ]);

    expect(adr).toContain(RUNNER_LIMITS_LINE);
    expect(agentsRunnerSection).toContain(RUNNER_LIMITS_LINE);
    expect(commandContractRunnerEntry).toContain(RUNNER_LIMITS_LINE);

    expect(adr).toMatch(/not a sandbox/i);
    expect(adr).toMatch(/items from an untrusted source are not supported/i);
  });
});
