import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import config from '../../vitest.config.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { run } from '../e2e/run.js';

const load = () =>
  import(
    pathToFileURL(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'stage-diagnostics.mjs'),
    ).href
  );

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const helperUrl = pathToFileURL(
  path.join(repoRoot, 'test', 'template', 'lib', 'stage-diagnostics.mjs'),
).href;
const vitestUrl = import.meta.resolve('vitest');
const vitestCli = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const secret = 'do-not-log';
const projects = (config as { test?: { projects?: unknown[] } }).test?.projects ?? [];
const templateProject = projects.find(
  (project): project is { test: { name: string; testTimeout?: number } } =>
    typeof project === 'object' &&
    project !== null &&
    (project as { test?: { name?: string } }).test?.name === 'template',
);
const templateTimeout = templateProject?.test.testTimeout;

// Vitest 5 defaults `silent` to `'passed-only'`, so console output from a
// passing test never reaches the child's output; `--silent=false` overrides
// that for callers asserting on it.
const runChildVitest = (
  fixture: string,
  cwd: string,
  testNamePattern?: string,
  extraArgs: string[] = [],
) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      process.execPath,
      [
        vitestCli,
        'run',
        '--testTimeout',
        String(templateTimeout),
        ...extraArgs,
        path.basename(fixture),
        ...(testNamePattern ? ['-t', testNamePattern] : []),
      ],
      { cwd, env: { ...process.env, TMPDIR: path.join(cwd, 'tmp') } },
      (error, stdout, stderr) => {
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          output: stdout + stderr,
        });
      },
    );
  });

const captureExistingFailure = async ({
  suiteUrl,
  targetTest,
  expectedStage,
}: {
  suiteUrl: string;
  targetTest: string;
  expectedStage: string;
}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'rp650-real-suite-fixture-'));
  const fixture = path.join(root, 'real-suite-fixture.test.mjs');
  try {
    await mkdir(path.join(root, 'tmp'));
    await writeFile(
      fixture,
      `import { afterEach } from ${JSON.stringify(vitestUrl)};
import ${JSON.stringify(suiteUrl)};

afterEach(() => {
  process.stderr.write('HARNESS_CONTROLLED_AFTER_EACH\\n');
  throw new Error('RP650_CONTROLLED_AFTER_EACH');
});
`,
    );

    const child = await runChildVitest(fixture, root, targetTest);
    expect(child.code, child.output).not.toBe(0);
    expect(child.output).toContain('HARNESS_CONTROLLED_AFTER_EACH');
    expect(child.output).toContain('Error: RP650_CONTROLLED_AFTER_EACH');
    expect(stripVTControlCharacters(child.output)).toMatch(/Tests\s+1 failed \| \d+ skipped/);
    expect(child.output).not.toContain('No test files found');
    expect(child.output).not.toMatch(/Error: (?!RP650_CONTROLLED_AFTER_EACH)/);
    expect(child.output).not.toContain('AssertionError:');
    expect(child.output).toContain(expectedStage);
  } finally {
    await removeFixture(root);
  }
};

/**
 * RP-659: the authentic installed-manager case must be the owner of its own
 * failure-only child-process record.  The child itself succeeds; the outer
 * afterEach failure is deliberately controlled so this test never pretends to
 * reproduce the retained pnpm timeout.
 */
const PACKAGE_MANAGER_VERSION_TEST = 'runs the installed pnpm CLI directly and returns its version';
const EVIDENCE_COUNT_CAP = 32;
const PACKAGE_MANAGER_RECORD =
  /^stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=\d+ childPid=[1-9]\d* deadlineObserved=false childExitStatus=0 childExitSignal=none status=none signal=none stdoutBytes=[1-9]\d* stderrBytes=0$/;

const packageManagerFailureRecords = (output: string) => {
  let candidate: string | undefined;
  let stageMentionCount = 0;
  for (const rawLine of output.split('\n')) {
    const line = stripVTControlCharacters(rawLine);
    let mention = line.indexOf('stage=');
    while (mention !== -1) {
      if (stageMentionCount < EVIDENCE_COUNT_CAP) stageMentionCount += 1;
      if (stageMentionCount === 1) candidate = line.slice(mention).trim();
      mention = line.indexOf('stage=', mention + 'stage='.length);
    }
  }
  return candidate !== undefined &&
    stageMentionCount === 1 &&
    PACKAGE_MANAGER_RECORD.test(candidate)
    ? [candidate]
    : [];
};

const packageManagerFailureEvidence = (
  child: { code: number; output: string },
  records: string[],
) => {
  let otherStageMentions = 0;
  for (const line of child.output.split('\n')) {
    let mention = line.indexOf('stage=');
    while (mention !== -1) {
      if (mention !== 0) {
        otherStageMentions += 1;
      }
      if (otherStageMentions === EVIDENCE_COUNT_CAP) break;
      mention = line.indexOf('stage=', mention + 'stage='.length);
    }
    if (otherStageMentions === EVIDENCE_COUNT_CAP) {
      break;
    }
  }
  return [
    'rp659-evidence',
    `childFailed=${child.code !== 0}`,
    `controlledAfterEach=${child.output.includes('RP659_CONTROLLED_AFTER_EACH')}`,
    `selectedTest=${child.output.includes(PACKAGE_MANAGER_VERSION_TEST) ? 'reported' : 'not-seen'}`,
    `stageLineCount=${Math.min(records.length, EVIDENCE_COUNT_CAP)}`,
    `otherStageMentions=${otherStageMentions}`,
    `timeoutText=${child.output.includes('Test timed out') ? 'seen' : 'not-seen'}`,
  ].join(' ');
};

const assertPackageManagerFailureRecords = (child: { code: number; output: string }) => {
  const rawLineStartRecords = child.output.split('\n').filter((line) => line.startsWith('stage='));
  const records = packageManagerFailureRecords(child.output);
  expect(records, packageManagerFailureEvidence(child, rawLineStartRecords)).toEqual([
    expect.stringMatching(
      /^stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=\d+ childPid=[1-9]\d* deadlineObserved=false childExitStatus=0 childExitSignal=none status=none signal=none stdoutBytes=[1-9]\d* stderrBytes=0$/,
    ),
  ]);
  expect(records.join('\n')).not.toContain('RP659_CONTROLLED_AFTER_EACH');
};

const capturePackageManagerFailure = async ({
  suiteUrl,
  targetTest,
}: {
  suiteUrl: string;
  targetTest: string;
}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'rp659-package-manager-fixture-'));
  const fixture = path.join(root, 'package-manager-fixture.test.mjs');
  try {
    await mkdir(path.join(root, 'tmp'));
    await writeFile(
      fixture,
      `import { afterEach } from ${JSON.stringify(vitestUrl)};
import ${JSON.stringify(suiteUrl)};

afterEach(() => {
  process.stderr.write('RP659_CONTROLLED_AFTER_EACH\\n');
  throw new Error('RP659_CONTROLLED_AFTER_EACH');
});
`,
    );

    const child = await runChildVitest(fixture, root, targetTest);
    expect(child.code, 'expected controlled child to fail').not.toBe(0);
    expect(
      child.output.includes('RP659_CONTROLLED_AFTER_EACH'),
      'expected controlled afterEach marker',
    ).toBe(true);
    expect(
      child.output.includes('Error: RP659_CONTROLLED_AFTER_EACH'),
      'expected controlled afterEach error',
    ).toBe(true);
    expect(
      /Tests\s+1 failed \| \d+ skipped/.test(stripVTControlCharacters(child.output)),
      'expected controlled Vitest summary',
    ).toBe(true);
    expect(
      child.output.includes('No test files found'),
      'unexpected missing-test-files output',
    ).toBe(false);
    expect(
      /Error: (?!RP659_CONTROLLED_AFTER_EACH)/.test(child.output),
      'unexpected child error output',
    ).toBe(false);
    expect(child.output.includes('AssertionError:'), 'unexpected child assertion output').toBe(
      false,
    );

    assertPackageManagerFailureRecords(child);
  } finally {
    await removeFixture(root);
  }
};

const capturePackageManagerSuccess = async ({
  suiteUrl,
  targetTest,
}: {
  suiteUrl: string;
  targetTest: string;
}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'rp659-package-manager-success-'));
  const fixture = path.join(root, 'package-manager-success.test.mjs');
  try {
    await mkdir(path.join(root, 'tmp'));
    await writeFile(fixture, `import ${JSON.stringify(suiteUrl)};\n`);
    const child = await runChildVitest(fixture, root, targetTest);
    expect(child.code, 'expected successful child to exit zero').toBe(0);
    expect(child.output.includes('stage='), 'unexpected successful child stage output').toBe(false);
  } finally {
    await removeFixture(root);
  }
};

