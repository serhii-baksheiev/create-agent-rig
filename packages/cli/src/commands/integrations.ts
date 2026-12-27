import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  DECLARATION_REL,
  EXACT_VERSION_PATTERN,
  MAX_DECLARATION_BYTES,
  parseDeclaration,
  serializeDeclaration,
  type DeclaredIntegration,
} from '../integrations/declaration.js';
import {
  REGISTRY,
  NON_MCP_PROVIDER_IDS,
  type Harness,
  type ProviderDescriptor,
} from '../integrations/registry.js';
import { PLAYWRIGHT_MCP_VERSION, playwrightOverride } from '../integrations/playwright.js';
import { resolveReadableInside, resolveWritableInside } from '../lib/safe-path.js';
import { hasControlCharacter } from '../lib/safe-text.js';
import { editMcpServers, readMcpConfig } from '../integrations/mcp-json.js';
import { initFileContents } from './init.js';
import { MANIFEST_REL, parseManifest, sha256 } from '../lib/manifest.js';
import { subsystemsManifestPath } from '../lib/subsystems.js';
import {
  runSpecKitLifecycle,
  SPEC_KIT_VERSION,
  type SpecKitOptions,
  type SpecKitResult,
} from '../integrations/spec-kit.js';
import {
  findProbityConfig,
  PROBITY_CONFIG_CONTENTS,
  PROBITY_CONFIG_REL,
  PROBITY_VERSION,
  probityConfigHash,
} from '../integrations/probity.js';

const MCP = '.mcp.json';
const CODEX_CONFIG = '.codex/config.toml';
const MAX_MCP_BYTES = 64 * 1024;
type Snapshot = { rel: string; bytes: Buffer | null };
// `next: null` means "delete the file at `rel`" — needed only by the Probity
// config lane (RP-416): every other provider here only ever writes or
// rewrites a file, never removes one through this shared edit machinery.
type Edit = Snapshot & { next: Buffer | null };
export type IntegrationsCliResult = { exitCode: number; stdout: string; stderr: string };
export type IntegrationsCliOptions = {
  verb: string;
  args: string[];
  cwd: string;
  registry?: readonly ProviderDescriptor[];
  isTTY?: boolean;
  confirm?: (plan: string) => Promise<boolean>;
  runSpecKit?: typeof runSpecKitLifecycle;
  env?: NodeJS.ProcessEnv;
};
export const INTEGRATIONS_VERBS = ['list', 'add', 'apply', 'remove'] as const;
class Refusal extends Error {}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function serverFor({ id, version }: DeclaredIntegration) {
  if (id === 'figma-mcp')
    return { name: 'figma', server: { type: 'http', url: 'https://mcp.figma.com/mcp' } };
  if (id === 'atlassian-mcp')
    return { name: 'atlassian', server: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } };
  if (id === 'basic-memory')
    return { name: 'basic-memory', server: { command: 'uvx', args: ['basic-memory', 'mcp'] } };
  if (id === 'playwright-mcp')
    return {
      name: 'playwright',
      server: {
        command: 'npx',
        args: [`@playwright/mcp@${playwrightOverride(version) ?? PLAYWRIGHT_MCP_VERSION}`],
      },
    };
  throw new Refusal('not-in-matrix');
}
function codexSection(entry: DeclaredIntegration): string {
  const { name, server } = serverFor(entry);
  if ('type' in server && server.type === 'http')
    return `[mcp_servers.${name}]\nurl = ${JSON.stringify(server.url)}\n`;
  if ('command' in server && Array.isArray(server.args))
    return `[mcp_servers.${name}]\ncommand = ${JSON.stringify(server.command)}\nargs = [${server.args.map((arg) => JSON.stringify(arg)).join(', ')}]\n`;
  throw new Refusal('codex-provider-not-renderable');
}

