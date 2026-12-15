import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { existsSync as existsSyncFs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';

/**
 * Recovery and hand-back boundaries (plan "Recovery and hand-back
 * boundaries"; design note v8 §13-§15). `runner/recovery.mjs` does not
 * exist yet for the two functions below — every test that needs it imports
 * it fresh inside the `it`, so a missing-module failure in one test never
 * hides the others (the existing `runner-*.test.ts` convention: a
 * missing-implementation Red is valid).
 *
 * **DO NOT CHANGE THESE CONTRACTS** (plan header — explicit owner
 * authorization is required before any of these move): the runner lock and
 * its concurrency; hand-back refusal while a loop runs; hand-back removing
 * the worktree/clone; the receipt schema's exact `{branch, headSha}` keys
 * (`queue/checkout.mjs` `readHandedBackReceipt`); resume behaviour. Nothing
 * below touches any of them — the hand-back refusal this file pins is a
 * NEW, EARLIER refusal for a case the existing code already (accidentally)
 * refuses, just with the wrong message; see part C's own note.
 *
 * Pinned surface this file requires, and the DECISIONs it makes where the
 * plan leaves the shape open:
 *
 *   recoverAttempt({ commonDir, item, now, isAlive, runtime })
 *     -> Promise<{ verdict: 'hold', reason: string } | { verdict: string, reason: string, ... }>
 *   DECISION: this is a NEW, thin function in `runner/recovery.mjs`, not a
 *   change to `attempts.mjs`'s own `reconcile` (which already decides both
 *   HOLD cases below — design note §15.2, "The agreed holds stay"). It
 *   delegates to `reconcile` unchanged and adds exactly one new contract:
 *   while the verdict is `hold`, `runtime` is never asked to `stop` or `rm`
 *   anything. This file pins only the `hold` path; whatever
 *   `recoverAttempt` does once `reconcile` reports something other than
 *   `hold` is out of scope here and is named as an open question in the
 *   report. DECISION: `phase` is not yet a field any store writer persists
 *   (design note §15.4, "Phase marker", is an adopted advisory, not yet
 *   implemented) — the registration-gap fixture below writes `phase: 'p2'`
 *   onto the on-disk record directly, by the same raw-JSON convention
 *   `test/template/runner-handback-native.test.ts` already uses for its own
 *   fixtures, purely as documentation of the scenario the design note
 *   names. `recoverAttempt` is not required or expected to read it in this
 *   slice: the existing `reconcile` rule (no `registration` at all) already
 *   produces the HOLD the design note describes for `phase: p2`, and the
 *   OTHER phase-aware split the design note adds — a `phase: p1` crash is
 *   NOT a registration-gap HOLD, and its containers ARE removed (§15.4,
 *   "Advisories adopted") — is explicitly out of scope: it only applies
 *   "under the lock" (the runner-lock contract, item 3 of the DO-NOT-CHANGE
 *   list above), which this slice does not touch. Reported as an open item.
 *
 *   archiveAttempt({ stateDir, token, bundle, clone, afterStep })
 *     -> Promise<{ archived: true, archivePath: string }
 *              | { archived: false, reason: string, archivePath: string }>
 *   DECISION: `bundle` and `clone` are explicit paths the caller supplies
 *   (not derived from a `${stateDir}/${token}/...` convention this file
 *   does not own — `runner/pipeline.mjs`, which does own that convention, is
 *   being written in a concurrent change). The archive copy lands somewhere
 *   under `${stateDir}/archive/`, and every assertion below reads the
 *   result's own `archivePath` rather than assuming a filename.
 *   DECISION: `afterStep(step, { archivePath, bundle, clone })` is called
 *   after 'copy' (the bundle's bytes are now at `archivePath`, fsynced),
 *   after 'confirm' (the archived copy has been re-read and hashed against
 *   the source), and after 'remove-clone' (only reached on a hash match) —
 *   the same seam shape as the existing `HANDBACK_STEPS`/`TERMINAL_STEPS`
 *   kill-seam convention (`runner.mjs`, `attempts.mjs`), reused here rather
 *   than an injected hashing function, so a test can corrupt the REAL
 *   archived file on disk and force the REAL re-read to fail, rather than
 *   satisfying a hasher Green could simply point at the buffer it just
 *   wrote. DECISION: on a hash mismatch, `clone` AND the original `bundle`
 *   are both left exactly as they were — the function never deletes
 *   anything before `remove-clone`, and never reaches `remove-clone` at all
 *   on a mismatch. `reason` is left as a non-empty string this file does
 *   not pin a specific value for (no spec names one); raised as an open
 *   question in the report rather than invented silently. The source
 *   bundle's own fate after a SUCCESSFUL archive (kept or removed) is
 *   deliberately left unpinned by this file — the plan's own test list only
 *   asks for "archive present with matching hash, clone removed" on
 *   success, and inventing a destructive assertion the plan never asked
 *   for is worse than leaving it open; reported as such.
 *
 *   Part C pins the EXISTING `runner.mjs hand-back <item>` CLI entry point,
 *   through no new production surface at all: a pushed/completed/journaled
 *   attempt still hands back successfully (unchanged), and an attempt whose
 *   terminal outcome is `retained-with-bundle` (the pipeline's own outcome
 *   name — `test/template/runner-pipeline.test.ts`, a concurrent change) is
 *   refused. The existing receipt schema's exact `{branch, headSha}` keys
 *   cannot express a bundle-only attempt at all (no branch was ever pushed),
 *   so this case needs its OWN refusal, naming the owner decision the DO-
 *   NOT-CHANGE list above holds open (receipt schema `kind`, design note
 *   §15.4 item 10) — rather than the generic "ownership proof failed"
 *   message `nativeHandBackProof`'s existing fall-through already produces
 *   for any terminal shape it does not recognise. **This file's own refusal
 *   test is therefore expected to be red on its MESSAGE assertion today**,
 *   not on a missing module: the exit code is already non-zero (the
 *   existing fall-through already refuses), but the message names no owner
 *   decision yet. Confirmed by running this file; see the report.
 *
 * Rule-to-test map ("Existing holds are kept, with tests" / "Archive before
 * removal" / "Hand-back for retained-with-bundle attempts"):
 *   - a live, registered check-run process -> `recoverAttempt` reports
 *     `hold`, and the runtime is never asked to `stop` or `rm` anything;
 *   - a registration gap (`phase: p2`, no `registration`) -> `recoverAttempt`
 *     reports `hold`, and the runtime is never asked to `stop` or `rm`
 *     anything;
 *   - a successful archive: the archived copy's hash matches the source's,
 *     it lives under `${stateDir}/archive/`, and `clone` no longer exists;
 *   - a corrupted archived copy: `archived: false`, naming the failure, and
 *     BOTH `clone` and the original `bundle` are untouched;
 *   - before `remove-clone` ever runs (at 'copy' and 'confirm'), both
 *     `bundle` and `clone` are still present on disk;
 *   - hand-back of a pushed, completed, journaled attempt still succeeds
 *     through the real CLI, with the unchanged `{branch, headSha}` receipt;
 *   - hand-back of a `retained-with-bundle` attempt is refused, and the
 *     refusal names the receipt-`kind` owner decision (expected red today).
 *
 * Not pinned here, reported as open: the contrast case for the two hold
 * tests (a FULLY registered attempt whose process is confirmed dead is NOT
 * a `hold`) is already covered by `runner-attempts.test.ts`'s own
 * `reconcile` contrast test, and is not repeated against `recoverAttempt`
 * itself in this file.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const recoveryModuleUrl = pathToFileURL(path.join(runnerDir, 'recovery.mjs')).href;
const attemptsModuleUrl = pathToFileURL(path.join(runnerDir, 'attempts.mjs')).href;
const loadRecovery = () => import(recoveryModuleUrl);

/**
 * The runner layer is POSIX/macOS-only by design (design note v8 §1.2,
 * §15.5 "macOS only"), and every `runner-*.test.ts` file in this suite
 * follows that scope for its whole file, not test-by-test — applied here to
 * all seven tests for the same reason, even though the store and archive
 * tests happen to use only plain, cross-platform `fs` calls today.
 */
const WIN32_REASON =
  'the runner layer (the attempt store, the real hand-back CLI, attempt archiving) is ' +
  'POSIX/macOS-only by design (design note v8 §1.2, §15.5 "macOS only")';

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

/** `realpath` after `mkdtemp`: macOS resolves `/var` to `/private/var`, and a
 * comparison against a path built without resolving it first (e.g. this
 * file's own `archivePath` assertions) would mismatch for a reason that has
 * nothing to do with the behaviour under test — the same fix
 * `runner-attempts.test.ts`'s own `newStore()` and `runner-import.test.ts`'s
 * own `withRoot()` already apply. */
const newRoot = async (prefix: string): Promise<string> => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
};

