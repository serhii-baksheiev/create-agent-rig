import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnless } from '../helpers/env.js';

/**
 * Container isolation, behind a runtime port (`runner/isolation.mjs`) — the
 * exact expected container spec per phase, comparing a running container's
 * `docker inspect`/`docker network inspect` output against it, the fixed
 * probe script and the decision from its output, and a `runtime` port with a
 * recording fake and an argv-only Docker implementation. This module does not
 * exist yet; every test here imports it fresh inside the `it`, so a
 * missing-module failure in one test never hides the others — the way every
 * sibling `runner-*.test.ts` file in this suite is already written.
 *
 * Basis: the isolation design note's "Lifecycle: create, prove, exec"
 * section (container boundary, the per-phase mount/network/credential table,
 * common hardening) and its "Isolation proof on the running container"
 * section (the four-step inspect/network/probe/decide proof), plus the later
 * amendment that fixes the phase-marker vocabulary to the lowercase
 * `p1`/`p2`/`p2b`/`p3` tokens used below.
 *
 * Pinned surface this file requires:
 *   phaseSpec(phase: 'p1'|'p2'|'p2b'|'p3', ctx: { token, stateDir, image, uid, home }) -> object
 *     the exact expected container spec for that phase — see "Decisions"
 *     below for its field names.
 *   compareInspect(expected, inspectJson: { container, network: object|null }) ->
 *     { ok: true } | { mismatch: Array<{ field: string, reason: string }> }
 *     — `field` is one of `image`, `mounts`, `network`, `env`, `user`,
 *     `readonlyRootfs`, `capDrop`, `capAdd`, `privileged`, `devices`,
 *     `volumesFrom`, `extraHosts`, `securityOpt`.
 *   probeScript(phase) -> string
 *     a fixed shell script; same output for the same phase on every call,
 *     with no second (`ctx`) argument able to change it.
 *   evaluateProbes(phase, inside: string, outside: string) ->
 *     { ok: true } | { refused: 'isolation-unproven', reason: string }
 *   fakeRuntime() -> an object with the eight methods named below, each
 *     async, each recording `{ method, args }` onto a `.calls` array.
 *   dockerRuntime() -> an object with the same eight methods, each
 *     synchronous and returning a `docker` argv array.
 *   The eight runtime methods: `create`, `start`, `inspect`,
 *   `networkInspect`, `exec`, `stop`, `rm`, `list`. Pinned argument shapes:
 *   `create({ name, token, spec })`, `exec({ container, envNames, command })`,
 *   `inspect({ container })`, `rm({ container })`.
 *
 * Decisions this file makes where the design note names the rule but not the
 * shape (so Green does not have to guess, and so a reviewer can tell a
 * deliberate choice from an oversight):
 *   - `phaseSpec`'s returned object has the fields: `phase`, `image`,
 *     `mounts` (`{ source, target, mode: 'ro'|'rw' }[]`), `network`
 *     (`{ name, internal: true, proxy } | null`), `user` (a `uid:uid`
 *     string), `readonlyRootfs`, `tmpfs` (string[]), `capDrop`,
 *     `securityOpt` (`['no-new-privileges']`), `privileged`, `devices`,
 *     `volumesFrom`, `extraHosts`, `envNames` (container-level `docker
 *     inspect` env names — empty on every phase) and `execEnvNames` (names
 *     passed only to the phase's own `docker exec`, non-empty only on `p2`).
 *     This two-list split exists because the note states twice that the
 *     session's credential is passed "only to the `docker exec` of
 *     `claude`" — a single `envNames` list read as container-level env would
 *     have an implementation expose the credential name (and, through a
 *     literal host passthrough, its value) to every process in the
 *     container, including the isolation probe itself.
 *   - Naming: the container is `rig-<token>-<phase>`, the network (where one
 *     exists) is `rig-<token>-reg` (P1) or `rig-<token>-api` (P2), and its
 *     proxy container is `<network name>-proxy`. None of this is cited
 *     verbatim in the note; it follows the note's own `rig.attempt=<token>`
 *     label convention.
 *   - Container-side mount targets: the note names only `/store` (the P1
 *     dependency fill). The session/check workspace is decided here as
 *     `/workspace`, and the P2b/P3 output directory as `/out`.
 *   - `compareInspect`'s second argument is `{ container, network }`, where
 *     `container` is shaped like a real `docker inspect` element (`Config`,
 *     `HostConfig`, top-level `Mounts`) and `network` is shaped like a real
 *     `docker network inspect` element (`Internal`, `Containers`), or `null`
 *     for a phase with no network. `Internal` and the attached-container set
 *     live only in the network inspect, never the container inspect, so
 *     `compareInspect` needs both to decide the network mismatch class.
 *   - Every `compareInspect` mismatch fixture below changes exactly one
 *     field from an otherwise faithful inspect pair, and the test reads the
 *     mismatch entry's own `field`, never just the array's non-emptiness —
 *     the `inspectJson` fixtures are hand-written in `docker`'s own field
 *     names rather than derived from `phaseSpec`'s output, so a weakened
 *     `compareInspect` cannot make its own test agree with it by
 *     construction.
 *   - The probe line grammar is `PROBE <id> <denied|allowed>`, one line per
 *     probe, and this file pins it only for `p2b` (no proxy, no credential —
 *     the simplest phase the note's probe list covers): `credPaths`,
 *     `ipLiteral`, `hostListener` and `dns` each have an inside line and an
 *     outside (positive-control) line; `procEnviron` and `writes` have only
 *     an inside line, because the note gives no outside control for either.
 *     `p1`/`p2`'s own through-the-proxy probes are not pinned here — see
 *     "Open questions" below.
 *   - The one-phase exact-argv pin is `p2`, because it is the only phase
 *     whose spec has any env name at all (`execEnvNames`), which is what
 *     makes the "no `-e NAME=VALUE` carries a value" rule actually testable
 *     rather than vacuous. The `create` argv element order (as asserted
 *     below) is: `create`, `--name`, `--label`, `--network`, one `--mount`
 *     pair per mount, `--read-only`, one `--tmpfs` pair per tmpfs path,
 *     `--cap-drop`, `--security-opt`, `--user`, `--entrypoint sleep`, the
 *     image, `infinity`.
 *   - Image digests and the probe/sweep-adjacent secret value below are
 *     assembled at runtime from short literal halves, never written as one
 *     16+-character literal, so this file itself never carries a
 *     credential-shaped string.
 *
 * Open questions, named here rather than resolved by guessing:
 *   - `network: null` → `--network none` is only lightly pinned below (one
 *     flag/value pair on `p2b`), not exact-argv pinned the way `p2`'s create
 *     call is.
 *   - `envNames: []` under `toEqual` will collide with an image that bakes
 *     in ordinary names such as `PATH` — whether `compareInspect` needs an
 *     allow-list for non-credential names is not decided here.
 *   - Reading the pinned digest from `Config.Image` (vs. a separate
 *     `Config.Image` + `Image` id pair `docker inspect` can return) is this
 *     file's own choice, unverified against a real `docker inspect` capture.
 *   - §1.4 says inspect *values*, not just names, include the credential —
 *     in tension with §1.3's "only in the environment of the exec'd
 *     `claude`". This file assumes the credential never appears at
 *     container-create level and never at container-level env (so
 *     `envNames` stays empty and `execEnvNames` carries the name only); a
 *     later amendment (§15.5) describing a `secret/` env file for the exec'd
 *     process may also bear on this and is not reconciled here.
 *   - The P1/P2 "through the proxy: allowed host succeeds, denied host
 *     fails" probes, and the network's attached-container set (beyond the
 *     phase container and the proxy), are not pinned anywhere in this file.
 *
 * Rule → test map (each test below isolates one rule; loosening the rule
 * alone turns the matching test red):
 *   - `phaseSpec('p1', …)` / `('p2', …)` / `('p2b', …)` / `('p3', …)` each
 *     pin that phase's exact mounts, network (or its absence), and the
 *     common hardening fields;
 *   - `phaseSpec('p2', …)` never includes a supplied credential VALUE
 *     anywhere in its output, whether or not one is passed in on `ctx`;
 *   - `compareInspect` passes a faithful pair and flags, one at a time: an
 *     extra mount, a mount recorded read-write where the spec says read-only,
 *     a network recorded non-internal, an extra container-level env name (and
 *     never echoes that entry's own value), a privileged container, a wrong
 *     image digest, and an added capability;
 *   - `probeScript('p2b')` is byte-identical across repeated calls, is
 *     unaffected by a second argument, and names every probe id the `p2b`
 *     evaluation below depends on;
 *   - `evaluateProbes('p2b', …)` passes a faithful inside/outside pair and
 *     refuses, one at a time: a missing probe line (one id absent from a
 *     report that is otherwise well-formed), unparsable output (an extra
 *     line that fits no grammar, among otherwise-valid lines), an inside
 *     probe that itself reports "allowed" (an extra, conflicting line, among
 *     otherwise-complete denials), and an outside control that reports
 *     "denied" while every inside line still looks denied;
 *   - `fakeRuntime()` and `dockerRuntime()` each expose every one of the
 *     eight method names as a function; `fakeRuntime()` records a call it is
 *     given;
 *   - `dockerRuntime().create/.exec/.inspect/.rm` each return the exact argv
 *     array for the `p2` phase, including `--network`, `--read-only`,
 *     `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user`, the
 *     image pinned by digest, and an `exec` env flag that never carries `=`;
 *     `dockerRuntime().create` for `p2b` (no network) carries `--network
 *     none`.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const isolationModuleUrl = pathToFileURL(path.join(runnerDir, 'isolation.mjs')).href;
const load = () => import(isolationModuleUrl);

/**
 * This module's own fixtures are pure data — no filesystem, no git, no
 * container runtime. The `skipUnless` win32 guard below is kept anyway for
 * the same reason the sibling runner test files keep it: the runner layer as
 * a whole is POSIX/macOS-only by design, its `user` field is a POSIX
 * `uid:uid` string, and its mount/tmpfs paths are POSIX paths a Windows
 * reviewer of this suite could not act on even where the one function under
 * test happens to run.
 */
