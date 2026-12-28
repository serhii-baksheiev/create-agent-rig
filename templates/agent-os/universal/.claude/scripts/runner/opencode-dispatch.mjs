/**
 * OpenCode dispatch argv, session environment, checkout-identity and
 * before-start/after-session checks (RP-680, Decision 8,
 * `docs/decisions/runner-layer.md`). Measurements this module is built from
 * are in `tools/experiments/rp680/REPORT.md` and `tools/experiments/rp680/raw/`
 * (generator evidence, absent in a generated rig).
 *
 * Shaped like the neighbour `claude-dispatch.mjs`: pure/injectable functions
 * first, a thin production default for each injected port after.
 * `runOpencodeExec` assembles before-start refusal, the per-attempt
 * environment, load-record acceptance, the live stream, and the post-session
 * attestation/drift comparison from the pure pieces below; the CLI `exec`
 * entry at the bottom of this file wires its real ports and is the actual
 * process-level entry point.
 *
 * Pinned by `test/template/runner-opencode-dispatch.test.ts`,
 * `test/template/runner-opencode-before-start.test.ts`,
 * `test/template/runner-opencode-session.test.ts`,
 * `test/template/runner-opencode-tree-snapshot.test.ts`,
 * `test/template/runner-opencode-exec.test.ts` and
 * `test/template/runner-opencode-held-session.test.ts` (absent in a
 * generated rig) — see each file's own header for the exact surface.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRunnerConfig } from './config.mjs';
import { buildPrompt, readCredentialFile } from './claude-dispatch.mjs';
import {
  ATTESTATION_FILE,
  ACCEPTANCE_FILE,
  filterGuardPath,
  resolveGuardedPaths,
} from './opencode-guard.mjs';

export { ATTESTATION_FILE, ACCEPTANCE_FILE };

/**
 * Reads `config.opencodeKeyFile` under the same rules `readClaudeToken`
 * enforces (`claude-dispatch.mjs`'s shared `readCredentialFile`) — one rule
 * set, reused rather than copied (`invariants.md`, "one mechanism, one
 * implementation"). Every failure shape collapses to the single
 * `opencode-key-file-invalid` reason: unlike the Claude token, this reader
 * has no caller that distinguishes among them.
 *
 * @param {string} keyFilePath
 * @returns {Promise<string>}
 */
export const readOpencodeKey = async (keyFilePath) => {
  try {
    return await readCredentialFile(keyFilePath);
  } catch {
    throw new Error('opencode-key-file-invalid');
  }
};

/**
 * The closed session environment Decision 8 gives an
 * OpenCode session: nothing ambient reaches it outside this list.
 */
// Not frozen: a caller (the test suite included) sorts this array in place.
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
  'RIG_OPENCODE_ATTEMPT_DIR',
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
 * @param {{ attemptDir: string, source?: NodeJS.ProcessEnv, homeRoot?: string }} options
 * @returns {Record<string, string>}
 */
export function buildOpencodeSessionEnv({ attemptDir, source = process.env, homeRoot = attemptDir }) {
  const env = {};
  for (const name of ['PATH', 'TMPDIR', 'LANG', 'USER']) {
    env[name] = typeof source[name] === 'string' ? source[name] : '';
  }
  // Five distinct attempt-owned directories, never the ambient HOME — the
  // operator's own OpenCode login and configuration never reach this
  // environment (Decision 8, results 26/28). `homeRoot` defaults to
  // `attemptDir`; `runOpencodeExec` always passes a freshly `mkdtemp`'d
  // directory outside both it and the checkout instead (see
  // `createOpencodeHomeRoot` below).
  env.HOME = join(homeRoot, 'opencode-home');
  env.XDG_CONFIG_HOME = join(homeRoot, 'opencode-xdg-config');
  env.XDG_DATA_HOME = join(homeRoot, 'opencode-xdg-data');
  env.XDG_STATE_HOME = join(homeRoot, 'opencode-xdg-state');
  env.XDG_CACHE_HOME = join(homeRoot, 'opencode-xdg-cache');
  env.RIG_RUN_DIR = attemptDir;
  env.RIG_OPENCODE_ATTEMPT_DIR = attemptDir;
  env.GIT_CONFIG_GLOBAL = join(attemptDir, 'opencode-git-config');
  return env;
}

/**
 * The real account-name port: the system's own account record, never
 * `process.env.USER` (Decision 8's system-wide-path check names the
 * per-account directory this way).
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
 * a `name`/`email` carrying a control character or a line break, or a `path`
 * that already exists: the exclusive create fails EEXIST for a file, a
 * directory or a symlink, and nothing is written. Any other create or chmod
 * failure is swallowed.
 *
 * @param {{ path: string, name: string, email: string, execFile: (cmd: string, args: string[]) => unknown }} options
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function writeAttemptGitConfig({ path, name, email, execFile }) {
  if (hasControlChar(name) || hasControlChar(email)) {
    throw new Error('refusing a git identity value with a control character or line break');
  }

  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return { ok: false, reason: 'opencode-git-config-exists' };
    }
    // See this function's own limit above.
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Same limit — nothing to chmod when nothing could be created.
  }

  execFile('git', ['config', '--file', path, 'user.name', name]);
  execFile('git', ['config', '--file', path, 'user.email', email]);
  return { ok: true };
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
 * The runner prompt for an OpenCode session: the shared prompt, then the tools.
 * @param {string} item
 * @param {string} branch
 * @returns {string}
 */
export const buildOpencodePrompt = (item, branch, blockers) =>
  `${buildPrompt(item, branch, blockers)}\n\nOnly these tools exist in this session: ${OPENCODE_CLOSED_TOOLS.join(', ')}. A call to any other tool ends the attempt: there is no glob, grep, list, skill, task or todo tool, so find and list files with shell.`;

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

/**
 * sha256 hex of the real file at `root/<path>`, for each `paths` entry; a
 * missing (ENOENT) file is simply absent from the result, never a thrown
 * error or a null entry. Any OTHER read failure (e.g. unreadable
 * permissions) is never silently treated as unchanged: it is recorded under
 * a marker unique to that one call, so two snapshots of the same unreadable
 * file never compare equal to each other. `stat` (following links) runs
 * first, and anything other than a regular file is marked unreadable. See
 * `test/template/runner-opencode-tree-snapshot.test.ts` (absent in a
 * generated rig) › "a FIFO at the guarded path returns promptly, marked unreadable, rather than blocking indefinitely".
 * @param {{ root: string, paths: string[] }} options
 * @returns {Record<string, string>}
 */
export function snapshotFileHashes({ root, paths }) {
  const result = {};
  for (const relPath of paths) {
    const fullPath = join(root, relPath);
    let stat;
    try {
      stat = statSync(fullPath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      result[relPath] = `unreadable:${randomUUID()}`;
      continue;
    }
    if (!stat.isFile()) {
      result[relPath] = `unreadable:${randomUUID()}`;
      continue;
    }
    let bytes;
    try {
      bytes = readFileSync(fullPath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      result[relPath] = `unreadable:${randomUUID()}`;
      continue;
    }
    result[relPath] = createHash('sha256').update(bytes).digest('hex');
  }
  return result;
}

/**
 * Reads a `.rig-manifest.json`-shaped file's `files` map, filtered to keys
 * starting with `prefix`. A missing or unreadable manifest, or one with no
 * entry under `prefix`, is an empty object, never thrown. See
 * `test/template/runner-opencode-tree-snapshot.test.ts` (absent in a
 * generated rig).
 * @param {{ manifestPath: string, prefix: string }} options
 * @returns {Record<string, string>}
 */
export function readRigManifestHashes({ manifestPath, prefix }) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return {};
  }
  const files =
    typeof parsed === 'object' && parsed !== null && typeof parsed.files === 'object' && parsed.files !== null
      ? parsed.files
      : {};
  const result = {};
  for (const [key, value] of Object.entries(files)) {
    if (typeof value === 'string' && key.startsWith(prefix)) result[key] = value;
  }
  return result;
}

