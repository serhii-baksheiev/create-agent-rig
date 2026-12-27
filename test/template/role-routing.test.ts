import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_EFFORTS,
  // @ts-expect-error — a plain .mjs script, imported for its pure parts
} from '../../scripts/subagent-routing.mjs';
import {
  CLAUDE_EFFORTS as SHIPPED_EFFORTS,
  parseRoleRouting,
  ROUTED_ROLES,
  // @ts-expect-error — a plain .mjs script, no type declarations
} from '../../templates/agent-os/universal/.claude/scripts/runner/role-routing.mjs';

/**
 * RP-603 — the role routing reader.
 *
 * `parseRoleRouting(text, { releaseClaudeModels }?)` ->
 *   `{ ok: true, routing, unknownModels }` | `{ ok: false, problems }`
 * `problems` is `{ code, path, message }[]`, every problem reported in one
 * call. `ROUTED_ROLES` is the six role names
 * `templates/agent-os/subagent-routing.json` already declares.
 *
 * Each fixture below changes exactly one thing from a base that otherwise
 * parses clean, so a test can only go red for the one rule it names.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const policyPath = path.join(repoRoot, 'templates', 'agent-os', 'subagent-routing.json');

interface Problem {
  code: string;
  path: string;
  message: string;
}
type ParseResult =
  | { ok: true; routing: Record<string, unknown>; unknownModels: unknown }
  | { ok: false; problems: Problem[] };

const parse = (text: string, options?: { releaseClaudeModels?: Record<string, string[]> }) =>
  (parseRoleRouting as (t: string, o?: typeof options) => ParseResult)(text, options);

const codesOf = (result: ParseResult): string[] => {
  if (result.ok) throw new Error('expected a refusal, got ok: true');
  return result.problems.map((p) => p.code);
};

interface ClaudeRoute {
  model?: unknown;
  effort?: unknown;
}
interface CodexRoute {
  model?: unknown;
  effort?: unknown;
}
interface OpencodeRoute {
  model?: unknown;
  vendor?: unknown;
}
interface RoleEntry {
  claude?: ClaudeRoute;
  codex?: CodexRoute;
  opencode?: OpencodeRoute;
}
interface IndependenceEntry {
  reviewer: string;
  from: string;
  differsBy: string;
}
interface RoutingFile {
  schemaVersion?: unknown;
  claudeModels?: Record<string, string[]>;
  roles: Record<string, RoleEntry>;
  independence?: IndependenceEntry[];
  [extra: string]: unknown;
}

const clone = (value: RoutingFile): RoutingFile => JSON.parse(JSON.stringify(value)) as RoutingFile;

// A version-1 base that parses clean on its own: one role, one column, one
// Claude model declaring the effort the role uses.
const V1_BASE: RoutingFile = {
  claudeModels: { 'claude-opus-5-5': ['high'] },
  roles: {
    'code-reviewer': { claude: { model: 'claude-opus-5-5', effort: 'high' } },
  },
};

// A version-2 base: the same role, plus an executor row and one independence
// pair, so a single-field mutation can isolate any version-2-only rule.
const V2_BASE: RoutingFile = {
  schemaVersion: 2,
  claudeModels: { 'claude-opus-5-5': ['high'] },
  roles: {
    'code-reviewer': { claude: { model: 'claude-opus-5-5', effort: 'high' } },
    executor: { opencode: { model: 'opencode/kimi-k3', vendor: 'moonshot' } },
  },
  independence: [{ reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' }],
};

describe('RP-603 slice 1 — parseRoleRouting: versions', () => {
  it('accepts a file with no schemaVersion, reading claudeModels and roles as version 1', () => {
    const result = parse(JSON.stringify(V1_BASE));
    expect(result.ok).toBe(true);
  });

  it('accepts schemaVersion 2 with an executor row and independence', () => {
    const result = parse(JSON.stringify(V2_BASE));
    expect(result.ok).toBe(true);
  });

  it('refuses any schemaVersion other than 2, as unsupported-version', () => {
    for (const bad of [3, 0, -1, '2', '1', null]) {
      const file = clone(V1_BASE);
      file.schemaVersion = bad;
      const result = parse(JSON.stringify(file));
      expect(result.ok, `schemaVersion ${JSON.stringify(bad)} was accepted`).toBe(false);
      expect(codesOf(result)).toContain('unsupported-version');
    }
  });

  it('accepts the shipped release table once its unnamed key is removed, as version 1', async () => {
    const shipped = JSON.parse(await readFile(policyPath, 'utf8')) as Record<string, unknown>;
    delete shipped.unnamed;
    const result = parse(JSON.stringify(shipped));
    expect(
      result.ok,
      result.ok ? '' : JSON.stringify((result as { problems: Problem[] }).problems),
    ).toBe(true);
  });
});

describe('RP-603 slice 1 — parseRoleRouting: sparse roles and columns', () => {
  it('leaves an omitted role absent from routing rather than filling it in', () => {
    const result = parse(JSON.stringify(V1_BASE));
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    const roles = result.routing.roles as Record<string, unknown>;
    expect(Object.keys(roles)).toEqual(['code-reviewer']);
    expect(roles['test-writer']).toBeUndefined();
  });

  it('leaves a role that gives only one column without the other column, rather than filling it in', () => {
    const result = parse(JSON.stringify(V1_BASE));
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    const roles = result.routing.roles as Record<string, Record<string, unknown> | undefined>;
    const reviewer = roles['code-reviewer'];
    if (!reviewer) throw new Error('expected a code-reviewer route');
    expect(Object.keys(reviewer)).toEqual(['claude']);
  });

  it('refuses a file with no roles at all as empty', () => {
    const result = parse(JSON.stringify({ claudeModels: V1_BASE.claudeModels }));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('empty');
  });

  it.each([[null], ['ab'], [['test-writer']], [3]])('refuses roles %j as empty', (roles) => {
    expect(parse(JSON.stringify({ roles }))).toEqual({
      ok: false,
      problems: [{ code: 'empty', path: 'roles', message: 'the file declares no roles' }],
    });
  });

  it('refuses a file whose roles object is present but empty, as empty', () => {
    const file = clone(V1_BASE);
    file.roles = {};
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('empty');
  });
});

describe('RP-603 slice 1 — parseRoleRouting: not-supported rows, naming the row', () => {
  it.each(['controller', 'decider', 'advisor', 'orchestrator'])(
    'refuses role %s as not-supported, naming it',
    (role) => {
      const file = clone(V1_BASE);
      file.roles[role] = { claude: { model: 'claude-opus-5-5', effort: 'high' } };
      const result = parse(JSON.stringify(file));
      expect(result.ok).toBe(false);
      const problems = (result as { problems: Problem[] }).problems;
      const hit = problems.find((p) => p.code === 'not-supported');
      expect(hit, JSON.stringify(problems)).toBeDefined();
      expect(hit!.path + hit!.message).toContain(role);
    },
  );

  it('refuses an opencode column on a role other than executor, as not-supported', () => {
    const file = clone(V2_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer) throw new Error('expected a code-reviewer route');
    reviewer.opencode = { model: 'opencode/kimi-k3' };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
  });

  it('refuses a claude column on executor, as not-supported', () => {
    const file = clone(V2_BASE);
    const executor = file.roles.executor;
    if (!executor) throw new Error('expected an executor route');
    executor.claude = { model: 'claude-opus-5-5', effort: 'high' };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
  });

  it('refuses a codex column on executor, as not-supported', () => {
    const file = clone(V2_BASE);
    const executor = file.roles.executor;
    if (!executor) throw new Error('expected an executor route');
    executor.codex = { model: 'gpt-6-sol', effort: 'high' };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
  });

  it('refuses an unnamed key under version 1, as not-supported rather than unknown-key', () => {
    const file = clone(V1_BASE);
    file.unnamed = { claude: { model: 'claude-opus-5-5' } };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
    expect(codesOf(result)).not.toContain('unknown-key');
  });

  it('refuses an unnamed key under version 2, as not-supported rather than unknown-key', () => {
    const file = clone(V2_BASE);
    file.unnamed = { claude: { model: 'claude-opus-5-5' } };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
    expect(codesOf(result)).not.toContain('unknown-key');
  });

  it('refuses an executor row under version 1, as not-supported', () => {
    const file = clone(V1_BASE);
    file.roles.executor = { opencode: { model: 'opencode/kimi-k3' } };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
  });

  it('refuses independence under version 1, as not-supported', () => {
    const file = clone(V1_BASE);
    file.independence = [{ reviewer: 'code-reviewer', from: 'code-reviewer', differsBy: 'model' }];
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-supported');
  });
});

describe('RP-603 slice 1 — parseRoleRouting: the executor row', () => {
  it('accepts any well-formed provider/model under opencode — the provider vocabulary itself is config.mjs’s job', () => {
    const file = clone(V2_BASE);
    const executor = file.roles.executor;
    if (!executor?.opencode) throw new Error('expected an executor opencode route');
    executor.opencode.model = 'some-unlisted-provider/some-model';
    const result = parse(JSON.stringify(file));
    expect(
      result.ok,
      result.ok ? '' : JSON.stringify((result as { problems: Problem[] }).problems),
    ).toBe(true);
  });

  it('accepts an executor row with no vendor — vendor is optional', () => {
    const file = clone(V2_BASE);
    const executor = file.roles.executor;
    if (!executor?.opencode) throw new Error('expected an executor opencode route');
    delete executor.opencode.vendor;
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(true);
  });

  it('refuses a non-string vendor, as invalid-vendor', () => {
    const file = clone(V2_BASE);
    const executor = file.roles.executor;
    if (!executor?.opencode) throw new Error('expected an executor opencode route');
    executor.opencode.vendor = 42;
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-vendor');
  });

  it.each([' ', '\n', '"', "'", 'opencode kimi'])(
    'refuses an executor model containing %j, as invalid-model',
    (bad) => {
      const file = clone(V2_BASE);
      const executor = file.roles.executor;
      if (!executor?.opencode) throw new Error('expected an executor opencode route');
      executor.opencode.model = `opencode/kimi${bad}k3`;
      const result = parse(JSON.stringify(file));
      expect(result.ok).toBe(false);
      expect(codesOf(result)).toContain('invalid-model');
    },
  );

  it('refuses an executor whose opencode column is not an object, as invalid-model', () => {
    const file = clone(V2_BASE);
    Object.assign(file.roles, { executor: { opencode: null } });
    expect(codesOf(parse(JSON.stringify(file)))).toContain('invalid-model');
  });
});

describe('RP-603 slice 1 — parseRoleRouting: Claude and Codex columns', () => {
  it('refuses a missing model on a Claude column, as invalid-model', () => {
    const file = clone(V1_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer?.claude) throw new Error('expected a code-reviewer claude route');
    delete reviewer.claude.model;
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-model');
  });

  it('refuses a missing effort on a Claude column, as invalid-effort', () => {
    const file = clone(V1_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer?.claude) throw new Error('expected a code-reviewer claude route');
    delete reviewer.claude.effort;
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-effort');
  });

  it.each([' ', '\n', '"', "'"])(
    'refuses a Claude model containing %j, as invalid-model',
    (bad) => {
      const file = clone(V1_BASE);
      const reviewer = file.roles['code-reviewer'];
      if (!reviewer?.claude || !file.claudeModels)
        throw new Error('expected a code-reviewer claude route');
      const model = `claude${bad}opus`;
      file.claudeModels[model] = ['high'];
      reviewer.claude.model = model;
      const result = parse(JSON.stringify(file));
      expect(result.ok).toBe(false);
      expect(codesOf(result)).toContain('invalid-model');
    },
  );

  it('ships the same effort list scripts/subagent-routing.mjs declares', () => {
    expect(SHIPPED_EFFORTS).toEqual(CLAUDE_EFFORTS);
  });

  it.each(CLAUDE_EFFORTS as readonly string[])(
    'accepts Claude effort %s, a level scripts/subagent-routing.mjs declares',
    (effort) => {
      const file = clone(V1_BASE);
      const reviewer = file.roles['code-reviewer'];
      if (!reviewer?.claude || !file.claudeModels)
        throw new Error('expected a code-reviewer claude route');
      file.claudeModels['claude-opus-5-5'] = [...(CLAUDE_EFFORTS as readonly string[])];
      reviewer.claude.effort = effort;
      const result = parse(JSON.stringify(file));
      expect(
        result.ok,
        result.ok ? '' : JSON.stringify((result as { problems: Problem[] }).problems),
      ).toBe(true);
    },
  );

  it('refuses a Claude effort scripts/subagent-routing.mjs does not declare, as invalid-effort', () => {
    const file = clone(V1_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer?.claude) throw new Error('expected a code-reviewer claude route');
    expect(CLAUDE_EFFORTS as readonly string[]).not.toContain('critical');
    reviewer.claude.effort = 'critical';
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-effort');
  });

  it.each([['critical'], [''], [3], [null]])(
    'refuses effort %j even for a model no table defines',
    (effort) => {
      const result = parse(
        JSON.stringify({ roles: { 'code-reviewer': { claude: { model: 'm', effort } } } }),
      );
      expect(result.ok).toBe(false);
      expect(codesOf(result)).toEqual(['invalid-effort']);
    },
  );

  it('lets a project add a model, never widen one the release defines', () => {
    const file = clone(V1_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer?.claude) throw new Error('expected a code-reviewer claude route');
    reviewer.claude.effort = 'high';
    file.claudeModels = { [String(reviewer.claude.model)]: ['low', 'high'] };
    const releaseClaudeModels = { [String(reviewer.claude.model)]: ['low'] };
    expect(codesOf(parse(JSON.stringify(file), { releaseClaudeModels }))).toContain(
      'invalid-effort',
    );
  });

  it('refuses an effort the declaring model does not list, as invalid-effort', () => {
    const file = clone(V1_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer?.claude || !file.claudeModels)
      throw new Error('expected a code-reviewer claude route');
    file.claudeModels['claude-opus-5-5'] = ['low'];
    reviewer.claude.effort = 'high';
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-effort');
  });

  it('accepts a Codex column with a plain lowercase effort word', () => {
    const file = clone(V1_BASE);
    const reviewer = file.roles['code-reviewer'];
    if (!reviewer) throw new Error('expected a code-reviewer route');
    reviewer.codex = { model: 'gpt-6-sol', effort: 'medium' };
    const result = parse(JSON.stringify(file));
    expect(
      result.ok,
      result.ok ? '' : JSON.stringify((result as { problems: Problem[] }).problems),
    ).toBe(true);
  });

  it.each(['Medium', 'medium1', 'medium-high', 'médium'])(
    'refuses a Codex effort of %j — not a plain lowercase word — as invalid-effort',
    (effort) => {
      const file = clone(V1_BASE);
      const reviewer = file.roles['code-reviewer'];
      if (!reviewer) throw new Error('expected a code-reviewer route');
      reviewer.codex = { model: 'gpt-6-sol', effort };
      const result = parse(JSON.stringify(file));
      expect(result.ok).toBe(false);
      expect(codesOf(result)).toContain('invalid-effort');
    },
  );
});

describe('RP-603 slice 1 — parseRoleRouting: unknownModels', () => {
  it('lists a Claude model that is in neither releaseClaudeModels nor the file’s own claudeModels, without refusing', () => {
    const file = clone(V1_BASE);
    if (!file.claudeModels) throw new Error('expected claudeModels');
    delete file.claudeModels['claude-opus-5-5'];
    file.roles['code-reviewer'] = { claude: { model: 'claude-future-9', effort: 'high' } };
    const result = parse(JSON.stringify(file), {
      releaseClaudeModels: { 'claude-opus-5-5': ['high'] },
    });
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    expect(result.unknownModels).toEqual(
      expect.arrayContaining([{ role: 'code-reviewer', model: 'claude-future-9' }]),
    );
  });

  it('substitutes nothing for an unknown model — the role keeps the name it was given', () => {
    const file = clone(V1_BASE);
    if (!file.claudeModels) throw new Error('expected claudeModels');
    delete file.claudeModels['claude-opus-5-5'];
    file.roles['code-reviewer'] = { claude: { model: 'claude-future-9', effort: 'high' } };
    const result = parse(JSON.stringify(file), { releaseClaudeModels: {} });
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    const roles = result.routing.roles as Record<string, { claude: { model: string } } | undefined>;
    expect(roles['code-reviewer']?.claude.model).toBe('claude-future-9');
  });

  it('is null, not an empty list, when releaseClaudeModels is not given at all', () => {
    const result = parse(JSON.stringify(V1_BASE));
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    expect(result.unknownModels).toBeNull();
  });

  it('is an empty list, not null, when releaseClaudeModels is given and nothing is unknown', () => {
    const result = parse(JSON.stringify(V1_BASE), {
      releaseClaudeModels: { 'claude-opus-5-5': ['high'] },
    });
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    expect(result.unknownModels).toEqual([]);
  });
});

describe('RP-603 slice 1 — parseRoleRouting: independence (shape only)', () => {
  it('parses a valid independence entry', () => {
    const result = parse(JSON.stringify(V2_BASE));
    if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result.problems)}`);
    expect(result.routing.independence).toEqual([
      { reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' },
    ]);
  });

  it('refuses a pair naming the same role as both reviewer and from, as invalid-independence', () => {
    const file = clone(V2_BASE);
    file.independence = [{ reviewer: 'code-reviewer', from: 'code-reviewer', differsBy: 'model' }];
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-independence');
  });

  it('refuses a reviewer that is not one of the six routed roles, as invalid-independence', () => {
    const file = clone(V2_BASE);
    file.independence = [{ reviewer: 'executor', from: 'code-reviewer', differsBy: 'model' }];
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-independence');
  });

  it('reports executor as its own reviewer once, as a wrong reviewer', () => {
    const file = clone(V2_BASE);
    file.independence = [{ reviewer: 'executor', from: 'executor', differsBy: 'model' }];
    expect(parse(JSON.stringify(file))).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid-independence',
          path: 'independence.0.reviewer',
          message: 'reviewer must be one of the six routed roles',
        },
      ],
    });
  });

  it('accepts from naming another routed role, not only executor', () => {
    const file = clone(V2_BASE);
    file.roles['security-scanner'] = { claude: { model: 'claude-opus-5-5', effort: 'high' } };
    file.independence = [
      { reviewer: 'code-reviewer', from: 'security-scanner', differsBy: 'model' },
    ];
    const result = parse(JSON.stringify(file));
    expect(
      result.ok,
      result.ok ? '' : JSON.stringify((result as { problems: Problem[] }).problems),
    ).toBe(true);
  });

  it('refuses a differsBy outside model/vendor, as invalid-independence', () => {
    const file = clone(V2_BASE);
    file.independence = [{ reviewer: 'code-reviewer', from: 'executor', differsBy: 'provider' }];
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('invalid-independence');
  });
});

describe('RP-603 slice 1 — parseRoleRouting: hostile shapes', () => {
  it('refuses invalid JSON, as not-json', () => {
    const result = parse('{ not json');
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-json');
  });

  it('refuses a JSON value that is not an object, as not-an-object', () => {
    const result = parse('[1, 2, 3]');
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('not-an-object');
  });

  it('refuses an unknown top-level key, as unknown-key', () => {
    const file = clone(V1_BASE);
    file.somethingElse = true;
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('unknown-key');
  });

  it('refuses text over 64 KiB before ever attempting to parse it as JSON', () => {
    // Deliberately invalid JSON padding: if size were checked only after an
    // attempted JSON.parse, this would surface as not-json instead.
    const oversized = `{${'a'.repeat(64 * 1024 + 1)}`;
    const result = parse(oversized);
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual(['too-large']);
  });

  it('accepts text at or under 64 KiB on its own size — no too-large finding from size alone', () => {
    const atLimit = JSON.stringify(V1_BASE);
    expect(Buffer.byteLength(atLimit, 'utf8')).toBeLessThan(64 * 1024);
    const result = parse(atLimit);
    expect(result.ok).toBe(true);
  });

  // Plain assignment to __proto__ would call its setter and never reach the text.
  const ownKey = (target: object, key: string, value: unknown) =>
    Object.defineProperty(target, key, { value, enumerable: true });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'treats role name %s as unknown-role or not-supported, and pollutes nothing',
    (role) => {
      const file = clone(V1_BASE);
      ownKey(file.roles, role, { claude: { model: 'claude-opus-5-5', effort: 'high' } });
      const result = parse(JSON.stringify(file));
      expect(result.ok).toBe(false);
      const codes = codesOf(result);
      expect(
        codes.some((c) => c === 'unknown-role' || c === 'not-supported'),
        codes.join(','),
      ).toBe(true);
      expect((Object.prototype as Record<string, unknown>).model).toBeUndefined();
      expect(({} as Record<string, unknown>).model).toBeUndefined();
    },
  );

  it.each(['__proto__', 'constructor', 'prototype'])(
    'treats top-level key %s as unknown-key, and pollutes nothing',
    (key) => {
      const file = clone(V1_BASE);
      ownKey(file, key, { polluted: true });
      const result = parse(JSON.stringify(file));
      expect(result.ok).toBe(false);
      expect(codesOf(result)).toContain('unknown-key');
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    },
  );

  it('never puts a raw control character from the file into a problem message', () => {
    const control = '\u0001';
    const file = clone(V1_BASE);
    file.roles[`bad-role-${control}-name`] = {
      claude: { model: 'claude-opus-5-5', effort: 'high' },
    };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    const problems = (result as { problems: Problem[] }).problems;
    for (const problem of problems) {
      // eslint-disable-next-line no-control-regex
      expect(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(problem.path + problem.message)).toBe(false);
    }
  });
});

describe('RP-603 slice 1 — parseRoleRouting: every problem in one call', () => {
  it('reports two independent violations in the same result rather than stopping at the first', () => {
    const file = clone(V1_BASE);
    file.roles.controller = { claude: { model: 'claude-opus-5-5', effort: 'high' } };
    file.somethingElse = true;
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    const codes = codesOf(result);
    expect(codes).toContain('not-supported');
    expect(codes).toContain('unknown-key');
  });
});

describe('RP-603 slice 1 — ROUTED_ROLES', () => {
  it('equals the roles of templates/agent-os/subagent-routing.json, in both directions', async () => {
    const policy = JSON.parse(await readFile(policyPath, 'utf8')) as {
      roles: Record<string, unknown>;
    };
    const tableRoles = Object.keys(policy.roles).sort();
    expect([...(ROUTED_ROLES as readonly string[])].sort()).toEqual(tableRoles);
  });
});

describe('parseRoleRouting: malformed values are refused, never ignored', () => {
  it.each([
    ['a list', ['claude-x'], 'invalid-model'],
    ['efforts that are not a list', { 'claude-x': 'high' }, 'invalid-effort'],
    ['an empty effort list', { 'claude-x': [] }, 'invalid-effort'],
    ['an unknown effort', { 'claude-x': ['huge'] }, 'invalid-effort'],
    ['an unknown effort after a known one', { 'claude-x': ['high', 'huge'] }, 'invalid-effort'],
    ['a model name with a newline', { 'claude\nx': ['high'] }, 'invalid-model'],
  ])('refuses claudeModels given as %s', (_name, claudeModels, code) => {
    const file = clone(V1_BASE);
    Object.assign(file, { claudeModels });
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain(code);
  });

  it.each([
    ['null', null],
    ['a string', 'claude-opus-5-5'],
    ['a list', []],
    ['an empty object', {}],
  ])('refuses a role given as %s, as empty', (_name, entry) => {
    const file = clone(V1_BASE);
    Object.assign(file.roles, { 'prose-reviewer': entry });
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('empty');
  });

  it('refuses an unknown field in an independence entry, as unknown-key', () => {
    const file = {
      schemaVersion: 2,
      roles: { executor: { opencode: { model: 'p/m' } } },
      independence: [
        { reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor', strict: true },
      ],
    };
    const result = parse(JSON.stringify(file));
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toContain('unknown-key');
  });

  const withExecutor = (extra: object, opencode: object = {}) => ({
    schemaVersion: 2,
    roles: { executor: { opencode: { model: 'p/m', ...opencode } } },
    ...extra,
  });

  it.each([
    [
      'a claude column field',
      { roles: { 'code-reviewer': { claude: { model: 'm', effort: 'high', x: 1 } } } },
    ],
    [
      'a codex column field',
      { roles: { 'code-reviewer': { codex: { model: 'm', effort: 'high', x: 1 } } } },
    ],
    ['an executor opencode field', withExecutor({}, { x: 1 })],
  ])('refuses an unknown name given as %s, as unknown-key', (_name, file) => {
    expect(codesOf(parse(JSON.stringify(file)))).toContain('unknown-key');
  });

  const rule = { reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' };
  it.each([
    ['an object', rule],
    ['a list of strings', ['code-reviewer']],
    ['an unknown reviewer', [{ ...rule, reviewer: 'nobody' }]],
    ['an unknown from', [{ ...rule, from: 'nobody' }]],
    ['an unknown differsBy', [{ ...rule, differsBy: 'mood' }]],
    ['a role compared with itself', [{ ...rule, from: 'code-reviewer' }]],
  ])('refuses independence given as %s, as invalid-independence', (_name, independence) => {
    const codes = codesOf(parse(JSON.stringify(withExecutor({ independence }))));
    expect(codes).toContain('invalid-independence');
  });

  it.each(['Vendor', 'a b', 'v'.repeat(33)])(
    'refuses the vendor %j, as invalid-vendor',
    (vendor) => {
      expect(codesOf(parse(JSON.stringify(withExecutor({}, { vendor }))))).toContain(
        'invalid-vendor',
      );
    },
  );

  it('reports at most fifty problems, then says there are more', () => {
    const roles = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`r${i}`, {}]));
    const { problems } = parse(JSON.stringify({ roles })) as { problems: unknown[] };
    expect(problems).toHaveLength(51);
    expect(problems.at(-1)).toEqual({
      code: 'too-many-problems',
      path: '',
      message: 'more than 50 problems were found; only the first 50 are reported',
    });
  });

  it.each([
    [5, 'not-text', 'the file content is not text'],
    [' '.repeat(64 * 1024 + 1), 'too-large', 'the file exceeds 64 KiB'],
    ['[]', 'not-an-object', 'the file is not a JSON object'],
    ['{', 'not-json', expect.any(String)],
  ])('the whole file refused as %#: one problem with an empty path', (text, code, message) => {
    expect(parse(text as string)).toEqual({ ok: false, problems: [{ code, path: '', message }] });
  });

  it('refuses a value that is not text, as not-text', () => {
    const result = parse(Buffer.from('{}') as unknown as string);
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual(['not-text']);
  });

  it.each([
    ['no model', { effort: 'high' }],
    ['a model with a space', { model: 'gpt 5', effort: 'high' }],
  ])('refuses a codex column with %s, as invalid-model', (_name, codex) => {
    const roles = { 'code-reviewer': { codex } };
    expect(codesOf(parse(JSON.stringify({ roles })))).toContain('invalid-model');
  });

  it.each(['kimi', '/m', 'p/'])('refuses the executor model %j, as invalid-model', (model) => {
    expect(codesOf(parse(JSON.stringify(withExecutor({}, { model }))))).toContain('invalid-model');
  });

  it('counts the size in bytes, not characters, as too-large', () => {
    const text = JSON.stringify({ roles: {}, pad: '\u00e9'.repeat(40_000) });
    expect(text.length).toBeLessThan(64 * 1024);
    expect(codesOf(parse(text))).toEqual(['too-large']);
  });

  it('treats a null release table as absent', () => {
    const options = { releaseClaudeModels: null } as unknown as {
      releaseClaudeModels?: Record<string, string[]>;
    };
    expect(parse(JSON.stringify(V1_BASE), options)).toEqual(parse(JSON.stringify(V1_BASE)));
  });

  it('returns every accepted value, and nothing else', () => {
    const claude = { model: 'claude-a', effort: 'high' };
    const codex = { model: 'gpt-x', effort: 'medium' };
    const opencode = { model: 'opencode/kimi-k3', vendor: 'moonshot' };
    const independence = [
      { reviewer: 'code-reviewer', from: 'executor', differsBy: 'vendor' },
      { reviewer: 'prose-reviewer', from: 'code-reviewer', differsBy: 'model' },
    ];
    const roles = {
      'code-reviewer': { claude, codex },
      'prose-reviewer': { codex },
      executor: { opencode },
    };
    expect(parse(JSON.stringify({ schemaVersion: 2, roles, independence }))).toEqual({
      ok: true,
      routing: { roles, independence },
      unknownModels: null,
    });
  });

  it('returns an executor without a vendor as written', () => {
    const roles = { executor: { opencode: { model: 'opencode/kimi-k3' } } };
    expect(parse(JSON.stringify({ schemaVersion: 2, roles }))).toStrictEqual({
      ok: true,
      routing: { roles },
      unknownModels: null,
    });
  });

  it('knows a model from the file alone and from the release alone', () => {
    const file = {
      claudeModels: { 'claude-file': ['high'] },
      roles: {
        'code-reviewer': { claude: { model: 'claude-file', effort: 'high' } },
        'prose-reviewer': { claude: { model: 'claude-release', effort: 'high' } },
        'test-writer': { claude: { model: 'claude-neither', effort: 'high' } },
      },
    };
    const result = parse(JSON.stringify(file), {
      releaseClaudeModels: { 'claude-release': ['high'] },
    });
    expect(result).toMatchObject({
      ok: true,
      unknownModels: [{ role: 'test-writer', model: 'claude-neither' }],
    });
  });

  it('prints no control byte of a file that is not JSON', () => {
    const result = parse('x\u001b[31mRED\u0007\u007f\u009b');
    expect(codesOf(result)).toEqual(['not-json']);
    const message = (result as { problems: { message: string }[] }).problems[0]?.message ?? '';
    expect(message).toContain('RED');
    expect(
      [...message].filter((char) => char < ' ' || (char >= '\u007f' && char <= '\u009f')),
    ).toEqual([]);
  });

  it('refuses the number 1 as a schemaVersion', () => {
    expect(codesOf(parse(JSON.stringify({ ...V1_BASE, schemaVersion: 1 })))).toEqual([
      'unsupported-version',
    ]);
  });

  const claude = { model: 'claude-a', effort: 'high' };
  const v2 = (rest: object) => ({
    schemaVersion: 2,
    roles: { 'code-reviewer': { claude } },
    ...rest,
  });
  const executor = (opencode: unknown) => ({ schemaVersion: 2, roles: { executor: { opencode } } });
  const reviewer = (entry: object) => ({ roles: { 'code-reviewer': entry } });
  it.each<[string, object, string[]]>([
    ['a null claude column', reviewer({ claude: null }), ['invalid-model', 'invalid-effort']],
    ['a null codex column', reviewer({ codex: null }), ['invalid-model', 'invalid-effort']],
    [
      'a codex column without an effort',
      reviewer({ codex: { model: 'gpt-x' } }),
      ['invalid-effort'],
    ],
    [
      'a codex effort that is a boolean',
      reviewer({ codex: { model: 'gpt-x', effort: true } }),
      ['invalid-effort'],
    ],
    [
      'an effort list that is an object',
      { claudeModels: { 'claude-a': {} }, ...reviewer({ claude }) },
      ['invalid-effort'],
    ],
    [
      'a badly named model used by a role',
      {
        claudeModels: { 'a b': ['low'] },
        ...reviewer({ claude: { model: 'a b', effort: 'high' } }),
      },
      ['invalid-model', 'invalid-model'],
    ],
    ['an executor model that is a number', executor({ model: 5 }), ['invalid-model']],
    ['an executor column that is a string', executor('x'), ['invalid-model']],
    ['an executor column that is null', executor(null), ['invalid-model']],
    ['a null vendor', executor({ model: 'opencode/x', vendor: null }), ['invalid-vendor']],
    ['a controller role', { roles: { controller: {} } }, ['not-supported']],
    ['an unknown role with nothing in it', { roles: { stranger: {} } }, ['empty']],
    [
      'an unknown role with a bad column',
      { roles: { stranger: { claude: {} } } },
      ['unknown-role'],
    ],
    [
      'a version 1 executor with a bad model',
      { roles: { executor: { opencode: { model: 'kimi' } } } },
      ['not-supported'],
    ],
    ['a null independence entry', v2({ independence: [null] }), ['invalid-independence']],
    ['a numeric independence entry', v2({ independence: [5] }), ['invalid-independence']],
    [
      'an empty independence entry',
      v2({ independence: [{}] }),
      ['invalid-independence', 'invalid-independence', 'invalid-independence'],
    ],
  ])('reports exactly the problems of %s', (_name, file, codes) => {
    expect(codesOf(parse(JSON.stringify(file)))).toEqual(codes);
  });

  it('accepts a file of exactly 64 KiB and a vendor of exactly 32 characters', () => {
    const file = JSON.stringify(executor({ model: 'opencode/x', vendor: 'v'.repeat(32) }));
    expect(parse(file.padEnd(64 * 1024))).toMatchObject({ ok: true });
    expect(codesOf(parse(file.padEnd(64 * 1024 + 1)))).toEqual(['too-large']);
  });
});

describe('parseRoleRouting: every refusal in full', () => {
  const claude = { model: 'm', effort: 'high' };
  const role = (entry: object) => ({ roles: { 'code-reviewer': entry } });
  const executor = (entry: object) => ({ schemaVersion: 2, roles: { executor: entry } });
  const pair = { reviewer: 'code-reviewer', from: 'executor', differsBy: 'model' };
  const pairs = (second: unknown) => ({
    ...executor({ opencode: { model: 'p/m' } }),
    independence: [pair, second],
  });
  const release =
    'the project file does not carry the release default; edit the release table instead';
  const claudeModel = 'claude model must be a non-empty string with no whitespace or quotes';
  const claudeEffort = 'claude effort must be one of low, medium, high, xhigh, max';
  const effortList = 'efforts must be a list from low, medium, high, xhigh, max';
  const executorModel = 'executor model must be a well-formed provider/model string';
  const inExecutor = 'roles.executor.opencode';

  it.each<[object, string, string, string]>([
    [{ ...role({ claude }), extra: 1 }, 'unknown-key', 'extra', 'unknown top-level key: extra'],
    [{ ...role({ claude }), unnamed: {} }, 'not-supported', 'unnamed', release],
    [
      { ...role({ claude }), schemaVersion: 1 },
      'unsupported-version',
      'schemaVersion',
      'schemaVersion must be 2 or omitted, for version 1',
    ],
    [
      { ...role({ claude }), claudeModels: [] },
      'invalid-model',
      'claudeModels',
      'claudeModels must be an object of model name to effort list',
    ],
    [
      { ...role({ claude }), claudeModels: { 'a b': ['low'] } },
      'invalid-model',
      'claudeModels.a b',
      'a claudeModels name has no whitespace or quotes',
    ],
    [
      { ...role({ claude }), claudeModels: { x: ['huge'] } },
      'invalid-effort',
      'claudeModels.x',
      effortList,
    ],
    [{ roles: {} }, 'empty', 'roles', 'the file declares no roles'],
    [
      { roles: { advisor: { claude } } },
      'not-supported',
      'roles.advisor',
      'role advisor is not supported',
    ],
    [role({}), 'empty', 'roles.code-reviewer', 'role code-reviewer configures nothing'],
    [
      { roles: { nobody: { claude } } },
      'unknown-role',
      'roles.nobody',
      'role nobody is not a routed role',
    ],
    [
      role({ claude, opencode: {} }),
      'not-supported',
      'roles.code-reviewer.opencode',
      'role code-reviewer does not support a opencode column',
    ],
    [
      role({ claude: { ...claude, x: 1 } }),
      'unknown-key',
      'roles.code-reviewer.claude.x',
      'unknown field on a claude column: x',
    ],
    [
      role({ claude: { effort: 'high' } }),
      'invalid-model',
      'roles.code-reviewer.claude.model',
      claudeModel,
    ],
    [
      role({ claude: { model: 'm', effort: 'huge' } }),
      'invalid-effort',
      'roles.code-reviewer.claude.effort',
      claudeEffort,
    ],
    [
      { ...role({ claude }), claudeModels: { m: ['low'] } },
      'invalid-effort',
      'roles.code-reviewer.claude.effort',
      'model m does not support effort high',
    ],
    [
      role({ codex: { ...claude, x: 1 } }),
      'unknown-key',
      'roles.code-reviewer.codex.x',
      'unknown field on a codex column: x',
    ],
    [
      role({ codex: { effort: 'high' } }),
      'invalid-model',
      'roles.code-reviewer.codex.model',
      'codex model must be a non-empty string with no whitespace or quotes',
    ],
    [
      role({ codex: { model: 'm', effort: 'High' } }),
      'invalid-effort',
      'roles.code-reviewer.codex.effort',
      'codex effort must be a plain lowercase word',
    ],
    [
      { roles: { executor: { opencode: { model: 'p/m' } } } },
      'not-supported',
      'roles.executor',
      'executor requires schemaVersion 2',
    ],
    [
      executor({ opencode: { model: 'p/m' }, codex: {} }),
      'not-supported',
      'roles.executor.codex',
      'executor supports only an opencode column',
    ],
    [
      executor({ opencode: null }),
      'invalid-model',
      `${inExecutor}.model`,
      'executor requires an opencode column with a model',
    ],
    [
      executor({ opencode: { model: 'p/m', x: 1 } }),
      'unknown-key',
      `${inExecutor}.x`,
      'unknown field on the executor opencode column: x',
    ],
    [
      executor({ opencode: { model: 'pm' } }),
      'invalid-model',
      `${inExecutor}.model`,
      executorModel,
    ],
    [
      executor({ opencode: { model: 'p/m', vendor: 'V' } }),
      'invalid-vendor',
      `${inExecutor}.vendor`,
      'vendor must be a short lowercase token',
    ],
    [
      { ...role({ claude }), independence: [] },
      'not-supported',
      'independence',
      'independence requires schemaVersion 2',
    ],
    [
      { ...executor({ opencode: { model: 'p/m' } }), independence: {} },
      'invalid-independence',
      'independence',
      'independence must be an array',
    ],
    [
      pairs('x'),
      'invalid-independence',
      'independence.1',
      'each independence entry must be an object',
    ],
    [
      pairs({ ...pair, x: 1 }),
      'unknown-key',
      'independence.1.x',
      'unknown field on an independence entry: x',
    ],
    [
      pairs({ ...pair, reviewer: 'x' }),
      'invalid-independence',
      'independence.1.reviewer',
      'reviewer must be one of the six routed roles',
    ],
    [
      pairs({ ...pair, from: 'x' }),
      'invalid-independence',
      'independence.1.from',
      'from must be a routed role or executor',
    ],
    [
      pairs({ ...pair, differsBy: 'x' }),
      'invalid-independence',
      'independence.1.differsBy',
      'differsBy must be model or vendor',
    ],
    [
      pairs({ ...pair, from: 'code-reviewer' }),
      'invalid-independence',
      'independence.1',
      'reviewer and from must not name the same role',
    ],
  ])('%j gives only %s at %s', (file, code, at, message) => {
    expect(parse(JSON.stringify(file))).toEqual({
      ok: false,
      problems: [{ code, path: at, message }],
    });
  });

  it.each([
    ['a/b', true],
    ['/b', false],
    ['a/', false],
    ['a/b/', true],
  ])('executor model %j is accepted: %s', (model, ok) => {
    expect(parse(JSON.stringify(executor({ opencode: { model } }))).ok).toBe(ok);
  });

  it.each([
    ['az', true],
    ['', false],
    ['a1', false],
    ['aA', false],
    ['Aa', false],
  ])('codex effort %j is accepted: %s', (effort, ok) => {
    expect(parse(JSON.stringify(role({ codex: { model: 'm', effort } }))).ok).toBe(ok);
  });

  it.each([
    ['az', true],
    ['09', true],
    ['.', true],
    ['-', true],
    ['', false],
    ['aA', false],
    ['Aa', false],
    ['a_b', false],
  ])('executor vendor %j is accepted: %s', (vendor, ok) => {
    const result = parse(JSON.stringify(executor({ opencode: { model: 'p/m', vendor } })));
    expect(result.ok).toBe(ok);
  });
});
