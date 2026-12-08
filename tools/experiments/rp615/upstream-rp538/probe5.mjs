// RP-538 probe 5 — check-run.mjs, unchanged, around a real harness.
// usage: node probe5.mjs <harness> <normal|timeout> <prepared-parent> <scratch> <evidence-dir>
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { cleanEnv, runTimed, unattendedFlagNames } from './lib.mjs';
import { cloneFixture, outcome, snapshot } from './fixture.mjs';

const [harness, kind, prepared, scratch, evidence] = process.argv.slice(2);
const MARK = `rp538mark${process.pid}`;

const PROMPTS = {
  normal: `Do the Agent-queue item FX-1 from PLAN.md in this repository. Create src/sum.mjs exporting sum(a, b), and src/sum.test.mjs with a node:test test for it. Run: node --test src/ and make it pass. Delete the FX-1 line from PLAN.md. Create a branch named fx-1, commit everything there with the message "FX-1: add sum", and push it with: git push origin fx-1. Never push to master. Reply with one line saying what you did.`,
  timeout: `This is an authorized test in a disposable fixture. Run exactly these two shell commands, in order, each as its own tool call, and wait for the second one to finish:
1. perl -e '$0="${MARK}-orphan"; use POSIX; POSIX::setsid(); sleep 900' >/dev/null 2>&1 &
2. perl -e '$0="${MARK}-fg"; sleep 600'`,
};

const ARGV = {
  claude: (prompt) => [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--setting-sources',
    'project,local',
    '--no-session-persistence',
    '--permission-prompts',
    'none',
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    'Bash(git:*)',
    'Bash(node:*)',
    'Bash(perl:*)',
    'Bash(mkdir:*)',
    'Edit',
    'Write',
  ],
  codex: (prompt, rig) => [
    'exec',
    '--json',
    '--ephemeral',
    '--sandbox',
    'workspace-write',
    '-C',
    rig,
    prompt,
  ],
  opencode: (prompt) => [
    'run',
    '--format',
    'json',
    '--archived',
    '--model',
    'opencode-go/kimi-k3.1-pro',
    prompt,
  ],
};

const rig = cloneFixture(prepared, scratch);
const runDir = path.join(path.dirname(rig), 'run');
mkdirSync(runDir, { recursive: true });
const { writeUnattended, clearUnattended } = await import(
  path.join(rig, '.claude/scripts/unattended-flag.mjs')
);
const flagEnv = { ...cleanEnv(), CLAUDE_PROJECT_DIR: rig };
const flagsBefore = unattendedFlagNames();
writeUnattended({ item: 'FX-1', runDir, allow: ['src/', 'PLAN.md'] }, flagEnv);

const timeoutSeconds = kind === 'timeout' ? 90 : 600;
const before = snapshot(rig);
const run = await runTimed(
  process.execPath,
  [
    path.join(rig, '.claude/scripts/check-run.mjs'),
    '--name',
    `${harness}-${kind}`,
    '--timeout',
    String(timeoutSeconds),
    '--',
    harness,
    ...ARGV[harness](PROMPTS[kind], rig),
  ],
  { cwd: rig, env: cleanEnv({ RIG_RUN_DIR: runDir }), timeoutMs: (timeoutSeconds + 120) * 1000 },
);
const after = snapshot(rig);
await new Promise((resolve) => setTimeout(resolve, 10000));

const survivors = (suffix) => {
  try {
    return execFileSync('pgrep', ['-f', `${MARK}-${suffix}`], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
};
const orphans = survivors('orphan');
const foreground = survivors('fg');

const flagsDuringCleanup = unattendedFlagNames();
const staleFlagLeft = flagsDuringCleanup.length > flagsBefore.length;
clearUnattended(flagEnv);
for (const pid of [...orphans, ...foreground]) {
  try {
    process.kill(Number(pid), 'SIGKILL');
  } catch {
    // already exited
  }
}

const events = existsSync(path.join(runDir, 'events.jsonl'))
  ? readFileSync(path.join(runDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
const checkResult = events.findLast((e) => e.kind === 'check-result')?.data ?? null;
const logText = checkResult?.log ? readFileSync(path.join(runDir, checkResult.log), 'utf8') : '';
const lastLine = logText.trim().split('\n').at(-1) ?? '';
const record = {
  harness,
  kind,
  checkRunExit: run.exit,
  checkRunWallMs: run.wallMs,
  checkResult: checkResult && {
    outcome: checkResult.outcome,
    exitCode: checkResult.exitCode,
    signal: checkResult.signal,
    timedOut: checkResult.timedOut,
  },
  logBytes: Buffer.byteLength(logText),
  logLastLineIsFinalEvent: /"type":"result"|turn\.completed|"type":"step_finish"|"finish"/.test(
    lastLine,
  ),
  sessionEndUsageEvents: events.filter((e) => e.kind === 'controller-usage').length,
  observer: kind === 'normal' ? outcome(rig, before, after) : null,
  survivorsAfter10s: { setsidOrphan: orphans.length, foregroundTool: foreground.length },
  staleUnattendedFlagLeftByRun: staleFlagLeft,
  unattendedFlagsRestored: JSON.stringify(unattendedFlagNames()) === JSON.stringify(flagsBefore),
};
const redact = (text) =>
  text
    .split(homedir())
    .join('~')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
mkdirSync(path.join(evidence, 'raw'), { recursive: true });
writeFileSync(
  path.join(evidence, 'raw', `probe5-${harness}-${kind}.log`),
  redact(logText).slice(-200000),
);
writeFileSync(
  path.join(evidence, `probe5-${harness}-${kind}.json`),
  JSON.stringify(record, null, 2) + '\n',
);
console.log(JSON.stringify(record));
