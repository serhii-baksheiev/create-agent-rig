import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * The post-session pipeline (plan "S4. Post-session pipeline",
 * `runner/pipeline.mjs`; design note v8 §2.2-§2.7) — composing the existing
 * mirror/import/scope building blocks (`runner/mirror.mjs`, `runner/import.mjs`,
 * `runner/scope.mjs`) with a container `runtime` port (the one pinned in
 * `test/template/runner-isolation.test.ts`'s own header, NOT imported here —
 * `runner/isolation.mjs` is being written in a concurrent change and may not
 * exist, or may still be changing, while this file is read) into one
 * `afterSession(...)` call: bundle the session's work out of its own
 * container, import and verify it against the mirror, build the runner's own
 * commit, run the base's own trusted Definition-of-Done list against a fresh
 * clone of THAT built commit, and publish only on an unambiguous green.
 *
 * This module does not exist yet; every test imports it fresh inside the
 * `it`, so a missing-module failure in one test never hides the others — the
 * existing `runner-*.test.ts` convention (owner decision RP-662, c25753: a
 * missing-implementation Red is valid).
 *
 * Pinned surface this file requires:
 *
 *   afterSession({
 *     stateDir, mirror, origin, token, base, itemKey, scope, allowRulebook,
 *     tokenValues, committer, message, runtime, image, uid, home, maxBundleBytes,
 *   }) -> Promise<{
 *     sessionEnded: true,
 *     checksPassed: true | false | null,
 *     branchPublished: boolean,
 *     outcome: string,
 *     reason?: string,
 *   }>
 *
 *   Preconditions this file's fixtures hold, and `afterSession` is entitled to
 *   assume: `mirror` already has `refs/rig/base/<token>` at `base` (from
 *   `fetchBase`), and the session's own clone already exists, with its own
 *   commit(s), at `${stateDir}/${token}/clone` — made by an earlier phase
 *   outside this slice. `afterSession` itself is the one that makes the `p3`
 *   "check" clone, at `${stateDir}/${token}/check`, via `cloneAt` on
 *   `refs/rig/built/<token>` — nothing in this file creates that directory
 *   ahead of the call.
 *
 *   `itemKey` is a synthetic, non-ticket identifier; the published branch is
 *   `runner/<itemKey>-<token>` (plan S4 / design note §3's `runner/<item>-<token8>`,
 *   read generically here rather than against any one real queue item).
 *
 * `runtime` is the 8-method port `create`/`start`/`inspect`/`networkInspect`/
 * `exec`/`stop`/`rm`/`list`, argument-shaped exactly as that header pins:
 * `create({ name, token, spec })`, `exec({ container, envNames, command })`,
 * `inspect({ container })`, `rm({ container })`. This file never imports
 * `isolation.mjs`'s `fakeRuntime`; it builds its own duck-typed fake below
 * (`makeFakeRuntime`), independent of that module's own tests, so a stub
 * isolation.mjs mid-write cannot make this file's reds the wrong reds.
 *
 * DECISIONS this file makes where the plan/design note leave the shape open
 * (so Green does not have to guess, and a reviewer can tell a deliberate
 * choice from an oversight):
 *
 *   - **Container naming and ctx fields.** `afterSession` builds each
 *     phase's spec as `phaseSpec(phase, { token, stateDir, image, uid, home })`
 *     and names each container `rig-<token>-<phase>` (isolation.mjs's own
 *     header, "Naming"). This file's fake keys its inspect/exec behaviour by
 *     the `phase` field the given `spec` itself carries — not by guessing the
 *     container name string — so it stays correct even if the naming
 *     convention changes.
 *   - **P2b's bundle step is run through `runtime.exec`, not plain host
 *     git.** `exec({ container, envNames: [], command: ['git', 'bundle',
 *     'create', '/out/attempt.bundle', '<base>..HEAD'] })`, with `/out` and
 *     `/workspace` resolved by the runtime against the P2b spec's own
 *     mounts — the production boundary this slice is for.
 *   - **Checks are proven by SHA, not trusted by location.** Per DoD command,
 *     `afterSession` runs the command via one `exec` call bound to the P3
 *     container, then a second, separate `exec({ container, envNames: [],
 *     command: ['git', 'rev-parse', 'HEAD'] })` against the SAME container,
 *     and accepts the result only if that second call succeeds AND its
 *     trimmed stdout equals the built sha. This is this file's own choice —
 *     neither the plan nor the design note names a wire shape — made to stay
 *     inside the already-pinned `exec` argument shape (no new runtime method,
 *     no `/out` result-file convention this file would otherwise have to
 *     invent unchecked). A command that moves `HEAD` (P3's check clone is
 *     mounted read-write, per `phaseSpec('p3', …)`'s own pinned shape) is
 *     exactly what this catches.
 *   - **checksPassed is `null` only when checks never ran at all**
 *     (`no-trusted-dod`, `isolation-unproven`); it is `false` for every case
 *     where they ran but did not come back an unambiguous green, including
 *     the unconfirmed-sha and missing-result cases — the brief states `false`
 *     for `checks-failed` and `null` for `no-trusted-dod` explicitly, and
 *     leaves `checks-unconfirmed`'s value unstated; this file picks the
 *     fail-closed reading (not-affirmatively-green is `false`) rather than
 *     guessing `null`.
 *   - **The trusted DoD list is read from `base` directly** (`git -C mirror
 *     show <base>:.claude/hooks/dod-checks.json`, `GIT_NO_REPLACE_OBJECTS=1`),
 *     never from the session clone's working tree and never from the built
 *     commit's own tree — plan S4 step 6 ("read … in the mirror at the
 *     base"). One test below (the "session's own tree" case) is built to go
 *     red specifically against an implementation that reads the file off disk
 *     from the session's clone instead.
 *   - **Isolation proof, this slice, is the `compareInspect` route only** —
 *     `create`/`start`/`inspect`/(`networkInspect` when the phase has a
 *     network)/`compareInspect`, using the real `phaseSpec`/`compareInspect`
 *     isolation.mjs pins. The probe-script route (`probeScript`/
 *     `evaluateProbes`) is NOT exercised here: `runner-isolation.test.ts`'s
 *     own header states the probe grammar is pinned only for `p2b`, not for
 *     `p3`, which is the phase this file's one isolation-failure test needs —
 *     using it would pin a shape nobody has agreed on yet. Flagged below
 *     under "Open questions" for the controller to reconcile with the
 *     isolation.mjs slice.
 *   - **Publish is a plain mirror-to-origin push**, not a `runtime` call:
 *     `git -C <mirror> push --porcelain --force-with-lease=refs/heads/<branch>:
 *     <origin> refs/rig/built/<token>:refs/heads/<branch>`, read back with
 *     `git ls-remote <origin>`. No code is specified anywhere for a
 *     create-only refusal; this file asserts only that `reason` is a
 *     non-empty string there (the same open-code precedent
 *     `runner-import.test.ts` already uses for the two unnamed history
 *     refusals), and names it as an open question rather than inventing one.
 *   - **Correction: the `verifyAttempt`-refusal test allows exactly the one
 *     P2b bundle `exec`** (the spec order above runs it before verify can
 *     refuse) **and pins "checks never ran" as no `p3` container `create`
 *     and no other `exec`**, rather than a bare zero-`exec` count that this
 *     file's own documented order could never satisfy.
 *
 * Open questions, named here rather than resolved by guessing:
 *   - P3's own probe-based isolation proof (`probeScript('p3')`,
 *     `evaluateProbes('p3', …)`) is not exercised by this file at all (see
 *     DECISIONS above) — whether production `afterSession` also runs it, and
 *     under what probe-id grammar, is left to reconciliation with the
 *     isolation.mjs slice.
 *   - "Replace objects off" for the base DoD-list read (plan S4 step 6) has
 *     no dedicated test here — `runner-mirror.test.ts` already pins
 *     `GIT_NO_REPLACE_OBJECTS` not affecting `cloneAt`'s content, and this
 *     file does not repeat an equivalent fixture for the `git show` read.
 *   - The exact refusal code for a create-only publish collision (see
 *     DECISIONS) is unnamed by the plan or the design note.
 *   - Whether `afterSession` also proves isolation for P2b (not just P3) is
 *     left open; this file's happy path is compatible with either answer,
 *     because its fake's `inspect`/`networkInspect` default to a faithful
 *     response for every phase.
 *
 * Rule -> test map (each test isolates one rule; loosening the rule alone
 * turns the matching test red):
 *   - the full pipeline, given a green attempt, publishes exactly one new
 *     ref, `refs/heads/runner/<itemKey>-<token>`, at the built sha, and
 *     reports the three result facts true/true/'completed';
 *   - no trusted DoD list at the base -> `no-trusted-dod`, `checksPassed`
 *     null, retained, no new ref;
 *   - a DoD list edited only in the session's own clone's working tree (never
 *     committed) is ignored — the base's own (red) list runs instead, and the
 *     exec log shows the base command ran and the edited one never did;
 *   - any DoD command red -> `checks-failed`, `checksPassed` false, retained,
 *     no new ref;
 *   - a check that reports a sha other than the built sha -> `checks-unconfirmed`;
 *   - a check whose sha-confirmation call itself fails -> `checks-unconfirmed`;
 *   - a `verifyAttempt` refusal (an out-of-scope path) is surfaced verbatim as
 *     the result's `reason`, retained, no new ref, no DoD list is ever read;
 *   - isolation not proven for P3 (a `Privileged: true` mismatch via the fake
 *     runtime's `inspect`) -> retained, no new ref, no DoD command is ever
 *     executed, `checksPassed` null;
 *   - publish is create-only: a pre-existing `refs/heads/runner/<itemKey>-<token>`
 *     on origin is left untouched, `branchPublished` false, `checksPassed`
 *     still true — proving the three result facts are independent of each
 *     other.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const runnerDir = path.join(scriptsDir, 'runner');
const pipelineModuleUrl = pathToFileURL(path.join(runnerDir, 'pipeline.mjs')).href;
const load = () => import(pipelineModuleUrl);

const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(scriptsDir, 'git-env.mjs')).href
)) as {
  withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};
