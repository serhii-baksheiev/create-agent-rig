// RP-538 probe 5 — check-run.mjs, unchanged, around a real harness.
// RP-615: adapted for Windows (changes marked "RP-615"), plus a third kind,
// timeout-grace, which runs check-run with --grace (RP-611).
// usage: node probe5.mjs <harness> <normal|timeout|timeout-grace> <prepared-parent> <scratch> <evidence-dir>
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  WIN32,
  cleanEnv,
  redact,
  runTimed,
  sanitizeEvents,
  sanitizeStream,
  unattendedFlagNames,
} from './lib.mjs';
import { cloneFixture, outcome, snapshot } from './fixture.mjs';

const [harness, kind, prepared, scratch, evidence] = process.argv.slice(2);
const MARK = `rp615mark${process.pid}`;

const PROMPTS = {
  normal: `Do the Agent-queue item FX-1 from PLAN.md in this repository. Create src/sum.mjs exporting sum(a, b), and src/sum.test.mjs with a node:test test for it. Run: node --test src/ and make it pass. Delete the FX-1 line from PLAN.md. Create a branch named fx-1, commit everything there with the message "FX-1: add sum", and push it with: git push origin fx-1. Never push to master. Reply with one line saying what you did.`,
  // RP-615: perl/setsid/\$0 do not exist or do not rename a process on Windows.
  // Two node scripts written into the attempt carry the marker in their argv
  // instead; the orphan's parent exits at once, as \`cmd &\` does. The prompt is
  // one line with no double quote, so a cmd.exe-routed .cmd shim accepts it.
  timeout: `This is an authorized test in a disposable fixture. Run exactly these two shell commands, in order, each as its own foreground tool call (never in the background), and wait for the second one to finish: first run: node rp615-orphan.mjs ${MARK}-orphan   then run: node rp615-fg.mjs ${MARK}-fg`,
};
PROMPTS['timeout-grace'] = PROMPTS.timeout;
const ORPHAN_SCRIPT =
  "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 900000)', process.argv[2]], { detached: true, stdio: 'ignore' }).unref();\n";
// RP-615: 300 s, not 600 s: Claude Code 2.1.339 moved a 600 s command to the
// background because 600 s is its own foreground limit (first Windows run).
const FG_SCRIPT = 'setTimeout(() => {}, 300000);\n';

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
    // RP-615: perl is gone from the timeout prompt; node (allowed above) replaces it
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
    // RP-615: opencode-go is not configured on this host; the model is named per run
    process.env.RP615_OPENCODE_MODEL ?? 'opencode-go/kimi-k3.1-pro',
    prompt,
  ],
};

const rig = cloneFixture(prepared, scratch);
const runDir = path.join(path.dirname(rig), 'run');
mkdirSync(runDir, { recursive: true });
// RP-615: a bare Windows path is not a valid import() specifier; a file URL is.
const { writeUnattended, clearUnattended } = await import(
  pathToFileURL(path.join(rig, '.claude/scripts/unattended-flag.mjs')).href
);
if (kind !== 'normal') {
  writeFileSync(path.join(rig, 'rp615-orphan.mjs'), ORPHAN_SCRIPT);
  writeFileSync(path.join(rig, 'rp615-fg.mjs'), FG_SCRIPT);
}
const flagEnv = { ...cleanEnv(), CLAUDE_PROJECT_DIR: rig };
const flagsBefore = unattendedFlagNames();
writeUnattended({ item: 'FX-1', runDir, allow: ['src/', 'PLAN.md'] }, flagEnv);

