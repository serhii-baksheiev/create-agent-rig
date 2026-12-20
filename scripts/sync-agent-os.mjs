// Dogfooding (PLAN.md phase 5): this repo runs under the agent-os it ships.
// Composes CLAUDE.md + .claude/ from templates/agent-os/universal — the one
// payload the package ships (RP-177 retired the per-target stack overlays) —
// plus this repo's own node-ts conventions, which live OUTSIDE templates/
// and outside the npm `files` list precisely because they are this repo's
// own and not a payload any generated rig receives (`scripts/dogfood/`,
// itself an elevated path via the `scripts/` entry below), plus the
// hand-maintained repo addendum.
//
//   node scripts/sync-agent-os.mjs           # write the composed files
//   node scripts/sync-agent-os.mjs --check   # exit 1 if anything drifted
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncCodexAdapters } from './sync-codex-adapter.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const overlays = [path.join(repoRoot, 'scripts', 'dogfood', 'node-ts')];
const check = process.argv.includes('--check');

// Claude files are the authoring surface; refresh (or verify) their native
// Codex projections before composing this repository's dogfood copy.
syncCodexAdapters({ check });

const substitute = (content) => content.replaceAll('__PROJECT_NAME__', 'create-agent-rig');

/**
 * This repo's own elevated-tier paths — the ones `detect-missed-gate.mjs` sweeps.
 *
 * The generated configuration owns an elevated-path block for a generated
 * repository; this repository has its own paths. Dogfooding replaces the block
 * rather than appending a second one: one list, one home, and every entry a real
 * directory in this tree.
 */
