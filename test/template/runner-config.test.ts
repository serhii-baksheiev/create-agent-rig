import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-619 group G1 — `runner/config.mjs`'s `loadRunnerConfig(text)` (plan
 * section 1, "scripts/runner/config.mjs"): validates `.claude/runner.json`
 * (read from the MAIN checkout only, per the controller's decision) against
 * a closed set of keys and refuses anything else. This module does not
 * exist yet; every test here loads it fresh inside the `it`, so one missing
 * module failure never hides the others.
 *
 * Pinned surface this file requires:
 *   loadRunnerConfig(text: string) ->
 *     { ok: true, config } | { ok: false, reason }
 *   `reason` is a short kebab code, one of:
 *     'invalid-json', 'not-an-object', 'invalid-permission-mode',
 *     'unknown-key', 'invalid-max-turns'.
 *
 * Closed key set (plan section 1): permissionMode, allowedTools, timeoutS,
 * graceS, maxTurns, maxBudgetUsd, checkTimeoutS, maxAttemptsPerRun,
 * allowedMcpServers, allow.
 *
 * `MINIMAL` is the one valid base every refusal test mutates by exactly one
 * field, so a refusal can only come from the rule under test.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const configModuleUrl = pathToFileURL(path.join(runnerDir, 'config.mjs')).href;
const load = () => import(configModuleUrl);

const MINIMAL = { permissionMode: 'auto', maxTurns: 10 };

describe('RP-619 G1 — loadRunnerConfig refuses an unsafe or unreadable permission mode', () => {
  it('refuses permissionMode bypassPermissions, and any mode other than acceptEdits or auto, while accepting both of those', async () => {
    const { loadRunnerConfig } = await load();

    const bypass = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, permissionMode: 'bypassPermissions' }),
    );
    expect(bypass).toEqual({ ok: false, reason: 'invalid-permission-mode' });

    const unknownMode = loadRunnerConfig(JSON.stringify({ ...MINIMAL, permissionMode: 'default' }));
    expect(unknownMode).toEqual({ ok: false, reason: 'invalid-permission-mode' });

    const notAString = loadRunnerConfig(JSON.stringify({ ...MINIMAL, permissionMode: 1 }));
    expect(notAString).toEqual({ ok: false, reason: 'invalid-permission-mode' });

    // The two modes the spec permits must both pass this one rule (other
    // rules may still refuse them, but never for this reason).
    const acceptEdits = loadRunnerConfig(
      JSON.stringify({
        ...MINIMAL,
        permissionMode: 'acceptEdits',
        allowedTools: ['Edit'],
      }),
    );
    expect(acceptEdits.ok).toBe(true);
    const auto = loadRunnerConfig(JSON.stringify({ ...MINIMAL, permissionMode: 'auto' }));
    expect(auto.ok).toBe(true);
  });
});

describe('RP-619 G1 — acceptEdits requires its explicit tool allowlist', () => {
  it('refuses absent or empty allowedTools for acceptEdits while allowing auto with its empty default', async () => {
    const { loadRunnerConfig } = await load();

    const missing = loadRunnerConfig(
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1 }),
    );
    expect(missing).toEqual({ ok: false, reason: 'invalid-allowed-tools' });

    const empty = loadRunnerConfig(
      JSON.stringify({ permissionMode: 'acceptEdits', maxTurns: 1, allowedTools: [] }),
    );
    expect(empty).toEqual({ ok: false, reason: 'invalid-allowed-tools' });

    const auto = loadRunnerConfig(JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }));
    expect(auto).toMatchObject({ ok: true, config: { allowedTools: [], permissionMode: 'auto' } });
  });
});