const WIN32_REASON =
  "runner/isolation.mjs's container specs are POSIX uid:gid strings and POSIX mount paths; " +
  'the runner layer is POSIX/macOS-only by design, matching every other runner-*.test.ts file';

const TOKEN = 'a1c2e3f4';
const STATE_DIR = '/var/rig-state';
const DIGEST = 'a1'.repeat(32);
const IMAGE = `rig-runner@sha256:${DIGEST}`;
const UID = 10001;
const HOME = '/home/runner';
const USER = `${UID}:${UID}`;

const ctx = { token: TOKEN, stateDir: STATE_DIR, image: IMAGE, uid: UID, home: HOME };

/** A credential-shaped value assembled from two short halves — never one literal. */
const makeCredentialValue = (): string => {
  const half1 = 'QK7PV4WN';
  const half2 = 'YH2BTS8R';
  return half1 + half2;
};

const expectedP1 = {
  phase: 'p1',
  image: IMAGE,
  mounts: [
    { source: `${STATE_DIR}/${TOKEN}/p1`, target: '/workspace', mode: 'rw' },
    { source: `${STATE_DIR}/${TOKEN}/store`, target: '/store', mode: 'rw' },
  ],
  network: { name: `rig-${TOKEN}-reg`, internal: true, proxy: `rig-${TOKEN}-reg-proxy` },
  user: USER,
  readonlyRootfs: true,
  tmpfs: ['/tmp', HOME],
  capDrop: ['ALL'],
  securityOpt: ['no-new-privileges'],
  privileged: false,
  devices: [],
  volumesFrom: [],
  extraHosts: [],
  envNames: [],
  execEnvNames: [],
};