/** A recording runtime fake, independent of `isolation.mjs`'s own
 * `fakeRuntime` (that one's `list` resolves `undefined` — a "list, then rm
 * each found container" implementation would record no `rm` call against it
 * and this test would pass for the wrong reason). This fake's `list`
 * resolves one container naming the attempt's own token, so a HOLD path
 * that lists before deciding is still caught, without forbidding a
 * read-only `list` outright (the design note's own start-up sweep reads
 * labelled objects before deciding anything — §13.1). */
const makeTrackingRuntime = (token: string) => {
  const calls: Array<{ method: string; args: unknown }> = [];
  const methods = [
    'create',
    'start',
    'inspect',
    'networkInspect',
    'exec',
    'stop',
    'rm',
    'list',
  ] as const;
  const runtime: Record<string, (...args: unknown[]) => Promise<unknown>> & {
    calls: typeof calls;
  } = {
    calls,
  } as never;
  for (const method of methods) {
    runtime[method] = async (...args: unknown[]) => {
      calls.push({ method, args: args[0] });
      if (method === 'list') return [{ container: `rig-${token}-p2` }];
      return undefined;
    };
  }
  return runtime;
};

/** `true` once `runtime.calls` carries a destructive call — the container
 * untouched contract names `stop`/`rm` specifically, never a read like
 * `list` or `inspect`. */
