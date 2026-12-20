import { describe, expect, it } from 'vitest';
import { completeExecFile, runExecFile } from './cli-completion.js';
import { skipUnless } from '../helpers/env.js';

describe('completeExecFile', () => {
  it('preserves a normally completed successful command', () => {
    expect(completeExecFile(null, 'ok\n', '')).toEqual({
      code: 0,
      stdout: 'ok\n',
      stderr: '',
      out: 'ok\n',
    });
  });

  it('preserves a normally completed command rejection for the calling assertion', () => {
    expect(completeExecFile({ code: 1 }, '', 'refusal\n')).toEqual({
      code: 1,
      stdout: '',
      stderr: 'refusal\n',
      out: 'refusal\n',
    });
  });

  it('preserves any numeric exit status from a normally completed command', () => {
    expect(completeExecFile({ code: 7 }, '', 'failure\n')).toEqual({
      code: 7,
      stdout: '',
      stderr: 'failure\n',
      out: 'failure\n',
    });
  });

  it('refuses to turn a signal-terminated child into an expected CLI rejection', () => {
    expect(() => completeExecFile({ code: null, signal: 'SIGKILL' }, '', '')).toThrow(/SIGKILL/);
  });

  it('refuses a signal-terminated child even when the runtime also reports a numeric code', () => {
    expect(() => completeExecFile({ code: 1, signal: 'SIGKILL' }, '', '')).toThrow(/SIGKILL/);
  });

  it('refuses a child completion with no exit status or signal', () => {
    expect(() => completeExecFile({}, '', '')).toThrow(/exit status/i);
  });

  it('refuses to turn a launch failure into an expected CLI rejection', () => {
    expect(() => completeExecFile({ code: 'ENOENT' }, '', '')).toThrow(/ENOENT/);
  });

  it('does not include child output or a raw launch error message in the diagnostic', () => {
    expect(() =>
      completeExecFile(
        { code: 'ENOENT', message: 'sensitive command line' },
        'sensitive stdout',
        'sensitive stderr',
      ),
    ).toThrow(/ENOENT/);
    expect(() =>
      completeExecFile(
        { code: 'ENOENT', message: 'sensitive command line' },
        'sensitive stdout',
        'sensitive stderr',
      ),
    ).not.toThrow(/sensitive/);
  });
});

describe('runExecFile, against real children', () => {
  it('resolves with the exit status of a child that exited non-zero', async () => {
    const result = await runExecFile(process.execPath, ['-e', 'process.exit(3)'], {});
    expect(result.code).toBe(3);
  });

  it('rejects, naming the signal, for a child that was killed', async (ctx) => {
    skipUnless(
      ctx,
      process.platform !== 'win32',
      'POSIX signals only — win32 process.kill exits with a code',
    );
    await expect(
      runExecFile(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"], {}),
    ).rejects.toThrow(/SIGKILL/);
  });

  it('rejects, naming the error code, for a command that cannot be launched', async () => {
    await expect(runExecFile('rig-no-such-command-for-this-test', [], {})).rejects.toThrow(
      /ENOENT/,
    );
  });
});