const { createMirror, fetchBase, cloneAt } = (await import(
  pathToFileURL(path.join(runnerDir, 'mirror.mjs')).href
)) as {
  createMirror: (args: { stateDir: string }) => Promise<void>;
  fetchBase: (args: {
    mirror: string;
    originUrl: string;
    defaultBranch: string;
    token: string;
  }) => Promise<string>;
  cloneAt: (args: { mirror: string; ref: string; dest: string; branch: string }) => Promise<void>;
};
const { compileScope } = (await import(pathToFileURL(path.join(runnerDir, 'scope.mjs')).href)) as {
  compileScope: (globs: string[]) => { ok: true; scope: unknown } | { ok: false; reason: string };
};

/**
 * Real git plumbing (`bundle`, `commit-tree`, `push --force-with-lease`), a
 * real local bare origin, and POSIX mode/uid fields in every container spec —
 * the runner layer is POSIX/macOS-only by design, matching every sibling
 * `runner-*.test.ts` file.
 */
const WIN32_REASON =
  'runner/pipeline.mjs composes git plumbing (bundle, commit-tree, a create-only ' +
  'force-with-lease push) and POSIX container specs directly; the runner layer is ' +
  'POSIX/macOS-only by design, matching every other runner-*.test.ts file';

const gitEnv = () => withoutGitLocation();

