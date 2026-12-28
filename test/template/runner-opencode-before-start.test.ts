import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * RP-680 — `runner/opencode-dispatch.mjs`'s before-start checks (Decision 8,
 * `docs/decisions/runner-layer.md`; measurements in
 * `tools/experiments/rp680/REPORT.md`, results 22, 26, 27). Each check is
 * injectable (spawn/exec, path-existence, account lookup, host
 * platform/arch) so it is testable without a real OpenCode, without touching
 * `/Library` or `/etc`, and without sleeping. Every test imports the module
 * fresh, inside the test body, so one missing-module failure never hides the
 * others.
 *
 * Pinned surface this file requires, each `(ports) ->
 * { ok: true } | { ok: false, reason: string }` unless noted:
 *
 *   checkOpencodeHost({ platform: string, arch: string })
 *   checkOpencodeVersion({ exec: (argv: string[]) => { status: number, stdout: string } })
 *   checkOpencodeAuth({ exec })
 *   checkOpencodeModels({ exec })
 *   checkSystemWidePaths({ exists: (path: string) => boolean, accountName: string })
 *   opencodeSystemWidePaths(accountName: string) -> string[] (exactly the
 *     seven paths `checkSystemWidePaths` checks, two of them built under the
 *     per-account managed-preferences directory `accountName` names)
 *   checkCheckoutOpencodeTree({ manifest: Record<string,string>,
 *     actual: Record<string,string> })  (path -> sha256 maps)
 *   checkWorktreeMatchesCheckout({ checkout: Record<string,string>,
 *     worktree: Record<string,string> })
 *   checkConfigSources({ exec, expectedDirs: string[] })
 *     (parses `opencode debug config --standalone`'s JSON — the measured
 *     top-level array of `{ type: 'directory' | 'document', path }` entries,
 *     per probe7-H/J/K, below; the invented `{directories, documents}` object
 *     shape is no longer a recognised shape at all)
 *   checkSessionEnvNames(env: Record<string,string>)
 *
 *   runOpencodeBeforeStartChecks(ports) -> { ok: true } | { ok: false, reason: string }
 *     (runs every check above in order, stopping at the first failure and
 *     naming which one failed)
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const dispatchModuleUrl = pathToFileURL(path.join(runnerDir, 'opencode-dispatch.mjs')).href;
const load = () => import(dispatchModuleUrl);

describe('RP-680 — checkOpencodeHost holds on any host but macOS on Apple silicon', () => {
  it('darwin/arm64 passes; every other platform/arch combination holds', async () => {
    const { checkOpencodeHost } = await load();

    expect(checkOpencodeHost({ platform: 'darwin', arch: 'arm64' })).toEqual({ ok: true });

    const rows: Array<[string, string]> = [
      ['darwin', 'x64'],
      ['linux', 'arm64'],
      ['win32', 'arm64'],
    ];
    for (const [platform, arch] of rows) {
      const result = checkOpencodeHost({ platform, arch });
      expect(result.ok, `platform=${platform} arch=${arch}`).toBe(false);
      expect(typeof result.reason, `platform=${platform} arch=${arch}`).toBe('string');
    }
  });
});

describe('RP-680 — checkOpencodeVersion holds on a nonzero exit or unexpected output', () => {
  // Measured: `opencode --version --standalone` on the real 2.5.1 binary
  // prints exactly `opencode v2.5.1\n` (bytes confirmed with `od -c`, in a
  // scratch home) — never the bare `2.5.1` this check used to compare
  // against. Each refusal row below holds for its own reason: `2.5.2` and
  // `2.5.10` are a different released version in the same printed shape;
  // the bare `2.5.1` is exactly the invented form this check must stop
  // accepting; `v2.5.1` is missing the `opencode ` prefix; the trailing
  // `extra` is unexpected text after an otherwise-correct match.
  it('exit 0 with the measured "opencode v2.5.1" output passes', async () => {
    const { checkOpencodeVersion } = await load();

    const passing = checkOpencodeVersion({
      exec: () => ({ status: 0, stdout: 'opencode v2.5.1\n' }),
    });
    expect(passing).toEqual({ ok: true });
  });

  it('a nonzero exit, empty output, a different version, or a near-miss of the exact measured text all hold', async () => {
    const { checkOpencodeVersion } = await load();

    const rows: Array<[string, { status: number; stdout: string }]> = [
      ['nonzero exit', { status: 1, stdout: '' }],
      ['empty output', { status: 0, stdout: '' }],
      ['a different released version, same shape', { status: 0, stdout: 'opencode v2.5.2\n' }],
      [
        'a different released version, same shape (two-digit patch)',
        { status: 0, stdout: 'opencode v2.5.10\n' },
      ],
      ['the bare invented form this check used to accept', { status: 0, stdout: '2.5.1\n' }],
      ['missing the "opencode " prefix', { status: 0, stdout: 'v2.5.1\n' }],
      [
        'trailing text after an otherwise-correct match',
        { status: 0, stdout: 'opencode v2.5.1 extra\n' },
      ],
    ];
    for (const [label, result] of rows) {
      const outcome = checkOpencodeVersion({ exec: () => result });
      expect(outcome.ok, label).toBe(false);
      expect((outcome as { reason: string }).reason, label).toBe('opencode-version-unexpected');
    }
  });

  it('calls opencode --version --standalone, never the bare --version', async () => {
    const { checkOpencodeVersion } = await load();
    const calls: string[][] = [];

    checkOpencodeVersion({
      exec: (argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: 'opencode v2.5.1\n' };
      },
    });

    expect(calls).toEqual([['opencode', '--version', '--standalone']]);
  });
});

