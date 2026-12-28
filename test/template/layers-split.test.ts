// RP-180: `templates/agent-os/universal/layers.json` splits the single
// install array into `process` (Lean Core, always installed) and `workflow`
// (the experimental, opt-in autonomous multi-session layer — `init
// --layer workflow`). Two things can drift silently once a split like this
// exists, and this file is the mechanical check for both, per
// `invariants.md`'s "one mechanism, one implementation":
//
//  1. the WORKFLOW set itself — an entry could be added or removed from
//     `layers.json` without anyone deciding whether it belongs there;
//  2. a CORE `.mjs` file could come to `import` a WORKFLOW file — which
//     would break every core-only install the moment that import runs,
//     exactly the failure `docs/decisions/workflow-layer-split.md` explains
//     `verdict.mjs`/`lib/gate-coverage.mjs`/`run-journal.mjs` had to be
//     pulled out of the workflow set to avoid.
//
// Limit, stated because it is the same one `queue.test.ts`'s import sweep
// states for the same reason: only `from '…'` and `import('…')` naming a
// relative `.mjs` path are read. A dynamically assembled specifier is
// invisible to it, and always has been to every sibling check of this shape.
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universalDir = path.join(repoRoot, 'templates', 'agent-os', 'universal');

async function layers(): Promise<Record<string, string[]>> {
  return JSON.parse(await readFile(path.join(universalDir, 'layers.json'), 'utf8')) as Record<
    string,
    string[]
  >;
}

