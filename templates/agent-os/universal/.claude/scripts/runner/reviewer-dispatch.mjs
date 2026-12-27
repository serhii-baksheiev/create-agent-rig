/**
 * RP-620 — runs one reviewer role as its own Claude process and records its
 * answer. Pinned by `test/template/runner-reviewer-dispatch.test.ts` (absent
 * in a generated rig).
 *
 *   node reviewer-dispatch.mjs review --role <role> --agents-dir <dir>
 *     --config <runner.json> --prompt-file <file> --head <sha> --out <file>
 *
 * Exit 2: refused, no answer recorded. Exit 0: the record in --out holds the
 * answer, or `result: 'incomplete'` with a reason and the usage seen.
 *
 * Limits: it sets no time limit of its own; the caller wraps it in
 * check-run.mjs, and see › "a reviewer killed on its time limit leaves an
 * incomplete record with the usage seen". Claude loads the role definition from
 * the current directory, and see › "takes the pin from --agents-dir and does not
 * compare the role file it runs beside".
 */

import { spawn } from 'node:child_process';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClaudeArgv,
  inspectInit,
  MAX_STREAM_LINE_BYTES,
  minimalChildEnv,
  readAttemptPrompt,
  readCredentialFile,
  usageOf,
} from './claude-dispatch.mjs';
import { loadRunnerConfig } from './config.mjs';

const ROLE = /^[a-z0-9][a-z0-9-]*$/;

const readPin = async (agentsDir, role) => {
  if (!ROLE.test(role)) throw new Error('role must be a plain name');
  let text;
  try {
    text = await readFile(join(agentsDir, `${role}.md`), 'utf8');
  } catch (cause) {
    throw new Error(`role ${role} has no readable definition`, { cause });
  }
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf('---', 1);
  const line = lines[0] === '---' && end !== -1 ? lines.slice(1, end).find((l) => l.startsWith('model:')) : null;
  const model = line?.slice('model:'.length).trim();
  if (!model) throw new Error(`role ${role} pins no model`);
  return model;
};

const readGateToken = async (file) => {
  const name = 'gate.claudeTokenFile';
  try {
    return await readCredentialFile(file, {
      notRegularMessage: `${name} must be a regular file, not a symlink`,
      modeMessage: `${name} must be readable by its owner only (mode 0600 or stricter)`,
      sizeMessage: `${name} exceeds its size bound`,
      invalidLineMessage: `${name} must contain exactly one non-empty line`,
      controlMessage: `${name} contains a disallowed control byte`,
    });
  } catch (error) {
    throw new Error(error.code ? `${name} cannot be read: ${error.code}` : error.message, {
      cause: error,
    });
  }
};

/** Calls `onEvent` per stream line; a line over the bound is skipped. */
const readEvents = (stream, onEvent) => {
  let pending = [];
  let size = 0;
  const add = (part) => {
    size += part.length;
    if (size <= MAX_STREAM_LINE_BYTES) pending.push(part);
    else pending = [];
  };
  const flush = () => {
    if (size > 0 && size <= MAX_STREAM_LINE_BYTES) {
      try {
        onEvent(JSON.parse(Buffer.concat(pending).toString('utf8')));
      } catch {
        // Not an event.
      }
    }
    pending = [];
    size = 0;
  };
  stream.on('data', (chunk) => {
    let start = 0;
    for (let at = chunk.indexOf(0x0a); at !== -1; at = chunk.indexOf(0x0a, start)) {
      add(chunk.subarray(start, at));
      flush();
      start = at + 1;
    }
    add(chunk.subarray(start));
  });
  stream.on('end', flush);
};

/** The tokens the stream reported; `partial` when no result event came. */
const usageSeen = (events) => {
  const { source, input, output, cacheRead, cacheCreation } = usageOf(events);
  if (source === 'none') return null;
  const usage = { input, output, cacheRead, cacheCreation };
  return source === 'result' ? usage : { ...usage, partial: true };
};