/**
 * The exact set of `.opencode/`-relative files the runner layer ships. With
 * no `.rig-manifest.json` to trust, this is the only oracle a checkout's
 * real `.opencode/` tree can be compared against — an exact set, never a
 * hash (nothing on disk to authenticate content against, only
 * presence/absence of the right files). See
 * `test/template/runner-opencode-dispatch.test.ts` (absent in a generated
 * rig) › "matches exactly, and the comparison is sensitive to an extra
 * entry on either side".
 */
export const OPENCODE_SHIPPED_FILES = Object.freeze(['.opencode/plugins/rig-guard/index.js']);

// probity-gate.mjs reads both through plain fs calls, which the import scan
// in `resolveGuardedPaths` cannot see.
const PROBITY_LAUNCHER = 'node_modules/@nizos/probity/dist/bin.js';
const PROBITY_GUARDED_PATHS = Object.freeze(['.rig/integrations.json', PROBITY_LAUNCHER]);

// A bound on the number of files `listFilesUnder` will ever return, and
// independently on the number of directories it will ever recurse into —
// the shipped `.opencode/` tree is a handful of files; a tree with more
// files, or more directories, than this holds rather than growing the
// result (or this walk's own recursion) without limit.
export const MAX_OPENCODE_TREE_FILES = 4096;

/**
 * Every file under `root/<sub>`, as a `sub/...` relative path. A missing
 * `sub` directory (the walk's own starting point) is simply no files, never
 * thrown or refused — but once inside, a symlink, any entry that is
 * neither a regular file nor a directory (a socket, FIFO, device, …), a
 * nested directory that cannot be read, or more files or more directories
 * than `MAX_OPENCODE_TREE_FILES` (each kind counted against that same bound,
 * independently) makes the WHOLE walk return `null` rather than a partial or
 * silently incomplete list — a symlink under `.opencode/plugins/` is never
 * silently excluded from the tree it is planted in. A starting directory
 * that is itself a symlink also gives `null`. Every caller holds on `null`. The starting directory is the one ENOENT exception above; any
 * other error reading it (e.g. unreadable) is the same failure a nested
 * unreadable directory gives. See
 * `test/template/runner-opencode-exec.test.ts` (absent in a generated rig) ›
 * "a symlinked file under the checkout .opencode/plugins/ holds before run"
 * and the sibling symlinked-directory/worktree cases in the same describe
 * block, › "the checkout .opencode directory itself being a symlink holds before run",
 * › "the worktree .opencode directory itself being a symlink holds before run",
 * and `test/template/runner-opencode-tree-snapshot.test.ts` (absent in
 * a generated rig) › "a tree of 5000 empty subdirectories and zero files
 * holds (null), never an empty list".
 * @param {string} root
 * @param {string} sub
 * @returns {string[] | null}
 */
export function listFilesUnder(root, sub) {
  const out = [];
  let failed = false;
  let visitedDirs = 0;
  const startDir = join(root, sub);

  let startStat;
  try {
    startStat = lstatSync(startDir);
  } catch (error) {
    // The walk's own starting point is the one ENOENT exception: simply no
    // files, never a refusal.
    if (error?.code === 'ENOENT') return out;
    return null;
  }
  if (startStat.isSymbolicLink()) return null;

  const walk = (dir, relBase) => {
    if (failed) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Only the walk's own starting directory (relBase === '') is allowed
      // to simply not exist (ENOENT); any other error there — e.g.
      // unreadable — or a nested directory that cannot be read (once inside
      // the tree) is a refusal, not an empty subtree.
      if (relBase !== '' || error?.code !== 'ENOENT') failed = true;
      return;
    }
    for (const entry of entries) {
      if (failed) return;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        failed = true;
        return;
      }
      if (entry.isDirectory()) {
        if (visitedDirs >= MAX_OPENCODE_TREE_FILES) {
          failed = true;
          return;
        }
        visitedDirs += 1;
        walk(join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (out.length >= MAX_OPENCODE_TREE_FILES) {
          failed = true;
          return;
        }
        out.push(`${sub}/${rel}`);
      } else {
        // A socket, FIFO, device, or any other non-file, non-directory
        // entry — never silently skipped.
        failed = true;
        return;
      }
    }
  };
  walk(startDir, '');
  return failed ? null : out;
}

/**
 * A fresh, random HOME/XDG root under the real tmp dir for one attempt —
 * `mkdtempSync` under `tmpdir()` itself, never derived from `attemptDir`:
 * two attempts sharing the same `attemptDir` get independently random
 * roots, and neither can predict the other's. `tmpdir()` is passed as
 * given, never pre-resolved through `realpathSync` — `mkdtempSync` returns
 * its own prefix verbatim plus the random suffix, so resolving the prefix
 * first would make the returned path disagree with a caller's own
 * unresolved `tmpdir()` wherever the OS places a symlink in it (macOS's
 * `/tmp` and `/var` both do); a caller that needs the real path can still
 * take `realpathSync` of what this returns. See
 * `test/template/runner-opencode-session.test.ts` (absent in a generated
 * rig) › "two clean attempts sharing the same attemptDir get
 * independently-random HOME roots under the real tmp dir, mode 0700, each
 * removed after its own success".
 * @returns {string}
 */
function createOpencodeHomeRoot() {
  return mkdtempSync(join(tmpdir(), 'rig-opencode-session-'));
}

// Native real paths: on a case-insensitive volume they also settle the case.
function isRealPathInside(candidate, container) {
  const inner = realpathSync.native(candidate);
  const outer = realpathSync.native(container);
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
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
 * Yields once, then reports a SIGTERM hold if `signal.terminated` is now
 * true — the single place every signal check in this file yields, so a
 * check never starts after the signal is seen.
 * @param {{ terminated: boolean } | undefined} signal
 * @returns {Promise<{ ok: false, reason: string } | null>}
 */
async function sigtermHoldIfTerminated(signal) {
  if (!signal) return null;
  await new Promise((resolve) => setImmediate(resolve));
  return signal.terminated ? { ok: false, reason: 'opencode-sigterm-before-run' } : null;
}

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
 * above uses.
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ status: number, stdout: string }}
 */