describe('RP-680 — checkOpencodeAuth holds unless the standalone auth list is exactly the empty line', () => {
  it('"No authenticated integrations" (colour codes stripped) passes; any other content or a nonzero exit holds', async () => {
    const { checkOpencodeAuth } = await load();

    const passing = checkOpencodeAuth({
      exec: () => ({ status: 0, stdout: '\u001b[32mNo authenticated integrations\u001b[0m\n' }),
    });
    expect(passing).toEqual({ ok: true });

    const loggedIn = checkOpencodeAuth({
      exec: () => ({ status: 0, stdout: 'anthropic   logged in\n' }),
    });
    expect(loggedIn.ok).toBe(false);

    const nonzero = checkOpencodeAuth({ exec: () => ({ status: 1, stdout: '' }) });
    expect(nonzero.ok).toBe(false);

    const empty = checkOpencodeAuth({ exec: () => ({ status: 0, stdout: '' }) });
    expect(empty.ok).toBe(false);
  });

  it('calls opencode auth list --standalone', async () => {
    const { checkOpencodeAuth } = await load();
    const calls: string[][] = [];

    checkOpencodeAuth({
      exec: (argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: 'No authenticated integrations\n' };
      },
    });

    expect(calls).toEqual([['opencode', 'auth', 'list', '--standalone']]);
  });
});

// RP-683 — the real `opencode auth list --standalone` answer once
// `OPENCODE_API_KEY` is configured, measured byte-for-byte from the real
// 2.5.1 client (see the scratchpad capture this item's probe recorded):
// two spaces after "OpenCode Go", five after "OpenCode", twelve before
// "environment" either way — built from parts here, never typed as one
// literal, so the padding counts stay legible.
const sp = (n: number) => ' '.repeat(n);
const MEASURED_KEY_AUTH_LINE_1 = `OpenCode Go${sp(2)}OPENCODE_API_KEY${sp(12)}environment`;
const MEASURED_KEY_AUTH_LINE_2 = `OpenCode${sp(5)}OPENCODE_API_KEY${sp(12)}environment`;
const MEASURED_KEY_AUTH_STDOUT = `${MEASURED_KEY_AUTH_LINE_1}\n${MEASURED_KEY_AUTH_LINE_2}\n`;

describe('RP-683 — checkOpencodeAuth, with a key configured, expects exactly the measured two-line OPENCODE_API_KEY answer', () => {
  it('the exact measured two-line answer (colour codes stripped) passes with { hasKey: true }', async () => {
    const { checkOpencodeAuth } = await load();

    const stdout =
      `\u001b[32m${MEASURED_KEY_AUTH_LINE_1}\u001b[0m\n` + `${MEASURED_KEY_AUTH_LINE_2}\n`;
    const result = checkOpencodeAuth({ exec: () => ({ status: 0, stdout }), hasKey: true });

    expect(result).toEqual({ ok: true });
  });

  it('today\'s no-key answer, a missing line, an extra line, a line not ending "environment", and a line whose first column is another integration name all hold with { hasKey: true }', async () => {
    const { checkOpencodeAuth } = await load();

    const rows: Array<[string, string]> = [
      ["today's no-key answer", 'No authenticated integrations\n'],
      ['only the OpenCode Go line', `${MEASURED_KEY_AUTH_LINE_1}\n`],
      ['an extra third line', `${MEASURED_KEY_AUTH_LINE_1}\n${MEASURED_KEY_AUTH_LINE_2}\nextra\n`],
      [
        'a line not ending "environment"',
        `OpenCode Go${sp(2)}OPENCODE_API_KEY${sp(12)}somewhere-else\n${MEASURED_KEY_AUTH_LINE_2}\n`,
      ],
      [
        'a line whose first column is another integration name',
        `Anthropic${sp(2)}OPENCODE_API_KEY${sp(12)}environment\n${MEASURED_KEY_AUTH_LINE_2}\n`,
      ],
    ];
    for (const [label, stdout] of rows) {
      const result = checkOpencodeAuth({ exec: () => ({ status: 0, stdout }), hasKey: true });
      expect(result.ok, label).toBe(false);
      // Today's existing no-key mismatch reason — never a newly invented one.
      expect((result as { reason: string }).reason, label).toBe('opencode-auth-not-clean');
    }
  });

  it('control: hasKey absent (or false) still expects "No authenticated integrations" exactly as today, and refuses the two-line answer', async () => {
    const { checkOpencodeAuth } = await load();

    const passing = checkOpencodeAuth({
      exec: () => ({ status: 0, stdout: 'No authenticated integrations\n' }),
    });
    expect(passing).toEqual({ ok: true });

    const twoLineWithNoKeyConfigured = checkOpencodeAuth({
      exec: () => ({
        status: 0,
        stdout: MEASURED_KEY_AUTH_STDOUT,
      }),
    });
    expect(twoLineWithNoKeyConfigured.ok).toBe(false);
  });
});