async function hasMachineMemoryManifest(env: NodeJS.ProcessEnv): Promise<boolean> {
  let file: string;
  try {
    file = subsystemsManifestPath(env, process.platform);
  } catch {
    return false;
  }
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MCP_BYTES) return false;
  } catch {
    return false;
  }
  const flags =
    constants.O_RDONLY |
    (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, flags);
  } catch {
    return false;
  }
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.size > MAX_MCP_BYTES) return false;
    const bytes = Buffer.alloc(MAX_MCP_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_MCP_BYTES) return false;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, offset),
    );
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { entries?: { memory?: unknown } }).entries?.memory === 'object' &&
      (parsed as { entries?: { memory?: unknown } }).entries?.memory !== null
    );
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
function renderCodexConfig(base: string, entries: readonly DeclaredIntegration[]): Buffer {
  const sections = entries
    .filter((entry) => !NON_MCP_PROVIDER_IDS.has(entry.id) && entry.harnesses?.includes('codex'))
    .map((entry) => codexSection(entry))
    .sort((a, b) => a.localeCompare(b));
  return Buffer.from(
    `${base.replace(/\n*$/, '\n')}${sections.length ? `\n${sections.join('\n')}` : ''}`,
  );
}
async function snapshot(root: string, rel: string): Promise<Snapshot> {
  const resolved = await resolveReadableInside(root, rel, 'file');
  if (resolved.status === 'absent') return { rel, bytes: null };
  if (resolved.status !== 'ok') throw new Refusal('preimage-unreadable');
  const max = rel === DECLARATION_REL ? MAX_DECLARATION_BYTES : MAX_MCP_BYTES;
  const flags =
    constants.O_RDONLY |
    (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await open(resolved.path, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) throw new Refusal('preimage-unreadable-or-too-large');
    const buffer = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > max) throw new Refusal('preimage-too-large');
    return { rel, bytes: buffer.subarray(0, offset) };
  } finally {
    await handle.close();
  }
}
function decode(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Refusal('preimage-invalid-utf8');
  }
}
function readConfig(file: Snapshot) {
  if (file.bytes === null) return { mcpServers: {} as Record<string, unknown> };
  try {
    return readMcpConfig(decode(file.bytes));
  } catch {
    throw new Refusal('mcp-config-invalid-or-ambiguous');
  }
}
const equalBytes = (a: Buffer | null, b: Buffer | null) =>
  a === null ? b === null : b !== null && a.equals(b);
