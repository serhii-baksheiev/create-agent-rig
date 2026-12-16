import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const decisionsDir = path.join(universalDir, 'docs', 'decisions');
const layersJsonPath = path.join(universalDir, 'layers.json');

const rel = (p: string) => path.relative(repoRoot, p);

/**
 * RP-619a (red step, no production change): the runner layer
 * (`manifest.runner`) can cite a decision record that neither `process` nor
 * `workflow` lists. `layersDecisionEntries` below currently reads only
 * `process` and `workflow`, so such a record is wrongly reported as "missing
 * from the manifest" even though a real layer ships it. This test proves
 * that bug directly against the real, unmodified `layersDecisionEntries`:
 * it patches a temporary copy of the real `layers.json` with one entry
 * listed ONLY under `runner`, and restores the original bytes in `finally`
 * — pass or fail — so the repository is unchanged once the test has run.
 */
describe('RP-619a — layersDecisionEntries and the runner layer (red, no helper change yet)', () => {
  it('counts a record listed only under the runner layer as listed', async () => {
    const entry = 'docs/decisions/__rp619a-runner-only-fixture.md';
    const original = await readFile(layersJsonPath, 'utf8');
    const manifest = JSON.parse(original) as Record<string, string[]>;
    const patched = { ...manifest, runner: [...(manifest.runner ?? []), entry] };
    await writeFile(layersJsonPath, JSON.stringify(patched), 'utf8');
    try {
      const listed = await layersDecisionEntries();
      expect(listed).toContain(entry);
    } finally {
      await writeFile(layersJsonPath, original, 'utf8');
    }
  });
});

/**
 * AR-63 (second half, as re-scoped by the owner): the defect history and the
 * long rationale leave `.claude/skills/loop/SKILL.md` and `.claude/rules/*.md`
 * for `docs/decisions/<topic>.md`, and what stays behind is **the rule plus a
 * citation**.
 *
 * The records live under `templates/agent-os/universal/` — not in this repo's
 * root `docs/` — because `scripts/sync-agent-os.mjs` copies the universal layer
 * into both this repo and every generated project. A rule that cites
 * `docs/decisions/x.md` from a layer that does not ship the record is a dead
 * reference in every rig that installs it.
 *
 * What this file checks is the SHAPE of that arrangement, never its sentences:
 * which topics get a record, and how the split falls, is the implementer's
 * call. Deliberately absent, because the owner ruled them out of scope: any
 * token, byte or word budget for the files the rationale was cut out of.
 */

/** Every file under a directory, recursively, as absolute paths. */
async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) => {
      const p = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(p) : Promise.resolve([p]);
    }),
  );
  return files.flat();
}

type Record_ = { name: string; file: string; content: string };

/**
 * The records themselves.
 *
 * Throws — rather than returning `[]` — when the directory is absent, so that
 * every check below is red while the records have no home. A citation check
 * that passes vacuously is the exact failure this file exists to prevent.
 */
async function decisionRecords(): Promise<Record_[]> {
  let names: string[];
  try {
    names = (await readdir(decisionsDir)).filter((n) => n.endsWith('.md'));
  } catch {
    throw new Error(
      `${rel(decisionsDir)}/ does not exist — the extracted rationale has nowhere to live`,
    );
  }
  return Promise.all(
    names.sort().map(async (name) => ({
      name,
      file: path.join(decisionsDir, name),
      content: await readFile(path.join(decisionsDir, name), 'utf8'),
    })),
  );
}