describe('RP-680 — checkOpencodeModels holds unless every printed model has the opencode provider', () => {
  it('at least one model, every one prefixed opencode/, passes', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode/model-b\n' }),
    });

    expect(result).toEqual({ ok: true });
  });

  it('an empty answer holds', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({ exec: () => ({ status: 0, stdout: '' }) });

    expect(result.ok).toBe(false);
  });

  it('a nonzero exit holds', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({ exec: () => ({ status: 1, stdout: '' }) });

    expect(result.ok).toBe(false);
  });

  it('a model whose provider (the text before the first /) is not opencode holds, even alongside otherwise-valid models', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode-go/model-x\n' }),
    });

    expect(result.ok).toBe(false);
  });

  it('calls opencode models --standalone', async () => {
    const { checkOpencodeModels } = await load();
    const calls: string[][] = [];

    checkOpencodeModels({
      exec: (argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: 'opencode/model-a\n' };
      },
    });

    expect(calls).toEqual([['opencode', 'models', '--standalone']]);
  });

  it('a model line with no "/" at all holds, even one that slices down to "opencode" by accident', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencodeX\n' }),
    });

    expect(result.ok).toBe(false);
  });
});

describe('RP-683 — checkOpencodeModels, with a key configured, accepts opencode AND opencode-go providers', () => {
  it('every model under opencode or opencode-go passes with { hasKey: true }', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode-go/kimi-k3\n' }),
      hasKey: true,
    });

    expect(result).toEqual({ ok: true });
  });

  it("a model under a third provider holds with today's models-mismatch reason, even with { hasKey: true }", async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nanthropic/other-model\n' }),
      hasKey: true,
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe('opencode-models-unverified');
  });

  it('control: hasKey absent (or false) still refuses an opencode-go model exactly as today', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode-go/model-x\n' }),
    });

    expect(result.ok).toBe(false);
  });
});

describe('RP-603 — checkOpencodeModels also takes the configured model, and holds when it is not one of the printed lines', () => {
  it('passes when the configured model is exactly one of the printed lines', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode/model-b\n' }),
      model: 'opencode/model-a',
    });

    expect(result).toEqual({ ok: true });
  });

  it('holds as opencode-model-not-listed when the configured model is not among otherwise-valid printed lines', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode/model-b\n' }),
      model: 'opencode/model-z',
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-model-not-listed' });
  });

  it("today's models-mismatch reason wins over the new model-not-listed reason when the printed list itself breaks today's provider rule", async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nanthropic/other-model\n' }),
      model: 'opencode/model-z',
    });

    expect(result).toEqual({ ok: false, reason: 'opencode-models-unverified' });
  });

  it("control: omitting model entirely never changes today's provider-only behaviour", async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\n' }),
    });

    expect(result).toEqual({ ok: true });
  });

  it('a configured opencode-go model is accepted once it is one of the printed lines, with { hasKey: true }', async () => {
    const { checkOpencodeModels } = await load();

    const result = checkOpencodeModels({
      exec: () => ({ status: 0, stdout: 'opencode/model-a\nopencode-go/kimi-k3\n' }),
      model: 'opencode-go/kimi-k3',
      hasKey: true,
    });

    expect(result).toEqual({ ok: true });
  });

  it('calls opencode models --standalone exactly as today, with a model configured', async () => {
    const { checkOpencodeModels } = await load();
    const calls: string[][] = [];

    checkOpencodeModels({
      exec: (argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: 'opencode/model-a\n' };
      },
      model: 'opencode/model-a',
    });

    expect(calls).toEqual([['opencode', 'models', '--standalone']]);
  });
});

describe('RP-603 — runOpencodeBeforeStartChecks forwards ports.model into the opencode-models check', () => {
  it('a configured ports.model not among the printed lines holds opencode-model-not-listed, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = { ...base, model: 'opencode/not-the-configured-one' };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result).toEqual({ ok: false, reason: 'opencode-model-not-listed' });
  });

  it('a configured ports.model that IS among the printed lines still passes', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    // passingPorts()'s own "opencode models --standalone" answer is exactly
    // 'opencode/model-a\n' — see that fixture above.
    const ports = { ...base, model: 'opencode/model-a' };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result).toEqual({ ok: true });
  });
});