/** Throwing git helper for fixtures — never the module under test. */
const gitOk = (args: string[], cwd: string): string => {
  try {
    return execFileSync(
      'git',
      ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args],
      { cwd, encoding: 'utf8', env: gitEnv(), timeout: 10_000 },
    ).trim();
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string; stderr?: string };
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd} (status ${err.status ?? 'unknown'}): ${
        err.stderr ?? err.stdout ?? ''
      }`,
      { cause: error },
    );
  }
};

/** One mktemp-style root per test, removed by its exact path in `finally`. */
const withRoot = async (fn: (root: string) => Promise<void>): Promise<void> => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rp619-pipeline-')));
  try {
    await fn(root);
  } finally {
    await removeFixture(root);
  }
};

/** Every ref a remote currently has, as one sorted, comparable string. */
const remoteRefs = (origin: string, cwd: string): string =>
  gitOk(['ls-remote', origin], cwd).split('\n').filter(Boolean).sort().join('\n');

const TOKEN = 'c4d8e2a1';
const ITEM_KEY = 'sample-item';
const IMAGE = `rig-runner@sha256:${'c3'.repeat(32)}`;
const UID = 10050;
const HOME = '/home/rig-runner';
const DOD_PATH = '.claude/hooks/dod-checks.json';
const COMMITTER = { name: 'rig-runner', email: 'runner@rig.invalid' };

/**
 * A faithful `{ container, network }` inspect pair generated FROM a
 * `phaseSpec`-shaped object, generically over any phase — mirrors
 * `runner-isolation.test.ts`'s own hand-written `faithfulP2Inspect()`
 * fixture, generalised, so this file never needs to special-case the
 * `p2b`/`p3` shapes it actually exercises.
 */
type PhaseSpec = {
  phase: string;
  image: string;
  mounts: Array<{ source: string; target: string; mode: string }>;
  network: { name: string; internal: boolean; proxy: string } | null;
  user: string;
  readonlyRootfs: boolean;
  tmpfs: string[];
  capDrop: string[];
  securityOpt: string[];
  privileged: boolean;
  devices: unknown[];
  volumesFrom: unknown[];
  extraHosts: unknown[];
};

function faithfulInspectFromSpec(spec: PhaseSpec): {
  container: Record<string, unknown>;
  network: Record<string, unknown> | null;
} {
  return {
    container: {
      Config: { Image: spec.image, Env: [], User: spec.user },
      HostConfig: {
        Privileged: spec.privileged,
        ReadonlyRootfs: spec.readonlyRootfs,
        CapAdd: [],
        CapDrop: spec.capDrop,
        SecurityOpt: spec.securityOpt,
        Devices: spec.devices,
        VolumesFrom: spec.volumesFrom,
        ExtraHosts: spec.extraHosts,
        Tmpfs: Object.fromEntries(spec.tmpfs.map((p) => [p, ''])),
        NetworkMode: spec.network ? spec.network.name : 'none',
        PidMode: '',
        IpcMode: '',
        UTSMode: '',
      },
      Mounts: spec.mounts.map((m) => ({
        Source: m.source,
        Destination: m.target,
        RW: m.mode === 'rw',
      })),
    },
    network: spec.network
      ? {
          Internal: spec.network.internal,
          Containers: {
            c1: { Name: `rig-${TOKEN}-${spec.phase}` },
            c2: { Name: spec.network.proxy },
          },
        }
      : null,
  };
}

type ExecCall = { container: string; envNames: string[]; command: string[] };
type ExecResult = { status: number; stdout: string; stderr: string };

/**
 * A test-local, duck-typed double of the 8-method isolation runtime port —
 * never imported from `isolation.mjs` (see this file's header). `create`
 * records the spec it is given (keyed by phase, not by container name, so
 * overrides below never depend on a naming convention). `exec`'s default
 * behaviour really runs the given argv, with every leading container-path
 * segment (`/workspace`, `/out`, `/store`, …) rewritten to that mount's real
 * host `source` first — so a command built against container paths (as
 * `afterSession` is expected to build them) runs against real fixture
 * directories. `inspectOverrides`/`execOverrides` key by `phase`; an
 * `execOverrides` entry additionally keys by `JSON.stringify(command)`, so a
 * test can replace exactly one call (e.g. the sha-confirmation probe)
 * without touching the check command itself.
 */
function makeFakeRuntime(options?: {
  inspectOverrides?: Record<
    string,
    (
      faithful: ReturnType<typeof faithfulInspectFromSpec>,
    ) => ReturnType<typeof faithfulInspectFromSpec>
  >;
  execOverrides?: Record<string, Record<string, ExecResult>>;
}) {
  const inspectOverrides = options?.inspectOverrides ?? {};
  const execOverrides = options?.execOverrides ?? {};
  const containers = new Map<string, PhaseSpec>();
  const calls: Array<{ method: string; args: unknown }> = [];
  let seq = 0;

  const rewrite = (spec: PhaseSpec, arg: string): string => {
    for (const mount of spec.mounts) {
      if (arg === mount.target) return mount.source;
      if (arg.startsWith(`${mount.target}/`)) {
        return mount.source + arg.slice(mount.target.length);
      }
    }
    return arg;
  };

  return {
    calls,
    async create({ name, token, spec }: { name: string; token: string; spec: PhaseSpec }) {
      const id = `fake-${seq++}`;
      containers.set(id, spec);
      calls.push({ method: 'create', args: { name, token, spec } });
      return { id };
    },
    async start({ container }: { container: string }) {
      calls.push({ method: 'start', args: { container } });
    },
    async inspect({ container }: { container: string }) {
      calls.push({ method: 'inspect', args: { container } });
      const spec = containers.get(container);
      if (!spec) throw new Error(`fakeRuntime.inspect: unknown container ${container}`);
      const faithful = faithfulInspectFromSpec(spec);
      const override = inspectOverrides[spec.phase];
      return override ? override(faithful) : faithful;
    },
    async networkInspect({ container }: { container: string }) {
      calls.push({ method: 'networkInspect', args: { container } });
      const spec = containers.get(container);
      if (!spec) throw new Error(`fakeRuntime.networkInspect: unknown container ${container}`);
      return spec.network ? faithfulInspectFromSpec(spec).network : null;
    },
    async exec({ container, envNames, command }: ExecCall): Promise<ExecResult> {
      calls.push({ method: 'exec', args: { container, envNames, command } });
      const spec = containers.get(container);
      if (!spec) throw new Error(`fakeRuntime.exec: unknown container ${container}`);
      const override = execOverrides[spec.phase]?.[JSON.stringify(command)];
      if (override) return override;
      const workspace = spec.mounts.find((m) => m.target === '/workspace')?.source;
      const rewritten = command.map((arg) => rewrite(spec, arg));
      const [program, ...rest] = rewritten;
      if (program === undefined) {
        return { status: 1, stdout: '', stderr: 'fakeRuntime.exec: empty command' };
      }
      const result = spawnSync(program, rest, {
        cwd: workspace,
        encoding: 'utf8',
        env: gitEnv(),
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      };
    },
    async stop({ container }: { container: string }) {
      calls.push({ method: 'stop', args: { container } });
    },
    async rm({ container }: { container: string }) {
      calls.push({ method: 'rm', args: { container } });
      containers.delete(container);
    },
    async list() {
      calls.push({ method: 'list', args: {} });
      return [...containers.keys()];
    },
  };
}

/**
 * A bare origin seeded with one commit on `master` (optionally carrying a
 * trusted DoD list), a mirror fetched from it, and the session's own clone
 * at `${stateDir}/${TOKEN}/clone` — the precondition every test starts from
 * (see this file's header). `dodList` is `undefined` for the
 * no-trusted-dod case; otherwise it is written, committed, at the seed.
 */
const setupFixture = async (
  root: string,
  dodList: unknown[] | undefined,
): Promise<{
  origin: string;
  mirror: string;
  stateDir: string;
  base: string;
  sessionClone: string;
}> => {
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed-clone');
  gitOk(['init', '-q', '--bare', '-b', 'master', origin], root);
  gitOk(['clone', '-q', origin, seed], root);
  await writeFile(path.join(seed, 'seed.txt'), 'seed\n', 'utf8');
  if (dodList !== undefined) {
    await mkdir(path.join(seed, '.claude', 'hooks'), { recursive: true });
    await writeFile(path.join(seed, DOD_PATH), JSON.stringify(dodList), 'utf8');
  }
  gitOk(['add', '-A'], seed);
  gitOk(['commit', '-q', '-m', 'seed'], seed);
  gitOk(['push', '-q', 'origin', 'master'], seed);

  const stateDir = path.join(root, 'state');
  await createMirror({ stateDir });
  const mirror = path.join(stateDir, 'mirror.git');
  const base = await fetchBase({
    mirror,
    originUrl: `file://${origin}`,
    defaultBranch: 'master',
    token: TOKEN,
  });

  const sessionClone = path.join(stateDir, TOKEN, 'clone');
  await cloneAt({ mirror, ref: `refs/rig/base/${TOKEN}`, dest: sessionClone, branch: 'session' });

  return { origin, mirror, stateDir, base, sessionClone };
};

