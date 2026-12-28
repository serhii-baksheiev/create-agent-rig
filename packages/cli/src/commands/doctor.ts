import { parseArgs } from 'node:util';
import { MANIFEST_REL, parseManifest, sha256 } from '../lib/manifest.js';
import { readBounded, verifyIntegrations } from '../integrations/verify.js';
import {
  DECLARATION_REL,
  MAX_DECLARATION_BYTES,
  parseDeclaration,
} from '../integrations/declaration.js';
import { REGISTRY, NON_MCP_PROVIDER_IDS, type Harness } from '../integrations/registry.js';
import {
  inspectSpecKit,
  SPEC_KIT_VERSION,
  type SpecKitInspection,
} from '../integrations/spec-kit.js';
import { inspectProbity, PROBITY_VERSION } from '../integrations/probity.js';
import { inspectBmadTea, BMAD_TEA_VERSION, teaPackageVersion } from '../integrations/bmad-tea.js';
import type { BmadTeaVersionFound } from '../integrations/bmad-tea.js';
import { classifyVersion, type VersionClassification } from '../integrations/version-state.js';
import {
  PLAYWRIGHT_MCP_VERSION,
  playwrightOverride,
  wiredPlaywrightVersion,
} from '../integrations/playwright.js';
import { readMcpConfig } from '../integrations/mcp-json.js';
import { inspectMemory } from '../integrations/memory-doctor.js';
import { inspectGuards, type GuardInspection } from '../integrations/doctor-guards.js';
import { inspectWorkflow } from '../integrations/doctor-workflow.js';
import { inspectUnattended, type Outcome } from '../integrations/doctor-unattended.js';
import { inspectAuthority } from '../integrations/doctor-authority.js';
import { packageVersion } from '../lib/version.js';
import { inspectRoleRouting, roleLines } from '../lib/role-table.js';
import { knownPreset } from '../lib/presets.js';
import type { runProviderProcess } from '../integrations/spawn.js';
import { locateRegion, MAX_AGENTS_MD_REGION_BYTES } from '../lib/agents-md-region.js';

type Status = 'pass' | 'warn' | 'fail';
/**
 * Per-reason counts for `rig-owned-files` — carried through to the report so
 * a caller can see absence and content drift at once instead of `reason`'s
 * single precedence-picked word masking one behind the other (RP-239 A2). No
 * paths in it: that is `ownedFilePaths`'/`fix`'s job.
 */
type OwnedFileCounts = {
  absent: number;
  contentDrift: number;
  lineDrift: number;
  unreadable: number;
};
type OwnedFilePaths = {
  absent: string[];
  contentDrift: string[];
  lineDrift: string[];
  unreadable: string[];
};
type Check = {
  id: string;
  status: Status;
  reason: string;
  /**
   * Raw CLI and manifest-recorded versions, carried from `rigChecks` only for
   * `id: 'rig-version'` — used to build the human-facing `detail`/`fix` text
   * below and stripped before the record reaches the report (RP-229).
   */
  rigVersion?: { cli: string; repository: string };
  /** `rig-owned-files` only — reaches the report as-is; see `OwnedFileCounts`. */
  counts?: OwnedFileCounts;
  /**
   * `rig-owned-files` only — the specific paths behind each count above,
   * carried from `rigChecks` only to build the bounded `fix` text below and
   * stripped before the record reaches the report. A path appears in NO
   * other field on this record — not `reason`, not `detail` — only `fix`
   * (RP-239 A2; docs/command-contract.md, "fix is also the one field ... that
   * may name a file path").
   */
  ownedFilePaths?: OwnedFilePaths;
  /**
   * `personal-tracker` only, and only on the `warn` outcome — the required
   * tracker credential env var NAMES this run found missing. Carried from
   * `personalTrackerCheck` only to build `fix` below and stripped before the
   * record reaches the report; never surfaced in `reason` or `detail`
   * (RP-230 — variable VALUES must never appear anywhere in the payload, and
   * NAMES appear only in `fix`).
   */
  trackerMissingVars?: string[];
  /**
   * `bmad-tea` only — the installed version `inspectBmadTea` observed,
   * carried from the check only to build the `version-drift` fix text below
   * (naming both the installed version and {@link BMAD_TEA_VERSION}) and
   * stripped before the record reaches the report.
   */
  teaVersion?: string;
  /** `bmad-tea` only — what a `version-unknown` found instead of a version; stripped like `teaVersion`. */
  teaVersionFound?: BmadTeaVersionFound;
  /** `probity:<harness>`, `bmad-tea` and `playwright-mcp:claude-code` only — reaches the report as-is (RP-445). */
  version?: VersionClassification;
  /** Role checks only: their own texts, in place of the generic ones built from `reason`. */
  detail?: string;
  fix?: string;
};
export type DoctorOptions = {
  cwd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Test seam: replaces the guard fixture batch runner; production callers never pass it. */
  guardRunner?: typeof runProviderProcess;
};
export type DoctorResult = { exitCode: number; stdout: string; stderr: string };