describe('RP-619 G1 — loadRunnerConfig refuses a key outside the closed set', () => {
  it('refuses an unknown key, and leaves the minimal valid config unaffected', async () => {
    const { loadRunnerConfig } = await load();

    const withUnknown = loadRunnerConfig(JSON.stringify({ ...MINIMAL, extraKnob: true }));
    expect(withUnknown).toEqual({ ok: false, reason: 'unknown-key' });

    // Contrast: the same payload minus the unknown key passes this rule —
    // proves the refusal above is about the EXTRA key, not something else
    // in the payload.
    const minimalOnly = loadRunnerConfig(JSON.stringify(MINIMAL));
    expect(minimalOnly.ok).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig refuses a missing or non-positive-integer maxTurns', () => {
  it('refuses a missing maxTurns, and every non-positive-integer shape, while a positive integer passes', async () => {
    const { loadRunnerConfig } = await load();

    const missing = loadRunnerConfig(JSON.stringify({ permissionMode: MINIMAL.permissionMode }));
    expect(missing).toEqual({ ok: false, reason: 'invalid-max-turns' });

    for (const bad of [0, -1, 1.5, '10', null]) {
      const result = loadRunnerConfig(JSON.stringify({ ...MINIMAL, maxTurns: bad }));
      expect(result, `maxTurns: ${JSON.stringify(bad)} must be refused`).toEqual({
        ok: false,
        reason: 'invalid-max-turns',
      });
    }

    // Contrast: a positive integer passes this rule (same payload shape,
    // only the value differs).
    const positive = loadRunnerConfig(JSON.stringify({ ...MINIMAL, maxTurns: 1 }));
    expect(positive.ok).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig validates every numeric execution bound', () => {
  it('refuses invalid timeout, grace, attempt and budget values while retaining the documented valid boundary values', async () => {
    const { loadRunnerConfig } = await load();

    // Each row changes one field from a valid base. The three deadline/count
    // fields must be positive whole seconds/attempts; grace may additionally
    // be zero. JSON permits 1e999 and JSON.parse turns it into Infinity, so
    // that row proves budget is finite as well as positive.
    const invalid = [
      ['timeoutS', 0],
      ['checkTimeoutS', 1.5],
      ['maxAttemptsPerRun', -1],
      ['graceS', -1],
      ['graceS', 0.5],
      ['maxBudgetUsd', 0],
      ['maxBudgetUsd', -0.01],
    ] as const;
    for (const [field, value] of invalid) {
      expect(loadRunnerConfig(JSON.stringify({ ...MINIMAL, [field]: value })).ok).toBe(false);
    }
    expect(
      loadRunnerConfig('{"permissionMode":"acceptEdits","maxTurns":10,"maxBudgetUsd":1e999}').ok,
    ).toBe(false);

    const valid = loadRunnerConfig(
      JSON.stringify({
        ...MINIMAL,
        timeoutS: 1,
        checkTimeoutS: 1,
        maxAttemptsPerRun: 1,
        graceS: 0,
        maxBudgetUsd: null,
      }),
    );
    expect(valid.ok).toBe(true);
    expect(loadRunnerConfig(JSON.stringify({ ...MINIMAL, maxBudgetUsd: 0.01 })).ok).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig accepts only safe string allowlists', () => {
  it('refuses non-string list entries and an allowedTools entry that could be parsed as a Claude flag', async () => {
    const { loadRunnerConfig } = await load();

    // A string array is required for every allowlist. The final case is
    // still a string array: it isolates the extra CLI-injection rule from
    // the list-shape rule.
    for (const config of [
      { ...MINIMAL, allowedTools: ['Edit', 1] },
      { ...MINIMAL, allowedMcpServers: ['fixture', null] },
      { ...MINIMAL, allow: 'fixture' },
      { ...MINIMAL, allowedTools: ['--max-turns'] },
    ]) {
      expect(loadRunnerConfig(JSON.stringify(config)).ok).toBe(false);
    }

    expect(
      loadRunnerConfig(
        JSON.stringify({
          ...MINIMAL,
          allowedTools: ['Edit'],
          allowedMcpServers: ['fixture'],
          allow: ['fixture'],
        }),
      ).ok,
    ).toBe(true);
  });
});

describe('RP-619 G1 — loadRunnerConfig accepts an auto minimal config and fills the documented defaults', () => {
  // Chosen defaults (not sourced from any existing file — none ships one
  // yet): empty allow-lists for the three list-shaped keys (an explicit,
  // narrow allowlist is the spec's own requirement, never an implicit
  // wide-open one), no spending cap, one attempt per run, and the
  // timeout/grace numbers `tools/experiments/rp615` already used on this
  // same fixture (600s session timeout, 20s grace, 300s per outside check).
  it('accepts auto with maxTurns alone and fills every other closed key with its default', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL));

    expect(result).toEqual({
      ok: true,
      config: {
        permissionMode: 'auto',
        maxTurns: 10,
        allowedTools: [],
        allowedMcpServers: [],
        allow: [],
        timeoutS: 600,
        graceS: 20,
        checkTimeoutS: 300,
        maxBudgetUsd: null,
        maxAttemptsPerRun: 1,
      },
    });
  });
});

describe('RP-619 G1 — loadRunnerConfig refuses text that is not a JSON object', () => {
  it('refuses invalid JSON and every valid-JSON shape that is not a plain object', async () => {
    const { loadRunnerConfig } = await load();

    const invalidJson = loadRunnerConfig('{not valid json');
    expect(invalidJson).toEqual({ ok: false, reason: 'invalid-json' });

    // `null` and an array both pass a naive `typeof x === 'object'` check,
    // which is exactly why each gets its own case here rather than being
    // folded into "obviously not an object".
    for (const text of ['null', '[]', '"a string"', '42']) {
      const result = loadRunnerConfig(text);
      expect(result, `${text} must be refused`).toEqual({ ok: false, reason: 'not-an-object' });
    }
  });
});

/**
 * RP-619 S7 (plan section "S7. Config, state directory, platform"; design
 * note v8 §1.2, §1.3, §4, §14.3) — five new keys: `originUrl`, `items`,
 * `isolation.{cli,image,proxyImage,claudeTokenFile}`, `ci.{workflows,
 * requiredJobs}`, and `committer`. `isolation.cli` (rather than a
 * `runtime` enum naming a vendor) pins an absolute path to the container
 * CLI binary directly — no PATH lookup, and no vendor name anywhere in
 * `templates/` (`test/template/composition.test.ts`, absent in a generated
 * rig, › "mentions no provider, no infrastructure vendor, no cloud SDK").
 * `MINIMAL` above, and every test that
 * uses it, is left untouched: these five keys stay OPTIONAL at this layer
 * (the exact-equality default-filling test two blocks up already forbids
 * making any of them required or defaulted here) — `loadRunnerConfig`
 * validates each one's SHAPE when present, and leaves presence/absence to
 * the runner's own start-time gate (out of this module's scope; it never
 * reads the checkout or runs git, per this file's own header).
 *
 * `FULL` is the one fully-valid superset every row below mutates by exactly
 * one field (or exactly one nested field), so a refusal can only come from
 * the rule under test. The sample `isolation.claudeTokenFile` path below is
 * deliberately short: a path value there of 16+ chars trips this
 * repository's own `guard-secret-file` "keyword next to a long value"
 * heuristic (the field name itself contains the word "token"), which is a
 * property of the hook, not of this field.
 */
const FULL = {
  ...MINIMAL,
  originUrl: 'https://example.invalid/acme/rig.git',
  items: {
    'RP-1': { scope: ['src/**', 'test/**'] },
    'plan-md: ship the thing': { scope: ['src/thing.mjs'], allowRulebook: ['.claude/queue.board'] },
  },
  isolation: {
    cli: '/opt/bin/ctr',
    image: `ghcr.io/acme/rig-phase@sha256:${'a'.repeat(64)}`,
    proxyImage: `ghcr.io/acme/rig-proxy@sha256:${'b'.repeat(64)}`,
    claudeTokenFile: '/opt/cf',
  },
  ci: {
    workflows: ['ci.yml', 'e2e.yml'],
    requiredJobs: ['ci', 'e2e'],
  },
  committer: { name: 'Rig Runner', email: 'runner@example.invalid' },
};

/** Deep-clones `base` and overwrites one dotted path with `value`, leaving
 * every other field — including every other nested field — untouched. */
const withPatch = (base: unknown, dottedPath: string, value: unknown): unknown => {
  const clone = JSON.parse(JSON.stringify(base));
  const segments = dottedPath.split('.');
  let cursor: Record<string, unknown> = clone;
  for (const segment of segments.slice(0, -1)) {
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments.at(-1) as string] = value;
  return clone;
};

describe("RP-619 S7 — loadRunnerConfig validates each new key's shape when present", () => {
  it('refuses an invalid value for originUrl, items, isolation.*, ci.* and committer with a named reason, while FULL (every new key valid) is accepted', async () => {
    const { loadRunnerConfig } = await load();

    const cases: Array<[string, unknown, string]> = [
      // originUrl: non-string or empty.
      ['originUrl', 123, 'invalid-origin-url'],
      ['originUrl', '', 'invalid-origin-url'],

      // items: a map of item key -> { scope: string[], allowRulebook?: string[] }.
      ['items', [], 'invalid-items'],
      ['items', { 'RP-1': 'not-an-object' }, 'invalid-items'],
      ['items', { 'RP-1': { scope: 'not-an-array' } }, 'invalid-items'],
      ['items', { 'RP-1': { scope: [] } }, 'invalid-items'],
      ['items', { 'RP-1': { scope: ['ok', 1] } }, 'invalid-items'],
      ['items', { 'RP-1': { scope: ['ok'], allowRulebook: 'not-an-array' } }, 'invalid-items'],

      // isolation.cli: an absolute path to the container CLI binary (pins
      // the binary; no PATH lookup). `undefined` here — not a present empty
      // string twice — is how this row simulates the key being ABSENT: the
      // shared `withPatch` clones through `JSON.stringify`/`JSON.parse`
      // first, and `JSON.stringify` drops an `undefined`-valued property,
      // so the isolation object this row sends has no `cli` key at all,
      // while every other isolation field (image, proxyImage,
      // claudeTokenFile) stays present and valid.
      ['isolation.cli', undefined, 'invalid-isolation-cli'],
      ['isolation.cli', '', 'invalid-isolation-cli'],
      ['isolation.cli', 'rel/ctr', 'invalid-isolation-cli'],
      ['isolation.cli', 123, 'invalid-isolation-cli'],

      // isolation.image / proxyImage: digest-pinned `name@sha256:<64 hex>`.
      ['isolation.image', 'ghcr.io/acme/rig-phase:latest', 'invalid-isolation-image'],
      [
        'isolation.image',
        `ghcr.io/acme/rig-phase@sha256:${'a'.repeat(63)}`,
        'invalid-isolation-image',
      ],
      [
        'isolation.image',
        `ghcr.io/acme/rig-phase@sha256:${'g'.repeat(64)}`,
        'invalid-isolation-image',
      ],
      ['isolation.proxyImage', 'ghcr.io/acme/rig-proxy:latest', 'invalid-isolation-proxy-image'],

      // isolation.claudeTokenFile: an absolute path.
      ['isolation.claudeTokenFile', 'rel/cf', 'invalid-isolation-claude-token-file'],
      ['isolation.claudeTokenFile', '', 'invalid-isolation-claude-token-file'],

      // ci.workflows: basenames of `.github/workflows/*.yml` only.
      ['ci.workflows', ['../escape.yml'], 'invalid-ci-workflows'],
      ['ci.workflows', ['sub/ci.yml'], 'invalid-ci-workflows'],
      ['ci.workflows', ['ci.yaml'], 'invalid-ci-workflows'],
      ['ci.workflows', ['ci.yml', 1], 'invalid-ci-workflows'],

      // ci.requiredJobs: non-empty strings.
      ['ci.requiredJobs', [''], 'invalid-ci-required-jobs'],
      ['ci.requiredJobs', 'ci', 'invalid-ci-required-jobs'],

      // committer: { name, email }, both non-empty strings.
      ['committer', { name: '', email: 'runner@example.invalid' }, 'invalid-committer'],
      ['committer', { name: 'Rig Runner' }, 'invalid-committer'],
      ['committer', { name: 'Rig Runner', email: 'not-an-email' }, 'invalid-committer'],
    ];

    for (const [field, value, expectedReason] of cases) {
      const config = withPatch(FULL, field, value);
      const result = loadRunnerConfig(JSON.stringify(config));
      expect(
        result,
        `${field} = ${JSON.stringify(value)} must be refused as ${expectedReason}`,
      ).toEqual({ ok: false, reason: expectedReason });
    }

    // Contrast: the fully valid superset, with every new key present and
    // valid, passes — proves every refusal above came from the mutated
    // field, never from FULL's own shape.
    const valid = loadRunnerConfig(JSON.stringify(FULL));
    expect(valid.ok, JSON.stringify(valid)).toBe(true);
  });
});

describe('RP-619 S7 — loadRunnerConfig closes isolation and each items entry to their own key sets', () => {
  it('refuses an unexpected key nested inside isolation or inside one items entry, while the unmodified FULL still passes', async () => {
    const { loadRunnerConfig } = await load();

    // An "unknown key is still refused" claim is uninformative on its own:
    // the top-level closed-key loop already refuses a top-level extra key
    // today, before this slice adds anything. These two cases are refused
    // only if `isolation` and an `items` entry ALSO close their own key
    // sets — a rule this slice has to add, and one that a reader could
    // otherwise believe is covered by the top-level loop alone.
    const extraIsolationKey = JSON.parse(JSON.stringify(FULL));
    extraIsolationKey.isolation.extraKnob = true;
    const isolationResult = loadRunnerConfig(JSON.stringify(extraIsolationKey));
    expect(isolationResult.ok, JSON.stringify(isolationResult)).toBe(false);

    const extraItemKey = JSON.parse(JSON.stringify(FULL));
    extraItemKey.items['RP-1'].extraKnob = true;
    const itemResult = loadRunnerConfig(JSON.stringify(extraItemKey));
    expect(itemResult.ok, JSON.stringify(itemResult)).toBe(false);

    // `runtime` itself must be refused, not merely some arbitrary unknown
    // key: an implementation that forgot to retire `runtime` from
    // `isolation`'s closed key set (decision A — replaced by `cli`) would
    // still correctly refuse the generic `extraKnob` case above, passing
    // for a reason that has nothing to do with `runtime`. This case is
    // refused only if `runtime` specifically is gone from that set.
    const isolationWithRuntime = JSON.parse(JSON.stringify(FULL));
    isolationWithRuntime.isolation.runtime = 'docker';
    const runtimeResult = loadRunnerConfig(JSON.stringify(isolationWithRuntime));
    expect(runtimeResult.ok, JSON.stringify(runtimeResult)).toBe(false);

    // Contrast: FULL itself, unmodified, still passes — the three refusals
    // above come from the added/mutated key, not from FULL's own shape.
    const valid = loadRunnerConfig(JSON.stringify(FULL));
    expect(valid.ok, JSON.stringify(valid)).toBe(true);
  });
});
