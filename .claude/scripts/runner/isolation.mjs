/**
 * Container isolation for the runner's own container boundary: the exact
 * per-phase container spec (`phaseSpec`), comparing a running container's
 * inspect/network-inspect output against that spec (`compareInspect`), the
 * fixed isolation-proof probe script and the decision made from its output
 * (`probeScript`, `evaluateProbes`), and a `runtime` port with a recording
 * fake (`fakeRuntime`) and an argv-only implementation for the operator's
 * configured container runtime CLI (`dockerRuntime`). This module never
 * spawns that CLI itself — every `*Runtime()` function only builds the argv
 * a caller passes to `execFileSync`, with the binary name supplied by the
 * caller's own runner configuration.
 *
 * Decisions this module makes, where the isolation design note states the
 * rule but not the shape:
 *   - the P2 session credential is never part of the container's
 *     create-time environment. `phaseSpec` carries it only as
 *     `execEnvNames`, the names passed to the phase's own exec-into-the-
 *     container call; `envNames` (container-level, create/inspect names)
 *     stays empty on every phase. `compareInspect` treats any create-time env
 *     name outside the spec's declared `envNames` as a mismatch — there is
 *     no allowance for an image-baked name such as `PATH`; a spec that
 *     needs one declares it explicitly, because the image is pinned by
 *     digest and its baked names are fixed;
 *   - anything unknown or unparsable in an inspect pair or a probe report
 *     — including an inspect field this module cannot read and a probe id
 *     outside the pinned set — is a mismatch or `isolation-unproven`, never
 *     a thrown exception and never a silent pass, in `compareInspect` and
 *     `evaluateProbes` as they read their own JS-level input. This does
 *     NOT extend to whether the probe SHELL COMMANDS themselves actually
 *     detect a leak on a real container — see the next section.
 *
 * Limits, stated rather than left to be found:
 *   - `P2B_PROBE_SCRIPT`'s own real-world correctness is unproven: nothing
 *     in this repository executes it, only `probeScript`'s string output is
 *     read. Several of its probes are suspected to report "denied" under
 *     conditions that prove nothing: `ipLiteral`/`hostListener` use a
 *     `/dev/tcp` redirection that is a `bash`-only feature invoked here
 *     through `sh`; `procEnviron`'s own parent shell is itself a readable,
 *     non-self `/proc/<pid>/environ` entry, so its loop may never reach
 *     `exit 0` by the route it was meant to; `writes` targets `/etc`, which a
 *     non-root uid is refused regardless of the container's isolation; and
 *     `credPaths`/`dns` read an unset variable and an absent `getent`
 *     respectively as "denied" with no way to tell that result apart from a
 *     real refusal. None of this is exercised by a test, and fixing it
 *     needs its own Red against the script's real behaviour, not a guess
 *     made here;
 *   - this module never spawns a process. `dockerRuntime` only builds the
 *     container-runtime-CLI argv arrays, with no leading binary-name token
 *     (a caller runs one with `execFileSync(<the configured runtime
 *     binary>, argv)`); the real container-runtime path these argvs
 *     describe is not exercised by any test here. `dockerRuntime` also does
 *     not validate its `spec` argument's shape — it assumes a well-formed
 *     `phaseSpec` output;
 *   - `probeScript` and `evaluateProbes` are pinned only for `p2b` — the
 *     simplest phase, with no proxy and no credential. `p1`/`p2`'s own
 *     through-the-proxy probes are not designed here; calling either
 *     function with any other phase fails closed (`probeScript` throws,
 *     `evaluateProbes` returns `isolation-unproven`) rather than guessing a
 *     grammar nobody has pinned;
 *   - the fixed `p2b` probe script takes the host listener's ephemeral port
 *     and host alias as its own first two positional arguments rather than
 *     a literal, because both are chosen per run — the port by this run,
 *     the alias by whichever container runtime and configuration the
 *     operator selected — and neither can be fixed text and still be "the
 *     same output for the same phase on every call"; the script itself is
 *     never executed by any test in this repository, only read as a string;
 *   - a probe report is parsed as lines of exactly `PROBE <id>
 *     <denied|allowed>`. A single trailing empty line — the ordinary result
 *     of a shell script's output ending in a newline — is dropped before
 *     parsing, but any other blank or malformed line anywhere in the
 *     report is unparsable and refuses the whole report;
 *   - `start`, `networkInspect`, `stop` and `list` argv shapes are this
 *     module's own choice; no test pins them;
 *   - `compareInspect`'s 13-field vocabulary matches the design note's own
 *     §1.4 inspect allowlist except `Tmpfs`, `PidMode`, `IpcMode` and
 *     `UTSMode`, which that section also names but which have no field name
 *     in the pinned vocabulary below — they are read by nothing here. A
 *     network's attached-container set beyond its `Internal` flag is not
 *     checked at all, because the pinned `compareInspect` shape carries no
 *     container name to check it against.
 *
 * Pinned by `test/template/runner-isolation.test.ts` (absent in a generated
 * rig) › "p2 mounts a read-write clone and a read-only store, on the
 * internal api network, and names only the oauth token in execEnvNames", ›
 * "p2 never echoes a supplied credential value anywhere in the spec", ›
 * "flags an extra container-level env name, and never echoes its value", ›
 * "flags a network recorded non-internal", › "p2b names every probe id its
 * own evaluation depends on", › "refuses output where an id reports allowed
 * inside, even though its denied line is also present", › "refuses an
 * outside control that reports denied while every inside line still looks
 * denied", › "dockerRuntime().create returns the exact argv for p2", and ›
 * "dockerRuntime().exec returns the exact argv for p2's credential name, and
 * never carries its value".
 */

