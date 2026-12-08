// RP-538 throwaway experiment helpers. Research only: nothing here ships in
// the payload, and nothing here is imported by product code.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** A minimal environment: no CLAUDE_*, CLAUDECODE, RIG_*, CODEX_* or provider keys leak in. */
export const cleanEnv = (extra = {}) => {
  const keep = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'SHELL', 'TMPDIR'];
  const env = { TERM: 'dumb' };
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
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
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // the group may already be gone
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // the group may already be gone
        }
      }, 5000).unref();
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