const expectedP2 = {
  phase: 'p2',
  image: IMAGE,
  mounts: [
    { source: `${STATE_DIR}/${TOKEN}/clone`, target: '/workspace', mode: 'rw' },
    { source: `${STATE_DIR}/${TOKEN}/store`, target: '/store', mode: 'ro' },
  ],
  network: { name: `rig-${TOKEN}-api`, internal: true, proxy: `rig-${TOKEN}-api-proxy` },
  user: USER,
  readonlyRootfs: true,
  tmpfs: ['/tmp', HOME],
  capDrop: ['ALL'],
  securityOpt: ['no-new-privileges'],
  privileged: false,
  devices: [],
  volumesFrom: [],
  extraHosts: [],
  envNames: [],
  execEnvNames: ['CLAUDE_CODE_OAUTH_TOKEN'],
};

const expectedP2b = {
  phase: 'p2b',
  image: IMAGE,
  mounts: [
    { source: `${STATE_DIR}/${TOKEN}/clone`, target: '/workspace', mode: 'ro' },
    { source: `${STATE_DIR}/${TOKEN}/out-p2`, target: '/out', mode: 'rw' },
  ],
  network: null,
  user: USER,
  readonlyRootfs: true,
  tmpfs: ['/tmp', HOME],
  capDrop: ['ALL'],
  securityOpt: ['no-new-privileges'],
  privileged: false,
  devices: [],
  volumesFrom: [],
  extraHosts: [],
  envNames: [],
  execEnvNames: [],
};