export function execOpencodeCheck(argv, { cwd, env } = {}) {
  try {
    const stdout = execFileSync(argv[0], argv.slice(1), {
      cwd,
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

// Measured: the real 2.5.1 binary's `opencode --version --standalone`
// prints exactly `opencode v2.5.1\n` (bytes confirmed with `od -c`, in a
// scratch home) — never the bare `2.5.1` this check used to compare
// against. See `test/template/runner-opencode-before-start.test.ts` (absent
// in a generated rig) › "a nonzero exit, empty output, a different version,
// or a near-miss of the exact measured text all hold".
const OPENCODE_EXPECTED_VERSION = 'opencode v2.5.1';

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

// The columns of `auth list --standalone` with the key set; the client pads
// them with spaces.
const OPENCODE_KEY_AUTH_ROWS = 'OpenCode Go|OPENCODE_API_KEY|environment\nOpenCode|OPENCODE_API_KEY|environment';

/**
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string }, hasKey?: boolean }} ports
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOpencodeAuth({ exec, hasKey = false }) {
  const result = exec(['opencode', 'auth', 'list', '--standalone']);
  if (result.status !== 0) return { ok: false, reason: 'opencode-auth-not-clean' };
  const stripped = result.stdout.replace(ANSI_ESCAPE, '').trim();
  const answer = hasKey
    ? stripped
        .split('\n')
        .map((line) => line.trim().split(/ {2,}/).join('|'))
        .join('\n')
    : stripped;
  const expected = hasKey ? OPENCODE_KEY_AUTH_ROWS : 'No authenticated integrations';
  if (answer !== expected) {
    return { ok: false, reason: 'opencode-auth-not-clean' };
  }
  return { ok: true };
}

// RP-683: with a key configured, `opencode-go/*` models are a real, expected
// answer alongside `opencode/*` — never accepted without one.
const OPENCODE_MODEL_PROVIDERS = Object.freeze(['opencode']);
const OPENCODE_KEY_MODEL_PROVIDERS = Object.freeze(['opencode', 'opencode-go']);

/**
 * `model`, when given, must be one of the printed lines; the older refusal wins.
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string }, hasKey?: boolean, model?: string }} ports
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOpencodeModels({ exec, hasKey = false, model }) {
  const result = exec(['opencode', 'models', '--standalone']);
  if (result.status !== 0) return { ok: false, reason: 'opencode-models-unverified' };
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return { ok: false, reason: 'opencode-models-unverified' };
  const allowedProviders = hasKey ? OPENCODE_KEY_MODEL_PROVIDERS : OPENCODE_MODEL_PROVIDERS;
  // A line with no "/" at all has `indexOf('/') === -1`; `slice(0, -1)` then
  // drops only the line's own last character rather than refusing outright,
  // which let a 9-character line with no slash, "opencodeX", slice down to
  // "opencode" and pass by accident. `slashIndex <= 0` refuses both that case
  // and a line starting with "/". See
  // `test/template/runner-opencode-before-start.test.ts` (absent in a
  // generated rig) › "a model line with no "/" at all holds, even one that
  // slices down to "opencode" by accident".
  const everyModelAllowed = lines.every((line) => {
    const slashIndex = line.indexOf('/');
    return slashIndex > 0 && allowedProviders.includes(line.slice(0, slashIndex));
  });
  if (!everyModelAllowed) return { ok: false, reason: 'opencode-models-unverified' };
  if (typeof model === 'string' && model !== '' && !lines.includes(model)) {
    return { ok: false, reason: 'opencode-model-not-listed' };
  }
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

const CONFIG_SOURCES_MISMATCH = { ok: false, reason: 'opencode-config-sources-mismatch' };

/**
 * The measured `opencode debug config --standalone` shape
 * (`tools/experiments/rp680/raw/probe7-H/J/K`, generator evidence, absent in
 * a generated rig) is a top-level array of `{ type: 'directory' | 'document',
 * path }` entries — never an object carrying `directories`/`documents`
 * fields, which this function rejects outright. See
 * `test/template/runner-opencode-before-start.test.ts` (absent in a
 * generated rig) › "the exact three expected directories, in the invented
 * object shape, holds rather than passing".
 * @param {unknown} parsed
 * @returns {{ directories: string[], hasDocument: boolean } | null}
 */
function readConfigSourceEntries(parsed) {
  if (!Array.isArray(parsed)) return null;
  const directories = [];
  let hasDocument = false;
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) return null;
    if (entry.type === 'document') {
      hasDocument = true;
      continue;
    }
    if (entry.type !== 'directory' || typeof entry.path !== 'string') return null;
    directories.push(entry.path);
  }
  return { directories, hasDocument };
}

/**
 * @param {{ exec: (argv: string[]) => { status: number, stdout: string }, expectedDirs: string[] }} options
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkConfigSources({ exec, expectedDirs }) {
  const result = exec(['opencode', 'debug', 'config', '--standalone']);
  if (result.status !== 0) return CONFIG_SOURCES_MISMATCH;

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return CONFIG_SOURCES_MISMATCH;
  }

  const entries = readConfigSourceEntries(parsed);
  if (entries === null || entries.hasDocument) return CONFIG_SOURCES_MISMATCH;

  // Normalized through the real path, not compared as literal strings:
  // `process.cwd()` is always OS-resolved (the kernel's own `getcwd()`
  // never returns a symlink component), while a directory this module
  // derives from its own invocation argv is not — the two disagree on
  // spelling alone wherever the OS places a symlink in a temp root (macOS's
  // `/tmp`, and the realpath of `os.tmpdir()` itself, both do), with no
  // actual drift between what each one names. A path that does not yet
  // exist is compared as given, never dropped. See
  // `test/template/runner-opencode-exec.test.ts` (absent in a generated
  // rig) › "debug config reporting an extra source holds before run".
  const normalize = (dir) => {
    try {
      return realpathSync(dir);
    } catch {
      return dir;
    }
  };
  const actual = entries.directories.map(normalize).sort();
  const expected = expectedDirs.map(normalize).sort();
  const sameLength = actual.length === expected.length;
  const sameEntries = sameLength && actual.every((dir, index) => dir === expected[index]);
  if (!sameEntries) return CONFIG_SOURCES_MISMATCH;

  return { ok: true };
}

/**
 * RP-683: with `{ hasKey: true }`, the one additional name `OPENCODE_API_KEY`
 * is required as well; without the flag it is a mismatch.
 *
 * @param {Record<string, string>} env
 * @param {{ hasKey?: boolean }} [options]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkSessionEnvNames(env, { hasKey = false } = {}) {
  const allowedNames = hasKey
    ? [...OPENCODE_SESSION_ENV_NAMES, 'OPENCODE_API_KEY']
    : OPENCODE_SESSION_ENV_NAMES;
  const keys = Object.keys(env);
  if (keys.length !== allowedNames.length) {
    return { ok: false, reason: 'opencode-session-env-mismatch' };
  }
  const allowed = new Set(allowedNames);
  for (const key of keys) {
    if (!allowed.has(key)) return { ok: false, reason: 'opencode-session-env-mismatch' };
  }
  return { ok: true };
}

/**
 * Runs every before-start check in order, stopping and naming the first one
 * that holds. No `opencode run` session is ever started by this function —
 * it only decides whether one may be. Every filesystem-only check (host,
 * system-wide paths, the checkout tree, the worktree-vs-checkout match, the
 * session env names) runs before any check that execs `opencode`, so a
 * filesystem-only mismatch never lets the real binary run even once, and
 * the checkout-tree check runs ahead of the worktree-vs-checkout match so
 * the more specific reason wins when a checkout mismatch also desyncs an
 * unaffected worktree. See `test/template/runner-opencode-exec.test.ts`
 * (absent in a generated rig) › "a worktree-only extra plugin file holds
 * with the fake opencode binary never invoked at all".
 *
 * A SIGTERM outranks every step's own result. See
 * `test/template/runner-opencode-before-start.test.ts` (absent in a
 * generated rig) › "RP-689 — a SIGTERM always outranks the before-start
 * check it meets, whatever that check decides".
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
 *   hasKey?: boolean,
 *   model?: string,
 *   signal?: { terminated: boolean },
 * }} ports
 * @param {string[]} [trace] - when given, the name of each check that ran
 *   and passed is pushed onto it, in execution order.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function runOpencodeBeforeStartChecks(ports, trace) {
  // RP-683: whether `sessionEnv` itself carries `OPENCODE_API_KEY` is read
  // from the env the caller already built, never a second, independent
  // flag — `checkSessionEnvNames` only has to confirm no OTHER stray name
  // crept in alongside whichever one the caller put there. `ports.hasKey`,
  // separately, is the caller's own claim about what the REAL `opencode`
  // binary will answer once that key reaches it — `checkOpencodeAuth`/
  // `checkOpencodeModels` have no way to derive that from `sessionEnv` alone.
  const sessionHasKey = Object.hasOwn(ports.sessionEnv ?? {}, 'OPENCODE_API_KEY');
  const steps = [
    ['host', () => checkOpencodeHost(ports.host)],
    ['system-wide-paths', () => checkSystemWidePaths({ exists: ports.exists, accountName: ports.accountName })],
    [
      'checkout-opencode-tree',
      () => checkCheckoutOpencodeTree({ manifest: ports.checkoutManifest, actual: ports.checkoutActual }),
    ],
    [
      'worktree-matches-checkout',
      () =>
        checkWorktreeMatchesCheckout({
          checkout: ports.checkoutSnapshot,
          worktree: ports.worktreeSnapshot,
        }),
    ],
    ['session-env-names', () => checkSessionEnvNames(ports.sessionEnv, { hasKey: sessionHasKey })],
    ['opencode-version', () => checkOpencodeVersion({ exec: ports.exec })],
    ['opencode-auth', () => checkOpencodeAuth({ exec: ports.exec, hasKey: ports.hasKey })],
    ['opencode-models', () => checkOpencodeModels({ exec: ports.exec, hasKey: ports.hasKey, model: ports.model })],
    ['config-sources', () => checkConfigSources({ exec: ports.exec, expectedDirs: ports.expectedConfigDirs })],
  ];

  for (const [name, step] of steps) {
    const result = step();
    const held = await sigtermHoldIfTerminated(ports.signal);
    if (held) return held;
    if (!result.ok) return result;
    if (Array.isArray(trace)) trace.push(name);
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
export const MAX_OPENCODE_STREAM_LINE_BYTES = 8 * 1024 * 1024;
// Stops a flood of many small events.
const MAX_OPENCODE_STREAM_EVENTS = 10_000;
export const MAX_OPENCODE_STREAM_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_OPENCODE_ATTESTATION_FILE_BYTES = 10 * 1024 * 1024;
// Only raced against `close`, and only AFTER the child's own `exit` has
// already fired — never against the child's exit itself. See this file's
// own `runOpencodeExec` comment at the point it is used.
const OPENCODE_CLOSE_GRACE_MS = 200;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Best-effort JSONL read: a missing file is no records. An unreadable line
 * is reported via `hadUnparseableLine`, never silently skipped — the caller
 * treats it as a violation rather than judging only the lines it could
 * parse. See `test/template/runner-opencode-session.test.ts` (absent in a
 * generated rig) › "a load record on one line and an unparseable line on
 * another, written before acceptance, holds with the unparseable reason".
 */
function readOpencodeAttestationRecords(attemptDir) {
  const path = join(attemptDir, ATTESTATION_FILE);
  let text;
  try {
    // Checked before the read, not after — the file is never loaded fully
    // into memory only to be discarded; a file over the bound is read as
    // the same "unparseable" violation a bad line already is, never as a
    // missing file.
    if (statSync(path).size > MAX_OPENCODE_ATTESTATION_FILE_BYTES) {
      return { records: [], hadUnparseableLine: true };
    }
    text = readFileSync(path, 'utf8');
  } catch {
    return { records: [], hadUnparseableLine: false };
  }
  const records = [];
  let hadUnparseableLine = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      hadUnparseableLine = true;
    }
  }
  return { records, hadUnparseableLine };
}