const STRICT_SEMVER = /^\d+\.\d+\.\d+$/;

/** Strict `major.minor.patch` parse — `null` for anything else (prerelease, garbage). */
function strictSemver(raw: string): [number, number, number] | null {
  if (!STRICT_SEMVER.test(raw)) return null;
  const [major, minor, patch] = raw.split('.').map(Number);
  return [major!, minor!, patch!];
}

/** `-1` when `a` < `b`, `0` when equal, `1` when `a` > `b`. */
function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

/**
 * The `rig-version` fix text differs by reason (RP-229): `cli-older-than-repository`
 * names the exact recorded version to update to, while `version-uncomparable`
 * cannot — the recorded value may itself be the garbage that broke the
 * comparison — so it sends the developer to compare by hand instead. Both
 * name `setup` and `upgrade` as the operations to hold off on.
 */
function rigVersionFix(reason: string, versions: { cli: string; repository: string }): string {
  if (reason === 'cli-older-than-repository') {
    return `Update create-agent-rig to at least ${versions.repository} before running setup or upgrade in this repository.`;
  }
  return "Compare the CLI version with the version recorded in this repository's manifest by hand before running setup or upgrade.";
}

/** The version Rig's own `.mcp.json` `playwright` entry launches (RP-445). */
async function wiredPlaywrightMcpVersion(repoDir: string): Promise<string | undefined> {
  const file = await readBounded(repoDir, '.mcp.json', 64 * 1024);
  const source = file.status === 'ok' ? text(file.bytes) : undefined;
  if (source === undefined) return undefined;
  try {
    return wiredPlaywrightVersion(readMcpConfig(source).mcpServers.playwright);
  } catch {
    return undefined;
  }
}

/** The version Rig's own `.codex/config.toml` `playwright` section launches (RP-445). */
async function wiredPlaywrightCodexVersion(repoDir: string): Promise<string | undefined> {
  const file = await readBounded(repoDir, '.codex/config.toml', 64 * 1024);
  const source = file.status === 'ok' ? text(file.bytes) : undefined;
  return source?.match(
    /^\[mcp_servers\.playwright\]\r?\ncommand = "npx"\r?\nargs = \["@playwright\/mcp@([^"\r\n]{1,64})"\]$/m,
  )?.[1];
}

/** `probity:<harness>` fix text, by reason (RP-416); a version is the repository's declaration when it has one (RP-445). */
function probityFix(reason: string, version: VersionClassification | undefined): string {
  if (reason === 'config-missing')
    return 'Run create-agent-rig setup add probity (or --adopt an existing config) to generate probity.config.mjs.';
  if (reason === 'config-drift')
    return 'probity.config.mjs differs from the bytes Rig generated; keep the edit with create-agent-rig setup add probity --adopt, or restore the generated file.';
  if (reason === 'nested-worktree-scope')
    return "Update the literal TDD scope to include '**/src/**', '**/lib/**', '**/test/**', '**/tests/**', and '!**/node_modules/**'; then use create-agent-rig setup add probity --adopt to retain the existing config.";
  if (reason === 'launcher-missing')
    return `Run npm install -D @nizos/probity@${version?.declared ?? PROBITY_VERSION}.`;
  if (reason === 'version-drift')
    return `Run npm install -D @nizos/probity@${version?.declared ?? PROBITY_VERSION} to match the ${version?.declared === undefined ? 'pinned' : 'declared'} version (Rig-tested ${PROBITY_VERSION}).`;
  return "Wire the Probity gate hook into this harness's own hook configuration.";
}

