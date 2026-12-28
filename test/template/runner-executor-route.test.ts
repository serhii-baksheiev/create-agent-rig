import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { modeBitsDeny, skipUnless, symlinksAvailable } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-603 slice 4 — the runner takes its executor route from the project's
 * optional role file, never from a call-site override. `runner/config.mjs`
 * gains:
 *
 *   loadRunnerConfig(text: string, routingText?: string | null) ->
 *     { ok: true, config } | { ok: false, reason }
 *
 *   readRunnerConfig(configPath: string) ->
 *     Promise<{ ok: true, config } | { ok: false, reason }>
 *     reads `configPath` and, beside it (same directory, same basename
 *     rules — `dirname(configPath)/subagent-routing.json`), the project's
 *     optional role file.
 *
 * Neither function exists yet; every test below loads the module fresh
 * inside its own `it`, so one missing-export failure never hides another.
 *
 * `routingText` absent or `null` means "no role file" and answers exactly
 * as `loadRunnerConfig(text)` does today (claim 1). A role file is read as
 * JSON text by `parseRoleRouting` (`runner/role-routing.mjs`); only
 * `roles.executor.opencode` ever changes the runner config — it supplies
 * `harness: "opencode"` and `opencodeModel`, and every existing opencode
 * harness rule (provider, `opencodeKeyFile`, budget, `claudeTokenFile`)
 * still applies to the merged value (claim 2). `runner.json` itself may
 * never also declare `harness` or `opencodeModel` once the role file
 * declares an executor — not even with an identical value — and that
 * conflict is caught before any other harness rule runs (claim 3). A role
 * file that declares no executor row, or is absent, never changes
 * `runner.json`'s own behaviour (claim 4). A role file that is present but
 * fails to parse or validate is refused as the single reason
 * `role-routing-invalid`, collapsing every shape problem exactly like
 * `readCredentialFile` already collapses a bad credential file
 * (`claude-dispatch.mjs`) — including a file that is a symlink, not a
 * regular file, unreadable, or over 64 KiB; only a file that does not
 * exist at all counts as absent (claim 5). An unknown Claude model named on
 * some OTHER role never stops the runner — the role-routing reader already
 * reports it via `unknownModels`, never as a `problems` entry, when no
 * `releaseClaudeModels` catalogue is supplied (claim 6).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const configModuleUrl = pathToFileURL(path.join(runnerDir, 'config.mjs')).href;
const load = () => import(configModuleUrl);

const MINIMAL = { permissionMode: 'auto', maxTurns: 10 };
const EXECUTOR_MODEL = 'opencode/kimi-k3';
const ABS_KEY_FILE = ['', 'abs', 'path', 'to', 'opencode', 'key'].join('/');
const ABS_TOKEN_FILE = ['', 'abs', 'path', 'to', 'claude', 'token'].join('/');

/** A version-2 role file whose only route is `roles.executor.opencode`. */
const roleFileWithExecutor = (opencode: Record<string, unknown> = { model: EXECUTOR_MODEL }) =>
  JSON.stringify({ schemaVersion: 2, roles: { executor: { opencode } } });

/** A valid role file that never mentions `executor` at all. */
const roleFileWithoutExecutor = () =>
  JSON.stringify({
    schemaVersion: 2,
    roles: { 'code-reviewer': { claude: { model: 'claude-opus-5-5', effort: 'high' } } },
  });

describe('RP-603 — loadRunnerConfig(text, routingText) answers exactly as today when routingText is absent or null', () => {
  it('omitting the second argument and passing null both answer identically to loadRunnerConfig(text), on a passing config', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify(MINIMAL);

    const noArg = loadRunnerConfig(text);

    expect(noArg.ok).toBe(true);
    expect(loadRunnerConfig(text, null)).toEqual(noArg);
    expect(loadRunnerConfig(text, undefined)).toEqual(noArg);
  });

  it('omitting the second argument and passing null both answer identically to loadRunnerConfig(text), on a refusing config', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, permissionMode: 'bypassPermissions' });

    const noArg = loadRunnerConfig(text);

    expect(noArg).toEqual({ ok: false, reason: 'invalid-permission-mode' });
    expect(loadRunnerConfig(text, null)).toEqual(noArg);
    expect(loadRunnerConfig(text, undefined)).toEqual(noArg);
  });
});

