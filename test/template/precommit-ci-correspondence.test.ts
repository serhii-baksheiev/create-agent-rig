// RP-638: this correspondence check covers the checked-in hook and named `ci`
// job only. It does not establish GitHub branch protection/rulesets, which are
// remote owner configuration; generated rigs also receive no CI by default.
//
// The hook grammar is deliberately narrow: an unrecognised non-comment line
// executes at commit time, so it is an offender rather than silently ignored.
// The workflow side reads only `jobs.ci`; a different, optional job cannot
// satisfy this guard. It accepts inline `run:` steps only and fails closed if a
// counterpart moves into a wrapper or block scalar until parsing is extended.
// A recognised inline run step has no `if` or `continue-on-error` property:
// this intentionally narrow grammar fails closed for conditionally skipped or
// failure-ignored counterparts.

import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { aroundEach, describe, expect, it } from 'vitest';

import { removeFixture } from '../helpers/remove-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const preCommitPath = path.join(repoRoot, '.husky', 'pre-commit');
const ciPath = path.join(repoRoot, '.github', 'workflows', 'ci.yml');
const cliPath = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const exec = promisify(execFile);

// RP-657: a failure-only, bounded child-process record (same shape as
// revalidate.test.ts / revalidation-evidence.test.ts) — so a Windows run that
// times out generating the default rig carries real subprocess evidence
// instead of nothing.
const { createStageDiagnostics } = await import(
  pathToFileURL(path.join(repoRoot, 'test', 'template', 'lib', 'stage-diagnostics.mjs')).href
);
const failureDiagnostics = createStageDiagnostics({ failureOnly: true });
const testCapture = () => failureDiagnostics.testCapture();
const testCaptureStore = new AsyncLocalStorage<ReturnType<typeof testCapture>>();

aroundEach(async (runTest, context) => {
  const capture = testCapture();
  context.onTestFailed(() => capture.captureFailure());
  await testCaptureStore.run(capture, runTest);
});

type LocalCheck = 'staged-secret-sweep' | 'lint' | 'typecheck' | 'unit-tests';

const BASELINE_CHECKS: readonly LocalCheck[] = [
  'staged-secret-sweep',
  'lint',
  'typecheck',
  'unit-tests',
];

const stagedSweep = /^node scripts\/validate-no-secrets\.mjs --staged \|\| exit 1$/;
const runner = /^node scripts\/run-without-git-location\.mjs pnpm ([^\s]+)$/;

const localChecksIn = (hook: string) => {
  const checks: LocalCheck[] = [];
  const offenders: string[] = [];
  const lines = hook
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('#!'));

  for (const line of lines) {
    if (stagedSweep.test(line)) {
      checks.push('staged-secret-sweep');
      continue;
    }
    for (const command of line.split(/\s+&&\s+/)) {
      const match = command.match(runner);
      if (!match) {
        offenders.push(`unrecognised executed pre-commit command: ${command}`);
        continue;
      }
      switch (match[1]) {
        case 'lint':
          checks.push('lint');
          break;
        case 'typecheck':
          checks.push('typecheck');
          break;
        case 'test:unit':
          checks.push('unit-tests');
          break;
        default:
          offenders.push(`unrecognised executed pre-commit check: pnpm ${match[1]}`);
      }
    }
  }
  for (const check of checks) {
    if (checks.filter((candidate) => candidate === check).length > 1)
      offenders.push(`pre-commit repeats ${check}`);
  }
  return { checks, offenders };
};

const ciJobIn = (workflow: string): string | undefined => {
  const match = workflow.match(/^ {2}ci:\n([\s\S]*?)(?=^ {2}[\w-]+:\n|(?![\s\S]))/m);
  return match?.[0];
};