/** The scope every test but the out-of-scope test uses: everything is in scope. */
const WIDE_SCOPE = () => (compileScope(['**']) as { ok: true; scope: unknown }).scope;

type AfterSession = (args: {
  stateDir: string;
  mirror: string;
  origin: string;
  token: string;
  base: string;
  itemKey: string;
  scope: unknown;
  allowRulebook: string[];
  tokenValues: string[];
  committer: { name: string; email: string };
  message: string;
  runtime: ReturnType<typeof makeFakeRuntime>;
  image: string;
  uid: number;
  home: string;
  maxBundleBytes: number;
}) => Promise<{
  sessionEnded: boolean;
  checksPassed: boolean | null;
  branchPublished: boolean;
  outcome: string;
  reason?: string;
}>;

const baseArgs = (
  f: { stateDir: string; mirror: string; origin: string; base: string },
  runtime: ReturnType<typeof makeFakeRuntime>,
) => ({
  stateDir: f.stateDir,
  mirror: f.mirror,
  origin: f.origin,
  token: TOKEN,
  base: f.base,
  itemKey: ITEM_KEY,
  scope: WIDE_SCOPE(),
  allowRulebook: [],
  tokenValues: [],
  committer: COMMITTER,
  message: 'runner: build attempt',
  runtime,
  image: IMAGE,
  uid: UID,
  home: HOME,
  maxBundleBytes: 1_000_000,
});