describe("RP-603 — an executor role file gives the config harness 'opencode' and the role file's own model", () => {
  it('merges harness: "opencode" and opencodeModel from roles.executor.opencode when runner.json declares neither', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL), roleFileWithExecutor());

    expect(result.ok).toBe(true);
    expect(result.config.harness).toBe('opencode');
    expect(result.config.opencodeModel).toBe(EXECUTOR_MODEL);
  });

  it('the merged route still refuses a claudeTokenFile present alongside it, exactly as harness: "opencode" already does', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, claudeTokenFile: ABS_TOKEN_FILE });

    const result = loadRunnerConfig(text, roleFileWithExecutor());

    expect(result).toEqual({ ok: false, reason: 'invalid-claude-token-file' });
  });

  it('the merged route still refuses maxBudgetUsd, exactly as harness: "opencode" already does', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, maxBudgetUsd: 5 });

    const result = loadRunnerConfig(text, roleFileWithExecutor());

    expect(result).toEqual({ ok: false, reason: 'opencode-budget-unsupported' });
  });

  it('the merged route requires opencodeKeyFile for an opencode-go provider role model, exactly as today', async () => {
    const { loadRunnerConfig } = await load();

    const withoutKey = loadRunnerConfig(
      JSON.stringify(MINIMAL),
      roleFileWithExecutor({ model: 'opencode-go/kimi-k3' }),
    );
    expect(withoutKey).toEqual({ ok: false, reason: 'invalid-opencode-model' });

    const withKey = loadRunnerConfig(
      JSON.stringify({ ...MINIMAL, opencodeKeyFile: ABS_KEY_FILE }),
      roleFileWithExecutor({ model: 'opencode-go/kimi-k3' }),
    );
    expect(withKey.ok).toBe(true);
    expect(withKey.config.opencodeModel).toBe('opencode-go/kimi-k3');
  });

  it("the merged route refuses a model naming 'claude', even though the role file's own shape check alone accepts it", async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify(MINIMAL),
      roleFileWithExecutor({ model: 'opencode/claude-3-opus' }),
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-opencode-model' });
  });

  it("the merged route refuses a provider other than opencode or opencode-go, even though the role file's own shape check alone accepts it", async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(
      JSON.stringify(MINIMAL),
      roleFileWithExecutor({ model: 'anthropic/some-model' }),
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-opencode-model' });
  });
});

describe("RP-603 — runner.json's own harness or opencodeModel, alongside an executor role file, is refused as executor-declared-twice before any other harness rule", () => {
  it('runner.json declaring only harness is refused as executor-declared-twice, not invalid-opencode-model', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, harness: 'opencode' });

    const result = loadRunnerConfig(text, roleFileWithExecutor());

    expect(result).toEqual({ ok: false, reason: 'executor-declared-twice' });
  });

  it("runner.json declaring only opencodeModel is refused as executor-declared-twice — the generic 'opencodeModel under harness: claude' refusal never fires first", async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, opencodeModel: EXECUTOR_MODEL });

    const result = loadRunnerConfig(text, roleFileWithExecutor());

    expect(result).toEqual({ ok: false, reason: 'executor-declared-twice' });
  });

  it("runner.json declaring both harness and opencodeModel, equal to the role file's own values, is still refused as executor-declared-twice", async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, harness: 'opencode', opencodeModel: EXECUTOR_MODEL });

    const result = loadRunnerConfig(text, roleFileWithExecutor());

    expect(result).toEqual({ ok: false, reason: 'executor-declared-twice' });
  });

  it('control: runner.json declaring neither harness nor opencodeModel merges cleanly from the role file alone', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL), roleFileWithExecutor());

    expect(result.ok).toBe(true);
    expect(result.config.harness).toBe('opencode');
    expect(result.config.opencodeModel).toBe(EXECUTOR_MODEL);
  });
});