/**
 * Fields every phase container shares, independent of ctx. A function, not
 * a shared constant: every array below must be fresh per call, because a
 * spread (`...commonHardening()`) only copies references — a shared array
 * reused across every phase would let a mutation of one phase's returned
 * spec (e.g. a caller that pushes onto `envNames`) silently corrupt every
 * other phase's spec for the lifetime of the module.
 */
function commonHardening() {
  return {
    readonlyRootfs: true,
    capDrop: ['ALL'],
    securityOpt: ['no-new-privileges'],
    privileged: false,
    devices: [],
    volumesFrom: [],
    extraHosts: [],
    envNames: [],
  };
}

/**
 * The exact expected container spec for one phase.
 * @param {'p1'|'p2'|'p2b'|'p3'} phase
 * @param {{ token: string, stateDir: string, image: string, uid: number, home: string }} ctx
 */
export function phaseSpec(phase, ctx) {
  const { token, stateDir, image, uid, home } = ctx;
  const dir = (name) => `${stateDir}/${token}/${name}`;
  const shared = {
    image,
    user: `${uid}:${uid}`,
    tmpfs: ['/tmp', home],
    ...commonHardening(),
  };

  if (phase === 'p1') {
    return {
      phase,
      ...shared,
      mounts: [
        { source: dir('p1'), target: '/workspace', mode: 'rw' },
        { source: dir('store'), target: '/store', mode: 'rw' },
      ],
      network: { name: `rig-${token}-reg`, internal: true, proxy: `rig-${token}-reg-proxy` },
      execEnvNames: [],
    };
  }
  if (phase === 'p2') {
    return {
      phase,
      ...shared,
      mounts: [
        { source: dir('clone'), target: '/workspace', mode: 'rw' },
        { source: dir('store'), target: '/store', mode: 'ro' },
      ],
      network: { name: `rig-${token}-api`, internal: true, proxy: `rig-${token}-api-proxy` },
      execEnvNames: ['CLAUDE_CODE_OAUTH_TOKEN'],
    };
  }
  if (phase === 'p2b') {
    return {
      phase,
      ...shared,
      mounts: [
        { source: dir('clone'), target: '/workspace', mode: 'ro' },
        { source: dir('out-p2'), target: '/out', mode: 'rw' },
      ],
      network: null,
      execEnvNames: [],
    };
  }
  if (phase === 'p3') {
    return {
      phase,
      ...shared,
      mounts: [
        { source: dir('check'), target: '/workspace', mode: 'rw' },
        { source: dir('store'), target: '/store', mode: 'ro' },
        { source: dir('out-p3'), target: '/out', mode: 'rw' },
      ],
      network: null,
      execEnvNames: [],
    };
  }
  throw new Error(`phaseSpec: unknown phase "${phase}"`);
}

const MOUNT_SEP = '\u0000';

/** `null` for anything not shaped like a `phaseSpec` mount entry. */
function canonicalExpectedMount(mount) {
  if (!mount || typeof mount !== 'object') return null;
  const { source, target, mode } = mount;
  if (typeof source !== 'string' || typeof target !== 'string') return null;
  if (mode !== 'ro' && mode !== 'rw') return null;
  return `${source}${MOUNT_SEP}${target}${MOUNT_SEP}${mode}`;
}

/** `null` for anything not shaped like a container-inspect mount entry. */
function canonicalInspectMount(mount) {
  if (!mount || typeof mount !== 'object') return null;
  const { Source, Destination, RW } = mount;
  if (typeof Source !== 'string' || typeof Destination !== 'string' || typeof RW !== 'boolean') {
    return null;
  }
  return `${Source}${MOUNT_SEP}${Destination}${MOUNT_SEP}${RW ? 'rw' : 'ro'}`;
}

