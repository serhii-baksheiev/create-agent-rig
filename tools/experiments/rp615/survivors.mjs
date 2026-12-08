// RP-615 Part 3: which Windows mechanism names the processes a run left behind?
// usage: node survivors.mjs <scratch-dir> <evidence-dir>
// Starts dummy-tree.mjs through helpers/spawn-group.ps1 (new process group,
// suspended start, job object) with stdout/stderr on a capture file. The tree
// leaves two orphans before any kill. Then it is killed the way check-run.mjs
// does on win32 (taskkill /T /F on the child), and three mechanisms are asked
// who is left. Each answer is compared with the ground truth: the pids the
// dummy processes wrote themselves, checked one by one.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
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
const ps = (args) => {
  const t0 = Date.now();
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    windowsHide: true,
    timeout: 60000,
    encoding: 'utf8',
  });
  return {
    status: r.status,
    out: (r.stdout ?? '').trim(),
    err: (r.stderr ?? '').trim().slice(0, 300),
    ms: Date.now() - t0,
  };
};
const pidsOf = (text) => text.split(/\r?\n/).filter(Boolean).map(Number).filter(Number.isFinite);
const quoteWin = (arg) =>
  /[\s"]/.test(arg) ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : arg;

const marker = path.join(scratch, 'survivors.marker');
const capture = path.join(scratch, 'survivors.out');
const pidFile = path.join(scratch, 'survivors.pid');
const reportFile = path.join(scratch, 'survivors.job.json');
writeFileSync(marker, '');
const fd = openSync(capture, 'w');
const commandLine = [process.execPath, path.join(here, 'dummy-tree.mjs'), marker, 'child']
  .map(quoteWin)
  .join(' ');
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
    commandLine,
    '-ReportFile',
    reportFile,
    '-LingerSeconds',
    '10',
  ],
  { stdio: ['ignore', fd, fd] },
);
let helperExit = null;
helper.on('close', (code) => (helperExit = code));
await sleep(6000);
const childPid = Number(readFileSync(pidFile, 'utf8'));
const truthPids = Object.fromEntries(
  readFileSync(marker, 'utf8')
    .split('\n')
    .filter((l) => l.endsWith(' start'))
    .map((l) => [l.split(' ')[0], Number(l.split(' ')[1])]),
);

// parent chain, snapshotted BEFORE the kill, from the child down
const tableCmd =
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }";
const table = ps(['-Command', tableCmd]);
const parentOf = new Map(table.out.split(/\r?\n/).map((l) => l.trim().split(' ').map(Number)));
const descendants = new Set([childPid]);
for (let grew = true; grew;) {
  grew = false;
  for (const [pid, ppid] of parentOf) {
    if (descendants.has(ppid) && !descendants.has(pid)) {
      descendants.add(pid);
      grew = true;
    }
  }
}

const killedAt = Date.now();
spawnSync(TASKKILL, ['/pid', String(childPid), '/T', '/F']);
await sleep(5000);
// ground truth: processes whose command line names this run's marker file
// (a bare pid check is not enough: Windows reuses pids within seconds)
const markerCmd = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${marker.replace(/'/g, "''")}') -and $_.Name -eq 'node.exe' } | ForEach-Object { $_.ProcessId }`;
const truthScan = ps(['-Command', markerCmd]);
const truthLive = new Set(pidsOf(truthScan.out));
const truthAlive = Object.fromEntries(
  Object.entries(truthPids).map(([tag, pid]) => [tag, truthLive.has(pid)]),
);
const survivorsTruth = Object.entries(truthAlive)
  .filter(([, a]) => a)
  .map(([tag]) => truthPids[tag])
  .sort();
const rm = ps(['-File', path.join(here, 'helpers', 'rm-holders.ps1'), '-Paths', capture]);
const rmPids = pidsOf(rm.out).filter((pid) => pid !== process.pid && pid !== helper.pid);
const chainPids = [...descendants].filter((pid) => pid !== childPid && alive(pid));

while (helperExit === null && Date.now() - killedAt < 60000) await sleep(200);
const job = JSON.parse(readFileSync(reportFile, 'utf8').replace(/^\uFEFF/, ''));
const jobPids = (job.atExit ?? []).map(Number);
const aliveAfterJobTerminate = survivorsTruth.filter(alive);
for (const pid of aliveAfterJobTerminate) spawnSync(TASKKILL, ['/pid', String(pid), '/F']);
closeSync(fd);

const judge = (found) => ({
  found: [...found].sort(),
  missed: survivorsTruth.filter((pid) => !found.includes(pid)),
  extra: found.filter((pid) => !survivorsTruth.includes(pid)),
});
const record = {
  node: process.version,
  truth: { pids: truthPids, aliveAfterKill: truthAlive },
  mechanisms: {
    jobObject: { report: job, ...judge(jobPids) },
    restartManager: {
      helper: rm.status,
      err: rm.err,
      raw: pidsOf(rm.out),
      ms: rm.ms,
      ...judge(rmPids),
    },
    parentChainSnapshot: {
      helper: table.status,
      ms: table.ms,
      snapshotSize: parentOf.size,
      ...judge(chainPids),
    },
  },
  reap: { helperExit, aliveAfterJobTerminate, finallyAlive: survivorsTruth.filter(alive) },
};
writeFileSync(
  path.join(
    evidence,
    `survivors-dummy${process.env.RP615_RUN ? '-' + process.env.RP615_RUN : ''}.json`,
  ),
  JSON.stringify(record, null, 2) + '\n',
);
console.log(JSON.stringify(record, null, 2));
