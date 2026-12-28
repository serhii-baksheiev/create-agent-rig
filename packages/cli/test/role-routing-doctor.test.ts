import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../src/commands/doctor.js';
import { initProject } from '../src/commands/init.js';
import type { InitOptions, InitResult } from '../src/commands/init.js';
import type { RigProject } from '../src/lib/manifest.js';
import type { ProviderProcessResult } from '../src/integrations/spawn.js';
import { removeFixture } from '../../../test/helpers/remove-fixture.js';

/**
 * `doctor` on `.claude/subagent-routing.json`: the effective role table and
 * the records `role-routing` and `role-independence`. Release values are
 * copied by hand, never read through the code under test.
 */

// Copied by hand from templates/agent-os/subagent-routing.json.
const ROUTED_ROLE_ORDER = [
  'test-writer',
  'implementation-agent',
  'prose-reviewer',
  'code-reviewer',
  'security-scanner',
  'failure-diagnostician',
] as const;

const RELEASE: Record<(typeof ROUTED_ROLE_ORDER)[number], { claude: Route; codex: Route }> = {
  'test-writer': {
    claude: { model: 'claude-sonnet-5', effort: 'high' },
    codex: { model: 'gpt-5.6-terra', effort: 'high' },
  },
  'implementation-agent': {
    claude: { model: 'claude-sonnet-5', effort: 'high' },
    codex: { model: 'gpt-5.6-terra', effort: 'high' },
  },
  'prose-reviewer': {
    claude: { model: 'claude-sonnet-5', effort: 'high' },
    codex: { model: 'gpt-5.6-terra', effort: 'high' },
  },
  'code-reviewer': {
    claude: { model: 'claude-opus-5-5', effort: 'high' },
    codex: { model: 'gpt-6-sol', effort: 'high' },
  },
  'security-scanner': {
    claude: { model: 'claude-opus-5-5', effort: 'high' },
    codex: { model: 'gpt-6-sol', effort: 'high' },
  },
  'failure-diagnostician': {
    claude: { model: 'claude-opus-5-5', effort: 'high' },
    codex: { model: 'gpt-6-sol', effort: 'high' },
  },
};

type Route = { model: string; effort: string };
type RoleColumn = {
  model: string;
  effort?: string;
  source: 'project' | 'release';
  availability?: 'unchecked';
};
type RoleEntry = { role: string; claude?: RoleColumn; codex?: RoleColumn; opencode?: RoleColumn };
type Check = {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  reason?: string;
  detail?: string;
  fix?: string;
};
type Report = {
  schemaVersion: 1;
  status: 'ok' | 'warn' | 'fail';
  checks: Check[];
  roles?: RoleEntry[];
};

