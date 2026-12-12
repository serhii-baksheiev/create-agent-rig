import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSystemErrorMap, promisify } from 'node:util';

import { removeFixture } from '../helpers/remove-fixture.js';

const exec = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const systemErrnos = new Set([...getSystemErrorMap().values()].map(([name]) => name));

/**
 * Runs `fn` with `npm_config_offline` set, then restores it.
 * RP-609: see `test/e2e/agents-md-migration.test.ts` › "installs the legacy
 * rig with the registry unreachable, deterministically".
 */
export const withOfflineInstalls = async <T>(fn: () => Promise<T>): Promise<T> => {
  const key = 'npm_config_offline';
  const previous = process.env[key];
  process.env[key] = 'true';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
};

/** One tarball build per git ref, until `cleanupOfflineLegacyTarballs` clears it. */
const legacyTarballs = new Map<string, Promise<string>>();

/** Every `destDir` a build has created, so `cleanupOfflineLegacyTarballs`
 * can remove it without having to read a promise that may have rejected. */
const legacyPackDirs = new Set<string>();

/**
 * Builds `ref`'s own payload from this repository's history into a local
 * tarball, compiled with the CURRENT checkout's own `typescript`/`@types/node`.
 *
 * RP-609: installing `ref` via `--package=git+file://…#<ref>` makes npm clone
 * the repo and run `ref`'s own `prepare`, resolving `ref`'s floating
 * devDependency ranges from the live registry. This archives `ref` instead,
 * compiles it here, strips `prepare` from the extracted manifest, and packs
 * the result.
 *
 * `ref`'s `prepare` deletes `dist` before it fails to resolve `typescript`
 * locally (no `node_modules` of its own), so `prepare` is removed from a
 * copy of `ref`'s `package.json` before packing, once this function has
 * already built `dist` itself.
 *
 * The packed tarball outlives this function (later cases reuse it); the
 * caller removes it by calling `cleanupOfflineLegacyTarballs` from its own
 * `afterAll`.
 */
export function buildOfflineLegacyTarball(ref: string): Promise<string> {
  const cached = legacyTarballs.get(ref);
  if (cached) return cached;
  const build = buildOfflineLegacyTarballUncached(ref);
  legacyTarballs.set(ref, build);
  return build;
}

/**
 * Removes every directory `buildOfflineLegacyTarball` has packed a tarball
 * into so far, and clears its per-ref cache.
 */
export async function cleanupOfflineLegacyTarballs(): Promise<void> {
  const dirs = [...legacyPackDirs];
  legacyPackDirs.clear();
  legacyTarballs.clear();
  await Promise.all(dirs.map((dir) => removeFixture(dir)));
}

