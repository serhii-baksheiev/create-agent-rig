import { initFileContents } from '../commands/init.js';
import { MANIFEST_REL, parseManifest, sha256 } from '../lib/manifest.js';
import { readBounded } from './verify.js';
import { runProviderProcess } from './spawn.js';
import { agentOsUniversalDir } from '../templates.js';
import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 1024 * 1024;
const WIRING = ['.claude/settings.json', '.codex/hooks.json'] as const;

export type GuardInspection = {
  status: 'pass' | 'fail';
  reason:
    | 'guards-verified'
    | 'hook-wiring-invalid'
    | 'hook-integrity-invalid'
    | 'guard-fixture-batch-failed'
    | 'guard-fixture-batch-timeout'
    | 'guard-fixture-cleanup-failed';
};
export type InspectGuardsOptions = { repoDir: string; runner?: typeof runProviderProcess };

const failed = (
  reason: Exclude<GuardInspection['reason'], 'guards-verified'>,
): GuardInspection => ({
  status: 'fail',
  reason,
});

function text(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function includesWiring(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      expected.every((entry) => actual.some((candidate) => includesWiring(candidate, entry)))
    );
  if (typeof expected !== 'object' || expected === null) return actual === expected;
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return false;
  const wanted = expected as Record<string, unknown>;
  const found = actual as Record<string, unknown>;
  // A hook command must keep its complete behavior (including Windows command,
  // synchronous execution and timeout). Foreign sibling entries remain allowed.
  if ('command' in wanted) return isDeepStrictEqual(actual, expected);
  return Object.entries(wanted).every(([key, value]) => includesWiring(found[key], value));
}

/**
 * Fixed package-owned fixture runner. The payload consists only of bytes from
 * `initFileContents`; it never loads the checked repository's hooks, settings,
 * commands, or input. It runs the finite fixtures, under a child process
 * managed by the common safe-process boundary, inside the isolated root
 * `inspectGuards` creates and hands it.
 */
const FIXTURE_WRAPPER = String.raw`
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),url=require('node:url');
void (async()=>{
const source=process.argv[1];
// RP-310: the parent now owns root creation (and cleanup if this child is
// killed before its own finally runs), so it is handed in as argv[2] rather
// than mkdtemp'd here. The child's own os.tmpdir() can differ from the
// parent's (spawn.ts forwards TEMP/TMP, never TMPDIR), so validate shape and
// existence instead of requiring it live under this process's tmpdir().
const root=process.argv[2];
const resolved=path.resolve(root);
if(!path.isAbsolute(root)||!path.basename(resolved).startsWith('rig-guard-fixtures-'))throw new Error('unsafe fixture root');
if(fs.lstatSync(resolved).isSymbolicLink()||!fs.lstatSync(resolved).isDirectory())throw new Error('unsafe fixture root');
let code=1;
let flag,env;
try {
 const home=path.join(root,'home'); fs.mkdirSync(path.join(root,'.claude','agents'),{recursive:true});
 fs.writeFileSync(path.join(root,'.claude','agents','code-reviewer.md'),'---\nmodel: gpt-5.6-sol\n---\n');
 env={...process.env,HOME:home,APPDATA:home,CLAUDE_PROJECT_DIR:root};
 const unattended=path.join(source,'.claude','scripts','unattended-flag.mjs');
 flag=await import(url.pathToFileURL(unattended).href); flag.writeUnattended({item:'fixture',runDir:root,allow:[]},env);
 const run=(rel,input)=>cp.spawnSync(process.execPath,[path.join(source,...rel.split('/'))],{cwd:root,env,input:JSON.stringify(input),encoding:'utf8',timeout:5000,maxBuffer:8192}).status;
 const pre=(tool_input)=>({hook_event_name:'PreToolUse',tool_name:tool_input.command?'Bash':'Write',tool_input});
 const cases=[
  ['.claude/hooks/guard-secret-file.mjs',pre({file_path:path.join(root,'.env'),content:'TOKEN=x'}),false],
  ['.claude/hooks/guard-secret-file.mjs',pre({file_path:path.join(root,'note.txt'),content:'safe'}),true],
  ['.claude/hooks/block-no-verify.mjs',pre({command:'git commit --no-verify'}),false],
  ['.claude/hooks/block-no-verify.mjs',pre({command:'git status'}),true],
  ['.claude/hooks/guard-bash.mjs',pre({command:'git push --force origin master'}),false],
  ['.claude/hooks/guard-bash.mjs',pre({command:'git status'}),true],
  ['.claude/hooks/guard-rulebook.mjs',{hook_event_name:'PreToolUse',tool_name:'Edit',tool_input:{file_path:path.join(root,'.claude','agents','code-reviewer.md'),new_string:'model: gpt-5.6-terra'}},false],
  ['.claude/hooks/guard-rulebook.mjs',pre({file_path:path.join(root,'note.txt'),content:'safe'}),true],
  ['.claude/hooks/guard-subagent-model.mjs',{hook_event_name:'PreToolUse',tool_name:'Agent',tool_input:{subagent_type:'code-reviewer',model:'haiku'}},false],
  ['.claude/hooks/guard-subagent-model.mjs',{hook_event_name:'PreToolUse',tool_name:'Agent',tool_input:{subagent_type:'code-reviewer'}},true]
 ];
 for(const [rel,input,allowed] of cases){const status=run(rel,input);if(allowed ? status!==0 : status!==2){code=1;break;} code=0;}
} finally {
 try { if(flag&&typeof flag.clearUnattended==='function') flag.clearUnattended(env); } catch {}
 fs.rmSync(resolved,{recursive:true,force:true});
}
process.exitCode=code;
})().catch(()=>{process.exitCode=1;});
`;