describe('stage diagnostics', () => {
  it('captures the settled installed pnpm version run only after its real suite test fails', async () => {
    await capturePackageManagerFailure({
      suiteUrl: pathToFileURL(
        path.join(repoRoot, 'test', 'template', 'package-manager-transport.test.ts'),
      ).href,
      targetTest: 'runs the installed pnpm CLI directly and returns its version',
    });
  });

  it('adds bounded evidence context when the pnpm child record is absent', () => {
    const privateCanary = ['private', 'child', 'output', 'RP659'].join('-');
    const selectedTest = 'runs the installed pnpm CLI directly and returns its version';
    const cases = [
      {
        child: {
          code: 1,
          output: [
            `RP659_CONTROLLED_AFTER_EACH ${privateCanary}`,
            'Error: RP659_CONTROLLED_AFTER_EACH',
            `Tests 1 failed | 28 skipped\n${selectedTest}`,
            `reporter-prefix stage=node-subprocess ${privateCanary}`,
            'Test timed out in 60000ms',
          ].join('\n'),
        },
        context:
          'rp659-evidence childFailed=true controlledAfterEach=true selectedTest=reported stageLineCount=0 otherStageMentions=1 timeoutText=seen',
      },
      {
        child: {
          code: 0,
          output: [
            `runtime ${privateCanary} /private/tmp/${privateCanary}/child-output.log`,
            ...Array.from(
              { length: 40 },
              (_, ordinal) =>
                `reporter-prefix stage=node-subprocess ordinal=${ordinal} ${privateCanary}`,
            ),
          ].join('\n'),
        },
        context:
          'rp659-evidence childFailed=false controlledAfterEach=false selectedTest=not-seen stageLineCount=0 otherStageMentions=32 timeoutText=not-seen',
      },
    ];

    for (const { child, context } of cases) {
      let thrown: unknown;
      try {
        assertPackageManagerFailureRecords(child);
      } catch (error) {
        thrown = error;
      }

      expect(thrown, 'the unchanged exact stage-record assertion must still fail').toBeInstanceOf(
        Error,
      );
      const message = (thrown as Error).message;
      expect(message).toContain(context);
      expect(message.length).toBeLessThanOrEqual(256);
      expect(message).not.toContain(privateCanary);
      expect(message).not.toContain('reporter-prefix');
      expect(message).not.toContain('/private/tmp');
    }
  });

  const packageManagerPresentationFixture = () => {
    const privateCanary = ['private', 'presentation', 'RP659'].join('-');
    const privatePath = `/private/tmp/${privateCanary}/child-output.log`;
    const privatePrefix = `reporter-prefix-${privateCanary}-${privatePath}`;
    const privateSuffix = `reporter-suffix-${privateCanary}`;
    const validRecord =
      'stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=9 childPid=42 deadlineObserved=false childExitStatus=0 childExitSignal=none status=none signal=none stdoutBytes=17 stderrBytes=0';
    const decorate = (candidate: string) =>
      `\u001B[2K\u001B[0G${privatePrefix} ${candidate}\u001B[0m \t`;
    const decorateWithTrailingText = (candidate: string, trailingText: string) =>
      `\u001B[2K\u001B[0G${privatePrefix} ${candidate}${trailingText}\u001B[0m \t`;
    return {
      privateCanary,
      privatePrefix,
      privateSuffix,
      privatePath,
      validRecord,
      decorate,
      decorateWithTrailingText,
    };
  };

  const capturePackageManagerFailureAssertion = (child: { code: number; output: string }) => {
    try {
      assertPackageManagerFailureRecords(child);
    } catch (error) {
      return error;
    }
    return undefined;
  };

  const serializePackageManagerFailure = (error: unknown) => {
    const assertion = error as (Error & { actual?: unknown; expected?: unknown }) | undefined;
    return JSON.stringify({
      message: assertion?.message,
      actual: assertion?.actual,
      expected: assertion?.expected,
    });
  };

  it('accepts one decorated scalar pnpm record from reporter presentation output', () => {
    const { privateCanary, privatePrefix, privateSuffix, privatePath, validRecord, decorate } =
      packageManagerPresentationFixture();
    expect(capturePackageManagerFailureAssertion({ code: 1, output: validRecord })).toBeUndefined();

    const decoratedOutput = decorate(validRecord);
    const decoratedError = capturePackageManagerFailureAssertion({
      code: 1,
      output: decoratedOutput,
    });
    const serialized = serializePackageManagerFailure(decoratedError);
    expect(serialized.includes(privateCanary)).toBe(false);
    expect(serialized.includes(privatePrefix)).toBe(false);
    expect(serialized.includes(privateSuffix)).toBe(false);
    expect(serialized.includes(privatePath)).toBe(false);
    expect(serialized.includes(decoratedOutput)).toBe(false);
    expect(decoratedError).toBeUndefined();
  });

  it('rejects ambiguous presentation without exposing raw scalar candidates', () => {
    const {
      privateCanary,
      privatePrefix,
      privateSuffix,
      privatePath,
      validRecord,
      decorate,
      decorateWithTrailingText,
    } = packageManagerPresentationFixture();
    const malformedRecord = validRecord
      .replace('childPid=42', 'childPid=not-a-number')
      .replace('deadlineObserved=false', 'deadlineObserved=unknown')
      .replace('stdoutBytes=17', 'stdoutBytes=not-a-byte-count');
    const privateMalformedRecord = validRecord.replace(
      'stderrBytes=0',
      `stderrBytes=${privateCanary}-${privatePath}`,
    );
    const partialMalformedRecord = validRecord.replace('stderrBytes=0', 'stderrBytes=0oops');
    const rejectedOutputs = [
      `${privatePrefix} no scalar record ${privateSuffix}\n${privatePath}`,
      decorate(`${validRecord} ${validRecord}`),
      `${decorate(validRecord)}\n${decorate(validRecord)}`,
      `${decorate(validRecord)}\n${decorate(malformedRecord)}`,
      decorateWithTrailingText(validRecord, ` ${privateSuffix} ${privatePath}`),
      decorateWithTrailingText(validRecord, ' extra=field'),
      decorateWithTrailingText(validRecord, ' trailing-malformed-token'),
      privateMalformedRecord,
      decorate(privateMalformedRecord),
      decorate(malformedRecord),
      decorate(partialMalformedRecord),
    ];

    const results = rejectedOutputs.map((output) => {
      const error = capturePackageManagerFailureAssertion({ code: 1, output });
      const serialized = serializePackageManagerFailure(error);
      return {
        rejected: error instanceof Error,
        exposesRawCandidate:
          serialized.includes(privateCanary) ||
          serialized.includes(privatePrefix) ||
          serialized.includes(privateSuffix) ||
          serialized.includes(privatePath) ||
          serialized.includes(output),
      };
    });

    expect(results.map(({ rejected }) => rejected)).toEqual(rejectedOutputs.map(() => true));
    expect(results.map(({ exposesRawCandidate }) => exposesRawCandidate)).toEqual(
      rejectedOutputs.map(() => false),
    );
  });

  it('counts rejected plain stage mentions without exposing their contents', () => {
    const { privateCanary, privatePath, validRecord } = packageManagerPresentationFixture();
    const privateMalformedRecord = validRecord.replace(
      'stderrBytes=0',
      `stderrBytes=${privateCanary}-${privatePath}`,
    );
    const cases = [
      {
        output: privateMalformedRecord,
        expectedEvidence:
          'rp659-evidence childFailed=true controlledAfterEach=false selectedTest=not-seen stageLineCount=1 otherStageMentions=0 timeoutText=not-seen',
        privateMarkers: [privateCanary, privatePath, privateMalformedRecord],
      },
      {
        output: `${validRecord}\n${validRecord}`,
        expectedEvidence:
          'rp659-evidence childFailed=true controlledAfterEach=false selectedTest=not-seen stageLineCount=2 otherStageMentions=0 timeoutText=not-seen',
        privateMarkers: [validRecord],
      },
    ];

    const results = cases.map(({ output, expectedEvidence, privateMarkers }) => {
      const error = capturePackageManagerFailureAssertion({ code: 1, output });
      const serialized = serializePackageManagerFailure(error);
      return {
        rejectsCardinality: error instanceof Error,
        reportsRawMentionCount: error instanceof Error && error.message.includes(expectedEvidence),
        exposesRawCandidate: privateMarkers.some((marker) => serialized.includes(marker)),
      };
    });

    expect(results.map(({ rejectsCardinality }) => rejectsCardinality)).toEqual(
      cases.map(() => true),
    );
    expect(results.map(({ reportsRawMentionCount }) => reportsRawMentionCount)).toEqual(
      cases.map(() => true),
    );
    expect(results.map(({ exposesRawCandidate }) => exposesRawCandidate)).toEqual(
      cases.map(() => false),
    );
  });

  it('gives isolated child Vitest the configured template default timeout', async () => {
    const parentProjects = (config as { test?: { projects?: unknown[] } }).test?.projects ?? [];
    const parentTemplateProject = parentProjects.find(
      (project): project is { test: { name: string; testTimeout?: number } } =>
        typeof project === 'object' &&
        project !== null &&
        (project as { test?: { name?: string } }).test?.name === 'template',
    );
    const configuredParentTimeout = parentTemplateProject?.test.testTimeout;
    expect(configuredParentTimeout).toBeTypeOf('number');

    const root = await mkdtemp(path.join(tmpdir(), 'rp660-child-timeout-'));
    const fixture = path.join(root, 'child-timeout.test.mjs');
    try {
      await mkdir(path.join(root, 'tmp'));
      await writeFile(
        fixture,
        `import { expect, test } from ${JSON.stringify(vitestUrl)};

test('RP660 observes the configured parent default', (context) => {
  process.stdout.write(\`RP660_CHILD_EFFECTIVE_TIMEOUT=\${context.task.timeout}\\n\`);
  expect(context.task.timeout).toBe(${JSON.stringify(configuredParentTimeout)});
});
`,
      );

      const child = await runChildVitest(fixture, root);
      expect(child.code, child.output).toBe(0);
      expect(child.output).toContain(`RP660_CHILD_EFFECTIVE_TIMEOUT=${configuredParentTimeout}`);
    } finally {
      await removeFixture(root);
    }
  });

  it('keeps controlled fixture failure output private', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp659-private-failure-fixture-'));
    const fixture = path.join(root, 'controlled-failure.test.mjs');
    const marker = path.join(root, 'executed-marker');
    const privateCanary = ['private', 'failure', 'output', 'RP659'].join('-');
    const privatePath = `/private/tmp/${privateCanary}/child-output.log`;
    try {
      await writeFile(
        fixture,
        `import { writeFileSync } from 'node:fs';
import { test } from ${JSON.stringify(vitestUrl)};

test('emits unexpected child failure output', () => {
  writeFileSync(${JSON.stringify(marker)}, 'executed');
  process.stdout.write(${JSON.stringify(`${privateCanary} ${privatePath}\n`)});
  throw new Error('RP659_UNEXPECTED_CHILD_FAILURE');
});
`,
      );

      let thrown: unknown;
      try {
        await capturePackageManagerFailure({
          suiteUrl: pathToFileURL(fixture).href,
          targetTest: 'emits unexpected child failure output',
        });
      } catch (error) {
        thrown = error;
      }

      expect(await readFile(marker, 'utf8')).toBe('executed');
      expect(thrown instanceof Error).toBe(true);
      expect((thrown as Error).name).toBe('AssertionError');
      const serialized = serializePackageManagerFailure(thrown);
      expect(serialized.includes(privateCanary)).toBe(false);
      expect(serialized.includes(privatePath)).toBe(false);
    } finally {
      await removeFixture(root);
    }
  });

  it('keeps controlled fixture success output private', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp659-private-success-fixture-'));
    const fixture = path.join(root, 'controlled-success.test.mjs');
    const marker = path.join(root, 'executed-marker');
    const privateCanary = ['private', 'success', 'output', 'RP659'].join('-');
    const privatePath = `/private/tmp/${privateCanary}/child-output.log`;
    try {
      await writeFile(
        fixture,
        `import { writeFileSync } from 'node:fs';
import { test } from ${JSON.stringify(vitestUrl)};

test('emits unexpected successful child output', () => {
  writeFileSync(${JSON.stringify(marker)}, 'executed');
  process.stdout.write(${JSON.stringify(`${privateCanary} ${privatePath}\nstage=unexpected\n`)});
});
`,
      );

      let thrown: unknown;
      try {
        await capturePackageManagerSuccess({
          suiteUrl: pathToFileURL(fixture).href,
          targetTest: 'emits unexpected successful child output',
        });
      } catch (error) {
        thrown = error;
      }

      expect(await readFile(marker, 'utf8')).toBe('executed');
      expect(thrown instanceof Error).toBe(true);
      expect((thrown as Error).name).toBe('AssertionError');
      const serialized = serializePackageManagerFailure(thrown);
      expect(serialized.includes(privateCanary)).toBe(false);
      expect(serialized.includes(privatePath)).toBe(false);
    } finally {
      await removeFixture(root);
    }
  });

  it('counts every unselected stage occurrence and labels timeout text', () => {
    const { validRecord } = packageManagerPresentationFixture();
    const cases = [
      {
        output: 'reporter stage=first stage=second',
        expectedEvidence:
          'rp659-evidence childFailed=true controlledAfterEach=false selectedTest=not-seen stageLineCount=0 otherStageMentions=2 timeoutText=not-seen',
      },
      {
        output: `${validRecord} stage=second\nTest timed out in child text`,
        expectedEvidence:
          'rp659-evidence childFailed=true controlledAfterEach=false selectedTest=not-seen stageLineCount=1 otherStageMentions=1 timeoutText=seen',
      },
      {
        output: `reporter ${Array.from({ length: 40 }, (_, ordinal) => `stage=${ordinal}`).join(' ')}`,
        expectedEvidence:
          'rp659-evidence childFailed=true controlledAfterEach=false selectedTest=not-seen stageLineCount=0 otherStageMentions=32 timeoutText=not-seen',
      },
    ];

    const results = cases.map(({ output, expectedEvidence }) => {
      const error = capturePackageManagerFailureAssertion({ code: 1, output });
      return {
        rejectsCardinality: error instanceof Error,
        reportsEvidence: error instanceof Error && error.message.includes(expectedEvidence),
      };
    });

    expect(results.map(({ rejectsCardinality }) => rejectsCardinality)).toEqual(
      cases.map(() => true),
    );
    expect(results.map(({ reportsEvidence }) => reportsEvidence)).toEqual(cases.map(() => true));
  });

  it('keeps a successful installed pnpm version run silent', async () => {
    await capturePackageManagerSuccess({
      suiteUrl: pathToFileURL(
        path.join(repoRoot, 'test', 'template', 'package-manager-transport.test.ts'),
      ).href,
      targetTest: 'runs the installed pnpm CLI directly and returns its version',
    });
  });

  it('keeps exact controlled child summaries after ANSI normalization', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp650-child-summary-'));
    const fixture = path.join(root, 'controlled-child-summary.test.mjs');
    try {
      await mkdir(path.join(root, 'tmp'));
      await writeFile(
        fixture,
        `import { test } from ${JSON.stringify(vitestUrl)};

const ansi = String.fromCharCode(27);

test('RP650 controlled child failure', () => {
  process.stdout.write('RP650_PLAIN_SUMMARY Tests 1 failed | 1 skipped\\n');
  process.stdout.write(\`RP650_ANSI_SUMMARY Tests \${ansi}[31m1 failed\${ansi}[0m \${ansi}[36m|\${ansi}[0m 1 skipped\\n\`);
  throw new Error('RP650_CHILD_SUMMARY_INTENTIONAL');
});

test.skip('RP650 controlled child skip', () => {});
`,
      );

      const child = await runChildVitest(fixture, root);
      expect(child.code, child.output).not.toBe(0);
      expect(child.output).toContain('Error: RP650_CHILD_SUMMARY_INTENTIONAL');
      expect(child.output).toContain('RP650_PLAIN_SUMMARY Tests 1 failed | 1 skipped');
      expect(child.output).toContain(
        'RP650_ANSI_SUMMARY Tests ' +
          String.fromCharCode(27) +
          '[31m1 failed' +
          String.fromCharCode(27) +
          '[0m ' +
          String.fromCharCode(27) +
          '[36m|' +
          String.fromCharCode(27) +
          '[0m 1 skipped',
      );
      expect(child.output).not.toContain('No test files found');
      expect(child.output).not.toMatch(/Error: (?!RP650_CHILD_SUMMARY_INTENTIONAL)/);
      expect(child.output).not.toContain('AssertionError:');
      const actualSummary = child.output
        .split('\n')
        .find((line) => line.includes('Tests') && !line.includes('RP650_'));
      expect(stripVTControlCharacters(actualSummary ?? '')).toMatch(
        /Tests\s+1 failed \| 1 skipped/,
      );

      for (const marker of ['RP650_PLAIN_SUMMARY', 'RP650_ANSI_SUMMARY']) {
        const summary = child.output.split('\n').find((line) => line.startsWith(marker));
        expect(stripVTControlCharacters(summary ?? '')).toMatch(
          /Tests\s+1 failed \| 1 skipped\r?$/,
        );
      }
      expect(child.output).toContain(String.fromCharCode(27));
    } finally {
      await removeFixture(root);
    }
  });

  it('captures pending and settled stages after Vitest cleanup without exposing test identity', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      failureOnly: true,
      emit: (line: string) => lines.push(line),
    });

    expect(typeof diagnostics.testCapture).toBe('function');
    const direct = diagnostics.testCapture();
    expect(() => direct.runSync('unknown-category', () => 'should not run')).toThrow(
      /capture category/i,
    );
    expect(lines).toEqual([]);

    const root = await mkdtemp(path.join(tmpdir(), 'rp650-stage-diagnostics-'));
    const fixture = path.join(root, 'stage-capture.test.mjs');
    try {
      await writeFile(
        fixture,
        `import { execFile } from 'node:child_process';
import { afterEach, onTestFailed, test } from ${JSON.stringify(vitestUrl)};
import { createStageDiagnostics } from ${JSON.stringify(helperUrl)};

let clock = 0;
const secret = ${JSON.stringify(secret)};
const diagnostics = createStageDiagnostics({
  now: () => clock,
  emit: (line) => process.stderr.write(\`${'${line}'}\\n\`),
  failureOnly: true,
});
afterEach(() => process.stderr.write('AFTER_EACH\\n'));

const failedChild = () =>
  new Promise((resolve) => {
    execFile(process.execPath, ['-e', ${JSON.stringify(
      `process.stdout.write(${JSON.stringify(secret.repeat(3))}); process.stderr.write(${JSON.stringify(secret.repeat(5))}); process.exit(7);`,
    )}], (error, stdout, stderr) => {
      clock = 20;
      resolve({ code: error?.code ?? 0, signal: error?.signal ?? null, stdout, stderr });
    });
  });

test('controlled stage failure', async () => {
  let settleOld;
  const old = diagnostics.testCapture();
  void old.run('node-subprocess', () => new Promise((resolve) => { settleOld = resolve; }));
  const newer = diagnostics.testCapture();
  try {
    await newer.run('fixture-stage', async () => {
      clock = 10;
      const child = Object.assign(new Error(secret), {
        status: 7,
        signal: 'SIGTERM',
        stdout: Buffer.from(secret.repeat(256)),
        stderr: Buffer.from(secret.repeat(512)),
      });
      Object.defineProperty(child, 'unsafeGetter', { get: () => { throw new Error(secret); } });
      throw child;
    });
  } catch {}
  settleOld();
  await Promise.resolve();
  const resolved = diagnostics.testCapture();
  await resolved.run('node-subprocess', failedChild);
  const pending = diagnostics.testCapture();
  void pending.run('fixture-stage', () => new Promise(() => {}));
  const bounded = diagnostics.testCapture();
  for (let index = 0; index < 32; index += 1) bounded.runSync('fixture-stage', () => {});
  void bounded.run('fixture-stage', () => new Promise(() => {}));
  clock = 100;
  onTestFailed(() => {
    old.captureFailure();
    newer.captureFailure();
    resolved.captureFailure();
    pending.captureFailure();
    bounded.captureFailure();
  });
  throw new Error('intentional controlled failure');
});

test('successful capture stays silent', async () => {
  const successful = diagnostics.testCapture();
  await successful.run('fixture-stage', async () => {});
});
`,
      );

      const child = await runChildVitest(fixture, root);
      expect(child.code, child.output).not.toBe(0);
      const output = child.output.split('\n');
      const old = output.find((line) =>
        /stage=node-subprocess ordinal=1 .*state=settled elapsedMs=10 /.test(line),
      );
      const settled = output.find((line) =>
        /stage=fixture-stage ordinal=1 .*state=settled elapsedMs=10 /.test(line),
      );
      const resolved = output.find((line) =>
        /stage=node-subprocess ordinal=1 .*state=settled elapsedMs=10 status=7 /.test(line),
      );
      const pending = output.find((line) =>
        /stage=fixture-stage ordinal=1 .*state=pending elapsedMs=80 /.test(line),
      );
      const requireRecord = (record: string | undefined, description: string) => {
        if (record === undefined)
          throw new Error(`missing ${description}; child output:\n${child.output}`);
        return record;
      };
      expect(requireRecord(old, 'settled older subprocess record')).toMatch(
        /^stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=10 status=none signal=none stdoutBytes=0 stderrBytes=0$/,
      );
      expect(requireRecord(settled, 'settled fixture record')).toMatch(
        /^stage=fixture-stage ordinal=1 event=FAILED state=settled elapsedMs=10 status=7 signal=SIGTERM stdoutBytes=2560 stderrBytes=5120$/,
      );
      expect(requireRecord(resolved, 'resolved nonzero child record')).toMatch(
        /^stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=10 status=7 signal=none stdoutBytes=30 stderrBytes=50$/,
      );
      expect(requireRecord(pending, 'pending subprocess record')).toMatch(
        /^stage=fixture-stage ordinal=1 event=FAILED state=pending elapsedMs=80 status=none signal=none stdoutBytes=0 stderrBytes=0$/,
      );
      const cleanup = output.indexOf('AFTER_EACH');
      const stageLines = output.filter((line) => line.startsWith('stage='));
      expect(cleanup).toBeGreaterThanOrEqual(0);
      expect(output.slice(0, cleanup + 1).some((line) => line.startsWith('stage='))).toBe(false);
      expect(cleanup).toBeLessThan(
        output.indexOf(requireRecord(old, 'settled older subprocess record')),
      );
      const bounded = stageLines.slice(4);
      expect(bounded).toHaveLength(32);
      expect(bounded.map((line) => Number(/ordinal=(\d+)/.exec(line)?.[1]))).toEqual(
        Array.from({ length: 32 }, (_value, index) => index + 2),
      );
      expect(bounded.at(-1)).toMatch(
        /stage=fixture-stage ordinal=33 event=FAILED state=pending elapsedMs=80 /,
      );
      expect(stageLines.every((line) => / event=FAILED /.test(line) && line.length <= 256)).toBe(
        true,
      );
      expect(child.output).not.toContain(secret);

      const [revalidate, evidence] = await Promise.all([
        readFile(path.join(repoRoot, 'test', 'template', 'revalidate.test.ts'), 'utf8'),
        readFile(path.join(repoRoot, 'test', 'template', 'revalidation-evidence.test.ts'), 'utf8'),
      ]);
      for (const source of [revalidate, evidence]) {
        expect(source).toContain('stage-diagnostics.mjs');
        expect(source).toMatch(/failureOnly:\s*true/);
        expect(source).toMatch(/testCapture\(\)/);
        expect(source).toMatch(/onTestFailed\(/);
        expect(source).toMatch(/testCapture\?\.run\('fixture-stage'/);
        expect(source).toContain('signal: error?.signal ?? null');
      }
    } finally {
      await removeFixture(root);
    }
  });

  it.each([
    [
      'revalidate suite',
      pathToFileURL(path.join(repoRoot, 'test', 'template', 'revalidate.test.ts')).href,
    ],
    [
      'revalidation evidence suite',
      pathToFileURL(path.join(repoRoot, 'test', 'template', 'revalidation-evidence.test.ts')).href,
    ],
  ])(
    'keeps a failed fixture owner in the %s when its real subprocess starts after the next test begins',
    async (_suite, suiteUrl) => {
      const root = await mkdtemp(path.join(tmpdir(), 'rp650-real-suite-owner-'));
      const fixture = path.join(root, 'real-suite-owner.test.mjs');
      try {
        await mkdir(path.join(root, 'tmp'));
        await writeFile(
          fixture,
          `import { test } from ${JSON.stringify(vitestUrl)};
import { fixtureStage, run } from ${JSON.stringify(suiteUrl)};

let releaseOwner;
let lateFixture;

test('RP650 actual owner starts fixture', () => {
  lateFixture = fixtureStage(async () => {
    await new Promise((resolve) => { releaseOwner = resolve; });
    return run(process.execPath, ['-e', 'process.stdout.write("abc"); process.stderr.write("def"); process.exit(9)'], process.cwd(), process.env);
  });
  process.stderr.write('HARNESS_OWNER_FAILURE\\n');
  throw new Error('RP650_OWNER_INTENTIONAL');
});

test('RP650 actual successor releases owner fixture', async () => {
  process.stderr.write('HARNESS_SUCCESSOR_STARTED\\n');
  releaseOwner();
  await lateFixture;
  process.stderr.write('HARNESS_SUCCESSOR_FAILURE\\n');
  throw new Error('RP650_SUCCESSOR_INTENTIONAL');
});
`,
        );

        const child = await runChildVitest(fixture, root, '^RP650 actual ');
        expect(child.code, child.output).not.toBe(0);
        expect(child.output).toContain('HARNESS_OWNER_FAILURE');
        expect(child.output).toContain('HARNESS_SUCCESSOR_STARTED');
        expect(child.output).toContain('HARNESS_SUCCESSOR_FAILURE');
        expect(child.output).toContain('RP650_OWNER_INTENTIONAL');
        expect(child.output).toContain('RP650_SUCCESSOR_INTENTIONAL');
        expect(child.output).not.toContain('No test files found');
        expect(child.output).toContain('stage=fixture-stage');
        expect(stripVTControlCharacters(child.output)).toMatch(/Tests\s+2 failed \| \d+ skipped/);
        expect(child.output).not.toMatch(
          /Error: (?!RP650_OWNER_INTENTIONAL|RP650_SUCCESSOR_INTENTIONAL)/,
        );

        const successor = child.output.indexOf('HARNESS_SUCCESSOR_STARTED');
        if (successor < 0)
          throw new Error(`missing successor marker; child output:\n${child.output}`);
        const successorStageLines = child.output
          .slice(successor)
          .split('\n')
          .filter((line) => line.startsWith('stage='));
        expect(
          successorStageLines.some((line) =>
            /^stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=\d+ status=9 signal=none stdoutBytes=3 stderrBytes=3$/.test(
              line,
            ),
          ),
        ).toBe(false);
      } finally {
        await removeFixture(root);
      }
    },
  );

  it('records a failed actual gitFixture operation', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(path.join(repoRoot, 'test', 'template', 'revalidate.test.ts')).href,
      targetTest: 'resolves origin/master, and moves it when main moves',
      expectedStage: 'stage=fixture-stage',
    });
  });

  it('records a failed actual closeProject operation', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(path.join(repoRoot, 'test', 'template', 'revalidate.test.ts')).href,
      targetTest: 'needs no remote target ref at close and ignores --base there',
      expectedStage: 'stage=fixture-stage',
    });
  });

  it('records a failed actual gitClone operation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp650-real-git-clone-'));
    const fixture = path.join(root, 'real-git-clone.test.mjs');
    const suiteUrl = pathToFileURL(
      path.join(repoRoot, 'test', 'template', 'revalidation-evidence.test.ts'),
    ).href;
    try {
      await mkdir(path.join(root, 'tmp'));
      await writeFile(
        fixture,
        `import { test } from ${JSON.stringify(vitestUrl)};
import { gitClone } from ${JSON.stringify(suiteUrl)};

test('RP650 actual direct gitClone', async () => {
  await gitClone();
  process.stderr.write('HARNESS_GIT_CLONE_BODY_PASSED\\n');
  throw new Error('RP650_GIT_CLONE_INTENTIONAL');
});
`,
      );
      const child = await runChildVitest(fixture, root, '^RP650 actual direct gitClone$');
      expect(child.code, child.output).not.toBe(0);
      expect(child.output).toContain('HARNESS_GIT_CLONE_BODY_PASSED');
      expect(child.output).toContain('Error: RP650_GIT_CLONE_INTENTIONAL');
      expect(stripVTControlCharacters(child.output)).toMatch(/Tests\s+1 failed \| \d+ skipped/);
      expect(child.output).not.toContain('No test files found');
      expect(child.output).not.toMatch(/Error: (?!RP650_GIT_CLONE_INTENTIONAL)/);
      expect(child.output).not.toContain('AssertionError:');
      expect(child.output).toContain('stage=fixture-stage');
    } finally {
      await removeFixture(root);
    }
  });

  it('records a failed actual report local Git operation', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(
        path.join(repoRoot, 'test', 'template', 'revalidation-evidence.test.ts'),
      ).href,
      targetTest: "reads the main checkout's runs by default, even from a linked worktree",
      expectedStage: 'stage=git-subprocess',
    });
  });

  // RP-657: this fixture-CLI caller failed on Windows Node 24 with no child
  // evidence — the own-PR case first timed out, then a fork case gave
  // pr=read but no match/unverifiable. This pins that the real
  // `duplicate-work.mjs` invocation records a bounded failure-only
  // node-subprocess stage, the same way the git callers above already do.
  it('records a failed actual duplicate-work CLI invocation', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(path.join(repoRoot, 'test', 'template', 'duplicate-work.test.ts'))
        .href,
      targetTest: "the checkout's own open PR",
      expectedStage: 'stage=node-subprocess',
    });
  });

  // RP-657: this fixture-CLI caller timed out at 15000ms on Windows Node 24
  // with no child evidence. Pins that the real default-rig generation CLI
  // invocation records a bounded failure-only node-subprocess stage.
  it('records a failed actual default-rig generation CLI invocation', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(
        path.join(repoRoot, 'test', 'template', 'precommit-ci-correspondence.test.ts'),
      ).href,
      targetTest: 'generates a default rig without CI workflows',
      expectedStage: 'stage=node-subprocess',
    });
  });

  // RP-665: this caller timed out at 15000ms on Windows Node 22 with no
  // child/phase evidence at all. Pins that the real `revalidate.mjs`
  // owner-directed detection-id CLI invocation records a bounded
  // failure-only node-subprocess stage, the same way the cases above do.
  it('records a failed actual owner-directed detection-id CLI invocation', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(
        path.join(repoRoot, 'test', 'template', 'owner-directed-revalidation.test.ts'),
      ).href,
      targetTest: 'gives two different branch states two different detection ids',
      expectedStage: 'stage=node-subprocess',
    });
  });

  // RP-665: the historical Windows job 151700122142 timed out in this exact
  // test, "refuses a GitHub claim when native duplicate-work advances the
  // selected issue timestamp" (queue-claim-verified.test.ts), with no stage
  // evidence at all. Pins that the real caller's five ordered phases —
  // bootstrapProject, nativeSelectionFor, installGhFake, the synchronous
  // in-process `claim(...)` run as a stage, and the postcondition
  // assertions — are recorded in order as fixture-stage stages, the same way
  // the git/node-subprocess cases above are already bounded.
  it('records a failed actual GitHub claim native duplicate-work timestamp race', async () => {
    await captureExistingFailure({
      suiteUrl: pathToFileURL(
        path.join(repoRoot, 'test', 'template', 'queue-claim-verified.test.ts'),
      ).href,
      targetTest:
        'refuses a GitHub claim when native duplicate-work advances the selected issue timestamp',
      expectedStage: 'stage=fixture-stage ordinal=5 event=FAILED state=settled',
    });
  });

  it('refuses an unsafe or unbounded stage label before emitting it', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      now: () => 100,
      emit: (line: string) => lines.push(line),
    });
    const unsafe = `fixture-setup\nsecret=${'x'.repeat(128)}`;

    expect(() => diagnostics.runSync(unsafe, () => 'should not run')).toThrow(/stage label/i);
    expect(lines).toEqual([]);
  });

  it.each([
    ['LF', 'fixture-setup\n'],
    ['CR', 'fixture-setup\r'],
    ['CRLF', 'fixture-setup\r\n'],
  ])('refuses a stage label with a terminal %s before emitting it', async (_ending, label) => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      now: () => 100,
      emit: (line: string) => lines.push(line),
    });

    expect(() => diagnostics.runSync(label, () => 'should not run')).toThrow(/stage label/i);
    expect(lines).toEqual([]);
  });

  it('returns a synchronous stage result after recording its bounded start and completion', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    let elapsedMs = 100;
    const diagnostics = createStageDiagnostics({
      now: () => elapsedMs,
      emit: (line: string) => lines.push(line),
    });

    const value = diagnostics.runSync('fixture-setup', () => {
      elapsedMs = 135;
      return { checkout: 'ready' };
    });

    expect(value).toEqual({ checkout: 'ready' });
    expect(lines).toEqual([
      'stage=fixture-setup event=START',
      'stage=fixture-setup event=COMPLETE elapsedMs=35',
    ]);
  });

  it('distinguishes fixture setup, every CLI execution, child cleanup, and teardown', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    let elapsedMs = 150;
    const diagnostics = createStageDiagnostics({
      now: () => elapsedMs,
      emit: (line: string) => lines.push(line),
    });

    for (const stage of [
      'fixture-setup',
      'gate-round-cli',
      'gate-round-cli',
      'child-cleanup',
      'teardown',
    ]) {
      diagnostics.runSync(stage, () => {
        elapsedMs += 5;
      });
    }

    expect(lines).toEqual([
      'stage=fixture-setup event=START',
      'stage=fixture-setup event=COMPLETE elapsedMs=5',
      'stage=gate-round-cli event=START',
      'stage=gate-round-cli event=COMPLETE elapsedMs=5',
      'stage=gate-round-cli event=START',
      'stage=gate-round-cli event=COMPLETE elapsedMs=5',
      'stage=child-cleanup event=START',
      'stage=child-cleanup event=COMPLETE elapsedMs=5',
      'stage=teardown event=START',
      'stage=teardown event=COMPLETE elapsedMs=5',
    ]);
  });

  it('records a stalled asynchronous stage before it settles', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    let elapsedMs = 200;
    const diagnostics = createStageDiagnostics({
      now: () => elapsedMs,
      emit: (line: string) => lines.push(line),
    });
    const operation = deferred<string>();

    const running = diagnostics.run('gate-round-cli', () => operation.promise);
    expect(lines).toEqual(['stage=gate-round-cli event=START']);

    elapsedMs = 260;
    operation.resolve('round recorded');

    await expect(running).resolves.toBe('round recorded');
    expect(lines).toEqual([
      'stage=gate-round-cli event=START',
      'stage=gate-round-cli event=COMPLETE elapsedMs=60',
    ]);
  });

  it('reports a failed synchronous child stage with bounded safe child metadata', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    let elapsedMs = 300;
    const diagnostics = createStageDiagnostics({
      now: () => elapsedMs,
      emit: (line: string) => lines.push(line),
    });
    const secret = ['to', 'ken', '=', 'do-not-log'].join('');
    const childFailure = Object.assign(new Error(`child failed: ${secret}`), {
      status: 1,
      signal: 'SIGTERM',
      stdout: Buffer.from(secret.repeat(256)),
      stderr: Buffer.from(secret.repeat(512)),
    });

    let thrown: unknown;
    try {
      diagnostics.runSync('fixture-setup', () => {
        elapsedMs = 345;
        throw childFailure;
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(childFailure);

    expect(lines).toEqual([
      'stage=fixture-setup event=START',
      'stage=fixture-setup event=FAILED elapsedMs=45 status=1 signal=SIGTERM stdoutBytes=4096 stderrBytes=8192',
    ]);
    expect(lines.join('\n')).not.toContain(secret);
  });

  it.each([
    ['LF', 'SIGTERM\n'],
    ['CR', 'SIGTERM\r'],
    ['CRLF', 'SIGTERM\r\n'],
  ])(
    'reports a child signal with a terminal %s as none while preserving its failure',
    async (_ending, signal) => {
      const { createStageDiagnostics } = await load();
      const lines: string[] = [];
      let elapsedMs = 350;
      const diagnostics = createStageDiagnostics({
        now: () => elapsedMs,
        emit: (line: string) => lines.push(line),
      });
      const childFailure = Object.assign(new Error('child failed'), { status: 1, signal });

      let thrown: unknown;
      try {
        diagnostics.runSync('child-cleanup', () => {
          elapsedMs = 355;
          throw childFailure;
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBe(childFailure);
      expect(lines).toEqual([
        'stage=child-cleanup event=START',
        'stage=child-cleanup event=FAILED elapsedMs=5 status=1 signal=none stdoutBytes=0 stderrBytes=0',
      ]);
    },
  );

  it('reports a failed asynchronous child stage with its status while preserving the rejection', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    let elapsedMs = 400;
    const diagnostics = createStageDiagnostics({
      now: () => elapsedMs,
      emit: (line: string) => lines.push(line),
    });
    const secret = ['pass', 'word', '=', 'do-not-log'].join('');
    const childFailure = Object.assign(new Error(`child failed: ${secret}`), {
      status: 9,
      signal: null,
      stdout: Buffer.from(secret.repeat(384)),
      stderr: Buffer.from(secret.repeat(640)),
    });

    const running = diagnostics.run('gate-round-cli', async () => {
      elapsedMs = 470;
      throw childFailure;
    });

    await expect(running).rejects.toBe(childFailure);
    expect(lines).toEqual([
      'stage=gate-round-cli event=START',
      'stage=gate-round-cli event=FAILED elapsedMs=70 status=9 signal=none stdoutBytes=7296 stderrBytes=12160',
    ]);
    expect(lines.join('\n')).not.toContain(secret);
  });

  it('redacts terminal signals and does not invoke resolved metadata accessors in failure-only capture', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      now: () => 100,
      emit: (line: string) => lines.push(line),
      failureOnly: true,
    });

    for (const ending of [
      String.fromCharCode(10),
      String.fromCharCode(13),
      String.fromCharCode(13, 10),
    ]) {
      const capture = diagnostics.testCapture();
      await capture.run('node-subprocess', async () => ({
        code: 7,
        signal: `SIGTERM${ending}`,
        stdout: 'safe',
        stderr: 'data',
      }));
      capture.captureFailure();
    }

    const accessors = {};
    for (const key of ['code', 'status', 'signal', 'stdout', 'stderr']) {
      Object.defineProperty(accessors, key, {
        get: () => {
          throw new Error(`getter ${key} must stay unread`);
        },
      });
    }
    const getterCapture = diagnostics.testCapture();
    await getterCapture.run('node-subprocess', async () => accessors);
    getterCapture.captureFailure();

    expect(lines).toEqual([
      'stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=0 status=7 signal=none stdoutBytes=4 stderrBytes=4',
      'stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=0 status=7 signal=none stdoutBytes=4 stderrBytes=4',
      'stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=0 status=7 signal=none stdoutBytes=4 stderrBytes=4',
      'stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=0 status=none signal=none stdoutBytes=0 stderrBytes=0',
    ]);
    expect(
      lines.every((line) => !line.includes('\n') && !line.includes('\r') && line.length <= 256),
    ).toBe(true);
  });

  it('keeps safe rejected-run byte counts without retaining its streams', async () => {
    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      now: () => 100,
      emit: (line: string) => lines.push(line),
      failureOnly: true,
    });
    const capture = diagnostics.testCapture();
    const marker = 'RP659_CAPTURE_BYTES_PRIVATE';

    await expect(
      capture.run('node-subprocess', () =>
        run(
          process.execPath,
          [
            '-e',
            `process.stdout.write(${JSON.stringify(marker)}); process.stderr.write(${JSON.stringify(marker)}); process.exit(17);`,
          ],
          { cwd: process.cwd() },
        ),
      ),
    ).rejects.toMatchObject({ code: 17, stdoutBytes: marker.length, stderrBytes: marker.length });

    capture.captureFailure();
    expect(lines).toEqual([
      `stage=node-subprocess ordinal=1 event=FAILED state=settled elapsedMs=0 status=17 signal=none stdoutBytes=${marker.length} stderrBytes=${marker.length}`,
    ]);
    expect(lines.join('\n')).not.toContain(marker);
  });

  it('records an actual spawned child before a captured subprocess settles', async () => {
    // Private one-way handoff: `run` calls onSpawn only from the ChildProcess
    // `spawn` event. The capture retains a validated pid, never the child.
    type SubprocessLifecycle = {
      onSpawn?: (child: unknown) => void;
      onDeadline?: () => void;
    };

    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      failureOnly: true,
      emit: (line: string) => lines.push(line),
    });
    const capture = diagnostics.testCapture();
    const root = await mkdtemp(path.join(tmpdir(), 'rp659-spawn-observation-'));
    const readyFile = path.join(root, 'ready.pid');
    const releaseFile = path.join(root, 'release');
    let running: Promise<unknown> | undefined;

    try {
      const script = [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
        'const wait = setInterval(() => {',
        `  if (fs.existsSync(${JSON.stringify(releaseFile)})) {`,
        '    clearInterval(wait);',
        '    process.exit(0);',
        '  }',
        '}, 10);',
      ].join('\n');
      let settled = false;
      const started = capture.run('node-subprocess', (lifecycle: SubprocessLifecycle | undefined) =>
        run(process.execPath, ['-e', script], { cwd: root, lifecycle }),
      );
      running = started;
      void started.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      const deadline = Date.now() + 2_000;
      let pid: number | undefined;
      while (Date.now() < deadline && pid === undefined) {
        try {
          const candidate = Number((await readFile(readyFile, 'utf8')).trim());
          if (Number.isSafeInteger(candidate) && candidate > 0) pid = candidate;
        } catch {
          // The controlled child has not written its handshake yet.
        }
        if (pid === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(pid, 'controlled child did not report its actual pid').toBeDefined();
      expect(settled).toBe(false);

      capture.captureFailure();
      expect(lines).toEqual([
        expect.stringMatching(
          new RegExp(
            `^stage=node-subprocess ordinal=1 event=FAILED state=pending elapsedMs=\\d+ childPid=${pid} deadlineObserved=false status=none signal=none stdoutBytes=0 stderrBytes=0$`,
          ),
        ),
      ]);
    } finally {
      await writeFile(releaseFile, 'release');
      await running?.catch(() => undefined);
      await removeFixture(root);
    }
  });

  it('records the existing deadline callback while its spawned child is still pending', async () => {
    type SubprocessLifecycle = {
      onSpawn?: (child: unknown) => void;
      onDeadline?: () => void;
    };

    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      failureOnly: true,
      emit: (line: string) => lines.push(line),
    });
    const capture = diagnostics.testCapture();
    const root = await mkdtemp(path.join(tmpdir(), 'rp659-deadline-observation-'));
    const readyFile = path.join(root, 'ready.pid');
    let running: Promise<unknown> | undefined;
    let fakeTimers = false;

    try {
      const script = [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
        'setInterval(() => {}, 1_000);',
      ].join('\n');
      let settled = false;
      let pendingAtDeadline = false;
      vi.useFakeTimers();
      fakeTimers = true;
      const started = capture.run(
        'node-subprocess',
        (captureLifecycle: SubprocessLifecycle | undefined) =>
          run(process.execPath, ['-e', script], {
            cwd: root,
            timeout: 500,
            lifecycle: {
              ...captureLifecycle,
              onDeadline: () => {
                // The capture sees the real timeout callback before killTree can
                // settle the promise; this wrapper does not affect that callback.
                captureLifecycle?.onDeadline?.();
                pendingAtDeadline = !settled;
                capture.captureFailure();
              },
            },
          }),
      );
      running = started;
      void started.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      let pid: number | undefined;
      for (let attempts = 0; attempts < 200 && pid === undefined; attempts += 1) {
        try {
          const candidate = Number((await readFile(readyFile, 'utf8')).trim());
          if (Number.isSafeInteger(candidate) && candidate > 0) pid = candidate;
        } catch {
          // The controlled child has not written its handshake yet.
        }
        if (pid === undefined) await sleep(10);
      }
      expect(pid, 'controlled child did not report its actual pid').toBeDefined();

      // The real production callback is armed already, but is advanced only
      // after a genuine child spawn handshake, never inferred from elapsed time.
      await vi.advanceTimersByTimeAsync(500);
      await expect(running).rejects.toBeInstanceOf(Error);
      expect(pendingAtDeadline).toBe(true);
      expect(lines).toEqual([
        expect.stringMatching(
          new RegExp(
            `^stage=node-subprocess ordinal=1 event=FAILED state=pending elapsedMs=\\d+ childPid=${pid} deadlineObserved=true status=none signal=none stdoutBytes=0 stderrBytes=0$`,
          ),
        ),
      ]);
    } finally {
      if (fakeTimers) await vi.runAllTimersAsync();
      await running?.catch(() => undefined);
      if (fakeTimers) vi.useRealTimers();
      await removeFixture(root);
    }
  });

  it('keeps command outcomes intact when lifecycle observers throw', async () => {
    type SubprocessLifecycle = {
      onSpawn?: (child: unknown) => void;
      onDeadline?: () => void;
    };

    const root = await mkdtemp(path.join(tmpdir(), 'rp659-observer-isolation-'));
    const readyFile = path.join(root, 'ready.pid');
    let deadlineRun: Promise<unknown> | undefined;
    let fakeTimers = false;

    try {
      let spawnObserverRan = false;
      const successful = await run(
        process.execPath,
        ['-e', 'process.stdout.write("observer-ok")'],
        {
          cwd: root,
          lifecycle: {
            onSpawn: () => {
              spawnObserverRan = true;
              throw new Error('spawn observer failure');
            },
          } satisfies SubprocessLifecycle,
        },
      );
      expect(spawnObserverRan).toBe(true);
      expect(successful).toEqual({ stdout: 'observer-ok', stderr: '' });

      const script = [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
        'setInterval(() => {}, 1_000);',
      ].join('\n');
      let deadlineObserverRan = false;
      vi.useFakeTimers();
      fakeTimers = true;
      deadlineRun = run(process.execPath, ['-e', script], {
        cwd: root,
        timeout: 500,
        lifecycle: {
          onDeadline: () => {
            deadlineObserverRan = true;
            throw new Error('deadline observer failure');
          },
        } satisfies SubprocessLifecycle,
      });
      // Attach the rejection handler synchronously, at creation, so the
      // promise is never briefly unhandled between advanceTimersByTimeAsync
      // (which settles it) and this test observing the result.
      const deadlineOutcome = deadlineRun.catch((error: unknown) => error);

      let pid: number | undefined;
      for (let attempts = 0; attempts < 200 && pid === undefined; attempts += 1) {
        try {
          const candidate = Number((await readFile(readyFile, 'utf8')).trim());
          if (Number.isSafeInteger(candidate) && candidate > 0) pid = candidate;
        } catch {
          // The controlled child has not written its handshake yet.
        }
        if (pid === undefined) await sleep(10);
      }
      expect(pid, 'controlled child did not report its actual pid').toBeDefined();

      await vi.advanceTimersByTimeAsync(500);
      const failure = await deadlineOutcome;
      expect(deadlineObserverRan).toBe(true);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/timed out/i);
      expect(() => process.kill(pid!, 0)).toThrow();
    } finally {
      if (fakeTimers) await vi.runAllTimersAsync();
      await deadlineRun?.catch(() => undefined);
      if (fakeTimers) vi.useRealTimers();
      await removeFixture(root);
    }
  });

  it('passes only scalar lifecycle metadata to observers', async () => {
    const canary = ['RP659', 'private', 'argv'].join('-');
    let spawnArgs: unknown[] = [];
    let exitArgs: unknown[] = [];

    const result = await run(
      process.execPath,
      ['-e', `process.stdout.write(${JSON.stringify(canary)})`],
      {
        // Private lifecycle observers receive scalar metadata only, never the
        // ChildProcess object or its raw command arguments.
        lifecycle: {
          onSpawn: (...args: unknown[]) => {
            spawnArgs = args;
          },
          onExit: (...args: unknown[]) => {
            exitArgs = args;
          },
        },
      },
    );

    expect(result).toEqual({ stdout: canary, stderr: '' });
    expect(spawnArgs).toHaveLength(1);
    const pid = spawnArgs[0];
    expect(typeof pid).toBe('number');
    expect(Number.isSafeInteger(pid) && typeof pid === 'number' && pid > 0).toBe(true);
    expect(spawnArgs).not.toContain(canary);
    expect(exitArgs).toEqual([0, null]);
    expect(exitArgs).not.toContain(canary);
  });

  it('records a direct-child exit synchronously before wrapper settlement', async () => {
    type SubprocessLifecycle = {
      onSpawn?: (child: unknown) => void;
      onDeadline?: () => void;
      onExit?: (code: unknown, signal: unknown) => void;
    };

    const { createStageDiagnostics } = await load();
    const lines: string[] = [];
    const diagnostics = createStageDiagnostics({
      failureOnly: true,
      emit: (line: string) => lines.push(line),
    });
    const capture = diagnostics.testCapture();
    const root = await mkdtemp(path.join(tmpdir(), 'rp659-exit-observation-'));
    const exitFile = path.join(root, 'direct-exited');
    const grandchildPidFile = path.join(root, 'grandchild.pid');
    const releaseFile = path.join(root, 'release');
    let running: Promise<unknown> | undefined;
    let grandchildPid: number | undefined;

    try {
      const grandchildScript = [
        "const fs = require('node:fs');",
        'const wait = setInterval(() => {',
        `  if (fs.existsSync(${JSON.stringify(releaseFile)})) {`,
        '    clearInterval(wait);',
        '    process.exit(0);',
        '  }',
        '}, 10);',
      ].join('\n');
      const directChildScript = [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'inherit' });`,
        "grandchild.once('spawn', () => {",
        `  fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid));`,
        '  process.exit(0);',
        '});',
        `process.on('exit', () => fs.writeFileSync(${JSON.stringify(exitFile)}, 'exited'));`,
      ].join('\n');
      let settled = false;
      let exitObserverRan = false;
      let exitObserverFailure: unknown;
      const callbackRegistered = deferred<void>();
      const started = capture.run(
        'node-subprocess',
        (captureLifecycle: SubprocessLifecycle | undefined) => {
          const lifecycle = {
            ...captureLifecycle,
            onExit: (code: unknown, signal: unknown) => {
              try {
                expect(settled).toBe(false);
                captureLifecycle?.onExit?.(code, signal);
                capture.captureFailure();
                exitObserverRan = true;
              } catch (error) {
                exitObserverFailure = error;
              }
              callbackRegistered.resolve();
            },
          };
          return run(process.execPath, ['-e', directChildScript], { cwd: root, lifecycle });
        },
      );
      running = started;
      void started.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      let directExited = false;
      for (
        let attempts = 0;
        attempts < 200 && (!directExited || grandchildPid === undefined);
        attempts += 1
      ) {
        try {
          const candidate = Number((await readFile(grandchildPidFile, 'utf8')).trim());
          if (Number.isSafeInteger(candidate) && candidate > 0) grandchildPid = candidate;
        } catch {
          // The owned descendant has not written its pid yet.
        }
        try {
          directExited = (await readFile(exitFile, 'utf8')) === 'exited';
        } catch {
          // The direct child has not reached its actual exit handler yet.
        }
        if (!directExited || grandchildPid === undefined) await sleep(10);
      }
      expect(grandchildPid, 'owned descendant did not report its pid').toBeDefined();
      expect(directExited, 'direct child did not reach its exit handler').toBe(true);
      await callbackRegistered.promise;
      if (exitObserverFailure !== undefined) throw exitObserverFailure;
      // The actual direct-child exit boundary synchronously forwards the
      // scalar exit observation and captures this still-pending wrapper. The
      // controlled descendant is retained; this assertion is independent of
      // how long its inherited pipe remains open.
      expect(lines).toEqual([
        expect.stringMatching(
          new RegExp(
            `^stage=node-subprocess ordinal=1 event=FAILED state=pending elapsedMs=\\d+ childPid=\\d+ deadlineObserved=false childExitStatus=0 childExitSignal=none status=none signal=none stdoutBytes=0 stderrBytes=0$`,
          ),
        ),
      ]);
      expect(exitObserverRan).toBe(true);
    } finally {
      if (grandchildPid !== undefined) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // The owned descendant already exited after its release or direct kill.
        }
      }
      await writeFile(releaseFile, 'release');
      await running?.catch(() => undefined);
      await removeFixture(root);
    }
  });

  it('names setup and both same-account claim-child stages as failure-only evidence, bracketed by an assertion stage (RP-651)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp651-'));
    const fixture = path.join(root, 'same-account-claim.test.mjs');
    const suiteUrl = pathToFileURL(
      path.join(repoRoot, 'test', 'template', 'queue-claim-verified.test.ts'),
    ).href;
    const targetTest = 'the documented same-account limit';
    try {
      await mkdir(path.join(root, 'tmp'));
      await writeFile(
        fixture,
        `import { afterEach } from ${JSON.stringify(vitestUrl)};
