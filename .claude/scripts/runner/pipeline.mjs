/**
 * The post-session pipeline (`afterSession`): bundle the session's own work
 * out of its own container, import and verify it against the runner-owned
 * mirror, build the runner's own commit, run the base's own trusted
 * Definition-of-Done list against a fresh clone of that built commit inside
 * a container, and publish only on an unambiguous green.
 *
 * Composes the already-committed building blocks rather than reimplementing
 * them: `cloneAt` (`./mirror.mjs`) for the P3 check clone; `copyBundleOut`,
 * `importBundle`, `verifyAttempt`, `buildCommit` (`./import.mjs`) for the
 * host-side import/verify/build chain; `phaseSpec`, `compareInspect`
 * (`./isolation.mjs`) for the container boundary this file proves.
 *
 * Order: P2b bundle, copy out, import, verify, build, read the base's
 * trusted DoD list, P3 (clone the built sha,
 * prove isolation, run the list, confirm each result's sha), publish. Every
 * fail-closed step returns immediately with `branchPublished: false` and no
 * ref created on `origin`; the three result facts (`checksPassed`,
 * `branchPublished`, `outcome`) are independent of each other, proven by the
 * publish-collision case below.
 *
 * `checksPassed` is `null` for three cases where the trusted DoD list never
 * ran at all: a P2b isolation mismatch (`p2b isolation not proven`,
 * untested by this file's own suite), `no-trusted-dod`, and a P3 isolation
 * mismatch (`isolation-unproven`); it is `false` for every other
 * fail-closed case, including a refusal raised before the DoD list is even
 * read — not-affirmatively-green is `false`.
 *
 * Isolation is proven for both `p2b` and `p3`, via the `compareInspect`
 * route (`create`/`start`/`inspect`/`compareInspect`, through
 * `createAndProveIsolation`; `networkInspect` only when the phase's spec
 * carries a network — neither `p2b` nor `p3` does, so it is never called by
 * this file). **The probe route is proven for neither phase** —
 * `isolation.mjs`'s own `probeScript`/`evaluateProbes` are never called
 * here; nothing here stops a container that passes `compareInspect` but
 * would fail an actual leak probe.
 *
 * The sha-confirmation call after each DoD command (`['git', 'rev-parse',
 * 'HEAD']`, `envNames: []`, run against the same P3 container) is this
 * file's own choice, matching neither a plan- nor design-note-pinned wire
 * shape: it stays inside the already-pinned `exec` argument shape rather
 * than inventing a new runtime method or an `/out` result-file convention.
 * A command that moves the check clone's `HEAD` is exactly what this catches.
 *
 * Publish is a plain mirror-to-origin push, never a `runtime` call:
 * `git -C <mirror> push --porcelain --force-with-lease=refs/heads/<branch>:
 * <origin> refs/rig/built/<token>:refs/heads/<branch>`, read back with
 * `git ls-remote`. A rejected lease (the branch already exists) is reported
 * as `{ outcome: 'push-refused', reason: 'branch-exists' }` — the exact
 * refusal code for this case is unnamed by the plan or the design note, and
 * `branch-exists` is this file's own choice for it.
 *
 * Limits, stated rather than left to be found:
 *   - a push that fails for any OTHER reason than the lease rejection (a
 *     network error, a missing origin) is reported the same way
 *     (`push-refused` / `branch-exists`) — this file does not distinguish
 *     push failure causes;
 *   - neither container is ever stopped or removed by this file; container
 *     lifecycle cleanup is left to a caller or a later change;
 *   - the outcome for a failure before an attempt has been imported at all
 *     (the P2b bundle command itself failing, `copyBundleOut` or
 *     `importBundle` refusing) is `retained`, not `retained-with-bundle` —
 *     no bundle has actually been imported yet at that point. None of this
 *     file's own tests exercise these three paths; the outcome name is this
 *     file's own choice, not a pinned one;
 *   - the DoD command list is read with `isRunnableDodEntry`
 *     (`../lib/dod-checks.mjs`) for the same shape `gate-stop-dod` itself
 *     accepts — one vocabulary, not a second copy.
 *
 * Pinned by `test/template/runner-pipeline.test.ts` (absent in a generated
 * rig) › "bundles, verifies, builds, runs the base DoD list on the built
 * sha, and publishes exactly one new ref", › "has no trusted DoD list at the
 * base -> no-trusted-dod, checksPassed null", › "ignores a DoD list edited
 * only in the session clone's own working tree, never committed", › "any DoD
 * command red -> checks-failed, checksPassed false", › "a check reporting a
 * sha other than the built sha -> checks-unconfirmed", › "a missing or
 * unreadable check result -> checks-unconfirmed", › "a verifyAttempt
 * refusal (an out-of-scope path) is retained, with the refusal reason
 * carried, and no DoD list is ever read", › "isolation not proven for P3 (a
 * Privileged mismatch) is retained, no DoD command is ever executed", and ›
 * "leaves a pre-existing runner branch untouched and reports
 * branchPublished false even though checks passed".
 */
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { withoutGitLocation } from '../git-env.mjs';
import { isRunnableDodEntry } from '../lib/dod-checks.mjs';
import { minimalChildEnv } from './claude-dispatch.mjs';
import { buildCommit, copyBundleOut, importBundle, verifyAttempt } from './import.mjs';
import { compareInspect, phaseSpec } from './isolation.mjs';
import { cloneAt } from './mirror.mjs';