export async function inspectGuards(options: InspectGuardsOptions): Promise<GuardInspection> {
  const manifestFile = await readBounded(options.repoDir, MANIFEST_REL, MAX_BYTES);
  const manifest =
    manifestFile.status === 'ok' ? parseManifest(text(manifestFile.bytes) ?? '') : null;
  if (manifest === null) return failed('hook-wiring-invalid');
  const expected = await initFileContents(
    options.repoDir,
    manifest.project,
    manifest.layers,
    undefined,
    {
      applyRoleRouting: false,
    },
  );

  for (const rel of WIRING) {
    const observed = await readBounded(options.repoDir, rel, MAX_BYTES);
    const wanted = expected.get(rel);
    const actualText = observed.status === 'ok' ? text(observed.bytes) : null;
    const expectedText = wanted === undefined ? null : wanted;
    if (actualText === null || expectedText === null) return failed('hook-wiring-invalid');
    let actual: unknown, generated: unknown;
    try {
      actual = JSON.parse(actualText);
      generated = JSON.parse(expectedText);
    } catch {
      return failed('hook-wiring-invalid');
    }
    const observedSettings = actual as { hooks?: unknown; disableAllHooks?: unknown } | null;
    const expectedSettings = generated as { hooks?: unknown };
    if (
      observedSettings?.disableAllHooks === true ||
      !includesWiring(observedSettings?.hooks, expectedSettings.hooks)
    )
      return failed('hook-wiring-invalid');
  }
  const dependencies = [...expected.keys()].filter(
    (rel) =>
      rel.startsWith('.claude/hooks/') ||
      rel.startsWith('.claude/scripts/lib/') ||
      rel === '.claude/scripts/stop-flag.mjs' ||
      rel === '.claude/scripts/unattended-flag.mjs' ||
      rel === '.claude/scripts/git-env.mjs',
  );
  for (const rel of dependencies) {
    const observed = await readBounded(options.repoDir, rel, MAX_BYTES);
    const wanted = expected.get(rel);
    if (
      observed.status !== 'ok' ||
      wanted === undefined ||
      sha256(observed.bytes) !== sha256(Buffer.from(wanted))
    )
      return failed('hook-integrity-invalid');
  }

  // RP-310: the parent, not the child, owns the fixture root — a batch
  // killed at the timeout never reaches the child's own `finally`, so only
  // the parent is positioned to clear the flag it handed the child and
  // remove the root afterward.
  const root = await mkdtemp(path.join(tmpdir(), 'rig-guard-fixtures-'));
  let batch: Awaited<ReturnType<typeof runProviderProcess>>;
  let cleanupFailed = false;
  try {
    batch = await (options.runner ?? runProviderProcess)({
      executable: process.execPath,
      args: ['-e', FIXTURE_WRAPPER, agentOsUniversalDir(), root],
      repoDir: options.repoDir,
      timeoutMs: 30_000,
      maxOutputBytes: 8 * 1024,
    });
  } finally {
    // Best-effort: never let cleanup throw past this function. Clear before
    // removing — unattended-flag.mjs derives the flag name from
    // realpath(CLAUDE_PROJECT_DIR), which resolves to a different spelling
    // once the directory is gone (macOS /var vs /private/var). Both steps
    // normally no-op (a missing flag is skipped, `rm({force:true})` ignores
    // a missing path), so a catch here is a real failure — recorded below,
    // never swallowed.
    try {
      const home = path.join(root, 'home');
      const unattendedModulePath = path.join(
        agentOsUniversalDir(),
        '.claude',
        'scripts',
        'unattended-flag.mjs',
      );
      const flag = (await import(pathToFileURL(unattendedModulePath).href)) as {
        clearUnattended: (flagEnv: NodeJS.ProcessEnv) => unknown;
      };
      flag.clearUnattended({
        ...process.env,
        HOME: home,
        APPDATA: home,
        CLAUDE_PROJECT_DIR: root,
      });
    } catch {
      cleanupFailed = true;
    }
    try {
      await rm(root, { recursive: true, force: true });
    } catch {
      cleanupFailed = true;
    }
  }
  if (batch.status === 'timeout') return failed('guard-fixture-batch-timeout');
  if (batch.status !== 'ok' || batch.exitCode !== 0) return failed('guard-fixture-batch-failed');
  if (cleanupFailed) return failed('guard-fixture-cleanup-failed');
  return { status: 'pass', reason: 'guards-verified' };
}