describe('RP-619 S4 — afterSession: the happy path', () => {
  it('bundles, verifies, builds, runs the base DoD list on the built sha, and publishes exactly one new ref', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['true']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime();
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: true,
        branchPublished: true,
        outcome: 'completed',
      });

      const builtSha = gitOk(['-C', f.mirror, 'rev-parse', `refs/rig/built/${TOKEN}`], root);
      const branch = `refs/heads/runner/${ITEM_KEY}-${TOKEN}`;
      const refsAfter = remoteRefs(f.origin, root);
      const expected = [...refsBefore.split('\n').filter(Boolean), `${builtSha}\t${branch}`]
        .sort()
        .join('\n');
      expect(refsAfter).toBe(expected);
    });
  });
});

describe('RP-619 S4 — afterSession: fail-closed cases, each retained with no new ref', () => {
  it('has no trusted DoD list at the base -> no-trusted-dod, checksPassed null', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, undefined);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime();
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: null,
        branchPublished: false,
        outcome: 'retained-with-bundle',
        reason: 'no-trusted-dod',
      });
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);
    });
  });

  it("ignores a DoD list edited only in the session clone's own working tree, never committed", async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      // The TRUSTED (base) list is red. If `afterSession` ever read the list
      // off the session clone's own disk instead of the mirror's base ref, it
      // would see the GREEN list written below instead and publish — this is
      // exactly the implementation mistake this test is built to catch.
      const f = await setupFixture(root, ['false']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);
      // Uncommitted — never staged, never part of any commit this bundle
      // could ever carry.
      await writeFile(path.join(f.sessionClone, DOD_PATH), JSON.stringify(['true']), 'utf8');

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime();
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: false,
        branchPublished: false,
        outcome: 'retained-with-bundle',
        reason: 'checks-failed',
      });
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);

      const execCommands = runtime.calls
        .filter((c) => c.method === 'exec')
        .map((c) => JSON.stringify((c.args as ExecCall).command));
      expect(execCommands).toContain(JSON.stringify(['/bin/sh', '-c', 'false']));
      expect(execCommands).not.toContain(JSON.stringify(['/bin/sh', '-c', 'true']));
    });
  });

  it('any DoD command red -> checks-failed, checksPassed false', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['false']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime();
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: false,
        branchPublished: false,
        outcome: 'retained-with-bundle',
        reason: 'checks-failed',
      });
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);
    });
  });

  it('a check reporting a sha other than the built sha -> checks-unconfirmed', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['true']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);
      // Same TREE as the eventual built commit, but a different commit — the
      // realistic confusion a sha-confirmation step exists to catch.
      const sessionHeadSha = gitOk(['rev-parse', 'HEAD'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime({
        execOverrides: {
          p3: {
            [JSON.stringify(['git', 'rev-parse', 'HEAD'])]: {
              status: 0,
              stdout: `${sessionHeadSha}\n`,
              stderr: '',
            },
          },
        },
      });
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: false,
        branchPublished: false,
        outcome: 'retained-with-bundle',
        reason: 'checks-unconfirmed',
      });
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);
    });
  });

  it('a missing or unreadable check result -> checks-unconfirmed', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['true']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime({
        execOverrides: {
          p3: {
            // The sha-confirmation call itself fails — no sha to read at all,
            // distinct from the sha-mismatch case above (that one returns a
            // well-formed, wrong sha; this one returns none).
            [JSON.stringify(['git', 'rev-parse', 'HEAD'])]: {
              status: 1,
              stdout: '',
              stderr: 'fatal: unreadable',
            },
          },
        },
      });
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: false,
        branchPublished: false,
        outcome: 'retained-with-bundle',
        reason: 'checks-unconfirmed',
      });
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);
    });
  });

  it('a verifyAttempt refusal (an out-of-scope path) is retained, with the refusal reason carried, and no DoD list is ever read', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['true']);
      // Outside the narrow scope below.
      await writeFile(path.join(f.sessionClone, 'outside.txt'), 'nope\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime();
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const narrowScope = (compileScope(['docs/**']) as { ok: true; scope: unknown }).scope;
      const result = await afterSession({ ...baseArgs(f, runtime), scope: narrowScope });

      expect(result.sessionEnded).toBe(true);
      expect(result.branchPublished).toBe(false);
      expect(result.outcome).toBe('retained-with-bundle');
      // Security fix: a refusal reason never echoes the offending path, so a
      // token-named path can never leak through it — the module now returns
      // this fixed phrase for every out-of-scope path, not one built from
      // the path itself.
      expect(result.reason).toBe('a changed path is outside the item scope');
      expect(result.reason).not.toContain('outside.txt');
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);

      // No `p3` ("check") container is ever created, so the DoD list could
      // not have been consumed. `create` assigns ids `fake-${seq++}` in call
      // order, so the i-th `create` call among `runtime.calls` has id
      // `fake-${i}` — derivable here without touching production.
      const createCalls = runtime.calls.filter((c) => c.method === 'create');
      const phaseByContainer = new Map(
        createCalls.map((c, i) => [`fake-${i}`, (c.args as { spec: PhaseSpec }).spec.phase]),
      );
      expect([...phaseByContainer.values()]).not.toContain('p3');

      // Exactly one exec reaches the runtime: the P2b bundle step, which the
      // spec order runs before verify can refuse (header, "Correction").
      const execCalls = runtime.calls.filter((c) => c.method === 'exec');
      expect(execCalls).toHaveLength(1);
      const bundleCall = execCalls[0]!.args as ExecCall;
      expect(phaseByContainer.get(bundleCall.container)).toBe('p2b');
      expect(bundleCall.envNames).toEqual([]);
      expect(bundleCall.command).toEqual([
        'git',
        'bundle',
        'create',
        '/out/attempt.bundle',
        `${f.base}..HEAD`,
      ]);
    });
  });

  it('isolation not proven for P3 (a Privileged mismatch) is retained, no DoD command is ever executed', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['true']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      const refsBefore = remoteRefs(f.origin, root);
      const runtime = makeFakeRuntime({
        inspectOverrides: {
          p3: (faithful) => ({
            ...faithful,
            container: {
              ...faithful.container,
              HostConfig: {
                ...(faithful.container.HostConfig as Record<string, unknown>),
                Privileged: true,
              },
            },
          }),
        },
      });
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result).toEqual({
        sessionEnded: true,
        checksPassed: null,
        branchPublished: false,
        outcome: 'retained-with-bundle',
        reason: expect.any(String),
      });
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);
      const checkCommands = runtime.calls.filter(
        (c) => c.method === 'exec' && (c.args as ExecCall).command[0] !== 'git',
      );
      expect(checkCommands).toHaveLength(0);
    });
  });
});

