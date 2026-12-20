export type RunResult = { code: number; stdout: string; stderr: string; out: string };

type ExecFileError = {
  code?: number | string | null;
  signal?: string | null;
  message?: string;
};

/**
 * A non-zero exit is a normal CLI result. Signals and launch failures are not,
 * so tests must see them instead of treating them as an expected refusal.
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
