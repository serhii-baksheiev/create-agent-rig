import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/commands/init.js';
import type { InitOptions, InitResult } from '../src/commands/init.js';
import { applyUpgrade, planUpgrade } from '../src/commands/upgrade.js';
import type { UpgradePlan, UpgradeVerdict } from '../src/commands/upgrade.js';
import type { HashHistory } from '../src/lib/history.js';
import type { RigProject } from '../src/lib/manifest.js';
import { projectRoleRouting } from '../src/lib/role-routing.js';
import { skipUnless } from '../../../test/helpers/env.js';
import { removeFixture } from '../../../test/helpers/remove-fixture.js';

/**
 * `init` and `upgrade` put a project's `.claude/subagent-routing.json` into
 * its agent files. Expected values are written by hand, and no fixture pin
 * equals the release pin.
 */

const ROUTING_REL = '.claude/subagent-routing.json';
const MANIFEST_REL = '.claude/.rig-manifest.json';
const CODE_REVIEWER_MD = '.claude/agents/code-reviewer.md';
const CODE_REVIEWER_TOML = '.codex/agents/code-reviewer.toml';
const SECURITY_SCANNER_MD = '.claude/agents/security-scanner.md';
const SECURITY_SCANNER_TOML = '.codex/agents/security-scanner.toml';

// Release pins (templates/agent-os/subagent-routing.json), copied here by
// hand so a change to that table cannot silently widen what this file
// actually proves.
const RELEASE_CLAUDE_MODEL = 'claude-opus-5-5';
const RELEASE_CLAUDE_EFFORT = 'high';
const RELEASE_CODEX_MODEL = 'gpt-6-sol';
const RELEASE_CODEX_EFFORT = 'high';

// The project's own choice — valid, but never equal to the release pin above.
const PROJECT_CLAUDE_MODEL = 'claude-sonnet-5';
const PROJECT_CLAUDE_EFFORT = 'low';
const PROJECT_CODEX_MODEL = 'gpt-5.6-terra';
const PROJECT_CODEX_EFFORT = 'medium';

const ROUTING_SINGLE = {
  roles: {
    'code-reviewer': {
      claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT },
      codex: { model: PROJECT_CODEX_MODEL, effort: PROJECT_CODEX_EFFORT },
    },
  },
};

const ROUTING_DOUBLE = {
  roles: {
    'code-reviewer': {
      claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT },
      codex: { model: PROJECT_CODEX_MODEL, effort: PROJECT_CODEX_EFFORT },
    },
    'security-scanner': {
      claude: { model: PROJECT_CLAUDE_MODEL, effort: 'xhigh' },
      codex: { model: PROJECT_CODEX_MODEL, effort: 'low' },
    },
  },
};

const ROUTING_DOUBLE_MINUS_CODE_REVIEWER = {
  roles: {
    'security-scanner': {
      claude: { model: PROJECT_CLAUDE_MODEL, effort: 'xhigh' },
      codex: { model: PROJECT_CODEX_MODEL, effort: 'low' },
    },
  },
};

const ROUTING_EXECUTOR_ONLY = {
  schemaVersion: 2,
  roles: {
    executor: { opencode: { model: 'acme/model-x', vendor: 'acme' } },
  },
};

type Mode = 'init' | 'upgrade';

const emptyHistory: HashHistory = { versions: [], files: {} };

let repos: string[];

beforeEach(() => {
  repos = [];
});

afterEach(async () => {
  await Promise.all(repos.map((repo) => removeFixture(repo)));
});

async function newRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'caf-role-routing-projection-'));
  repos.push(dir);
  return dir;
}

const abs = (root: string, rel: string): string => path.join(root, ...rel.split('/'));
const read = (root: string, rel: string): Promise<string> => readFile(abs(root, rel), 'utf8');
const write = async (root: string, rel: string, content: string): Promise<void> => {
  await mkdir(path.dirname(abs(root, rel)), { recursive: true });
  await writeFile(abs(root, rel), content);
};
const writeJSON = (root: string, rel: string, value: unknown): Promise<void> =>
  write(root, rel, `${JSON.stringify(value, null, 2)}\n`);