/** `bmad-tea` fix text, by reason (RP-315). TEA evidence stays advisory either way. */
function bmadTeaFix(
  reason: string,
  version: string | undefined,
  found: BmadTeaVersionFound | undefined,
  declared: string | undefined,
): string {
  if (reason === 'not-installed')
    return 'Manual next step, not run by Rig: npx bmad-method install --modules tea.';
  if (reason === 'version-unknown')
    return `_bmad/_config/manifest.yaml lists a tea module entry ${found === 'null' ? 'whose version is null' : found === 'not-a-token' ? 'whose version is not a version token' : 'with no version field'}; reinstall TEA to record one.`;
  if (reason === 'config-missing')
    return '_bmad/tea/config.yaml is missing; reinstall TEA with npx bmad-method install --modules tea.';
  if (reason === 'version-drift')
    return `_bmad/_config/manifest.yaml reports tea installed at ${version ?? 'an unknown version'}, while ${declared === undefined ? `Rig was checked against ${BMAD_TEA_VERSION}` : `this repository declares ${declared} (Rig-tested ${BMAD_TEA_VERSION})`}; TEA evidence stays advisory regardless.`;
  return '_bmad/_config/manifest.yaml could not be read; verify the BMAD installation by hand.';
}

/** Bounded so a repository with an unusually large drift never grows `fix` without limit. */
const MAX_NAMED_OWNED_FILES = 10;

/**
 * Bounded, human-facing list of the specific paths behind a `rig-owned-files`
 * warning/failure. Paths appear ONLY here — never in `reason` or `detail`
 * (RP-239 A2; docs/command-contract.md, "fix is also the one field ... that
 * may name a file path"). Ordered unreadable, absent, content-drift,
 * line-drift — the same precedence `reason` itself uses.
 */
function ownedFilesFix(paths: OwnedFilePaths): string {
  const all = [...paths.unreadable, ...paths.absent, ...paths.contentDrift, ...paths.lineDrift];
  const named = all.slice(0, MAX_NAMED_OWNED_FILES);
  const remaining = all.length - named.length;
  const list = remaining > 0 ? `${named.join(', ')}, and ${remaining} more` : named.join(', ');
  return `Review the installation with create-agent-rig upgrade before accepting changes. Affected: ${list}.`;
}