async function buildOfflineLegacyTarballUncached(ref: string): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'caf-legacy-build-'));
  const destDir = await mkdtemp(path.join(tmpdir(), 'caf-legacy-pack-'));
  legacyPackDirs.add(destDir);
  try {
    const srcDir = path.join(scratch, 'src');
    const tarFile = path.join(scratch, 'ref.tar');
    await mkdir(srcDir, { recursive: true });
    await exec('git', ['archive', '--format=tar', '-o', tarFile, ref], { cwd: repoRoot });
    await exec('tar', ['-xf', tarFile, '-C', srcDir]);

    const requireFromHere = createRequire(import.meta.url);
    const tscJs = path.join(
      path.dirname(requireFromHere.resolve('typescript/package.json')),
      'lib',
      'tsc.js',
    );
    const typeRoots = path.dirname(
      path.dirname(requireFromHere.resolve('@types/node/package.json')),
    );
    await exec(
      process.execPath,
      [
        tscJs,
        '-p',
        path.join(srcDir, 'packages', 'cli', 'tsconfig.build.json'),
        '--typeRoots',
        typeRoots,
      ],
      { cwd: srcDir },
    );

    const manifestPath = path.join(srcDir, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    if (manifest.scripts) delete manifest.scripts.prepare;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    const { stdout } = await runPackageManager(
      'npm',
      ['pack', '--json', '--pack-destination', destDir],
      {
        cwd: srcDir,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const [packed] = JSON.parse(stdout) as Array<{ filename: string }>;
    if (!packed) throw new Error(`npm pack produced no tarball for ref ${ref}`);
    return path.join(destDir, packed.filename);
  } finally {
    await removeFixture(scratch);
  }
}

export type PackageManager = 'npm' | 'pnpm' | 'npx';

type PackageManagerInvocation = { file: string; prefix: string[] };
export type PackageManagerRuntime = {
  nodeExecutable?: string;
  exists?: (file: string) => boolean;
};

const cliNameFor = (manager: PackageManager): RegExp => {
  switch (manager) {
    case 'npm':
      return /^npm-cli\.js$/i;
    case 'npx':
      return /^npx-cli\.js$/i;
    case 'pnpm':
      return /^pnpm(?:-cli)?\.(?:cjs|mjs|js)$/i;
  }
};

/**
 * The executable and leading argv for one package manager.
 *
 * Windows package-manager script shims cannot be executed by `execFile`.
 * Run their JavaScript CLIs with the current Node executable to preserve argv.
 * `test/template/package-manager-transport.test.ts` exercises CLI resolution
 * and literal argument forwarding through the process boundary.
 */
export const packageManagerInvocation = (
  manager: PackageManager,
  environment: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  runtime: PackageManagerRuntime = {},
): PackageManagerInvocation => {
  if (platform !== 'win32') return { file: manager, prefix: [] };

  const nodeExecutable = runtime.nodeExecutable ?? process.execPath;
  const fileExists = runtime.exists ?? existsSync;

  const currentCli = environment.npm_execpath;
  if (currentCli && cliNameFor(manager).test(path.basename(currentCli)) && fileExists(currentCli)) {
    return { file: nodeExecutable, prefix: [currentCli] };
  }

  if (manager !== 'pnpm') {
    const cli = path.join(
      path.dirname(nodeExecutable),
      'node_modules',
      'npm',
      'bin',
      manager === 'npm' ? 'npm-cli.js' : 'npx-cli.js',
    );
    if (fileExists(cli)) return { file: nodeExecutable, prefix: [cli] };
  }

  if (manager === 'pnpm') {
    const installedCli = path.join(
      path.dirname(nodeExecutable),
      'node_modules',
      'pnpm',
      'bin',
      'pnpm.cjs',
    );
    if (fileExists(installedCli)) return { file: nodeExecutable, prefix: [installedCli] };

    const corepackCli = path.join(
      path.dirname(nodeExecutable),
      'node_modules',
      'corepack',
      'dist',
      'pnpm.js',
    );
    if (fileExists(corepackCli)) return { file: nodeExecutable, prefix: [corepackCli] };
  }

  throw new Error(
    `Cannot locate the JavaScript CLI for ${manager}; npm_execpath must name its installed CLI on Windows`,
  );
};

/**
 * RP-70: the two e2e suites that install through `npx` let `execFile`'s
 * rejection reach vitest untouched, and Node's message for that is only
 * `Command failed: <the whole command line>`. The child's own output — the one
 * thing that says *why* — rides along on the error object and was thrown away.
 *
 * That is what made the `e2e` failure on PR #162 head `6bccbb17` undiagnosable:
 * the log carried the command and nothing else, so telling an install-step
 * failure apart from a real generation defect took a local reproduction plus a
 * duration comparison plus checking the sibling pack path by hand.
 *
 * ⚠ These helpers make a failure *readable*. They do not make it pass, retry
 * it, or soften it: a command that did not complete is still a failed test —
 * `test/template/e2e-run-report.test.ts` › "says the command did not complete,
 * so it is not read as a bad generated project".
 */

/** Node's `execFile` rejection. Every field is optional — it is not a contract. */
type ExecFailure = {
  code?: number | string;
  signal?: NodeJS.Signals | string;
  stderr?: string | Buffer;
  stdout?: string | Buffer;
  // Set by Node when the kill was `execFile`'s own `timeout` option firing,
  // rather than a signal the child received from elsewhere.
  killed?: boolean;
};

type SubprocessLifecycle = {
  onSpawn?: (pid: number | null) => void;
  onDeadline?: () => void;
  onExit?: (code: unknown, signal: unknown) => void;
};

type RunOptions = NonNullable<Parameters<typeof exec>[2]> & { lifecycle?: SubprocessLifecycle };
type OptionalRunOptions = RunOptions | null | undefined;

/**
 * How much of each stream, and of each debug log, the report keeps. A failing
 * install can emit far more than anyone reads, and the reason is at the END of
 * it — so the tail is what survives, and the report says how much it dropped.
 */
export const OUTPUT_TAIL = 4000;

/** How many of an `_logs` directory's files the report will read. Bounded on purpose. */
export const MAX_DEBUG_LOGS = 4;

const asText = (value: string | Buffer | undefined): string =>
  typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : '';

const capturedByteCount = (value: string | Buffer | undefined): number =>
  Buffer.isBuffer(value) ? value.length : typeof value === 'string' ? Buffer.byteLength(value) : 0;

/** Exit metadata is an own numeric child status, never a spawn errno. */
const ownChildExitCode = (value: unknown): number | null => {
  if (typeof value !== 'object' || value === null) return null;
  try {
    const code = Object.getOwnPropertyDescriptor(value, 'code')?.value;
    return typeof code === 'number' && Number.isSafeInteger(code) ? code : null;
  } catch {
    return null;
  }
};

/** A system spawn errno is diagnostic text, never child exit metadata. */
const ownSpawnErrno = (value: unknown): string | null => {
  if (typeof value !== 'object' || value === null) return null;
  try {
    const code = Object.getOwnPropertyDescriptor(value, 'code')?.value;
    return typeof code === 'string' && code.length <= 32 && systemErrnos.has(code) ? code : null;
  } catch {
    return null;
  }
};

/** Signal metadata is retained only from the rejected error's own property. */
const ownChildSignal = (value: unknown): string | null => {
  if (typeof value !== 'object' || value === null) return null;
  try {
    const signal = Object.getOwnPropertyDescriptor(value, 'signal')?.value;
    if (
      typeof signal !== 'string' ||
      !signal.startsWith('SIG') ||
      signal.length < 4 ||
      signal.length > 15
    )
      return null;
    return [...signal.slice(3)].every(
      (character) =>
        (character >= 'A' && character <= 'Z') || (character >= '0' && character <= '9'),
    )
      ? signal
      : null;
  } catch {
    return null;
  }
};

/**
 * Credentials embedded in a URL, masked.
 *
 * Measured on npm 11.3.0 by `security-scanner` on this change: a registry
 * configured as `https://user:password@host` is written **unredacted** into the
 * debug log on its `silly packumentCache` and `http fetch GET` lines — npm
 * masks it only on `verbose stack` and `error network`. Since this report is
 * printed into a CI log, it closes that gap itself rather than trusting npm's.
 *
 * Not reachable on this repository's CI (no secrets, no `registry-url`, no
 * tracked `.npmrc`); it is reachable on a developer machine
 * whose npmrc embeds credentials in a registry URL, which is the whole
 * reason it is here. `.claude/scripts/lib/secrets.mjs` names this exact shape
 * as one its vocabulary cannot see.
 *
 * One pass, no backtracking: both character classes are negated and bounded.
 */
export const redactUrlCredentials = (text: string): string =>
  text.replace(/(\/\/[^\s/:@]+):[^\s/@]+@/g, '$1:***@');

const tail = (stream: string): string => {
  if (stream.length <= OUTPUT_TAIL) return stream;
  const dropped = stream.length - OUTPUT_TAIL;
  return `… [${dropped} earlier characters truncated] …\n${stream.slice(-OUTPUT_TAIL)}`;
};

/**
 * A labelled block, verbatim.
 *
 * 🔴 It does **not** truncate. An earlier version did, and because the debug
 * logs arrive already tailed and joined newest-first, that second tail spent
 * the whole budget on the oldest log and dropped the newest — the one this
 * file documents as carrying the failure. Truncation happens once, at the
 * source of each piece of text. `test/template/e2e-run-report.test.ts` ›
 * "keeps the newest log's reason even when an older log fills the budget".
 */
const section = (label: string, text: string): string =>
  text.trim() === '' ? '' : `\n--- ${label} ---\n${text}`;

/**
 * The message thrown in place of `Command failed: …`.
 *
 * Deliberately total: it is called from a catch block, so anything it throws
 * would replace the failure it was meant to explain. A rejection that is not an
 * `execFile` error still produces a report.
 *
 * `timeoutMs`, when given, is the `timeout` the caller passed to `execFile`;
 * the report names it when that deadline is what killed the child (RP-212).
 */
export const commandFailureReport = (
  command: string,
  error: unknown,
  npmDebugLog = '',
  timeoutMs?: number,
): string => {
  const failure: ExecFailure = typeof error === 'object' && error !== null ? error : {};
  const code = ownChildExitCode(error);
  const spawnErrno = ownSpawnErrno(error);
  const signal = ownChildSignal(error);
  const stderr = asText(failure.stderr);
  const stdout = asText(failure.stdout);

  // A spawn failure carries an errno string (`ENOENT`) where an exited child
  // carries a number. Calling the first one an "exit code" misreports it.
  const how =
    failure.killed === true && timeoutMs != null
      ? `timed out after ${timeoutMs} ms and was killed` +
        (signal != null ? ` (signal ${signal})` : '')
      : signal != null
        ? `killed by signal ${signal}`
        : code !== null
          ? `exit code ${code}`
          : spawnErrno !== null
            ? `did not start: ${spawnErrno}`
            : 'no exit code reported';

  // 🔴 Mask BEFORE truncating, never after. `tail` cuts at an offset, and a cut
  // landing inside a URL's userinfo leaves the password's suffix with no
  // `//user:` in front of it — the prefix the regex anchors on — so the
  // fragment was emitted verbatim while every later line came out masked.
  // Reverting this order makes the sweep in
  // `test/template/e2e-run-report.test.ts` › "masks a credential the stderr
  // truncation cut through, wherever the cut lands" report the offsets that
  // leak — most of the positions it walks, and the test names them rather than
  // a count here going quietly stale. The truncation count now reports the
  // masked length, which is the honest figure for what is printed.
  const streams =
    section('child stderr', tail(redactUrlCredentials(stderr))) +
    section('child stdout', tail(redactUrlCredentials(stdout)));
  const silent = streams === '' ? '\nthe child produced no output on either stream.' : streams;

  return (
    `the install/generate command did not complete (${how}) — ` +
    `this is the command failing, not an assertion about the generated project.\n` +
    `command: ${redactUrlCredentials(command)}` +
    silent +
    // redacted here as well as in `npmDebugLogs`: the masking must not depend
    // on which caller assembled the text. The substitution is idempotent.
    section('npm debug logs', redactUrlCredentials(npmDebugLog))
  );
};

/** The last `OUTPUT_TAIL` bytes of a file, without reading the rest of it. */
const readTail = (file: string): string => {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const want = Math.min(size, OUTPUT_TAIL);
    const buffer = Buffer.alloc(want);
    readSync(fd, buffer, 0, want, Math.max(0, size - want));
    const text = buffer.toString('utf8');
    if (size <= want) return text;
    // 🔴 Reordering is not available here: only the last `OUTPUT_TAIL` bytes are
    // ever read, so the `//user:` the mask anchors on may never be in memory.
    // The tail usually begins mid-line, and that fragment is the one thing
    // nothing downstream can mask — so the first line is dropped whether or not
    // it turned out to be complete. It is not always partial: when the window
    // happens to start exactly at a line boundary the dropped line is whole,
    // measured by constructing that case. Deciding it would take reading one
    // byte before the window; the cost of not deciding is one line off an
    // already-truncated log, never a leak, so it is dropped unconditionally.
    // A tail holding no line break at all is unmaskable by the same argument
    // and yields no body — the fail-closed answer for text that cannot be
    // masked, at the cost of a diagnostic npm does not emit (its log lines are
    // far shorter than the window).
    // `test/template/e2e-run-report.test.ts` › "masks a credential the log tail
    // began inside, wherever the read starts" pins the drop, and
    // › "publishes no body when the log tail holds no whole line that could be masked"
    // pins the fail-closed branch.
    const firstBreak = text.indexOf('\n');
    const whole = firstBreak === -1 ? '' : text.slice(firstBreak + 1);
    return `… [${size - want} earlier bytes truncated] …\n${whole}`;
  } finally {
    closeSync(fd);
  }
};

/**
 * The `_logs/*.log` files under an npm cache directory, newest name first.
 *
 * ⚠ This is not belt-and-braces: for the install failure that matters here it is
 * the ONLY place the reason exists. Measured against npm 10.9.4 — a `prepare`
 * lifecycle that fails inside the cloned package exits the whole `npx` with
 * **zero bytes on both streams**, and the script's own message appears only in
 * one of these files. (A git URL that cannot be cloned exits 128 with zero
 * bytes on both streams and states no reason anywhere, at any `loglevel`; there
 * the exit code is the whole of the signal.)
 *
 * 🔴 **Every log, not the newest one** — `npx` leaves two, and the one carrying
 * the failure is not the last written: the outer `npm exec` process appends to
 * its own log after the inner install has already failed, so picking by mtime
 * returns the file with nothing in it. That was measured, after a first version
 * of this function did exactly that and reported an empty section.
 * `test/template/e2e-run-report.test.ts` › "reads every log, because the one
 * carrying the failure is not the newest" pins it.
 *
 * The suites set `npm_config_cache` into their own temp directory and delete it
 * afterwards, so these have to be read here, while the failure is being
 * reported, or they are gone.
 *
 * Total by construction: called from a catch block, every failure to read
 * resolves to "no log", never to a throw that would replace the real one. The
 * file count is capped before any file is opened, only the tail of each is
 * read, and one unreadable file costs that file rather than the others.
 */
export const npmDebugLogs = (cacheDir: string | undefined): string => {
  if (!cacheDir) return '';
  let names: string[];
  const logsDir = path.join(cacheDir, '_logs');
  try {
    names = readdirSync(logsDir)
      .filter((name) => name.endsWith('.log'))
      .sort()
      .reverse()
      .slice(0, MAX_DEBUG_LOGS);
  } catch {
    return '';
  }
  return names
    .map((name) => {
      let body: string;
      try {
        body = readTail(path.join(logsDir, name));
      } catch (error) {
        body = `[unreadable: ${error instanceof Error ? error.message : 'unknown'}]`;
      }
      return `[${name}]\n${redactUrlCredentials(body)}`;
    })
    .join('\n');
};

/**
 * The environment every e2e install runs under.
 *
 * 🔴 `audit` is off, and that is not tidiness — it is the whole reason the
 * `e2e` lane stopped timing out. npm's audit is a network call made AROUND the
 * install, on an endpoint npm's own notice says is being retired ("This
 * endpoint is being retired. Use the bulk advisory endpoint instead").
 *
 * Measured on the WSL host, one packed tarball, ONE shared warm npm cache,
 * cases alternated so ordering cannot explain the split:
 *
 * | what ran                              | ms                |
 * | ------------------------------------- | ----------------- |
 * | `npx`, as the suite invoked it before  | 322 574 / 425 581 |
 * | audit off, fund on                     | 4 782             |
 * | audit on, fund off                     | 260 834           |
 * | both off                               | 5 584 / 4 558     |
 * | `--offline` against that same cache    | 2 721             |
 * | 3rd and 4th reuse of ONE cache, audit on | 387 338 / 395 530 |
 *
 * The third row is why this comment credits `audit` and not the pair: with
 * `fund` off and `audit` left on the install still costs 260 s. `fund` is
 * disabled alongside it only because the control below already did, and it was
 * measured not to matter. The last row is why a warm cache is not the answer
 * either — it is the third and fourth reuse of a single cache, both over six
 * minutes — while `--offline` against that same cache is two orders of
 * magnitude faster (119x and 156x). So the time is not the install.
 *
 * Nothing in the e2e suite asserts anything about audit or funding output —
 * the contract under test is pack → install → generate — so the call is pure
 * cost with an unbounded network tail bolted to a fixed budget. That sentence
 * is the reason this is a cost saving rather than a coverage loss, so BOTH
 * halves of it are asserted rather than claimed:
 * `test/template/e2e-install-network.test.ts` › "no e2e file asserts on npm
 * audit output, which is what makes disabling it a cost saving rather than a
 * coverage loss". No budget in this suite was raised; the work is gone instead.
 *
 * The suite carried its own control before this existed: `upgrade.test.ts`
 * already installed the same tarball with `--no-audit --no-fund` and took
 * 2.8 s in the very CI run where `pack-install` timed out at 300 s.
 *
 * `test/template/e2e-install-network.test.ts` holds both halves: what this
 * builds, and that no e2e file names an npm config variable of its own.
 */
export const installEnv = (cache: string): NodeJS.ProcessEnv => ({
  ...process.env,
  npm_config_cache: cache,
  npm_config_audit: 'false',
  npm_config_fund: 'false',
});

/** Absolute path, never resolved through `PATH` — security-scanner advisory, RP-359. */
const POSIX_PS = '/bin/ps';

/** `ps` is a local snapshot read, not a network call; bounded so a stuck `ps` cannot hang `killTree`. */
const PS_TIMEOUT_MS = 5_000;

/**
 * Every live descendant of `rootPid`, from one `ps` snapshot walked
 * breadth-first through its `ppid` column. Called exactly once, at the
 * moment `run`'s own deadline (see below) fires — while the direct child,
 * and so its whole tree, is still alive. Any later is too late: the
 * instant a parent in that tree actually exits, its surviving children are
 * reparented and the `ppid` link back to `rootPid` is gone.
 *
 * Total by construction: a `ps` failure (not installed, a platform quirk)
 * yields no descendants rather than throwing — the direct child is still
 * killed either way, by the caller.
 */
const descendantsOf = (rootPid: number): number[] => {
  let output: string;
  try {
    output = execFileSync(POSIX_PS, ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
    });
  } catch (error) {
    // Surfaced rather than silent, for parity with the win32 branch below —
    // the direct child is still killed either way, by the caller.
    console.error(
      `RP-359: ps could not list descendants of pid ${rootPid}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
  const childrenOf = new Map<number, number[]>();
  for (const line of output.split('\n')) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const siblings = childrenOf.get(ppid);
    if (siblings) siblings.push(pid);
    else childrenOf.set(ppid, [pid]);
  }
  const found: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const kid of childrenOf.get(pid) ?? []) {
      found.push(kid);
      queue.push(kid);
    }
  }
  return found;
};

/** Absolute path, never resolved through `PATH` — security-scanner advisory, RP-359. */
const windowsTaskkillPath = (): string =>
  path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');

/**
 * Kills everything still running under `child`, then `child` itself — in
 * that order, so nothing in the tree outlives the parent that would
 * otherwise have kept it alive.
 *
 * On win32, `taskkill /T` reaches the whole tree AND the child in one call
 * (Windows keeps a process's creation-time parent/child record even after
 * that parent is gone, unlike POSIX's live `ppid`, which is rewritten on
 * reparenting) — `child.kill()` after it only makes `execFile` itself see
 * the child as killed (`child.killed`), which is what lets its own
 * rejection carry `killed: true` for `commandFailureReport` below.
 *
 * RP-359 cold review, B2: `child.stdout`/`child.stderr` are destroyed
 * unconditionally, first. `execFile`'s own `timeout` option used to close
 * them when it fired; `run` disables that option in favour of this
 * deadline (see `run`'s own comment), so nothing else does. A descendant
 * that inherits the child's stdout — not piped afresh — can hold that pipe
 * open long after the direct child itself has exited, and `exec`'s promise
 * waits on the child's `close` event, which Node holds back until every
 * stdio stream has closed. Without this, that promise never settles.
 *
 * The `ps`/`taskkill` walk below is skipped once the direct child has
 * already exited (`exitCode`/`signalCode` set): its pid is reaped at that
 * point and the OS is free to hand it to an unrelated process, so walking
 * or signalling by that pid could reach a stranger rather than this tree.
 * `child.kill()` is still called either way — on an already-exited child it
 * is a harmless no-op — because `run`'s `timedOut` flag, not this call, is
 * what makes the rejection carry the timeout report in that case.
 */
const killTree = (child: ChildProcess, killSignal: NodeJS.Signals | number | undefined): void => {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.destroy();

  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;

  if (pid != null && !alreadyExited) {
    if (process.platform === 'win32') {
      try {
        execFileSync(windowsTaskkillPath(), ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
        });
      } catch {
        // `taskkill` exits non-zero once there is nothing left under `pid` —
        // the common case, since the deadline only fires while the child is
        // still alive but may have already finished by the time this runs.
        // Only a failure that is NOT "already gone" is a real cleanup
        // problem; tell the two apart by asking whether `pid` still answers.
        let stillRunning = true;
        try {
          process.kill(pid, 0);
        } catch {
          stillRunning = false;
        }
        if (stillRunning) {
          // Surfaced rather than hidden, per RP-359 — but not thrown: a
          // cleanup failure must not replace the rejection `run` is already
          // reporting.
          console.error(`RP-359: taskkill could not clean up descendants of pid ${pid}`);
        }
      }
    } else {
      for (const descendant of descendantsOf(pid)) {
        try {
          process.kill(descendant, 'SIGKILL');
        } catch {
          // ESRCH: already gone — exited on its own, or an earlier kill in
          // this same loop already took a parent (and so this one) down.
        }
      }
    }
  }

  try {
    // A1: execFile's own default kill signal, matching the deadline this
    // replaces. Descendants above still get SIGKILL — the tree, not the
    // direct child, is where a graceful-shutdown handler would normally live.
    child.kill(killSignal ?? 'SIGTERM');
  } catch {
    // already gone
  }
};

/**
 * `execFile`, with the child's own output preserved on failure.
 *
 * A drop-in for the bare `exec(…)` calls the install suites used to make.
 *
 * RP-359: a `timeout` is never forwarded to `execFile` itself. `execFile`'s
 * own timeout kills only the direct child, and it can never be made to
 * kill the whole tree instead: it builds the `spawn()` options object it
 * actually uses from a fixed property list — `cwd`, `env`, `gid`, `shell`,
 * `signal`, `uid`, `windowsHide`, `windowsVerbatimArguments` — so a
 * `detached` field on the caller's options is silently dropped and never
 * reaches `spawn()` (checked against `node:child_process`'s own `execFile`
 * source, not merely assumed), and the child can therefore never become
 * the leader of its own POSIX process group through it. Once that kill has
 * already run it is too late to find the rest of the tree a different
 * way either, for the reason `descendantsOf` states. This file arms its
 * own deadline instead and acts while the tree is still whole.
 */
export const run = async (
  command: string,
  args: string[],
  options?: OptionalRunOptions,
  reportedCommand = command,
): Promise<{ stdout: string; stderr: string }> => {
  let timeoutMs: number | undefined;
  let cache: string | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  // RP-359 cold review, B2: set the moment the deadline fires, independent
  // of whatever `execFile` goes on to do next. Closing a descendant's
  // inherited stdout (see `killTree`) can make `execFile` resolve normally
  // — measured: the direct child had already exited 0 on its own, and
  // `exec`'s promise was only waiting on the pipe that close freed — even
  // though the deadline, not the child, is what decided this run. This flag
  // is what still makes `run` report it as a timeout in that case.
  let timedOut = false;
  try {
    const configuredOptions = options ?? ({} as RunOptions);
    const { lifecycle, ...execFileOptions } = configuredOptions;
    timeoutMs = execFileOptions.timeout;
    const armed = typeof timeoutMs === 'number' && timeoutMs > 0;
    // `execFile`'s own default is 0 ("no timeout"); turning it off here (only
    // when WE are taking over the deadline) leaves every other option —
    // `cwd`, `env`, `maxBuffer`, `killSignal`, encoding, the `windows*` flags
    // — passed through exactly as the caller gave them.
    const execOptions = armed ? { ...execFileOptions, timeout: 0 } : execFileOptions;
    cache = execFileOptions.env?.npm_config_cache;
    const execution = exec(command, args, execOptions);
    const child = execution.child;
    child.once('spawn', () => {
      try {
        const pid = Object.getOwnPropertyDescriptor(child, 'pid')?.value;
        lifecycle?.onSpawn?.(
          typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        );
      } catch {
        // Diagnostics cannot affect the command lifecycle.
      }
    });
    child.once('exit', (code, signal) => {
      try {
        lifecycle?.onExit?.(code, signal);
      } catch {
        // Diagnostics cannot affect the command lifecycle.
      }
    });
    if (armed) {
      deadline = setTimeout(() => {
        timedOut = true;
        try {
          lifecycle?.onDeadline?.();
        } catch {
          // Diagnostics cannot affect the command lifecycle.
        }
        killTree(child, execFileOptions.killSignal);
      }, timeoutMs);
      deadline.unref();
    }

    const result = await execution;
    if (timedOut) {
      // execFile resolved despite the deadline firing — throw so the catch
      // block below builds the same timeout report it would have for an
      // actual rejection.
      throw { killed: true, stdout: result.stdout, stderr: result.stderr };
    }
    return { stdout: asText(result.stdout), stderr: asText(result.stderr) };
  } catch (error) {
    const failure: ExecFailure = typeof error === 'object' && error !== null ? error : {};
    const code = ownChildExitCode(error);
    const signal = ownChildSignal(error);
    // The deadline decided this run even when `execFile` itself resolved or
    // rejected for some other reason once its tree was torn down — force the
    // same report `commandFailureReport` already renders when `killed` is
    // true.
    if (timedOut) failure.killed = true;
    const report = new Error(
      commandFailureReport(
        `${reportedCommand} ${args.join(' ')}`,
        failure,
        npmDebugLogs(cache),
        timeoutMs,
      ),
      // 🔴 Deliberately NOT `{ cause: error }`. The report above is redacted;
      // the original `execFile` rejection is not — it carries the raw `cmd`,
      // `stdout` and `stderr` as properties AND repeats the command line inside
      // its own `message`. Node and Vitest render the whole cause chain, so
      // retaining it printed verbatim, a few lines under the masked copy,
      // exactly what this helper exists to mask. Only the exit metadata
      // survives, and neither field can carry a credential.
      // `test/template/e2e-run-report.test.ts` › "keeps the raw streams and
      // command line off the thrown error, so the redaction is not bypassed"
      // and › "masks the credential everywhere the rendered error chain
      // reaches, not only in the message" pin both halves.
      // The rule wants the caught error preserved as the cause; withholding it is
      // the whole fix, and the reason it protects survives in the message above.
      { cause: { code, signal } },
    );
    Object.assign(report, {
      code,
      signal,
      stdoutBytes: capturedByteCount(failure.stdout),
      stderrBytes: capturedByteCount(failure.stderr),
    });
    throw report;
  } finally {
    if (deadline) clearTimeout(deadline);
  }
};

/** A package-manager run that preserves literal argv on Windows and redacts failures like `run`. */
export const runPackageManager = (
  manager: PackageManager,
  args: string[],
  options: OptionalRunOptions,
): Promise<{ stdout: string; stderr: string }> => {
  const invocation = packageManagerInvocation(manager, options?.env ?? process.env);
  return run(invocation.file, [...invocation.prefix, ...args], options, manager);
};

/** `run`, for the install path RP-70 was filed about. */
export const runNpx = (
  args: string[],
  options: Parameters<typeof exec>[2],
): Promise<{ stdout: string; stderr: string }> => runPackageManager('npx', args, options);
