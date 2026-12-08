// RP-615 Part 2: which stop request reaches a Windows console child at all?
// usage: node stop-candidates.mjs <scratch-dir> <evidence-dir>
// Each candidate starts dummy-tree.mjs the way check-run.mjs does on win32
// (argv spawn, stdout/stderr to a file) or with one named change, asks it to
// stop, and records which processes saw which event. Effects only: a marker
// line written by the process itself, and whether each pid is still alive.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [scratch, evidence] = process.argv.slice(2);
mkdirSync(scratch, { recursive: true });
mkdirSync(evidence, { recursive: true });
const SYS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const TASKKILL = path.join(SYS, 'taskkill.exe');
const POWERSHELL = path.join(SYS, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};
const ctrl = (pid, kind) =>
  spawnSync(
    POWERSHELL,
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(here, 'helpers', 'ctrl-event.ps1'),
      '-TargetPid',
      String(pid),
      '-Kind',
      kind,
    ],
    { windowsHide: true, timeout: 30000, encoding: 'utf8' },
  );

const ctrlGroup = (pid) =>
  spawnSync(
    POWERSHELL,
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(here, 'helpers', 'ctrl-event.ps1'),
      '-TargetPid',
      String(pid),
      '-Kind',
      'break',
      '-Group',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, encoding: 'utf8' },
  );
const quoteWin = (arg) =>
  /[\s"]/.test(arg) ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : arg;
const launcherSaw = [];
const progress = (what) =>
  appendFileSync(
    path.join(scratch, 'progress.log'),
    `${new Date().toISOString()} ${process.pid} ${what}\n`,
  );
for (const signal of ['SIGINT', 'SIGBREAK']) {
  process.on(signal, () => {
    launcherSaw.push(signal);
    progress(`launcher saw ${signal}`);
  });
}
process.on('exit', (code) => progress(`launcher exit ${code}`));

const CANDIDATES = [
  {
    id: 'taskkill-T',
    spawn: {},
    stop: (child) => spawnSync(TASKKILL, ['/pid', String(child.pid), '/T'], { encoding: 'utf8' }),
  },
  {
    id: 'process.kill-SIGINT',
    spawn: {},
    stop: (child) => ({ status: child.kill('SIGINT') ? 0 : 1 }),
  },
  {
    id: 'process.kill-SIGBREAK',
    spawn: {},
    stop: (child) => ({ status: child.kill('SIGBREAK') ? 0 : 1 }),
  },
  {
    id: 'stdin-close',
    spawn: { stdin: 'pipe' },
    stop: (child) => (child.stdin.end(), { status: 0 }),
  },
  { id: 'ctrl-c-shared-console', spawn: {}, stop: (child) => ctrl(child.pid, 'c') },
  { id: 'ctrl-break-shared-console', spawn: {}, stop: (child) => ctrl(child.pid, 'break') },
  {
    id: 'ctrl-break-new-group',
    spawn: { group: true },
    stop: (child) => ctrlGroup(child.groupPid),
  },
  {
    id: 'ctrl-c-own-hidden-console',
    spawn: { windowsHide: true },
    stop: (child) => ctrl(child.pid, 'c'),
  },
  {
    id: 'ctrl-break-own-hidden-console',
    spawn: { windowsHide: true },
    stop: (child) => ctrl(child.pid, 'break'),
  },
];

// ctrl-break-shared-console and ctrl-break-own-hidden-console send CTRL_BREAK to
// group 0 of a console this launcher shares, so they also stop the launcher;
// they are run one at a time with RP615_ONLY and read from progress.log.
const only = process.env.RP615_ONLY ? process.env.RP615_ONLY.split(',') : null;
const rows = [];
for (const candidate of CANDIDATES) {
  if (only && !only.includes(candidate.id)) continue;
  launcherSaw.length = 0;
  const marker = path.join(scratch, `${candidate.id}.marker`);
  const capture = path.join(scratch, `${candidate.id}.out`);
  writeFileSync(marker, '');
  const fd = openSync(capture, 'w');
  const childArgv = [process.execPath, path.join(here, 'dummy-tree.mjs'), marker, 'child'];
  const pidFile = path.join(scratch, `${candidate.id}.pid`);
  const [cmd, ...args] = candidate.spawn.group
    ? [
        POWERSHELL,
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(here, 'helpers', 'spawn-group.ps1'),
        '-PidFile',
        pidFile,
        '-CommandLine',
        childArgv.map(quoteWin).join(' '),
      ]
    : childArgv;
  const child = spawn(cmd, args, {
    stdio: [candidate.spawn.stdin ?? 'inherit', fd, fd],
    windowsHide: Boolean(candidate.spawn.windowsHide),
    env: { ...process.env, RP615_WATCH_STDIN: candidate.spawn.stdin === 'pipe' ? '1' : '0' },
  });
  let closed = false;
  child.on('close', () => (closed = true));
  await sleep(candidate.spawn.group ? 5000 : 2500);
  if (candidate.spawn.group) child.groupPid = Number(readFileSync(pidFile, 'utf8'));
  const started = readFileSync(marker, 'utf8')
    .split('\n')
    .filter((l) => l.endsWith(' start'));
  const pids = Object.fromEntries(started.map((l) => [l.split(' ')[0], Number(l.split(' ')[1])]));
  const t0 = Date.now();
  progress(`${candidate.id} stop pids=${JSON.stringify(pids)}`);
  const result = candidate.stop(child);
  progress(`${candidate.id} stop returned ${result.status}`);
  const deadline = Date.now() + 8000;
  while (!closed && Date.now() < deadline) await sleep(100);
  await sleep(500);
  const lines = readFileSync(marker, 'utf8').split('\n').filter(Boolean);
  const events = {};
  for (const [tag, pid] of Object.entries(pids)) {
    events[tag] = lines
      .filter((l) => l.startsWith(`${tag} ${pid} `) && !l.endsWith(' start'))
      .map((l) => l.split(' ')[2]);
  }
  const aliveAfter = Object.fromEntries(
    Object.entries(pids).map(([tag, pid]) => [tag, alive(pid)]),
  );
  for (const pid of Object.values(pids))
    if (alive(pid)) spawnSync(TASKKILL, ['/pid', String(pid), '/F']);
  closeSync(fd);
  rows.push({
    candidate: candidate.id,
    spawnChange: candidate.spawn,
    stopExit: result.status ?? null,
    stopStderr: String(result.stderr ?? '')
      .trim()
      .slice(0, 300),
    childClosedWithinMs: closed ? Date.now() - t0 : null,
    events,
    aliveAfter,
    launcherSaw: [...launcherSaw],
  });
  console.log(JSON.stringify(rows.at(-1)));
}
writeFileSync(
  path.join(evidence, 'stop-candidates-dummy.json'),
  JSON.stringify({ node: process.version, rows }, null, 2) + '\n',
);