// The named set RP-180 decided on — pinned so an entry cannot join or leave
// `workflow` without this test being updated on purpose. Grouped exactly as
// `docs/decisions/workflow-layer-split.md` explains them.
const EXPECTED_WORKFLOW = new Set([
  // the loop and pr-ship skills, and their Codex mirror
  '.claude/skills/pr-ship/SKILL.md',
  '.claude/skills/loop/SKILL.md',
  '.agents/skills/pr-ship/SKILL.md',
  '.agents/skills/loop/SKILL.md',
  // RP-195 slice 5: plan-slices, the workflow-layer decomposition skill, and
  // its Codex mirror
  '.claude/skills/plan-slices/SKILL.md',
  '.agents/skills/plan-slices/SKILL.md',
  // RP-203: release-propose, the evidence-to-proposal skill, its Codex
  // mirror, and the read-only script it gathers evidence with
  '.claude/skills/release-propose/SKILL.md',
  '.agents/skills/release-propose/SKILL.md',
  '.claude/scripts/release-evidence.mjs',
  // PR-lifecycle helpers (verdict.mjs/lib/gate-coverage.mjs/run-journal.mjs
  // are the one exception — they stay core; see the decision record)
  '.claude/scripts/detect-missed-gate.mjs',
  '.claude/scripts/decision-router.mjs',
  '.claude/scripts/reconcile-external-prs.mjs',
  // RP-228: the read-only token-economics report over the dispatch evidence
  // RP-225 journals — meaningful only once the loop/pr-ship dispatch lifecycle
  // exists to journal it
  '.claude/scripts/token-report.mjs',
  // RP-222: the pre-claim/pre-PR duplicate-work check the loop and pr-ship
  // skills run before taking up or shipping a ticket
  '.claude/scripts/duplicate-work.mjs',
  // RP-224: the bounded continuation note composed/posted on a workflow-level
  // stop (escalation/blocker/pause/terminated), so a second controller can
  // resume from durable, shared evidence alone
  '.claude/scripts/continuation.mjs',
  // RP-340: the durable evidence a `delegated` authority's resolution of an
  // owner-gated decision leaves behind — `.rig/decisions/<ticket>.jsonl` —
  // so a replacement controller can tell an already-made delegated decision
  // from an unresolved owner one without depending on conversational memory
  '.claude/scripts/delegated-decision.mjs',
  // RP-312: shared item-owned record append/read
  '.claude/scripts/lib/item-records.mjs',
  // RP-312: artifact evidence entry point and its decision record
  '.claude/scripts/evidence-attach.mjs',
  'docs/decisions/artifact-evidence.md',
  // RP-443: external-provider version provenance, read-only evidence for
  // the same lifecycle evidence-attach.mjs feeds
  '.claude/scripts/lib/provider-provenance.mjs',
  // RP-356: the Outcome Evidence signal definitions and their decision record
  '.claude/scripts/lib/outcome-signals.mjs',
  '.claude/scripts/lib/evidence-query.mjs',
  'docs/decisions/outcome-signals.md',
  // RP-531: the shared gh-child timeout module
  '.claude/scripts/lib/gh.mjs',
  // the unattended run's own preflight, and the deploy verdict it reads
  '.claude/scripts/preflight.mjs',
  '.claude/scripts/run-state.mjs',
  // revalidation and claim-records (RP-53/RP-26 freeze: relocated, not changed)
  '.claude/scripts/revalidate.mjs',
  '.claude/scripts/revalidation-report.mjs',
  '.claude/scripts/lib/claim-records.mjs',
  // RP-554: shared admission for workflow-only queue adapters and claim flows.
  '.claude/scripts/lib/claim-admission.mjs',
  '.claude/scripts/lib/revalidation-evidence.mjs',
  '.claude/scripts/lib/revalidation-points.mjs',
  // RP-398: RP-305/RP-306's Mechanical TDD evidence contract (the
  // `lib/tdd-evidence.mjs` applicability/evidence core and the
  // `tdd-evidence.mjs` producer/shipping verifier) was an owner scope
  // correction, removed from the 1.2.0 release contract before it shipped —
  // it never belonged in `workflow`, and now it is in neither layer.
  '.rig/revalidation.json',
  // the queue seam
  '.claude/scripts/queue/core.mjs',
  '.claude/scripts/queue/plan-md.mjs',
  '.claude/scripts/queue/github-issues.mjs',
  '.claude/scripts/queue/spec-kit-import.mjs',
  '.claude/scripts/queue/spec-kit-jira.mjs', // RP-279: the importer's Jira target
  '.claude/scripts/queue/queue-config.mjs', // RP-279: queue.json reading shared with it
  '.claude/scripts/queue/jira.mjs',
  '.claude/scripts/queue/index.mjs',
  '.claude/scripts/queue/propose.mjs', // RP-209: root-safe entry point for filing proposals
  '.claude/scripts/queue/as-of.mjs',
  '.claude/scripts/queue/stop-class.mjs', // RP-341: the stop-class vocabulary
  '.claude/scripts/queue/checkout.mjs',
  '.claude/scripts/queue/state.mjs',
  '.claude/scripts/queue/gate-rounds.mjs',
  '.claude/queue.json',
  // RP-225 slice 2: the observe-only dispatch lifecycle hook. It lives under
  // `.claude/hooks/` like the process-layer guards, but it is workflow-layer
  // content — its one reader (`lib/gate-coverage.mjs`'s `witness` answer) is
  // itself only meaningful once `pr-ship`/`loop` are installed, and a
  // Core-only install has no run directory for it to write into at all.
  '.claude/hooks/record-dispatch.mjs',
  // RP-511 PR A: the bounded usage readers that hook (and, from PR B, the
  // controller-session usage hook) fold through — workflow-layer content for
  // the same reason record-dispatch.mjs is.
  '.claude/hooks/lib/usage-readers.mjs',
  // RP-511 PR B: the observe-only controller-session usage hook (Stop/SessionEnd).
  '.claude/hooks/record-session-usage.mjs',
  // journal and the decision records that document workflow-only mechanisms
  'journal/README.md',
  'docs/decisions/gate-coverage.md',
  'docs/decisions/closing-a-task.md',
  'docs/decisions/content-blind-revalidation.md',
  'docs/decisions/run-directory.md',
  'docs/decisions/spacing-rations-mechanisms.md',
  'docs/decisions/stop-conditions-in-a-file.md',
  'docs/decisions/two-empty-endings.md',
]);

