import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { needsGit, skipUnless } from '../helpers/env.js';

const exec = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Same reason as in queue.test.ts: the TWO `check-ignore` spawns below take an
// explicit environment from the ONE shipped list. `check-ignore` consults the
// index, so an inherited GIT_INDEX_FILE aims it at another repository — the
// variable that already killed the ignore tests in that file once.
//
// 🔴 Scoped to those two on purpose, and the limit is stated rather than
// implied: the `git ls-files` spawn further down this file inherits its
// environment, and this file is NOT on the sweep list in git-env.test.ts.
// Both facts predate this block. They are the open item AR-2 (`two git spawns
// outside the env sweep`), whose premises were checked and hold — fixing them
// here would be taking a queue item that was never handed out. A comment
// claiming this file is GIT_DIR-safe throughout would be the overstatement
// invariants.md warns about, in the file that carries that scar.
const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/preflight.mjs'))
    .href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };

// AR-49(a). The router's credential vocabulary, read from the router.
//
// `SECRET_EXTENSIONS`, `SECRET_BASENAMES` and `SECURITY_WORDS` are module-private
// consts in decision-router.mjs — not exported, and exporting them is a change to
// an elevated file that this test has no business forcing. So they are parsed out
// of the source instead. The parse is asserted non-empty by a test of its own
// below: a rename that made this return `[]` would otherwise turn every
// derived-candidate assertion vacuously green, which is the exact failure mode a
// hand-copied list has.
const setLiteralOf = (source: string, name: string): string[] => {
  const declaration = source.indexOf(`${name} = new Set([`);
  if (declaration < 0) return [];
  const open = source.indexOf('[', declaration);
  const close = source.indexOf(']', open); // no member contains a bracket
  if (close < 0) return [];
  return [...source.slice(open + 1, close).matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
};

/**
 * One filename per way this repository answers "this file IS a credential".
 *
 * Derived, never restated — a restated list is the fourth copy the comment below
 * complains about. Three sources feed it:
 *
 *   - `SECRET_BASENAMES` and `SECRET_EXTENSIONS`, parsed out of the router;
 *   - `env` out of the router's `SECURITY_WORDS`, because `service.env` and
 *     `jira.env` are the form this repository's own tooling writes;
 *   - `CREDENTIAL_WORDS`, imported from `.claude/scripts/lib/secrets.mjs` — the
 *     14-word NAMED SUBSET the AR-49(b) ruling settled. That import is what ties
 *     the three ignore blocks to the one module the guards also read, so the
 *     ignore rule and the refusal cannot come to disagree about what a
 *     credential is.
 *
 * 🔴 **What is still committable, stated as a rule so it cannot go stale.**
 * `SECURITY_WORDS` has 55 members; 16 of them are ignored — the fourteen above
 * plus `env` and `key` — so **39 stay committable**. That is deliberate, not a
 * gap: the remainder is `auth`, `session`, `cors`, `acl`, `cert`, `keys`,
 * `crypto` and their kin, which are ordinary names in ordinary source. An ignore
 * rule over `*.session` would hide legitimate files, and a guard that fired on
 * them would be routed around within the week.
 *
 * The `39 = 55 − 16` form is deliberate. A hand-listed set is that fourth copy,
 * and the first attempt at one here was wrong on day one.
 *
 * The segment arm (`secrets/`, `credentials/`) is a directory, not a filename,
 * and a gitignore that swallowed either would hide legitimate source. It is
 * closed by `guard-secret-file` and the CI validator instead, which refuse a
 * commit rather than hiding a tree.
 */
const credentialFileNames = (
  source: string,
  credentialWords: ReadonlySet<string> = new Set(),
): string[] => {
  const names = [...setLiteralOf(source, 'SECRET_BASENAMES')];
  for (const extension of setLiteralOf(source, 'SECRET_EXTENSIONS'))
    names.push(`private.${extension}`);
  if (setLiteralOf(source, 'SECURITY_WORDS').includes('env')) names.push('jira.env');
  for (const word of credentialWords) names.push(`prod.${word}`);
  return names;
};

// The ruling AR-49(b) settled, read from the module the guards read. Imported
// rather than restated so the ignore blocks and the refusal share one list.
const { CREDENTIAL_WORDS } = (await import(
  pathToFileURL(path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/lib/secrets.mjs'))
    .href
)) as { CREDENTIAL_WORDS: ReadonlySet<string> };

const routerSource = await readFile(
  path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/decision-router.mjs'),
  'utf8',
);

// The elevated-path declaration this repo publishes, read the way the sweep
// reads it. Imported through a URL for the same reason as below: the script
// ships as plain .mjs with no type declarations.
type Detector = {
  parseElevatedPaths: (md: string) => string[] | null;
  elevatedPathsIn: (files: string[], elevatedPaths: string[]) => string[];
};

const loadDetector = async (): Promise<Detector> =>
  (await import(
    pathToFileURL(
      path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/detect-missed-gate.mjs'),
    ).href
  )) as Detector;

const loadDeclaredPaths = async (): Promise<string[]> => {
  const detector = await loadDetector();
  // RP-186: AGENTS.md is the canonical rulebook and carries the block.
  const agentsMd = await readFile(path.join(repoRoot, 'AGENTS.md'), 'utf8');
  const declared = detector.parseElevatedPaths(agentsMd);
  expect(declared).not.toBeNull();
  return declared!;
};

// PLAN.md phase 5: this repo runs under its own agent-os. CLAUDE.md and
// .claude/ are composed from templates/agent-os (universal + node-ts) by
// scripts/sync-agent-os.mjs; any drift between the templates and the checked-in
// copies fails here.
describe('dogfooding: the tool repo runs its own agent-os', () => {
  it('CLAUDE.md and .claude/ are in sync with templates/agent-os', async () => {
    await expect(
      exec(process.execPath, [path.join(repoRoot, 'scripts', 'sync-agent-os.mjs'), '--check']),
    ).resolves.toBeTruthy();
  });

  it('composes an eleventh repository-only delegated round without changing universal defaults', async () => {
    const repositoryQueue = JSON.parse(
      await readFile(path.join(repoRoot, '.claude', 'queue.json'), 'utf8'),
    ) as { options?: Record<string, unknown> };
    const universalQueue = JSON.parse(
      await readFile(
        path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'queue.json'),
        'utf8',
      ),
    ) as { options?: Record<string, unknown> };
    const { DEFAULT_MAX_DELEGATED_ROUNDS } = (await import(
      pathToFileURL(
        path.join(
          repoRoot,
          'templates',
          'agent-os',
          'universal',
          '.claude',
          'scripts',
          'delegated-decision.mjs',
        ),
      ).href
    )) as { DEFAULT_MAX_DELEGATED_ROUNDS: number };
    const { DEFAULT_MAX_GATE_ROUNDS } = (await import(
      pathToFileURL(
        path.join(
          repoRoot,
          'templates',
          'agent-os',
          'universal',
          '.claude',
          'scripts',
          'queue',
          'core.mjs',
        ),
      ).href
    )) as { DEFAULT_MAX_GATE_ROUNDS: number };

    expect(repositoryQueue.options).toMatchObject({
      maxGateRounds: 3,
      maxDelegatedRounds: 11,
    });
    expect(universalQueue.options?.maxDelegatedRounds).toBeUndefined();
    expect(DEFAULT_MAX_DELEGATED_ROUNDS).toBe(1);
    expect(DEFAULT_MAX_GATE_ROUNDS).toBe(3);
  });

  // RP-186: AGENTS.md is the composed, canonical rulebook that carries the
  // addendum; CLAUDE.md is a short shim with none of this text — it imports
  // AGENTS.md instead.
  it('the composed AGENTS.md names this repo and keeps the repo addendum', async () => {
    const agentsMd = await readFile(path.join(repoRoot, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('create-agent-rig');
    expect(agentsMd).toContain('generator repo addendum');
    // The universal-derived part is fully substituted. (The addendum below the
    // marker legitimately *documents* the token names, so it is exempt.)
    const [universalPart] = agentsMd.split('generator repo addendum');
    expect(universalPart).not.toContain('__PROJECT_NAME__');
  });

  it('the composed CLAUDE.md is a short shim that imports AGENTS.md', async () => {
    const claudeMd = await readFile(path.join(repoRoot, 'CLAUDE.md'), 'utf8');
    // The exact first line, not merely a prefix — `startsWith` alone would
    // also pass a line with trailing text on it, which is not the import.
    expect(claudeMd.split(/\r?\n/, 1)[0]).toBe('@AGENTS.md');
    expect(claudeMd).not.toContain('generator repo addendum');
    expect(claudeMd).not.toContain('## One operating system, two harnesses');
    expect(claudeMd.length).toBeLessThan(2000);
  });

  // The generated configuration's elevated-path block belongs to a generated
  // repository. This dogfood block must instead name paths that exist here;
  // otherwise the sweep can report "clean" while looking nowhere.
  it('declares elevated paths that actually exist in THIS repo', async () => {
    // Imported through a URL: the hook/script tree ships as plain .mjs with no
    // declarations, and a fabricated .d.ts for a template file would rot.
    const detector = (await import(
      pathToFileURL(
        path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/detect-missed-gate.mjs'),
      ).href
    )) as { parseElevatedPaths: (md: string) => string[] | null };
    // RP-186: AGENTS.md is the canonical rulebook and carries the
    // elevated-paths block; CLAUDE.md is a short shim that imports it and
    // declares no block of its own.
    const agentsMd = await readFile(path.join(repoRoot, 'AGENTS.md'), 'utf8');
    const declared = detector.parseElevatedPaths(agentsMd);
    expect(declared).not.toBeNull();
    expect(declared!.length).toBeGreaterThan(0);

    const { access } = await import('node:fs/promises');
    for (const declaredPath of declared!) {
      await expect(
        access(path.join(repoRoot, declaredPath)),
        `declared elevated path does not exist: ${declaredPath}`,
      ).resolves.toBeUndefined();
    }
    // and the enforcement layer itself is elevated here: weakening a hook is
    // precisely the change that must never slip through unreviewed
    expect(declared).toContain('templates/agent-os/universal/.claude/hooks/');
  });

  // AR-12. A file that carries its own ```elevated-paths``` block is a
  // declaration source: the sweep unions every such block into the list it
  // gates on. So a merge that DELETES such a block silently un-declares
  // whatever it declared, and the sweep afterwards reports "clean" while
  // looking nowhere. The only thing that makes that merge visible is the
  // declaring file itself sitting under a declared elevated path.
  //
  // Before RP-177 the sharp case was
  // templates/agent-os/stack/aws-cdk/.claude/rules/aws-cdk.md: its block
  // declared `infra/` for every generated AWS project. That stack is retired
  // along with the example; the general property the next test proves —
  // every self-declaring file sits under a declared path — still holds and is
  // what would catch the next one.
  it('declares every file that declares elevated paths of its own', async (ctx) => {
    skipUnless(ctx, needsGit(repoRoot).ok, needsGit(repoRoot).reason);
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();

    // One pass over the tracked markdown files: `git ls-files` never descends
    // into node_modules or .git, so the work is bounded by what is committed.
    // Only .md is scanned, because only a .md can be a declaration SOURCE the
    // sweep reads: `readDeclaredPaths` parses AGENTS.md, CLAUDE.md (since
    // RP-186 — a not-yet-migrated or held-back CLAUDE.md may still carry the
    // block) and .claude/rules/*.md, and nothing else. The one .mjs that
    // matters is scripts/sync-agent-os.mjs,
    // whose ELEVATED_PATHS is this repo's authoritative list — it is not scanned
    // here and does not need to be, because `scripts/` is itself declared. Move
    // that list elsewhere and this reasoning has to move with it.
    const { stdout } = await exec('git', ['ls-files', '*.md'], { cwd: repoRoot });
    const markdownFiles = stdout.split('\n').filter(Boolean);

    const declaringFiles: string[] = [];
    for (const relFile of markdownFiles) {
      // The root AGENTS.md is skipped, and NOT because the assertion would be
      // circular — it would simply fail: no declared path covers it. It is
      // exempt because three other mechanisms already cover it, and adding it to
      // the list would be a fourth. It is GENERATED by sync-agent-os.mjs, so a
      // hand-edit fails the drift check in CI; a legitimate edit goes through
      // `scripts/`, which IS declared; and deleting its block entirely makes the
      // sweep emit `no-elevated-paths-declared` rather than fall silent.
      // (RP-186: AGENTS.md is the canonical file that carries the block now;
      // CLAUDE.md never has one to skip.)
      if (relFile === 'AGENTS.md') continue;
      const content = await readFile(path.join(repoRoot, relFile), 'utf8');
      if (content.includes('```elevated-paths')) declaringFiles.push(relFile);
    }
    expect(declaringFiles.length).toBeGreaterThan(0);

    // Coverage is asked of the sweep itself rather than re-implemented here.
    // A hand-rolled prefix match would drift from `elevatedPathsIn` — and it
    // would miss the half that matters: a path can be declared and still be
    // dropped as inert, which is exactly how `.md` rulebooks were once
    // invisible to this gate.
    for (const relFile of declaringFiles) {
      expect(
        detector.elevatedPathsIn([relFile], declared).length > 0,
        `file declares elevated paths but is not itself under a declared elevated path — ` +
          `deleting its block would un-declare them and the sweep would report clean: ${relFile}`,
      ).toBe(true);
    }
  });

  // AR-51. The rulebook the synced `.claude/` tree carries is what
  // `guard-rulebook` protects from an unattended run — and the sweep can only
  // see a merge that touched it if the composed CLAUDE.md declares it. The
  // template-side directories are declared; the synced copy at the root was not.
  it('declares the synced .claude/ tree itself as an elevated path', async () => {
    const sync = await readFile(path.join(repoRoot, 'scripts', 'sync-agent-os.mjs'), 'utf8');
    const block = /const ELEVATED_PATHS = \[([\s\S]*?)\n\];/.exec(sync);
    expect(block, 'ELEVATED_PATHS array not found in sync-agent-os.mjs').not.toBeNull();
    const entries = [...block![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(entries).toContain('.claude/');
  });

  // RP-193 / RP-202: `packages/cli/src/integrations/` was declared, while the
  // command that drives it — spawning providers and editing `.mcp.json` and
  // `.codex/config.toml` — sat one directory over, outside every entry.
  it('declares the integrations command surface, not only the modules it drives', async () => {
    const detector = await loadDetector();
    const declared = await loadDeclaredPaths();
    expect(
      detector.elevatedPathsIn(['packages/cli/src/commands/integrations.ts'], declared),
    ).not.toEqual([]);
  });

  // RP-445: integrations freshness is the CLI's one networked command, so the
  // module that issues its requests is reviewed like the integrations surface.
  it('declares the freshness command, the one module that makes network requests', async () => {
    const detector = await loadDetector();
    const declared = await loadDeclaredPaths();
    expect(
      detector.elevatedPathsIn(['packages/cli/src/commands/freshness.ts'], declared),
    ).not.toEqual([]);
  });

  // RP-211: `layers.json` decides which payload files reach a generated
  // project per layer (`packages/cli/src/commands/init.ts` reads it), so a
  // merge that quietly narrowed or emptied a layer's file list is exactly the
  // kind of change `.claude/rules/autonomy.md` Tier 2 names — yet the block
  // lists only deeper `templates/agent-os/universal/...` subpaths and never
  // this file itself, so `elevatedPathsIn` would wave such a merge through.
  it('declares layers.json, the file that decides what each layer installs', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    expect(
      detector.elevatedPathsIn(['templates/agent-os/universal/layers.json'], declared),
    ).not.toEqual([]);
  });

  it('flags a merge that touches only layers.json as elevated', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    const changedFiles = ['templates/agent-os/universal/layers.json'];
    expect(detector.elevatedPathsIn(changedFiles, declared)).toEqual([
      'templates/agent-os/universal/layers.json',
    ]);
  });

  // RP-61: `.rig/revalidation.json` is the detection contract
  // `checkDetectionContract` (`preflight.mjs`) and `revalidateClaim`
  // (`claim-records.mjs`) both read — a rewrite silently changes what a
  // claim's scope fingerprint watches, yet the block named no `.rig` path at
  // all, so a merge touching only that file swept clean.
  it('declares .rig/revalidation.json, the detection contract that decides STOP/GO and the scope fingerprint', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    expect(detector.elevatedPathsIn(['.rig/revalidation.json'], declared)).not.toEqual([]);
  });

  it('flags a merge that touches only .rig/revalidation.json as elevated', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    const changedFiles = ['.rig/revalidation.json'];
    expect(detector.elevatedPathsIn(changedFiles, declared)).toEqual(['.rig/revalidation.json']);
  });

  // RP-217: `.rig/revalidation.json` above is the SYNCED root copy — the one
  // `guard-rulebook`/`unattended-flag.mjs` protect in THIS checkout. It has a
  // template SOURCE one directory over,
  // `templates/agent-os/universal/.rig/revalidation.json`, which this repo's own
  // `ELEVATED_PATHS` (`scripts/sync-agent-os.mjs`) never named — so a merge that
  // rewrote only the template source, before the next sync copied it to the
  // root, passed this repo's own sweep clean. Every other synced artifact in
  // this block (`layers.json`, `.claude/agents/`, `.claude/skills/`, …) is
  // declared as BOTH the template source and the synced copy; this file was the
  // one exception.
  it('declares templates/agent-os/universal/.rig/revalidation.json — the template SOURCE, not only the synced root copy', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    expect(
      detector.elevatedPathsIn(['templates/agent-os/universal/.rig/revalidation.json'], declared),
    ).not.toEqual([]);
  });

  it('flags a merge that touches only the template source of .rig/revalidation.json as elevated', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    const changedFiles = ['templates/agent-os/universal/.rig/revalidation.json'];
    expect(detector.elevatedPathsIn(changedFiles, declared)).toEqual([
      'templates/agent-os/universal/.rig/revalidation.json',
    ]);
  });

  // The exact file, never the directory: `.rig/claims/<id>.json` is the
  // baseline a SELECT creates for itself, and every queue merge writes one —
  // declaring `.rig/` (rather than the one file) would flag essentially
  // every queue merge.
  it('does not declare .rig/claims/ elevated — a SELECT creates its own baseline there', async () => {
    const declared = await loadDeclaredPaths();
    const detector = await loadDetector();
    expect(detector.elevatedPathsIn(['.rig/claims/RP-61.json'], declared)).toEqual([]);
  });

  it('the blocking hooks are active in this repo', async () => {
    const settings = JSON.parse(
      await readFile(path.join(repoRoot, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    const commands = settings.hooks.PreToolUse.flatMap((h) => h.hooks.map((x) => x.command));
    expect(commands.some((c) => c.includes('block-no-verify.mjs'))).toBe(true);
  });
});

// The same dogfooding gap, one file over: the skeletons have shipped a secrets
// block since they existed, and this repository — which runs the loop against a
// tracker adapter that reads an API token from the environment — did not have
// one. "Never put secrets in code, config, logs or fixtures" (`autonomy.md`,
// Never tier) is a rule; an ignore rule is the mechanical half of it, and by
// `invariants.md` a check with no test is a guess.
//
// 🔴 Assert it BEHAVIOURALLY and in BOTH directions. A one-sided ignore test is
// vacuous: the interesting failure is not "`.env` stopped being ignored", it is
// "`.env.example` started being ignored" — or, worse, the reverse, where a tidy
// that widens `.env`/`.env.*` into `.env*` with a matching `!.env*` un-ignores
// every secret while every ignore assertion here stays green. So each verdict is
// pinned together with the RULE that produced it: not-ignored has to be the work
// of `!.env.example`, not of the whole block having been deleted.
describe('the secrets block the skeletons ship is live in this repository too', () => {
  /**
   * The real ignore verdict. `-q` alone: 0 = ignored, 1 = not.
   *
   * `-c core.excludesFile=/dev/null` for the same reason the skeleton spawn
   * further down passes it: `*.pem`, `*.key` and `.env` are common enough in a
   * developer's global excludesfile that this whole block could be missing and
   * every assertion here still pass on one machine while failing in CI.
   */
  const ignored = (file: string): Promise<boolean> =>
    new Promise((resolve) => {
      execFile(
        'git',
        ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '-q', '--', file],
        { cwd: repoRoot, env: withoutGitLocation() },
        (error) => resolve(!error),
      );
    });

  /**
   * The rule that decided the verdict, as `<source>:<pattern>`, or `null` when
   * no pattern matched at all.
   *
   * Deliberately NOT used for the verdict: under `-v` git exits 0 for a NEGATED
   * match too (`.env.example` matches `!.env.example` and is not ignored), so
   * reading ignore-ness off that exit code inverts this file's headline case.
   * The source is asserted so an ignore cannot be credited to a developer's
   * global excludesfile — belt and braces with the `core.excludesFile` override
   * above, because this one also pins WHICH rule decided.
   */
  const matchedRule = (file: string): Promise<string | null> =>
    new Promise((resolve, reject) => {
      execFile(
        'git',
        ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '-v', '--non-matching', '--', file],
        { cwd: repoRoot, env: withoutGitLocation() },
        (error, stdout) => {
          const code = error ? ((error as { code?: number }).code ?? 1) : 0;
          if (code > 1) return reject(error as Error);
          // `<source>:<line>:<pattern>\t<pathname>`, or `::\t<pathname>`
          const match = /^(.*):(\d+):(.*)$/.exec(stdout.split('\t')[0] ?? '');
          resolve(match ? `${match[1]}:${match[3]}` : null);
        },
      );
    });

  it.for<[string, string]>([
    // the pattern is not root-anchored — a nested one is the same secret
    ['.env', '.env'],
    ['packages/core/.env', '.env'],
    ['.env.local', '.env.*'],
    ['.env.production', '.env.*'],
    ['id.pem', '*.pem'],
    ['server.key', '*.key'],
  ])('never lets %s be committed', async ([file, pattern], ctx) => {
    skipUnless(ctx, needsGit(repoRoot).ok, needsGit(repoRoot).reason);
    await expect(ignored(file)).resolves.toBe(true);
    await expect(matchedRule(file)).resolves.toBe(`.gitignore:${pattern}`);
  });

  // The fragile line. The negation is only correct BECAUSE it sits after
  // `.env.*`; git takes the last matching pattern, so a reorder silently commits
  // every `.env.*` file. And the sample file has to survive nested too, or a
  // service's own `.env.example` stops being shippable.
  it.for(['.env.example', 'packages/core/.env.example'])(
    'still tracks %s, and by the negation rather than by an absent block',
    async (file, ctx) => {
      skipUnless(ctx, needsGit(repoRoot).ok, needsGit(repoRoot).reason);
      await expect(ignored(file)).resolves.toBe(false);
      await expect(matchedRule(file)).resolves.toBe('.gitignore:!.env.example');
    },
  );

  // `invariants.md`: "One mechanism, one implementation. If two files enforce
  // the same invariant, they will disagree — and the one nobody is looking at is
  // the one that is wrong." A gitignore has no include directive, so
  // AR-49(a) checks it against the one place that states the same set another
  // way: the ignore block must agree with `decision-router.mjs`. The router's
  // `isSecretFile`
  // (`:408`) is this repository's written-down answer to "which files ARE
  // credentials"; the ignore block is the mechanism that keeps such a file out
  // of the history. Two statements of one definition, and — `invariants.md`,
  // "One mechanism, one implementation" — the one nobody is looking at is the
  // one that is wrong. Measured at the time of writing: `.npmrc`, `.netrc`,
  // `.pgpass`, `id_rsa`, `id_ed25519`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`
  // and `*.env` are all committable in this repo while the router calls each of
  // them a credential file.
  //
  // 🔴 The candidate list is DERIVED from the router's own sets, never restated.
  // A restated list is the fourth copy this comment is complaining about, and it
  // would go stale in the direction that reads as green.
  it.each([
    ['SECRET_EXTENSIONS', 'p12'],
    ['SECRET_BASENAMES', '.pgpass'],
    ['SECURITY_WORDS', 'env'],
  ])('reads the router set %s, and finds %s in it rather than an empty set', (name, member) => {
    const members = setLiteralOf(routerSource, name);
    expect(members.length, `${name} was not readable from decision-router.mjs`).toBeGreaterThan(0);
    expect(members).toContain(member);
  });

  it.for(credentialFileNames(routerSource, CREDENTIAL_WORDS))(
    'never lets %s be committed — the router calls it a credential file',
    async (file, ctx) => {
      skipUnless(ctx, needsGit(repoRoot).ok, needsGit(repoRoot).reason);
      await expect(ignored(file)).resolves.toBe(true);
      await expect(matchedRule(file)).resolves.toMatch(/^\.gitignore:/);
    },
  );

  // The derivation is the whole test, so it gets its own pin: run it over a
  // fabricated source and a name that exists nowhere in this repository. This is
  // the "drift the other way" half — a name added to the two DERIVED arms
  // (`SECRET_BASENAMES`, `SECRET_EXTENSIONS`) produces a new required ignore,
  // instead of the parser silently returning what it returned yesterday.
  //
  // 🔴 It does not reach the `SECURITY_WORDS` arm: that one contributes `env`
  // only, so adding a word to the ROUTER produces nothing here. The credential
  // words come from `secrets.mjs` instead and are passed in separately — which
  // is why this case passes no set, and why the `prod.*` names are absent below.
  it('turns a name newly added to the router sets into a newly required ignore', () => {
    const fabricated = [
      "const SECRET_EXTENSIONS = new Set(['ar49ext']);",
      "const SECRET_BASENAMES = new Set(['.ar49rc']);",
      "const SECURITY_WORDS = new Set(['env']);",
    ].join('\n');

    const derived = credentialFileNames(fabricated);
    expect(derived).toContain('.ar49rc');
    expect(derived.some((file) => file.endsWith('.ar49ext'))).toBe(true);
    // and the fabricated source's names are the ONLY ones — nothing is smuggled
    // in from a hardcoded default that would keep passing after a rename
    expect(derived.some((file) => file.includes('pgpass') || file.includes('p12'))).toBe(false);
  });

  // NOT derived, and the reason is worth writing down rather than hiding in the
  // list above: `isSecretFile` does **not** classify `.envrc`. Its `.env` arm
  // tests `basename === '.env' || basename.startsWith('.env.')` — with a
  // trailing dot — and the extension arm returns early on `lastIndexOf('.') <= 0`,
  // which for `.envrc` is 0. So direnv's file is a credential store that this
  // repository's own classifier misses and its ignore block misses too; the
  // second gap is the one this test closes. The first is the router's, and
  // widening a risk classifier is not this change.
  it('never lets .envrc be committed, though isSecretFile does not classify it', async (ctx) => {
    skipUnless(ctx, needsGit(repoRoot).ok, needsGit(repoRoot).reason);
    await expect(ignored('.envrc')).resolves.toBe(true);
    await expect(matchedRule('.envrc')).resolves.toMatch(/^\.gitignore:/);
  });
});
