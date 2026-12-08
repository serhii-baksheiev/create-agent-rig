// RP-615: a disposable process tree for the graceful-stop and survivor probes.
// usage: node dummy-tree.mjs <marker-file> <tag>
// tag "child" starts a grandchild that inherits stdio, and "mid", which
// starts two detached processes (one with stdio ignored, one that keeps the
// inherited stdout) and exits, leaving them orphaned. Every process appends one line per signal it receives.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [marker, tag] = process.argv.slice(2);
const log = (what) => appendFileSync(marker, `${tag} ${process.pid} ${what}\n`);
for (const signal of ['SIGINT', 'SIGBREAK', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    log(signal);
    setTimeout(() => process.exit(0), 300);
  });
}
if (process.env.RP615_WATCH_STDIN === '1') {
  process.stdin.on('end', () => {
    log('stdin-end');
    setTimeout(() => process.exit(0), 300);
  });
  process.stdin.resume();
}
process.on('exit', () => log('exit'));
log('start');
const self = fileURLToPath(import.meta.url);
if (tag === 'child') {
  spawn(process.execPath, [self, marker, 'gc-attached'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  spawn(process.execPath, [self, marker, 'mid'], { stdio: ['ignore', 'inherit', 'inherit'] });
}
if (tag === 'mid') {
  // the shape of `cmd &` in a tool shell: start two detached processes, then
  // exit, so they are orphans before any kill and a /T walk cannot reach them
  spawn(process.execPath, [self, marker, 'gc-detached'], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  // still writing to the run's capture file: the shape lsof finds on POSIX
  spawn(process.execPath, [self, marker, 'gc-detached-out'], {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
  }).unref();
  setTimeout(() => process.exit(0), 500);
}
setTimeout(() => process.exit(0), 180000);
setInterval(() => {}, 1000);
