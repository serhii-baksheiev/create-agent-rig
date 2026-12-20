import { execFile, type ExecFileOptions } from 'node:child_process';

export type RunResult = { code: number; stdout: string; stderr: string; out: string };

type ExecFileError = {
  code?: number | string | null;
  signal?: string | null;
  message?: string;
};

/**
 * A non-zero exit is a normal CLI result. Signals and launch failures are not,
 * so tests must see them instead of treating them as an expected refusal.
 *
 * Measured portability limit (RP-677, 2026-12-20, macOS 27.2.1 on Apple
 * silicon). On one host, a `node` child started from a Homebrew-installed
 * binary (26.15.0 and 22.24.0 both) to run a script FILE is killed with
 * SIGKILL, with no output, when a single argument is 939 characters or
 * longer; 938 passes. The same binary given its program with `-e` ran a
 * 200,000-character argument, and so did the same 22.24.0 release installed
 * from npm running a script file. What sends the signal is not known, and
 * nothing here claims the limit for any other host.
 *
 * Windows is the opposite blind spot. There a child that is killed is
 * reported as an exit code with no signal, so this helper cannot tell it
 * from a refusal, and the false pass this helper exists to stop can still
 * happen on that platform.
 *
 * What that means for the suites that use this helper:
 * - Fixture data has no reason to travel in argv. `check-run.test.ts` passes
 *   a fixture runner's JSON config through a file once it is long, so those
 *   tests do not depend on the limit.
 * - Arguments whose length IS the behaviour under test stay in argv: the
 *   2048 and 2049 character `--ref` cases and the 2000-character summary in
 *   `evidence-attach.test.ts`, and the 5000-character summary and evidence
 *   in `delegated-decision.test.ts`. On a host with that limit those five
 *   tests fail, naming the signal. That is the intended result: the CLI did
 *   not answer, so the test has nothing to pass on.
 */
export const completeExecFile = (
  error: ExecFileError | null,
  stdout: string,
  stderr: string,
): RunResult => {
  if (error?.signal) {
    throw new Error(`execFile child did not complete normally: ${error.signal}`);
  }

  if (error && typeof error.code !== 'number') {
    const code = typeof error.code === 'string' ? error.code : 'missing exit status';
    throw new Error(`execFile child did not complete normally: ${code}`);
  }

  return {
    code: typeof error?.code === 'number' ? error.code : 0,
    stdout,
    stderr,
    out: stdout + stderr,
  };
};

/**
 * `execFile` with the completion rule above applied: resolves for a child
 * that exited, with whatever status, and rejects for one that did not.
 */
export const runExecFile = (
  file: string,
  args: string[],
  options: ExecFileOptions,
): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      try {
        resolve(completeExecFile(error, String(stdout), String(stderr)));
      } catch (completionError) {
        reject(completionError);
      }
    });
  });