const ROUTING_REL = '.claude/subagent-routing.json';
/** A file that names one role with its release pins, so nothing effective changes. */
const NO_CHANGE = {
  roles: { 'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } } },
};
const RUNNER_REL = '.claude/runner.json';
const CODE_REVIEWER_MD = '.claude/agents/code-reviewer.md';
const CODE_REVIEWER_TOML = '.codex/agents/code-reviewer.toml';
const FAILURE_DIAGNOSTICIAN_MD = '.claude/agents/failure-diagnostician.md';

// A project choice for code-reviewer's claude column that is never the
// release pin (claude-opus-5-5/high) for that role.
const PROJECT_CLAUDE_MODEL = 'claude-sonnet-5';
const PROJECT_CLAUDE_EFFORT = 'low';

const FIXTURE_PROJECT: RigProject = {
  name: 'caf-fixture',
  scope: 'caf-fixture',
  region: 'local',
};

const releaseEntry = (role: (typeof ROUTED_ROLE_ORDER)[number]): RoleEntry => ({
  role,
  claude: { ...RELEASE[role].claude, source: 'release' },
  codex: { ...RELEASE[role].codex, source: 'release', availability: 'unchecked' },
});

const passingGuardRunner = async (): Promise<ProviderProcessResult> => ({
  status: 'ok',
  exitCode: 0,
  stdout: '',
  stderr: '',
});

let dirs: string[];

beforeEach(() => {
  dirs = [];
});

afterEach(async () => {
  await Promise.all(dirs.map((dir) => removeFixture(dir)));
});

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const abs = (root: string, rel: string): string => path.join(root, ...rel.split('/'));
const write = async (root: string, rel: string, content: string): Promise<void> => {
  await mkdir(path.dirname(abs(root, rel)), { recursive: true });
  await writeFile(abs(root, rel), content);
};
const writeJSON = (root: string, rel: string, value: unknown): Promise<void> =>
  write(root, rel, `${JSON.stringify(value, null, 2)}\n`);

const install = (repo: string, options: InitOptions = {}): Promise<InitResult> =>
  initProject(repo, { project: FIXTURE_PROJECT, ...options });

/** Writes `routing` before `init` runs, so it is already projected onto the
 * installed agent files — the same "ok" starting point `role-routing-
 * projection.test.ts` uses. */
async function installWithRouting(repo: string, routing: unknown): Promise<void> {
  await writeJSON(repo, ROUTING_REL, routing);
  await install(repo);
}

type RunResult = { home: string; repo: string };

async function freshRepo(): Promise<RunResult> {
  const repo = await newDir('caf-role-doctor-');
  const home = await newDir('caf-role-doctor-home-');
  return { repo, home };
}

async function doctorJson(repo: string, home: string): Promise<Report> {
  const result = await runDoctor({
    cwd: repo,
    args: ['--json'],
    env: { HOME: home, APPDATA: home, PATH: process.env.PATH ?? '' },
    guardRunner: passingGuardRunner,
  });
  return JSON.parse(result.stdout) as Report;
}

async function doctorHuman(
  repo: string,
  home: string,
): Promise<{ exitCode: number; stdout: string }> {
  return runDoctor({
    cwd: repo,
    args: [],
    env: { HOME: home, APPDATA: home, PATH: process.env.PATH ?? '' },
    guardRunner: passingGuardRunner,
  });
}

const checkFor = (report: Report, id: string): Check | undefined =>
  report.checks.find((check) => check.id === id);

describe('no project routing file', () => {
  it('the JSON payload has no roles key and no role checks', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    const body = await doctorJson(repo, home);
    expect(body.roles).toBeUndefined();
    expect(checkFor(body, 'role-routing')).toBeUndefined();
    expect(checkFor(body, 'role-independence')).toBeUndefined();
  });

  it('the human output has no role lines and no role-routing/role-independence lines', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    const { stdout } = await doctorHuman(repo, home);
    expect(stdout).not.toMatch(/^role: /m);
    expect(stdout).not.toMatch(/role-routing/);
    expect(stdout).not.toMatch(/role-independence/);
  });
});

describe('a valid file populates the roles table', () => {
  it('lists every routed role in ROUTED_ROLES order, each present column carrying model/effort/source, unchecked availability on codex', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      roles: {
        'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT } },
      },
    });

    const body = await doctorJson(repo, home);

    const expected: RoleEntry[] = ROUTED_ROLE_ORDER.map((role) =>
      role === 'code-reviewer'
        ? {
            role,
            claude: {
              model: PROJECT_CLAUDE_MODEL,
              effort: PROJECT_CLAUDE_EFFORT,
              source: 'project',
            },
            codex: {
              ...RELEASE['code-reviewer'].codex,
              source: 'release',
              availability: 'unchecked',
            },
          }
        : releaseEntry(role),
    );
    expect(body.roles).toEqual(expected);
  });

  it("shows a role's own Codex pins as project pins", async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      roles: { 'code-reviewer': { codex: { model: 'codex-pinned', effort: 'low' } } },
    });
    const body = await doctorJson(repo, home);
    expect(body.roles?.find((entry) => entry.role === 'code-reviewer')?.codex).toEqual({
      model: 'codex-pinned',
      effort: 'low',
      source: 'project',
      availability: 'unchecked',
    });
    expect(checkFor(body, 'role-routing')?.status).toBe('ok');
  });

  it('adds executor at the end, with only an opencode column, only when the file names it', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT } },
        executor: { opencode: { model: 'acme/model-x', vendor: 'acme' } },
      },
    });

    const body = await doctorJson(repo, home);
    expect(body.roles).toHaveLength(ROUTED_ROLE_ORDER.length + 1);
    expect(body.roles?.at(-1)).toEqual({
      role: 'executor',
      opencode: { model: 'acme/model-x', source: 'project', availability: 'unchecked' },
    });
  });

  it('prints one line per entry, each model with its effort and source', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT } },
        executor: { opencode: { model: 'opencode/some-model' } },
      },
    });

    const { stdout } = await doctorHuman(repo, home);
    const lines = stdout.split('\n').filter((line) => line.startsWith('role: '));
    expect(lines).toHaveLength(ROUTED_ROLE_ORDER.length + 1);
    const codex = RELEASE['code-reviewer'].codex;
    expect(lines).toContain(
      `role: code-reviewer: claude ${PROJECT_CLAUDE_MODEL}/${PROJECT_CLAUDE_EFFORT} (project), codex ${codex.model}/${codex.effort} (release, unchecked)`,
    );
    expect(lines.at(-1)).toBe('role: executor: opencode opencode/some-model (project, unchecked)');
  });
});