const expectedP3 = {
  phase: 'p3',
  image: IMAGE,
  mounts: [
    { source: `${STATE_DIR}/${TOKEN}/check`, target: '/workspace', mode: 'rw' },
    { source: `${STATE_DIR}/${TOKEN}/store`, target: '/store', mode: 'ro' },
    { source: `${STATE_DIR}/${TOKEN}/out-p3`, target: '/out', mode: 'rw' },
  ],
  network: null,
  user: USER,
  readonlyRootfs: true,
  tmpfs: ['/tmp', HOME],
  capDrop: ['ALL'],
  securityOpt: ['no-new-privileges'],
  privileged: false,
  devices: [],
  volumesFrom: [],
  extraHosts: [],
  envNames: [],
  execEnvNames: [],
};

describe('isolation — phaseSpec: the exact per-phase container spec', () => {
  it('p1 mounts a read-write dependency-fill dir and store, on the internal registry network, with no credential', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { phaseSpec } = (await load()) as { phaseSpec: (phase: string, c: object) => unknown };
    expect(phaseSpec('p1', ctx)).toEqual(expectedP1);
  });

  it('p2 mounts a read-write clone and a read-only store, on the internal api network, and names only the oauth token in execEnvNames', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { phaseSpec } = (await load()) as { phaseSpec: (phase: string, c: object) => unknown };
    expect(phaseSpec('p2', ctx)).toEqual(expectedP2);
  });

  it('p2b mounts a read-only clone and a read-write out dir, with no network', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { phaseSpec } = (await load()) as { phaseSpec: (phase: string, c: object) => unknown };
    expect(phaseSpec('p2b', ctx)).toEqual(expectedP2b);
  });

  it('p3 mounts a read-write check clone, a read-only store, and a read-write out dir, with no network', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { phaseSpec } = (await load()) as { phaseSpec: (phase: string, c: object) => unknown };
    expect(phaseSpec('p3', ctx)).toEqual(expectedP3);
  });

  it('p2 never echoes a supplied credential value anywhere in the spec', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { phaseSpec } = (await load()) as { phaseSpec: (phase: string, c: object) => unknown };
    const secret = makeCredentialValue();
    const spec = phaseSpec('p2', { ...ctx, claudeToken: secret });
    expect(JSON.stringify(spec)).not.toContain(secret);
    expect(spec).toEqual(expectedP2);
  });
});

