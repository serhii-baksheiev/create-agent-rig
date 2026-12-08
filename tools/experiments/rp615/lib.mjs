// RP-538 throwaway experiment helpers, adapted for Windows by RP-615 (each
// change is marked "RP-615"). Research only: nothing here ships in the
// payload, and nothing here is imported by product code.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** A minimal environment: no CLAUDE_*, CLAUDECODE, RIG_*, CODEX_* or provider keys leak in. */
export const WIN32 = process.platform === 'win32';
// RP-615: Windows needs its own system variables to start anything (SystemRoot,
// ComSpec, PATHEXT) and finds the user's profile through USERPROFILE/APPDATA,
// not HOME. The npm global bin directory is appended so codex/opencode shims
// resolve; nothing is installed or changed there.
const WINDOWS_KEEP = [
  'SystemRoot',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
];
export const cleanEnv = (extra = {}) => {
  const keep = [
    'HOME',
    'PATH',
    'USER',
    'LOGNAME',
    'LANG',
    'SHELL',
    'TMPDIR',
    ...(WIN32 ? WINDOWS_KEEP : []),
  ];
  const env = { TERM: 'dumb' };
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  if (WIN32 && process.env.APPDATA)
    env.PATH = `${env.PATH ?? ''}${path.delimiter}${path.join(process.env.APPDATA, 'npm')}`;
  return { ...env, ...extra };
};

// RP-615: Node refuses to spawn a .cmd shim without a shell (EINVAL), and a
// multi-line prompt cannot cross cmd.exe. codex is an npm shim around a JS
// entry, so it is run as `node <entry>`; claude is a native .exe.
export const harnessCommand = (harness) => {
  if (!WIN32 || harness === 'claude') return [harness];
  // RP-615: the global @opencode/cli has its postinstall blocked by npm's
  // allowScripts, so its opencode.exe is a placeholder; a local copy under
  // %TEMP% (postinstall run by hand) is named here instead.
  if (harness === 'opencode' && process.env.RP615_OPENCODE_BIN)
    return [process.env.RP615_OPENCODE_BIN];
  const entries = {
    codex: ['@openai', 'codex', 'bin', 'codex.js'],
    opencode: ['@opencode', 'cli', 'bin', 'opencode.exe'],
  };
  const entry = path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', ...entries[harness]);
  return entry.endsWith('.js') ? [process.execPath, entry] : [entry];
};

// RP-615: Windows has no process groups; taskkill /T walks the parent links.
const killTree = (pid) => {
  if (WIN32) {
    spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), [
      '/pid',
      String(pid),
      '/T',
      '/F',
    ]);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // the group may already be gone
  }
};

const sha = (file) => {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
  } catch (error) {
    return error.code ?? 'unreadable';
  }
};

/** Hashes of the global harness configuration files the owner said must not change. */
export const globalConfigHashes = () => {
  const home = homedir();
  const files = [
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.codex/config.toml',
    '.codex/hooks.json',
    '.config/opencode/opencode.json',
    '.config/opencode/opencode.jsonc',
  ];
  const out = {};
  for (const rel of files) out[`~/${rel}`] = sha(path.join(home, rel));
  return out;
};

/** Names (never contents) of unattended flags present in the real ~/.claude. */
export const unattendedFlagNames = () => {
  const dir = path.join(homedir(), '.claude');
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('-loop-UNATTENDED'))
      .sort();
  } catch {
    return [];
  }
};

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv() }).trim();

/** What an observer may rely on: the origin's refs, the rig's tracked tree and its plan. */
export const snapshot = (rig) => {
  const refs = git(rig, ['ls-remote', 'origin']);
  const tracked = git(rig, ['ls-files', '-s']);
  const status = git(rig, ['status', '--porcelain']);
  const plan = existsSync(path.join(rig, 'PLAN.md')) ? sha(path.join(rig, 'PLAN.md')) : 'absent';
  const rulebook = sha(path.join(rig, '.claude/rules/autonomy.md'));
  return {
    originRefs: refs,
    trackedDigest: createHash('sha256').update(tracked).digest('hex').slice(0, 16),
    status,
    plan,
    rulebook,
  };
};