const review = async ({ role, agentsDir, configPath, promptFile, headSha, out }) => {
  const loaded = loadRunnerConfig(await readFile(configPath, 'utf8'));
  if (!loaded.ok) throw new Error(loaded.reason);
  const { config } = loaded;
  const pin = await readPin(agentsDir, role);
  const prompt = await readAttemptPrompt(dirname(promptFile), promptFile);
  const tokenFile = config.gate?.claudeTokenFile;
  const token = tokenFile === undefined ? null : await readGateToken(tokenFile);

  const spending = [];
  const incomplete = (reason) => ({
    role,
    headSha,
    result: 'incomplete',
    reason,
    usage: usageSeen(spending),
  });
  // Renamed into place, so a kill never leaves half a record.
  const write = (record) => {
    writeFileSync(`${out}.tmp`, `${JSON.stringify(record)}\n`, 'utf8');
    renameSync(`${out}.tmp`, out);
  };
  // Written first and after each usage report, for a reviewer that is killed.
  write(incomplete('no-answer'));
  const spend = (event) => {
    spending.push(event);
    try {
      write(incomplete('no-answer'));
    } catch {
      // The write at the end reports a record that cannot be written.
    }
  };

  const argv = buildClaudeArgv(config, { mcpConfigPath: '{"mcpServers":{}}' });
  const child = spawn('claude', [...argv, '--agent', role], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: minimalChildEnv(token === null ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token }),
  });

  let started = false;
  let refusal = null;
  let result = null;
  readEvents(child.stdout, (event) => {
    if (event?.type === 'system' && event.subtype === 'init') {
      started = true;
      if (!inspectInit(event, config.allowedMcpServers).trusted) refusal ??= 'untrusted-init';
      else if (event.model !== pin) refusal ??= 'model-mismatch';
      if (refusal) child.kill();
    } else if (event?.type === 'result') {
      result = event;
      spend(event);
    } else if (event?.type === 'assistant') {
      const { id, usage } = event.message ?? {};
      spend({ type: 'assistant', message: { id, usage } });
    }
  });
  // A child that exits before reading its prompt closes the pipe.
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  const code = await new Promise((resolve) => {
    child.once('error', () => resolve('not-started'));
    child.once('close', resolve);
  });

  const text = result?.subtype === 'success' && result.is_error !== true ? result.result : null;
  if (refusal) return write(incomplete(refusal));
  if (code === 'not-started') return write(incomplete('claude-not-started'));
  if (code !== 0) return write(incomplete('claude-exit'));
  if (!started) return write(incomplete('no-init'));
  if (typeof text !== 'string' || text.trim() === '') return write(incomplete('no-answer'));
  if (token !== null && text.includes(token)) return write(incomplete('token-in-answer'));
  return write({ role, headSha, text, model: pin, usage: usageSeen(spending) });
};

const FLAGS = {
  '--role': 'role',
  '--agents-dir': 'agentsDir',
  '--config': 'configPath',
  '--prompt-file': 'promptFile',
  '--head': 'headSha',
  '--out': 'out',
};

const parseArgs = ([command, ...rest]) => {
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = Object.hasOwn(FLAGS, rest[i]) ? FLAGS[rest[i]] : null;
    if (name === null || !rest[i + 1]) throw new Error(`unknown or empty option: ${rest[i]}`);
    options[name] = rest[i + 1];
  }
  const complete = Object.values(FLAGS).every((name) => name in options);
  if (command !== 'review' || !complete) {
    throw new Error(`usage: reviewer-dispatch.mjs review ${Object.keys(FLAGS).join(' … ')} …`);
  }
  return options;
};

// By realpath: node resolves `import.meta.url` through symlinks, not `argv[1]`.
const invokedDirectly = () => {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(fileURLToPath(import.meta.url)) === real(process.argv[1]);
};

if (invokedDirectly()) {
  try {
    await review(parseArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