describe('the role-routing check', () => {
  it('ok/configured: a valid file whose effective pins already match every agent file; no role-independence record without an independence entry', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      roles: {
        'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT } },
      },
    });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')).toMatchObject({ status: 'ok', reason: 'configured' });
    expect(checkFor(body, 'role-independence')).toBeUndefined();
  });

  it('role-independence stays absent when the file declares an empty independence list', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: PROJECT_CLAUDE_EFFORT } },
      },
      independence: [],
    });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')).toMatchObject({ status: 'ok', reason: 'configured' });
    expect(checkFor(body, 'role-independence')).toBeUndefined();
  });

  const brokenFileScenarios: Array<[string, (repo: string) => Promise<void>]> = [
    ['invalid JSON', (repo) => write(repo, ROUTING_REL, '{ not json')],
    [
      'a directory in place of the file',
      async (repo) => {
        await mkdir(abs(repo, ROUTING_REL), { recursive: true });
      },
    ],
    [
      'a symlink in place of the file',
      async (repo) => {
        await writeJSON(repo, 'elsewhere/good-routing.json', {
          roles: { 'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: 'high' } } },
        });
        await symlink(abs(repo, 'elsewhere/good-routing.json'), abs(repo, ROUTING_REL));
      },
    ],
  ];

  it.each(brokenFileScenarios)(
    'fail/invalid for %s: names the problem, carries no roles key, and leaves every other check untouched',
    async (_name, breakIt) => {
      const clean = await freshRepo();
      await install(clean.repo);
      const baseline = await doctorJson(clean.repo, clean.home);

      const { repo, home } = await freshRepo();
      await install(repo);
      await breakIt(repo);

      const body = await doctorJson(repo, home);
      const check = checkFor(body, 'role-routing');
      expect(check?.status).toBe('fail');
      expect(check?.reason).toBe('invalid');
      expect(body.roles).toBeUndefined();

      const otherChecks = (report: Report) =>
        report.checks.filter((c) => c.id !== 'role-routing' && c.id !== 'role-independence');
      expect(otherChecks(body)).toEqual(otherChecks(baseline));
    },
  );

  it('fail/invalid names the problem code in detail', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await write(repo, ROUTING_REL, '{ not json');

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')?.detail ?? '').toContain('not-json');
  });

  it('fail/invalid: the fix names every wrong entry', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, { roles: { advisor: {}, nobody: {} } });
    const fix = checkFor(await doctorJson(repo, home), 'role-routing')?.fix ?? '';
    expect(fix).toContain('roles.advisor');
    expect(fix).toContain('roles.nobody');
  });

  it('fail/invalid for a symlink names the problem as a symlink', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, 'elsewhere/good-routing.json', {
      roles: { 'code-reviewer': { claude: { model: PROJECT_CLAUDE_MODEL, effort: 'high' } } },
    });
    await symlink(abs(repo, 'elsewhere/good-routing.json'), abs(repo, ROUTING_REL));

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')?.fix).toContain('symlink');
    expect(checkFor(body, 'role-routing')?.detail).toBe(
      'the role routing file could not be checked',
    );
  });

  it('fail/unknown-model: names the role and the unrecognized model', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, {
      roles: {
        'prose-reviewer': { claude: { model: 'claude-unheard-of-1', effort: 'high' } },
      },
    });

    const body = await doctorJson(repo, home);
    const check = checkFor(body, 'role-routing');
    expect(check?.status).toBe('fail');
    expect(check?.reason).toBe('unknown-model');
    expect(check?.detail).toContain('prose-reviewer');
    expect(check?.detail).toContain('claude-unheard-of-1');
    expect(checkFor(body, 'role-routing')?.fix).toContain(
      `${ROUTING_REL}, or list it under claudeModels`,
    );
  });

  it('fail/executor-declared-twice: the fix names both files and the keys to remove', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, {
      schemaVersion: 2,
      roles: {
        executor: { opencode: { model: 'acme/model-x', vendor: 'acme' } },
      },
    });
    await writeJSON(repo, RUNNER_REL, { harness: 'opencode', opencodeModel: 'acme/model-x' });

    const body = await doctorJson(repo, home);
    const check = checkFor(body, 'role-routing');
    expect(check?.status).toBe('fail');
    expect(check?.reason).toBe('executor-declared-twice');
    expect(check?.fix).toContain(ROUTING_REL);
    expect(check?.fix).toContain(RUNNER_REL);
    expect(check?.fix?.toLowerCase()).toMatch(/harness|opencodemodel/);
  });

  it('warn/agent-file-differs: the fix names the installed path; reason and detail never do', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, NO_CHANGE);
    const installed = await readFile(abs(repo, CODE_REVIEWER_MD), 'utf8');
    await write(
      repo,
      CODE_REVIEWER_MD,
      installed.replace(/^model: .*$/m, `model: ${PROJECT_CLAUDE_MODEL}`),
    );

    const body = await doctorJson(repo, home);
    const check = checkFor(body, 'role-routing');
    expect(check?.status).toBe('warn');
    expect(check?.reason).toBe('agent-file-differs');
    expect(check?.fix).toContain(CODE_REVIEWER_MD);
    expect(check?.reason).not.toContain(CODE_REVIEWER_MD);
    expect(check?.detail ?? '').not.toContain(CODE_REVIEWER_MD);
  });

  it.each([
    [CODE_REVIEWER_TOML, /^model = .*$/m, 'model = "gpt-5.6-terra"'],
    [CODE_REVIEWER_TOML, /^model_reasoning_effort = .*$/m, 'model_reasoning_effort = "low"'],
    [CODE_REVIEWER_TOML, /^model = .*$/m, ''],
    [CODE_REVIEWER_MD, /^effort: .*$/m, 'effort: low'],
    [CODE_REVIEWER_MD, /^effort: .*$/m, ''],
  ])('reports %s when %s becomes "%s"', async (rel, line, edited) => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, NO_CHANGE);
    const before = await readFile(abs(repo, rel), 'utf8');
    expect(before).toMatch(line);
    await write(repo, rel, before.replace(line, edited));
    const check = checkFor(await doctorJson(repo, home), 'role-routing');
    expect(check).toMatchObject({ status: 'warn', reason: 'agent-file-differs' });
    expect(check?.fix).toContain(`: ${rel}.`);
  });

  it('names every problem, every unknown model and every differing file', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, NO_CHANGE);
    const check = async () => checkFor(await doctorJson(repo, home), 'role-routing');

    for (const rel of [CODE_REVIEWER_MD, CODE_REVIEWER_TOML]) await write(repo, rel, '');
    expect((await check())?.fix).toBe(
      `Run create-agent-rig upgrade, or correct by hand a file you edited: ${CODE_REVIEWER_MD}, ${CODE_REVIEWER_TOML}.`,
    );

    const unknown = { claude: { model: 'claude-new', effort: 'high' } };
    await writeJSON(repo, ROUTING_REL, {
      roles: { 'code-reviewer': unknown, 'test-writer': unknown },
    });
    const names = 'code-reviewer: claude-new, test-writer: claude-new';
    expect(await check()).toMatchObject({
      reason: 'unknown-model',
      detail: names,
      fix: `Correct the Claude model(s) in ${ROUTING_REL}, or list it under claudeModels there: ${names}.`,
    });

    await writeJSON(repo, ROUTING_REL, { roles: {}, extra: 1 });
    expect(await check()).toMatchObject({ reason: 'invalid', detail: 'unknown-key, empty' });
  });

  it.each([
    [CODE_REVIEWER_MD, /^(model|effort): .*$/gm, (line: string) => [`x${line}`]],
    [
      CODE_REVIEWER_TOML,
      /^model(_reasoning_effort)? = ".*"$/gm,
      (line: string) => [`x${line}`, `${line} #`],
    ],
  ])('%s: a line that only resembles a pin is not one', async (rel, pin, near) => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, NO_CHANGE);
    const installed = await readFile(abs(repo, rel), 'utf8');
    const lines = installed.match(pin)!;
    expect(lines).toHaveLength(2);
    await write(repo, rel, `${installed}\n${lines.flatMap(near).join('\n')}\n`);

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')).toMatchObject({ status: 'ok', reason: 'configured' });
  });

  it('an agent file that was never installed is not reported as agent-file-differs', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, NO_CHANGE);
    await rm(abs(repo, FAILURE_DIAGNOSTICIAN_MD));

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')).toMatchObject({ status: 'ok', reason: 'configured' });
  });

  const EXECUTOR_ONLY = { schemaVersion: 2, roles: { executor: { opencode: { model: 'a/b' } } } };
  it.each([
    ['only harness', EXECUTOR_ONLY, '{"harness":"opencode"}', 'executor-declared-twice'],
    ['only opencodeModel', EXECUTOR_ONLY, '{"opencodeModel":"a/b"}', 'executor-declared-twice'],
    ['neither key', EXECUTOR_ONLY, '{"maxTurns":3}', 'configured'],
    ['the runner alone names an executor', NO_CHANGE, '{"harness":"opencode"}', 'configured'],
    ['null', EXECUTOR_ONLY, 'null', 'configured'],
    ['a list', EXECUTOR_ONLY, '["harness"]', 'configured'],
    ['a string', EXECUTOR_ONLY, '"harness"', 'configured'],
    ['not JSON', EXECUTOR_ONLY, '{', 'configured'],
    ['a folder', EXECUTOR_ONLY, null, 'configured'],
  ])('runner.json with %s', async (_name, routing, runner, reason) => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, routing);
    if (runner === null) await mkdir(abs(repo, RUNNER_REL), { recursive: true });
    else await write(repo, RUNNER_REL, runner);
    expect(checkFor(await doctorJson(repo, home), 'role-routing')?.reason).toBe(reason);
  });

  it('an agent file that cannot be read is reported, a file named executor is not', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, EXECUTOR_ONLY);
    await write(repo, '.claude/agents/executor.md', 'model: other\n');
    expect(checkFor(await doctorJson(repo, home), 'role-routing')?.reason).toBe('configured');
    await rm(abs(repo, CODE_REVIEWER_MD));
    await mkdir(abs(repo, CODE_REVIEWER_MD));
    expect(checkFor(await doctorJson(repo, home), 'role-routing')).toMatchObject({
      reason: 'agent-file-differs',
      detail: 'an installed agent file no longer carries its effective pins',
    });
  });

  it('precedence: unknown-model outranks executor-declared-twice', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, {
      schemaVersion: 2,
      roles: {
        'prose-reviewer': { claude: { model: 'claude-unheard-of-1', effort: 'high' } },
        executor: { opencode: { model: 'acme/model-x', vendor: 'acme' } },
      },
    });
    await writeJSON(repo, RUNNER_REL, { harness: 'opencode', opencodeModel: 'acme/model-x' });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')?.reason).toBe('unknown-model');
  });

  it('precedence: executor-declared-twice outranks agent-file-differs', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    const installed = await readFile(abs(repo, CODE_REVIEWER_MD), 'utf8');
    await write(
      repo,
      CODE_REVIEWER_MD,
      installed.replace(/^model: .*$/m, `model: ${PROJECT_CLAUDE_MODEL}`),
    );
    await writeJSON(repo, ROUTING_REL, {
      schemaVersion: 2,
      roles: {
        executor: { opencode: { model: 'acme/model-x', vendor: 'acme' } },
      },
    });
    await writeJSON(repo, RUNNER_REL, { harness: 'opencode', opencodeModel: 'acme/model-x' });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')?.reason).toBe('executor-declared-twice');
  });
});