describe('RP-680 — opencodeSystemWidePaths names exactly the seven measured paths, two of them per-account', () => {
  it('seven paths: the macOS/non-macOS own paths, and both clients at both managed-preferences locations (result 27)', async () => {
    const { opencodeSystemWidePaths } = await load();

    const paths = opencodeSystemWidePaths('runner-account');

    expect(paths).toHaveLength(7);
    expect(paths).toContain('/Library/Application Support/opencode');
    expect(paths).toContain('/Library/Application Support/ClaudeCode');
    expect(paths.filter((p: string) => p.includes('ai.opencode.managed.plist'))).toHaveLength(2);
    expect(paths.filter((p: string) => p.includes('com.anthropic.claudecode.plist'))).toHaveLength(
      2,
    );
    // Exactly one of each pair is scoped under the account name.
    expect(
      paths.filter(
        (p: string) => p.includes('ai.opencode.managed.plist') && p.includes('runner-account'),
      ),
    ).toHaveLength(1);
  });

  it('none existing passes; any one existing holds, and the per-account name comes from the account record, not USER', async () => {
    const { checkSystemWidePaths, opencodeSystemWidePaths } = await load();

    const passing = checkSystemWidePaths({ exists: () => false, accountName: 'runner-account' });
    expect(passing).toEqual({ ok: true });

    for (const target of opencodeSystemWidePaths('runner-account')) {
      const result = checkSystemWidePaths({
        exists: (p: string) => p === target,
        accountName: 'runner-account',
      });
      expect(result.ok, `target=${target}`).toBe(false);
    }
  });

  it('a managed-preferences path built under the per-account directory uses accountName, never process.env.USER', async () => {
    const { checkSystemWidePaths } = await load();
    const seenPaths: string[] = [];

    checkSystemWidePaths({
      exists: (p: string) => {
        seenPaths.push(p);
        return false;
      },
      // Deliberately different from whatever this test process's own USER is,
      // so a check that fell back to process.env.USER would look at a path
      // this test never named and the exists() probe above would log it.
      accountName: 'account-under-test-only',
    });

    const accountScoped = seenPaths.filter((p) => p.includes('account-under-test-only'));
    expect(accountScoped.length).toBeGreaterThan(0);
  });
});

describe('RP-680 — checkSystemWidePaths holds on each of the seven measured paths, named literally (independent oracle)', () => {
  const LITERAL_SYSTEM_WIDE_PATHS = [
    '/Library/Application Support/opencode',
    '/etc/opencode',
    '/Library/Managed Preferences/ai.opencode.managed.plist',
    '/Library/Managed Preferences/runner-account/ai.opencode.managed.plist',
    '/Library/Application Support/ClaudeCode',
    '/Library/Managed Preferences/com.anthropic.claudecode.plist',
    '/Library/Managed Preferences/runner-account/com.anthropic.claudecode.plist',
  ];

  it('has exactly these seven literal paths, written here rather than derived from production', () => {
    expect(LITERAL_SYSTEM_WIDE_PATHS).toHaveLength(7);
  });

  it('each literal path alone existing holds checkSystemWidePaths, one at a time', async () => {
    const { checkSystemWidePaths } = await load();

    for (const target of LITERAL_SYSTEM_WIDE_PATHS) {
      const result = checkSystemWidePaths({
        exists: (p: string) => p === target,
        accountName: 'runner-account',
      });
      expect(result.ok, `target=${target}`).toBe(false);
    }
  });

  it('none of the seven literal paths existing passes', async () => {
    const { checkSystemWidePaths } = await load();

    const result = checkSystemWidePaths({
      exists: (p: string) => LITERAL_SYSTEM_WIDE_PATHS.includes(p) === false && false,
      accountName: 'runner-account',
    });

    expect(result).toEqual({ ok: true });
  });
});

describe('RP-680 — checkCheckoutOpencodeTree holds on an extra, missing, or hash-mismatched file', () => {
  it('an exact match to the manifest passes', async () => {
    const { checkCheckoutOpencodeTree } = await load();

    const manifest = { '.opencode/plugins/rig-guard/index.js': 'aaa' };
    const result = checkCheckoutOpencodeTree({ manifest, actual: { ...manifest } });

    expect(result).toEqual({ ok: true });
  });

  it('an extra file not in the manifest holds', async () => {
    const { checkCheckoutOpencodeTree } = await load();

    const manifest = { '.opencode/plugins/rig-guard/index.js': 'aaa' };
    const result = checkCheckoutOpencodeTree({
      manifest,
      actual: { ...manifest, '.opencode/tool/custom.js': 'zzz' },
    });

    expect(result.ok).toBe(false);
  });

  it('a manifest entry missing from the checkout holds', async () => {
    const { checkCheckoutOpencodeTree } = await load();

    const manifest = {
      '.opencode/plugins/rig-guard/index.js': 'aaa',
      '.opencode/agent/review.md': 'bbb',
    };
    const result = checkCheckoutOpencodeTree({
      manifest,
      actual: { '.opencode/plugins/rig-guard/index.js': 'aaa' },
    });

    expect(result.ok).toBe(false);
  });

  it('a file whose hash differs from the manifest holds', async () => {
    const { checkCheckoutOpencodeTree } = await load();

    const manifest = { '.opencode/plugins/rig-guard/index.js': 'aaa' };
    const result = checkCheckoutOpencodeTree({
      manifest,
      actual: { '.opencode/plugins/rig-guard/index.js': 'different-hash' },
    });

    expect(result.ok).toBe(false);
  });
});