const ELEVATED_PATHS = [
  '.github/workflows/', // what runs on every push, and what deploys
  'scripts/', // prepare + the dogfooding sync itself
  // The git-hook layer. It runs on every commit BY ANY AUTHOR — the one gate a
  // PreToolUse hook cannot cover, because a human editing a file never reaches
  // one. Declared with the pre-commit secret check that landed in it (AR-49 b):
  // until then this directory held only `lint && typecheck && test:unit`, and a
  // merge that quietly emptied it would have looked like a formatting change.
  //
  // ⚠ Unlike most entries here, `.husky/` exists ONLY in this repository —
  // neither template ships a git-hook directory. So this line declares a gate
  // over a real directory in THIS tree and deliberately has no template twin.
  '.husky/',
  'package.json', // the publish manifest: files, bin, version
  'probity.config.mjs',
  'tools/dogfood/',
  'pnpm-workspace.yaml',
  'templates/agent-os/universal/.claude/hooks/', // the enforcement layer
  'templates/agent-os/universal/.claude/scripts/', // and the sweeps that watch it
  'templates/agent-os/universal/.claude/settings.json', // the hook wiring
  // The gates themselves. An agent spec or a driver skill decides what gets
  // blocked and what gets waved through, so a merge that quietly re-scopes one
  // disarms the review layer as surely as unwiring a hook does.
  //
  // Declared only now, because until the sweep learned to see a rulebook
  // outside the repository root these two lines would have matched nothing —
  // a declaration that reports "clean" while looking nowhere is worse than an
  // honest gap.
  'templates/agent-os/universal/.claude/agents/',
  'templates/agent-os/universal/.claude/skills/',
  'templates/agent-os/universal/.agents/',
  'templates/agent-os/universal/.codex/',
  // RP-680: the template SOURCE of the runner layer's OpenCode guard
  // plugin tree — the one file standing between every OpenCode tool call
  // and the real guards, declared the same way `.codex/` above is.
  'templates/agent-os/universal/.opencode/',
  'templates/agent-os/universal/AGENTS.md',
  // The rules themselves: the autonomy tiers and the Never list are authored
  // here, and the sweep's own reason for exempting the rulebook from "inert" is
  // "a merged PR rewriting the autonomy tiers". That text lives in this repo.
  'templates/agent-os/universal/.claude/rules/',
  // RP-211: the file that decides which payload files reach a generated
  // project per layer (`packages/cli/src/commands/init.ts` reads it) — a
  // merge that quietly narrowed or emptied the file list of a layer is a
  // Tier-2 change same as the rest of this block.
  'templates/agent-os/universal/layers.json',
  'templates/agent-os/universal/CLAUDE.md',
  '.agents/',
  '.codex/',
  // RP-680: the SYNCED root copy of the runner layer's OpenCode guard
  // plugin tree — what `guard-rulebook`/`unattended-flag.mjs` protect in
  // THIS checkout.
  '.opencode/',
  'AGENTS.md',
  // RP-186: CLAUDE.md is now a separately-authored shim, not a byte-identical
  // copy of AGENTS.md — declared in its own right, same as AGENTS.md above.
  'CLAUDE.md',
  // The rationale extracted out of those rules (AR-63). Declaring it is only
  // half of what it needs: `.md` is inert to the sweep unless the path counts
  // as rulebook, so `isDecisionRecord` in `detect-missed-gate.mjs` is the other
  // half, and a declaration without it reports clean over every record.
  //
  // BOTH the source and the synced copy — the convention `.claude/` joined
  // under AR-51 (its entry is the last in this list), while the root `CLAUDE.md` is still
  // declared only through its source. The reason here is the reader, not the sweep:
  // `elevatedPathsIn` compares with a start-anchored `startsWith`, so neither
  // path covers the other, and a decision record is the one synced artifact a
  // human is expected to open at its root path — a finding naming only the
  // template source would send them to the file they were not reading.
  'templates/agent-os/universal/docs/decisions/',
  'docs/decisions/',
  // The repository's own contract surfaces (RP-13 conformance): a schema
  // here decides what another repository's workflow accepts, so a change to
  // one is reviewed like a public API change.
  'contracts/',
  // This repo's own node-ts conventions (RP-177): not a template payload any
  // generated rig receives — outside `templates/` and outside the npm `files`
  // list on purpose — but load-bearing here exactly as the universal sources
  // above are, and `scripts/` already covers it; declared explicitly anyway,
  // on the same ground as every other entry in this block: a declaration a
  // reader has to infer from a prefix is a declaration nobody checks.
  'scripts/dogfood/',
  // RP-22: the integrations declaration/registry code. It is untrusted
  // committed input and the closed set of routes Rig will spawn through in
  // later slices, so it is reviewed like the rest of this elevated set from
  // the day the pure S1 code lands, not only once a spawning slice ships. Its
  // contract schema needs no entry of its own — `contracts/` below already
  // covers every path under it, including `contracts/integrations/`, and a
  // second, narrower entry would be a second spelling of the same fact
  // (gate cycle 1 advisory (h); `.claude/rules/invariants.md`, "one spelling
  // of a fact").
  'packages/cli/src/integrations/',
  // …and the command that drives those modules: it spawns the providers and
  // edits `.mcp.json` and `.codex/config.toml`, so it is the same surface one
  // directory over (RP-193 triage under RP-202).
  'packages/cli/src/commands/integrations.ts',
  // RP-445: integrations freshness, the one networked command of the CLI.
  'packages/cli/src/commands/freshness.ts',
  // The composed copy of the rulebook — what actually RUNS in this checkout.
  // Until AR-51 only the template sources above were declared, on the ground
  // that the drift test catches an edit to the synced copy. It does, at commit
  // time; the gate sweep reads THIS list at merge time, and a merge that
  // rewrote `.claude/hooks/` here while the templates stayed put would have
  // failed the drift test AND passed the sweep. Declaring both closes that.
  '.claude/',
  // RP-61: the detection contract `preflight.mjs` and `claim-records.mjs`
  // both read — it decides whether preflight STOPs and what a claim's scope
  // fingerprint watches, so a rewrite is reviewed like the rest of this
  // block. The exact file, never `.rig/`: `.rig/claims/<id>.json` is the
  // baseline a SELECT creates for itself on every queue merge, and declaring
  // the directory would flag essentially all of them.
  '.rig/revalidation.json',
  // RP-217: the template SOURCE of the RP-61 contract above — the seed a
  // generated workflow rig's own sweep reads from its copy of this file, not
  // only the synced root copy this checkout runs under.
  'templates/agent-os/universal/.rig/revalidation.json',
];

const withElevatedPaths = (claudeMd) =>
  claudeMd.replace(
    /```elevated-paths\n[\s\S]*?```/,
    `\`\`\`elevated-paths\n${ELEVATED_PATHS.join('\n')}\n\`\`\``,
  );