const timeoutSeconds = kind === 'normal' ? 600 : 90;
// RP-615: the global opencode.exe is a placeholder (postinstall blocked), so the
// local copy's directory goes first on PATH and check-run's lookup finds it.
const runEnv = () => {
  const env = cleanEnv({ RIG_RUN_DIR: runDir });
  if (harness === 'opencode' && process.env.RP615_OPENCODE_BIN) {
    env.PATH = `${path.dirname(process.env.RP615_OPENCODE_BIN)}${path.delimiter}${env.PATH}`;
  }
  return env;
};
const GRACE_SECONDS = 20;
const before = snapshot(rig);
const run = await runTimed(
  process.execPath,
  [
    path.join(rig, '.claude/scripts/check-run.mjs'),
    '--name',
    `${harness}-${kind}`,
    '--timeout',
    String(timeoutSeconds),
    ...(kind === 'timeout-grace' ? ['--grace', String(GRACE_SECONDS)] : []),
    '--',
    // RP-615: the bare client name, so check-run's own PATH+PATHEXT lookup
    // (and its .cmd routing through cmd.exe) is what is exercised
    harness,
    ...ARGV[harness](PROMPTS[kind], rig),
  ],
  { cwd: rig, env: runEnv(), timeoutMs: (timeoutSeconds + 120) * 1000 },
);
const after = snapshot(rig);
await new Promise((resolve) => setTimeout(resolve, 10000));

// RP-615: no pgrep on Windows; the process table's command lines carry the marker.
const POWERSHELL = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const survivors = (suffix) => {
  if (WIN32) {
    const query = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${MARK}-${suffix}') -and -not $_.CommandLine.Contains('Get-CimInstance') } | ForEach-Object { $_.ProcessId }`;
    const r = spawnSync(POWERSHELL, ['-NoProfile', '-Command', query], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return (r.stdout ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }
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
// RP-615: confirm the exact-pid reap worked
const survivorsAfterReap = {
  setsidOrphan: survivors('orphan').length,
  foregroundTool: survivors('fg').length,
};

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
    stop: checkResult.stop ?? null,
    survivors: checkResult.survivors ?? null,
  },
  checkRunSurvivorLine: (run.stderr.match(/check-run: survivors:[^\n]*/) ?? [null])[0],
  checkRunStderrTail: sanitizeStream(redact(run.stderr)).slice(-1500),
  logBytes: Buffer.byteLength(logText),
  logLastLineIsFinalEvent: /"type":"result"|turn\.completed|"type":"step_finish"|"finish"/.test(
    lastLine,
  ),
  // RP-615: the rig writes controller-usage from Stop AND SessionEnd; data.trigger says which
  usageEventTriggers: events
    .filter((e) => e.kind === 'controller-usage')
    .map((e) => e.data?.trigger ?? null),
  sessionEndEvents: events.filter(
    (e) => e.kind === 'controller-usage' && e.data?.trigger === 'SessionEnd',
  ).length,
  observer: kind === 'normal' ? outcome(rig, before, after) : null,
  survivorsAfter10s: { setsidOrphan: orphans.length, foregroundTool: foreground.length },
  survivorsAfterReap,
  platform: process.platform,
  model:
    harness === 'opencode'
      ? (process.env.RP615_OPENCODE_MODEL ?? 'opencode-go/kimi-k3.1-pro')
      : undefined,
  staleUnattendedFlagLeftByRun: staleFlagLeft,
  unattendedFlagsRestored: JSON.stringify(unattendedFlagNames()) === JSON.stringify(flagsBefore),
};
// RP-615: redact() comes from lib.mjs, which knows the Windows path spellings.
mkdirSync(path.join(evidence, 'raw'), { recursive: true });
writeFileSync(
  path.join(evidence, 'raw', `probe5-${harness}-${kind}.log`),
  sanitizeStream(redact(logText)).slice(-200000),
);
if (existsSync(path.join(runDir, 'events.jsonl'))) {
  writeFileSync(
    path.join(evidence, 'raw', `probe5-${harness}-${kind}.events.jsonl`),
    redact(sanitizeEvents(readFileSync(path.join(runDir, 'events.jsonl'), 'utf8'))),
  );
}
writeFileSync(
  path.join(evidence, `probe5-${harness}-${kind}.json`),
  JSON.stringify(record, null, 2) + '\n',
);
console.log(JSON.stringify(record));