async function checkSnapshots(root: string, files: readonly Snapshot[]) {
  for (const file of files) {
    const current = await snapshot(root, file.rel);
    if (!equalBytes(current.bytes, file.bytes)) throw new Refusal('changed-since-plan');
  }
}
async function atomicWrite(root: string, rel: string, bytes: Buffer): Promise<void> {
  let dest = await resolveWritableInside(root, rel);
  if (dest === null) throw new Refusal('write-path-unsafe');
  await mkdir(path.dirname(dest), { recursive: true });
  dest = await resolveWritableInside(root, rel);
  if (dest === null) throw new Refusal('write-path-unsafe');
  const temporary = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.${randomBytes(12).toString('hex')}.tmp`,
  );
  let created = false;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    created = true;
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    if ((await resolveWritableInside(root, rel)) !== dest) throw new Refusal('write-path-changed');
    await rename(temporary, dest);
    created = false;
  } finally {
    if (created) await unlink(temporary).catch(() => undefined);
  }
}
async function applyEdits(root: string, preimages: Snapshot[], edits: Edit[]) {
  await checkSnapshots(root, preimages);
  for (const edit of edits) {
    if ((await resolveWritableInside(root, edit.rel)) === null)
      throw new Refusal('write-path-unsafe');
  }
  const written: Edit[] = [];
  try {
    for (const edit of edits) {
      await checkSnapshots(root, [{ rel: edit.rel, bytes: edit.bytes }]);
      if (edit.next === null) {
        const dest = await resolveWritableInside(root, edit.rel);
        if (dest === null) throw new Refusal('write-path-unsafe');
        await unlink(dest);
      } else {
        await atomicWrite(root, edit.rel, edit.next);
      }
      written.push(edit);
    }
  } catch (error) {
    let restored = true;
    for (const edit of written.reverse()) {
      try {
        await checkSnapshots(root, [{ rel: edit.rel, bytes: edit.next }]);
        if (edit.bytes !== null) await atomicWrite(root, edit.rel, edit.bytes);
        else {
          const dest = await resolveWritableInside(root, edit.rel);
          if (dest === null) throw new Refusal('rollback-path-unsafe');
          await unlink(dest);
        }
      } catch {
        restored = false;
      }
    }
    if (!restored) throw new Refusal('write-failed-rollback-incomplete');
    throw error;
  }
}

export async function runIntegrationsCommand(
  options: IntegrationsCliOptions,
): Promise<IntegrationsCliResult> {
  const json = options.args.includes('--json');
  const verb = INTEGRATIONS_VERBS.find((value) => value === options.verb);
  const respond = (
    payload: Record<string, unknown>,
    prose: string,
    exitCode = 0,
  ): IntegrationsCliResult => ({
    exitCode,
    stdout: json
      ? `${JSON.stringify({ schemaVersion: 1, command: 'setup', verb: verb ?? 'unknown', ...payload })}\n`
      : exitCode === 0
        ? `${prose}\n`
        : '',
    stderr: !json && exitCode !== 0 ? `${prose}\n` : '',
  });
  let upstreamApplied = false;
  let observed: SpecKitResult['observed'];
  try {
    if (verb === undefined)
      throw new Refusal(`unknown-verb; known: ${INTEGRATIONS_VERBS.join(', ')}`);
    if (options.args.some((arg) => hasControlCharacter(arg)))
      throw new Refusal('malformed-argument-control-character');
    const { values, positionals } = parseArgs({
      args: options.args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        ...(verb === 'list'
          ? {}
          : {
              yes: { type: 'boolean' as const },
              'dry-run': { type: 'boolean' as const },
              ...(verb === 'add'
                ? {
                    harness: { type: 'string' as const, multiple: true },
                    required: { type: 'boolean' as const },
                    version: { type: 'string' as const },
                    adopt: { type: 'boolean' as const },
                  }
                : {}),
            }),
      },
    });
    const registry = options.registry ?? REGISTRY;
    if (verb === 'list') {
      if (positionals.length) throw new Refusal('list-takes-no-provider');
      return respond(
        { integrations: registry },
        registry.map((entry) => `${entry.id}: ${entry.displayName}`).join('\n'),
      );
    }
    if (positionals.length > 1 || (verb !== 'apply' && positionals.length !== 1))
      throw new Refusal(verb === 'apply' ? 'at-most-one-id-required' : 'exactly-one-id-required');
    const id = positionals[0];
    if (id !== undefined && !registry.some((entry) => entry.id === id))
      throw new Refusal('not-in-matrix');
    if (values.adopt && id !== 'spec-kit' && id !== 'probity')
      throw new Refusal('adopt-only-for-spec-kit-or-probity');
    const [declarationFile, mcpFile, codexFile, manifestFile] = await Promise.all([
      snapshot(options.cwd, DECLARATION_REL),
      snapshot(options.cwd, MCP),
      snapshot(options.cwd, CODEX_CONFIG),
      snapshot(options.cwd, MANIFEST_REL),
    ]);
    const parsed =
      declarationFile.bytes === null
        ? { status: 'ok' as const, entries: [] as DeclaredIntegration[], rejected: [] }
        : parseDeclaration(decode(declarationFile.bytes), registry);
    if (parsed.status !== 'ok' || parsed.rejected.length)
      throw new Refusal('declaration-invalid-or-rejected');
    let entries = structuredClone(parsed.entries);
    let targets = structuredClone(parsed.targets);
    if (verb === 'add') {
      const previous = entries.find((entry) => entry.id === id);
      const requested: unknown = values.harness;
      if (
        requested !== undefined &&
        (!Array.isArray(requested) ||
          !requested.every((harness) => typeof harness === 'string') ||
          new Set(requested).size !== requested.length)
      )
        throw new Refusal('malformed-provider-selection');
      // Ahead of the declaration's own exact-version check (RP-445), so a
      // tag or range is refused for its version, not as a malformed selection.
      if (id === 'spec-kit' && values.version !== undefined && values.version !== SPEC_KIT_VERSION)
        throw new Refusal('spec-kit-pinned-version-and-upstream-ownership-required');
      if (
        id === 'probity' &&
        typeof values.version === 'string' &&
        !EXACT_VERSION_PATTERN.test(values.version)
      )
        throw new Refusal('probity-exact-version-required');
      // A declaration file may still carry a tag; a new override names one release.
      if (
        id === 'playwright-mcp' &&
        typeof values.version === 'string' &&
        !EXACT_VERSION_PATTERN.test(values.version)
      )
        throw new Refusal('playwright-mcp-exact-version-required');
      const harnesses = [
        ...new Set([
          ...(previous?.harnesses ?? []),
          ...(requested ?? previous?.harnesses ?? ['claude-code']),
        ]),
      ];
      const candidate = {
        ...previous,
        id: id!,
        selected: true as const,
        harnesses: harnesses as Harness[],
        ...(values.required !== undefined ? { required: values.required } : {}),
        ...(values.version !== undefined ? { version: values.version } : {}),
        ...(id === 'spec-kit' ? { version: values.version ?? SPEC_KIT_VERSION } : {}),
        ...(id === 'probity'
          ? { version: values.version ?? previous?.version ?? PROBITY_VERSION }
          : {}),
      };
      const checked = parseDeclaration(
        JSON.stringify({ schemaVersion: 1, integrations: [candidate] }),
        registry,
      );
      if (checked.status !== 'ok' || checked.rejected.length || checked.entries.length !== 1)
        throw new Refusal('malformed-provider-selection');
      entries = [...entries.filter((entry) => entry.id !== id), checked.entries[0]!];
    }
    const selected = entries.filter((entry) => id === undefined || entry.id === id);
    if (id !== undefined && !selected.length) throw new Refusal('integration-not-declared');
    const specKit = selected.find((entry) => entry.id === 'spec-kit');
    let upstreamOptions: SpecKitOptions | undefined;
    let upstreamPlan: string[] = [];
    if (specKit) {
      if (specKit.version !== SPEC_KIT_VERSION || specKit.targets !== undefined)
        throw new Refusal('spec-kit-pinned-version-and-upstream-ownership-required');
      upstreamOptions = {
        repoDir: options.cwd,
        operation: verb,
        harnesses: specKit.harnesses ?? [],
        managed: parsed.entries.some((entry) => entry.id === 'spec-kit'),
        adopt: values.adopt === true,
        consent: false,
      };
      const planned = await runSpecKitLifecycle(upstreamOptions);
      if (planned.reason !== 'consent-required')
        throw new Refusal(planned.reason ?? 'upstream-plan-refused');
      upstreamPlan = planned.plan;
      if (verb === 'remove') entries = entries.filter((entry) => entry.id !== 'spec-kit');
    }
    // RP-416: Probity is neither an MCP server nor upstream-managed like Spec
    // Kit — Rig generates a local `probity.config.mjs` and owns only that one
    // file's hash, never npm installing the package or running its launcher.
    const probity = selected.find((entry) => entry.id === 'probity');
    let probityPlan: string[] = [];
    let probityConfigSnapshot: Snapshot | undefined;
    let probityConfigNext: Buffer | null | undefined;
    let probityHandEditedConfig: string | undefined;
    if (probity) {
      // The declaration guarantees an exact version; one other than the
      // Rig-tested default is the repository's deliberate override (RP-445).
      if (probity.version === undefined) throw new Refusal('probity-pinned-version-required');
      const probityVersion = probity.version;
      const probityLabel =
        probityVersion === PROBITY_VERSION
          ? `Probity ${PROBITY_VERSION} (pinned)`
          : `Probity ${probityVersion} (declared; Rig-tested ${PROBITY_VERSION})`;
      const lookup = await findProbityConfig(options.cwd);
      if (lookup.status === 'unsafe') throw new Refusal('probity-config-unreadable');
      const existingRel = lookup.status === 'found' ? lookup.rel : undefined;
      // Ownership is judged ONLY against Rig's own filename
      // (`probity.config.mjs`) — never whatever filename `findProbityConfig`
      // happened to find first in discovery order, and never a coincidental
      // hash match on a different, hand-written filename (RP-416 round 2,
      // points 2 and 6).
      const ownConfigSnapshot = await snapshot(options.cwd, PROBITY_CONFIG_REL);
      const ownedMatch =
        probity.configHash !== undefined &&
        ownConfigSnapshot.bytes !== null &&
        probityConfigHash(ownConfigSnapshot.bytes) === probity.configHash;
      const probityConfigRel =
        ownedMatch || existingRel === undefined ? PROBITY_CONFIG_REL : existingRel;
      probityConfigSnapshot =
        probityConfigRel === PROBITY_CONFIG_REL
          ? ownConfigSnapshot
          : await snapshot(options.cwd, probityConfigRel);
      if (verb === 'remove') {
        entries = entries.filter((entry) => entry.id !== 'probity');
        probityConfigNext = ownedMatch ? null : probityConfigSnapshot.bytes;
        // A config is being KEPT for one of two reasons, both named in the
        // JSON result's `probityConfigKept` field: an adopted config (no
        // `configHash` at all) or a Rig-generated one whose bytes have since
        // drifted from the recorded hash. Either way the caller needs to
        // know WHICH file was preserved.
        if (existingRel !== undefined && !ownedMatch)
          probityHandEditedConfig =
            probity.configHash !== undefined && ownConfigSnapshot.bytes !== null
              ? PROBITY_CONFIG_REL
              : probityConfigRel;
        probityPlan = [
          `Probity ${probityVersion}: remove the declaration entry${
            ownedMatch
              ? ` and delete ${probityConfigRel}`
              : existingRel !== undefined
                ? ` and keep ${probityConfigRel} (hand-edited or adopted, not Rig's own bytes)`
                : ''
          }.`,
        ];
      } else if (ownedMatch) {
        // `probity.config.mjs` on disk already matches the recorded
        // `configHash` — this is Rig's own config, so add/apply is
        // idempotent over it: nothing to adopt, nothing to rewrite, and a
        // repeated `add` for a new harness only extends `harnesses` above
        // (RP-416 round 2, point 2).
        probityConfigNext = probityConfigSnapshot.bytes;
        probityPlan = [
          `${probityLabel}: ${probityConfigRel} already matches Rig's own generated bytes; nothing to write.`,
        ];
      } else if (existingRel !== undefined) {
        // Not Rig's bytes. `--adopt` takes ownership (the entry drops its
        // configHash, so doctor stops calling the edit drift); an entry the
        // declaration already records keeps the config exactly as it is, so
        // apply and a repeated add never refuse what an earlier add accepted.
        // Only a first add over a foreign config needs the explicit --adopt.
        const alreadyDeclared = parsed.entries.some((entry) => entry.id === 'probity');
        if (!values.adopt && !alreadyDeclared) throw new Refusal('probity-config-exists');
        probityConfigNext = probityConfigSnapshot.bytes;
        if (values.adopt) {
          const index = entries.findIndex((entry) => entry.id === 'probity');
          if (index !== -1) {
            const adopted = { ...entries[index]! };
            delete adopted.configHash;
            entries[index] = adopted;
          }
        }
        probityPlan = [
          values.adopt
            ? `${probityLabel}: adopt the existing ${probityConfigRel} without rewriting it.`
            : `${probityLabel}: keep the declared ${probityConfigRel} as it is.`,
          `Manual next step, not run by Rig: npm install -D @nizos/probity@${probityVersion}`,
        ];
      } else {
        probityConfigNext = Buffer.from(PROBITY_CONFIG_CONTENTS);
        const index = entries.findIndex((entry) => entry.id === 'probity');
        if (index !== -1)
          entries[index] = {
            ...entries[index]!,
            configHash: probityConfigHash(probityConfigNext),
          };
        probityPlan = [
          `${probityLabel}: write ${PROBITY_CONFIG_REL} with an enforceTdd() hook; never runs the launcher.`,
          `Manual next step, not run by Rig: npm install -D @nizos/probity@${probityVersion}`,
        ];
      }
    }
    // RP-315: BMAD TEA is an upstream-managed, advisory evidence provider —
    // Rig declares it and reads the upstream installer's own state, but
    // never installs, upgrades or removes it, and writes nothing beyond the
    // declaration entry itself.
    const bmadTea = selected.find((entry) => entry.id === 'bmad-tea');
    let bmadTeaPlan: string[] = [];
    if (bmadTea) {
      if (verb === 'remove') {
        entries = entries.filter((entry) => entry.id !== 'bmad-tea');
        bmadTeaPlan = [
          'BMAD TEA: remove the declaration entry only; Rig never installed it and touches nothing else.',
        ];
      } else {
        bmadTeaPlan = [
          'BMAD TEA: Rig declares it and reads its installation state, but never installs, upgrades or removes it.',
          'Manual next step, not run by Rig: npx bmad-method install --modules tea',
        ];
      }
    }
    const selectedMcp = selected.filter((entry) => !NON_MCP_PROVIDER_IDS.has(entry.id));
    const needsClaude = selectedMcp.some((entry) => entry.harnesses?.includes('claude-code'));
    const servers = needsClaude ? { ...readConfig(mcpFile).mcpServers } : {};
    const mcpChanges = new Map<string, unknown | undefined>();
    for (const entry of selectedMcp) {
      if (entry.harnesses === undefined || entry.harnesses.length === 0)
        throw new Refusal('harness-unsupported-or-pending');
      if (!entry.harnesses.includes('claude-code')) {
        if (verb === 'remove') entries = entries.filter((candidate) => candidate.id !== entry.id);
        continue;
      }
      const { name, server } = serverFor(entry);
      const exists = Object.hasOwn(servers, name);
      const ownership = entry.targets?.['claude-code']?.entryHash;
      // Rig's own unmodified entry is the one whose bytes still hash to the
      // recorded ownership; it is re-wired when the declared version moved (RP-445).
      if (exists && (ownership === undefined || hash(servers[name]) !== ownership))
        throw new Refusal('foreign-or-modified-mcp-entry');
      if (verb === 'remove') {
        if (!exists || ownership === undefined) throw new Refusal('owned-mcp-entry-absent');
        delete servers[name];
        entries = entries.filter((candidate) => candidate.id !== entry.id);
        mcpChanges.set(name, undefined);
      } else {
        if (!exists || ownership !== hash(server)) {
          servers[name] = server;
          mcpChanges.set(name, server);
        }
        entry.targets = { ...entry.targets, 'claude-code': { entryHash: hash(server) } };
      }
    }
    const codexSelected = selectedMcp.some((entry) => entry.harnesses?.includes('codex'));
    let nextCodex = codexFile.bytes;
    if (codexSelected) {
      const fragment = selectedMcp
        .filter((entry) => entry.harnesses?.includes('codex'))
        .map((entry) => codexSection(entry))
        .join('\n');
      const manifest =
        manifestFile.bytes === null ? null : parseManifest(decode(manifestFile.bytes));
      if (manifest === null) throw new Refusal('release-manifest-unreadable');
      const base = (
        await initFileContents(options.cwd, manifest.project, manifest.layers, undefined, {
          applyRoleRouting: false,
        })
      ).get(CODEX_CONFIG);
      if (base === undefined) throw new Refusal('release-codex-baseline-unavailable');
      if (codexFile.bytes === null) {
        if (verb !== 'apply' || targets?.codex === undefined)
          throw new Refusal('codex-config-absent-explicit-apply-required');
      } else if (targets?.codex !== undefined) {
        if (sha256(codexFile.bytes) !== targets.codex.fileHash)
          throw new Refusal(`codex-config-conflict; managed provider fragment:\n${fragment}`);
      } else if (manifest.files[CODEX_CONFIG] !== sha256(codexFile.bytes)) {
        throw new Refusal(
          `codex-config-not-release-baseline; managed provider fragment:\n${fragment}`,
        );
      }
      nextCodex = renderCodexConfig(base, entries);
      targets = { ...(targets ?? {}), codex: { fileHash: sha256(nextCodex) } };
    }
    const nextDeclaration = Buffer.from(serializeDeclaration(entries, targets));
    if (nextDeclaration.length > MAX_DECLARATION_BYTES) throw new Refusal('declaration-too-large');
    const nextMcp =
      mcpChanges.size > 0
        ? Buffer.from(
            editMcpServers(
              mcpFile.bytes === null ? '{\n  "mcpServers": {}\n}\n' : decode(mcpFile.bytes),
              mcpChanges,
            ),
          )
        : mcpFile.bytes;
    if (nextMcp !== null && nextMcp.length > MAX_MCP_BYTES)
      throw new Refusal('mcp-config-too-large');
    const edits: Edit[] = [];
    if (!equalBytes(mcpFile.bytes, nextMcp) && nextMcp !== null)
      edits.push({ ...mcpFile, next: nextMcp });
    if (!equalBytes(codexFile.bytes, nextCodex) && nextCodex !== null)
      edits.push({ ...codexFile, next: nextCodex });
    if (!equalBytes(declarationFile.bytes, nextDeclaration))
      edits.push({ ...declarationFile, next: nextDeclaration });
    if (
      probityConfigSnapshot !== undefined &&
      probityConfigNext !== undefined &&
      !equalBytes(probityConfigSnapshot.bytes, probityConfigNext)
    )
      edits.push({ ...probityConfigSnapshot, next: probityConfigNext });
    const basicMemory = selected.some((entry) => entry.id === 'basic-memory');
    const coexistence =
      basicMemory && (await hasMachineMemoryManifest(options.env ?? process.env))
        ? ' existing Memory subsystem detected; Basic Memory can coexist, but this setup does not connect them.'
        : '';
    const basicBoundary = basicMemory
      ? ' Basic Memory is a wiring-only preview: it configures local, per-machine storage only; does not automatically access Memory; does not synchronize across machines; and uvx is a launcher, not a verified runtime.'
      : '';
    const playwright = selected.find((entry) => entry.id === 'playwright-mcp');
    const playwrightBoundary = playwright
      ? ` Playwright MCP is launched by npx at ${playwrightOverride(playwright.version) ?? PLAYWRIGHT_MCP_VERSION}, fetched from the configured npm registry at the first harness launch; npx is a launcher, not a verified runtime, and browser verification through it is attended only.`
      : '';
    // The MCP authorization/connectivity/trust disclaimer only applies to an
    // actual MCP provider selection — Probity is neither an MCP server nor
    // rendered into any MCP config, so a Probity-only plan never carries it.
    const mcpBoundary = selectedMcp.length
      ? ' MCP wiring does not verify authorization, connectivity or trust.'
      : '';
    const plan = `${verb}: ${selected.map((entry) => entry.id).join(', ') || 'no integrations'}; write ${edits.map((edit) => edit.rel).join(', ') || 'nothing'}.${mcpBoundary}${basicBoundary}${playwrightBoundary}${coexistence}${upstreamPlan.length ? '\n' + upstreamPlan.join('\n') : ''}${probityPlan.length ? '\n' + probityPlan.join('\n') : ''}${bmadTeaPlan.length ? '\n' + bmadTeaPlan.join('\n') : ''}`;
    if (values['dry-run'])
      return respond({ outcome: 'planned', dryRun: true, changed: false, plan }, plan);
    if (
      !values.yes &&
      (json ||
        options.isTTY === false ||
        options.confirm === undefined ||
        !(await options.confirm(plan)))
    )
      throw new Refusal('yes-required-for-json-or-noninteractive');
    const preimages = [
      declarationFile,
      mcpFile,
      codexFile,
      manifestFile,
      ...(probityConfigSnapshot === undefined ? [] : [probityConfigSnapshot]),
    ];
    await checkSnapshots(options.cwd, preimages);
    if (upstreamOptions) {
      const rechecked = await runSpecKitLifecycle(upstreamOptions);
      if (
        rechecked.reason !== 'consent-required' ||
        JSON.stringify(rechecked.plan) !== JSON.stringify(upstreamPlan)
      )
        throw new Refusal('changed-since-plan');
      const result = await (options.runSpecKit ?? runSpecKitLifecycle)({
        ...upstreamOptions,
        consent: true,
      });
      observed = result.observed;
      if (!result.ok)
        throw new Refusal(result.reason ?? 'upstream-incomplete-use-adopt-and-status');
      upstreamApplied = true;
    }
    // An upstream lifecycle may rewrite files this operation neither writes nor
    // reads: Spec Kit regenerates .codex/config.toml, as CRLF on Windows. The
    // Codex config and release manifest are inputs only when a Codex MCP entry
    // is rendered, so only then must they still match the plan.
    await applyEdits(
      options.cwd,
      upstreamApplied && !codexSelected ? [declarationFile, mcpFile] : preimages,
      edits,
    );
    return respond(
      {
        outcome: verb === 'remove' ? 'removed' : 'written',
        changed: edits.length !== 0,
        ...(id === undefined ? {} : { id }),
        integrations: entries,
        ...(observed === undefined ? {} : { observed }),
        ...(probityHandEditedConfig === undefined
          ? {}
          : { probityConfigKept: probityHandEditedConfig }),
      },
      plan,
    );
  } catch (error) {
    const failure =
      error instanceof Refusal ? error.message : 'invalid-arguments-or-unreadable-state';
    const reason = upstreamApplied
      ? `upstream-success-intent-not-recorded; use adopt/status; ${failure}`
      : failure;
    const diagnosis =
      observed === undefined ? '' : `\nUpstream status: ${JSON.stringify(observed)}`;
    return respond(
      { outcome: 'refused', reason, ...(observed === undefined ? {} : { observed }) },
      `setup: ${reason}${diagnosis}`,
      1,
    );
  }
}
