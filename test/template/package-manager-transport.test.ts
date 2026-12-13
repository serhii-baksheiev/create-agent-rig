import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, aroundEach, beforeEach, describe, expect, it } from 'vitest';

import { packageManagerInvocation, run, runPackageManager } from '../e2e/run.js';
import { removeFixture } from '../helpers/remove-fixture.js';

const { createStageDiagnostics } = await import(
  new URL('./lib/stage-diagnostics.mjs', import.meta.url).href
);
const failureDiagnostics = createStageDiagnostics({ failureOnly: true });
const testCapture = () => failureDiagnostics.testCapture();
const testCaptureStore = new AsyncLocalStorage<ReturnType<typeof testCapture>>();

aroundEach(async (runTest, context) => {
  const capture = testCapture();
  context.onTestFailed(() => capture.captureFailure());
  await testCaptureStore.run(capture, runTest);
});

// RP-158: each case of the `it.each` below is one package-manager CLI start,
// and nothing else. On the hosted windows-latest full-suite job the pnpm start
// took 4 670 ms and 7 023 ms, then 16 525 ms in a run where the whole host
// stalled, which timed out at the template project's 15 000 ms. npm and npx
// took 123 ms and 152 ms in that run. So these cases carry their own budget
// and the file-wide figure stays where it is. Pinned in vitest-timeouts.test.ts
// › "carries its own budget, declared once by name and passed as that
// parametrised case's options".
const PACKAGE_MANAGER_START_CASE_TIMEOUT_MS = 60_000;

// Bounds the child so a stalled start is killed and its own output reaches
// the report instead of leaking a live child into afterEach; not a budget
// raise — strictly below the case timeout above.
const PACKAGE_MANAGER_START_CHILD_TIMEOUT_MS = PACKAGE_MANAGER_START_CASE_TIMEOUT_MS - 10_000;

const literalArgs = ['space value', '&|<>^%!()', 'single "double"', ''];

const windowsNodeExecutable = (work: string): string =>
  path.join(work, 'Node Runtime &', 'node.exe');

const cliBesideNode = (nodeExecutable: string, ...parts: string[]): string =>
  path.join(path.dirname(nodeExecutable), 'node_modules', ...parts);

