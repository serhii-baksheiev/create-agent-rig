import { mkdir, mkdtemp, rename, symlink, writeFile } from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stubCommand } from '../helpers/stub-command.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 PR3b: a hand-back receipt is durable evidence, written after the
 * live-effect proof and before the tracker label or attempt record changes.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const runnerUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'runner.mjs',
  ),
).href;
const loadRunner = () => import(`${runnerUrl}?${Date.now()}-${Math.random()}`);
const checkoutUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'queue',
    'checkout.mjs',
  ),
).href;
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const admissionUrl = pathToFileURL(path.join(scriptsDir, 'lib', 'claim-admission.mjs')).href;
const claimRecordsUrl = pathToFileURL(path.join(scriptsDir, 'lib', 'claim-records.mjs')).href;
const journalUrl = pathToFileURL(path.join(scriptsDir, 'run-journal.mjs')).href;

const ADMISSION_TIME = '2026-12-12T00:00:00.000Z';
const admissionTicket = {
  id: 'RP-619',
  title: 'receipt-bound retake',
  state: 'open',
  labels: [],
  blockedBy: [],
  blocks: [],
  priority: 1,
  createdAt: ADMISSION_TIME,
  updatedAt: ADMISSION_TIME,
  commentary: { count: 0, ids: [], complete: true },
};

const git = (args: string[], cwd: string) =>
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

const selectedReceiptFixture = async (parent?: string) => {
  const root = parent
    ? path.join(parent, 'project')
    : await mkdtemp(path.join(tmpdir(), 'rp619-native-admission-'));
  if (parent) await mkdir(root);
  git(['init', '-q', '-b', 'master'], root);
  await mkdir(path.join(root, '.rig'), { recursive: true });
  await writeFile(
    path.join(root, '.rig', 'revalidation.json'),
    JSON.stringify({
      schemaVersion: 1,
      detection: {
        mode: 'pull',
        sources: ['run-state', 'journal'],
        acceptedLatency: '24h',
        push: false,
      },
      pairedFacts: [],
    }),
  );
  git(['add', '.rig/revalidation.json'], root);
  git(['commit', '-q', '-m', 'seed claim admission fixture'], root);
  const origin = path.join(root, 'origin.git');
  git(['init', '--bare', '-q', '-b', 'master', origin], root);
  git(['remote', 'add', 'origin', origin], root);
  git(['push', '-q', '-u', 'origin', 'master'], root);
  git(['fetch', '-q', 'origin'], root);

  const claims = await import(`${claimRecordsUrl}?admission=${Date.now()}-${Math.random()}`);
  const selected = claims.revalidateClaim({
    projectRoot: root,
    ticket: admissionTicket,
    point: 'SELECT',
    claimedState: 'in-progress',
    targetSha: claims.targetShaOf(root),
    allowCreate: true,
    isResume: false,
  });
  if (selected.result !== 'BASELINE_CREATED')
    throw new Error(`fixture SELECT failed: ${JSON.stringify(selected)}`);
  git(['add', '.rig/claims/RP-619.json'], root);
  git(['commit', '-q', '-m', 'record selected claim baseline'], root);

  const runDir = path.join(root, '.claude', 'runs', 'receipt-retake');
  await mkdir(runDir, { recursive: true });
  const journal = await import(`${journalUrl}?admission=${Date.now()}-${Math.random()}`);
  journal.recordDecision({
    runDir,
    gate: 'item-selection',
    verdict: 'taken RP-619',
    why: admissionTicket.title,
    now: ADMISSION_TIME,
  });
  journal.recordEvent({
    runDir,
    kind: 'revalidation',
    data: { ...selected, task: { from: null, to: admissionTicket.updatedAt } },
    now: ADMISSION_TIME,
  });

  git(['checkout', '-q', '-b', 'runner/RP-619-owned'], root);
  await writeFile(path.join(root, 'receipt-branch.txt'), 'receipt branch\n');
  git(['add', 'receipt-branch.txt'], root);
  git(['commit', '-q', '-m', 'handed back RP-619'], root);
  const headSha = git(['rev-parse', 'HEAD'], root);
  git(['push', '-q', '-u', 'origin', 'runner/RP-619-owned'], root);
  git(['checkout', '-q', 'master'], root);
  await mkdir(path.join(root, '.git', 'rig-runner', 'handed-back'), { recursive: true });
  await writeFile(
    path.join(root, '.git', 'rig-runner', 'handed-back', 'RP-619.json'),
    JSON.stringify({ branch: 'runner/RP-619-owned', headSha }),
  );
  return { root, runDir };
};

