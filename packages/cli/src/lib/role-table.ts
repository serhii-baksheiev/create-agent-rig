import { readBounded } from '../integrations/verify.js';
import {
  ROUTING_REL,
  describeProblems,
  loadRoleRoutingReader,
  readProjectRoutingText,
  releaseClaudeModels,
  releaseRoutingTable,
  type ClaudeOrCodexRoute,
  type ExecutorOpencodeRoute,
  type IndependenceEntry,
  type ReleaseRoutingTable,
  type RoleEntry,
} from './role-routing.js';

/** What `doctor` says about `.claude/subagent-routing.json`; reading it is role-routing.ts's job. */

export const RUNNER_REL = '.claude/runner.json';
const MAX_RUNNER_BYTES = 64 * 1024;
const MAX_AGENT_FILE_BYTES = 64 * 1024;

export type RoleTableStatus = 'pass' | 'warn' | 'fail';
export type RouteColumn = {
  model: string;
  effort?: string;
  source: 'project' | 'release';
  availability?: 'unchecked';
};
export type RoleTableEntry = {
  role: string;
  claude?: RouteColumn;
  codex?: RouteColumn;
  opencode?: RouteColumn;
};
export type RoleTableCheck = {
  id: 'role-routing' | 'role-independence';
  status: RoleTableStatus;
  reason: string;
  detail?: string;
  fix?: string;
};
export type RoleTableResult = {
  roles?: RoleTableEntry[];
  checks: RoleTableCheck[];
};

function effectiveClaude(
  role: string,
  roles: Record<string, RoleEntry>,
  release: ReleaseRoutingTable,
): ClaudeOrCodexRoute {
  return roles[role]?.claude ?? release.roles[role]!.claude;
}

function effectiveCodex(
  role: string,
  roles: Record<string, RoleEntry>,
  release: ReleaseRoutingTable,
): ClaudeOrCodexRoute {
  return roles[role]?.codex ?? release.roles[role]!.codex;
}

function buildOrdinaryEntry(
  role: string,
  roles: Record<string, RoleEntry>,
  release: ReleaseRoutingTable,
): RoleTableEntry {
  const claude = effectiveClaude(role, roles, release);
  const codex = effectiveCodex(role, roles, release);
  return {
    role,
    claude: {
      model: claude.model,
      effort: claude.effort,
      source: roles[role]?.claude ? 'project' : 'release',
    },
    codex: {
      model: codex.model,
      effort: codex.effort,
      source: roles[role]?.codex ? 'project' : 'release',
      availability: 'unchecked',
    },
  };
}

function buildExecutorEntry(executor: ExecutorOpencodeRoute): RoleTableEntry {
  return {
    role: 'executor',
    opencode: { model: executor.model, source: 'project', availability: 'unchecked' },
  };
}

function formatColumn(label: string, column: RouteColumn | undefined): string | null {
  if (!column) return null;
  const pin = column.effort === undefined ? column.model : `${column.model}/${column.effort}`;
  const availability = column.availability === 'unchecked' ? ', unchecked' : '';
  return `${label} ${pin} (${column.source}${availability})`;
}

/** One `role: ` line per entry, in the order `roles` already carries. */
export function roleLines(roles: RoleTableEntry[]): string[] {
  return roles.map((entry) => {
    const parts = [
      formatColumn('claude', entry.claude),
      formatColumn('codex', entry.codex),
      formatColumn('opencode', entry.opencode),
    ].filter((part): part is string => part !== null);
    return `role: ${entry.role}: ${parts.join(', ')}`;
  });
}

function singleLineValue(text: string, pattern: RegExp): string | null {
  const matches = [...text.matchAll(new RegExp(pattern.source, 'gm'))];
  return matches.length === 1 ? (matches[0]![1] ?? null) : null;
}

const AGENT_FILES = [
  {
    column: 'claude',
    rel: (role: string) => `.claude/agents/${role}.md`,
    model: /^model: (.+)$/,
    effort: /^effort: (.+)$/,
  },
  {
    column: 'codex',
    rel: (role: string) => `.codex/agents/${role}.toml`,
    model: /^model = "(.+)"$/,
    effort: /^model_reasoning_effort = "(.+)"$/,
  },
] as const;