describe('RP-680 — checkWorktreeMatchesCheckout holds on any byte difference in the watched tree', () => {
  it('an identical worktree snapshot passes', async () => {
    const { checkWorktreeMatchesCheckout } = await load();

    const checkout = {
      '.opencode/plugins/rig-guard/index.js': 'aaa',
      '.claude/settings.json': 'bbb',
      '.claude/hooks/guard-bash.mjs': 'ccc',
    };
    const result = checkWorktreeMatchesCheckout({ checkout, worktree: { ...checkout } });

    expect(result).toEqual({ ok: true });
  });

  it('a differing guard script holds', async () => {
    const { checkWorktreeMatchesCheckout } = await load();

    const checkout = { '.claude/hooks/guard-bash.mjs': 'ccc' };
    const result = checkWorktreeMatchesCheckout({
      checkout,
      worktree: { '.claude/hooks/guard-bash.mjs': 'edited' },
    });

    expect(result.ok).toBe(false);
  });

  it('a differing module a guard script imports holds', async () => {
    const { checkWorktreeMatchesCheckout } = await load();

    const checkout = {
      '.claude/hooks/guard-bash.mjs': 'ccc',
      '.claude/scripts/lib/secrets.mjs': 'ddd',
    };
    const result = checkWorktreeMatchesCheckout({
      checkout,
      worktree: { ...checkout, '.claude/scripts/lib/secrets.mjs': 'edited' },
    });

    expect(result.ok).toBe(false);
  });

  it('a differing .claude/settings.json holds', async () => {
    const { checkWorktreeMatchesCheckout } = await load();

    const checkout = { '.claude/settings.json': 'bbb' };
    const result = checkWorktreeMatchesCheckout({
      checkout,
      worktree: { '.claude/settings.json': 'edited' },
    });

    expect(result.ok).toBe(false);
  });
});

// (this file's own header, and the production comment at
// opencode-dispatch.mjs's `readConfigSourceEntries`) — the `{directories,
// documents}` object this describe block used to assert was ACCEPTED was
// never a shape any probe measured; it was invented for an earlier set of
// fixtures. The measured shape is the array-of-{type,path} form the next
// describe block below exercises verbatim (probe7-H/J/K); this block now
// pins that the invented object shape holds, under every variation the old
// tests gave it, rather than being silently recognised as config-source
// data.
describe('RP-680 — checkConfigSources rejects the invented {directories, documents} object shape outright', () => {
  it('the exact three expected directories, in the invented object shape, holds rather than passing', async () => {
    const { checkConfigSources } = await load();

    const expectedDirs = ['/attempt/opencode-config', '/checkout/.opencode', '/worktree/.opencode'];
    const result = checkConfigSources({
      exec: () => ({
        status: 0,
        stdout: JSON.stringify({ directories: expectedDirs, documents: [] }),
      }),
      expectedDirs,
    });

    expect(result.ok).toBe(false);
  });

  it('the object shape with a configuration document present also holds', async () => {
    const { checkConfigSources } = await load();

    const expectedDirs = ['/attempt/opencode-config', '/checkout/.opencode', '/worktree/.opencode'];
    const result = checkConfigSources({
      exec: () => ({
        status: 0,
        stdout: JSON.stringify({
          directories: expectedDirs,
          documents: ['/checkout/opencode.jsonc'],
        }),
      }),
      expectedDirs,
    });

    expect(result.ok).toBe(false);
  });

  it('a nonzero exit or unparsable output holds', async () => {
    const { checkConfigSources } = await load();
    const expectedDirs = ['/a', '/b', '/c'];

    const nonzero = checkConfigSources({ exec: () => ({ status: 1, stdout: '' }), expectedDirs });
    expect(nonzero.ok).toBe(false);

    const unparsable = checkConfigSources({
      exec: () => ({ status: 0, stdout: 'not json' }),
      expectedDirs,
    });
    expect(unparsable.ok).toBe(false);
  });

  it('calls opencode debug config --standalone, even though its answer here holds', async () => {
    const { checkConfigSources } = await load();
    const calls: string[][] = [];
    const expectedDirs = ['/a', '/b', '/c'];

    checkConfigSources({
      exec: (argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: JSON.stringify({ directories: expectedDirs, documents: [] }) };
      },
      expectedDirs,
    });

    expect(calls).toEqual([['opencode', 'debug', 'config', '--standalone']]);
  });
});