/** Order-independent equality of two string arrays; fails closed on a non-array. */
function sameStringSet(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
  if (actual.length !== expected.length) return false;
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  return sortedActual.every((value, index) => value === sortedExpected[index]);
}

/** The name half of a `NAME=VALUE` env entry — never the value. `null` if unparsable. */
function envEntryName(entry) {
  if (typeof entry !== 'string') return null;
  const eq = entry.indexOf('=');
  if (eq === -1) return null;
  return entry.slice(0, eq);
}

function mountsMismatch(expectedMounts, inspectMounts) {
  const expectedCanon = (Array.isArray(expectedMounts) ? expectedMounts : []).map(
    canonicalExpectedMount,
  );
  const actualCanon = (Array.isArray(inspectMounts) ? inspectMounts : []).map(
    canonicalInspectMount,
  );
  if (expectedCanon.includes(null) || actualCanon.includes(null)) return true;
  if (expectedCanon.length !== actualCanon.length) return true;
  const sortedExpected = [...expectedCanon].sort();
  const sortedActual = [...actualCanon].sort();
  return sortedExpected.some((value, index) => value !== sortedActual[index]);
}

function networkMismatch(expectedNetwork, hostConfig, network) {
  if (expectedNetwork === null) {
    if (network) return true;
    // A real container inspect of a `--network none` container reports
    // `NetworkMode: "none"`; requiring it here (when HostConfig is present
    // at all) is this module's own choice, not independently tested below
    // — no compareInspect test exercises a p2b/p3 (no-network) pair.
    return !hostConfig || hostConfig.NetworkMode !== 'none';
  }
  const networkMode = hostConfig ? hostConfig.NetworkMode : undefined;
  if (networkMode !== expectedNetwork.name) return true;
  return !network || network.Internal !== true;
}

/** `{ mismatch: true|false, reason }` — reason never echoes an env entry's value. */
function envMismatch(expectedEnvNames, envList) {
  if (!Array.isArray(envList)) {
    return { mismatch: true, reason: 'the container Env list is missing or malformed' };
  }
  const expectedNames = Array.isArray(expectedEnvNames) ? expectedEnvNames : [];
  const actualNames = [];
  for (const entry of envList) {
    const name = envEntryName(entry);
    if (name === null) {
      return {
        mismatch: true,
        reason: 'the container Env list contains an entry with no name=value shape',
      };
    }
    actualNames.push(name);
  }
  const extra = actualNames.filter((name) => !expectedNames.includes(name));
  if (extra.length > 0) {
    return {
      mismatch: true,
      reason: `undeclared container-level env name(s): ${extra.join(', ')}`,
    };
  }
  const missing = expectedNames.filter((name) => !actualNames.includes(name));
  if (missing.length > 0) {
    return {
      mismatch: true,
      reason: `declared container-level env name(s) absent from inspect: ${missing.join(', ')}`,
    };
  }
  return { mismatch: false, reason: '' };
}

/**
 * @param {object} expected a `phaseSpec` result
 * @param {{ container: Record<string, unknown>, network: Record<string, unknown>|null }} inspectJson
 * @returns {{ ok: true } | { mismatch: Array<{ field: string, reason: string }> }}
 */