const verdictFor = (plan: UpgradePlan, rel: string): UpgradeVerdict | undefined =>
  plan.actions.find((a) => a.rel === rel)?.verdict;

// Every repo in this file installs under this SAME project identity,
// regardless of its (randomly suffixed) temp-directory name — otherwise two
// installs would differ by the substituted project name alone, and a
// tree-content comparison between them would find a difference that has
// nothing to do with role routing.
const FIXTURE_PROJECT: RigProject = {
  name: 'caf-fixture',
  scope: 'caf-fixture',
  region: 'local',
};

const install = (repo: string, options: InitOptions = {}): Promise<InitResult> =>
  initProject(repo, { project: FIXTURE_PROJECT, ...options });

/** Install the rig, with `routing` already in place before the write (the `init` path) or added afterward and projected by `upgrade`. */
async function installWithRouting(repo: string, mode: Mode, routing: unknown): Promise<void> {
  if (mode === 'init') {
    await writeJSON(repo, ROUTING_REL, routing);
    await install(repo);
  } else {
    await install(repo);
    await writeJSON(repo, ROUTING_REL, routing);
    const plan = await planUpgrade(repo, { history: emptyHistory });
    await applyUpgrade(repo, plan);
  }
}

/** Every regular file in `root`, keyed by its POSIX-style relative path. */
async function treeContents(root: string): Promise<Map<string, Buffer>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const map = new Map<string, Buffer>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const rel = path
      .relative(root, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join('/');
    map.set(rel, await readFile(path.join(root, rel)));
  }
  return map;
}

// Plain string-level edits of a known baseline, never a parse of the file —
// written by hand so the "expected" value is independent of any projection
// code.
const withClaudeRoute = (text: string, model: string, effort: string): string =>
  text.replace(/^model: .*$/m, `model: ${model}`).replace(/^effort: .*$/m, `effort: ${effort}`);
const withCodexRoute = (text: string, model: string, effort: string): string =>
  text
    .replace(/^model = ".*"$/m, `model = "${model}"`)
    .replace(/^model_reasoning_effort = ".*"$/m, `model_reasoning_effort = "${effort}"`);

for (const mode of ['init', 'upgrade'] as const) {
  describe(`role routing projection via ${mode}`, () => {
    let plain: string;
    let withFile: string;

    beforeEach(async () => {
      plain = await newRepo();
      withFile = await newRepo();
      await install(plain);
      await installWithRouting(withFile, mode, ROUTING_SINGLE);
    });

    it('claim 1: projects exactly the project Claude model and effort into frontmatter, changing nothing else in the file', async () => {
      const baseline = await read(plain, CODE_REVIEWER_MD);
      // Sanity on the assumption this test rests on: the release pin really
      // is what this file expects it to be, so a changed release table fails
      // this line rather than silently weakening the test below.
      expect(baseline).toContain(`model: ${RELEASE_CLAUDE_MODEL}`);
      expect(baseline).toContain(`effort: ${RELEASE_CLAUDE_EFFORT}`);

      const expected = withClaudeRoute(baseline, PROJECT_CLAUDE_MODEL, PROJECT_CLAUDE_EFFORT);
      expect(expected).not.toBe(baseline); // the fixture actually changed something
      expect(await read(withFile, CODE_REVIEWER_MD)).toBe(expected);
    });

    it('claim 2: projects exactly the project Codex model and effort into the TOML columns, changing nothing else in the file', async () => {
      const baseline = await read(plain, CODE_REVIEWER_TOML);
      expect(baseline).toContain(`model = "${RELEASE_CODEX_MODEL}"`);
      expect(baseline).toContain(`model_reasoning_effort = "${RELEASE_CODEX_EFFORT}"`);

      const expected = withCodexRoute(baseline, PROJECT_CODEX_MODEL, PROJECT_CODEX_EFFORT);
      expect(expected).not.toBe(baseline);
      expect(await read(withFile, CODE_REVIEWER_TOML)).toBe(expected);
    });

    it('claim 3: every other installed file is byte-identical to an install without the project file; an omitted role keeps the release pins', async () => {
      const plainTree = await treeContents(plain);
      const fileTree = await treeContents(withFile);
      fileTree.delete(ROUTING_REL);

      expect([...fileTree.keys()].sort()).toEqual([...plainTree.keys()].sort());

      // The manifest records what was written, so exactly these two hashes differ.
      const routed = [CODE_REVIEWER_MD, CODE_REVIEWER_TOML];
      const manifestOf = (tree: Map<string, Buffer>) =>
        JSON.parse(tree.get(MANIFEST_REL)!.toString('utf8')) as { files: Record<string, string> };
      const expected = manifestOf(plainTree);
      for (const rel of routed) {
        expected.files[rel] = createHash('sha256').update(fileTree.get(rel)!).digest('hex');
      }
      expect(manifestOf(fileTree)).toEqual(expected);

      const changed = new Set([...routed, MANIFEST_REL]);
      for (const [rel, bytes] of plainTree) {
        if (changed.has(rel)) continue;
        expect(fileTree.get(rel)?.equals(bytes), rel).toBe(true);
      }
      // Explicitly: an omitted role (every routed role but code-reviewer)
      // keeps the release pins, byte for byte.
      expect(await read(withFile, SECURITY_SCANNER_MD)).toBe(
        await read(plain, SECURITY_SCANNER_MD),
      );
      expect(await read(withFile, SECURITY_SCANNER_TOML)).toBe(
        await read(plain, SECURITY_SCANNER_TOML),
      );
    });

    it('claim 9: an executor role in the file changes no agent file', async () => {
      const executorRepo = await newRepo();
      await installWithRouting(executorRepo, mode, ROUTING_EXECUTOR_ONLY);

      const plainTree = await treeContents(plain);
      const executorTree = await treeContents(executorRepo);
      executorTree.delete(ROUTING_REL);

      expect([...executorTree.keys()].sort()).toEqual([...plainTree.keys()].sort());
      for (const [rel, bytes] of plainTree) {
        expect(executorTree.get(rel)?.equals(bytes), rel).toBe(true);
      }
    });
  });
}

