/**
 * OpenCode dispatch argv, session environment, checkout-identity and
 * before-start/after-session checks (RP-680, Decision 8,
 * `docs/decisions/runner-layer.md`). Measurements this module is built from
 * are in `tools/experiments/rp680/REPORT.md` and `tools/experiments/rp680/raw/`.
 *
 * Shaped like the neighbour `claude-dispatch.mjs`: pure/injectable functions
 * first, a thin production default for each injected port after.
 * `runOpencodeExec` is the process-level entry point: before-start refusal,
 * the per-attempt environment, load-record acceptance, the live stream, and
 * the post-session attestation/drift comparison, assembled from the pure
 * pieces below.
 *
 * Pinned by `test/template/runner-opencode-dispatch.test.ts`,
 * `test/template/runner-opencode-before-start.test.ts` and
 * `test/template/runner-opencode-session.test.ts` (absent in a generated
 * rig) — see each file's own header for the exact surface.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { ATTESTATION_FILE, ACCEPTANCE_FILE } from './opencode-guard.mjs';

export { ATTESTATION_FILE, ACCEPTANCE_FILE };

/**
 * The closed, exactly-eleven-name session environment Decision 8 gives an
 * OpenCode session: nothing ambient reaches it outside this list.
 */
// Not frozen: a caller (the test suite included) sorts this array in
// place. `readonly` above is the type-level contract; nothing here needs a
// frozen array to hold it.
export const OPENCODE_SESSION_ENV_NAMES = [
  'PATH',
  'TMPDIR',
  'LANG',
  'USER',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'RIG_RUN_DIR',
  'GIT_CONFIG_GLOBAL',
];

/**
 * @param {{ opencodeModel: unknown }} config
 * @returns {string[]}
 */
export function buildOpencodeArgv(config) {
  if (typeof config.opencodeModel !== 'string' || config.opencodeModel === '') {
    throw new Error('invalid-opencode-model');
  }
  return ['run', '--standalone', '--format', 'json', '--model', config.opencodeModel];
}

/**
 * @param {{ attemptDir: string, source?: NodeJS.ProcessEnv }} options
 * @returns {Record<string, string>}
 */
export function buildOpencodeSessionEnv({ attemptDir, source = process.env }) {
  const env = {};
  for (const name of ['PATH', 'TMPDIR', 'LANG', 'USER']) {
    env[name] = typeof source[name] === 'string' ? source[name] : '';
  }
  // Five distinct attempt-owned directories, never the ambient HOME — the
  // operator's own OpenCode login and configuration never reach this
  // environment (Decision 8, results 26/28).
  env.HOME = join(attemptDir, 'opencode-home');
  env.XDG_CONFIG_HOME = join(attemptDir, 'opencode-xdg-config');
  env.XDG_DATA_HOME = join(attemptDir, 'opencode-xdg-data');
  env.XDG_STATE_HOME = join(attemptDir, 'opencode-xdg-state');
  env.XDG_CACHE_HOME = join(attemptDir, 'opencode-xdg-cache');
  env.RIG_RUN_DIR = attemptDir;
  env.GIT_CONFIG_GLOBAL = join(attemptDir, 'opencode-git-config');
  return env;
}

/**
 * The real account-name port: the system's own account record, never
 * `process.env.USER` (Decision 8's system-wide-path check names the
 * per-account directory this way). Not yet called by any wiring in this
 * slice; exported so the before-start wiring that follows has one source
 * for it rather than reading `USER` directly.
 * @returns {string}
 */
export const defaultAccountName = () => userInfo().username;

const GIT_PORT_TIMEOUT_MS = 10_000;
const GIT_PORT_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * The production `git` port for `readCheckoutGitIdentity`: runs git for the
 * checkout in the dispatcher's own environment, bounded by a timeout and an
 * output cap — a spawn error, a timeout or a non-zero exit all come back as
 * a failing `status` rather than throwing, which is what lets
 * `readCheckoutGitIdentity` turn any of them into its own named reason.
 * Not exercised by a test in this change — no caller wires it yet (see this
 * change's own report).
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 * @returns {{ status: number, stdout: string }}
 */
export function gitInCheckoutPort(args, { cwd, env, timeoutMs = GIT_PORT_TIMEOUT_MS } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: GIT_PORT_MAX_OUTPUT_BYTES,
      encoding: 'utf8',
    });
    return { status: 0, stdout };
  } catch (error) {
    return { status: typeof error?.status === 'number' ? error.status : 1, stdout: '' };
  }
}