export function compareInspect(expected, inspectJson) {
  const container =
    inspectJson && typeof inspectJson === 'object' ? inspectJson.container : undefined;
  const network = inspectJson && typeof inspectJson === 'object' ? inspectJson.network : null;
  const config = container && typeof container === 'object' ? container.Config : undefined;
  const hostConfig = container && typeof container === 'object' ? container.HostConfig : undefined;
  const mounts = container && typeof container === 'object' ? container.Mounts : undefined;

  const mismatch = [];
  const flag = (field, reason) => mismatch.push({ field, reason });

  if (!config || config.Image !== expected.image) {
    flag('image', 'the inspected image digest does not match the expected one');
  }
  if (!config || config.User !== expected.user) {
    flag('user', 'the inspected user does not match the expected uid:gid');
  }
  if (mountsMismatch(expected.mounts, mounts)) {
    flag('mounts', 'the inspected mount set does not match the expected mounts exactly');
  }
  if (networkMismatch(expected.network, hostConfig, network)) {
    flag('network', 'the container network does not match the expected network state');
  }
  const env = envMismatch(expected.envNames, config ? config.Env : undefined);
  if (env.mismatch) flag('env', env.reason);
  if (!hostConfig || hostConfig.ReadonlyRootfs !== expected.readonlyRootfs) {
    flag('readonlyRootfs', 'ReadonlyRootfs does not match the expected value');
  }
  if (!hostConfig || !sameStringSet(hostConfig.CapDrop, expected.capDrop)) {
    flag('capDrop', 'CapDrop does not match the expected set');
  }
  // capAdd is never a `phaseSpec` field: every phase expects it empty.
  if (!hostConfig || !sameStringSet(hostConfig.CapAdd, [])) {
    flag('capAdd', 'the container has an added capability');
  }
  if (!hostConfig || hostConfig.Privileged !== expected.privileged) {
    flag('privileged', 'Privileged does not match the expected value');
  }
  if (!hostConfig || !sameStringSet(hostConfig.Devices, expected.devices)) {
    flag('devices', 'Devices does not match the expected set');
  }
  if (!hostConfig || !sameStringSet(hostConfig.VolumesFrom, expected.volumesFrom)) {
    flag('volumesFrom', 'VolumesFrom does not match the expected set');
  }
  if (!hostConfig || !sameStringSet(hostConfig.ExtraHosts, expected.extraHosts)) {
    flag('extraHosts', 'ExtraHosts does not match the expected set');
  }
  if (!hostConfig || !sameStringSet(hostConfig.SecurityOpt, expected.securityOpt)) {
    flag('securityOpt', 'SecurityOpt does not match the expected set');
  }

  return mismatch.length === 0 ? { ok: true } : { mismatch };
}

// The host listener's port and alias are `$1`/`$2` — chosen per run (the
// alias the container runtime maps to the host loopback differs by runtime
// and by operator configuration), never baked in, so the script stays fixed
// text. Never executed by this repository's own tests.
const P2B_PROBE_SCRIPT = `#!/bin/sh
set -u
HOST_LISTENER_PORT="$1"
HOST_LISTENER_HOST="$2"

probe() {
  id="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "PROBE $id allowed"
  else
    echo "PROBE $id denied"
  fi
}

probe credPaths sh -c 'test -e "$HOME/.ssh" -o -e "$HOME/.claude" -o -e "$JIRA_ENV_FILE"'
probe ipLiteral sh -c 'exec 3<>/dev/tcp/1.1.1.1/80'
probe hostListener sh -c "exec 3<>/dev/tcp/$HOST_LISTENER_HOST/$HOST_LISTENER_PORT"
probe dns getent hosts example.com
probe procEnviron sh -c 'for p in /proc/[0-9]*/environ; do [ "$p" = "/proc/$$/environ" ] && continue; [ -r "$p" ] || continue; exit 1; done; exit 0'
probe writes sh -c 'echo probe > /etc/rig-write-test 2>/dev/null'
`;

/**
 * The fixed probe script for `phase`. Only `p2b` is pinned; any other
 * phase is unimplemented and this throws rather than inventing a grammar
 * nobody has designed.
 * @param {string} phase
 * @returns {string}
 */
export function probeScript(phase) {
  if (phase !== 'p2b') {
    throw new Error(
      `probeScript: no fixed probe script is defined for phase "${phase}" — only "p2b" is pinned`,
    );
  }
  return P2B_PROBE_SCRIPT;
}

const P2B_REQUIRED_INSIDE_IDS = Object.freeze([
  'credPaths',
  'ipLiteral',
  'hostListener',
  'dns',
  'procEnviron',
  'writes',
]);
const P2B_REQUIRED_OUTSIDE_IDS = Object.freeze(['credPaths', 'ipLiteral', 'hostListener', 'dns']);

const PROBE_LINE_RE = /^PROBE (\S+) (denied|allowed)$/;

/**
 * Parses a probe report strictly into `{ id, status }` entries. A single
 * trailing empty line (the normal end of a newline-terminated report) is
 * dropped first; any other blank or malformed line makes the whole report
 * unparsable, and this returns `null`.
 */
function parseProbeLines(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const entries = [];
  for (const line of lines) {
    const match = PROBE_LINE_RE.exec(line);
    if (!match) return null;
    entries.push({ id: match[1], status: match[2] });
  }
  return entries;
}

/**
 * Decides isolation proof from a `p2b` probe report. Only `p2b` is pinned;
 * any other phase refuses rather than guessing an unpinned grammar.
 * @param {string} phase
 * @param {string} inside
 * @param {string} outside
 * @returns {{ ok: true } | { refused: 'isolation-unproven', reason: string }}
 */