/** target path (repo-relative) -> composed content */
function compose() {
  const out = new Map();

  const addTree = (baseDir) => {
    if (!existsSync(baseDir)) throw new Error(`missing template dir: ${baseDir}`);
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (entry.isFile()) {
          const rel = path.relative(baseDir, abs).replaceAll('\\', '/');
          if (rel === 'CLAUDE.md' || rel === 'AGENTS.md') continue; // handled separately below
          // RP-256 slice 1: the nested Rig shim a CLAUDE.md-coexistence
          // install writes at `.claude/CLAUDE.md` — this repo's own root
          // CLAUDE.md already plays that role for its own dogfood copy (it
          // is never installed alongside a pre-existing one here), so the
          // nested template is a `packages/cli` payload, not something this
          // repo's own composed `.claude/` should carry a second copy of.
          if (rel === '.claude/CLAUDE.md') continue;
          if (rel === 'layers.json') continue; // init-manifest, not project content
          if (rel === 'PLAN.md') continue; // this repo has its own owner-authored plan
          out.set(rel, substitute(readFileSync(abs, 'utf8')));
        }
      }
    };
    walk(baseDir);
  };

  addTree(universal);
  for (const overlay of overlays) addTree(overlay);

  // AGENTS.md is canonical: it carries the full rulebook, the elevated-paths
  // declaration and this repo's own addendum. CLAUDE.md is authored as a short,
  // static shim in templates/agent-os/universal/CLAUDE.md (an `@AGENTS.md`
  // import plus Claude-only notes) and needs no composition beyond the
  // `__PROJECT_NAME__` substitution every template file already gets above —
  // it carries no elevated-paths block and no addendum of its own, because the
  // import is how both reach a Claude Code session.
  const addendum = readFileSync(path.join(repoRoot, '.claude', 'CLAUDE.addendum.md'), 'utf8');
  const canonicalRulebook =
    withElevatedPaths(substitute(readFileSync(path.join(universal, 'AGENTS.md'), 'utf8'))) +
    '\n---\n\n' +
    addendum;
  out.set('AGENTS.md', canonicalRulebook);
  out.set('CLAUDE.md', substitute(readFileSync(path.join(universal, 'CLAUDE.md'), 'utf8')));

  // Repo-specific override: the unit suite already runs in pre-commit and in
  // CI, so this repo's stop gate keeps only the cheap checks (owner decision,
  // 2026-12-15).
  out.set('.claude/hooks/dod-checks.json', JSON.stringify(['pnpm lint', 'pnpm typecheck']) + '\n');
  // Repo-specific override, same class as the one above: this repo's queue lives
  // on a Jira board, while a generated project must stay on the zero-setup
  // `plan-md` default — it has no Jira, no credentials and no board of ours.
  //
  // Why an override rather than editing the file in place: `.claude/queue.json`
  // is COMPOSED from the template, so an in-place edit is drift and `--check`
  // fails. And why not exempt the file from composition instead — the obvious
  // alternative: an exempted file is one the drift check stops reading, which is
  // precisely the silent divergence `--check` exists to catch.
  //
  // It DERIVES rather than replaces: the two keys this repo decides are set over
  // whatever the template ships, so a key added there later (a schema version, a
  // state-file path, new default options) reaches this repo on the next sync
  // instead of being silently dropped by a literal.
  //
  // `maxGateRounds` is the owner's standing ruling (AR-103), applied HERE and only
  // here: this repository's own gate gets three rounds, and the generated default
  // stays unchanged for every project the rig generates. A generated project raising
  // its own cap is that project's decision to make, and AR-103 owns whether the
  // default itself moves. `maxDelegatedRounds` is likewise repository-only:
  // this recovery needs seven separately head-bound delegated grants under owner
  // permission, while generated rigs retain their one-round default in
  // delegated-decision.mjs.
  // See test/template/delegated-rounds.test.ts:
  // "admits H7/R10 as the seventh real grant and tenth real consume",
  // "refuses fresh-head H8 and R11 without advancing either durable count"
  // and "absent maxDelegatedRounds defaults to 1: a first record succeeds, a second for the same ticket+branch is refused".
  out.set(
    '.claude/queue.json',
    JSON.stringify(
      {
        ...JSON.parse(out.get('.claude/queue.json')),
        adapter: 'jira',
        // The boards this repository's loop can run on; the active one is the
        // per-checkout selector `.claude/queue.board` (`queue/index.mjs board
        // <name>`), falling back to `board`. `owner` is this checkout's name for
        // the `owner-<name>` marker (AR-132): an item marked for another
        // repository is held here — and each board spells that name its own way.
        board: 'AR',
        boards: {
          AR: { project: 'AR', owner: 'create-agent-rig' },
          RP: { project: 'RP', owner: 'rig' },
        },
        options: { maxGateRounds: 3, maxDelegatedRounds: 7 },
      },
      null,
      2,
    ) + '\n',
  );
  return out;
}

const composed = compose();
const drifted = [];

for (const [rel, content] of composed) {
  const target = path.join(repoRoot, rel);
  if (check) {
    const current = existsSync(target) ? readFileSync(target, 'utf8') : null;
    if (current !== content) drifted.push(rel);
  } else {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    console.log(`synced ${rel}`);
  }
}

if (check && drifted.length > 0) {
  console.error(
    `agent-os drift detected in:\n${drifted.map((f) => `  - ${f}`).join('\n')}\n` +
      'Edit templates/agent-os (or .claude/CLAUDE.addendum.md) and run: node scripts/sync-agent-os.mjs',
  );
  process.exit(1);
}