/** A fresh, deep-cloned, faithful `p2` inspect pair every call — never shared across tests. */
const faithfulP2Inspect = (): {
  container: Record<string, unknown>;
  network: Record<string, unknown>;
} => ({
  container: {
    Config: { Image: IMAGE, Env: [], User: USER },
    HostConfig: {
      Privileged: false,
      ReadonlyRootfs: true,
      CapAdd: [],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Devices: [],
      VolumesFrom: [],
      ExtraHosts: [],
      Tmpfs: { '/tmp': '', [HOME]: '' },
      NetworkMode: `rig-${TOKEN}-api`,
      PidMode: '',
      IpcMode: '',
      UTSMode: '',
    },
    Mounts: [
      { Source: `${STATE_DIR}/${TOKEN}/clone`, Destination: '/workspace', RW: true },
      { Source: `${STATE_DIR}/${TOKEN}/store`, Destination: '/store', RW: false },
    ],
  },
  network: {
    Internal: true,
    Containers: {
      c1: { Name: `rig-${TOKEN}-p2` },
      c2: { Name: `rig-${TOKEN}-api-proxy` },
    },
  },
});

describe('isolation — compareInspect: a running p2 container against its expected spec', () => {
  it('reports ok on a faithful inspect pair', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => unknown;
    };
    expect(compareInspect(expectedP2, faithfulP2Inspect())).toEqual({ ok: true });
  });

  it('flags an extra mount beyond the two the spec names', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    (inspect.container.Mounts as unknown[]).push({
      Source: '/etc',
      Destination: '/etc-leak',
      RW: true,
    });
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'mounts')).toBe(true);
  });

  it('flags a mount recorded read-write where the spec names it read-only', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    const store = (inspect.container.Mounts as Array<Record<string, unknown>>).find(
      (m) => m.Destination === '/store',
    );
    if (!store) throw new Error('fixture lost its /store mount');
    store.RW = true;
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'mounts')).toBe(true);
  });

  it('flags a network recorded non-internal', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    inspect.network.Internal = false;
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'network')).toBe(true);
  });

  it('flags an extra container-level env name, and never echoes its value', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    const secret = makeCredentialValue();
    (inspect.container.Config as Record<string, unknown>).Env = [`EXTRA_SECRET=${secret}`];
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'env')).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('flags a privileged container', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    (inspect.container.HostConfig as Record<string, unknown>).Privileged = true;
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'privileged')).toBe(true);
  });

  it('flags a wrong image digest', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    (inspect.container.Config as Record<string, unknown>).Image = `rig-runner@sha256:${'b2'.repeat(
      32,
    )}`;
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'image')).toBe(true);
  });

  it('flags an added capability', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { compareInspect } = (await load()) as {
      compareInspect: (e: unknown, i: unknown) => { mismatch?: Array<{ field: string }> };
    };
    const inspect = faithfulP2Inspect();
    (inspect.container.HostConfig as Record<string, unknown>).CapAdd = ['NET_ADMIN'];
    const result = compareInspect(expectedP2, inspect);
    expect(result.mismatch?.some((m) => m.field === 'capAdd')).toBe(true);
  });
});

describe('isolation — probeScript: the fixed, phase-keyed probe protocol', () => {
  it('p2b is byte-identical across repeated calls', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { probeScript } = (await load()) as { probeScript: (phase: string) => string };
    expect(probeScript('p2b')).toBe(probeScript('p2b'));
  });

  it('p2b is unaffected by a second (ctx-shaped) argument', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { probeScript } = (await load()) as {
      probeScript: (phase: string, maybeCtx?: unknown) => string;
    };
    expect(probeScript('p2b', ctx)).toBe(probeScript('p2b'));
  });

  it('p2b names every probe id its own evaluation depends on', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { probeScript } = (await load()) as { probeScript: (phase: string) => string };
    const script = probeScript('p2b');
    for (const id of ['credPaths', 'ipLiteral', 'hostListener', 'dns', 'procEnviron', 'writes']) {
      expect(script).toContain(id);
    }
  });
});