function text(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const QUEUE_CONFIG_REL = '.claude/queue.json';
const CODEX_HOOKS_REL = '.codex/hooks.json';
/** Both are small, hand-edited config files — same bound as `DECLARATION_REL`. */
const MAX_PERSONAL_CHECK_BYTES = 64 * 1024;

/**
 * Required tracker credential env var NAMES, by queue adapter (RP-230).
 * `plan-md` needs nothing and `github-issues` delegates auth entirely to the
 * `gh` CLI, so both map to an empty list. The full list of ways this check
 * omits itself silently is in `docs/command-contract.md`'s RP-230 subsection.
 *
 * `jira`'s list is a second copy of
 * `templates/agent-os/universal/.claude/scripts/queue/jira.mjs`'s own
 * `requireCredentials` (`jira.mjs:284`,
 * `['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN']`) — that file is
 * template payload this package copies into a generated project, not a
 * module the CLI can import at runtime, so the names are duplicated here by
 * hand rather than shared. Keep the two lists in sync when either changes.
 */
const TRACKER_REQUIRED_ENV: Record<string, string[]> = {
  'plan-md': [],
  'github-issues': [],
  jira: ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'],
};

/**
 * What `.claude/queue.json` asks of this machine's tracker credentials:
 * `unreadable` when the file exists but cannot be read or parsed, `none` when
 * nothing is required (no file, or an adapter with no required names),
 * `unknown-adapter` when it names an adapter this map has no entry for,
 * otherwise the required names still missing from the environment.
 */
type TrackerState =
  | { kind: 'unreadable' }
  | { kind: 'none' }
  | { kind: 'unknown-adapter' }
  | { kind: 'required'; missing: string[] };

async function readTrackerState(root: string, env: NodeJS.ProcessEnv): Promise<TrackerState> {
  const source = await readBounded(root, QUEUE_CONFIG_REL, MAX_PERSONAL_CHECK_BYTES);
  if (source.status === 'absent') return { kind: 'none' };
  if (source.status !== 'ok') return { kind: 'unreadable' };
  const decoded = text(source.bytes);
  if (decoded === undefined) return { kind: 'unreadable' };
  let config: unknown;
  try {
    config = JSON.parse(decoded);
  } catch {
    return { kind: 'unreadable' };
  }
  const adapter =
    config !== null &&
    typeof config === 'object' &&
    typeof (config as { adapter?: unknown }).adapter === 'string'
      ? (config as { adapter: string }).adapter
      : 'plan-md';
  // `Object.hasOwn` guard (RP-230 round 2, code-reviewer + security-scanner
  // blocker): `adapter` is a string from a committed, repo-controlled file.
  // A plain-object index by that string alone resolves an `Object.prototype`
  // member name (`__proto__`, `constructor`, `hasOwnProperty`, ...) to an
  // inherited, non-array value instead of `undefined`, which then throws at
  // `required.filter` below rather than falling through to "nothing to
  // check".
  const required = Object.hasOwn(TRACKER_REQUIRED_ENV, adapter)
    ? TRACKER_REQUIRED_ENV[adapter]
    : undefined;
  if (required === undefined) return { kind: 'unknown-adapter' };
  if (required.length === 0) return { kind: 'none' };
  return { kind: 'required', missing: required.filter((name) => !env[name]) };
}

function personalTrackerCheck(state: TrackerState): Check | undefined {
  if (state.kind !== 'required') return undefined;
  if (state.missing.length === 0) {
    return { id: 'personal-tracker', status: 'pass', reason: 'tracker-credentials-present' };
  }
  return {
    id: 'personal-tracker',
    status: 'warn',
    reason: 'tracker-credentials-missing',
    trackerMissingVars: state.missing,
  };
}

/** The same state, as the posture contract's `tracker-credentials-missing` reads it. */
function trackerOutcome(state: TrackerState): Outcome {
  if (state.kind === 'unreadable' || state.kind === 'unknown-adapter') return 'unknown';
  return state.kind === 'required' && state.missing.length > 0 ? 'fail' : 'pass';
}

/**
 * Diagnostic-only presence check for this repository's checked-in Codex
 * hook wiring (RP-230). Emitted only when `.codex/hooks.json` exists, and
 * always `warn` — Codex's own trust state for those hooks is not something
 * doctor has a deterministic signal for, so this never claims they are
 * active or already trusted.
 */
async function codexHookTrustCheck(root: string): Promise<Check | undefined> {
  const source = await readBounded(root, CODEX_HOOKS_REL, MAX_PERSONAL_CHECK_BYTES);
  if (source.status === 'absent') return undefined;
  return { id: 'codex-hook-trust', status: 'warn', reason: 'codex-hooks-need-review' };
}

/** The preset name the manifest records (RP-314), or null — diagnostics only. */
async function manifestPreset(root: string): Promise<string | null> {
  const source = await readBounded(root, MANIFEST_REL, 1024 * 1024);
  const decoded = source.status === 'ok' ? text(source.bytes) : undefined;
  return decoded === undefined ? null : (parseManifest(decoded)?.preset ?? null);
}

async function rigChecks(root: string, codexHash?: string): Promise<Check[]> {
  const source = await readBounded(root, MANIFEST_REL, 1024 * 1024);
  if (source.status === 'absent')
    return [{ id: 'rig-manifest', status: 'warn', reason: 'not-installed' }];
  const decoded = source.status === 'ok' ? text(source.bytes) : undefined;
  const manifest = decoded === undefined ? null : parseManifest(decoded);
  if (manifest === null || Object.keys(manifest.files).length > 4096)
    return [{ id: 'rig-manifest', status: 'fail', reason: 'unreadable-manifest' }];
  const checks: Check[] = [{ id: 'rig-manifest', status: 'pass', reason: 'valid' }];
  const manifestVersion = strictSemver(manifest.version);
  // `packageVersion()` reads and parses this package's own `package.json` —
  // if that read or parse throws, the rig-version check degrades to
  // `version-uncomparable` rather than failing the whole doctor run.
  let cliRaw: string | undefined;
  try {
    cliRaw = await packageVersion();
  } catch {
    cliRaw = undefined;
  }
  const cliVersion = cliRaw === undefined ? null : strictSemver(cliRaw);
  const rigVersion = { cli: cliRaw ?? '', repository: manifest.version };
  if (manifestVersion === null || cliVersion === null) {
    checks.push({ id: 'rig-version', status: 'warn', reason: 'version-uncomparable', rigVersion });
  } else {
    const cmp = compareSemver(manifestVersion, cliVersion);
    checks.push({
      id: 'rig-version',
      status: cmp > 0 ? 'warn' : 'pass',
      reason:
        cmp > 0
          ? 'cli-older-than-repository'
          : cmp < 0
            ? 'repository-older-than-cli'
            : 'versions-match',
      rigVersion,
    });
  }
  const ownedFilePaths: OwnedFilePaths = {
    absent: [],
    contentDrift: [],
    lineDrift: [],
    unreadable: [],
  };
  for (const [rel, recorded] of Object.entries(manifest.files)) {
    const expected = rel === '.codex/config.toml' ? (codexHash ?? recorded) : recorded;
    const file = await readBounded(root, rel, 1024 * 1024);
    if (file.status === 'absent') {
      ownedFilePaths.absent.push(rel);
      continue;
    }
    if (file.status !== 'ok') {
      ownedFilePaths.unreadable.push(rel);
      continue;
    }
    if (sha256(file.bytes) === expected) continue;
    const decodedFile = text(file.bytes);
    if (
      decodedFile !== undefined &&
      (sha256(decodedFile.replace(/\r\n/g, '\n')) === expected ||
        sha256(decodedFile.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')) === expected)
    )
      ownedFilePaths.lineDrift.push(rel);
    else ownedFilePaths.contentDrift.push(rel);
  }
  const counts: OwnedFileCounts = {
    absent: ownedFilePaths.absent.length,
    contentDrift: ownedFilePaths.contentDrift.length,
    lineDrift: ownedFilePaths.lineDrift.length,
    unreadable: ownedFilePaths.unreadable.length,
  };
  checks.push({
    id: 'rig-owned-files',
    status:
      counts.unreadable > 0
        ? 'fail'
        : counts.absent > 0 || counts.contentDrift > 0 || counts.lineDrift > 0
          ? 'warn'
          : 'pass',
    reason:
      counts.unreadable > 0
        ? 'unreadable-owned-file'
        : counts.absent > 0
          ? 'absent-owned-file'
          : counts.contentDrift > 0
            ? 'content-drift'
            : counts.lineDrift > 0
              ? 'line-ending-drift'
              : 'pristine',
    counts,
    ownedFilePaths,
  });
  // RP-256 slice 2: the AGENTS.md managed region, judged the same way
  // `rig-owned-files` judges an ordinary file — `pass` (reported as `ok`,
  // like every other check here) when it is intact and its body's hash
  // still matches what the manifest vouches for, `warn` otherwise (the
  // region missing entirely, its markers malformed, or its body edited
  // since install). Absent from the report altogether when nothing is
  // region-tracked — a clean, pre-RP-256-slice-2 install has nothing new to
  // say here.
  const regionRecordedHash = manifest.regions?.['AGENTS.md'];
  if (regionRecordedHash !== undefined) {
    const file = await readBounded(root, 'AGENTS.md', MAX_AGENTS_MD_REGION_BYTES);
    const decodedRegionFile = file.status === 'ok' ? text(file.bytes) : undefined;
    const located = decodedRegionFile === undefined ? null : locateRegion(decodedRegionFile);
    const intact = located !== null && sha256(located.body) === regionRecordedHash;
    checks.push({
      id: 'rig-managed-regions',
      status: intact ? 'pass' : 'warn',
      reason:
        file.status === 'absent'
          ? 'region-file-missing'
          : file.status !== 'ok'
            ? 'region-file-unreadable'
            : intact
              ? 'pristine'
              : located === null
                ? 'region-markers-missing'
                : 'region-edited',
    });
  }
  return checks;
}

/** Read-only diagnosis. Runtime observations are returned, never persisted. */
export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  let json: boolean;
  try {
    const parsed = parseArgs({
      args: options.args,
      allowPositionals: false,
      options: { json: { type: 'boolean' } },
    });
    json = parsed.values.json === true;
  } catch {
    return { exitCode: 2, stdout: '', stderr: 'doctor accepts only --json\n' };
  }
  const source = await readBounded(options.cwd, DECLARATION_REL, MAX_DECLARATION_BYTES);
  const declaration =
    source.status === 'ok' ? parseDeclaration(text(source.bytes) ?? '', REGISTRY) : undefined;
  const intent =
    declaration?.status === 'ok' && declaration.rejected.length === 0 ? declaration : undefined;
  const checks = await rigChecks(options.cwd, intent?.targets?.codex?.fileHash);
  let guards: GuardInspection | undefined;
  if (checks.some((check) => check.id === 'rig-manifest' && check.status === 'pass')) {
    const [inspected, workflow] = await Promise.all([
      inspectGuards({ repoDir: options.cwd, runner: options.guardRunner }),
      inspectWorkflow({ repoDir: options.cwd }),
    ]);
    guards = inspected;
    checks.push({ id: 'guards', ...inspected }, { id: 'workflow', ...workflow });
  }
  const memory = await inspectMemory({ repoDir: options.cwd, env: options.env ?? process.env });
  checks.push({ id: 'custom-memory', status: memory.status, reason: memory.reason });
  // RP-230: personal-machine onboarding diagnostics. Neither check depends
  // on the manifest, and neither can push doctor's own exit status past
  // `warn` — both are personal setup guidance, not installation failures.
  const trackerState = await readTrackerState(options.cwd, options.env ?? process.env);
  const personalTracker = personalTrackerCheck(trackerState);
  if (personalTracker) checks.push(personalTracker);
  const codexHookTrust = await codexHookTrustCheck(options.cwd);
  if (codexHookTrust) checks.push(codexHookTrust);
  const roleRouting = await inspectRoleRouting(options.cwd);
  checks.push(...roleRouting.checks);
  let specKit: SpecKitInspection | undefined;
  const wiring = await verifyIntegrations({ repoDir: options.cwd, env: options.env });
  const invalid = wiring.issues.some((issue) => issue.status !== 'missing');
  const pendingHarness = wiring.integrations.some(
    (entry) => Object.keys(entry.harnesses).length === 0,
  );
  checks.push({
    id: 'integrations',
    status: invalid ? 'fail' : pendingHarness ? 'warn' : 'pass',
    reason: invalid
      ? 'invalid-declaration'
      : pendingHarness
        ? 'harness-selection-pending'
        : wiring.integrations.length
          ? 'declared'
          : 'not-selected',
  });
  for (const entry of wiring.integrations) {
    if (Object.keys(entry.harnesses).length === 0) {
      checks.push({
        id: `${entry.id}:harness-selection`,
        status: 'warn',
        reason: 'harness-selection-pending',
      });
      continue;
    }
    if (entry.id === 'spec-kit') {
      const selected = intent?.entries.find((candidate) => candidate.id === 'spec-kit');
      if (selected?.version !== SPEC_KIT_VERSION) {
        checks.push({ id: 'spec-kit', status: 'fail', reason: 'unsupported-requested-version' });
      } else {
        const inspection = await inspectSpecKit({
          repoDir: options.cwd,
          harnesses: selected.harnesses ?? [],
          env: options.env,
        });
        specKit = inspection;
        checks.push({ id: 'spec-kit', status: inspection.status, reason: inspection.reason });
      }
      continue;
    }
    if (entry.id === 'probity') {
      const declared = intent?.entries.find((candidate) => candidate.id === 'probity');
      for (const harness of Object.keys(entry.harnesses) as Harness[]) {
        const inspection = await inspectProbity(
          options.cwd,
          harness,
          declared?.configHash,
          declared?.version,
        );
        checks.push({ id: `probity:${harness}`, ...inspection });
      }
      continue;
    }
    if (entry.id === 'bmad-tea') {
      const declaredTag = intent?.entries.find((candidate) => candidate.id === 'bmad-tea')?.version;
      const declared = declaredTag === undefined ? undefined : teaPackageVersion(declaredTag);
      const inspection = await inspectBmadTea(options.cwd, declared);
      checks.push({
        id: 'bmad-tea',
        status: inspection.status,
        reason: inspection.reason,
        version: classifyVersion({
          tested: BMAD_TEA_VERSION,
          declared,
          installed:
            inspection.version === undefined ? undefined : teaPackageVersion(inspection.version),
        }),
        ...(inspection.version === undefined ? {} : { teaVersion: inspection.version }),
        ...(inspection.versionFound === undefined
          ? {}
          : { teaVersionFound: inspection.versionFound }),
      });
      continue;
    }
    for (const [harness, state] of Object.entries(entry.harnesses)) {
      const version =
        entry.id === 'playwright-mcp'
          ? classifyVersion({
              tested: PLAYWRIGHT_MCP_VERSION,
              declared: playwrightOverride(
                intent?.entries.find((candidate) => candidate.id === entry.id)?.version,
              ),
              installed:
                state.wiring !== 'healthy'
                  ? undefined
                  : harness === 'codex'
                    ? await wiredPlaywrightCodexVersion(options.cwd)
                    : await wiredPlaywrightMcpVersion(options.cwd),
            })
          : undefined;
      checks.push({
        id: `${entry.id}:${harness}`,
        status:
          state.wiring === 'unreadable'
            ? 'fail'
            : state.wiring === 'healthy'
              ? state.launcher === 'missing' || version?.state === 'drift'
                ? 'warn'
                : 'pass'
              : 'warn',
        // A wired release other than the intended one outranks a launcher
        // merely absent from this machine's PATH.
        reason:
          state.wiring === 'healthy'
            ? version?.state === 'drift'
              ? 'version-drift'
              : state.launcher === 'missing'
                ? 'launcher-missing'
                : 'wired'
            : state.wiring,
        ...(version === undefined ? {} : { version }),
      });
    }
  }
  const status: Status = checks.some((check) => check.status === 'fail')
    ? 'fail'
    : checks.some((check) => check.status === 'warn')
      ? 'warn'
      : 'pass';
  const wiringNames = {
    healthy: 'wired',
    missing: 'absent',
    drift: 'drifted',
    unowned: 'foreign',
    unreadable: 'unreadable',
  } as const;
  const integrations = wiring.integrations
    .filter((entry) => !NON_MCP_PROVIDER_IDS.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      harnesses: Object.fromEntries(
        Object.entries(entry.harnesses).map(([harness, state]) => [
          harness,
          { ...state, wiring: wiringNames[state.wiring] },
        ]),
      ),
    }));
  const unattended = await inspectUnattended({
    repoDir: options.cwd,
    env: options.env ?? process.env,
    guards,
    tracker: trackerOutcome(trackerState),
  });
  const authority = await inspectAuthority({
    repoDir: options.cwd,
    env: options.env ?? process.env,
    unattended,
  });
  const presetName = await manifestPreset(options.cwd);
  const report = {
    schemaVersion: 1,
    status: status === 'pass' ? 'ok' : status,
    ...(roleRouting.roles === undefined ? {} : { roles: roleRouting.roles }),
    checks: checks.map(
      ({
        rigVersion,
        ownedFilePaths,
        trackerMissingVars,
        teaVersion,
        teaVersionFound,
        ...check
      }) => ({
        ...check,
        status: check.status === 'pass' ? 'ok' : check.status,
        detail:
          check.reason === 'workflow-verified'
            ? 'Workflow and frozen revalidation scripts match this package; the owner-level decision this mechanism depends on is not observed by doctor.'
            : check.id === 'rig-version' && rigVersion
              ? `${check.reason.replaceAll('-', ' ')} (cli ${rigVersion.cli}, repository ${rigVersion.repository})`
              : check.id === 'rig-owned-files' && check.counts
                ? `${check.reason.replaceAll('-', ' ')} (absent ${check.counts.absent}, content drift ${check.counts.contentDrift}, line drift ${check.counts.lineDrift}, unreadable ${check.counts.unreadable})`
                : check.version?.state === 'overridden'
                  ? `${check.reason.replaceAll('-', ' ')} (version ${check.version.declared} declared by this repository, overriding the Rig-tested ${check.version.tested})`
                  : check.reason.replaceAll('-', ' '),
        fix:
          check.status === 'pass'
            ? ''
            : check.id === 'rig-version'
              ? rigVersionFix(check.reason, rigVersion ?? { cli: '', repository: '' })
              : check.id === 'rig-owned-files' && ownedFilePaths
                ? ownedFilesFix(ownedFilePaths)
                : check.id === 'personal-tracker' && trackerMissingVars
                  ? `Set the missing tracker credential environment variable(s): ${trackerMissingVars.join(', ')}.`
                  : check.id === 'codex-hook-trust'
                    ? "Open Codex's own /hooks view and review and trust the checked-in rig hooks there."
                    : check.id.startsWith('rig-') ||
                        check.id === 'guards' ||
                        check.id === 'workflow'
                      ? 'Review the installation with create-agent-rig upgrade before accepting changes.'
                      : check.id === 'custom-memory'
                        ? 'Check the machine-scoped Memory installation and its compatible version.'
                        : check.id === 'spec-kit'
                          ? 'Check the pinned Spec Kit launcher and authoritative integration status.'
                          : check.id.startsWith('probity:')
                            ? probityFix(check.reason, check.version)
                            : check.id === 'bmad-tea'
                              ? bmadTeaFix(
                                  check.reason,
                                  teaVersion,
                                  teaVersionFound,
                                  check.version?.declared,
                                )
                              : check.id.startsWith('playwright-mcp:') &&
                                  check.reason === 'version-drift'
                                ? `Run create-agent-rig setup apply --yes to re-wire @playwright/mcp@${check.version?.declared ?? PLAYWRIGHT_MCP_VERSION}, the ${check.version?.declared === undefined ? 'pinned' : 'declared'} version (Rig-tested ${PLAYWRIGHT_MCP_VERSION}).`
                                : 'Review create-agent-rig setup list and the intended provider wiring.',
        ...(check.detail === undefined ? {} : { detail: check.detail }),
        ...(check.fix === undefined ? {} : { fix: check.fix }),
      }),
    ),
    integrations,
    unattended,
    authority,
    // RP-314: the preset the manifest names and the integrations it expects,
    // each with whether `.rig/integrations.json` declares it and doctor's own
    // check for it. Reported only: it changes no status and no exit code.
    preset: {
      name: presetName,
      integrations: (knownPreset(presetName ?? undefined)?.integrations ?? []).map((id) => {
        // A provider's check is `<id>` (Spec Kit) or `<id>:<harness>` (an MCP
        // provider); with several harness checks, the worst one is reported.
        // Within `warn`, a wiring problem outranks a launcher merely absent
        // from this machine's PATH: drift is the finding a reader must act on.
        const rank = (candidate: Check) =>
          candidate.status === 'fail'
            ? 3
            : candidate.status === 'warn'
              ? candidate.reason === 'launcher-missing'
                ? 1
                : 2
              : 0;
        const check = checks
          .filter((candidate) => candidate.id === id || candidate.id.startsWith(`${id}:`))
          .sort((a, b) => rank(b) - rank(a))[0];
        return {
          id,
          // Read from the parsed entries, not `intent`: one rejected entry
          // empties `intent` without making a valid entry undeclared.
          declared:
            declaration?.status === 'ok' && declaration.entries.some((entry) => entry.id === id),
          observed: check
            ? { status: check.status === 'pass' ? 'ok' : check.status, reason: check.reason }
            : null,
        };
      }),
    },
    memory: { ...memory, status: memory.status === 'pass' ? 'ok' : memory.status },
    probity: intent?.entries.some((entry) => entry.id === 'probity')
      ? {
          state: 'configured',
          version: PROBITY_VERSION,
          runtime: 'unverified',
          connectivity: 'not-observed',
          trust: 'not-observed',
        }
      : { state: 'not-configured' },
    ...(specKit
      ? {
          specKit: {
            version: SPEC_KIT_VERSION,
            ...specKit,
            status: specKit.status === 'pass' ? 'ok' : specKit.status,
            connectivity: 'not-observed',
            trust: 'not-observed',
          },
        }
      : {}),
  };
  return {
    exitCode: status === 'fail' ? 1 : 0,
    stdout: json
      ? `${JSON.stringify(report)}\n`
      : `${[
          ...report.checks.map(
            (check) =>
              `${check.status}: ${check.id}: ${check.detail}${check.fix ? ` — ${check.fix}` : ''}`,
          ),
          ...roleLines(roleRouting.roles ?? []),
          `unattended readiness: ${report.unattended.status}`,
          ...report.unattended.conditions.map(
            (condition) => `${condition.status}: unattended:${condition.id}: ${condition.outcome}`,
          ),
          `authority: execution mode: ${report.authority.executionMode}`,
          `authority: decision authority: ${report.authority.decisionAuthority}`,
          `authority: publication authority: ${report.authority.publicationAuthority}`,
          `authority: safety gates: ${report.authority.safetyGates}`,
          `authority: kill switch: wired ${report.authority.killSwitch.wired}, armed ${report.authority.killSwitch.armed}`,
          `preset: ${report.preset.name ?? 'none'}`,
          ...report.preset.integrations.map(
            (entry) =>
              `preset: ${entry.id}: declared ${entry.declared ? 'yes' : 'no'}, observed ${entry.observed ? `${entry.observed.status} ${entry.observed.reason}` : 'none'}`,
          ),
        ].join('\n')}\n`,
    stderr: '',
  };
}