const gitEnv = () => ({
  ...withoutGitLocation(minimalChildEnv()),
  GIT_NO_REPLACE_OBJECTS: '1',
});

/** `git -C <mirror> <args>`, with the mirror-safe environment every call site here shares. */
function git(mirror, args) {
  return execFileSync('git', ['-C', mirror, ...args], { encoding: 'utf8', env: gitEnv() });
}

/**
 * The trusted DoD command list at `base`, read from the mirror only — never
 * from a session clone's working tree, and never from the built commit's own
 * tree. `null` for anything that is not a well-formed, non-empty array of
 * runnable entries.
 */
function readTrustedDodList(mirror, base) {
  let raw;
  try {
    raw = git(mirror, ['show', `${base}:.claude/hooks/dod-checks.json`]);
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isRunnableDodEntry)) {
    return null;
  }
  return parsed;
}

/** Creates and starts one phase's container, then proves its isolation via `compareInspect`. */
async function createAndProveIsolation(runtime, phase, ctx) {
  const spec = phaseSpec(phase, ctx);
  const { id } = await runtime.create({ name: `rig-${ctx.token}-${phase}`, token: ctx.token, spec });
  await runtime.start({ container: id });
  const inspected = await runtime.inspect({ container: id });
  const network = spec.network ? await runtime.networkInspect({ container: id }) : null;
  const comparison = compareInspect(spec, { container: inspected.container, network });
  return { containerId: id, spec, comparison };
}

/**
 * @param {object} args see this file's header for the pinned shape.
 * @returns {Promise<{ sessionEnded: true, checksPassed: boolean | null,
 *   branchPublished: boolean, outcome: string, reason?: string }>}
 */
