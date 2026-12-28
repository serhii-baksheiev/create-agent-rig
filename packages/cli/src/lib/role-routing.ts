import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBoundedFileInRepo } from './bounded-file.js';
import { agentOsUniversalDir, templatesRoot } from '../templates.js';

/**
 * Reads a project's optional `.claude/subagent-routing.json` with the shipped
 * reader (`role-routing.mjs`) and applies it to rendered agent files.
 */

export const ROUTING_REL = '.claude/subagent-routing.json';

/** Above `parseRoleRouting`'s own 64 KiB cap, so an oversized file still
 * reaches that check and reports `too-large` itself, rather than being
 * rejected here with a less specific reason. */
const MAX_ROUTING_BYTES = 128 * 1024;

/** A user-facing failure: message is printed as-is, no stack trace. */
export class RoleRoutingError extends Error {}

export type ClaudeOrCodexRoute = { model: string; effort: string };
export type ExecutorOpencodeRoute = { model: string; vendor?: string };
export type RoleEntry = {
  claude?: ClaudeOrCodexRoute;
  codex?: ClaudeOrCodexRoute;
  opencode?: ExecutorOpencodeRoute;
};
export type IndependenceEntry = { reviewer: string; from: string; differsBy: 'model' | 'vendor' };
export type ParsedRouting = {
  roles: Record<string, RoleEntry>;
  independence?: IndependenceEntry[];
};
export type Problem = { code: string; path: string; message: string };
export type ParseResult =
  | {
      ok: true;
      routing: ParsedRouting;
      unknownModels: Array<{ role: string; model: string }> | null;
    }
  | { ok: false; problems: Problem[] };

export type RoleRoutingModule = {
  parseRoleRouting: (
    text: string,
    options?: { releaseClaudeModels?: Record<string, string[]> },
  ) => ParseResult;
  ROUTED_ROLES: readonly string[];
};

export async function loadRoleRoutingReader(): Promise<RoleRoutingModule> {
  const href = pathToFileURL(
    path.join(agentOsUniversalDir(), '.claude', 'scripts', 'runner', 'role-routing.mjs'),
  ).href;
  return (await import(href)) as RoleRoutingModule;
}

/** The release's own Claude model list (`templates/agent-os/subagent-routing.json`). */
export async function releaseClaudeModels(): Promise<Record<string, string[]>> {
  return (await releaseRoutingTable()).claudeModels;
}

export type ReleaseRoutingTable = {
  claudeModels: Record<string, string[]>;
  roles: Record<string, { claude: ClaudeOrCodexRoute; codex: ClaudeOrCodexRoute }>;
};

/** The release's own table (`templates/agent-os/subagent-routing.json`). */
export async function releaseRoutingTable(): Promise<ReleaseRoutingTable> {
  const raw = await readFile(
    path.join(templatesRoot(), 'agent-os', 'subagent-routing.json'),
    'utf8',
  );
  return JSON.parse(raw) as ReleaseRoutingTable;
}

/**
 * The project file's text, or `null` when it is absent. A symlink, a
 * non-regular file, or any other read failure is an error, never `null` — a
 * project file nobody could read is not the same thing as no project file.
 */
export async function readProjectRoutingText(repoDir: string): Promise<string | null> {
  const abs = path.join(repoDir, ...ROUTING_REL.split('/'));
  let stat;
  try {
    stat = await lstat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new RoleRoutingError(
      `unable to read ${ROUTING_REL}: ${(error as NodeJS.ErrnoException).code}`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new RoleRoutingError(`refusing to read ${ROUTING_REL}: it is a symlink`);
  }
  if (!stat.isFile()) {
    throw new RoleRoutingError(`refusing to read ${ROUTING_REL}: not a regular file`);
  }
  const bytes = await readBoundedFileInRepo(repoDir, abs, MAX_ROUTING_BYTES);
  if (bytes === null) {
    throw new RoleRoutingError(
      `unable to read ${ROUTING_REL}: not a regular file, too large, or outside the repository`,
    );
  }
  return bytes.toString('utf8');
}

export const describeProblems = (problems: Problem[]): string =>
  problems.map((p) => `${p.code}: ${p.message}${p.path === '' ? '' : ` (${p.path})`}`).join('; ');

/** The exact content line a role's route projects — exactly one of each is
 * required on the release file, and never written otherwise. */
function projectOneLine(text: string, rel: string, pattern: RegExp, replacement: string): string {
  const matches = text.match(new RegExp(pattern.source, 'gm')) ?? [];
  if (matches.length !== 1) {
    throw new RoleRoutingError(
      `refusing to project ${rel}: expected exactly one line matching ${pattern.source}, found ${matches.length}`,
    );
  }
  return text.replace(pattern, () => replacement);
}

function projectClaudeMarkdown(text: string, rel: string, route: ClaudeOrCodexRoute): string {
  const withModel = projectOneLine(text, rel, /^model: .*$/m, `model: ${route.model}`);
  return projectOneLine(withModel, rel, /^effort: .*$/m, `effort: ${route.effort}`);
}

function projectCodexToml(text: string, rel: string, route: ClaudeOrCodexRoute): string {
  const withModel = projectOneLine(text, rel, /^model = ".*"$/m, `model = "${route.model}"`);
  return projectOneLine(
    withModel,
    rel,
    /^model_reasoning_effort = ".*"$/m,
    `model_reasoning_effort = "${route.effort}"`,
  );
}

/**
 * Puts each named role's pins into the rendered agent files, in place. A role
 * the file omits keeps its release pins; `executor` has no agent file.
 */
export async function projectRoleRouting(
  repoDir: string,
  contents: Map<string, string>,
): Promise<void> {
  const text = await readProjectRoutingText(repoDir);
  if (text === null) return;

  const { parseRoleRouting } = await loadRoleRoutingReader();
  const result = parseRoleRouting(text, { releaseClaudeModels: await releaseClaudeModels() });
  if (!result.ok) {
    throw new RoleRoutingError(`invalid ${ROUTING_REL}: ${describeProblems(result.problems)}`);
  }
  if (result.unknownModels?.length) {
    const names = result.unknownModels.map((u) => `${u.role}: ${u.model}`).join(', ');
    throw new RoleRoutingError(`invalid ${ROUTING_REL}: unknown-model: ${names}`);
  }

  for (const [role, entry] of Object.entries(result.routing.roles)) {
    const mdRel = `.claude/agents/${role}.md`;
    const tomlRel = `.codex/agents/${role}.toml`;
    const md = contents.get(mdRel);
    if (entry.claude && md !== undefined) {
      contents.set(mdRel, projectClaudeMarkdown(md, mdRel, entry.claude));
    }
    const toml = contents.get(tomlRel);
    if (entry.codex && toml !== undefined) {
      contents.set(tomlRel, projectCodexToml(toml, tomlRel, entry.codex));
    }
  }
}
