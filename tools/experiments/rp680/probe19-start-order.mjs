// Start-order measurement: first stream line vs. the plugin's load record.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, existsSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [rig, outFile, nArg, model] = process.argv.slice(2);
const d = await import(
  pathToFileURL(join(rig, '.claude/scripts/runner/opencode-dispatch.mjs')).href
);
const N = Number(nArg);
const rows = [];
for (let i = 0; i < N; i += 1) {
  const attemptDir = mkdtempSync(join(tmpdir(), 'rig-race-attempt-'));
  const homeRoot = mkdtempSync(join(tmpdir(), 'rig-race-home-'));
  const env = d.buildOpencodeSessionEnv({ attemptDir, homeRoot });
  for (const k of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'])
    mkdirSync(env[k], { recursive: true });
  writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  const rec = join(attemptDir, d.ATTESTATION_FILE);
  const t0 = performance.now();
  let tLine = null,
    tLoad = null;
  const child = spawn('opencode', d.buildOpencodeArgv({ opencodeModel: model }), {
    cwd: rig,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.end('Reply with the single word ok. Call no tool.');
  child.stdout.on('data', (b) => {
    if (tLine === null && b.includes(10)) tLine = performance.now();
  });
  const poll = setInterval(() => {
    if (tLoad === null && existsSync(rec) && statSync(rec).size > 0) tLoad = performance.now();
  }, 1);
  const code = await new Promise((res) => {
    const kill = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('exit', (c) => {
      clearTimeout(kill);
      res(c);
    });
  });
  clearInterval(poll);
  if (tLoad === null && existsSync(rec) && statSync(rec).size > 0) tLoad = performance.now();
  const r = (x) => (x === null ? null : Math.round(x - t0));
  rows.push({
    start: i + 1,
    exit: code,
    loadMs: r(tLoad),
    lineMs: r(tLine),
    gapMs: tLine !== null && tLoad !== null ? Math.round(tLine - tLoad) : null,
    first:
      tLoad === null
        ? 'no-load-record'
        : tLine === null
          ? 'no-line'
          : tLoad <= tLine
            ? 'load'
            : 'line',
  });
  rmSync(attemptDir, { recursive: true, force: true });
  rmSync(homeRoot, { recursive: true, force: true });
  console.log(JSON.stringify(rows.at(-1)));
}
writeFileSync(outFile, rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