/**
 * Runs before-start, spawns the `opencode run` child, waits for the plugin's
 * load record, and judges the finished session against the attestation and
 * the checkout's guarded paths. With `deadlineMs`, the session timer is
 * `deadlineMs - now` at the spawn; otherwise `sessionTimeoutMs`.
 *
 * @param {{
 *   worktree: string,
 *   checkoutDir: string,
 *   attemptDir: string,
 *   prompt: string,
 *   config: { opencodeModel: string, maxTurns: number, maxBudgetUsd: number | null },
 *   acceptanceTimeoutMs: number,
 *   sessionTimeoutMs?: number,
 *   deadlineMs?: number,
 *   maxStreamTotalBytes?: number,
 *   opencodeKey?: string,
 *   signal?: { terminated: boolean, stop: (() => void) | null },
 *   ports: {
 *     host: { platform: string, arch: string },
 *     exec: (argv: string[]) => { status: number, stdout: string },
 *     exists: (path: string) => boolean,
 *     accountName: string,
 *     checkoutManifest: Record<string, string>,
 *     checkoutActual: Record<string, string>,
 *     expectedConfigDirs: string[] | ((sessionEnv: Record<string, string>) => string[]),
 *     checkoutSnapshot: () => Record<string, string>,
 *     worktreeSnapshot: () => Record<string, string>,
 *     git: (args: string[]) => { status: number, stdout: string },
 *     spawn: (argv: string[], options: { cwd: string, env: Record<string, string> }) => import('node:child_process').ChildProcess,
 *     hasKey?: boolean,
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
  deadlineMs,
  maxStreamTotalBytes = MAX_OPENCODE_STREAM_TOTAL_BYTES,
  opencodeKey,
  // Mutated by the CLI's SIGTERM handler.
  signal = { terminated: false, stop: null },
  ports,
}) {
  // RP-683: a non-empty `opencodeKey` is merged into the session environment
  // once, here — every downstream use (the before-start exec calls, the
  // spawned run itself, and `checkSessionEnvNames`' own leak check) reads
  // this SAME `sessionEnv`, never a second, independently-built env that
  // could drift from it.
  const hasOpencodeKey = typeof opencodeKey === 'string' && opencodeKey !== '';
  // Taken once: the before-start worktree-match check and the post-session
  // drift check both compare against THIS snapshot, never a second fresh
  // read of the same moment (`invariants.md`, "one mechanism, one
  // implementation"). A throwing port here holds with a named reason,
  // rather than rejecting this call outright — nothing attempt-owned has
  // been created yet, so there is nothing for a `finally` to clean up.
  let checkoutBefore;
  let worktreeSnap;
  try {
    checkoutBefore = ports.checkoutSnapshot();
    worktreeSnap = ports.worktreeSnapshot();
  } catch (error) {
    return { ok: false, reason: `opencode-snapshot-port-failed: ${error?.message ?? error}` };
  }

  // Created fresh for THIS call, every time — never nested inside
  // `attemptDir` or `checkoutDir`, and never reused across two attempts that
  // happen to share an `attemptDir`. See
  // `test/template/runner-opencode-session.test.ts` (absent in a generated
  // rig) › "two clean attempts sharing the same attemptDir get
  // independently-random HOME roots under the real tmp dir, mode 0700, each
  // removed after its own success".
  const homeRoot = createOpencodeHomeRoot();
  const sessionEnv = buildOpencodeSessionEnv({ attemptDir, homeRoot });
  if (hasOpencodeKey) sessionEnv.OPENCODE_API_KEY = opencodeKey;

  try {
    // `tmpdir()` reads TMPDIR as given, so it may point into either tree.
    // `isRealPathInside` throws on a path that has vanished.
    try {
      if (isRealPathInside(homeRoot, checkoutDir)) {
        return { ok: false, reason: 'opencode-session-home-inside-checkout' };
      }
      if (isRealPathInside(homeRoot, worktree)) {
        return { ok: false, reason: 'opencode-session-home-inside-worktree' };
      }
    } catch (error) {
      return { ok: false, reason: `opencode-session-home-check-failed: ${error?.message ?? error}` };
    }

    // Created, and mode-restricted, before any before-start check runs —
    // the four exec-based checks below run with `HOME`/the XDG directories
    // already on disk. See `test/template/runner-opencode-session.test.ts`
    // (absent in a generated rig) › "an attemptDir nested inside the checkout still gets HOME/XDG directories outside the checkout, mode 0700, removed afterward".
    for (const dir of [
      sessionEnv.HOME,
      sessionEnv.XDG_CONFIG_HOME,
      sessionEnv.XDG_DATA_HOME,
      sessionEnv.XDG_STATE_HOME,
      sessionEnv.XDG_CACHE_HOME,
    ]) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch (error) {
        return { ok: false, reason: `opencode-home-dir-create-failed: ${error?.message ?? error}` };
      }
      try {
        chmodSync(dir, 0o700);
      } catch {
        // best-effort — a umask-widened mode here still leaves the
        // directory attempt-owned, which is this limit's own floor.
      }
    }

    // The before-start checks run in the worktree without either attempt
    // variable: the plugin loads into every `opencode` subcommand and would
    // write a load record for each. See
    // `test/template/runner-opencode-session.test.ts` (absent in a generated
    // rig) › "each of the four opencode exec calls receives { cwd: worktree, env: <closed session env, minus RIG_RUN_DIR and RIG_OPENCODE_ATTEMPT_DIR> }; the spawned run keeps both".
    const beforeStartEnv = { ...sessionEnv };
    delete beforeStartEnv.RIG_RUN_DIR;
    delete beforeStartEnv.RIG_OPENCODE_ATTEMPT_DIR;
    // RP-683: `--version` is a before-start capability probe,
    // never a call that needs an identity — owner decision of 2026-12-21.
    // The three other before-start calls (`auth list`, `models`,
    // `debug config`) answer from the configured account and keep the key.
    const beforeStartEnvNoKey = { ...beforeStartEnv };
    delete beforeStartEnvNoKey.OPENCODE_API_KEY;
    const execInSession = (argv) =>
      ports.exec(argv, { cwd: worktree, env: argv.includes('--version') ? beforeStartEnvNoKey : beforeStartEnv });

    // A before-start check's own port (exec/exists/git) throwing — rather
    // than answering with its own failing status — holds with a named
    // reason instead of rejecting this call outright.
    let beforeStart;
    const beforeStartChecks = [];
    try {
      beforeStart = await runOpencodeBeforeStartChecks(
        {
          host: ports.host,
          exec: execInSession,
          exists: ports.exists,
          accountName: ports.accountName,
          checkoutManifest: ports.checkoutManifest,
          checkoutActual: ports.checkoutActual,
          checkoutSnapshot: checkoutBefore,
          worktreeSnapshot: worktreeSnap,
          // `ports.expectedConfigDirs` is a plain array in every test fixture;
          // the CLI entry below passes a function instead, because its own
          // attempt-config entry can only be known once `homeRoot` — created a
          // moment ago, fresh and random — is. Resolved here, after it exists.
          expectedConfigDirs:
            typeof ports.expectedConfigDirs === 'function'
              ? ports.expectedConfigDirs(sessionEnv)
              : ports.expectedConfigDirs,
          sessionEnv,
          hasKey: ports.hasKey,
          model: config.opencodeModel,
          signal,
        },
        beforeStartChecks,
      );
    } catch (error) {
      return { ok: false, reason: `opencode-before-start-port-failed: ${error?.message ?? error}` };
    }
    if (!beforeStart.ok) return beforeStart;

    // The checkout's own git identity, read from the checkout — never the
    // worktree. See `test/template/runner-opencode-session.test.ts` (absent
    // in a generated rig) › "readCheckoutGitIdentity reads with cwd:
    // checkoutDir, never the worktree or no cwd at all".
    const gitInCheckout = (args) => ports.git(args, { cwd: checkoutDir });
    let identity;
    try {
      identity = readCheckoutGitIdentity({ git: gitInCheckout });
    } catch (error) {
      return { ok: false, reason: `opencode-git-port-failed: ${error?.message ?? error}` };
    }
    if (!identity.ok) return identity;

    const identityHold = await sigtermHoldIfTerminated(signal);
    if (identityHold) return identityHold;

    // A pre-existing acceptance file is leftover from a prior attempt, or an
    // injected fake, never something this call could have written itself —
    // refused before any spawn. See
    // `test/template/runner-opencode-session.test.ts` (absent in a
    // generated rig) › "an acceptance file already on disk before
    // runOpencodeExec is ever called holds, and the child is never spawned".
    if (existsSync(join(attemptDir, ACCEPTANCE_FILE))) {
      return { ok: false, reason: 'opencode-acceptance-preexisting' };
    }

    // A pre-existing attestation record is leftover from a prior attempt, or
    // an injected fake, the same way a pre-existing acceptance file above
    // is — this call cannot have written one yet, since it has not spawned.
    // See `test/template/runner-opencode-session.test.ts` (absent in a
    // generated rig) › "a load record already on disk before
    // runOpencodeExec is ever called holds, and the child is never
    // spawned".
    const preExisting = readOpencodeAttestationRecords(attemptDir);
    if (preExisting.records.length > 0 || preExisting.hadUnparseableLine) {
      return { ok: false, reason: 'opencode-attestation-preexisting' };
    }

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

    // A refused or failed write of the attempt's git identity holds before any spawn.
    let gitConfigWriteFailed = false;
    let gitConfigResult;
    try {
      gitConfigResult = writeAttemptGitConfig({
        path: sessionEnv.GIT_CONFIG_GLOBAL,
        name: identity.name,
        email: identity.email,
        execFile: (cmd, args) => {
          try {
            execFileSync(cmd, args, { timeout: GIT_PORT_TIMEOUT_MS });
          } catch {
            gitConfigWriteFailed = true;
          }
        },
      });
    } catch {
      gitConfigWriteFailed = true;
    }
    if (gitConfigWriteFailed) {
      return { ok: false, reason: 'opencode-git-config-write-failed' };
    }
    if (!gitConfigResult.ok) {
      return gitConfigResult;
    }

    const effectiveSessionTimeoutMs =
      typeof deadlineMs === 'number' ? deadlineMs - Date.now() : sessionTimeoutMs;
    if (effectiveSessionTimeoutMs <= 0) {
      return { ok: false, reason: 'opencode-timeout-too-short' };
    }

    // `buildOpencodeArgv` throwing on an invalid model is a real,
    // pre-existing throw path this call never turns into a hold — see
    // `test/template/runner-opencode-session.test.ts` (absent in a
    // generated rig) › "an attempt that throws before completing still
    // removes the HOME directory it already created". `ports.spawn` itself
    // throwing is a different case — an unexpected port failure, held with
    // a named reason rather than rejected.
    const argv = buildOpencodeArgv(config);

    const preSpawnHold = await sigtermHoldIfTerminated(signal);
    if (preSpawnHold) return preSpawnHold;

    let child;
    try {
      child = ports.spawn(argv, { cwd: worktree, env: sessionEnv });
    } catch (error) {
      return { ok: false, reason: `opencode-spawn-port-failed: ${error?.message ?? error}` };
    }
    let settled = false;
    let settleValue;
    const events = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      settleValue = result;
      child.kill('SIGKILL');
      if (result.ok) return;
      try {
        const heldFile = join(attemptDir, 'held-session.json');
        rmSync(heldFile, { force: true });
        // `wx` never writes through a link left at this path.
        writeFileSync(heldFile, JSON.stringify({ usage: usageOfOpencode(events) }), {
          encoding: 'utf8',
          flag: 'wx',
        });
      } catch {
        // The hold and its reason stand without this file.
      }
    };

    // Nothing asynchronous runs between `preSpawnHold` above and here, so
    // `signal.terminated` cannot have flipped true in between.
    signal.stop = () => finish({ ok: false, reason: 'opencode-sigterm' });

    if (child.stdin) {
      // EPIPE from a child that exits before it ever reads stdin (e.g. an
      // 8 MiB prompt written to a child that exits immediately) arrives
      // asynchronously as an `error` event on the stream, never as a
      // synchronous throw from `.end()` — with no listener here, Node
      // treats it as an uncaught exception and crashes this whole process
      // before `finally` (and its HOME cleanup) ever runs. See
      // `test/template/runner-opencode-exec.test.ts` (absent in a generated
      // rig) › "an 8 MiB prompt, with the fake opencode run exiting
      // immediately, holds rather than crashing, and leaves no session HOME
      // root behind".
      child.stdin.on('error', () => finish({ ok: false, reason: 'opencode-stdin-epipe' }));
      try {
        child.stdin.end(prompt);
      } catch {
        // best-effort — the fixture/production child may not pipe stdin at all.
      }
    }

    const sessionTimer = setTimeout(
      () => finish({ ok: false, reason: 'opencode-session-timeout' }),
      effectiveSessionTimeoutMs,
    );

    try {
      let firstLineArrived = false;
      let pendingLine = Buffer.alloc(0);
      let totalStreamBytes = 0;

      const handleLine = (lineBuf) => {
        firstLineArrived = true;
        // RP-683: checked first, before this line is parsed or retained
        // anywhere — a single bounded scan (`Buffer#includes`) over a line
        // already capped at `MAX_OPENCODE_STREAM_LINE_BYTES`, never stored
        // in `events` (so never reaches session-digest.json) and never
        // echoed to this process's own stdout/stderr (only the fixed reason
        // string is).
        if (hasOpencodeKey && lineBuf.includes(opencodeKey)) {
          finish({ ok: false, reason: 'opencode-key-in-stream' });
          return;
        }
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
        // Counted as raw bytes arrive, independent of line boundaries — the
        // total a session may ever stream, however it is shaped (one huge
        // line or many small ones).
        totalStreamBytes += chunk.length;
        if (totalStreamBytes > maxStreamTotalBytes) {
          finish({ ok: false, reason: 'opencode-stream-too-large' });
          return;
        }
        let start = 0;
        while (start < chunk.length) {
          const newlineIndex = chunk.indexOf(0x0a, start);
          if (newlineIndex === -1) {
            const remainder = chunk.subarray(start);
            // Capped BEFORE concatenating — an unbounded, newline-less
            // stream ends the session with a named reason rather than
            // growing `pendingLine` without limit. See
            // `test/template/runner-opencode-session.test.ts` (absent in a
            // generated rig) › "200 KiB fed in 10 KiB newline-less chunks
            // ends with a bounded-stream reason well before the session
            // timeout".
            if (pendingLine.length + remainder.length > MAX_OPENCODE_STREAM_LINE_BYTES) {
              finish({ ok: false, reason: 'opencode-stream-line-too-long' });
            } else {
              pendingLine = Buffer.concat([pendingLine, remainder]);
            }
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

      let exitFired = false;
      let closeFired = false;
      let exitCode = null;
      const recordExit = (code) => {
        exitFired = true;
        if (exitCode === null) exitCode = code;
      };
      child.once('exit', recordExit);
      child.once('close', (code) => {
        recordExit(code);
        closeFired = true;
      });
      child.once('error', () => {
        recordExit(1);
        closeFired = true;
      });

      // Decision 8, "At the start": accepted the moment a readable load record
      // matches; a readable but WRONG record (count or field mismatch) is
      // final the moment it is read — it will not improve on the next poll.
      // Only "no record at all yet" keeps waiting, bounded by
      // `shouldEndSessionForMissingAcceptance`. An unparseable line is never
      // silently skipped — it ends the attempt the moment it is read. See
      // `test/template/runner-opencode-session.test.ts` (absent in a
      // generated rig) › "a load record on one line and an unparseable line
      // on another, written before acceptance, holds with the unparseable
      // reason".
      const acceptanceStartedAt = Date.now();
      let acceptance = null;
      while (!settled) {
        const { records, hadUnparseableLine } = readOpencodeAttestationRecords(attemptDir);
        if (hadUnparseableLine) {
          acceptance = { accepted: false, reason: 'opencode-attestation-unparseable' };
          break;
        }
        if (records.length > 0) {
          acceptance = acceptLoadRecord({ records, expectedPluginFile, expectedDigest, expectedCwd: worktree });
          break;
        }
        // Read once more: a record may land between the read above and the exit.
        if (exitFired) {
          const postExit = readOpencodeAttestationRecords(attemptDir);
          acceptance = postExit.hadUnparseableLine
            ? { accepted: false, reason: 'opencode-attestation-unparseable' }
            : acceptLoadRecord({
                records: postExit.records,
                expectedPluginFile,
                expectedDigest,
                expectedCwd: worktree,
              });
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

      // Wait for the child's OWN exit, bounded only by the session
      // timeout — which already arranges to SIGKILL the child via `finish`
      // the instant it fires. Decision 8 draws the line at the ACCEPTANCE
      // moment, not at some fixed number of milliseconds past it: once the
      // client is trusted, it is left to keep running until the session
      // timeout, never cut short by a grace window sized for pipe cleanup.
      // See `test/template/runner-opencode-session.test.ts` (absent in a
      // generated rig) › "a child that never exits is killed once the
      // session timeout elapses" and › "a child alive ~600ms after
      // acceptance, then exiting 0 with a clean stream, is reported ok:
      // true".
      if (!exitFired) {
        await new Promise((resolve) => {
          child.once('exit', resolve);
          child.once('error', resolve);
        });
      }
      if (settled) return settleValue;

      // Only now that the child's own process has already exited: race a
      // short, fixed grace timer against `close`. A grandchild that
      // inherits the child's stdout pipe (e.g. a detached, long-lived
      // process) keeps that pipe's write end open after the direct child
      // itself has already exited, so Node never emits `close` for it —
      // this grace is what lets this function still return promptly in
      // that case, without ever racing it against the child's own exit.
      // See `test/template/runner-opencode-session.test.ts` (absent in a
      // generated rig) › "a child that spawns a long-lived grandchild
      // inheriting its stdout, then exits itself, still lets
      // runOpencodeExec return promptly".
      if (!closeFired) {
        await new Promise((resolve) => {
          let waited = false;
          const done = () => {
            if (waited) return;
            waited = true;
            resolve(undefined);
          };
          child.once('close', done);
          setTimeout(done, OPENCODE_CLOSE_GRACE_MS);
        });
      }
      if (settled) return settleValue;
      // A grandchild may still hold the stdout pipe open — stop reading it
      // explicitly rather than leaving the handle (and this function's
      // caller) waiting on data that will never end.
      child.stdout?.destroy();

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
      const { records: postRecords, hadUnparseableLine: postHadUnparseableLine } =
        readOpencodeAttestationRecords(attemptDir);
      if (postHadUnparseableLine) {
        finish({ ok: false, reason: 'opencode-attestation-unparseable' });
        return settleValue;
      }

      // Exactly the one load record this attempt accepted — a second one
      // written after acceptance (a late or duplicate plugin load) is never
      // re-trusted just because the first one matched. See
      // `test/template/runner-opencode-session.test.ts` (absent in a
      // generated rig) › "one accepted load record, a second one appended
      // 20ms into the session, a clean exit — still holds".
      const postLoadRecords = postRecords.filter(
        (record) => record && typeof record === 'object' && record.kind === 'load',
      );
      if (postLoadRecords.length !== 1) {
        finish({ ok: false, reason: 'opencode-load-record-count-invalid' });
        return settleValue;
      }

      const callRecords = postRecords.filter((record) => record && typeof record === 'object' && record.kind === 'call');
      const streamToolUseEvents = events.filter(
        (event) => event && typeof event === 'object' && event.type === 'tool_use',
      );
      // A tool_use event whose part carries no string id is never silently
      // excluded from the comparison below — it is itself a violation. See
      // `test/template/runner-opencode-session.test.ts` (absent in a
      // generated rig) › "a tool_use event whose part carries no id at all,
      // with no matching call record, holds".
      const hasToolUseWithoutId = streamToolUseEvents.some(
        (event) => !(event.part && typeof event.part === 'object' && typeof event.part.id === 'string'),
      );
      if (hasToolUseWithoutId) {
        finish({ ok: false, reason: 'opencode-stream-tool-use-missing-id' });
        return settleValue;
      }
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

      // The hash-based drift check below only re-hashes the paths it
      // listed BEFORE the session started, so a file ADDED under the
      // checkout's `.opencode/` tree during the session is in neither
      // side's path list and goes unseen there — re-walk the tree itself
      // instead of trusting that frozen list. `null` (the walk refuses)
      // counts as changed too.
      const afterOpencodeFiles = listFilesUnder(checkoutDir, '.opencode');
      const expectedOpencodeFiles = new Set(Object.keys(ports.checkoutManifest));
      const opencodeTreeChanged =
        afterOpencodeFiles === null ||
        afterOpencodeFiles.length !== expectedOpencodeFiles.size ||
        !afterOpencodeFiles.every((relPath) => expectedOpencodeFiles.has(relPath));

      const drift = guardedPathsChanged(checkoutBefore, ports.checkoutSnapshot());
      // Probity reads its two files from the worktree, so that side is compared too.
      const worktreeDrift = guardedPathsChanged(worktreeSnap, ports.worktreeSnapshot());
      if (drift.changed || worktreeDrift.changed || opencodeTreeChanged) {
        finish({ ok: false, reason: 'opencode-guard-files-changed' });
        return settleValue;
      }

      const usage = usageOfOpencode(events);
      // A failed digest write is never reported as `ok: true` — the digest
      // is the terminal record of a trusted session. See
      // `test/template/runner-opencode-session.test.ts` (absent in a
      // generated rig) › "session-digest.json pre-existing as a directory
      // (so the write fails) turns an otherwise-clean session into a
      // failure".
      let digestWritten = true;
      try {
        writeFileSync(
          join(attemptDir, 'session-digest.json'),
          JSON.stringify({ init: OPENCODE_TRUSTED_INIT, usage, beforeStartChecks }),
          'utf8',
        );
      } catch {
        digestWritten = false;
      }
      if (!digestWritten) {
        finish({ ok: false, reason: 'opencode-session-digest-write-failed' });
        return settleValue;
      }

      finish({ ok: true, reason: null });
      return settleValue;
    } finally {
      clearTimeout(sessionTimer);
    }
  } finally {
    // Always removed — on a clean exit, a before-start hold, or a thrown
    // error — since this call always created `homeRoot` itself, fresh, a
    // moment ago. See `test/template/runner-opencode-session.test.ts`
    // (absent in a generated rig) › "a failing before-start check still
    // removes the HOME directory it already created" and › "an attempt
    // that throws before completing still removes the HOME directory it
    // already created".
    try {
      rmSync(homeRoot, { recursive: true, force: true });
    } catch {
      // best-effort cleanup of an attempt-scoped temp directory.
    }
  }
}

// ---------------------------------------------------------------------------
// exec CLI entry (Decision 8) — the same argv shape as `claude-dispatch.mjs
// exec`: `--attempt-dir <dir> --config <path> --prompt-file <path>`, no
// `--token-stdin` (any opencodeKeyFile credential reaches this process
// through `config.opencodeKeyFile`, read below, never stdin). Exit 0 on
// success, 3 on a
// hold (the reason on stderr), 2 on bad argv/config.
// ---------------------------------------------------------------------------

// `runner.mjs` passes the SAME `config.timeoutS` to both `check-run.mjs`'s
// own `--timeout` and this CLI's own deadline. The margin leaves this
// process time to finish its own SIGTERM handling before check-run's later
// `--grace` SIGKILL, which it cannot catch.
const OPENCODE_SESSION_TIMEOUT_MARGIN_MS = 5_000;

/**
 * The remaining budget at a given elapsed time, measured from this CLI
 * entry's own start: the configured timeout minus the margin above minus
 * `elapsedMs`. Not positive means there is no margin left to give the real
 * session.
 * @param {{ timeoutS: number, elapsedMs: number }} options
 * @returns {number}
 */
