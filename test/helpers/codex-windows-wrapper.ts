import { execFile } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

type ChildExecutor = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number },
  callback: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void,
) => {
  stdin: {
    end(input: string): unknown;
    on(event: 'error', listener: () => void): unknown;
  } | null;
};

type ErrorCodeKind = 'none' | 'numeric' | 'non-numeric' | 'missing';
type ChildOutcomeStatus = 'success' | 'exit' | 'error' | 'killed';
const SIGNALS = [
  'SIGABRT',
  'SIGALRM',
  'SIGBREAK',
  'SIGBUS',
  'SIGCHLD',
  'SIGCONT',
  'SIGFPE',
  'SIGHUP',
  'SIGILL',
  'SIGINT',
  'SIGIO',
  'SIGIOT',
  'SIGKILL',
  'SIGPIPE',
  'SIGPOLL',
  'SIGPROF',
  'SIGPWR',
  'SIGQUIT',
  'SIGSEGV',
  'SIGSTOP',
  'SIGSYS',
  'SIGTERM',
  'SIGTRAP',
  'SIGTSTP',
  'SIGTTIN',
  'SIGTTOU',
  'SIGURG',
  'SIGUSR1',
  'SIGUSR2',
  'SIGVTALRM',
  'SIGWINCH',
  'SIGXCPU',
  'SIGXFSZ',
] as const;
type KnownSignal = (typeof SIGNALS)[number];
const KNOWN_SIGNALS = new Set<KnownSignal>(SIGNALS);

const MAX_DIAGNOSTIC_VALUE = 2 ** 31 - 1;

export interface WindowsWrapperDependencies {
  execFile?: ChildExecutor;
  now?: () => number;
}

export interface WindowsWrapperChildOutcome {
  status: ChildOutcomeStatus;
  exitCode: number | null;
  errorCodeKind: ErrorCodeKind;
  killed: boolean;
  signal: KnownSignal | null;
  elapsedMs: number;
  stdoutBytes: number;
  stderrBytes: number;
}

export interface WindowsWrapperResult {
  code: number;
  stderr: string;
  stdout: string;
  childOutcome: WindowsWrapperChildOutcome;
}

function boundedDiagnosticValue(value: number): number {
  if (!Number.isFinite(value)) return MAX_DIAGNOSTIC_VALUE;
  return Math.min(Math.max(0, Math.floor(value)), MAX_DIAGNOSTIC_VALUE);
}

function knownSignal(value: unknown): KnownSignal | null {
  return typeof value === 'string' && KNOWN_SIGNALS.has(value as KnownSignal)
    ? (value as KnownSignal)
    : null;
}

function childOutcome(
  error: NodeJS.ErrnoException | null,
  stdout: string,
  stderr: string,
  startedAt: number,
  now: () => number,
): WindowsWrapperChildOutcome {
  const childError = error as unknown as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  } | null;
  const rawCode = childError?.code;
  const exitCode = typeof rawCode === 'number' && Number.isSafeInteger(rawCode) ? rawCode : null;
  const errorCodeKind: ErrorCodeKind =
    error === null
      ? 'none'
      : exitCode !== null
        ? 'numeric'
        : rawCode === undefined || rawCode === null
          ? 'missing'
          : 'non-numeric';
  const killed = childError?.killed === true;
  const status: ChildOutcomeStatus =
    error === null ? 'success' : killed ? 'killed' : exitCode !== null ? 'exit' : 'error';

  return {
    status,
    exitCode: error === null ? 0 : exitCode,
    errorCodeKind,
    killed,
    signal: knownSignal(childError?.signal),
    elapsedMs: boundedDiagnosticValue(now() - startedAt),
    stdoutBytes: boundedDiagnosticValue(Buffer.byteLength(stdout)),
    stderrBytes: boundedDiagnosticValue(Buffer.byteLength(stderr)),
  };
}

