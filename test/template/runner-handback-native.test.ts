import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';

/**
 * RP-619 PR3b — the native hand-back CLI uses the common adapter contract.
 * Label removal must be explicit, never an adapter-specific side channel.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scripts = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const coreUrl = pathToFileURL(path.join(scripts, 'queue', 'core.mjs')).href;
const adapterUrls = ['plan-md', 'github-issues', 'jira'].map(
  (name) => pathToFileURL(path.join(scripts, 'queue', `${name}.mjs`)).href,
);
const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

const invoke = (cwd: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs', ...args],
      { cwd, env, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

type OwnedFixture = {
  root: string;
  ownedWorktree: string;
  runDir: string;
  attemptRunDir: string;
  attemptPath: string;
  headSha: string;
  origin: string;
  env: NodeJS.ProcessEnv;
};

// RP-619 PR3b round N: `hasCompleteCleanSurvivorReceipt`/`nativeHandBackProof`
// (runner.mjs:252-261, 774-778, 833-835) read only a receipt's `name` and
// `survivors` fields — never a timestamp or pid — so one real, clean
// `check-run.mjs --grace` receipt, generated once and copied byte-for-byte
// into every fixture, proves exactly what a freshly spawned one would,
// without paying a fresh child-process spawn per fixture.
let ownedCheckReceiptPromise: Promise<string> | undefined;
const ownedCheckReceipt = (): Promise<string> => {
  if (!ownedCheckReceiptPromise) {
    ownedCheckReceiptPromise = (async () => {
      const receiptRoot = await mkdtemp(path.join(tmpdir(), 'runner-handback-native-receipt-'));
      try {
        await run(
          process.execPath,
          [
            path.join(scripts, 'check-run.mjs'),
            '--name',
            'runner-owned-token',
            '--timeout',
            '30',
            '--grace',
            '5',
            '--',
            process.execPath,
            '-e',
            'process.exit(0)',
          ],
          { cwd: receiptRoot, env: { ...gitEnv(), RIG_RUN_DIR: receiptRoot } },
        );
        return await readFile(path.join(receiptRoot, 'events.jsonl'), 'utf8');
      } finally {
        await removeFixture(receiptRoot);
      }
    })();
  }
  return ownedCheckReceiptPromise;
};

const ownedFixture = async (): Promise<OwnedFixture> => {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-handback-native-owned-'));
  roots.push(root);
  const ownedWorktree = path.join(root, 'owned-attempt');
  const runDir = path.join(root, '.claude', 'runs', 'hand-back');
  const attemptRunDir = path.join(runDir, 'attempts', 'owned-token');
  const bin = path.join(root, 'bin');
  const providerMarker = path.join(root, 'provider-called');
  await run('git', ['init', '-q', '-b', 'master', root], { env: gitEnv() });
  await cp(
    path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude'),
    path.join(root, '.claude'),
    {
      recursive: true,
    },
  );
  await writeFile(
    path.join(root, 'PLAN.md'),
    '## Agent queue\n- only this item [runner-owned]\n\n## Operator queue\n',
    'utf8',
  );
  await writeFile(
    path.join(root, '.claude', 'runner.json'),
    JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
    'utf8',
  );
  await run('git', ['-C', root, 'config', 'user.name', 'Runner hand-back fixture'], {
    env: gitEnv(),
  });
  await run('git', ['-C', root, 'config', 'user.email', 'runner-handback@example.invalid'], {
    env: gitEnv(),
  });
  await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
  await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
  const origin = path.join(root, '.git', 'origin.git');
  await run('git', ['init', '--bare', '-q', '-b', 'master', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'push', '-q', '-u', 'origin', 'master'], { env: gitEnv() });
  const headSha = (
    await run('git', ['-C', root, 'rev-parse', 'HEAD'], { env: gitEnv() })
  ).stdout.trim();
  await run(
    'git',
    ['-C', root, 'worktree', 'add', '-q', '-b', 'runner/1-owned', ownedWorktree, 'HEAD'],
    {
      env: gitEnv(),
    },
  );
  await run('git', ['-C', ownedWorktree, 'push', '-q', '-u', 'origin', 'runner/1-owned'], {
    env: gitEnv(),
  });
  const attemptPath = path.join(root, '.git', 'rig-runner', 'attempts', '1.json');
  await mkdir(path.dirname(attemptPath), { recursive: true });
  await mkdir(attemptRunDir, { recursive: true });
  await writeFile(path.join(attemptRunDir, 'events.jsonl'), await ownedCheckReceipt(), 'utf8');
  await writeFile(
    attemptPath,
    JSON.stringify({
      item: '1',
      token: 'owned-token',
      baseSha: headSha,
      branch: 'runner/1-owned',
      worktree: ownedWorktree,
      acquiredAt: '2026-12-12T00:00:00.000Z',
      effectStarted: {
        token: 'owned-token',
        harness: 'claude',
        permissionMode: 'auto',
        argvDigest: 'fixture',
        maxTurns: 1,
      },
      registration: { checkRunPid: 999999, startTime: '2026-12-12T00:00:01.000Z' },
      flagIntent: { item: '1', runDir: attemptRunDir },
    }),
    'utf8',
  );
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'claude'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'called');\n`,
    'utf8',
  );
  await chmod(path.join(bin, 'claude'), 0o755);
  return {
    root,
    ownedWorktree,
    runDir,
    attemptRunDir,
    attemptPath,
    headSha,
    origin,
    env: {
      ...process.env,
      RIG_RUN_DIR: runDir,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  };
};

const expectRemoteProofRefusal = async (fixture: OwnedFixture) => {
  const recordBefore = await readFile(fixture.attemptPath, 'utf8');
  const planBefore = await readFile(path.join(fixture.root, 'PLAN.md'), 'utf8');

  const result = await invoke(fixture.root, ['hand-back', '1'], fixture.env);

  expect(result.code, `${result.stdout}\n${result.stderr}`).not.toBe(0);
  await expect(readFile(fixture.attemptPath, 'utf8')).resolves.toBe(recordBefore);
  await expect(readFile(path.join(fixture.root, 'PLAN.md'), 'utf8')).resolves.toBe(planBefore);
  await expect(
    readFile(path.join(fixture.root, '.git', 'rig-runner', 'handed-back', '1.json'), 'utf8'),
  ).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(path.join(fixture.runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });
};

const markCompletedAwaitingHandBack = async (
  fixture: OwnedFixture,
  terminalJournaled: boolean | undefined,
) => {
  const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
  record.terminal = {
    outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
    at: '2026-12-12T00:01:00.000Z',
  };
  if (terminalJournaled !== undefined) record.terminalJournaled = terminalJournaled;
  await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');
};

describe('RP-619 PR3b — native hand-back command contract', () => {
  it('requires every queue adapter to expose removeLabel before the native hand-back CLI can use it', async () => {
    const { ADAPTER_CONTRACT } = await import(coreUrl);

    expect(ADAPTER_CONTRACT).toContain('removeLabel');
    for (const adapterUrl of adapterUrls) {
      const adapter = await import(adapterUrl);
      expect(adapter.removeLabel).toBeTypeOf('function');
    }
  });

  it('refuses a hand-back without its item before selecting an ordinary runner item or creating a run journal', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'runner-handback-native-'));
    roots.push(root);
    await cp(
      path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude'),
      path.join(root, '.claude'),
      {
        recursive: true,
      },
    );
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    const runDir = path.join(root, '.claude', 'runs', 'hand-back');

    const result = await invoke(root, ['hand-back'], { ...process.env, RIG_RUN_DIR: runDir });

    expect(result.code).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/hand-back.*item|usage/i);
    await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses an item whose attempt record was already released without entering the ordinary runner loop', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const root = await mkdtemp(path.join(tmpdir(), 'runner-handback-native-released-'));
    roots.push(root);
    await cp(
      path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude'),
      path.join(root, '.claude'),
      {
        recursive: true,
      },
    );
    await writeFile(path.join(root, 'PLAN.md'), '## Agent queue\n\n## Operator queue\n', 'utf8');
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    const runDir = path.join(root, '.claude', 'runs', 'released');

    const result = await invoke(root, ['hand-back', 'RP-537'], {
      ...process.env,
      RIG_RUN_DIR: runDir,
    });

    expect(result.code).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/hand-back.*attempt|attempt.*record/i);
    await expect(readFile(path.join(runDir, 'events.jsonl'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('hands back an owned PLAN attempt only after writing its exact branch/head receipt, then removes the runner label and releases its record', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const root = await mkdtemp(path.join(tmpdir(), 'runner-handback-native-owned-'));
    roots.push(root);
    const ownedWorktree = path.join(root, 'owned-attempt');
    const runDir = path.join(root, '.claude', 'runs', 'hand-back');
    const attemptRunDir = path.join(runDir, 'attempts', 'owned-token');
    await run('git', ['init', '-q', '-b', 'master', root], { env: gitEnv() });
    await cp(
      path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude'),
      path.join(root, '.claude'),
      {
        recursive: true,
      },
    );
    await writeFile(
      path.join(root, 'PLAN.md'),
      '## Agent queue\n- only this item [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.claude', 'runner.json'),
      JSON.stringify({ permissionMode: 'auto', maxTurns: 1 }),
      'utf8',
    );
    await run('git', ['-C', root, 'config', 'user.name', 'Runner hand-back fixture'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'config', 'user.email', 'runner-handback@example.invalid'], {
      env: gitEnv(),
    });
    await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
    const origin = path.join(root, '.git', 'origin.git');
    await run('git', ['init', '--bare', '-q', '-b', 'master', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
    await run('git', ['-C', root, 'push', '-q', '-u', 'origin', 'master'], { env: gitEnv() });
    const headSha = (
      await run('git', ['-C', root, 'rev-parse', 'HEAD'], { env: gitEnv() })
    ).stdout.trim();
    await run(
      'git',
      ['-C', root, 'worktree', 'add', '-q', '-b', 'runner/1-owned', ownedWorktree, 'HEAD'],
      {
        env: gitEnv(),
      },
    );
    await run('git', ['-C', ownedWorktree, 'push', '-q', '-u', 'origin', 'runner/1-owned'], {
      env: gitEnv(),
    });
    const attemptPath = path.join(root, '.git', 'rig-runner', 'attempts', '1.json');
    await mkdir(path.dirname(attemptPath), { recursive: true });
    await mkdir(attemptRunDir, { recursive: true });
    // An authentic no-op check-run receipt: native hand-back must not treat a
    // dead registered PID alone as proof that the owned process group ended.
    await run(
      process.execPath,
      [
        path.join(root, '.claude', 'scripts', 'check-run.mjs'),
        '--name',
        'runner-owned-token',
        '--timeout',
        '30',
        '--grace',
        '5',
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      { cwd: root, env: { ...gitEnv(), RIG_RUN_DIR: attemptRunDir } },
    );
    await writeFile(
      attemptPath,
      JSON.stringify({
        item: '1',
        token: 'owned-token',
        baseSha: headSha,
        branch: 'runner/1-owned',
        worktree: ownedWorktree,
        acquiredAt: '2026-12-12T00:00:00.000Z',
        effectStarted: {
          token: 'owned-token',
          harness: 'claude',
          permissionMode: 'auto',
          argvDigest: 'fixture',
          maxTurns: 1,
        },
        registration: { checkRunPid: 999999, startTime: '2026-12-12T00:00:01.000Z' },
        flagIntent: { item: '1', runDir: attemptRunDir },
      }),
      'utf8',
    );

    const result = await invoke(root, ['hand-back', '1'], { ...process.env, RIG_RUN_DIR: runDir });

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    await expect(readFile(path.join(root, 'PLAN.md'), 'utf8')).resolves.not.toMatch(
      /\[runner-owned\]/i,
    );
    await expect(readFile(attemptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(path.join(root, '.git', 'rig-runner', 'handed-back', '1.json'), 'utf8'),
    ).resolves.toBe(`${JSON.stringify({ branch: 'runner/1-owned', headSha })}\n`);
  });

  it('refuses a native hand-back when its owned branch has no origin remote', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    await run('git', ['-C', fixture.root, 'remote', 'remove', 'origin'], { env: gitEnv() });

    await expectRemoteProofRefusal(fixture);
  });

  it('refuses a native hand-back when readable origin has no owned branch ref', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    await run(
      'git',
      ['--git-dir', fixture.origin, 'update-ref', '-d', 'refs/heads/runner/1-owned'],
      { env: gitEnv() },
    );

    await expectRemoteProofRefusal(fixture);
  });

  it('refuses a native hand-back when its owned local head was not pushed to origin', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    await run(
      'git',
      ['-C', fixture.ownedWorktree, 'commit', '--allow-empty', '-qm', 'unpushed owned head'],
      { env: gitEnv() },
    );

    await expectRemoteProofRefusal(fixture);
  });

  it('refuses a native hand-back when origin has a different head for the owned branch', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    await run(
      'git',
      ['-C', fixture.ownedWorktree, 'commit', '--allow-empty', '-qm', 'origin moved'],
      { env: gitEnv() },
    );
    await run('git', ['-C', fixture.ownedWorktree, 'push', '-q'], { env: gitEnv() });
    await run('git', ['-C', fixture.ownedWorktree, 'reset', '--hard', '-q', fixture.headSha], {
      env: gitEnv(),
    });

    await expectRemoteProofRefusal(fixture);
  });

  it('refuses a native hand-back when origin cannot be read', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    await run(
      'git',
      [
        '-C',
        fixture.root,
        'remote',
        'set-url',
        'origin',
        path.join(fixture.root, 'missing-origin.git'),
      ],
      { env: gitEnv() },
    );

    await expectRemoteProofRefusal(fixture);
  });

  it('refuses an owned native hand-back when PLAN cannot acknowledge runner-owned removal, retaining its attempt record', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    const planBefore = (await readFile(path.join(fixture.root, 'PLAN.md'), 'utf8')).replace(
      ' [runner-owned]',
      '',
    );
    await writeFile(path.join(fixture.root, 'PLAN.md'), planBefore, 'utf8');
    const recordBefore = await readFile(fixture.attemptPath, 'utf8');

    const result = await invoke(fixture.root, ['hand-back', '1'], fixture.env);

    expect(result.code, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    await expect(readFile(fixture.attemptPath, 'utf8')).resolves.toBe(recordBefore);
    await expect(readFile(path.join(fixture.root, 'PLAN.md'), 'utf8')).resolves.toBe(planBefore);
    await expect(
      readFile(path.join(fixture.root, 'provider-called'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('hands back a retained found-reaped hold only after the owned clean receipt still proves its branch and head', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
    record.terminal = {
      outcome: { outcome: 'hold', reason: 'found-reaped', stopClass: 'found-reaped' },
      at: '2026-12-12T00:01:00.000Z',
    };
    await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');

    const result = await invoke(fixture.root, ['hand-back', '1'], fixture.env);

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    await expect(readFile(path.join(fixture.root, 'PLAN.md'), 'utf8')).resolves.not.toMatch(
      /\[runner-owned\]/i,
    );
    await expect(readFile(fixture.attemptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(path.join(fixture.root, '.git', 'rig-runner', 'handed-back', '1.json'), 'utf8'),
    ).resolves.toBe(`${JSON.stringify({ branch: 'runner/1-owned', headSha: fixture.headSha })}\n`);
  });

  it('hands back a journaled completed attempt only after its owned branch and head still prove exact', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const fixture = await ownedFixture();
    const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
    record.terminal = {
      outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
      at: '2026-12-12T00:01:00.000Z',
    };
    record.terminalJournaled = true;
    await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');

    const result = await invoke(fixture.root, ['hand-back', '1'], fixture.env);

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    await expect(readFile(path.join(fixture.root, 'PLAN.md'), 'utf8')).resolves.not.toMatch(
      /\[runner-owned\]/i,
    );
    await expect(readFile(fixture.attemptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(path.join(fixture.root, '.git', 'rig-runner', 'handed-back', '1.json'), 'utf8'),
    ).resolves.toBe(`${JSON.stringify({ branch: 'runner/1-owned', headSha: fixture.headSha })}\n`);
  });

  // RP-619 PR3b round N: one `it` per scenario, not a loop inside a single
  // `it` — each fixture build (`ownedFixture`) is real git-repo setup and
  // was pushing this single test's combined cost to the suite's 15s budget.
  // `it.each`'s row callback never receives a `TestContext` in this
  // project's vitest (see check-run.test.ts's own note by the same name),
  // so `ctx.skip` via `skipUnless` is unavailable there — hence the explicit
  // `it(...)` per scenario below, exactly as that file's own convention.
  const refusesCompletedAttemptScenarios: Array<{
    name: string;
    terminalJournaled: boolean | undefined;
    mutate: (fixture: OwnedFixture) => Promise<void>;
  }> = [
    {
      name: 'no terminal journal acknowledgement',
      terminalJournaled: undefined,
      mutate: async () => {},
    },
    {
      name: 'an explicit false terminal journal acknowledgement',
      terminalJournaled: false,
      mutate: async () => {},
    },
    {
      name: 'a live registered check-run PID',
      terminalJournaled: true,
      mutate: async (fixture) => {
        const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
        record.registration.checkRunPid = process.pid;
        await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');
      },
    },
    {
      name: 'an origin head moved beyond the owned local branch',
      terminalJournaled: true,
      mutate: async (fixture) => {
        await run(
          'git',
          ['-C', fixture.ownedWorktree, 'commit', '--allow-empty', '-qm', 'origin moved'],
          { env: gitEnv() },
        );
        await run('git', ['-C', fixture.ownedWorktree, 'push', '-q'], { env: gitEnv() });
        await run('git', ['-C', fixture.ownedWorktree, 'reset', '--hard', '-q', fixture.headSha], {
          env: gitEnv(),
        });
      },
    },
  ];

  for (const scenario of refusesCompletedAttemptScenarios) {
    it(`refuses a completed attempt without its journal acknowledgement or exact existing liveness and origin proof — ${scenario.name}`, async (ctx) => {
      skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
      const fixture = await ownedFixture();
      await markCompletedAwaitingHandBack(fixture, scenario.terminalJournaled);
      await scenario.mutate(fixture);

      await expectRemoteProofRefusal(fixture);
    });
  }

  // RP-619 PR3b round N: one `it` per scenario, same reason and convention
  // as `refusesCompletedAttemptScenarios` above — ten full fixture builds
  // inside one `it` sat at the suite's 15s budget alone.
  const refusesUnsafeOwnershipEvidenceScenarios: Array<{
    name: string;
    mutate: (fixture: OwnedFixture) => Promise<{ foreignFlag?: { item: string; runDir: string } }>;
  }> = [
    {
      name: 'a live registered check-run PID',
      mutate: async (fixture) => {
        const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
        record.registration.checkRunPid = process.pid;
        await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');
        return {};
      },
    },
    {
      name: 'a missing owned cleanup receipt',
      mutate: async (fixture) => {
        await rm(path.join(fixture.attemptRunDir, 'events.jsonl'));
        return {};
      },
    },
    {
      name: 'an unsafe owned cleanup receipt',
      mutate: async (fixture) => {
        await writeFile(
          path.join(fixture.attemptRunDir, 'events.jsonl'),
          `${JSON.stringify({ seq: 1, kind: 'check-result', data: { name: 'runner-owned-token', survivors: { status: 'found', remaining: [1], processGroupEmpty: false, outputFileScan: 'complete' } } })}\n`,
          'utf8',
        );
        return {};
      },
    },
    {
      name: 'a worktree on a different branch from the recorded branch',
      mutate: async (fixture) => {
        await run('git', ['-C', fixture.ownedWorktree, 'checkout', '-q', '-b', 'runner/1-moved'], {
          env: gitEnv(),
        });
        return {};
      },
    },
    {
      name: 'a record that points at the main checkout instead of its owned worktree',
      mutate: async (fixture) => {
        const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
        record.worktree = fixture.root;
        await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');
        return {};
      },
    },
    {
      name: 'a different PLAN item at the recorded ordinal after the attempt base',
      mutate: async (fixture) => {
        const planPath = path.join(fixture.root, 'PLAN.md');
        const plan = await readFile(planPath, 'utf8');
        await writeFile(
          planPath,
          plan.replace('- only this item [runner-owned]', '- a different task [runner-owned]'),
          'utf8',
        );
        return {};
      },
    },
    {
      name: 'malformed durable ownership metadata',
      mutate: async (fixture) => {
        await writeFile(fixture.attemptPath, JSON.stringify({ item: '1', token: 7 }), 'utf8');
        return {};
      },
    },
    {
      name: 'malformed terminal provenance',
      mutate: async (fixture) => {
        const record = JSON.parse(await readFile(fixture.attemptPath, 'utf8'));
        record.terminal = { outcome: null, trackerProjection: { runDir: 7 } };
        await writeFile(fixture.attemptPath, JSON.stringify(record), 'utf8');
        return {};
      },
    },
    {
      name: 'a foreign-item unattended flag',
      mutate: async (fixture) => {
        const moduleUrl = pathToFileURL(
          path.join(fixture.root, '.claude', 'scripts', 'unattended-flag.mjs'),
        ).href;
        const flags = await import(`${moduleUrl}?${Date.now()}-${Math.random()}`);
        const foreignFlag = { item: 'RP-foreign', runDir: fixture.attemptRunDir };
        const flagEnv = { ...fixture.env, CLAUDE_PROJECT_DIR: fixture.ownedWorktree };
        const flagPath = flags.unattendedFlags(flagEnv)[0];
        await mkdir(path.dirname(flagPath), { recursive: true });
        await writeFile(
          flagPath,
          `${JSON.stringify({ ...foreignFlag, allow: [], root: fixture.ownedWorktree })}\n`,
          'utf8',
        );
        return { foreignFlag };
      },
    },
    {
      name: 'an unattended flag bound to a different run',
      mutate: async (fixture) => {
        const moduleUrl = pathToFileURL(
          path.join(fixture.root, '.claude', 'scripts', 'unattended-flag.mjs'),
        ).href;
        const flags = await import(`${moduleUrl}?${Date.now()}-${Math.random()}`);
        const foreignFlag = { item: '1', runDir: path.join(fixture.root, 'foreign-run') };
        const flagEnv = { ...fixture.env, CLAUDE_PROJECT_DIR: fixture.ownedWorktree };
        const flagPath = flags.unattendedFlags(flagEnv)[0];
        await mkdir(path.dirname(flagPath), { recursive: true });
        await writeFile(
          flagPath,
          `${JSON.stringify({ ...foreignFlag, allow: [], root: fixture.ownedWorktree })}\n`,
          'utf8',
        );
        return { foreignFlag };
      },
    },
  ];

  for (const scenario of refusesUnsafeOwnershipEvidenceScenarios) {
    it(`refuses unsafe native ownership evidence and preserves the owned label, attempt record, and any foreign flag — ${scenario.name}`, async (ctx) => {
      skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
      const fixture = await ownedFixture();
      const mutation = await scenario.mutate(fixture);
      const recordBefore = await readFile(fixture.attemptPath, 'utf8');
      const planBefore = await readFile(path.join(fixture.root, 'PLAN.md'), 'utf8');
      const result = await invoke(fixture.root, ['hand-back', '1'], fixture.env);

      expect.soft(result.code, `${scenario.name}: ${result.stdout}\n${result.stderr}`).not.toBe(0);
      await expect.soft(readFile(fixture.attemptPath, 'utf8')).resolves.toBe(recordBefore);
      await expect
        .soft(readFile(path.join(fixture.root, 'PLAN.md'), 'utf8'))
        .resolves.toBe(planBefore);
      await expect
        .soft(
          readFile(path.join(fixture.root, '.git', 'rig-runner', 'handed-back', '1.json'), 'utf8'),
        )
        .rejects.toMatchObject({
          code: 'ENOENT',
        });
      await expect
        .soft(readFile(path.join(fixture.root, 'provider-called'), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
      if (mutation.foreignFlag) {
        const moduleUrl = pathToFileURL(
          path.join(fixture.root, '.claude', 'scripts', 'unattended-flag.mjs'),
        ).href;
        const flags = await import(`${moduleUrl}?${Date.now()}-${Math.random()}`);
        expect
          .soft(flags.readUnattended({ ...fixture.env, CLAUDE_PROJECT_DIR: fixture.ownedWorktree }))
          .toMatchObject({
            on: true,
            item: mutation.foreignFlag.item,
            runDir: mutation.foreignFlag.runDir,
          });
      }
    });
  }
});
