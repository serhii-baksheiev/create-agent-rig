import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { onRunnerHost } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 native runner journal convention: the main journal is under the main
 * checkout's `.claude/runs/<fresh-run>/`. The specification assigns attempt
 * children only `<run>/attempts/<token>/`; it does not let a caller choose the
 * main run via `RIG_RUN_DIR`. Consequently an empty CLI run without that
 * environment variable creates one fresh child directory and ends it
 * `queue-empty` without invoking an attempt.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

describe('RP-619 runner CLI native run directory', () => {
  it('creates a fresh main-checkout journal directory for an empty valid run when RIG_RUN_DIR is absent', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-cli-native-run-'));
    roots.push(root);
    await run('git', ['init', '-q', root], { env: gitEnv() });
    await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
    };
    delete env.RIG_RUN_DIR;
    const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['.claude/scripts/runner/runner.mjs'],
        { cwd: root, env },
        (error, _stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr }),
      );
    });

    if (!onRunnerHost().ok) {
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/macOS|win32|unsupported/i);
      return;
    }

    expect(result.code).toBe(0);
    const runsRoot = path.join(root, '.claude', 'runs');
    const runDirs = (await readdir(runsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(runDirs).toHaveLength(1);
    const [runDir] = runDirs;
    if (!runDir) throw new Error('expected the runner to create a journal directory');
    const events = (await readFile(path.join(runsRoot, runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ kind: 'run-end', stop: 'queue-empty' });
  });
});