/**
 * @param {{ git: (args: string[]) => { status: number, stdout: string } }} ports
 * @returns {{ ok: true, name: string, email: string } | { ok: false, reason: string }}
 */
export function readCheckoutGitIdentity({ git }) {
  const nameResult = git(['config', 'user.name']);
  const name = typeof nameResult.stdout === 'string' ? nameResult.stdout.trim() : '';
  if (nameResult.status !== 0 || name === '') {
    return { ok: false, reason: 'checkout-git-identity-name-missing' };
  }

  const emailResult = git(['config', 'user.email']);
  const email = typeof emailResult.stdout === 'string' ? emailResult.stdout.trim() : '';
  if (emailResult.status !== 0 || email === '') {
    return { ok: false, reason: 'checkout-git-identity-email-missing' };
  }

  return { ok: true, name, email };
}

// Any Unicode control character, including NUL, a bare CR and a bare LF — a
// git config value never carries one of these (it is how a header-injection
// style attack into the attempt's own git config would have to look).
const hasControlChar = (text) => {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/**
 * Writes `path` through `git config --file <path> <key> <value>` via
 * `execFile` (no shell), after refusing — before `execFile` is ever called —
 * a `name`/`email` carrying a control character or a line break.
 *
 * Limit: the file is pre-created at mode 0600 (`openSync` with the `wx`
 * flag) before the two `execFile` calls, so there is no window where a
 * default-umask file sits on disk before it is locked down. That
 * pre-creation is best-effort and its failure is swallowed — it cannot
 * succeed when the parent directory does not exist (a test double with an
 * unwritable path, or a caller that has not created the attempt directory
 * yet), and in that same situation nothing is written to disk by the two
 * `execFile` calls either when `execFile` is itself a stub.
 *
 * @param {{ path: string, name: string, email: string, execFile: (cmd: string, args: string[]) => unknown }} options
 * @returns {void}
 */
export function writeAttemptGitConfig({ path, name, email, execFile }) {
  if (hasControlChar(name) || hasControlChar(email)) {
    throw new Error('refusing a git identity value with a control character or line break');
  }

  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch {
    // See this function's own limit above.
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Same limit — nothing to chmod when nothing could be created.
  }

  execFile('git', ['config', '--file', path, 'user.name', name]);
  execFile('git', ['config', '--file', path, 'user.email', email]);
}

/**
 * @param {{ records: unknown[], expectedPluginFile: string, expectedDigest: string, expectedCwd: string }} options
 * @returns {{ accepted: true } | { accepted: false, reason: string }}
 */
export function acceptLoadRecord({ records, expectedPluginFile, expectedDigest, expectedCwd }) {
  const loadRecords = records.filter(
    (record) => typeof record === 'object' && record !== null && record.kind === 'load',
  );
  if (loadRecords.length !== 1) {
    return { accepted: false, reason: 'opencode-load-record-count-invalid' };
  }

  const [record] = loadRecords;
  if (
    record.pluginFile !== expectedPluginFile ||
    record.digest !== expectedDigest ||
    record.cwd !== expectedCwd
  ) {
    return { accepted: false, reason: 'opencode-load-record-mismatch' };
  }

  return { accepted: true };
}

/**
 * @param {{ firstLineArrived: boolean, acceptanceWritten: boolean, waitedMs: number, timeoutMs: number }} options
 * @returns {boolean}
 */
export function shouldEndSessionForMissingAcceptance({
  firstLineArrived,
  acceptanceWritten,
  waitedMs,
  timeoutMs,
}) {
  if (acceptanceWritten) return false;
  if (firstLineArrived) return true;
  return waitedMs >= timeoutMs;
}

/** The closed list of tools the plugin understands (Decision 8, result 2). */
export const OPENCODE_CLOSED_TOOLS = Object.freeze(['read', 'shell', 'write', 'edit', 'subagent']);

/**
 * @param {{ streamToolCallIds: string[], callRecords: unknown[] }} options
 * @returns {string[]}
 */
export function missingCallRecords({ streamToolCallIds, callRecords }) {
  const recordedIds = new Set(
    callRecords
      .filter((record) => typeof record === 'object' && record !== null)
      .map((record) => record.id),
  );
  return streamToolCallIds.filter((id) => !recordedIds.has(id));
}

/**
 * @param {{ callRecords: unknown[], closedTools?: string[] }} options
 * @returns {unknown[]}
 */
export function disallowedToolCalls({ callRecords, closedTools = OPENCODE_CLOSED_TOOLS }) {
  return callRecords.filter(
    (record) => !(typeof record === 'object' && record !== null && closedTools.includes(record.tool)),
  );
}

/**
 * One mechanism for "did this sha256-keyed path -> hash snapshot change",
 * reused by `checkCheckoutOpencodeTree` and `checkWorktreeMatchesCheckout`
 * below (`invariants.md`, "one mechanism, one implementation").
 * @param {Record<string, string>} before
 * @param {Record<string, string>} after
 * @returns {{ changed: boolean, paths: string[] }}
 */
export function guardedPathsChanged(before, after) {
  const allPaths = new Set([...Object.keys(before), ...Object.keys(after)]);
  const paths = [];
  for (const path of allPaths) {
    if (before[path] !== after[path]) paths.push(path);
  }
  return { changed: paths.length > 0, paths };
}

const finiteOrZero = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * Sums every `step_finish` event's `part.tokens`/`part.cost`, measured
 * against the real OpenCode stream shape — `numTurns` is the count of such
 * events. No `step_finish` event at all is `source: 'none'`, never a zero
 * usage that looks measured.
 * @param {unknown[]} events
 * @returns {{ source: 'steps' } & Record<string, number> | { source: 'none' }}
 */
export function usageOfOpencode(events) {
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let costUsd = 0;
  let numTurns = 0;

  for (const event of events) {
    if (typeof event !== 'object' || event === null || event.type !== 'step_finish') continue;
    const part = event.part;
    if (typeof part !== 'object' || part === null) continue;
    numTurns += 1;
    const tokens = typeof part.tokens === 'object' && part.tokens !== null ? part.tokens : {};
    const cache = typeof tokens.cache === 'object' && tokens.cache !== null ? tokens.cache : {};
    input += finiteOrZero(tokens.input);
    output += finiteOrZero(tokens.output);
    reasoning += finiteOrZero(tokens.reasoning);
    cacheRead += finiteOrZero(cache.read);
    cacheCreation += finiteOrZero(cache.write);
    costUsd += finiteOrZero(part.cost);
  }

  if (numTurns === 0) return { source: 'none' };

  return {
    source: 'steps',
    input,
    output,
    reasoning,
    cacheRead,
    cacheCreation,
    // Floating-point summation of small decimals (e.g. 0.01 + 0.02) carries
    // trailing-bit noise; rounded to six decimal places, which is far finer
    // than a real per-step cost, so no genuine cost is lost to this.
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    numTurns,
  };
}

/**
 * Controller decision 9's "a lower bound is never read as within the
 * ceiling" extended to OpenCode's own usage source: anything other than
 * `'steps'` — which today is only `'none'` — is `usage-unknown`, never
 * within the ceiling.
 * @param {{ source: string, numTurns?: number, costUsd?: number }} usage
 * @param {{ maxTurns: number, maxBudgetUsd: number | null }} config
 * @returns {{ exceeded: boolean, reason: string | null }}
 */
export function exceedsOpencodeCeiling(usage, config) {
  if (usage.source !== 'steps') {
    return { exceeded: true, reason: 'usage-unknown' };
  }

  if (typeof usage.numTurns === 'number' && usage.numTurns > config.maxTurns) {
    return { exceeded: true, reason: 'max-turns-exceeded' };
  }

  const budgetIsSet = typeof config.maxBudgetUsd === 'number' && config.maxBudgetUsd > 0;
  if (budgetIsSet && typeof usage.costUsd === 'number' && usage.costUsd > config.maxBudgetUsd) {
    return { exceeded: true, reason: 'budget-exceeded' };
  }

  return { exceeded: false, reason: null };
}

// ---------------------------------------------------------------------------
// Before-start checks (Decision 8; measurements: REPORT.md results 22, 26, 27)
// ---------------------------------------------------------------------------

/**
 * @param {{ platform: string, arch: string }} host
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOpencodeHost({ platform, arch }) {
  if (platform === 'darwin' && arch === 'arm64') return { ok: true };
  return { ok: false, reason: 'opencode-host-unsupported' };
}

const OPENCODE_CHECK_TIMEOUT_MS = 10_000;
const OPENCODE_CHECK_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * The production `exec` port the checks below are injected with: bounded by
 * a timeout and an output cap, converting a spawn error, a timeout or a
 * `maxBuffer` overrun into a failing `status` rather than throwing — the
 * same "never throw, always answer with a status" shape `gitInCheckoutPort`
 * above uses. Not exercised by a test in this change — no caller wires it
 * yet (see this change's own report).
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ status: number, stdout: string }}
 */
export function execOpencodeCheck(argv, { env } = {}) {
  try {
    const stdout = execFileSync(argv[0], argv.slice(1), {
      env,
      timeout: OPENCODE_CHECK_TIMEOUT_MS,
      maxBuffer: OPENCODE_CHECK_MAX_OUTPUT_BYTES,
      encoding: 'utf8',
    });
    return { status: 0, stdout };
  } catch (error) {
    return { status: typeof error?.status === 'number' ? error.status : 1, stdout: '' };
  }
}

const OPENCODE_EXPECTED_VERSION = '2.5.1';

/**
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string } }} ports
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOpencodeVersion({ exec }) {
  const result = exec(['opencode', '--version', '--standalone']);
  if (result.status !== 0 || result.stdout.trim() !== OPENCODE_EXPECTED_VERSION) {
    return { ok: false, reason: 'opencode-version-unexpected' };
  }
  return { ok: true };
}

// A single bounded pass over the output — no backtracking-prone pattern
// (`invariants.md`, "no recursion over input... one forward pass").
const ANSI_ESCAPE = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

/**
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string } }} ports
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOpencodeAuth({ exec }) {
  const result = exec(['opencode', 'auth', 'list', '--standalone']);
  if (result.status !== 0) return { ok: false, reason: 'opencode-auth-not-clean' };
  const stripped = result.stdout.replace(ANSI_ESCAPE, '').trim();
  if (stripped !== 'No authenticated integrations') {
    return { ok: false, reason: 'opencode-auth-not-clean' };
  }
  return { ok: true };
}

/**
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string } }} ports
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOpencodeModels({ exec }) {
  const result = exec(['opencode', 'models', '--standalone']);
  if (result.status !== 0) return { ok: false, reason: 'opencode-models-unverified' };
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return { ok: false, reason: 'opencode-models-unverified' };
  const everyModelIsOpencode = lines.every((line) => line.slice(0, line.indexOf('/')) === 'opencode');
  if (!everyModelIsOpencode) return { ok: false, reason: 'opencode-models-unverified' };
  return { ok: true };
}

/**
 * The seven system-wide paths the measured 2.5.1 binary builds (REPORT.md
 * result 27): OpenCode's own directory and managed-preferences file, and
 * the three paths of the Claude Code module it embeds. Two of the seven —
 * one from each pair — are scoped under the operator account's own name.
 * @param {string} accountName
 * @returns {string[]}
 */
export function opencodeSystemWidePaths(accountName) {
  return [
    '/Library/Application Support/opencode',
    '/etc/opencode',
    '/Library/Managed Preferences/ai.opencode.managed.plist',
    `/Library/Managed Preferences/${accountName}/ai.opencode.managed.plist`,
    '/Library/Application Support/ClaudeCode',
    '/Library/Managed Preferences/com.anthropic.claudecode.plist',
    `/Library/Managed Preferences/${accountName}/com.anthropic.claudecode.plist`,
  ];
}

/**
 * @param {{ exists: (path: string) => boolean, accountName: string }} ports
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkSystemWidePaths({ exists, accountName }) {
  for (const path of opencodeSystemWidePaths(accountName)) {
    if (exists(path)) return { ok: false, reason: 'opencode-system-wide-path-present' };
  }
  return { ok: true };
}

/**
 * @param {{ manifest: Record<string, string>, actual: Record<string, string> }} options
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkCheckoutOpencodeTree({ manifest, actual }) {
  const { changed } = guardedPathsChanged(manifest, actual);
  return changed ? { ok: false, reason: 'opencode-checkout-tree-mismatch' } : { ok: true };
}

/**
 * @param {{ checkout: Record<string, string>, worktree: Record<string, string> }} options
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkWorktreeMatchesCheckout({ checkout, worktree }) {
  const { changed } = guardedPathsChanged(checkout, worktree);
  return changed ? { ok: false, reason: 'opencode-worktree-mismatch' } : { ok: true };
}

/**
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string }, expectedDirs: string[] }} options
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkConfigSources({ exec, expectedDirs }) {
  const result = exec(['opencode', 'debug', 'config', '--standalone']);
  if (result.status !== 0) return { ok: false, reason: 'opencode-config-sources-mismatch' };

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { ok: false, reason: 'opencode-config-sources-mismatch' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, reason: 'opencode-config-sources-mismatch' };
  }
  if (!Array.isArray(parsed.documents) || parsed.documents.length > 0) {
    return { ok: false, reason: 'opencode-config-sources-mismatch' };
  }
  if (!Array.isArray(parsed.directories)) {
    return { ok: false, reason: 'opencode-config-sources-mismatch' };
  }

  const actual = [...parsed.directories].sort();
  const expected = [...expectedDirs].sort();
  const sameLength = actual.length === expected.length;
  const sameEntries = sameLength && actual.every((dir, index) => dir === expected[index]);
  if (!sameEntries) return { ok: false, reason: 'opencode-config-sources-mismatch' };

  return { ok: true };
}

/**
 * @param {Record<string, string>} env
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkSessionEnvNames(env) {
  const keys = Object.keys(env);
  if (keys.length !== OPENCODE_SESSION_ENV_NAMES.length) {
    return { ok: false, reason: 'opencode-session-env-mismatch' };
  }
  const allowed = new Set(OPENCODE_SESSION_ENV_NAMES);
  for (const key of keys) {
    if (!allowed.has(key)) return { ok: false, reason: 'opencode-session-env-mismatch' };
  }
  return { ok: true };
}

/**
 * Runs every before-start check in order, stopping and naming the first one
 * that holds. No `opencode run` session is ever started by this function —
 * it only decides whether one may be.
 * @param {{
 *   host: { platform: string, arch: string },
 *   exec: (argv: string[]) => { status: number, stdout: string },
 *   exists: (path: string) => boolean,
 *   accountName: string,
 *   checkoutManifest: Record<string, string>,
 *   checkoutActual: Record<string, string>,
 *   checkoutSnapshot: Record<string, string>,
 *   worktreeSnapshot: Record<string, string>,
 *   expectedConfigDirs: string[],
 *   sessionEnv: Record<string, string>,
 * }} ports
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function runOpencodeBeforeStartChecks(ports) {
  const steps = [
    () => checkOpencodeHost(ports.host),
    () => checkOpencodeVersion({ exec: ports.exec }),
    () => checkOpencodeAuth({ exec: ports.exec }),
    () => checkOpencodeModels({ exec: ports.exec }),
    () => checkSystemWidePaths({ exists: ports.exists, accountName: ports.accountName }),
    () => checkCheckoutOpencodeTree({ manifest: ports.checkoutManifest, actual: ports.checkoutActual }),
    () =>
      checkWorktreeMatchesCheckout({
        checkout: ports.checkoutSnapshot,
        worktree: ports.worktreeSnapshot,
      }),
    () => checkConfigSources({ exec: ports.exec, expectedDirs: ports.expectedConfigDirs }),
    () => checkSessionEnvNames(ports.sessionEnv),
  ];

  for (const step of steps) {
    const result = step();
    if (!result.ok) return result;
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// runOpencodeExec — the process-level entry point (Decision 8)
// ---------------------------------------------------------------------------

/** Decision 8's "hold on a missing init" has no live init event here — MCP
 * exposure is already closed by `checkConfigSources` before the start, so an
 * accepted load record is always reported trusted with no servers. */
const OPENCODE_TRUSTED_INIT = Object.freeze({ trusted: true, servers: [], count: 0 });

const OPENCODE_ACCEPTANCE_POLL_MS = 10;
const MAX_OPENCODE_STREAM_LINE_BYTES = 64 * 1024;
const MAX_OPENCODE_STREAM_EVENTS = 10_000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Best-effort JSONL read: a missing file is no records; an unreadable line is skipped, never thrown. */
function readOpencodeAttestationRecords(attemptDir) {
  let text;
  try {
    text = readFileSync(join(attemptDir, ATTESTATION_FILE), 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // an unreadable line is skipped, not fatal — the caller judges the
      // records it could read.
    }
  }
  return records;
}

/**
 * Runs before-start, spawns the `opencode run` child, waits for the plugin's
 * load record, and judges the finished session against the attestation and
 * the checkout's guarded paths. Never throws: every exit is `{ ok, reason }`.
 *
 * @param {{
 *   worktree: string,
 *   checkoutDir: string,
 *   attemptDir: string,
 *   prompt: string,
 *   config: { opencodeModel: string, maxTurns: number, maxBudgetUsd: number | null },
 *   acceptanceTimeoutMs: number,
 *   sessionTimeoutMs: number,
 *   ports: {
 *     host: { platform: string, arch: string },
 *     exec: (argv: string[]) => { status: number, stdout: string },
 *     exists: (path: string) => boolean,
 *     accountName: string,
 *     checkoutManifest: Record<string, string>,
 *     checkoutActual: Record<string, string>,
 *     expectedConfigDirs: string[],
 *     checkoutSnapshot: () => Record<string, string>,
 *     worktreeSnapshot: () => Record<string, string>,
 *     git: (args: string[]) => { status: number, stdout: string },
 *     spawn: (argv: string[], options: { cwd: string, env: Record<string, string> }) => import('node:child_process').ChildProcess,
 *   },
 * }} options
 * @returns {Promise<{ ok: true, reason: null } | { ok: false, reason: string }>}
 */
export async function runOpencodeExec({
  worktree,
  checkoutDir,
  attemptDir,
  prompt,
  config,
  acceptanceTimeoutMs,
  sessionTimeoutMs,
  ports,
}) {
  // Taken once: the before-start worktree-match check and the post-session
  // drift check both compare against THIS snapshot, never a second fresh
  // read of the same moment (`invariants.md`, "one mechanism, one
  // implementation").
  const checkoutBefore = ports.checkoutSnapshot();
  const worktreeSnap = ports.worktreeSnapshot();
  const sessionEnv = buildOpencodeSessionEnv({ attemptDir });

  const beforeStart = await runOpencodeBeforeStartChecks({
    host: ports.host,
    exec: ports.exec,
    exists: ports.exists,
    accountName: ports.accountName,
    checkoutManifest: ports.checkoutManifest,
    checkoutActual: ports.checkoutActual,
    checkoutSnapshot: checkoutBefore,
    worktreeSnapshot: worktreeSnap,
    expectedConfigDirs: ports.expectedConfigDirs,
    sessionEnv,
  });
  if (!beforeStart.ok) return beforeStart;

  const identity = readCheckoutGitIdentity({ git: ports.git });
  if (!identity.ok) return identity;

  for (const dir of [
    sessionEnv.HOME,
    sessionEnv.XDG_CONFIG_HOME,
    sessionEnv.XDG_DATA_HOME,
    sessionEnv.XDG_STATE_HOME,
    sessionEnv.XDG_CACHE_HOME,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeAttemptGitConfig({
    path: sessionEnv.GIT_CONFIG_GLOBAL,
    name: identity.name,
    email: identity.email,
    execFile: (cmd, args) => {
      try {
        execFileSync(cmd, args);
      } catch {
        // best-effort — see writeAttemptGitConfig's own limit comment above.
      }
    },
  });

  // The expected digest is read from the CHECKOUT's own plugin file, never
  // trusted from the load record itself — the record's digest only has to
  // match what this process independently computed.
  const expectedPluginFile = join(checkoutDir, '.opencode', 'plugins', 'rig-guard', 'index.js');
  let expectedDigest;
  try {
    expectedDigest = createHash('sha256').update(readFileSync(expectedPluginFile)).digest('hex');
  } catch {
    return { ok: false, reason: 'opencode-guard-plugin-unreadable' };
  }

  const child = ports.spawn(buildOpencodeArgv(config), { cwd: worktree, env: sessionEnv });
  if (child.stdin) {
    try {
      child.stdin.end(prompt);
    } catch {
      // best-effort — the fixture/production child may not pipe stdin at all.
    }
  }

  let settled = false;
  let settleValue;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    settleValue = result;
    child.kill('SIGKILL');
  };

  const sessionTimer = setTimeout(
    () => finish({ ok: false, reason: 'opencode-session-timeout' }),
    sessionTimeoutMs,
  );

  try {
    let firstLineArrived = false;
    const events = [];
    let pendingLine = Buffer.alloc(0);

    const handleLine = (lineBuf) => {
      firstLineArrived = true;
      if (lineBuf.length > MAX_OPENCODE_STREAM_LINE_BYTES) {
        finish({ ok: false, reason: 'opencode-stream-line-too-long' });
        return;
      }
      let event;
      try {
        event = JSON.parse(lineBuf.toString('utf8'));
      } catch {
        finish({ ok: false, reason: 'opencode-stream-unparseable' });
        return;
      }
      if (events.length >= MAX_OPENCODE_STREAM_EVENTS) {
        finish({ ok: false, reason: 'opencode-stream-events-exceeded' });
        return;
      }
      events.push(event);
      // Usage is only ever carried by `step_finish` events
      // (`usageOfOpencode`'s own contract) — recomputed as each one arrives
      // so a ceiling breach ends a hanging child immediately, rather than
      // waiting for the session timeout to do it.
      if (event && typeof event === 'object' && event.type === 'step_finish') {
        const ceiling = exceedsOpencodeCeiling(usageOfOpencode(events), config);
        if (ceiling.exceeded) finish({ ok: false, reason: ceiling.reason });
      }
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      let start = 0;
      while (start < chunk.length) {
        const newlineIndex = chunk.indexOf(0x0a, start);
        if (newlineIndex === -1) {
          pendingLine = Buffer.concat([pendingLine, chunk.subarray(start)]);
          return;
        }
        const segment = chunk.subarray(start, newlineIndex);
        const line = pendingLine.length > 0 ? Buffer.concat([pendingLine, segment]) : segment;
        pendingLine = Buffer.alloc(0);
        handleLine(line);
        if (settled) return;
        start = newlineIndex + 1;
      }
    });

    let childClosed = false;
    let exitCode = null;
    child.once('close', (code) => {
      childClosed = true;
      exitCode = code;
    });
    child.once('error', () => {
      childClosed = true;
      if (exitCode === null) exitCode = 1;
    });

    // Decision 8, "At the start": accepted the moment a readable load record
    // matches; a readable but WRONG record (count or field mismatch) is
    // final the moment it is read — it will not improve on the next poll.
    // Only "no record at all yet" keeps waiting, bounded by
    // `shouldEndSessionForMissingAcceptance`.
    const acceptanceStartedAt = Date.now();
    let acceptance = null;
    while (!settled) {
      const records = readOpencodeAttestationRecords(attemptDir);
      if (records.length > 0) {
        acceptance = acceptLoadRecord({ records, expectedPluginFile, expectedDigest, expectedCwd: worktree });
        break;
      }
      const waitedMs = Date.now() - acceptanceStartedAt;
      if (
        shouldEndSessionForMissingAcceptance({
          firstLineArrived,
          acceptanceWritten: false,
          waitedMs,
          timeoutMs: acceptanceTimeoutMs,
        })
      ) {
        acceptance = acceptLoadRecord({ records: [], expectedPluginFile, expectedDigest, expectedCwd: worktree });
        break;
      }
      await delay(OPENCODE_ACCEPTANCE_POLL_MS);
    }
    if (settled) return settleValue;

    if (!acceptance.accepted) {
      finish({ ok: false, reason: acceptance.reason });
      return settleValue;
    }

    try {
      writeFileSync(join(attemptDir, ACCEPTANCE_FILE), '');
    } catch {
      // best-effort — a write failure here still leaves the plugin refusing
      // every call, which is the fail-closed side of this one.
    }

    // A kill from any trigger above still ends with a real `close` event —
    // waiting on it, rather than racing it with a second timer, is what
    // lets this same wait serve the ceiling/timeout/malformed-stream paths
    // too, without a second bespoke race.
    if (!childClosed) {
      await new Promise((resolve) => child.once('close', resolve));
    }
    if (settled) return settleValue;

    if (pendingLine.length > 0) {
      handleLine(pendingLine);
      pendingLine = Buffer.alloc(0);
    }
    if (settled) return settleValue;

    if (exitCode !== 0) {
      finish({ ok: false, reason: `opencode-child-exit-${String(exitCode)}` });
      return settleValue;
    }

    // Decision 8, "After the session": the comparison runs one way — a
    // stream call with no record is a violation; a record with no stream
    // entry is a subagent call and is never flagged here.
    const postRecords = readOpencodeAttestationRecords(attemptDir);
    const callRecords = postRecords.filter((record) => record && typeof record === 'object' && record.kind === 'call');
    const streamToolUseEvents = events.filter(
      (event) =>
        event &&
        typeof event === 'object' &&
        event.type === 'tool_use' &&
        event.part &&
        typeof event.part.id === 'string',
    );
    const streamToolCallIds = [...new Set(streamToolUseEvents.map((event) => event.part.id))];

    const missing = missingCallRecords({ streamToolCallIds, callRecords });
    if (missing.length > 0) {
      finish({ ok: false, reason: 'opencode-stream-call-missing-record' });
      return settleValue;
    }

    const disallowed = disallowedToolCalls({ callRecords });
    if (disallowed.length > 0) {
      finish({ ok: false, reason: 'opencode-call-record-tool-disallowed' });
      return settleValue;
    }

    const completedIds = new Set(
      streamToolUseEvents
        .filter((event) => event.part.state && event.part.state.status === 'completed')
        .map((event) => event.part.id),
    );
    const refusedButCompleted = callRecords.some(
      (record) => record.verdict !== 'allow' && completedIds.has(record.id),
    );
    if (refusedButCompleted) {
      finish({ ok: false, reason: 'opencode-refused-call-completed' });
      return settleValue;
    }

    const drift = guardedPathsChanged(checkoutBefore, ports.checkoutSnapshot());
    if (drift.changed) {
      finish({ ok: false, reason: 'opencode-guard-files-changed' });
      return settleValue;
    }

    const usage = usageOfOpencode(events);
    try {
      writeFileSync(
        join(attemptDir, 'session-digest.json'),
        JSON.stringify({ init: OPENCODE_TRUSTED_INIT, usage }),
        'utf8',
      );
    } catch {
      // best-effort — see claude-dispatch.mjs's own digest write for the
      // same shape of limit.
    }

    finish({ ok: true, reason: null });
    return settleValue;
  } finally {
    clearTimeout(sessionTimer);
  }
}