export function sessionTimeoutMsFor({ timeoutS, elapsedMs }) {
  return timeoutS * 1000 - OPENCODE_SESSION_TIMEOUT_MARGIN_MS - elapsedMs;
}

// A plain lowercase-kebab word: letters/digits, hyphen-joined, no empty segment.
const KEBAB_WORD_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const collapseLineBreaks = (text) => text.replace(/[\r\n]+/g, ' ');

/**
 * The stderr lines for a dispatcher hold reason — always ending with a bare
 * `opencode-`-prefixed word, the one line `runner.mjs` reads. Only the
 * FIRST `": "` splits a reason into a message and its reason word; a line
 * break in the message collapses to one space, so it can never read as
 * this write's own last line. A reason whose first part is not a plain
 * lowercase-kebab word falls back to `opencode-hold-unnamed`, with the
 * whole original reason (collapsed) as the message.
 * @param {string} reason
 * @returns {string[]}
 */
export function holdOutputLines(reason) {
  const sep = reason.indexOf(': ');
  const word = sep === -1 ? reason : reason.slice(0, sep);
  if (!KEBAB_WORD_PATTERN.test(word)) {
    return [collapseLineBreaks(reason), 'opencode-hold-unnamed'];
  }
  const bare = word.startsWith('opencode-') ? word : `opencode-${word}`;
  return sep === -1 ? [bare] : [collapseLineBreaks(reason.slice(sep + 2)), bare];
}