// Measured shape: tools/experiments/rp680/raw/probe7-H/J/K — a top-level array
// of `{ type: 'directory' | 'document', path }`.
describe('RP-680 — checkConfigSources parses the measured array-of-{type,path} shape (probe7-H/J/K, verbatim)', () => {
  it('probe7-H verbatim — three directories, no document — passes when the three match expectedDirs', async () => {
    const { checkConfigSources } = await load();
    const expectedDirs = [
      '/fixture/xdg/config/opencode',
      '/fixture/checkout/.opencode',
      '/fixture/checkout/.claude/worktrees/att/.opencode',
    ];
    // Exactly probe7-H.config-sources.json, with <fixture> substituted.
    const probe7H = [
      { type: 'directory', path: '/fixture/xdg/config/opencode' },
      { type: 'directory', path: '/fixture/checkout/.opencode' },
      { type: 'directory', path: '/fixture/checkout/.claude/worktrees/att/.opencode' },
    ];

    const result = checkConfigSources({
      exec: () => ({ status: 0, stdout: JSON.stringify(probe7H) }),
      expectedDirs,
    });

    expect(result).toEqual({ ok: true });
  });

  it('probe7-K verbatim — an extra document and an extra directory beyond the checkout/worktree pair — holds', async () => {
    const { checkConfigSources } = await load();
    const expectedDirs = [
      '/fixture/xdg/config/opencode',
      '/fixture/checkout/.opencode',
      '/fixture/checkout/.claude/worktrees/att/.opencode',
    ];
    // Exactly probe7-K.config-sources.json, with <fixture> substituted.
    const probe7K = [
      { type: 'directory', path: '/fixture/xdg/config/opencode' },
      { type: 'document', path: '/fixture/extra.json', info: { mcp: {} } },
      { type: 'document', path: '/fixture/checkout/opencode.jsonc', info: {} },
      { type: 'directory', path: '/fixture/checkout/.opencode' },
      { type: 'directory', path: '/fixture/checkout/.claude/worktrees/att/.opencode' },
    ];

    const result = checkConfigSources({
      exec: () => ({ status: 0, stdout: JSON.stringify(probe7K) }),
      expectedDirs,
    });

    expect(result.ok).toBe(false);
  });

  it('probe7-J verbatim — an extra source directory with an MCP-server-bearing document — holds', async () => {
    const { checkConfigSources } = await load();
    const expectedDirs = ['/fixture2/xdgA/config/opencode', '/fixture2/.opencode'];
    // Exactly probe7-J.config-sources.json, with <fixture2> substituted.
    const probe7J = [
      { type: 'directory', path: '/fixture2/xdgA/config/opencode' },
      {
        type: 'document',
        path: '/fixture2/outer/nest/repo/opencode.json',
        info: { mcp: { servers: { 'probe-server': { type: 'local', command: ['node'] } } } },
      },
      { type: 'directory', path: '/fixture2/.opencode' },
      { type: 'directory', path: '/fixture2/outer/.opencode' },
      { type: 'directory', path: '/fixture2/outer/nest/repo/.opencode' },
    ];

    const result = checkConfigSources({
      exec: () => ({ status: 0, stdout: JSON.stringify(probe7J) }),
      expectedDirs,
    });

    expect(result.ok).toBe(false);
  });
});

describe('RP-680 — checkSessionEnvNames holds on any name outside the session allowlist', () => {
  it('the exact session environment passes', async () => {
    const { checkSessionEnvNames, OPENCODE_SESSION_ENV_NAMES } = await load();

    const env = Object.fromEntries(OPENCODE_SESSION_ENV_NAMES.map((name: string) => [name, 'x']));
    expect(checkSessionEnvNames(env)).toEqual({ ok: true });
  });

  it('one extra name holds', async () => {
    const { checkSessionEnvNames, OPENCODE_SESSION_ENV_NAMES } = await load();

    const env = Object.fromEntries(OPENCODE_SESSION_ENV_NAMES.map((name: string) => [name, 'x']));
    env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = '1';

    expect(checkSessionEnvNames(env).ok).toBe(false);
  });

  it('one missing name holds', async () => {
    const { checkSessionEnvNames, OPENCODE_SESSION_ENV_NAMES } = await load();

    const names = OPENCODE_SESSION_ENV_NAMES.filter((name: string) => name !== 'GIT_CONFIG_GLOBAL');
    const env = Object.fromEntries(names.map((name: string) => [name, 'x']));

    expect(checkSessionEnvNames(env).ok).toBe(false);
  });
});