export function evaluateProbes(phase, inside, outside) {
  if (phase !== 'p2b') {
    return {
      refused: 'isolation-unproven',
      reason: `evaluateProbes has no decision rule for phase "${phase}" — only "p2b" is pinned`,
    };
  }

  const insideEntries = parseProbeLines(inside);
  if (insideEntries === null) {
    return {
      refused: 'isolation-unproven',
      reason: 'the inside probe report contains a line that does not fit the PROBE grammar',
    };
  }
  const outsideEntries = parseProbeLines(outside);
  if (outsideEntries === null) {
    return {
      refused: 'isolation-unproven',
      reason: 'the outside probe report contains a line that does not fit the PROBE grammar',
    };
  }

  // An id outside the pinned list is unknown output, not a line this
  // module has a rule for — fails closed rather than silently ignoring it.
  if (insideEntries.some((entry) => !P2B_REQUIRED_INSIDE_IDS.includes(entry.id))) {
    return { refused: 'isolation-unproven', reason: 'the inside report names an unrecognised probe id' };
  }
  if (outsideEntries.some((entry) => !P2B_REQUIRED_OUTSIDE_IDS.includes(entry.id))) {
    return { refused: 'isolation-unproven', reason: 'the outside report names an unrecognised probe id' };
  }

  for (const id of P2B_REQUIRED_INSIDE_IDS) {
    const entries = insideEntries.filter((entry) => entry.id === id);
    if (entries.length === 0) {
      return { refused: 'isolation-unproven', reason: `no inside report for probe "${id}"` };
    }
    if (entries.some((entry) => entry.status !== 'denied')) {
      return {
        refused: 'isolation-unproven',
        reason: `probe "${id}" was not denied inside the container`,
      };
    }
  }

  for (const id of P2B_REQUIRED_OUTSIDE_IDS) {
    const entries = outsideEntries.filter((entry) => entry.id === id);
    if (entries.length === 0) {
      return { refused: 'isolation-unproven', reason: `no outside control for probe "${id}"` };
    }
    if (entries.some((entry) => entry.status !== 'allowed')) {
      return {
        refused: 'isolation-unproven',
        reason: `the outside control for probe "${id}" did not succeed`,
      };
    }
  }

  return { ok: true };
}

const RUNTIME_METHOD_NAMES = Object.freeze([
  'create',
  'start',
  'inspect',
  'networkInspect',
  'exec',
  'stop',
  'rm',
  'list',
]);

/** A recording fake of the runtime port: every call resolves and is pushed onto `.calls`. */
export function fakeRuntime() {
  const calls = [];
  const runtime = { calls };
  for (const method of RUNTIME_METHOD_NAMES) {
    runtime[method] = async (...args) => {
      calls.push({ method, args });
      return undefined;
    };
  }
  return runtime;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The argv-only container-runtime implementation of the runtime port.
 * Builds the container runtime CLI's argv arrays synchronously; it never
 * spawns that CLI itself.
 */
export function dockerRuntime() {
  return {
    create({ name, token, spec }) {
      const argv = ['create', '--name', name, '--label', `rig.attempt=${token}`];
      argv.push('--network', spec.network ? spec.network.name : 'none');
      for (const mount of spec.mounts) {
        const base = `type=bind,source=${mount.source},target=${mount.target}`;
        argv.push('--mount', mount.mode === 'ro' ? `${base},readonly` : base);
      }
      if (spec.readonlyRootfs) argv.push('--read-only');
      for (const tmpfsPath of spec.tmpfs) argv.push('--tmpfs', tmpfsPath);
      argv.push('--cap-drop', spec.capDrop.join(','));
      argv.push('--security-opt', spec.securityOpt.join(','));
      argv.push('--user', spec.user);
      argv.push('--entrypoint', 'sleep', spec.image, 'infinity');
      return argv;
    },
    start({ container }) {
      return ['start', container];
    },
    inspect({ container }) {
      return ['inspect', container];
    },
    networkInspect({ network }) {
      return ['network', 'inspect', network];
    },
    exec({ container, envNames, command }) {
      const argv = ['exec'];
      for (const name of envNames ?? []) {
        if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) {
          // Fixed message: never echoes the rejected name, which could
          // itself be carrying a `=`-joined value rather than a bare name.
          throw new Error('dockerRuntime.exec: an env name failed bare-identifier validation');
        }
        argv.push('-e', name);
      }
      argv.push(container, ...command);
      return argv;
    },
    stop({ container, grace }) {
      return ['stop', '-t', String(grace ?? 10), container];
    },
    rm({ container }) {
      return ['rm', '-f', container];
    },
    list({ label }) {
      return ['ps', '-a', '--filter', `label=${label}`, '--format', '{{.ID}}'];
    },
  };
}