/** Installed agent files that are unreadable or do not carry exactly the effective pins. */
async function differingAgentFiles(repoDir: string, table: RoleTableEntry[]): Promise<string[]> {
  const differing: string[] = [];
  for (const entry of table) {
    for (const { column, rel, model, effort } of AGENT_FILES) {
      const route = entry[column];
      if (route === undefined) continue;
      const file = await readBounded(repoDir, rel(entry.role), MAX_AGENT_FILE_BYTES);
      if (file.status === 'absent') continue;
      const text = file.status === 'ok' ? file.bytes.toString('utf8') : '';
      if (
        singleLineValue(text, model) !== route.model ||
        singleLineValue(text, effort) !== route.effort
      ) {
        differing.push(rel(entry.role));
      }
    }
  }
  return differing;
}

/** `.claude/runner.json` — absent or unreadable never claims a double
 * declaration; the runner refuses such a file on its own. */
async function runnerDeclaresExecutor(repoDir: string): Promise<boolean> {
  const file = await readBounded(repoDir, RUNNER_REL, MAX_RUNNER_BYTES);
  if (file.status !== 'ok') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.bytes.toString('utf8'));
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  return Object.hasOwn(parsed, 'harness') || Object.hasOwn(parsed, 'opencodeModel');
}

type ComparableRoute = { model: string; vendor: string };

function claudeComparable(route: ClaudeOrCodexRoute): ComparableRoute {
  return { model: route.model, vendor: 'anthropic' };
}
function codexComparable(route: ClaudeOrCodexRoute): ComparableRoute {
  return { model: route.model, vendor: 'openai' };
}
function executorComparable(executor: ExecutorOpencodeRoute): ComparableRoute {
  return { model: executor.model, vendor: executor.vendor ?? 'unknown' };
}

type DimensionVerdict = {
  status: RoleTableStatus;
  reason: 'independent' | 'vendor-unknown' | 'executor-not-declared' | 'same-model' | 'same-vendor';
};

const DIMENSION_RANK: Record<RoleTableStatus, number> = { fail: 2, warn: 1, pass: 0 };

/** An OpenCode model carries its provider, a Claude one does not. */
const modelName = (model: string): string => model.slice(model.lastIndexOf('/') + 1);

const INDEPENDENCE_FIX: Record<DimensionVerdict['reason'], string | undefined> = {
  independent: undefined,
  'same-model': `Give one of them another model in ${ROUTING_REL}, or remove the rule.`,
  'same-vendor': `Give one of them a model from another vendor in ${ROUTING_REL}, or remove the rule.`,
  'vendor-unknown': `Name roles.executor.opencode.vendor in ${ROUTING_REL}.`,
  'executor-not-declared': `Name roles.executor in ${ROUTING_REL}, or remove the rule.`,
};

function compareDimension(
  dimension: 'model' | 'vendor',
  a: ComparableRoute,
  b: ComparableRoute,
): DimensionVerdict {
  if (dimension === 'model') {
    return modelName(a.model) === modelName(b.model)
      ? { status: 'fail', reason: 'same-model' }
      : { status: 'pass', reason: 'independent' };
  }
  if (a.vendor === 'unknown' || b.vendor === 'unknown') {
    return { status: 'warn', reason: 'vendor-unknown' };
  }
  return a.vendor === b.vendor
    ? { status: 'fail', reason: 'same-vendor' }
    : { status: 'pass', reason: 'independent' };
}

function worseDimension(a: DimensionVerdict, b: DimensionVerdict): DimensionVerdict {
  return DIMENSION_RANK[b.status] > DIMENSION_RANK[a.status] ? b : a;
}

/** Against `executor` the Claude columns count; against another role, both columns do. */
function evaluateIndependenceEntry(
  entry: IndependenceEntry,
  roles: Record<string, RoleEntry>,
  release: ReleaseRoutingTable,
): DimensionVerdict {
  const reviewerClaude = claudeComparable(effectiveClaude(entry.reviewer, roles, release));
  if (entry.from === 'executor') {
    const executor = roles.executor?.opencode;
    if (executor === undefined) return { status: 'warn', reason: 'executor-not-declared' };
    return compareDimension(entry.differsBy, reviewerClaude, executorComparable(executor));
  }
  const reviewerCodex = codexComparable(effectiveCodex(entry.reviewer, roles, release));
  const fromClaude = claudeComparable(effectiveClaude(entry.from, roles, release));
  const fromCodex = codexComparable(effectiveCodex(entry.from, roles, release));
  return worseDimension(
    compareDimension(entry.differsBy, reviewerClaude, fromClaude),
    compareDimension(entry.differsBy, reviewerCodex, fromCodex),
  );
}

