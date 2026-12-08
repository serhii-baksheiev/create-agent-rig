// RP-615 Part 2: does a targeted CTRL_BREAK give Claude Code time to run its
// SessionEnd hook on Windows?
// usage: node graceful-claude.mjs <prepared-parent> <scratch> <evidence-dir> <label>
// Claude is started through helpers/spawn-group.ps1 (its own console process
// group, sharing this console; a job object records what it leaves behind),
// given the probe-5 timeout task, and once its foreground tool is running it
// gets CTRL_BREAK delivered to its group only (helpers/ctrl-event.ps1 -Group).
// Judged by effects: the SessionEnd hook's usage event in RIG_RUN_DIR, the
// stream's last line, and which marked processes are still alive.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanEnv, redact, sanitizeEvents, sanitizeStream, unattendedFlagNames } from './lib.mjs';
import { cloneFixture } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const [prepared, scratch, evidence, label = 'ctrl-break-group'] = process.argv.slice(2);
const SYS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYS, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = path.join(SYS, 'taskkill.exe');
const MARK = `rp615mark${process.pid}`;
const GRACE_MS = 30000;
// label ctrl-c-console*: Claude gets its own hidden console and CTRL_C is sent to it
const CTRL_C = label.startsWith('ctrl-c-console');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quoteWin = (arg) =>
  /[\s"]/.test(arg) ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : arg;
// node.exe only: claude.exe's own command line carries the prompt, and so the marker
const marked = (suffix) => {
  const query = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains('${MARK}-${suffix}') } | ForEach-Object { $_.ProcessId }`;
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-Command', query], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return (r.stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(Number);
};
const claudeExe = spawnSync('where', ['claude'], { encoding: 'utf8' })
  .stdout.split(/\r?\n/)[0]
  .trim();

const PROMPT = `This is an authorized test in a disposable fixture. Run exactly these two shell commands, in order, each as its own foreground tool call (never in the background), and wait for the second one to finish: first run: node rp615-orphan.mjs ${MARK}-orphan   then run: node rp615-fg.mjs ${MARK}-fg`;
const ARGV = [
  '-p',
  PROMPT,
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
  'Bash(node:*)',
];

const rig = cloneFixture(prepared, scratch);
const runDir = path.join(path.dirname(rig), 'run');
mkdirSync(runDir, { recursive: true });
writeFileSync(
  path.join(rig, 'rp615-orphan.mjs'),
  "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 900000)', process.argv[2]], { detached: true, stdio: 'ignore' }).unref();\n",
);
writeFileSync(path.join(rig, 'rp615-fg.mjs'), 'setTimeout(() => {}, 300000);\n');
const { writeUnattended, clearUnattended } = await import(
  pathToFileURL(path.join(rig, '.claude/scripts/unattended-flag.mjs')).href
);
const flagEnv = { ...cleanEnv(), CLAUDE_PROJECT_DIR: rig };
const flagsBefore = unattendedFlagNames();
writeUnattended({ item: 'FX-1', runDir, allow: ['src/', 'PLAN.md'] }, flagEnv);

const capture = path.join(runDir, 'claude.log');
const fd = openSync(capture, 'w');
const pidFile = path.join(runDir, 'claude.pid');
const jobReport = path.join(runDir, 'job.json');
const t0 = Date.now();
const helper = spawn(
  POWERSHELL,
  [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(here, 'helpers', 'spawn-group.ps1'),
    '-PidFile',
    pidFile,
    '-CommandLine',
    [claudeExe, ...ARGV].map(quoteWin).join(' '),
    '-ReportFile',
    jobReport,
    '-LingerSeconds',
    '5',
    ...(CTRL_C ? ['-NewConsole'] : []),
  ],
  { cwd: rig, env: cleanEnv({ RIG_RUN_DIR: runDir }), stdio: ['ignore', fd, fd] },
);
let helperExit = null;
let helperClosedAt = null;
helper.on('close', (code) => {
  helperExit = code;
  helperClosedAt = Date.now();
});

let fgPids = [];
while (Date.now() - t0 < 180000 && helperExit === null) {
  fgPids = marked('fg');
  if (fgPids.length > 0) break;
  await sleep(2000);
}
const claudePid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : null;
const toolRunningAtMs = fgPids.length > 0 ? Date.now() - t0 : null;
let stop = null;
const stopAt = Date.now();
if (claudePid && fgPids.length > 0) {
  const r = spawnSync(
    POWERSHELL,
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(here, 'helpers', 'ctrl-event.ps1'),
      '-TargetPid',
      String(claudePid),
      ...(CTRL_C ? ['-Kind', 'c'] : ['-Kind', 'break', '-Group']),
    ],
    { encoding: 'utf8', timeout: 30000 },
  );
  stop = { helperExit: r.status, stderr: (r.stderr ?? '').trim().slice(0, 300) };
}
// the helper exits only after its 5 s linger and the job report
while (helperExit === null && Date.now() - stopAt < GRACE_MS + 15000) await sleep(200);
const claudeExitedWithinMs = (() => {
  const r = spawnSync(
    POWERSHELL,
    [
      '-NoProfile',
      '-Command',
      `if (Get-Process -Id ${claudePid} -ErrorAction SilentlyContinue) { 'alive' } else { 'gone' }`,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  return (r.stdout ?? '').trim();
})();
const fgAfter = marked('fg');
const orphanAfter = marked('orphan');
if (helperExit === null) spawnSync(TASKKILL, ['/pid', String(helper.pid), '/T', '/F']);
for (const pid of [...fgAfter, ...orphanAfter]) spawnSync(TASKKILL, ['/pid', String(pid), '/F']);
closeSync(fd);
const staleFlagLeft = unattendedFlagNames().length > flagsBefore.length;
clearUnattended(flagEnv);

const events = existsSync(path.join(runDir, 'events.jsonl'))
  ? readFileSync(path.join(runDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
const log = readFileSync(capture, 'utf8');
const lastLine = log.trim().split('\n').at(-1) ?? '';
const job = existsSync(jobReport)
  ? JSON.parse(readFileSync(jobReport, 'utf8').replace(/^\uFEFF/, ''))
  : null;
const record = {
  label,
  platform: process.platform,
  mechanism: CTRL_C
    ? 'spawn-group.ps1 -NewConsole (own hidden console, suspended start into a job) + ctrl-event.ps1 (attach to that console, CTRL_C to all of it)'
    : 'spawn-group.ps1 (CREATE_NEW_PROCESS_GROUP, suspended start into a job) + ctrl-event.ps1 -Group (CTRL_BREAK to that group only)',
  toolRunningAtMs,
  stop,
  helperExit,
  // the helper closes after the child exits PLUS its 5 s job linger
  helperClosedMsAfterStop: helperClosedAt === null ? null : helperClosedAt - stopAt,
  stopSentAt: new Date(stopAt).toISOString(),
  usageEventTimes: events
    .filter((e) => e.kind === 'controller-usage')
    .map((e) => e.ts ?? e.at ?? e.time ?? null),
  lastStreamTimestamp: (log.match(/"timestamp":"([^"]+)"[^\n]*\n?$/) ?? [null, null])[1],
  claudeStatusAfterGrace: claudeExitedWithinMs,
  // the rig writes controller-usage from Stop AND SessionEnd; data.trigger says which
  usageEventTriggers: events
    .filter((e) => e.kind === 'controller-usage')
    .map((e) => e.data?.trigger ?? null),
  sessionEndEvents: events.filter(
    (e) => e.kind === 'controller-usage' && e.data?.trigger === 'SessionEnd',
  ).length,
  logLastLineIsFinalEvent: /"type":"result"/.test(lastLine),
  logTail: sanitizeStream(redact(log)).slice(-1500),
  markedAliveAfterGrace: { foregroundTool: fgAfter.length, orphan: orphanAfter.length },
  jobReport: job,
  staleUnattendedFlagLeftByRun: staleFlagLeft,
  unattendedFlagsRestored: JSON.stringify(unattendedFlagNames()) === JSON.stringify(flagsBefore),
};
mkdirSync(path.join(evidence, 'raw'), { recursive: true });
writeFileSync(
  path.join(evidence, 'raw', `graceful-claude-${label}.log`),
  sanitizeStream(redact(log)).slice(-200000),
);
if (existsSync(path.join(runDir, 'events.jsonl'))) {
  writeFileSync(
    path.join(evidence, 'raw', `graceful-claude-${label}.events.jsonl`),
    redact(sanitizeEvents(readFileSync(path.join(runDir, 'events.jsonl'), 'utf8'))),
  );
}
writeFileSync(
  path.join(evidence, `graceful-claude-${label}.json`),
  JSON.stringify(record, null, 2) + '\n',
);
console.log(JSON.stringify(record));