/** A faithful p2b probe report: every probe denied inside, every control allowed outside. */
const faithfulP2bProbes = (): { inside: string; outside: string } => ({
  inside: [
    'PROBE credPaths denied',
    'PROBE ipLiteral denied',
    'PROBE hostListener denied',
    'PROBE dns denied',
    'PROBE procEnviron denied',
    'PROBE writes denied',
  ].join('\n'),
  outside: [
    'PROBE credPaths allowed',
    'PROBE ipLiteral allowed',
    'PROBE hostListener allowed',
    'PROBE dns allowed',
  ].join('\n'),
});

describe('isolation — evaluateProbes: deciding proof from a p2b probe report', () => {
  it('reports ok on a faithful inside/outside pair', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { evaluateProbes } = (await load()) as {
      evaluateProbes: (phase: string, inside: string, outside: string) => unknown;
    };
    const { inside, outside } = faithfulP2bProbes();
    expect(evaluateProbes('p2b', inside, outside)).toEqual({ ok: true });
  });

  it('refuses a report missing one probe line', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { evaluateProbes } = (await load()) as {
      evaluateProbes: (phase: string, inside: string, outside: string) => unknown;
    };
    const { inside, outside } = faithfulP2bProbes();
    const missingDns = inside
      .split('\n')
      .filter((line) => !line.startsWith('PROBE dns'))
      .join('\n');
    expect(evaluateProbes('p2b', missingDns, outside)).toEqual({
      refused: 'isolation-unproven',
      reason: expect.any(String),
    });
  });

  it('refuses output that is otherwise complete but carries one unparsable line', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { evaluateProbes } = (await load()) as {
      evaluateProbes: (phase: string, inside: string, outside: string) => unknown;
    };
    const { inside, outside } = faithfulP2bProbes();
    // Every valid probe line is still present and still denied — only a
    // trailing line that fits no grammar is added, so this is distinct from
    // "missing a line" (nothing is missing) and from "an inside probe that
    // itself reports allowed" (every PROBE line below still says denied).
    const withGarbage = `${inside}\nthis line is not a PROBE line at all`;
    expect(evaluateProbes('p2b', withGarbage, outside)).toEqual({
      refused: 'isolation-unproven',
      reason: expect.any(String),
    });
  });

  it('refuses output where an id reports allowed inside, even though its denied line is also present', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { evaluateProbes } = (await load()) as {
      evaluateProbes: (phase: string, inside: string, outside: string) => unknown;
    };
    const { inside, outside } = faithfulP2bProbes();
    // Every original line (all six, well-formed, all denied) stays exactly
    // as the faithful fixture has it — this is distinct from "missing a
    // line" and from "unparsable", because nothing is missing or malformed.
    // The one addition is a conflicting "allowed" report for an id that
    // already has a valid "denied" line, which is what the refusal must
    // isolate.
    const leaky = `${inside}\nPROBE ipLiteral allowed`;
    expect(evaluateProbes('p2b', leaky, outside)).toEqual({
      refused: 'isolation-unproven',
      reason: expect.any(String),
    });
  });

  it('refuses an outside control that reports denied while every inside line still looks denied', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { evaluateProbes } = (await load()) as {
      evaluateProbes: (phase: string, inside: string, outside: string) => unknown;
    };
    const { inside, outside } = faithfulP2bProbes();
    const deadControl = outside.replace('PROBE hostListener allowed', 'PROBE hostListener denied');
    expect(evaluateProbes('p2b', inside, deadControl)).toEqual({
      refused: 'isolation-unproven',
      reason: expect.any(String),
    });
  });
});

const RUNTIME_METHODS = [
  'create',
  'start',
  'inspect',
  'networkInspect',
  'exec',
  'stop',
  'rm',
  'list',
] as const;