const touchedContainer = (runtime: { calls: Array<{ method: string }> }): boolean =>
  runtime.calls.some((call) => call.method === 'stop' || call.method === 'rm');

describe('existing holds are kept, and their containers are never stopped or removed', () => {
  it('a live, registered check-run process reconciles to HOLD, and the runtime is never asked to stop or rm anything', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const { acquire, recordEffectStarted, register } = await import(attemptsModuleUrl);
    const { recoverAttempt } = await loadRecovery();
    const commonDir = await newRoot('runner-recovery-attempts-');
    const item = 'IT-live-check-run';
    const token = randomUUID();
    acquire({
      commonDir,
      item,
      token,
      baseSha: 'x',
      branch: `runner/${item}`,
      worktree: '/tmp/x',
      now: '2026-01-01T00:00:00.000Z',
    });
    recordEffectStarted({
      commonDir,
      item,
      effectStarted: {
        token,
        harness: 'claude',
        permissionMode: 'default',
        argvDigest: 'abc',
        maxTurns: 10,
      },
    });
    register({
      commonDir,
      item,
      token,
      checkRunPid: 424242,
      startTime: '2026-01-01T00:01:00.000Z',
    });

    const runtime = makeTrackingRuntime(token);
    const verdict = await recoverAttempt({
      commonDir,
      item,
      now: '2026-01-01T00:05:00.000Z',
      isAlive: (pid: number) => pid === 424242,
      runtime,
    });

    expect(verdict.verdict).toBe('hold');
    expect(touchedContainer(runtime)).toBe(false);
    const onDisk = JSON.parse(
      await readFile(path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`), 'utf8'),
    ) as { item: string };
    expect(onDisk.item).toBe(item);
  });

  it('a registration gap (phase p2, no registration) reconciles to HOLD, and the runtime is never asked to stop or rm anything', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const { acquire, recordEffectStarted } = await import(attemptsModuleUrl);
    const { recoverAttempt } = await loadRecovery();
    const commonDir = await newRoot('runner-recovery-attempts-');
    const item = 'IT-registration-gap';
    const token = randomUUID();
    acquire({
      commonDir,
      item,
      token,
      baseSha: 'x',
      branch: `runner/${item}`,
      worktree: '/tmp/x',
      now: '2026-01-01T00:00:00.000Z',
    });
    recordEffectStarted({
      commonDir,
      item,
      effectStarted: {
        token,
        harness: 'claude',
        permissionMode: 'default',
        argvDigest: 'abc',
        maxTurns: 10,
      },
    });
    // No `register()` call — the gap the plan names. `phase: 'p2'` is written
    // directly onto the on-disk record (see the header DECISION): no store
    // writer persists it yet, and `recoverAttempt` is not required to read it
    // for this HOLD to fire — the missing `registration` alone already
    // explains it, exactly as `attempts.mjs`'s own `reconcile` decides today.
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    const record = JSON.parse(await readFile(recordPath, 'utf8')) as Record<string, unknown>;
    await writeFile(recordPath, JSON.stringify({ ...record, phase: 'p2' }), 'utf8');

    const runtime = makeTrackingRuntime(token);
    // `isAlive` reports the (nonexistent) pid dead on purpose — the contrast
    // in `runner-attempts.test.ts`'s own "a missing registration is not
    // evidence of safety" pair: an implementation that decided hold-vs-safe
    // from `isAlive` alone would misread this as safe to reclaim.
    const verdict = await recoverAttempt({
      commonDir,
      item,
      now: '2026-01-01T00:05:00.000Z',
      isAlive: () => false,
      runtime,
    });

    expect(verdict.verdict).toBe('hold');
    expect(touchedContainer(runtime)).toBe(false);
    const onDisk = JSON.parse(await readFile(recordPath, 'utf8')) as { item: string };
    expect(onDisk.item).toBe(item);
  });
});

/** Independent-oracle hash: computed with plain `node:crypto`, never by
 * importing whatever hashing `archiveAttempt` uses internally — so a weakened
 * production confirmation cannot make its own test agree with it by
 * construction. */
const sha256Of = async (file: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

describe('archive before removal', () => {
  it('archives a matching copy under state/archive/ and only then removes clone/', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const root = await newRoot('runner-recovery-archive-');
    const stateDir = path.join(root, 'state');
    const bundle = path.join(root, 'attempt.bundle');
    const clone = path.join(root, 'clone');
    const token = randomUUID();
    await writeFile(bundle, `bundle bytes ${randomUUID()}\n`, 'utf8');
    await mkdir(clone, { recursive: true });
    await writeFile(path.join(clone, 'marker.txt'), 'clone progress\n', 'utf8');
    const sourceHash = await sha256Of(bundle);

    const { archiveAttempt } = await loadRecovery();
    const result = await archiveAttempt({ stateDir, token, bundle, clone });

    expect(result.archived).toBe(true);
    const archivePath = (result as { archivePath: string }).archivePath;
    expect(typeof archivePath).toBe('string');
    const archivedHash = await sha256Of(archivePath);
    expect(archivedHash).toBe(sourceHash);
    // The archive lands under `${stateDir}/archive/`, and is a DIFFERENT
    // file from the source bundle — compared by realpath on both sides, so
    // a macOS `/var` -> `/private/var` resolution cannot produce a false
    // mismatch (or a false match).
    const archiveDir = path.dirname(await realpath(archivePath));
    const expectedArchiveDir = await realpath(path.join(stateDir, 'archive'));
    expect(archiveDir).toBe(expectedArchiveDir);
    expect(await realpath(archivePath)).not.toBe(await realpath(bundle));
    let cloneGone = false;
    try {
      await stat(clone);
    } catch {
      cloneGone = true;
    }
    expect(cloneGone).toBe(true);
  });

  it('keeps clone/ AND the source bundle when the archived copy fails to confirm, and names the failure', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const root = await newRoot('runner-recovery-archive-');
    const stateDir = path.join(root, 'state');
    const bundle = path.join(root, 'attempt.bundle');
    const clone = path.join(root, 'clone');
    const token = randomUUID();
    const originalBundleBytes = `bundle bytes ${randomUUID()}\n`;
    await writeFile(bundle, originalBundleBytes, 'utf8');
    await mkdir(clone, { recursive: true });
    await writeFile(path.join(clone, 'marker.txt'), 'clone progress\n', 'utf8');

    const { archiveAttempt } = await loadRecovery();
    const result = await archiveAttempt({
      stateDir,
      token,
      bundle,
      clone,
      // Corrupt the REAL archived file on disk right after the copy step —
      // ONE byte flipped, same length — so the function's own 'confirm'
      // step must re-read it from disk (the spec's own "re-reads its hash"
      // wording) and hash its actual bytes for this to fail: a size-only
      // check, or a hasher Green pointed at the buffer it had just written
      // rather than the file, would both wrongly pass this test.
      afterStep: async (step: string, info: { archivePath: string }) => {
        if (step === 'copy') {
          const bytes = await readFile(info.archivePath);
          const corrupted = Buffer.from(bytes);
          const last = corrupted.length - 1;
          corrupted[last] = (corrupted[last] ?? 0) ^ 0xff;
          await writeFile(info.archivePath, corrupted);
        }
      },
    });

    expect(result.archived).toBe(false);
    const reason = (result as { reason: string }).reason;
    expect(typeof reason).toBe('string');
    expect(reason.length).toBeGreaterThan(0);
    await expect(readFile(bundle, 'utf8')).resolves.toBe(originalBundleBytes);
    const cloneStat = await stat(clone);
    expect(cloneStat.isDirectory()).toBe(true);
    await expect(readFile(path.join(clone, 'marker.txt'), 'utf8')).resolves.toBe(
      'clone progress\n',
    );
  });

  it('never removes clone/ or the source bundle before the archive step confirms', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    const root = await newRoot('runner-recovery-archive-');
    const stateDir = path.join(root, 'state');
    const bundle = path.join(root, 'attempt.bundle');
    const clone = path.join(root, 'clone');
    const token = randomUUID();
    await writeFile(bundle, `bundle bytes ${randomUUID()}\n`, 'utf8');
    await mkdir(clone, { recursive: true });
    await writeFile(path.join(clone, 'marker.txt'), 'clone progress\n', 'utf8');

    // Recorded, never asserted INSIDE the callback — an `expect` thrown from
    // a callback `archiveAttempt` itself invokes could be caught by Green
    // (e.g. a broad try/catch around each step) and never reach the test
    // runner at all. Every assertion below runs after `archiveAttempt` has
    // already returned.
    const observed: Array<{ step: string; bundleExists: boolean; cloneExists: boolean }> = [];
    const { archiveAttempt } = await loadRecovery();
    const result = await archiveAttempt({
      stateDir,
      token,
      bundle,
      clone,
      afterStep: async (step: string) => {
        observed.push({
          step,
          bundleExists: existsSyncFs(bundle),
          cloneExists: existsSyncFs(clone),
        });
      },
    });

    expect(result.archived).toBe(true);
    const preRemoval = observed.filter(
      (entry) => entry.step === 'copy' || entry.step === 'confirm',
    );
    expect(preRemoval.length).toBeGreaterThan(0);
    for (const entry of preRemoval) {
      expect(entry.bundleExists, `bundle missing right after '${entry.step}'`).toBe(true);
      expect(entry.cloneExists, `clone/ missing right after '${entry.step}'`).toBe(true);
    }
    expect(existsSyncFs(clone)).toBe(false);
  });
});

/**
 * One checkout, with an owned, pushed attempt whose check-run has already
 * reported a clean survivor receipt — the exact shape
 * `test/template/runner-handback-native.test.ts`'s own `ownedFixture()`
 * builds and already drives through `hand-back <item>` to a `code: 0` exit;
 * duplicated here (not imported — that file's helper is a local, unexported
 * const) so this file's own CLI-entry-point pin does not depend on another
 * test file's internals staying byte-for-byte the same.
 */
type HandBackFixture = {
  root: string;
  attemptPath: string;
  headSha: string;
  env: NodeJS.ProcessEnv;
};

const buildHandBackFixture = async (): Promise<HandBackFixture> => {
  const root = await newRoot('runner-recovery-handback-');
  const ownedWorktree = path.join(root, 'owned-attempt');
  const runDir = path.join(root, '.claude', 'runs', 'hand-back');
  const attemptRunDir = path.join(runDir, 'attempts', 'owned-token');
  const bin = path.join(root, 'bin');
  const run = (cmd: string, args: string[], cwd: string) =>
    new Promise<void>((resolve, reject) => {
      execFile(cmd, args, { cwd, env: gitEnv() }, (error, _stdout, stderr) =>
        error ? reject(new Error(`${cmd} ${args.join(' ')} failed: ${stderr}`)) : resolve(),
      );
    });

  await run('git', ['init', '-q', root], root);
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await writeFile(
    path.join(root, 'PLAN.md'),
    '## Agent queue\n- only this item [runner-owned]\n\n## Operator queue\n',
    'utf8',
  );
  await writeFile(
    path.join(root, '.claude', 'runner.json'),
    JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
    'utf8',
  );
  await run('git', ['config', 'user.name', 'runner-recovery fixture'], root);
  await run('git', ['config', 'user.email', 'runner-recovery@example.invalid'], root);
  await run('git', ['add', '.'], root);
  await run('git', ['commit', '-qm', 'baseline'], root);
  const origin = path.join(root, '.git', 'origin.git');
  await run('git', ['init', '--bare', '-q', '-b', 'master', origin], root);
  await run('git', ['remote', 'add', 'origin', origin], root);
  await run('git', ['push', '-q', '-u', 'origin', 'master'], root);
  const headSha = await new Promise<string>((resolve, reject) => {
    execFile('git', ['rev-parse', 'HEAD'], { cwd: root, env: gitEnv() }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr)) : resolve(stdout.trim()),
    );
  });
  await run('git', ['worktree', 'add', '-q', '-b', 'runner/1-owned', ownedWorktree, 'HEAD'], root);
  await run('git', ['push', '-q', '-u', 'origin', 'runner/1-owned'], ownedWorktree);

  const attemptPath = path.join(root, '.git', 'rig-runner', 'attempts', '1.json');
  await mkdir(path.dirname(attemptPath), { recursive: true });
  await mkdir(attemptRunDir, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      [
        path.join(root, '.claude', 'scripts', 'check-run.mjs'),
        '--name',
        'runner-owned-token',
        '--timeout',
        '30',
        '--grace',
        '5',
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      { cwd: root, env: { ...gitEnv(), RIG_RUN_DIR: attemptRunDir } },
      (error, _stdout, stderr) => (error ? reject(new Error(stderr)) : resolve()),
    );
  });
  await writeFile(
    attemptPath,
    JSON.stringify({
      item: '1',
      token: 'owned-token',
      baseSha: headSha,
      branch: 'runner/1-owned',
      worktree: ownedWorktree,
      acquiredAt: '2026-12-12T00:00:00.000Z',
      effectStarted: {
        token: 'owned-token',
        harness: 'claude',
        permissionMode: 'auto',
        argvDigest: 'fixture',
        maxTurns: 1,
      },
      registration: { checkRunPid: 999999, startTime: '2026-12-12T00:00:01.000Z' },
      flagIntent: { item: '1', runDir: attemptRunDir },
    }),
    'utf8',
  );
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'claude'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'provider-called'))}, 'called');\n`,
    'utf8',
  );
  await chmod(path.join(bin, 'claude'), 0o755);

  return {
    root,
    attemptPath,
    headSha,
    env: {
      ...process.env,
      RIG_RUN_DIR: runDir,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  };
};

const invokeHandBack = (fixture: HandBackFixture) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs', 'hand-back', '1'],
      { cwd: fixture.root, env: fixture.env, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

/**
 * Unlike every other test in this file, the two tests below spawn the real
 * `runner.mjs hand-back <item>` CLI rather than importing `recovery.mjs` /
 * `attempts.mjs` directly — so they also go through `runner.mjs`'s own
 * darwin-only platform gate (RP-619 S7, v8 §15.4), which `WIN32_REASON`
 * above does not describe (that one is the attempt store's own POSIX-only
 * design, unaffected by which non-darwin platform is refused) — the shared
 * `onlyOnDarwin()` from `test/helpers/env.ts` names it instead.
 */

describe('hand-back of a retained-with-bundle attempt', () => {
  it('unchanged: a pushed, completed, journaled attempt still hands back through the real CLI with its exact {branch, headSha} receipt', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await buildHandBackFixture();
    const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
    record.terminal = {
      outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
      at: '2026-12-12T00:01:00.000Z',
    };
    record.terminalJournaled = true;
    await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');

    const result = await invokeHandBack(fixture);

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    await expect(readFile(fixture.attemptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const receipt = await readFile(
      path.join(fixture.root, '.git', 'rig-runner', 'handed-back', '1.json'),
      'utf8',
    );
    expect(receipt).toBe(
      `${JSON.stringify({ branch: 'runner/1-owned', headSha: fixture.headSha })}\n`,
    );
  });

  it('refuses a retained-with-bundle attempt by naming the receipt-kind owner decision, never with the generic ownership-proof message', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await buildHandBackFixture();
    const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
    // Same fixture as the pin above, with ONLY the terminal outcome
    // different — `terminalJournaled: true` stays, so the outcome type is
    // the one thing distinguishing this scenario from the still-succeeding
    // pin. No branch/head was ever pushed for a bundle-only attempt — the
    // existing receipt schema's exact `{branch, headSha}` keys
    // (`queue/checkout.mjs` `readHandedBackReceipt`) cannot express this
    // case at all, which is exactly why a fresh, specific refusal is needed
    // instead of letting it fall through to the generic message.
    record.terminal = {
      outcome: { outcome: 'retained-with-bundle', reason: 'checks-failed' },
      at: '2026-12-12T00:01:00.000Z',
    };
    record.terminalJournaled = true;
    const recordAfterMutation = JSON.stringify(record);
    await writeFile(fixture.attemptPath, recordAfterMutation, 'utf8');

    const result = await invokeHandBack(fixture);

    expect(result.code, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    const message = `${result.stdout}\n${result.stderr}`;
    // The refusal must name the owner decision the DO-NOT-CHANGE list holds
    // open (receipt schema `kind`) — the existing fall-through's own generic
    // "ownership proof failed" wording names neither "receipt" nor "kind"
    // nor "owner", so this assertion is expected to be RED against today's
    // code (see the header note).
    expect(message).toMatch(/receipt/i);
    expect(message).toMatch(/kind/i);
    expect(message).toMatch(/owner/i);
    await expect(readFile(fixture.attemptPath, 'utf8')).resolves.toBe(recordAfterMutation);
    await expect(
      readFile(path.join(fixture.root, '.git', 'rig-runner', 'handed-back', '1.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(fixture.root, 'PLAN.md'), 'utf8')).resolves.toMatch(
      /\[runner-owned\]/i,
    );
  });
});