function runWindowsChild(
  command: string,
  args: string[],
  input: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number | undefined,
  dependencies: WindowsWrapperDependencies,
): Promise<WindowsWrapperResult> {
  return new Promise((resolve, reject) => {
    const now = dependencies.now ?? Date.now;
    const startedAt = now();
    // Node's native callback uses ExecException (whose code can be numeric),
    // while the controlled test executor intentionally implements the
    // narrower ErrnoException callback. The cast only bridges that declaration
    // mismatch; the native executor itself is passed through unchanged.
    const child = (dependencies.execFile ?? (execFile as unknown as ChildExecutor))(
      command,
      args,
      { cwd, env, timeout },
      (error, stdout, stderr) =>
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          stdout,
          stderr,
          childOutcome: childOutcome(error, stdout, stderr, startedAt, now),
        }),
    );
    if (!child.stdin) return reject(new Error('no stdin'));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * Drive the inner generated Windows wrapper (`powershell.exe -EncodedCommand`)
 * directly. This preserves tests for child exit-code passthrough (for example
 * a probe's deliberate exit 7); Codex itself starts `commandWindows` through
 * an outer `powershell.exe -NoProfile -Command`, which has a distinct refusal
 * contract covered by `runWindowsCodexHost` below.
 */
export function runWindowsWrapper(
  encodedCommand: string,
  input: Record<string, unknown>,
  cwd: string,
  env: Record<string, string>,
  timeout?: number,
  dependencies: WindowsWrapperDependencies = {},
): Promise<WindowsWrapperResult> {
  // Never let an ambient value from the test host's own environment stand
  // in for the wrapper's own fix — RP-266 round 3's security case relies
  // on this var being genuinely absent unless the generated script itself
  // sets it.
  const merged: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete merged.NoDefaultCurrentDirectoryInExePath;
  return runWindowsChild(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
    input,
    cwd,
    merged,
    timeout,
    dependencies,
  );
}

/**
 * Drive a PreToolUse `commandWindows` string through the outer PowerShell host
 * Codex 0.162.1 actually uses. Unlike the direct helper above, this is the
 * observable harness boundary: refusals must be structured JSON with exit 0,
 * because outer PowerShell maps an inner exit 2 to its non-blocking exit 1.
 */
export function runWindowsCodexHost(
  commandWindows: string,
  input: Record<string, unknown>,
  cwd: string,
  env: Record<string, string>,
  timeout?: number,
  dependencies: WindowsWrapperDependencies = {},
): Promise<WindowsWrapperResult> {
  return runWindowsChild(
    'powershell.exe',
    ['-NoProfile', '-Command', commandWindows],
    input,
    cwd,
    { ...process.env, ...env },
    timeout,
    dependencies,
  );
}

/** The last JSON record on stdout, if it is a Codex PreToolUse deny envelope. */
export function preToolUseDeny(stdout: string):
  | {
      hookSpecificOutput?: {
        hookEventName?: unknown;
        permissionDecision?: unknown;
        permissionDecisionReason?: unknown;
      };
    }
  | undefined {
  for (const line of stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as {
        hookSpecificOutput?: {
          hookEventName?: unknown;
          permissionDecision?: unknown;
          permissionDecisionReason?: unknown;
        };
      };
      if (parsed.hookSpecificOutput?.permissionDecision === 'deny') return parsed;
    } catch {
      // A non-JSON stdout line is not a hook decision; keep looking.
    }
  }
  return undefined;
}

/**
 * The `-EncodedCommand` payload of the generated Windows wrapper for one
 * PreToolUse hook, read from the committed `.codex/hooks.json` under
 * `universal`. `undefined` when no entry names `hookFile`.
 */
export async function encodedWrapperFor(
  universal: string,
  hookFile: string,
): Promise<string | undefined> {
  const config = JSON.parse(
    await readFile(path.join(universal, '.codex', 'hooks.json'), 'utf8'),
  ) as {
    hooks: {
      PreToolUse: Array<{ hooks: Array<{ command: string; commandWindows?: string }> }>;
    };
  };
  return config.hooks.PreToolUse.flatMap((group) => group.hooks)
    .find((hook) => hook.command.includes(hookFile))
    ?.commandWindows?.match(
      /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/,
    )?.[1];
}

/** The complete generated PreToolUse command Windows Codex gives to its host. */
export async function commandWindowsFor(
  universal: string,
  hookFile: string,
): Promise<string | undefined> {
  const config = JSON.parse(
    await readFile(path.join(universal, '.codex', 'hooks.json'), 'utf8'),
  ) as {
    hooks: {
      PreToolUse: Array<{ hooks: Array<{ command: string; commandWindows?: string }> }>;
    };
  };
  return config.hooks.PreToolUse.flatMap((group) => group.hooks).find((hook) =>
    hook.command.includes(hookFile),
  )?.commandWindows;
}