describe('the role-independence check', () => {
  it('fail/same-model: two ordinary roles left at their release defaults, which share the same model on every column', async () => {
    const { repo, home } = await freshRepo();
    // security-scanner and code-reviewer share the same release model on
    // both claude and codex, so the result does not depend on which column
    // "the same column" picks.
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } },
      },
      independence: [{ reviewer: 'security-scanner', from: 'code-reviewer', differsBy: 'model' }],
    });

    const body = await doctorJson(repo, home);
    const check = checkFor(body, 'role-independence');
    expect(check?.status).toBe('fail');
    expect(check?.reason).toBe('same-model');
    expect(check?.detail).toContain('security-scanner');
    expect(check?.detail).toContain('code-reviewer');
  });

  it('fail/same-vendor: two ordinary roles are always the same vendor, whichever column is compared (claude is always anthropic, codex is always openai)', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } },
      },
      independence: [
        { reviewer: 'prose-reviewer', from: 'implementation-agent', differsBy: 'vendor' },
      ],
    });

    const body = await doctorJson(repo, home);
    const check = checkFor(body, 'role-independence');
    expect(check?.status).toBe('fail');
    expect(check?.reason).toBe('same-vendor');
  });

  it('warn/vendor-unknown: executor names no vendor, compared against a reviewer by vendor', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } },
        executor: { opencode: { model: 'acme/model-x' } },
      },
      independence: [{ reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' }],
    });

    const body = await doctorJson(repo, home);
    const check = checkFor(body, 'role-independence');
    expect(check?.status).toBe('warn');
    expect(check?.reason).toBe('vendor-unknown');
  });

  it('ok/independent: executor on a distinct vendor and a distinct model from the reviewer', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } },
        executor: { opencode: { model: 'moonshot/kimi-k2', vendor: 'moonshot' } },
      },
      independence: [
        { reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' },
        { reviewer: 'code-reviewer', from: 'executor', differsBy: 'model' },
      ],
    });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-independence')).toMatchObject({
      status: 'ok',
      reason: 'independent',
    });
  });

  it.each(['model', 'vendor'])(
    'warn/executor-not-declared: a %s rule against an executor the file does not name',
    async (differsBy) => {
      const { repo, home } = await freshRepo();
      await installWithRouting(repo, {
        schemaVersion: 2,
        ...NO_CHANGE,
        independence: [{ reviewer: 'code-reviewer', from: 'executor', differsBy }],
      });
      expect(checkFor(await doctorJson(repo, home), 'role-independence')).toMatchObject({
        status: 'warn',
        reason: 'executor-not-declared',
        detail: 'code-reviewer vs executor: executor-not-declared',
      });
    },
  );

  it('the worst entry decides: a fail entry alongside a warn entry reports the fail', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } },
        executor: { opencode: { model: 'acme/model-x' } },
      },
      independence: [
        { reviewer: 'security-scanner', from: 'code-reviewer', differsBy: 'model' }, // same-model (fail)
        { reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' }, // vendor-unknown (warn)
      ],
    });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-independence')).toMatchObject({
      status: 'fail',
      reason: 'same-model',
    });
  });

  const high = (model: string) => ({ model, effort: 'high' });
  const executor = (model: string, vendor?: string) => ({
    executor: { opencode: { model, ...(vendor ? { vendor } : {}) } },
  });
  const byModel = [{ reviewer: 'code-reviewer', from: 'test-writer', differsBy: 'model' }];
  const againstExecutor = (differsBy: string) => [
    { reviewer: 'code-reviewer', from: 'executor', differsBy },
  ];
  it.each([
    [
      'only the Claude models are equal',
      {
        'code-reviewer': { claude: high('m-one'), codex: high('c-one') },
        'test-writer': { claude: high('m-one'), codex: high('c-two') },
      },
      byModel,
      { status: 'fail', reason: 'same-model', detail: 'code-reviewer vs test-writer: same-model' },
    ],
    [
      'only the Codex models are equal',
      {
        'code-reviewer': { claude: high('m-one'), codex: high('c-one') },
        'test-writer': { claude: high('m-two'), codex: high('c-one') },
      },
      byModel,
      { status: 'fail', reason: 'same-model', detail: 'code-reviewer vs test-writer: same-model' },
    ],
    [
      'no model is equal',
      {
        'code-reviewer': { claude: high('m-one'), codex: high('c-one') },
        'test-writer': { claude: high('m-two'), codex: high('c-two') },
      },
      byModel,
      { status: 'ok', reason: 'independent' },
    ],
    [
      "the executor's model is the reviewer's Claude model",
      { 'code-reviewer': { claude: high('acme/one') }, ...executor('acme/one', 'acme') },
      againstExecutor('model'),
      { status: 'fail', reason: 'same-model', detail: 'code-reviewer vs executor: same-model' },
    ],
    [
      "the executor's model is only the reviewer's Codex model",
      { 'code-reviewer': { codex: high('acme/one') }, ...executor('acme/one', 'acme') },
      againstExecutor('model'),
      { status: 'ok', reason: 'independent' },
    ],
    [
      'the executor is from anthropic',
      executor('acme/one', 'anthropic'),
      againstExecutor('vendor'),
      { status: 'fail', reason: 'same-vendor', detail: 'code-reviewer vs executor: same-vendor' },
    ],
    [
      'the executor is from openai',
      executor('acme/one', 'openai'),
      againstExecutor('vendor'),
      { status: 'ok', reason: 'independent' },
    ],
    [
      "the executor's model is the reviewer's Claude model behind a provider",
      executor('anthropic/claude-opus-5-5', 'acme'),
      againstExecutor('model'),
      { status: 'fail', reason: 'same-model', detail: 'code-reviewer vs executor: same-model' },
    ],
    [
      'the same model behind two providers',
      executor('router/anthropic/claude-opus-5-5', 'acme'),
      againstExecutor('model'),
      { status: 'fail', reason: 'same-model', detail: 'code-reviewer vs executor: same-model' },
    ],
    [
      'another spelling of the same model is not noticed',
      executor('anthropic/claude-opus-5.5', 'acme'),
      againstExecutor('model'),
      { status: 'ok', reason: 'independent' },
    ],
    [
      'a warning comes before a failure',
      executor('acme/one'),
      [
        ...againstExecutor('vendor'),
        { reviewer: 'prose-reviewer', from: 'test-writer', differsBy: 'vendor' },
      ],
      {
        status: 'fail',
        reason: 'same-vendor',
        detail: 'prose-reviewer vs test-writer: same-vendor',
      },
    ],
    [
      'two rules fail: the first is named',
      executor('acme/one', 'anthropic'),
      [
        ...againstExecutor('vendor'),
        { reviewer: 'prose-reviewer', from: 'test-writer', differsBy: 'vendor' },
      ],
      { status: 'fail', reason: 'same-vendor', detail: 'code-reviewer vs executor: same-vendor' },
    ],
  ])('%s', async (_name, roles, independence, expected) => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      claudeModels: { 'm-one': ['high'], 'm-two': ['high'], 'acme/one': ['high'] },
      roles,
      independence,
    });
    const check = checkFor(await doctorJson(repo, home), 'role-independence');
    expect(check).toMatchObject(expected);
    if (expected.status === 'ok') expect(check?.detail ?? '').not.toContain(' vs ');
  });

  it.each([
    ['same-model', executor('a/claude-opus-5-5'), 'model', 'another model'],
    ['same-vendor', executor('a/b', 'anthropic'), 'vendor', 'another vendor'],
    ['vendor-unknown', executor('a/b'), 'vendor', 'roles.executor.opencode.vendor'],
    ['executor-not-declared', NO_CHANGE.roles, 'model', 'roles.executor'],
  ])('%s: the human line names the reason and its own fix', async (reason, roles, by, fix) => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles,
      independence: againstExecutor(by),
    });
    const line = (await doctorHuman(repo, home)).stdout
      .split('\n')
      .find((text) => text.includes(': role-independence: '));
    expect(line).toContain(`role-independence: code-reviewer vs executor: ${reason} — `);
    expect(line).toContain(fix);
    expect(line).toContain(ROUTING_REL);
  });

  it('is absent entirely when the file names an unknown model, even with an independence entry present', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, {
      schemaVersion: 2,
      roles: {
        'prose-reviewer': { claude: { model: 'claude-unheard-of-1', effort: 'high' } },
      },
      independence: [{ reviewer: 'security-scanner', from: 'code-reviewer', differsBy: 'model' }],
    });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-routing')?.reason).toBe('unknown-model');
    expect(checkFor(body, 'role-independence')).toBeUndefined();
  });

  it('a role the file omits is compared using its release values', async () => {
    const { repo, home } = await freshRepo();
    // code-reviewer is entirely omitted from `roles`; its release claude
    // model (claude-opus-5-5) equals security-scanner's release claude
    // model, so the release default — not an absent comparison — is what
    // makes this fail.
    await installWithRouting(repo, {
      schemaVersion: 2,
      roles: {
        'test-writer': { claude: { model: 'claude-sonnet-5', effort: 'high' } },
      },
      independence: [{ reviewer: 'security-scanner', from: 'code-reviewer', differsBy: 'model' }],
    });

    const body = await doctorJson(repo, home);
    expect(checkFor(body, 'role-independence')).toMatchObject({
      status: 'fail',
      reason: 'same-model',
    });
  });
});

