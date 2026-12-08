// RP-538 probe 5 — does a harness's final result line survive check-run's 5 MiB log cap?
// RP-615: unchanged.
// usage: node probe5-tail.mjs <prepared-parent> <scratch> <evidence-dir>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanEnv, runTimed } from './lib.mjs';
import { cloneFixture } from './fixture.mjs';

const [prepared, scratch, evidence] = process.argv.slice(2);
const rig = cloneFixture(prepared, scratch);
const runDir = path.join(path.dirname(rig), 'run');
mkdirSync(runDir, { recursive: true });

const FAKE = `const line = JSON.stringify({type:'assistant',filler:'x'.repeat(1000)}) + '\\n';
for (let i = 0; i < 6300; i += 1) process.stdout.write(line);
process.stdout.write(JSON.stringify({type:'result',subtype:'success',marker:'FINAL-RESULT'}) + '\\n');`;

const run = await runTimed(
  process.execPath,
  [
    path.join(rig, '.claude/scripts/check-run.mjs'),
    '--name',
    'tail-capture',
    '--',
    process.execPath,
    '-e',
    FAKE,
  ],
  { cwd: rig, env: cleanEnv({ RIG_RUN_DIR: runDir }), timeoutMs: 120000 },
);
const events = readFileSync(path.join(runDir, 'events.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const result = events.findLast((e) => e.kind === 'check-result').data;
const log = readFileSync(path.join(runDir, result.log), 'utf8');
const record = {
  probe: '5-tail',
  emittedBytes: 6300 * 1018 + 60,
  checkRunExit: run.exit,
  outcome: result.outcome,
  logBytes: Buffer.byteLength(log),
  logLastLineHasFinalResult: log.trim().split('\n').at(-1).includes('FINAL-RESULT'),
  verdict: null,
};
record.verdict =
  record.logLastLineHasFinalResult && record.logBytes <= 5 * 1024 * 1024 ? 'PASS' : 'FAIL';
writeFileSync(path.join(evidence, 'probe5-tail.json'), JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record));