import ${JSON.stringify(suiteUrl)};

afterEach(() => {
  process.stderr.write('RP651_CONTROLLED_AFTER_EACH\\n');
  throw new Error('RP651_CONTROLLED_AFTER_EACH');
});
`,
      );

      const child = await runChildVitest(fixture, root, targetTest, ['--silent=false']);
      expect(child.code, child.output).not.toBe(0);
      expect(child.output).toContain('RP651_CONTROLLED_AFTER_EACH');
      expect(child.output).toContain('Error: RP651_CONTROLLED_AFTER_EACH');
      expect(stripVTControlCharacters(child.output)).toMatch(/Tests\s+1 failed \| \d+ skipped/);
      expect(child.output).not.toContain('No test files found');
      expect(child.output).not.toMatch(/Error: (?!RP651_CONTROLLED_AFTER_EACH)/);
      expect(child.output).not.toContain('AssertionError:');

      // Every "stage=" mention must be a well-formed, bounded record — a
      // loose filter that only kept matching lines would let a raw-path or
      // malformed line through silently.
      const stageMentions = child.output
        .split('\n')
        .map((line) => stripVTControlCharacters(line))
        .filter((line) => line.includes('stage='));
      const stageRecord =
        /^stage=(fixture-stage|git-subprocess|node-subprocess) ordinal=\d+ event=FAILED state=settled elapsedMs=\d+(?: childPid=\d+ deadlineObserved=(?:true|false))?(?: childExitStatus=\S+ childExitSignal=\S+)? status=\S+ signal=\S+ stdoutBytes=\d+ stderrBytes=\d+$/;
      for (const line of stageMentions) {
        expect(line, `malformed or unbounded stage record:\n${line}`).toMatch(stageRecord);
        expect(line).not.toContain(root);
        expect(line).not.toContain(tmpdir());
      }

      const ordinalOf = (line: string) => Number(/ordinal=(\d+)/.exec(line)?.[1]);
      const fixtureStageLines = stageMentions.filter((line) =>
        line.startsWith('stage=fixture-stage'),
      );
      const claimChildLines = stageMentions.filter((line) =>
        line.startsWith('stage=node-subprocess'),
      );
      const claimChildOrdinals = new Set(claimChildLines.map(ordinalOf));
      const fixtureOrdinals = fixtureStageLines.map(ordinalOf);

      expect(
        fixtureOrdinals.length,
        `expected a setup fixture-stage record and a later assertion fixture-stage record; child output:\n${child.output}`,
      ).toBeGreaterThanOrEqual(2);
      expect(
        claimChildOrdinals.size,
        `missing distinct node-subprocess records for both concurrent same-account claim children; child output:\n${child.output}`,
      ).toBeGreaterThanOrEqual(2);
      // Setup runs first and the post-race assertion stage runs last, with
      // both claim-child records strictly in between.
      expect(Math.min(...fixtureOrdinals)).toBeLessThan(Math.min(...claimChildOrdinals));
      expect(Math.max(...fixtureOrdinals)).toBeGreaterThan(Math.max(...claimChildOrdinals));
      // Each child's claim result is written to its own stdout.
      for (const line of claimChildLines) {
        expect(line).toMatch(/stdoutBytes=[1-9]\d*/);
      }
    } finally {
      await removeFixture(root);
    }
  });

  it('stays silent for the same-account claim test when it does not fail (RP-651)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp651-ok-'));
    const fixture = path.join(root, 'same-account-claim-ok.test.mjs');
    const suiteUrl = pathToFileURL(
      path.join(repoRoot, 'test', 'template', 'queue-claim-verified.test.ts'),
    ).href;
    const targetTest = 'the documented same-account limit';
    try {
      await mkdir(path.join(root, 'tmp'));
      await writeFile(fixture, `import ${JSON.stringify(suiteUrl)};\n`);

      const child = await runChildVitest(fixture, root, targetTest, ['--silent=false']);
      expect(child.code, child.output).toBe(0);
      expect(child.output).not.toContain('stage=');
    } finally {
      await removeFixture(root);
    }
  });
});