describe('exit code', () => {
  it('a role-routing fail gives the same exit code doctor already gives for any other failure', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    await writeJSON(repo, ROUTING_REL, {
      roles: {
        'prose-reviewer': { claude: { model: 'claude-unheard-of-1', effort: 'high' } },
      },
    });

    const result = await runDoctor({
      cwd: repo,
      args: ['--json'],
      env: { HOME: home, APPDATA: home, PATH: process.env.PATH ?? '' },
      guardRunner: passingGuardRunner,
    });
    expect(result.exitCode).toBe(1);
  });

  it('a role-routing warn alone does not fail the exit code', async () => {
    const { repo, home } = await freshRepo();
    await installWithRouting(repo, NO_CHANGE);
    const installed = await readFile(abs(repo, CODE_REVIEWER_MD), 'utf8');
    await write(
      repo,
      CODE_REVIEWER_MD,
      installed.replace(/^model: .*$/m, `model: ${PROJECT_CLAUDE_MODEL}`),
    );

    const result = await runDoctor({
      cwd: repo,
      args: ['--json'],
      env: { HOME: home, APPDATA: home, PATH: process.env.PATH ?? '' },
      guardRunner: passingGuardRunner,
    });
    const body = JSON.parse(result.stdout) as Report;
    expect(checkFor(body, 'role-routing')?.status).toBe('warn');
    expect(result.exitCode).toBe(0);
  });
});

describe('a raw control character from the file never reaches the output', () => {
  it('a control character in an unsupported role name is escaped everywhere in the payload', async () => {
    const { repo, home } = await freshRepo();
    await install(repo);
    const control = '\u0001';
    await writeJSON(repo, ROUTING_REL, {
      roles: {
        [`bad-role-${control}-name`]: { claude: { model: PROJECT_CLAUDE_MODEL, effort: 'high' } },
      },
    });

    const result = await runDoctor({
      cwd: repo,
      args: ['--json'],
      env: { HOME: home, APPDATA: home, PATH: process.env.PATH ?? '' },
      guardRunner: passingGuardRunner,
    });
    const body = JSON.parse(result.stdout) as Report;
    expect(checkFor(body, 'role-routing')).toMatchObject({ status: 'fail', reason: 'invalid' });
    const { stdout } = await doctorHuman(repo, home);
    expect(stdout).toContain('bad-role-');
    // eslint-disable-next-line no-control-regex
    const raw = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
    expect(raw.test(result.stdout)).toBe(false);
    expect(raw.test(stdout)).toBe(false);
  });
});