describe('claim 4: without a project file, init and upgrade are unaffected', () => {
  it('a plain install, re-planned with nothing changed, reports every file unchanged', async () => {
    const repo = await newRepo();
    await install(repo);
    const plan = await planUpgrade(repo, { history: emptyHistory });
    for (const action of plan.actions) {
      expect(action.verdict, action.rel).toBe('unchanged');
    }
    const result = await applyUpgrade(repo, plan);
    expect(result.written).toEqual([]);
  });
});

describe('claim 7: the routing file itself is never written or changed by this rig', () => {
  it('init never creates .claude/subagent-routing.json', async () => {
    const repo = await newRepo();
    await install(repo);
    await expect(readFile(abs(repo, ROUTING_REL))).rejects.toThrow();
  });

  it('init leaves a pre-existing routing file byte-for-byte untouched', async () => {
    const repo = await newRepo();
    const raw = `${JSON.stringify(ROUTING_SINGLE, null, 2)}\n`;
    await write(repo, ROUTING_REL, raw);
    await install(repo);
    expect(await read(repo, ROUTING_REL)).toBe(raw);
  });

  it('upgrade leaves the routing file byte-for-byte untouched', async () => {
    const repo = await newRepo();
    await install(repo);
    const raw = `${JSON.stringify(ROUTING_SINGLE, null, 2)}\n`;
    await write(repo, ROUTING_REL, raw);
    const plan = await planUpgrade(repo, { history: emptyHistory });
    await applyUpgrade(repo, plan);
    expect(await read(repo, ROUTING_REL)).toBe(raw);
  });
});