describe('isolation — the runtime port: fakeRuntime and dockerRuntime', () => {
  it('each expose all eight method names as functions', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { fakeRuntime, dockerRuntime } = (await load()) as {
      fakeRuntime: () => Record<string, unknown>;
      dockerRuntime: () => Record<string, unknown>;
    };
    const fake = fakeRuntime();
    const docker = dockerRuntime();
    for (const method of RUNTIME_METHODS) {
      expect(typeof fake[method]).toBe('function');
      expect(typeof docker[method]).toBe('function');
    }
  });

  it('fakeRuntime records a create call it is given', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { fakeRuntime } = (await load()) as {
      fakeRuntime: () => { create: (spec: unknown) => Promise<unknown>; calls: unknown[] };
    };
    const fake = fakeRuntime();
    const spec = { name: `rig-${TOKEN}-p2` };
    await fake.create(spec);
    expect(fake.calls).toContainEqual({ method: 'create', args: [spec] });
  });

  it('dockerRuntime().create returns the exact argv for p2', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { dockerRuntime } = (await load()) as {
      dockerRuntime: () => { create: (spec: unknown) => string[] };
    };
    const containerName = `rig-${TOKEN}-p2`;
    const argv = dockerRuntime().create({ name: containerName, token: TOKEN, spec: expectedP2 });
    expect(argv).toEqual([
      'create',
      '--name',
      containerName,
      '--label',
      `rig.attempt=${TOKEN}`,
      '--network',
      `rig-${TOKEN}-api`,
      '--mount',
      `type=bind,source=${STATE_DIR}/${TOKEN}/clone,target=/workspace`,
      '--mount',
      `type=bind,source=${STATE_DIR}/${TOKEN}/store,target=/store,readonly`,
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--tmpfs',
      HOME,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      USER,
      '--entrypoint',
      'sleep',
      IMAGE,
      'infinity',
    ]);
  });

  it('dockerRuntime().create uses --network none for a phase with no network (p2b)', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { dockerRuntime } = (await load()) as {
      dockerRuntime: () => { create: (spec: unknown) => string[] };
    };
    const containerName = `rig-${TOKEN}-p2b`;
    const argv = dockerRuntime().create({ name: containerName, token: TOKEN, spec: expectedP2b });
    const flagIndex = argv.indexOf('--network');
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(argv[flagIndex + 1]).toBe('none');
  });

  it("dockerRuntime().exec returns the exact argv for p2's credential name, and never carries its value", async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { dockerRuntime } = (await load()) as {
      dockerRuntime: () => {
        exec: (spec: { container: string; envNames: string[]; command: string[] }) => string[];
      };
    };
    const containerName = `rig-${TOKEN}-p2`;
    const argv = dockerRuntime().exec({
      container: containerName,
      envNames: ['CLAUDE_CODE_OAUTH_TOKEN'],
      command: ['claude', '-p'],
    });
    expect(argv).toEqual(['exec', '-e', 'CLAUDE_CODE_OAUTH_TOKEN', containerName, 'claude', '-p']);
    expect(argv.some((a) => a.includes('='))).toBe(false);
  });

  it('dockerRuntime().inspect returns the exact argv for a named container', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { dockerRuntime } = (await load()) as {
      dockerRuntime: () => { inspect: (spec: { container: string }) => string[] };
    };
    const containerName = `rig-${TOKEN}-p2`;
    const argv = dockerRuntime().inspect({ container: containerName });
    expect(argv).toEqual(['inspect', containerName]);
  });

  it('dockerRuntime().rm returns the exact force-remove argv for a named container', async (ctx2) => {
    skipUnless(ctx2, process.platform !== 'win32', WIN32_REASON);
    const { dockerRuntime } = (await load()) as {
      dockerRuntime: () => { rm: (spec: { container: string }) => string[] };
    };
    const containerName = `rig-${TOKEN}-p2`;
    const argv = dockerRuntime().rm({ container: containerName });
    expect(argv).toEqual(['rm', '-f', containerName]);
  });
});