function printHold(reason) {
  for (const line of holdOutputLines(reason)) {
    process.stderr.write(`${line}\n`);
  }
}

async function runOpencodeExecCli(attemptDir, configPath, promptFile, scriptPath) {
  const dispatcherStartedAt = Date.now();

  const signal = { terminated: false, stop: null };
  const onSigterm = () => {
    signal.terminated = true;
    if (typeof signal.stop === 'function') signal.stop();
  };
  process.on('SIGTERM', onSigterm);
  try {
    return await runOpencodeExecCliBody({
      attemptDir,
      configPath,
      promptFile,
      scriptPath,
      dispatcherStartedAt,
      signal,
    });
  } finally {
    process.removeListener('SIGTERM', onSigterm);
  }
}

async function runOpencodeExecCliBody({
  attemptDir,
  configPath,
  promptFile,
  scriptPath,
  dispatcherStartedAt,
  signal,
}) {
  let loaded;
  try {
    loaded = await readRunnerConfig(configPath);
  } catch {
    return 2;
  }
  if (!loaded.ok) return 2;
  const { config } = loaded;

  let prompt;
  try {
    prompt = readFileSync(promptFile, 'utf8');
  } catch {
    return 2;
  }

  try {
    mkdirSync(attemptDir, { recursive: true });
  } catch {
    printHold('opencode-attempt-dir-create-failed');
    return 3;
  }

  // RP-683: read before any `opencode` call — `config.mjs` already refused
  // this key alongside any harness but "opencode", and `readOpencodeKey`
  // enforces the file itself (regular, owner-only mode, size bound, exactly
  // one non-empty line) under the same rules `claudeTokenFile` has.
  let opencodeKey;
  const hasKey = typeof config.opencodeKeyFile === 'string';
  if (hasKey) {
    try {
      opencodeKey = await readOpencodeKey(config.opencodeKeyFile);
    } catch (error) {
      printHold(error.message);
      return 3;
    }
  }

  // Derived from this script's own invocation path (`scriptPath`, the exact
  // `process.argv[1]` the caller used) — three directories up from
  // `.claude/scripts/runner/opencode-dispatch.mjs` — never from `cwd` (that
  // is the worktree, which `check-run.mjs`'s spawn already sets), and never
  // from `import.meta.url`: that URL is always the fully-resolved real
  // path, which disagrees with an unresolved invocation path wherever the
  // OS places a symlink in it (macOS's `/tmp` and the realpath of
  // `os.tmpdir()` itself both do).
  const checkoutDir = resolve(dirname(scriptPath), '..', '..', '..');
  const worktree = process.cwd();

  // Before any child starts. An empty PATH would make the OS search the
  // current directory, which is the worktree.
  const childPath = filterGuardPath(process.env.PATH ?? '', worktree);
  if (childPath === '') {
    printHold('opencode-path-empty');
    return 3;
  }
  process.env.PATH = childPath;

  // Decision 8, "Before the start": the worktree's own `.opencode/` tree
  // must be byte-equal to the checkout's. `listFilesUnder` returning `null`
  // is held on immediately, before anything is built from it, naming which
  // side's tree the walk could not trust.
  const checkoutOpencodeFiles = listFilesUnder(checkoutDir, '.opencode');
  if (checkoutOpencodeFiles === null) {
    printHold('opencode-checkout-tree-mismatch');
    return 3;
  }
  const worktreeOpencodeFiles = listFilesUnder(worktree, '.opencode');
  if (worktreeOpencodeFiles === null) {
    printHold('opencode-worktree-mismatch');
    return 3;
  }

  // With an install manifest the oracle is its hashes; without one, the
  // shipped file list. An unparseable manifest reads as empty and mismatches.
  // One that only the worktree has was removed from the checkout, and holds.
  const manifestPath = join(checkoutDir, '.claude', '.rig-manifest.json');
  const presentMapOf = (paths) => Object.fromEntries(paths.map((path) => [path, 'present']));
  let checkoutManifest;
  let checkoutActual;
  if (!existsSync(manifestPath)) {
    if (existsSync(join(worktree, '.claude', '.rig-manifest.json'))) {
      printHold('opencode-checkout-tree-mismatch');
      return 3;
    }
    checkoutManifest = presentMapOf(OPENCODE_SHIPPED_FILES);
    checkoutActual = presentMapOf(checkoutOpencodeFiles);
  } else {
    checkoutManifest = readRigManifestHashes({ manifestPath, prefix: '.opencode/' });
    checkoutActual = snapshotFileHashes({ root: checkoutDir, paths: checkoutOpencodeFiles });
  }

  // Derived from the checkout's own `.claude/settings.json`, never a
  // hard-coded list — every guard script wired for Bash/Write/Edit, plus
  // every module each one loads by a relative path. `null` holds before any
  // spawn, the same as every other before-start refusal.
  const resolvedGuardedPaths = resolveGuardedPaths(checkoutDir);
  if (resolvedGuardedPaths === null) {
    printHold('opencode-guarded-paths-unresolved');
    return 3;
  }
  const guardedPaths = [...resolvedGuardedPaths, ...PROBITY_GUARDED_PATHS];

  // The attempt's own config-source entry can only be known once
  // `runOpencodeExec` has created its random `homeRoot` and built the
  // session env from it — resolved as a function of that env, not a value
  // precomputed here (see `runOpencodeExec`'s own `expectedConfigDirs`
  // handling, just above its call to `runOpencodeBeforeStartChecks`).
  const expectedConfigDirs = (sessionEnv) => [
    join(sessionEnv.XDG_CONFIG_HOME, 'opencode'),
    join(checkoutDir, '.opencode'),
    join(worktree, '.opencode'),
  ];

  // A configured timeout too small to leave the dispatcher its own margin
  // holds here, before any spawn — never clamped to zero.
  const sessionTimeoutMs = sessionTimeoutMsFor({
    timeoutS: config.timeoutS ?? 600,
    elapsedMs: Date.now() - dispatcherStartedAt,
  });
  if (sessionTimeoutMs <= 0) {
    printHold('opencode-timeout-too-short');
    return 3;
  }

  const deadlineMs = dispatcherStartedAt + (config.timeoutS ?? 600) * 1000 - OPENCODE_SESSION_TIMEOUT_MARGIN_MS;

  const result = await runOpencodeExec({
    worktree,
    checkoutDir,
    attemptDir,
    prompt,
    config,
    acceptanceTimeoutMs: 30_000,
    deadlineMs,
    opencodeKey,
    signal,
    ports: {
      host: { platform: process.platform, arch: process.arch },
      exec: (argv, options) => execOpencodeCheck(argv, options),
      exists: existsSync,
      accountName: defaultAccountName(),
      checkoutManifest,
      checkoutActual,
      expectedConfigDirs,
      checkoutSnapshot: () =>
        snapshotFileHashes({ root: checkoutDir, paths: [...guardedPaths, ...checkoutOpencodeFiles] }),
      // A fresh worktree has no node_modules, so a launcher missing there is no mismatch.
      worktreeSnapshot: () => ({
        ...snapshotFileHashes({ root: checkoutDir, paths: [PROBITY_LAUNCHER] }),
        ...snapshotFileHashes({ root: worktree, paths: [...guardedPaths, ...worktreeOpencodeFiles] }),
      }),
      git: (args, options) => gitInCheckoutPort(args, options),
      spawn: (argv, options) => spawn('opencode', argv, { ...options, stdio: ['pipe', 'pipe', 'ignore'] }),
      hasKey,
    },
  });

  if (!result.ok) {
    printHold(result.reason);
    return 3;
  }
  return 0;
}

// `realpathSync` on `process.argv[1]`, not a literal equality with it: a
// script invoked through an unresolved symlink (e.g. macOS's `/tmp` ->
// `/private/tmp`) has an argv[1] that never matches `import.meta.url`'s own
// already-resolved path. See
// `test/template/runner-opencode-exec.test.ts` (absent in a generated rig) ›
// "a clean attempt exits 0, writes a trusted digest, and invokes the fake
// opencode run once with the closed session environment".
const isOpencodeExecMain = (() => {
  try {
    return typeof process.argv[1] === 'string' && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isOpencodeExecMain && process.argv[2] === 'exec') {
  const execArgs = process.argv.slice(3);
  const validArgs =
    execArgs.length === 6 &&
    execArgs[0] === '--attempt-dir' &&
    execArgs[2] === '--config' &&
    execArgs[4] === '--prompt-file';
  process.exitCode = validArgs
    ? await runOpencodeExecCli(execArgs[1], execArgs[3], execArgs[5], process.argv[1])
    : 2;
}