describe('package-manager transport', () => {
  let work: string;

  beforeEach(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'caf-package-manager-'));
  });

  afterEach(async () => {
    await removeFixture(work);
  });

  it.each(['npm', 'pnpm', 'npx'] as const)(
    'runs the installed %s CLI directly and returns its version',
    { timeout: PACKAGE_MANAGER_START_CASE_TIMEOUT_MS },
    async (manager) => {
      const capture = testCaptureStore.getStore();
      const runVersion = (lifecycle?: {
        onSpawn?: (child: unknown) => void;
        onDeadline?: () => void;
      }) =>
        runPackageManager(manager, ['--version'], {
          cwd: work,
          timeout: PACKAGE_MANAGER_START_CHILD_TIMEOUT_MS,
          lifecycle,
        });
      const { stdout } = await (capture
        ? capture.run('node-subprocess', runVersion)
        : runVersion());

      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
    },
  );

  it.each([
    ['npm', 'npm-cli.js'],
    ['npx', 'npx-cli.js'],
  ] as const)('uses the installed Windows %s JavaScript CLI', (manager, cliName) => {
    const nodeExecutable = windowsNodeExecutable(work);
    const cli = cliBesideNode(nodeExecutable, 'npm', 'bin', cliName);

    const invocation = packageManagerInvocation(manager, {}, 'win32', {
      nodeExecutable,
      exists: (candidate) => candidate === cli,
    });

    expect(invocation).toEqual({ file: nodeExecutable, prefix: [cli] });
  });

  it.each(['npm', 'pnpm', 'npx'] as const)(
    'refuses Windows %s execution when no JavaScript CLI can be located',
    (manager) => {
      expect(() =>
        packageManagerInvocation(manager, {}, 'win32', {
          nodeExecutable: windowsNodeExecutable(work),
          exists: () => false,
        }),
      ).toThrow(
        `Cannot locate the JavaScript CLI for ${manager}; npm_execpath must name its installed CLI on Windows`,
      );
    },
  );

  it('prefers a current pnpm npm_execpath over installed pnpm and Corepack', () => {
    const nodeExecutable = windowsNodeExecutable(work);
    const currentCli = path.join(work, 'current pnpm', 'pnpm.cjs');
    const installedPnpm = cliBesideNode(nodeExecutable, 'pnpm', 'bin', 'pnpm.cjs');
    const corepackPnpm = cliBesideNode(nodeExecutable, 'corepack', 'dist', 'pnpm.js');

    const invocation = packageManagerInvocation('pnpm', { npm_execpath: currentCli }, 'win32', {
      nodeExecutable,
      exists: (candidate) => [currentCli, installedPnpm, corepackPnpm].includes(candidate),
    });

    expect(invocation).toEqual({ file: nodeExecutable, prefix: [currentCli] });
  });

  // RP-414: pnpm 11 points npm_execpath at bin/pnpm.mjs. Missing that shape sent
  // the hosted Windows run through Corepack, which downloads the latest pnpm on
  // every run — the case above uses pnpm.cjs and never saw it.
  it('prefers a pnpm 11 npm_execpath ending pnpm/bin/pnpm.mjs over Corepack', () => {
    const nodeExecutable = windowsNodeExecutable(work);
    const currentCli = path.join(work, 'setup-pnpm', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs');
    const corepackPnpm = cliBesideNode(nodeExecutable, 'corepack', 'dist', 'pnpm.js');

    const invocation = packageManagerInvocation('pnpm', { npm_execpath: currentCli }, 'win32', {
      nodeExecutable,
      exists: (candidate) => [currentCli, corepackPnpm].includes(candidate),
    });

    expect(invocation).toEqual({ file: nodeExecutable, prefix: [currentCli] });
  });

  it('prefers installed pnpm over Corepack when no current pnpm CLI is usable', () => {
    const nodeExecutable = windowsNodeExecutable(work);
    const installedPnpm = cliBesideNode(nodeExecutable, 'pnpm', 'bin', 'pnpm.cjs');
    const corepackPnpm = cliBesideNode(nodeExecutable, 'corepack', 'dist', 'pnpm.js');

    const invocation = packageManagerInvocation('pnpm', {}, 'win32', {
      nodeExecutable,
      exists: (candidate) => [installedPnpm, corepackPnpm].includes(candidate),
    });

    expect(invocation).toEqual({ file: nodeExecutable, prefix: [installedPnpm] });
  });

  it('uses Corepack pnpm when no current or installed pnpm CLI is available', () => {
    const nodeExecutable = windowsNodeExecutable(work);
    const corepackPnpm = cliBesideNode(nodeExecutable, 'corepack', 'dist', 'pnpm.js');

    const invocation = packageManagerInvocation('pnpm', {}, 'win32', {
      nodeExecutable,
      exists: (candidate) => candidate === corepackPnpm,
    });

    expect(invocation).toEqual({ file: nodeExecutable, prefix: [corepackPnpm] });
  });

  it('preserves literal argv and reports both streams through the Windows pnpm CLI invocation', async () => {
    const cliDir = path.join(work, 'CLI space & metachar');
    await mkdir(cliDir);
    const cli = path.join(cliDir, 'pnpm.cjs');
    await writeFile(
      cli,
      [
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
        "process.stderr.write('transport stderr');",
        'process.exit(7);',
      ].join(''),
    );
    const invocation = packageManagerInvocation(
      'pnpm',
      { ...process.env, npm_execpath: cli },
      'win32',
    );
    expect(invocation).toEqual({ file: process.execPath, prefix: [cli] });

    const failure = await run(invocation.file, [...invocation.prefix, ...literalArgs], {
      cwd: work,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/exit code 7/i);
    expect(message).toContain('transport stderr');
    expect(message).toContain(JSON.stringify(literalArgs));
  });
});