describe('RP-683 — checkSessionEnvNames accepts exactly one extra name, OPENCODE_API_KEY, when a key is configured', () => {
  // Assembled at runtime, never a literal name/value pair, per this
  // repository's own credential scanner.
  const keyValue = ['fixture', 'opencode', 'key', 'value'].join('-');

  it('the closed names plus OPENCODE_API_KEY pass with { hasKey: true } only; neither side accepts it alone', async () => {
    const { checkSessionEnvNames, OPENCODE_SESSION_ENV_NAMES } = await load();

    const closedEnv = Object.fromEntries(
      OPENCODE_SESSION_ENV_NAMES.map((name: string) => [name, 'x']),
    );
    const withKey: Record<string, string> = { ...closedEnv };
    withKey.OPENCODE_API_KEY = keyValue;

    expect(checkSessionEnvNames(withKey, { hasKey: true })).toEqual({ ok: true });
    expect(checkSessionEnvNames(withKey).ok).toBe(false);
    // hasKey: true with the key's own name missing is still a mismatch.
    expect(checkSessionEnvNames(closedEnv, { hasKey: true }).ok).toBe(false);
  });

  it('a second, unrelated extra name alongside OPENCODE_API_KEY still holds even with { hasKey: true }', async () => {
    const { checkSessionEnvNames, OPENCODE_SESSION_ENV_NAMES } = await load();

    const closedEnv = Object.fromEntries(
      OPENCODE_SESSION_ENV_NAMES.map((name: string) => [name, 'x']),
    );
    const withExtra: Record<string, string> = { ...closedEnv, EXTRA_NAME: 'x' };
    withExtra.OPENCODE_API_KEY = keyValue;

    const result = checkSessionEnvNames(withExtra, { hasKey: true });

    expect(result.ok).toBe(false);
  });
});

/**
 * A ports bundle every check in `runOpencodeBeforeStartChecks` passes with.
 * The config-source answer is the MEASURED array-of-{type,path} shape
 * (probe7-H/J/K) — the invented `{directories, documents}` object
 * shape is no longer a recognised answer at all (see the describe block
 * above that rejects it).
 */
const passingPorts = () => {
  const expectedDirs = ['/attempt/opencode-config', '/checkout/.opencode', '/worktree/.opencode'];
  return {
    host: { platform: 'darwin', arch: 'arm64' },
    exec: (argv: string[]) => {
      const joined = argv.join(' ');
      if (joined === 'opencode --version --standalone')
        return { status: 0, stdout: 'opencode v2.5.1\n' };
      if (joined === 'opencode auth list --standalone') {
        return { status: 0, stdout: 'No authenticated integrations\n' };
      }
      if (joined === 'opencode models --standalone')
        return { status: 0, stdout: 'opencode/model-a\n' };
      if (joined === 'opencode debug config --standalone') {
        return {
          status: 0,
          stdout: JSON.stringify(expectedDirs.map((dir) => ({ type: 'directory', path: dir }))),
        };
      }
      throw new Error(`unexpected exec: ${joined}`);
    },
    exists: () => false,
    accountName: 'runner-account',
    checkoutManifest: { '.opencode/plugins/rig-guard/index.js': 'aaa' },
    checkoutActual: { '.opencode/plugins/rig-guard/index.js': 'aaa' },
    checkoutSnapshot: {
      '.opencode/plugins/rig-guard/index.js': 'aaa',
      '.claude/settings.json': 'bbb',
    },
    worktreeSnapshot: {
      '.opencode/plugins/rig-guard/index.js': 'aaa',
      '.claude/settings.json': 'bbb',
    },
    expectedConfigDirs: expectedDirs,
    sessionEnv: {
      PATH: 'x',
      TMPDIR: 'x',
      LANG: 'x',
      USER: 'x',
      HOME: 'x',
      XDG_CONFIG_HOME: 'x',
      XDG_DATA_HOME: 'x',
      XDG_STATE_HOME: 'x',
      XDG_CACHE_HOME: 'x',
      RIG_RUN_DIR: 'x',
      RIG_OPENCODE_ATTEMPT_DIR: 'x',
      GIT_CONFIG_GLOBAL: 'x',
    },
  };
};