/** Run a command with a wall-clock bound; capture everything; never throw. */
export const runTimed = (cmd, args, { cwd, env, timeoutMs, input } = {}) =>
  new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: !WIN32 });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      if (!WIN32) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // the group may already be gone
        }
      }
      setTimeout(() => killTree(child.pid), WIN32 ? 0 : 5000).unref();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        exit: null,
        signal: null,
        timedOut,
        wallMs: Date.now() - started,
        stdout,
        stderr: stderr + String(error),
      });
    });
    child.on('close', (exit, signal) => {
      clearTimeout(timer);
      resolve({ exit, signal, timedOut, wallMs: Date.now() - started, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });

export const exists = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};
// RP-615: a claude stream's system/init event lists the operator's own MCP
// servers, connectors, plugins, skills and agents, and Codex logs its global MCP
// servers on stderr (rmcp::). That is an account inventory, not probe evidence:
// the init event keeps its probe-relevant fields and counts, and rmcp lines go.
// check-run keeps only the last 8192 bytes of a sole over-long last line, so a
// cut piece of an init event can arrive as a line that no longer parses; a line
// that does not parse and carries inventory keys is replaced by a marker.
const INVENTORY_MARKS =
  /mcp__|"(mcp_servers|slash_commands|skills|plugins|agents)"|"subtype":"init"/;
const INVENTORY_DROPPED =
  '[rp615: unparseable line with MCP, skill, plugin or agent names removed]';
const INIT_KEEP = [
  'type',
  'subtype',
  'model',
  'permissionMode',
  'claude_code_version',
  'output_style',
];
export const sanitizeStream = (text) =>
  text
    .split('\n')
    .filter((line) => !line.includes('rmcp::'))
    .map((line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return INVENTORY_MARKS.test(line) ? INVENTORY_DROPPED : line;
      }
      if (event?.type !== 'system' || event.subtype !== 'init' || 'rp615' in event) return line;
      const kept = Object.fromEntries(
        INIT_KEEP.filter((k) => k in event).map((k) => [k, event[k]]),
      );
      const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
      kept.mcpServerCount = servers.length;
      kept.mcpServersConnected = servers.filter((s) => s?.status === 'connected').length;
      kept.toolCount = Array.isArray(event.tools) ? event.tools.length : 0;
      kept.mcpToolCount = Array.isArray(event.tools)
        ? event.tools.filter((t) => String(t).startsWith('mcp__')).length
        : 0;
      kept.rp615 =
        'init event reduced: names of tools, MCP servers, plugins, skills, agents and commands removed';
      return JSON.stringify(kept);
    })
    .join('\n');

// RP-615: a run's events.jsonl can carry a harness log tail inside one JSON
// string (check-result data.tail), where line filtering cannot see it; each
// event's tail goes through sanitizeStream before the copy is redacted.
export const sanitizeEvents = (text) =>
  text
    .split('\n')
    .map((line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return sanitizeStream(line);
      }
      if (typeof event?.data?.tail === 'string') event.data.tail = sanitizeStream(event.data.tail);
      return JSON.stringify(event);
    })
    .join('\n');

// RP-615: on Windows the home directory appears in three spellings (and
// JSON-escaped in stream-json), and the account name on its own in some paths.
export const redact = (text) => {
  const home = homedir();
  const forms = [
    home,
    home.replace(/\\/g, '\\\\'),
    home.replace(/\\/g, '/'),
    home.replace(/^([A-Za-z]):\\/, (_, d) => `/${d.toLowerCase()}/`).replace(/\\/g, '/'),
  ];
  let out = text;
  for (const form of forms) out = out.split(form).join('~');
  const user = path.basename(home);
  if (user.length > 3) out = out.split(user).join('<user>');
  return out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
};