describe('RP-619 receipt-bound hand-back', () => {
  it('persists the exact branch and observed head before it removes runner-owned', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp619-handback-receipt-'));
    try {
      const item = 'RP-619';
      const record = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
      await mkdir(path.dirname(record), { recursive: true });
      await writeFile(record, JSON.stringify({ item, token: 'tok' }));
      const order: string[] = [];
      const { handBack } = await loadRunner();
      const result = await handBack(
        { commonDir, item, branch: 'runner/RP-619-owned', token: 'tok' },
        {
          journal: async () => order.push('journal'),
          proveNoLiveEffect: async () => ({
            checkRunPidDead: true,
            flagCleared: true,
            branchHead: 'deadbeef',
          }),
          postComment: async () => order.push('comment'),
          writeReceipt: async (receipt: { branch: string; headSha: string }) => {
            expect(receipt).toEqual({ branch: 'runner/RP-619-owned', headSha: 'deadbeef' });
            order.push('receipt');
          },
          removeLabel: async () => order.push('label'),
          afterStep: async () => {},
        },
      );
      expect(result).toEqual({ ok: true });
      expect(order.indexOf('receipt')).toBeGreaterThan(order.indexOf('comment'));
      expect(order.indexOf('receipt')).toBeLessThan(order.indexOf('label'));
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('keeps ownership when the receipt cannot be persisted', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp619-handback-receipt-failure-'));
    try {
      const item = 'RP-619';
      const record = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
      await mkdir(path.dirname(record), { recursive: true });
      await writeFile(record, JSON.stringify({ item, token: 'tok' }));
      let labelRemoved = false;
      const { handBack } = await loadRunner();
      await expect(
        handBack(
          { commonDir, item, branch: 'runner/RP-619-owned', token: 'tok' },
          {
            journal: async () => {},
            proveNoLiveEffect: async () => ({
              checkRunPidDead: true,
              flagCleared: true,
              branchHead: 'deadbeef',
            }),
            postComment: async () => {},
            writeReceipt: async () => {
              throw new Error('receipt is not durable');
            },
            removeLabel: async () => {
              labelRemoved = true;
            },
            afterStep: async () => {},
          },
        ),
      ).rejects.toThrow('receipt is not durable');
      expect(labelRemoved).toBe(false);
      await expect(
        import('node:fs/promises').then(({ access }) => access(record)),
      ).resolves.toBeUndefined();
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('treats a symlinked hand-back receipt as unusable rather than an exclusion', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp619-receipt-untrusted-'));
    try {
      const receiptDir = path.join(commonDir, 'rig-runner', 'handed-back');
      const receiptPath = path.join(receiptDir, 'RP-619.json');
      await mkdir(receiptDir, { recursive: true });
      const outside = path.join(commonDir, 'outside.json');
      await writeFile(
        outside,
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha: 'a'.repeat(40) }),
      );
      await symlink(outside, receiptPath);
      const { readHandedBackReceipt } = await import(
        `${checkoutUrl}?${Date.now()}-${Math.random()}`
      );
      expect(readHandedBackReceipt({ commonDir, item: 'RP-619' })).toBeNull();
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('treats a receipt with an unsafe branch as unusable', async () => {
    const commonDir = await mkdtemp(path.join(tmpdir(), 'rp619-receipt-foreign-'));
    try {
      const receiptDir = path.join(commonDir, 'rig-runner', 'handed-back');
      await mkdir(receiptDir, { recursive: true });
      await writeFile(
        path.join(receiptDir, 'RP-619.json'),
        JSON.stringify({ branch: '../foreign', headSha: 'a'.repeat(40) }),
      );
      const { readHandedBackReceipt } = await import(
        `${checkoutUrl}?${Date.now()}-${Math.random()}`
      );
      expect(readHandedBackReceipt({ commonDir, item: 'RP-619' })).toBeNull();
    } finally {
      await removeFixture(commonDir);
    }
  });

  it('excludes only the receipt branch at its recorded remote head from duplicate-work', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-receipt-duplicate-'));
    let gh: Awaited<ReturnType<typeof stubCommand>> | null = null;
    const git = (args: string[], cwd = root) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
        cwd,
        encoding: 'utf8',
      }).trim();
    try {
      git(['init', '-q', '-b', 'master']);
      await writeFile(path.join(root, 'README.md'), 'seed\n');
      git(['add', 'README.md']);
      git(['commit', '-q', '-m', 'seed']);
      const origin = path.join(root, 'origin.git');
      git(['init', '--bare', '-q', '-b', 'master', origin]);
      git(['remote', 'add', 'origin', origin]);
      git(['push', '-q', '-u', 'origin', 'master']);
      git(['checkout', '-q', '-b', 'runner/RP-619-owned']);
      await writeFile(path.join(root, 'receipt-work.txt'), 'owned\n');
      git(['add', 'receipt-work.txt']);
      git(['commit', '-q', '-m', 'owned receipt branch']);
      const headSha = git(['rev-parse', 'HEAD']);
      git(['push', '-q', '-u', 'origin', 'runner/RP-619-owned']);
      git(['checkout', '-q', 'master']);
      await mkdir(path.join(root, '.git', 'rig-runner', 'handed-back'), { recursive: true });
      await writeFile(
        path.join(root, '.git', 'rig-runner', 'handed-back', 'RP-619.json'),
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha }),
      );
      gh = await stubCommand(
        'gh',
        "if (args[0] === 'api') return { stdout: '[]\\n' }; return { exitCode: 64 };",
      );
      const duplicate = path.join(
        repoRoot,
        'templates',
        'agent-os',
        'universal',
        '.claude',
        'scripts',
        'duplicate-work.mjs',
      );
      const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          [duplicate, '--ticket', 'RP-619', '--json'],
          { cwd: root, env: process.env },
          (error, stdout) =>
            resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout }),
        );
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'clean', matches: [] });
    } finally {
      gh?.restore();
      await removeFixture(root);
    }
  });

  it('keeps a receipted branch as duplicate-work after its remote head moves', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-receipt-moved-'));
    let gh: Awaited<ReturnType<typeof stubCommand>> | null = null;
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
    try {
      git(['init', '-q', '-b', 'master']);
      await writeFile(path.join(root, 'README.md'), 'seed\n');
      git(['add', 'README.md']);
      git(['commit', '-q', '-m', 'seed']);
      const origin = path.join(root, 'origin.git');
      git(['init', '--bare', '-q', '-b', 'master', origin]);
      git(['remote', 'add', 'origin', origin]);
      git(['push', '-q', '-u', 'origin', 'master']);
      git(['checkout', '-q', '-b', 'runner/RP-619-owned']);
      await writeFile(path.join(root, 'one.txt'), 'one\n');
      git(['add', 'one.txt']);
      git(['commit', '-q', '-m', 'receipt head']);
      const receiptHead = git(['rev-parse', 'HEAD']);
      git(['push', '-q', '-u', 'origin', 'runner/RP-619-owned']);
      await writeFile(path.join(root, 'two.txt'), 'moved\n');
      git(['add', 'two.txt']);
      git(['commit', '-q', '-m', 'moved receipt branch']);
      git(['push', '-q']);
      git(['checkout', '-q', 'master']);
      await mkdir(path.join(root, '.git', 'rig-runner', 'handed-back'), { recursive: true });
      await writeFile(
        path.join(root, '.git', 'rig-runner', 'handed-back', 'RP-619.json'),
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha: receiptHead }),
      );
      gh = await stubCommand(
        'gh',
        "if (args[0] === 'api') return { stdout: '[]\\n' }; return { exitCode: 64 };",
      );
      const duplicate = path.join(
        repoRoot,
        'templates',
        'agent-os',
        'universal',
        '.claude',
        'scripts',
        'duplicate-work.mjs',
      );
      const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          [duplicate, '--ticket', 'RP-619', '--json'],
          { cwd: root, env: process.env },
          (error, stdout) =>
            resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout }),
        );
      });
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'duplicate-work' });
    } finally {
      gh?.restore();
      await removeFixture(root);
    }
  });

  it('keeps a moved receipted branch as duplicate-work when that branch is the current checkout', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-receipt-moved-own-checkout-'));
    let gh: Awaited<ReturnType<typeof stubCommand>> | null = null;
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
    try {
      git(['init', '-q', '-b', 'master']);
      await writeFile(path.join(root, 'README.md'), 'seed\n');
      git(['add', 'README.md']);
      git(['commit', '-q', '-m', 'seed']);
      const origin = path.join(root, 'origin.git');
      git(['init', '--bare', '-q', '-b', 'master', origin]);
      git(['remote', 'add', 'origin', origin]);
      git(['push', '-q', '-u', 'origin', 'master']);
      git(['checkout', '-q', '-b', 'runner/RP-619-owned']);
      await writeFile(path.join(root, 'receipt.txt'), 'receipt head\n');
      git(['add', 'receipt.txt']);
      git(['commit', '-q', '-m', 'receipt head']);
      const receiptHead = git(['rev-parse', 'HEAD']);
      git(['push', '-q', '-u', 'origin', 'runner/RP-619-owned']);
      await writeFile(path.join(root, 'moved.txt'), 'moved head\n');
      git(['add', 'moved.txt']);
      git(['commit', '-q', '-m', 'moved receipt branch']);
      git(['push', '-q']);
      await mkdir(path.join(root, '.git', 'rig-runner', 'handed-back'), { recursive: true });
      await writeFile(
        path.join(root, '.git', 'rig-runner', 'handed-back', 'RP-619.json'),
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha: receiptHead }),
      );
      gh = await stubCommand(
        'gh',
        "if (args[0] === 'api') return { stdout: '[]\\n' }; return { exitCode: 64 };",
      );
      const duplicate = path.join(
        repoRoot,
        'templates',
        'agent-os',
        'universal',
        '.claude',
        'scripts',
        'duplicate-work.mjs',
      );
      const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          [duplicate, '--ticket', 'RP-619', '--json'],
          { cwd: root, env: process.env },
          (error, stdout) =>
            resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout }),
        );
      });
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'duplicate-work' });
    } finally {
      gh?.restore();
      await removeFixture(root);
    }
  });

  it('keeps another RP-619 branch as duplicate-work even when the receipt branch is exact', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-receipt-foreign-'));
    const other = path.join(root, 'other');
    let gh: Awaited<ReturnType<typeof stubCommand>> | null = null;
    const git = (args: string[], cwd = root) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
        cwd,
        encoding: 'utf8',
      }).trim();
    try {
      git(['init', '-q', '-b', 'master']);
      await writeFile(path.join(root, 'README.md'), 'seed\n');
      git(['add', 'README.md']);
      git(['commit', '-q', '-m', 'seed']);
      const origin = path.join(root, 'origin.git');
      git(['init', '--bare', '-q', '-b', 'master', origin]);
      git(['remote', 'add', 'origin', origin]);
      git(['push', '-q', '-u', 'origin', 'master']);
      git(['checkout', '-q', '-b', 'runner/RP-619-owned']);
      await writeFile(path.join(root, 'receipt.txt'), 'receipt\n');
      git(['add', 'receipt.txt']);
      git(['commit', '-q', '-m', 'receipt branch']);
      const receiptHead = git(['rev-parse', 'HEAD']);
      git(['push', '-q', '-u', 'origin', 'runner/RP-619-owned']);
      git(['checkout', '-q', 'master']);
      git(['clone', '-q', origin, other]);
      git(['checkout', '-q', '-b', 'fix/RP-619-foreign'], other);
      await writeFile(path.join(other, 'foreign.txt'), 'foreign\n');
      git(['add', 'foreign.txt'], other);
      git(['commit', '-q', '-m', 'foreign ticket branch'], other);
      git(['push', '-q', '-u', 'origin', 'fix/RP-619-foreign'], other);
      await mkdir(path.join(root, '.git', 'rig-runner', 'handed-back'), { recursive: true });
      await writeFile(
        path.join(root, '.git', 'rig-runner', 'handed-back', 'RP-619.json'),
        JSON.stringify({ branch: 'runner/RP-619-owned', headSha: receiptHead }),
      );
      gh = await stubCommand(
        'gh',
        "if (args[0] === 'api') return { stdout: '[]\\n' }; return { exitCode: 64 };",
      );
      const duplicate = path.join(
        repoRoot,
        'templates',
        'agent-os',
        'universal',
        '.claude',
        'scripts',
        'duplicate-work.mjs',
      );
      const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          [duplicate, '--ticket', 'RP-619', '--json'],
          { cwd: root, env: process.env },
          (error, stdout) =>
            resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout }),
        );
      });
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'duplicate-work' });
    } finally {
      gh?.restore();
      await removeFixture(root);
    }
  });

  it('admits a tracked native SELECT in the same checkout after an exact hand-back receipt', async () => {
    const { root, runDir } = await selectedReceiptFixture();
    const gh = await stubCommand(
      'gh',
      "if (args[0] === 'api') return { stdout: '[]\\n' }; return { exitCode: 64 };",
    );
    try {
      const { admitClaim } = await import(
        `${admissionUrl}?receipt-retake=${Date.now()}-${Math.random()}`
      );
      expect(
        admitClaim({
          ticket: admissionTicket,
          projectRoot: root,
          env: { ...process.env, RIG_RUN_DIR: runDir },
        }),
      ).toEqual({ ok: true });
    } finally {
      gh.restore();
      await removeFixture(root);
    }
  });

  it('does not exclude a remote branch based on a receipt through a symlinked handed-back directory', async () => {
    const { root } = await selectedReceiptFixture();
    const receiptDir = path.join(root, '.git', 'rig-runner', 'handed-back');
    const outside = path.join(root, 'foreign-handed-back');
    const gh = await stubCommand(
      'gh',
      "if (args[0] === 'api') return { stdout: '[]\\n' }; return { exitCode: 64 };",
    );
    try {
      await rename(receiptDir, outside);
      await symlink(outside, receiptDir);
      const duplicate = path.join(
        repoRoot,
        'templates',
        'agent-os',
        'universal',
        '.claude',
        'scripts',
        'duplicate-work.mjs',
      );
      const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          [duplicate, '--ticket', 'RP-619', '--json'],
          { cwd: root, env: process.env },
          (error, stdout) =>
            resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout }),
        );
      });

      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'duplicate-work' });
    } finally {
      gh.restore();
      await removeFixture(root);
    }
  });

  it('refuses a native SELECT when the declared run belongs to another checkout', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'rp619-foreign-run-'));
    const { root } = await selectedReceiptFixture(parent);
    const foreign = path.join(parent, 'foreign');
    try {
      await mkdir(foreign);
      git(['init', '-q', '-b', 'master'], foreign);
      const foreignRun = path.join(foreign, '.claude', 'runs', 'receipt-retake');
      await mkdir(foreignRun, { recursive: true });
      const { admitClaim } = await import(
        `${admissionUrl}?foreign-run=${Date.now()}-${Math.random()}`
      );
      expect(
        admitClaim({
          ticket: admissionTicket,
          projectRoot: root,
          env: { ...process.env, RIG_RUN_DIR: foreignRun },
        }),
      ).toMatchObject({
        ok: false,
        claimed: false,
        reason: 'claim-unverifiable',
        admission: 'checkout-unverifiable',
      });
    } finally {
      await removeFixture(parent);
    }
  });
});
