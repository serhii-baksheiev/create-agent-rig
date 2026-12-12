import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runWindowsCodexHost, runWindowsWrapper } from '../helpers/codex-windows-wrapper.js';

type Callback = (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void;
type Executor = (
  command: string,
  args: readonly string[],
  options: unknown,
  callback: Callback,
) => { stdin: PassThrough };

const clock = (...values: number[]) => {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
};

const controlled =
  (error: NodeJS.ErrnoException | null, stdout = '', stderr = ''): Executor =>
  (_command, _args, _options, callback) => {
    const stdin = new PassThrough();
    queueMicrotask(() => callback(error, stdout, stderr));
    return { stdin };
  };

const realNode =
  (source: string): Executor =>
  (_command, _args, _options, callback) => {
    const child = execFile(process.execPath, ['-e', source], (error, stdout, stderr) => {
      callback(error as NodeJS.ErrnoException | null, stdout, stderr);
    });
    return { stdin: child.stdin as PassThrough };
  };

const runBoth = (execFile: Executor, clockValues: number[]) =>
  Promise.all([
    runWindowsWrapper('ignored', {}, process.cwd(), {}, undefined, {
      execFile,
      now: clock(...clockValues),
    }),
    runWindowsCodexHost('ignored', {}, process.cwd(), {}, undefined, {
      execFile,
      now: clock(...clockValues),
    }),
  ]);

describe('Windows wrapper child-outcome evidence (RP-653)', () => {
  it('retains safe callback evidence for numeric, missing, nonnumeric, and killed outcomes', async () => {
    const stdout = 'RP653-stdout-é-marker';
    const stderr = 'RP653-stderr-λ-marker';
    const exited = await runBoth(
      realNode(
        `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exit(7);`,
      ),
      [10, 35],
    );
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(stdout.length);
    expect(Buffer.byteLength(stderr)).toBeGreaterThan(stderr.length);
    for (const result of exited) {
      expect(result.code).toBe(7);
      expect(result.stdout).toBe(stdout);
      expect(result.stderr).toBe(stderr);
      expect(result.childOutcome).toEqual({
        status: 'exit',
        exitCode: 7,
        errorCodeKind: 'numeric',
        killed: false,
        signal: null,
        elapsedMs: 25,
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: Buffer.byteLength(stderr),
      });
      expect(JSON.stringify(result.childOutcome)).not.toContain('RP653-');
      expect(JSON.stringify(result.childOutcome).length).toBeLessThan(512);
    }

    const nonnumeric = Object.assign(new Error('RP653-never-publish-this-message'), {
      code: 'ENOENT',
    });
    const missing = new Error('RP653-never-publish-this-message');
    const killed = Object.assign(new Error('RP653-never-publish-this-message'), {
      killed: true,
      signal: 'SIGTERM',
    });
    const unknownSignal = Object.assign(new Error('RP653-never-publish-this-message'), {
      killed: true,
      signal: 'RP653-private-signal',
    });
    const signalOnly = Object.assign(new Error('RP653-never-publish-this-message'), {
      signal: 'SIGTERM',
    });
    for (const [error, expected] of [
      [
        nonnumeric,
        {
          status: 'error',
          exitCode: null,
          errorCodeKind: 'non-numeric',
          killed: false,
          signal: null,
        },
      ],
      [
        missing,
        { status: 'error', exitCode: null, errorCodeKind: 'missing', killed: false, signal: null },
      ],
      [
        killed,
        {
          status: 'killed',
          exitCode: null,
          errorCodeKind: 'missing',
          killed: true,
          signal: 'SIGTERM',
        },
      ],
      [
        unknownSignal,
        { status: 'killed', exitCode: null, errorCodeKind: 'missing', killed: true, signal: null },
      ],
      [
        signalOnly,
        {
          status: 'error',
          exitCode: null,
          errorCodeKind: 'missing',
          killed: false,
          signal: 'SIGTERM',
        },
      ],
    ] as const) {
      const results = await runBoth(controlled(error), [10, 14]);
      for (const result of results) {
        expect(result.code).toBe(error === nonnumeric ? 'ENOENT' : 1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toBe('');
        expect(result.childOutcome).toEqual({
          ...expected,
          elapsedMs: 4,
          stdoutBytes: 0,
          stderrBytes: 0,
        });
        expect(JSON.stringify(result.childOutcome)).not.toContain('RP653-never-publish');
        expect(JSON.stringify(result.childOutcome)).not.toContain('RP653-private-signal');
        expect(JSON.stringify(result.childOutcome).length).toBeLessThan(512);
      }
    }

    for (const result of await runBoth(controlled(null), [10, 14])) {
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
      expect(result.childOutcome).toEqual({
        status: 'success',
        exitCode: 0,
        errorCodeKind: 'none',
        killed: false,
        signal: null,
        elapsedMs: 4,
        stdoutBytes: 0,
        stderrBytes: 0,
      });
    }
  });
});