describe('claim 5: a hand-edited agent file is kept and reported as a conflict, routing or not', () => {
  it('upgrade keeps the hand-edited file even though the routing file names a different model for it', async () => {
    const repo = await newRepo();
    await install(repo);
    const edited = `${await read(repo, CODE_REVIEWER_MD)}\nA project-specific note.\n`;
    await write(repo, CODE_REVIEWER_MD, edited);
    await writeJSON(repo, ROUTING_REL, ROUTING_SINGLE);

    const plan = await planUpgrade(repo, { history: emptyHistory });
    expect(verdictFor(plan, CODE_REVIEWER_MD)).toBe('conflict');
    const action = plan.actions.find((a) => a.rel === CODE_REVIEWER_MD);
    expect(action?.reason).toBeTruthy();

    await applyUpgrade(repo, plan);
    expect(await read(repo, CODE_REVIEWER_MD)).toBe(edited);
  });

  it('upgrade keeps the hand-edited Codex definition even though the routing file names a different model for it', async () => {
    const repo = await newRepo();
    await install(repo);
    const edited = `${await read(repo, CODE_REVIEWER_TOML)}\n# a project-specific note\n`;
    await write(repo, CODE_REVIEWER_TOML, edited);
    await writeJSON(repo, ROUTING_REL, ROUTING_SINGLE);

    const plan = await planUpgrade(repo, { history: emptyHistory });
    expect(verdictFor(plan, CODE_REVIEWER_TOML)).toBe('conflict');

    await applyUpgrade(repo, plan);
    expect(await read(repo, CODE_REVIEWER_TOML)).toBe(edited);
  });
});

describe('claim 8: the projection is stable, and removing a role restores the release pins', () => {
  it('a second upgrade with nothing changed writes nothing', async () => {
    const repo = await newRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, ROUTING_SINGLE);

    const plan1 = await planUpgrade(repo, { history: emptyHistory });
    expect(verdictFor(plan1, CODE_REVIEWER_MD)).toBe('update');
    expect(verdictFor(plan1, CODE_REVIEWER_TOML)).toBe('update');
    await applyUpgrade(repo, plan1);

    const plan2 = await planUpgrade(repo, { history: emptyHistory });
    for (const action of plan2.actions) {
      expect(action.verdict, action.rel).toBe('unchanged');
    }
    const result2 = await applyUpgrade(repo, plan2);
    expect(result2.written).toEqual([]);
  });

  it('removing a role from the file restores the release pins on an untouched agent file', async () => {
    const repo = await newRepo();
    const releaseMd = await (async () => {
      const reference = await newRepo();
      await install(reference);
      return read(reference, CODE_REVIEWER_MD);
    })();
    const releaseToml = await (async () => {
      const reference = await newRepo();
      await install(reference);
      return read(reference, CODE_REVIEWER_TOML);
    })();

    await install(repo);
    await writeJSON(repo, ROUTING_REL, ROUTING_DOUBLE);
    const plan1 = await planUpgrade(repo, { history: emptyHistory });
    await applyUpgrade(repo, plan1);
    // Routed away from the release pin, as claim 1/2 already prove.
    expect(await read(repo, CODE_REVIEWER_MD)).not.toBe(releaseMd);

    await writeJSON(repo, ROUTING_REL, ROUTING_DOUBLE_MINUS_CODE_REVIEWER);
    const plan2 = await planUpgrade(repo, { history: emptyHistory });
    expect(verdictFor(plan2, CODE_REVIEWER_MD)).toBe('update');
    expect(verdictFor(plan2, CODE_REVIEWER_TOML)).toBe('update');
    await applyUpgrade(repo, plan2);

    expect(await read(repo, CODE_REVIEWER_MD)).toBe(releaseMd);
    expect(await read(repo, CODE_REVIEWER_TOML)).toBe(releaseToml);
    // security-scanner stays routed — only the removed role reverted.
    expect(verdictFor(plan2, SECURITY_SCANNER_MD)).not.toBe('update');
  });
});

