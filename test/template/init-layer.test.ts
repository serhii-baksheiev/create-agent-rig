import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initFileContents, initManifest } from '../../packages/cli/src/commands/init.js';

/**
 * References init installs on purpose without the file behind them. Each needs
 * a reason, and CLAUDE.md must say the same thing to the reader — a silently
 * absent file is exactly the "gate looking at nothing" failure.
 */
const DOCUMENTED_ABSENT: Record<string, string> = {
  '.claude/hooks/dod-checks.json':
    'no layer ships one — RP-177 retired the stack overlay that used to; the ' +
    'install cannot know this repo’s commands, and CLAUDE.md says so as one of ' +
    'the four things left for the project to finish',
  '.claude/queue.state.json':
    'runtime state, written by the first close and gitignored — shipping one would ' +
    'commit a tier from whoever built the template',
  '.claude/gate-rounds.json':
    'runtime state, written by the first gate round and gitignored — shipping one ' +
    'would start every branch mid-cap',
  // AR-5: doctor reads the install manifest the CLI writes and an exemption list
  // the project authors; neither is a template file.
  '.claude/.rig-manifest.json':
    'written by the create/init/upgrade commands from the bytes they installed — a ' +
    'copy in the template would record somebody else’s install',
  '.claude/doctor-exemptions.json':
    'authored by the project: an exemption is a file AND a reason, and a shipped ' +
    'list would exempt hooks nobody here decided to exempt',
  // RP-180: the workflow layer is opt-in (`init --layer workflow`), so a
  // default (core-only) install never carries these — but the core rulebook
  // still names them, either to describe what the opt-in layer adds
  // (CLAUDE.md, autonomy.md, workflow.md) or to protect the path whether or
  // not that layer is installed (`unattended-flag.mjs`'s `RULEBOOK_PREFIXES`).
  // CLAUDE.md's "opt-in workflow layer" section says the same thing.
  '.claude/subagent-routing.json': 'authored by the project, and optional — no layer ships one',
  '.claude/queue.json':
    'ships only with the opt-in workflow layer — protected by ' +
    '`unattended-flag.mjs` either way, and described in CLAUDE.md’s opt-in ' +
    'workflow layer section',
  '.claude/scripts/queue/index.mjs':
    'the queue CLI the `loop` skill drives — part of the opt-in workflow ' +
    'layer, named in CLAUDE.md’s core "Work comes from the queue" bullet',
  '.claude/scripts/decision-router.mjs':
    'automated PR-lane routing — part of the opt-in workflow layer; ' +
    'workflow.md’s "PR flow" section names the core fallback when it is not ' +
    'installed',
  '.claude/scripts/detect-missed-gate.mjs':
    'the Tier-2 gate sweep — part of the opt-in workflow layer; autonomy.md ' +
    'says so where it is named',
  '.claude/scripts/reconcile-external-prs.mjs':
    'sorts merged PRs into queue/external/owner-directed lanes — part of the ' +
    'opt-in workflow layer; autonomy.md says so where it is named',
  '.claude/scripts/run-state.mjs':
    'the deploy HEALTHY/REGRESSION verdict that feeds the next automated ' +
    'selection — part of the opt-in workflow layer; autonomy.md’s ' +
    '"Post-deploy verification" says so',
  // RP-619 D7: the runner configuration is protected by Core's shared
  // unattended rulebook mechanism, but the file itself is runner-layer-only.
  // AGENTS.md's "opt-in runner layer" section names both facts.
  '.claude/runner.json':
    'ships only with the opt-in runner layer (`init --layer runner`), which ' +
    'implies workflow — Core and workflow-only installs omit it, while ' +
    '`unattended-flag.mjs` protects the path whenever it exists',
  // RP-256 slice 1: `initFileContents` here defaults to the `root`
  // placement (no repo to inspect at `/tmp/example-repo`) — the nested
  // shim ships only when `init` finds a pre-existing root CLAUDE.md, the
  // same conditional-presence shape every other entry in this map already
  // has, just decided by disk state instead of the opt-in layer flag.
  '.claude/CLAUDE.md':
    'ships only on a `nested` CLAUDE.md-coexistence install (a repo that ' +
    'already has its own root CLAUDE.md) — protected by ' +
    '`unattended-flag.mjs` either way, referenced from the RP-256 slice 1 ' +
    'coexistence decision record',
};

async function installed(): Promise<Map<string, string>> {
  return initFileContents('/tmp/example-repo');
}