/**
 * The `docs/decisions/*.md` entries `init` can ship, read from the one
 * manifest it reads (`packages/cli/src/commands/init.ts` loads
 * `layers.json` — since RP-180, `process` always installed and `workflow` an
 * opt-in a rig requests with `--layer workflow`; RP-617 added `runner`, a
 * third opt-in a rig requests with `--layer runner` — to decide what a
 * generated rig receives). A record can exist on disk and be cited by the
 * rulebook — both checked above — and still never reach ANY generated
 * project if no array names it, which is exactly the gap RP-185 shipped: the
 * hook cites `session-start-wire-format.md`, the file exists here, and
 * `layers.json` never named it. Reading the union of EVERY list the manifest
 * has — rather than naming `process`/`workflow` and leaving a third layer's
 * own list unread, the RP-619a gap this function closes — is deliberate
 * (mirroring `layers-split.test.ts`'s own `Object.values(manifest).flat()`):
 * a decision record legitimately belongs to whichever layer cites it
 * (`docs/decisions/workflow-layer-split.md`), and this check's own job is
 * "shipped by some layer, not left as a dead file on disk" — never "shipped
 * by Core specifically", which `test/template/layers-split.test.ts` pins for
 * the one topic (the workflow set) that actually is a classification call.
 */
async function layersDecisionEntries(): Promise<string[]> {
  const manifest = JSON.parse(
    await readFile(path.join(universalDir, 'layers.json'), 'utf8'),
  ) as Record<string, string[]>;
  return Object.values(manifest)
    .flat()
    .filter((entry) => entry.startsWith('docs/decisions/'));
}

type Citation = { from: string; target: string };

/** Every `docs/decisions/<name>.md` reference in the universal layer. */
async function citations(): Promise<Citation[]> {
  const found: Citation[] = [];
  for (const file of await walk(universalDir)) {
    const content = await readFile(file, 'utf8');
    for (const m of content.matchAll(/docs\/decisions\/([A-Za-z0-9._-]+\.md)/g)) {
      found.push({ from: rel(file), target: m[1]! });
    }
  }
  return found;
}