export async function afterSession({
  stateDir,
  mirror,
  origin,
  token,
  base,
  itemKey,
  scope,
  allowRulebook,
  tokenValues,
  committer,
  message,
  runtime,
  image,
  uid,
  home,
  maxBundleBytes,
}) {
  const ctx = { token, stateDir, image, uid, home };
  const dir = (name) => path.join(stateDir, token, name);
  const retained = (checksPassed, reason, outcome) => ({
    sessionEnded: true,
    checksPassed,
    branchPublished: false,
    outcome,
    reason,
  });

  await mkdir(dir('out-p2'), { recursive: true });
  await mkdir(dir('store'), { recursive: true });
  await mkdir(dir('out-p3'), { recursive: true });

  // --- P2b: bundle the session's own work out of its own container. ---
  const p2b = await createAndProveIsolation(runtime, 'p2b', ctx);
  if (p2b.comparison.ok !== true) {
    return retained(null, 'p2b isolation not proven', 'retained');
  }

  const bundleExec = await runtime.exec({
    container: p2b.containerId,
    envNames: [],
    command: ['git', 'bundle', 'create', '/out/attempt.bundle', `${base}..HEAD`],
  });
  if (bundleExec.status !== 0) {
    return retained(false, 'bundle-exec-failed', 'retained');
  }

  const p2bOutDir = p2b.spec.mounts.find((mount) => mount.target === '/out').source;
  const bundleHostPath = path.join(p2bOutDir, 'attempt.bundle');
  const importedBundlePath = dir('attempt.bundle');

  const copyRefusal = await copyBundleOut(bundleHostPath, importedBundlePath, {
    maxBytes: maxBundleBytes,
  });
  if (copyRefusal !== undefined) {
    return retained(false, copyRefusal.reason, 'retained');
  }

  const imported = await importBundle({ mirror, bundle: importedBundlePath, base, token });
  if (typeof imported !== 'string') {
    return retained(false, imported.reason, 'retained');
  }
  const head = imported;

  const verified = await verifyAttempt({ mirror, base, head, scope, allowRulebook, tokenValues });
  if (verified.ok !== true) {
    return retained(false, verified.reason, 'retained-with-bundle');
  }

  const built = await buildCommit({ mirror, base, head, message, committer, token });

  // --- The base's own trusted DoD list, read from the mirror only. ---
  const dodList = readTrustedDodList(mirror, base);
  if (dodList === null) {
    return retained(null, 'no-trusted-dod', 'retained-with-bundle');
  }

  // --- P3: run the trusted list against a fresh clone of the built sha. ---
  await cloneAt({ mirror, ref: `refs/rig/built/${token}`, dest: dir('check'), branch: 'check' });

  const p3 = await createAndProveIsolation(runtime, 'p3', ctx);
  if (p3.comparison.ok !== true) {
    return retained(null, 'isolation-unproven', 'retained-with-bundle');
  }

  for (const command of dodList) {
    const result = await runtime.exec({
      container: p3.containerId,
      envNames: [],
      command: ['/bin/sh', '-c', command],
    });
    if (result.status !== 0) {
      return retained(false, 'checks-failed', 'retained-with-bundle');
    }

    const confirm = await runtime.exec({
      container: p3.containerId,
      envNames: [],
      command: ['git', 'rev-parse', 'HEAD'],
    });
    if (confirm.status !== 0 || confirm.stdout.trim() !== built) {
      return retained(false, 'checks-unconfirmed', 'retained-with-bundle');
    }
  }

  // --- Publish: a create-only push from the mirror to origin. ---
  const branch = `runner/${itemKey}-${token}`;
  let pushOutput;
  try {
    pushOutput = execFileSync(
      'git',
      [
        '-C',
        mirror,
        'push',
        '--porcelain',
        `--force-with-lease=refs/heads/${branch}:`,
        origin,
        `refs/rig/built/${token}:refs/heads/${branch}`,
      ],
      { encoding: 'utf8', env: gitEnv() },
    );
  } catch {
    return { sessionEnded: true, checksPassed: true, branchPublished: false, outcome: 'push-refused', reason: 'branch-exists' };
  }

  const created = pushOutput
    .split('\n')
    .some((line) => line.startsWith('*') && line.includes(`refs/heads/${branch}`));
  if (!created) {
    return { sessionEnded: true, checksPassed: true, branchPublished: false, outcome: 'push-refused', reason: 'branch-exists' };
  }

  const lsRemote = git(mirror, ['ls-remote', origin, `refs/heads/${branch}`]).trim();
  const [remoteSha] = lsRemote.split(/\s+/);
  if (remoteSha !== built) {
    return {
      sessionEnded: true,
      checksPassed: true,
      branchPublished: false,
      outcome: 'push-unverified',
      reason: 'push-unverified',
    };
  }

  return { sessionEnded: true, checksPassed: true, branchPublished: true, outcome: 'completed' };
}