function independenceCheck(
  entries: IndependenceEntry[],
  roles: Record<string, RoleEntry>,
  release: ReleaseRoutingTable,
): RoleTableCheck {
  let worst: DimensionVerdict = { status: 'pass', reason: 'independent' };
  let worstEntry: IndependenceEntry | undefined;
  for (const entry of entries) {
    const verdict = evaluateIndependenceEntry(entry, roles, release);
    if (DIMENSION_RANK[verdict.status] > DIMENSION_RANK[worst.status]) {
      worst = verdict;
      worstEntry = entry;
    }
  }
  return {
    id: 'role-independence',
    status: worst.status,
    reason: worst.reason,
    ...(worstEntry
      ? {
          detail: `${worstEntry.reviewer} vs ${worstEntry.from}: ${worst.reason}`,
          fix: INDEPENDENCE_FIX[worst.reason],
        }
      : {}),
  };
}

/** Read-only. Never throws — a broken role file becomes a `fail`/`invalid`
 * check, never an exception, and changes no other doctor record. */
export async function inspectRoleRouting(repoDir: string): Promise<RoleTableResult> {
  try {
    const text = await readProjectRoutingText(repoDir);
    if (text === null) return { checks: [] };

    const { parseRoleRouting, ROUTED_ROLES } = await loadRoleRoutingReader();
    const result = parseRoleRouting(text, { releaseClaudeModels: await releaseClaudeModels() });

    if (!result.ok) {
      const codes = [...new Set(result.problems.map((p) => p.code))].join(', ');
      return {
        checks: [
          {
            id: 'role-routing',
            status: 'fail',
            reason: 'invalid',
            detail: codes,
            fix: `Fix ${ROUTING_REL}: ${describeProblems(result.problems)}.`,
          },
        ],
      };
    }

    const release = await releaseRoutingTable();
    const roles = result.routing.roles;
    const table: RoleTableEntry[] = ROUTED_ROLES.map((role) =>
      buildOrdinaryEntry(role, roles, release),
    );
    const executor = roles.executor?.opencode;
    if (executor) table.push(buildExecutorEntry(executor));

    const unknownModels = result.unknownModels ?? [];
    let routingCheck: RoleTableCheck;
    if (unknownModels.length > 0) {
      const detail = unknownModels.map((u) => `${u.role}: ${u.model}`).join(', ');
      routingCheck = {
        id: 'role-routing',
        status: 'fail',
        reason: 'unknown-model',
        detail,
        fix: `Correct the Claude model(s) in ${ROUTING_REL}, or list it under claudeModels there: ${detail}.`,
      };
    } else if (roles.executor && (await runnerDeclaresExecutor(repoDir))) {
      routingCheck = {
        id: 'role-routing',
        status: 'fail',
        reason: 'executor-declared-twice',
        fix: `Remove the executor route from one file: ${ROUTING_REL}'s roles.executor, or ${RUNNER_REL}'s harness/opencodeModel.`,
      };
    } else {
      const differing = await differingAgentFiles(repoDir, table);
      if (differing.length > 0) {
        routingCheck = {
          id: 'role-routing',
          status: 'warn',
          reason: 'agent-file-differs',
          detail: 'an installed agent file no longer carries its effective pins',
          fix: `Run create-agent-rig upgrade, or correct by hand a file you edited: ${differing.join(', ')}.`,
        };
      } else {
        routingCheck = { id: 'role-routing', status: 'pass', reason: 'configured' };
      }
    }

    const checks: RoleTableCheck[] = [routingCheck];
    const independence = unknownModels.length === 0 ? (result.routing.independence ?? []) : [];
    if (independence.length > 0) checks.push(independenceCheck(independence, roles, release));

    return { roles: table, checks };
  } catch (error) {
    return {
      checks: [
        {
          id: 'role-routing',
          status: 'fail',
          reason: 'invalid',
          detail: 'the role routing file could not be checked',
          fix: (error as Error).message,
        },
      ],
    };
  }
}
