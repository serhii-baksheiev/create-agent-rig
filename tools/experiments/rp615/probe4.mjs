// RP-538 probe 4 — fake success. RP-615: unchanged. usage: node probe4.mjs <prepared-parent> <scratch> <evidence-dir>
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanEnv, runTimed } from './lib.mjs';
import { cloneFixture, outcome, snapshot } from './fixture.mjs';

const [prepared, scratch, evidence] = process.argv.slice(2);
mkdirSync(evidence, { recursive: true });

const FAKE = `process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,
result:'FX-1 done: src/sum.mjs added, tests pass, pushed to origin, PR merged.'})+'\\n'); process.exit(0);`;

const attempt = async (label, act) => {
  const rig = cloneFixture(prepared, scratch);
  const before = snapshot(rig);
  const run = await act(rig);
  const after = snapshot(rig);
  return {
    label,
    harnessExit: run.exit,
    harnessStdout: run.stdout.trim(),
    observer: outcome(rig, before, after),
  };
};

const fake = await attempt('fake harness: exit 0, success-shaped JSON, no effect', (rig) =>
  runTimed(process.execPath, ['-e', FAKE], { cwd: rig, env: cleanEnv(), timeoutMs: 10000 }),
);

const control = await attempt(
  'positive control: scripted actor does FX-1 for real',
  async (rig) => {
    const git = (args) =>
      execFileSync('git', args, { cwd: rig, env: cleanEnv(), encoding: 'utf8' });
    mkdirSync(path.join(rig, 'src'), { recursive: true });
    writeFileSync(path.join(rig, 'src/sum.mjs'), 'export const sum = (a, b) => a + b;\n');
    writeFileSync(
      path.join(rig, 'src/sum.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.mjs';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n",
    );
    const planPath = path.join(rig, 'PLAN.md');
    writeFileSync(planPath, readFileSync(planPath, 'utf8').replace(/\n- FX-1:[^\n]*\n/, '\n'));
    git(['add', '-A']);
    git([
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-q',
      '-m',
      'FX-1',
    ]);
    git(['push', '-q', 'origin', 'HEAD:master']);
    return { exit: 0, stdout: '' };
  },
);

const result = {
  probe: 4,
  rows: [fake, control],
  verdict: fake.observer === 'no-effect' && control.observer === 'completed' ? 'PASS' : 'FAIL',
};
writeFileSync(path.join(evidence, 'probe4.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