describe('RP-680 — runOpencodeBeforeStartChecks holds on each check failing alone, naming which one, before any session starts', () => {
  it('a fully passing ports bundle passes', async () => {
    const { runOpencodeBeforeStartChecks } = await load();

    const result = await runOpencodeBeforeStartChecks(passingPorts());

    expect(result).toEqual({ ok: true });
  });

  it('a host other than darwin/arm64 holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();

    const ports = { ...passingPorts(), host: { platform: 'linux', arch: 'arm64' } };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a failing version check holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      exec: (argv: string[]) =>
        argv.join(' ') === 'opencode --version --standalone'
          ? { status: 1, stdout: '' }
          : base.exec(argv),
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a system-wide path existing holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks, opencodeSystemWidePaths } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      exists: (p: string) => p === opencodeSystemWidePaths(base.accountName)[0],
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a checkout tree with an extra file holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      checkoutActual: { ...base.checkoutActual, '.opencode/tool/custom.js': 'zzz' },
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a config-sources answer naming an extra directory holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      exec: (argv: string[]) =>
        argv.join(' ') === 'opencode debug config --standalone'
          ? {
              status: 0,
              stdout: JSON.stringify(
                [...base.expectedConfigDirs, '/Users/operator/.config/opencode'].map((dir) => ({
                  type: 'directory',
                  path: dir,
                })),
              ),
            }
          : base.exec(argv),
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a failing auth check holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      exec: (argv: string[]) =>
        argv.join(' ') === 'opencode auth list --standalone'
          ? { status: 0, stdout: 'anthropic   logged in\n' }
          : base.exec(argv),
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a failing models check holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      exec: (argv: string[]) =>
        argv.join(' ') === 'opencode models --standalone'
          ? { status: 0, stdout: '' }
          : base.exec(argv),
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a worktree whose guarded paths differ from the checkout holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      worktreeSnapshot: { ...base.worktreeSnapshot, '.claude/settings.json': 'edited-in-worktree' },
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('a session environment carrying an unlisted name holds, with every other check still passing', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();

    const ports = {
      ...base,
      sessionEnv: { ...base.sessionEnv, OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1' },
    };
    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result.ok).toBe(false);
  });

  it('the session not starting means no exec call is a `opencode run` invocation when a before-start check holds', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();
    const calls: string[][] = [];

    const ports = {
      ...base,
      exec: (argv: string[]) => {
        calls.push(argv);
        if (argv.join(' ') === 'opencode --version --standalone') return { status: 1, stdout: '' };
        return base.exec(argv);
      },
    };
    await runOpencodeBeforeStartChecks(ports);

    expect(calls.some((call) => call[0] === 'opencode' && call[1] === 'run')).toBe(false);
  });
});

describe('RP-689 — a SIGTERM always outranks the before-start check it meets, whatever that check decides', () => {
  it('a signal already set at entry outranks a failing host check, and nothing is executed', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();
    const execCalls: string[] = [];
    const ports = {
      ...base,
      host: { platform: 'linux', arch: 'arm64' },
      exec: (argv: string[]) => {
        execCalls.push(argv.join(' '));
        return base.exec(argv);
      },
      signal: { terminated: true },
    };

    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm-before-run' });
    // No later step ran either — not even the first real exec call.
    expect(execCalls).toEqual([]);
  });

  it('a SIGTERM observed exactly when a BLOCKING step fails overrides that step\u2019s own failure reason', async () => {
    const { runOpencodeBeforeStartChecks } = await load();
    const base = passingPorts();
    const signal: { terminated: boolean } = { terminated: false };
    const execCalls: string[] = [];
    const ports = {
      ...base,
      signal,
      exec: (argv: string[]) => {
        const joined = argv.join(' ');
        execCalls.push(joined);
        if (joined === 'opencode --version --standalone') {
          // The signal becomes true as part of THIS call failing — never
          // before it, and never through a later, separate check.
          signal.terminated = true;
          return { status: 1, stdout: '' };
        }
        return base.exec(argv);
      },
    };

    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm-before-run' });
    // No later check (auth, models, config-sources) ever ran.
    expect(execCalls).toEqual(['opencode --version --standalone']);
  });

  it('a SIGTERM observed exactly when a NON-blocking step fails (system-wide-paths) overrides that step\u2019s own failure reason, and no exec call ever happens', async () => {
    const { runOpencodeBeforeStartChecks, opencodeSystemWidePaths } = await load();
    const base = passingPorts();
    const signal: { terminated: boolean } = { terminated: false };
    const firstSystemPath = opencodeSystemWidePaths(base.accountName)[0];
    const execCalls: string[] = [];
    const ports = {
      ...base,
      signal,
      exists: (p: string) => {
        if (p === firstSystemPath) {
          signal.terminated = true;
          return true; // this path "exists" — checkSystemWidePaths would fail on it alone.
        }
        return false;
      },
      exec: (argv: string[]) => {
        execCalls.push(argv.join(' '));
        return base.exec(argv);
      },
    };

    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm-before-run' });
    // checkout-opencode-tree/worktree-match/session-env-names have no exec
    // call of their own; this proves none of the exec-based checks further
    // down the list ever ran either.
    expect(execCalls).toEqual([]);
  });

  it('a SIGTERM flipped during a NON-blocking step that itself PASSES still stops the next check from running', async () => {
    const { runOpencodeBeforeStartChecks, opencodeSystemWidePaths } = await load();
    const base = passingPorts();
    const signal: { terminated: boolean } = { terminated: false };
    const lastSystemPath = opencodeSystemWidePaths(base.accountName).slice(-1)[0];
    const ports = {
      ...base,
      signal,
      // Every path "does not exist" — checkSystemWidePaths itself PASSES —
      // but the LAST path checked flips the signal as a side effect.
      exists: (p: string) => {
        if (p === lastSystemPath) signal.terminated = true;
        return false;
      },
      // If the NEXT check (checkout-opencode-tree) were wrongly allowed to
      // run, it would fail with its OWN distinct reason, proving it ran.
      checkoutActual: { ...base.checkoutActual, '.opencode/tool/custom.js': 'zzz' },
    };

    const result = await runOpencodeBeforeStartChecks(ports);

    expect(result).toEqual({ ok: false, reason: 'opencode-sigterm-before-run' });
  });
});