describe('the init layer installs a rig with no dangling references', () => {
  it('references no .claude file it does not install', async () => {
    const files = await installed();
    const present = new Set(files.keys());
    const offences: string[] = [];
    const reference = /\.claude\/[A-Za-z0-9._\-/]+\.(?:md|mjs|json)/g;
    for (const [rel, content] of files) {
      for (const match of content.matchAll(reference)) {
        const target = match[0];
        if (present.has(target)) continue;
        if (target in DOCUMENTED_ABSENT) continue;
        offences.push(`${rel} -> ${target}`);
      }
    }
    expect(offences).toEqual([]);
  });

  // RP-186: this explanatory text lives in AGENTS.md (the canonical
  // rulebook) now — CLAUDE.md is a shim and carries none of it.
  it('explains every reference it leaves deliberately unbacked', async () => {
    const agentsMd = (await installed()).get('AGENTS.md');
    expect(agentsMd).toBeDefined();
    for (const target of Object.keys(DOCUMENTED_ABSENT)) {
      expect(agentsMd, target).toContain(path.basename(target));
    }
  });

  it('wires every hook it installs, and only those', async () => {
    const files = await installed();
    const settings = files.get('.claude/settings.json');
    expect(settings, 'init must ship the wiring, or the hooks never run').toBeDefined();
    const wired = [...settings!.matchAll(/\.claude\/hooks\/([A-Za-z0-9._-]+\.mjs)/g)].map(
      (m) => m[1],
    );
    const shipped = [...files.keys()]
      .filter((rel) => rel.startsWith('.claude/hooks/') && rel.endsWith('.mjs'))
      .filter((rel) => !rel.startsWith('.claude/hooks/lib/'))
      .map((rel) => path.basename(rel));
    expect([...new Set(wired)].sort()).toEqual(shipped.sort());
  });

  // The dangling-reference test above catches a name with no file. This is the
  // other direction, and it is the one that actually happened: a skill was added
  // to the process layer, init started installing it, and the map init hands the
  // reader still listed the previous four. A reader cannot use what nothing names.
  it('names every skill it installs in the map it hands the reader', async () => {
    const files = await installed();
    // RP-186: AGENTS.md is the canonical rulebook this reader-facing map lives
    // in; CLAUDE.md is a short shim that imports it rather than repeating it.
    const agentsMd = files.get('AGENTS.md');
    expect(agentsMd).toBeDefined();
    const skills = [...files.keys()]
      .filter((rel) => rel.startsWith('.claude/skills/') && rel.endsWith('/SKILL.md'))
      .map((rel) => rel.split('/')[2]!);
    expect(skills.length).toBeGreaterThan(0);
    for (const skill of skills) {
      expect(agentsMd, `${skill} is installed but unnamed in AGENTS.md`).toContain(skill);
    }
  });

  it('labels every installed upstream-test pointer as absent from the local rig', async () => {
    const files = await installed();
    const offences: string[] = [];
    const testPointer = /(?:test\/[A-Za-z0-9._\-/]+|[A-Za-z0-9._-]+)\.test\.(?:[cm]?[jt]s)\b/g;
    const absentLocally =
      /absent\s+(?:locally|in\s+(?:a|the)\s+generated\s+rig)|generated\s+projects?\s+(?:do|does)\s+not\s+carry|(?:does\s+not|doesn't|never)\s+ship(?:s|ped)?\s+(?:with|into|in)\s+(?:a|the)\s+generated\s+rig|neither\s+(?:file|suite|test)[\s\S]{0,40}ships?\s+(?:with|into|in)\s+(?:a|the)\s+generated\s+rig/i;
    for (const [rel, content] of files) {
      const isProseOrEnforcement =
        rel === 'CLAUDE.md' ||
        rel === 'AGENTS.md' ||
        rel.startsWith('.claude/agents/') ||
        rel.startsWith('.claude/rules/') ||
        rel.startsWith('.claude/hooks/') ||
        rel.startsWith('.claude/scripts/') ||
        rel.startsWith('.codex/agents/') ||
        rel.includes('/skills/');
      if (!isProseOrEnforcement) continue;
      const artifactDisclosure =
        /(?:all|every)[\s\S]{0,100}(?:test pointers?|tests? cited)[\s\S]{0,120}absent\s+(?:locally|in\s+(?:a|the)\s+generated\s+rig)/i.test(
          content.slice(0, 4_000),
        );
      for (const match of content.matchAll(testPointer)) {
        // This is a local test shape the installed new-invariant skill asks the
        // project to create, not an upstream citation offered as evidence.
        if (match[0].includes('.example.test.')) continue;
        if (artifactDisclosure) continue;
        const start = Math.max(0, (match.index ?? 0) - 320);
        const end = Math.min(content.length, (match.index ?? 0) + match[0].length + 320);
        if (!absentLocally.test(content.slice(start, end))) offences.push(`${rel} -> ${match[0]}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it.each([
    '.claude/hooks/guard-secret-file.mjs',
    '.claude/scripts/lib/secrets.mjs',
    '.claude/scripts/doctor.mjs',
  ])('%s keeps downstream test ownership conditional on manifest evidence', async (rel) => {
    const content = (await installed()).get(rel);
    expect(content, `${rel} must be installed`).toBeDefined();
    expect(content).not.toMatch(
      /the moment (?:you edit|one is edited)[^.]{0,100}(?:(?:its )?tests?|they)\s+(?:is|are)\s+(?:yours|the rig's own)/i,
    );
    expect(content).toMatch(/\.claude\/\.rig-manifest\.json|\.claude\/rules\/invariants\.md/);
  });

  it('substitutes every token — a token in a filename is a dead kill switch', async () => {
    for (const [rel, content] of await installed()) {
      expect(content, rel).not.toContain('__PROJECT_NAME__');
      expect(content, rel).not.toContain('__PROJECT_SCOPE__');
      expect(content, rel).not.toContain('__REGION__');
    }
  });

  it('installs only text files — substitution would corrupt anything else', async () => {
    for (const { rel, source } of await initManifest()) {
      if (source === null) continue;
      const buffer = await readFile(source);
      expect(buffer.subarray(0, 8192).includes(0), rel).toBe(false);
    }
  });
});