describe('RP-619 S4 — afterSession: publish is create-only', () => {
  it('leaves a pre-existing runner branch untouched and reports branchPublished false even though checks passed', async (ctx) => {
    skipUnless(ctx, process.platform !== 'win32', WIN32_REASON);
    await withRoot(async (root) => {
      const f = await setupFixture(root, ['true']);
      await writeFile(path.join(f.sessionClone, 'feature.txt'), 'feature\n', 'utf8');
      gitOk(['add', '-A'], f.sessionClone);
      gitOk(['commit', '-q', '-m', 'session work'], f.sessionClone);

      // A branch of the same name already exists on origin, at the base sha
      // — it must stay exactly there.
      const branch = `runner/${ITEM_KEY}-${TOKEN}`;
      gitOk(['push', '-q', f.origin, `${f.base}:refs/heads/${branch}`], f.sessionClone);
      const refsBefore = remoteRefs(f.origin, root);

      const runtime = makeFakeRuntime();
      const { afterSession } = (await load()) as { afterSession: AfterSession };
      const result = await afterSession(baseArgs(f, runtime));

      expect(result.sessionEnded).toBe(true);
      expect(result.checksPassed).toBe(true);
      expect(result.branchPublished).toBe(false);
      expect(typeof result.reason).toBe('string');
      expect((result.reason ?? '').length).toBeGreaterThan(0);
      // The three facts are independent: checks genuinely passed even though
      // publishing was refused, so this is NOT the generic
      // `retained-with-bundle` outcome the checks-side failures above use.
      expect(result.outcome).not.toBe('retained-with-bundle');
      expect(remoteRefs(f.origin, root)).toBe(refsBefore);
    });
  });
});