describe('decision records travel with the layer that cites them', () => {
  it('ships at least one record under the universal layer', async () => {
    const records = await decisionRecords();
    expect(records.map((r) => r.name)).not.toEqual([]);
  });

  // A citation is the whole point of the extraction: the rule stays, the
  // reasoning moves, and the reader follows a pointer. A pointer to a file the
  // generated project never received is worse than the paragraph it replaced.
  it('cites no record that does not exist', async () => {
    const records = await decisionRecords();
    const present = new Set(records.map((r) => r.name));
    const dead = (await citations())
      .filter((c) => !present.has(c.target))
      .map((c) => `${c.from} cites docs/decisions/${c.target}, which does not exist`);
    expect(dead).toEqual([]);
  });

  // The other direction: rationale nobody points at is a dump, not extraction.
  // Only the rulebook counts as a citer — a record cross-referencing another
  // record keeps a detached pair alive without anything reaching either.
  it('keeps no record that the rulebook never points at', async () => {
    const records = await decisionRecords();
    const fromRulebook = (await citations()).filter((c) => {
      const claude = `${path.join('templates', 'agent-os', 'universal', '.claude')}${path.sep}`;
      const rootDoc = path.join('templates', 'agent-os', 'universal', 'CLAUDE.md');
      return c.from.startsWith(claude) || c.from === rootDoc;
    });
    const cited = new Set(fromRulebook.map((c) => c.target));
    const orphans = records
      .filter((r) => !cited.has(r.name))
      .map((r) => `docs/decisions/${r.name} is cited by no rule, skill or CLAUDE.md`);
    expect(orphans).toEqual([]);
  });

  it('opens every record with a level-1 heading that names it', async () => {
    const records = await decisionRecords();
    const unnamed = records
      .filter((r) => {
        const first = r.content.split('\n').find((line) => line.trim() !== '') ?? '';
        return !/^#\s+\S/.test(first);
      })
      .map((r) => `docs/decisions/${r.name} does not open with a "# ..." heading`);
    expect(unnamed).toEqual([]);
  });

  // The same domain that must not travel in a skill must not travel in the
  // rationale extracted out of one: these files ship to other people's machines.
  it('carries no absolute host or personal path in a record', async () => {
    const records = await decisionRecords();
    const forbidden: Array<[string, RegExp]> = [
      ['a Windows drive path', /[A-Z]:\//],
      ['a macOS home path', /\/Users\/[a-z]/i],
      ['a Linux home path', /\/home\/[a-z]/i],
    ];
    const leaks: string[] = [];
    for (const record of records) {
      for (const [what, re] of forbidden) {
        if (re.test(record.content)) leaks.push(`docs/decisions/${record.name}: ${what}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  // Existence-on-disk and citation-by-the-rulebook (checked above) are both
  // necessary but neither is sufficient: `init` installs from `layers.json`,
  // not from the directory listing, so a record the manifest never names is
  // a record a generated rig never receives — a dead reference the moment a
  // shipped hook cites it. Checked in both directions, per
  // `.claude/rules/invariants.md` ("One mechanism, one implementation").
  it('is listed in layers.json for every record on disk, and vice versa', async () => {
    const onDisk = (await decisionRecords()).map((r) => `docs/decisions/${r.name}`).sort();
    const listed = (await layersDecisionEntries()).sort();
    const missingFromManifest = onDisk.filter((entry) => !listed.includes(entry));
    const missingFromDisk = listed.filter((entry) => !onDisk.includes(entry));
    expect({ missingFromManifest, missingFromDisk }).toEqual({
      missingFromManifest: [],
      missingFromDisk: [],
    });
  });

  it('reports a record layers.json does not list (mutation: drop the entry)', async () => {
    const onDisk = (await decisionRecords()).map((r) => `docs/decisions/${r.name}`).sort();
    const listed = (await layersDecisionEntries()).filter(
      (entry) => entry !== 'docs/decisions/gate-coverage.md',
    );
    const missingFromManifest = onDisk.filter((entry) => !listed.includes(entry));
    expect(missingFromManifest).toEqual(['docs/decisions/gate-coverage.md']);
  });

  it('reports a manifest entry with no file behind it (mutation: bogus entry)', async () => {
    const onDisk = (await decisionRecords()).map((r) => `docs/decisions/${r.name}`).sort();
    const listed = [...(await layersDecisionEntries()), 'docs/decisions/nope.md'];
    const missingFromDisk = listed.filter((entry) => !onDisk.includes(entry));
    expect(missingFromDisk).toEqual(['docs/decisions/nope.md']);
  });

  // RP-537: the runner layer gets its own decision record, installed ONLY
  // with `runner` (base/process-only installs stay unchanged). Named
  // directly, rather than left to the generic checks above, so the record's
  // absence is red on its own — those checks are vacuously true over zero
  // matching files until something names `runner-layer.md` specifically.
  it('ships docs/decisions/runner-layer.md, listed under some layer in layers.json', async () => {
    const onDisk = (await decisionRecords()).map((r) => r.name);
    const listed = await layersDecisionEntries();
    const missing: string[] = [];
    if (!onDisk.includes('runner-layer.md')) {
      missing.push('docs/decisions/runner-layer.md is not on disk under docs/decisions/');
    }
    if (!listed.includes('docs/decisions/runner-layer.md')) {
      missing.push('docs/decisions/runner-layer.md is not listed under any layer in layers.json');
    }
    expect(missing).toEqual([]);
  });

  it('does not ship generator-only RP tracker keys or CLI paths in the capability-coverage record', async () => {
    const leaks: string[] = [];
    const record = (await decisionRecords()).find(
      (entry) => entry.name === 'capability-coverage.md',
    );
    if (record !== undefined) {
      const trackerKeys = [...record.content.matchAll(/\bRP-\d+\b/g)].map((match) => match[0]);
      for (const trackerKey of new Set(trackerKeys)) {
        leaks.push(`docs/decisions/${record.name}: generator tracker key ${trackerKey}`);
      }
      if (record.content.includes('packages/cli/')) {
        leaks.push(`docs/decisions/${record.name}: generator CLI implementation path`);
      }
    }

    expect(leaks).toEqual([]);
  });
});