describe('RP-603 — a role file with no executor row, or none at all, leaves runner.json working exactly as today', () => {
  it('a role file declaring only a non-executor role answers identically to no role file at all, for a harness: claude config', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify(MINIMAL);

    const plain = loadRunnerConfig(text);
    const withRoleFile = loadRunnerConfig(text, roleFileWithoutExecutor());

    expect(plain.ok).toBe(true);
    expect(withRoleFile).toEqual(plain);
  });

  it("a role file declaring only a non-executor role leaves runner.json's own harness: opencode and opencodeModel untouched — no executor-declared-twice", async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, harness: 'opencode', opencodeModel: EXECUTOR_MODEL });

    const plain = loadRunnerConfig(text);
    const withRoleFile = loadRunnerConfig(text, roleFileWithoutExecutor());

    expect(plain.ok).toBe(true);
    expect(withRoleFile).toEqual(plain);
  });
});

describe('RP-603 — a present-but-invalid role file is refused as role-routing-invalid; only a file that does not exist counts as absent', () => {
  it('routingText that fails to parse as JSON is refused as role-routing-invalid', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL), '{not json');

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it('routingText that parses but fails role-routing shape validation (no roles at all) is refused as role-routing-invalid', async () => {
    const { loadRunnerConfig } = await load();

    const result = loadRunnerConfig(JSON.stringify(MINIMAL), JSON.stringify({ roles: {} }));

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it('an empty-string role file is refused as role-routing-invalid, never treated the same as an absent one (null)', async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify(MINIMAL);

    const asMissing = loadRunnerConfig(text, null);
    const asEmpty = loadRunnerConfig(text, '');

    expect(asMissing.ok).toBe(true);
    expect(asEmpty).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it("an invalid role file is refused as role-routing-invalid even when runner.json's own harness/opencodeModel would otherwise conflict with an executor row — the file is rejected before anyone asks whether it declares one", async () => {
    const { loadRunnerConfig } = await load();
    const text = JSON.stringify({ ...MINIMAL, harness: 'opencode', opencodeModel: EXECUTOR_MODEL });

    const result = loadRunnerConfig(text, '{not json');

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });
});

describe('RP-603 — an unknown Claude model named by the role file does not stop the runner', () => {
  it('a well-formed but unlisted claude model on a non-executor role still loads cleanly', async () => {
    const { loadRunnerConfig } = await load();
    const routing = JSON.stringify({
      schemaVersion: 2,
      roles: {
        'code-reviewer': { claude: { model: 'some-future-model-nobody-listed', effort: 'high' } },
      },
    });

    const result = loadRunnerConfig(JSON.stringify(MINIMAL), routing);

    expect(result.ok).toBe(true);
  });
});

describe("RP-603 — readRunnerConfig(configPath) reads runner.json and, beside it, the project's optional subagent-routing.json", () => {
  const roots: string[] = [];
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) await removeFixture(root);
    }
  });
  const dirFor = async (prefix: string): Promise<string> => {
    const root = await mkdtemp(path.join(tmpdir(), prefix));
    roots.push(root);
    return root;
  };

  it('a missing subagent-routing.json is read as absent — identical to loadRunnerConfig(text) with no role file at all', async () => {
    const { loadRunnerConfig, readRunnerConfig } = await load();
    const root = await dirFor('rp603-route-absent-');
    const configPath = path.join(root, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');

    const result = await readRunnerConfig(configPath);

    expect(result).toEqual(loadRunnerConfig(JSON.stringify(MINIMAL)));
  });

  it('an ordinary subagent-routing.json beside runner.json merges its executor route', async () => {
    const { readRunnerConfig } = await load();
    const root = await dirFor('rp603-route-ok-');
    const configPath = path.join(root, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');
    await writeFile(path.join(root, 'subagent-routing.json'), roleFileWithExecutor(), 'utf8');

    const result = await readRunnerConfig(configPath);

    expect(result.ok).toBe(true);
    expect(result.config.harness).toBe('opencode');
    expect(result.config.opencodeModel).toBe(EXECUTOR_MODEL);
  });

  it('a subagent-routing.json that is a symlink is refused as role-routing-invalid — it is never followed', async (ctx) => {
    skipUnless(ctx, symlinksAvailable().ok, symlinksAvailable().reason);
    const { readRunnerConfig } = await load();
    const root = await dirFor('rp603-route-symlink-');
    const configPath = path.join(root, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');
    const target = path.join(root, 'elsewhere-routing.json');
    await writeFile(target, roleFileWithExecutor(), 'utf8');
    await symlink(target, path.join(root, 'subagent-routing.json'));

    const result = await readRunnerConfig(configPath);

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it('a subagent-routing.json that is a directory, not a regular file, is refused as role-routing-invalid', async () => {
    const { readRunnerConfig } = await load();
    const root = await dirFor('rp603-route-dir-');
    const configPath = path.join(root, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');
    await mkdir(path.join(root, 'subagent-routing.json'));

    const result = await readRunnerConfig(configPath);

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it('a subagent-routing.json unreadable by this process is refused as role-routing-invalid', async (ctx) => {
    skipUnless(ctx, modeBitsDeny().ok, modeBitsDeny().reason);
    const { readRunnerConfig } = await load();
    const root = await dirFor('rp603-route-unreadable-');
    const configPath = path.join(root, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');
    const routingPath = path.join(root, 'subagent-routing.json');
    await writeFile(routingPath, roleFileWithExecutor(), 'utf8');
    await chmod(routingPath, 0o000);

    const result = await readRunnerConfig(configPath);

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it('a subagent-routing.json over 64 KiB is refused as role-routing-invalid', async () => {
    const { readRunnerConfig } = await load();
    const root = await dirFor('rp603-route-oversized-');
    const configPath = path.join(root, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');
    const oversized = JSON.stringify({
      schemaVersion: 2,
      roles: { executor: { opencode: { model: EXECUTOR_MODEL, vendor: 'x'.repeat(70_000) } } },
    });
    await writeFile(path.join(root, 'subagent-routing.json'), oversized, 'utf8');

    const result = await readRunnerConfig(configPath);

    expect(result).toEqual({ ok: false, reason: 'role-routing-invalid' });
  });

  it("only the file beside --config is read: a different directory's own subagent-routing.json, even as the current working directory, changes nothing", async () => {
    const { readRunnerConfig } = await load();
    const mainCheckout = await dirFor('rp603-route-main-');
    const elsewhere = await dirFor('rp603-route-elsewhere-');
    const configPath = path.join(mainCheckout, 'runner.json');
    await writeFile(configPath, JSON.stringify(MINIMAL), 'utf8');
    await writeFile(
      path.join(mainCheckout, 'subagent-routing.json'),
      roleFileWithExecutor(),
      'utf8',
    );
    // Stands in for "the attempt's own worktree": a different directory,
    // made the current working directory, with its own role file naming a
    // different, otherwise-invalid executor model.
    await writeFile(
      path.join(elsewhere, 'subagent-routing.json'),
      roleFileWithExecutor({ model: 'anthropic/not-the-real-model' }),
      'utf8',
    );
    const originalCwd = process.cwd();
    process.chdir(elsewhere);
    let result: { ok: boolean; config?: Record<string, unknown>; reason?: string };
    try {
      result = await readRunnerConfig(configPath);
    } finally {
      process.chdir(originalCwd);
    }

    expect(result.ok).toBe(true);
    expect(result.config?.opencodeModel).toBe(EXECUTOR_MODEL);
  });
});