describe('layers.json — the core/workflow split (RP-180)', () => {
  // RP-617: `runner` joins as a third, plumbing-only opt-in layer.
  it('has exactly `process`, `workflow` and `runner` as its top-level keys', async () => {
    expect(Object.keys(await layers()).sort()).toEqual(['process', 'runner', 'workflow']);
  });

  // RP-619 G1: `config.mjs` (`.claude/runner.json` validation) joined the
  // attempt-store pair. RP-619 G2+G3: `claude-dispatch.mjs` (dispatch argv,
  // digest, init-event inspection) joined it too. RP-619 G5: `stop-class.mjs`
  // (the item-f survivor-class table) joined it too. RP-619 G6:
  // `observer.mjs` (the attempt-branch observer outcome) joined it too.
  // RP-619 G7: `attribution.mjs` (default-branch-move attribution) joined it
  // too. RP-619 G8 adds `checks.mjs` for outside checks at the pushed head.
  // RP-619 G20 adds the opt-in runner configuration itself: core and workflow
  // installs must not receive a file that enables runner execution. RP-537:
  // the runner layer's own decision record joins the set too — installed
  // only with `runner`, so base (process-only) installs stay unchanged, per
  // the controller's decision for RP-537. RP-619 P6 adds `scope.mjs` (the
  // operator scope glob grammar `runner.json`'s `items[].scope` compiles
  // against). RP-619 P7 adds `verify.mjs` (the scope/credential/bound check
  // over an attempt's pushed diff). RP-680 adds `opencode-guard.mjs` (the
  // pure decision module behind the OpenCode executor) and the thin plugin
  // shell that delegates to it, `.opencode/plugins/rig-guard/index.js`,
  // and `opencode-dispatch.mjs` (the executor's pure/injectable core,
  // Decision 8), and `session.mjs` (one runner session).
  it('ships `runner` as exactly its own files, overlapping neither other layer', async () => {
    const manifest = await layers();
    expect(manifest.runner).toEqual([
      '.claude/scripts/runner/attempts.mjs',
      '.claude/scripts/runner/attribution.mjs',
      '.claude/scripts/runner/checks.mjs',
      '.claude/scripts/runner/claude-dispatch.mjs',
      '.claude/scripts/runner/clients.mjs',
      '.claude/scripts/runner/config.mjs',
      '.claude/scripts/runner/attempt-gate.mjs',
      '.claude/scripts/runner/gate-loop.mjs',
      '.claude/scripts/runner/gate-round.mjs',
      '.claude/scripts/runner/open-pr.mjs',
      '.claude/scripts/runner/await-checks.mjs',
      '.claude/scripts/runner/observer.mjs',
      '.claude/scripts/runner/opencode-dispatch.mjs',
      '.claude/scripts/runner/reviewer-dispatch.mjs',
      '.claude/scripts/runner/runner.mjs',
      '.claude/scripts/runner/scope.mjs',
      '.claude/scripts/runner/session.mjs',
      '.claude/scripts/runner/stop-class.mjs',
      '.claude/scripts/runner/verify.mjs',
      '.claude/scripts/runner/opencode-guard.mjs',
      '.claude/scripts/runner/role-routing.mjs',
      '.opencode/plugins/rig-guard/index.js',
      '.claude/runner.json',
      'docs/decisions/runner-layer.md',
    ]);
    const process_ = manifest.process ?? [];
    const workflow = manifest.workflow ?? [];
    const overlap = (manifest.runner ?? []).filter(
      (rel) => process_.includes(rel) || workflow.includes(rel),
    );
    expect(overlap).toEqual([]);
  });

  it('partitions every entry exactly once — no overlap, and nothing outside the two arrays', async () => {
    const manifest = await layers();
    const process_ = manifest.process ?? [];
    const workflow = manifest.workflow ?? [];
    const overlap = process_.filter((rel) => workflow.includes(rel));
    expect(overlap, 'listed in both layers').toEqual([]);
    expect(new Set(process_).size).toBe(process_.length);
    expect(new Set(workflow).size).toBe(workflow.length);
  });

  // Fact 1: the workflow set is exactly the one this ticket decided on — an
  // addition or removal here is a classification call, not a drive-by edit.
  it('the workflow layer is exactly the named set RP-180 decided on', async () => {
    const manifest = await layers();
    expect(new Set(manifest.workflow ?? [])).toEqual(EXPECTED_WORKFLOW);
  });

  // Fact 2: no core `.mjs` file imports a workflow file — a core-only install
  // (the default) must never ship a script whose module graph reaches for a
  // file that install never wrote.
  it('no core .mjs file imports a workflow-layer file', async () => {
    const manifest = await layers();
    const workflow = new Set(manifest.workflow ?? []);
    const coreScripts = (manifest.process ?? []).filter((rel) => rel.endsWith('.mjs'));

    const IMPORT = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[A-Za-z0-9._\-/]+\.mjs)['"]/g;
    const offenders: string[] = [];
    for (const rel of coreScripts) {
      const abs = path.join(universalDir, ...rel.split('/'));
      const dir = path.posix.dirname(rel.replaceAll('\\', '/'));
      const content = await readFile(abs, 'utf8');
      for (const match of content.matchAll(IMPORT)) {
        const target = path.posix
          .normalize(path.posix.join(dir, match[1] ?? ''))
          .replaceAll('\\', '/');
        if (workflow.has(target)) offenders.push(`${rel} -> ${target}`);
      }
    }
    expect(offenders, 'a core script importing a workflow-layer file').toEqual([]);
  });

  // Advisory (RP-180 round 3): the two arrays are the ONLY thing that decides
  // what a rig receives, so a file added under `templates/agent-os/universal/`
  // and forgotten in both arrays is a file no `init`/`create` ever installs —
  // silently, since nothing else here would notice. The reverse (a stale
  // entry naming a file that no longer exists) is caught by `initManifest`
  // itself failing to read it at install time, but nothing previously checked
  // the FORWARD direction independently of `layers.json`'s own two lists.
  //
  // Independently derived: this walks the actual directory tree on disk,
  // never the arrays under test, and excludes only the small, named set of
  // paths `packages/cli/src/commands/init.ts` is documented to handle
  // OUTSIDE the per-layer arrays — `CLAUDE.md`/`AGENTS.md` (`MAPS`, applied
  // unconditionally), `.codex/config.toml` (`STATIC_EXTRAS`, unconditional),
  // `.claude/settings.json`/`.codex/hooks.json` (generated wiring — read as a
  // source template and filtered by which hooks were actually installed,
  // never copied verbatim per layer), and `layers.json` itself (the manifest
  // being tested, not a payload file).
  it('the union of every layer in the manifest is exactly every payload file on disk `init` can install', async () => {
    const NOT_PER_LAYER = new Set([
      'CLAUDE.md',
      'AGENTS.md',
      // RP-256 slice 1: the nested CLAUDE.md-coexistence shim, applied
      // unconditionally alongside root `CLAUDE.md` — same `MAPS`-style
      // handling in `init.ts`, just the `nested` placement's path instead
      // of the `root` one.
      '.claude/CLAUDE.md',
      '.codex/config.toml',
      '.claude/settings.json',
      '.codex/hooks.json',
      'layers.json',
    ]);

    async function walk(dir: string): Promise<string[]> {
      const entries = await readdir(dir, { withFileTypes: true });
      const files = await Promise.all(
        entries.map(async (entry) => {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) return walk(abs);
          const rel = path.relative(universalDir, abs).split(path.sep).join('/');
          return [rel];
        }),
      );
      return files.flat();
    }

    const onDisk = new Set((await walk(universalDir)).filter((rel) => !NOT_PER_LAYER.has(rel)));
    const manifest = await layers();
    // Every key the manifest declares, not a hardcoded `process`/`workflow`
    // pair — so a future layer joining `layers.json` is covered automatically
    // instead of silently missing from this union.
    const union = new Set(Object.values(manifest).flat());

    const missingFromLayers = [...onDisk].filter((rel) => !union.has(rel)).sort();
    const missingFromDisk = [...union].filter((rel) => !onDisk.has(rel)).sort();
    expect({ missingFromLayers, missingFromDisk }).toEqual({
      missingFromLayers: [],
      missingFromDisk: [],
    });
  });
});