const runCommandsIn = (job: string): string[] =>
  job.split(/(?=^ {6}- )/m).flatMap((step) => {
    const run = step.match(/^ {6}- run:\s*(\S.*?)\s*$/m)?.[1];
    if (!run || /^ {8}(?:if|continue-on-error):/m.test(step)) return [];
    return [run.replace(/\s+#.*$/, '')];
  });

const ciHasCounterpart = (check: LocalCheck, commands: readonly string[]): boolean => {
  switch (check) {
    case 'staged-secret-sweep':
      return commands.includes('node scripts/validate-no-secrets.mjs');
    case 'lint':
      return commands.includes('pnpm lint');
    case 'typecheck':
      return commands.includes('pnpm typecheck');
    case 'unit-tests':
      return commands.includes('pnpm test:unit --testTimeout=15000');
  }
};

const correspondenceOffenders = (hook: string, workflow: string): string[] => {
  const local = localChecksIn(hook);
  const offenders = [...local.offenders];
  const ci = ciJobIn(workflow);
  if (!ci) return [...offenders, 'workflow has no named ci job'];
  if (/^ {4}if:/m.test(ci)) offenders.push('named ci job is conditional');
  if (/^ {4}needs:/m.test(ci)) offenders.push('named ci job has dependencies');

  const commands = runCommandsIn(ci);
  for (const check of local.checks) {
    if (!ciHasCounterpart(check, commands)) {
      const expectation =
        check === 'staged-secret-sweep'
          ? 'a whole-tree secret sweep'
          : check === 'unit-tests'
            ? 'pnpm test:unit with --testTimeout=15000'
            : `pnpm ${check}`;
      offenders.push(`ci lacks ${expectation} for pre-commit ${check}`);
    }
  }
  return offenders;
};

describe('pre-commit and the checked-in ci job stay in correspondence', () => {
  it('generates a default rig without CI workflows', async () => {
    const capture = testCaptureStore.getStore();
    const fixtureParent = await (capture
      ? capture.run('fixture-stage', () => mkdtemp(path.join(tmpdir(), 'rp638-generated-rig-')))
      : mkdtemp(path.join(tmpdir(), 'rp638-generated-rig-')));
    const projectName = 'default-rig';
    const projectRoot = path.join(fixtureParent, projectName);

    try {
      await (capture
        ? capture.run('node-subprocess', () =>
            exec(process.execPath, [cliPath, projectName], { cwd: fixtureParent }),
          )
        : exec(process.execPath, [cliPath, projectName], { cwd: fixtureParent }));
      const assertNoCiWorkflows = () =>
        expect(readdir(path.join(projectRoot, '.github', 'workflows'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      await (capture ? capture.run('fixture-stage', assertNoCiWorkflows) : assertNoCiWorkflows());
    } finally {
      await (capture
        ? capture.run('fixture-stage', () => removeFixture(fixtureParent))
        : removeFixture(fixtureParent));
    }
  });

  it('covers the current four hook checks in the named, unconditional ci job', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);

    expect(localChecksIn(hook)).toEqual({ checks: BASELINE_CHECKS, offenders: [] });
    expect(correspondenceOffenders(hook, workflow)).toEqual([]);
  });

  it('fails closed when pre-commit gains an executed check without an explicit counterpart', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const addedLocalCheck = `${hook}\nnode scripts/run-without-git-location.mjs pnpm format\n`;

    expect(correspondenceOffenders(addedLocalCheck, workflow)).toEqual([
      'unrecognised executed pre-commit check: pnpm format',
    ]);
  });

  it('reports a pre-commit check whose counterpart is removed from ci', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const withoutLint = workflow.replace('      - run: pnpm lint\n', '');
    expect(withoutLint).not.toBe(workflow);

    expect(correspondenceOffenders(hook, withoutLint)).toEqual([
      'ci lacks pnpm lint for pre-commit lint',
    ]);
  });

  it('does not accept counterparts moved to an optional job instead of the named ci job', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const optionalOnly = workflow.replace(
      '  ci:\n',
      "  optional-ci:\n    if: github.event_name == 'workflow_dispatch'\n",
    );
    expect(optionalOnly).not.toBe(workflow);

    expect(correspondenceOffenders(hook, optionalOnly)).toEqual(['workflow has no named ci job']);
  });

  it('refuses a conditional named ci job', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const conditional = workflow.replace(
      '  ci:\n',
      "  ci:\n    if: github.event_name == 'pull_request'\n",
    );
    expect(conditional).not.toBe(workflow);

    expect(correspondenceOffenders(hook, conditional)).toEqual(['named ci job is conditional']);
  });

  it('refuses a named ci job that depends on another job', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const dependent = workflow.replace('  ci:\n', '  ci:\n    needs: ci-node-24\n');
    expect(dependent).not.toBe(workflow);

    expect(correspondenceOffenders(hook, dependent)).toEqual(['named ci job has dependencies']);
  });

  it('refuses a named ci job with a block-list of dependencies', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const dependent = workflow.replace('  ci:\n', '  ci:\n    needs:\n      - ci-node-24\n');
    expect(dependent).not.toBe(workflow);

    expect(correspondenceOffenders(hook, dependent)).toEqual(['named ci job has dependencies']);
  });

  it('refuses an index-only secret scan in ci', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const stagedCiSweep = workflow.replace(
      '      - run: node scripts/validate-no-secrets.mjs\n',
      '      - run: node scripts/validate-no-secrets.mjs --staged\n',
    );
    expect(stagedCiSweep).not.toBe(workflow);

    expect(correspondenceOffenders(hook, stagedCiSweep)).toEqual([
      'ci lacks a whole-tree secret sweep for pre-commit staged-secret-sweep',
    ]);
  });

  it('keeps the ci unit-test timeout the existing suite requires', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const ci = ciJobIn(workflow);
    expect(ci, 'workflow has the named ci job this mutation targets').toBeDefined();
    const withoutTimeout = workflow.replace(
      ci ?? '',
      (ci ?? '').replace('pnpm test:unit --testTimeout=15000', 'pnpm test:unit'),
    );
    expect(withoutTimeout).not.toBe(workflow);

    expect(correspondenceOffenders(hook, withoutTimeout)).toEqual([
      'ci lacks pnpm test:unit with --testTimeout=15000 for pre-commit unit-tests',
    ]);
  });

  it('refuses a ci unit-test command whose failure is ignored', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const ci = ciJobIn(workflow);
    expect(ci, 'workflow has the named ci job this mutation targets').toBeDefined();
    const ignoredFailure = workflow.replace(
      ci ?? '',
      (ci ?? '').replace(
        'pnpm test:unit --testTimeout=15000',
        'pnpm test:unit --testTimeout=15000 || true',
      ),
    );
    expect(ignoredFailure).not.toBe(workflow);

    expect(correspondenceOffenders(hook, ignoredFailure)).toEqual([
      'ci lacks pnpm test:unit with --testTimeout=15000 for pre-commit unit-tests',
    ]);
  });

  it('refuses a ci unit-test command filtered to avoid the suite', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const ci = ciJobIn(workflow);
    expect(ci, 'workflow has the named ci job this mutation targets').toBeDefined();
    const filtered = workflow.replace(
      ci ?? '',
      (ci ?? '').replace(
        'pnpm test:unit --testTimeout=15000',
        'pnpm test:unit --testTimeout=15000 --testNamePattern=not-a-test',
      ),
    );
    expect(filtered).not.toBe(workflow);

    expect(correspondenceOffenders(hook, filtered)).toEqual([
      'ci lacks pnpm test:unit with --testTimeout=15000 for pre-commit unit-tests',
    ]);
  });

  it('refuses a ci unit-test step conditional on a false expression', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const ci = ciJobIn(workflow);
    expect(ci, 'workflow has the named ci job this mutation targets').toBeDefined();
    const skippedStep = workflow.replace(
      ci ?? '',
      (ci ?? '').replace(
        '      - run: pnpm test:unit --testTimeout=15000',
        '      - run: pnpm test:unit --testTimeout=15000\n        if: ${{ false }}',
      ),
    );
    expect(skippedStep).not.toBe(workflow);

    expect(correspondenceOffenders(hook, skippedStep)).toEqual([
      'ci lacks pnpm test:unit with --testTimeout=15000 for pre-commit unit-tests',
    ]);
  });

  it('refuses a ci unit-test step allowed to continue after an error', async () => {
    const [hook, workflow] = await Promise.all([
      readFile(preCommitPath, 'utf8'),
      readFile(ciPath, 'utf8'),
    ]);
    const ci = ciJobIn(workflow);
    expect(ci, 'workflow has the named ci job this mutation targets').toBeDefined();
    const continuedFailure = workflow.replace(
      ci ?? '',
      (ci ?? '').replace(
        '      - run: pnpm test:unit --testTimeout=15000',
        '      - run: pnpm test:unit --testTimeout=15000\n        continue-on-error: true',
      ),
    );
    expect(continuedFailure).not.toBe(workflow);

    expect(correspondenceOffenders(hook, continuedFailure)).toEqual([
      'ci lacks pnpm test:unit with --testTimeout=15000 for pre-commit unit-tests',
    ]);
  });
});