describe('claim 6: an invalid project file stops init and upgrade before any file is written, naming the problem', () => {
  type Setup = (repo: string) => Promise<void>;

  // [name, problem code, setup] — each fixture is wrong in exactly one way.
  const scenarios: Array<[string, string, Setup]> = [
    ['invalid JSON', 'not-json', (repo) => write(repo, ROUTING_REL, '{ not json')],
    [
      'an unknown top-level key',
      'unknown-key',
      (repo) =>
        writeJSON(repo, ROUTING_REL, {
          roles: { 'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: 'low' } } },
          mysteryField: true,
        }),
    ],
    [
      'an unknown Claude model',
      'unknown-model',
      (repo) =>
        writeJSON(repo, ROUTING_REL, {
          roles: {
            'prose-reviewer': { claude: { model: 'claude-unheard-of-1', effort: 'high' } },
          },
        }),
    ],
    [
      'a role the schema does not support',
      'not-supported',
      (repo) =>
        writeJSON(repo, ROUTING_REL, {
          roles: { controller: { claude: { model: RELEASE_CLAUDE_MODEL, effort: 'high' } } },
        }),
    ],
    [
      'an oversized file',
      'too-large',
      // Deliberately invalid JSON padding, as in the slice-1 reader's own
      // fixture: if size were checked only after an attempted parse, this
      // would surface as `not-json` instead.
      (repo) => write(repo, ROUTING_REL, `{${'a'.repeat(64 * 1024 + 1)}`),
    ],
  ];

  async function expectRefusal(mode: Mode, setup: Setup, codeSubstring: string): Promise<void> {
    const repo = await newRepo();
    if (mode === 'upgrade') {
      await install(repo);
    }
    await setup(repo);
    const before = await treeContents(repo);

    if (mode === 'init') {
      await expect(install(repo)).rejects.toThrow(new RegExp(codeSubstring, 'i'));
    } else {
      await expect(planUpgrade(repo, { history: emptyHistory })).rejects.toThrow(
        new RegExp(codeSubstring, 'i'),
      );
    }

    const after = await treeContents(repo);
    expect([...after.keys()].sort(), 'no file should have been added or removed').toEqual(
      [...before.keys()].sort(),
    );
    for (const [rel, bytes] of before) {
      expect(after.get(rel)?.equals(bytes), `${rel} should be untouched`).toBe(true);
    }
  }

  for (const mode of ['init', 'upgrade'] as const) {
    describe(`via ${mode}`, () => {
      it.each(scenarios)('refuses %s, naming %s', async (_name, code, setup) => {
        await expectRefusal(mode, setup, code);
      });

      it('refuses a symlink in place of the file, regardless of what it points to', async () => {
        const setup: Setup = async (repo) => {
          await writeJSON(repo, 'elsewhere/good-routing.json', ROUTING_SINGLE);
          await mkdir(path.dirname(abs(repo, ROUTING_REL)), { recursive: true });
          await symlink(abs(repo, 'elsewhere/good-routing.json'), abs(repo, ROUTING_REL));
        };
        await expectRefusal(mode, setup, 'symlink');
      });

      it('never puts a raw control character from the file into the error message', async () => {
        const repo = await newRepo();
        if (mode === 'upgrade') {
          await install(repo);
        }
        const control = '\u0001';
        await writeJSON(repo, ROUTING_REL, {
          roles: {
            [`bad-role-${control}-name`]: {
              claude: { model: RELEASE_CLAUDE_MODEL, effort: 'high' },
            },
          },
        });

        let didThrow = false;
        let message = '';
        try {
          if (mode === 'init') {
            await install(repo);
          } else {
            await planUpgrade(repo, { history: emptyHistory });
          }
        } catch (error) {
          didThrow = true;
          message = (error as Error).message;
        }
        expect(didThrow, 'expected the invalid project file to be refused').toBe(true);
        // eslint-disable-next-line no-control-regex
        expect(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(message)).toBe(false);
      });
    });
  }
});

describe('projectRoleRouting on rendered files', () => {
  const MD = '---\nname: x\nmodel: a\neffort: high\n---\nbody\n';
  const TOML = 'model = "a"\nmodel_reasoning_effort = "high"\n';
  const claude = { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT };
  const codex = { model: PROJECT_CODEX_MODEL, effort: PROJECT_CODEX_EFFORT };

  const project = async (role: object, files: Record<string, string>) => {
    const repo = await newRepo();
    await writeJSON(repo, ROUTING_REL, { schemaVersion: 2, roles: { 'code-reviewer': role } });
    const contents = new Map(Object.entries(files));
    await projectRoleRouting(repo, contents);
    return Object.fromEntries(contents);
  };
  const failure = async (repo: string) =>
    projectRoleRouting(repo, new Map()).then(
      () => 'no error',
      (error: Error) => `${error.constructor.name}: ${error.message}`,
    );

  it('changes only the harness the role names, and only a file that is there', async () => {
    const both = { [CODE_REVIEWER_MD]: MD, [CODE_REVIEWER_TOML]: TOML };
    const newMd = MD.replace('model: a', `model: ${claude.model}`).replace('high', claude.effort);
    const newToml = `model = "${codex.model}"\nmodel_reasoning_effort = "${codex.effort}"\n`;
    expect(await project({ claude }, both)).toEqual({ ...both, [CODE_REVIEWER_MD]: newMd });
    expect(await project({ codex }, both)).toEqual({ ...both, [CODE_REVIEWER_TOML]: newToml });
    expect(await project({ claude, codex }, {})).toEqual({});
  });

  it.each([
    ['no model line', MD.replace('model: a\n', ''), 'model: .*$, found 0'],
    ['two model lines', `${MD}model: b\n`, 'model: .*$, found 2'],
    ['no effort line', MD.replace('effort: high\n', ''), 'effort: .*$, found 0'],
  ])('refuses an agent file with %s', async (_name, text, found) => {
    await expect(project({ claude }, { [CODE_REVIEWER_MD]: text })).rejects.toThrow(
      `refusing to project ${CODE_REVIEWER_MD}: expected exactly one line matching ^${found}`,
    );
  });

  it.each(['model', 'model_reasoning_effort'])(
    'replaces only a whole %s line of a Codex file, even an empty one',
    async (key) => {
      const near = [`x${key} = "n"`, `${key} = "n" #`, `${key} = n"`, `${key} = "n`].join('\n');
      const line = new RegExp(`^${key} = .*$`, 'm');
      const file = (value: string) => `${TOML.replace(line, `${key} = "${value}"`)}${near}\n`;
      const other = key === 'model' ? 'model_reasoning_effort' : 'model';
      const values = { model: codex.model, model_reasoning_effort: codex.effort };
      const wanted = file(values[key as keyof typeof values]).replace(
        new RegExp(`^${other} = .*$`, 'm'),
        `${other} = "${values[other]}"`,
      );
      expect(await project({ codex }, { [CODE_REVIEWER_TOML]: file('') })).toEqual({
        [CODE_REVIEWER_TOML]: wanted,
      });
    },
  );

  it('says why a file could not be read', async () => {
    const repo = await newRepo();
    expect(await failure(repo)).toBe('no error');
    await mkdir(abs(repo, ROUTING_REL), { recursive: true });
    expect(await failure(repo)).toBe(
      `RoleRoutingError: refusing to read ${ROUTING_REL}: not a regular file`,
    );

    const large = await newRepo();
    await mkdir(abs(large, '.claude'));
    await writeFile(abs(large, ROUTING_REL), ' '.repeat(128 * 1024 + 1));
    expect(await failure(large)).toBe(
      `RoleRoutingError: unable to read ${ROUTING_REL}: not a regular file, too large, or outside the repository`,
    );
  });

  it('an unreadable path is not an absent file', async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'Windows reports a file used as a directory as a missing path',
    );
    const repo = await newRepo();
    await writeFile(abs(repo, '.claude'), '');
    expect(await failure(repo)).toBe(`RoleRoutingError: unable to read ${ROUTING_REL}: ENOTDIR`);
  });

  it('gives every problem and every unknown model, in full', async () => {
    const repo = await newRepo();
    await writeJSON(repo, ROUTING_REL, { roles: {}, extra: 1 });
    expect(await failure(repo)).toBe(
      `RoleRoutingError: invalid ${ROUTING_REL}: unknown-key: unknown top-level key: extra (extra); empty: the file declares no roles (roles)`,
    );
    await write(repo, ROUTING_REL, '[]');
    expect(await failure(repo)).toBe(
      `RoleRoutingError: invalid ${ROUTING_REL}: not-an-object: the file is not a JSON object`,
    );
    const unknown = { claude: { model: 'claude-new', effort: 'high' } };
    await writeJSON(repo, ROUTING_REL, {
      roles: { 'code-reviewer': unknown, 'test-writer': unknown },
    });
    expect(await failure(repo)).toBe(
      `RoleRoutingError: invalid ${ROUTING_REL}: unknown-model: code-reviewer: claude-new, test-writer: claude-new`,
    );
  });

  it('names the place of each problem', async () => {
    await expect(project({ claude: { ...claude, effort: 'huge' } }, {})).rejects.toThrow(
      /^invalid \.claude\/subagent-routing\.json: \S+: .+ \(\S*code-reviewer\S*\)$/,
    );
  });
});
