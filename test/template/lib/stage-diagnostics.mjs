import { performance } from 'node:perf_hooks';

const ownValue = (error, key) =>
  error && typeof error === 'object'
    ? Object.getOwnPropertyDescriptor(error, key)?.value
    : undefined;
const bytes = (value) =>
  Buffer.isBuffer(value) ? value.length : typeof value === 'string' ? Buffer.byteLength(value) : 0;
const byteCount = (value, fallback) =>
  Number.isSafeInteger(value) && value >= 0 ? value : bytes(fallback);
const metadataOf = (value) => {
  const code = ownValue(value, 'code');
  const status = ownValue(value, 'status');
  const signal = ownValue(value, 'signal');
  return {
    status: Number.isSafeInteger(code) ? code : Number.isSafeInteger(status) ? status : 'none',
    signal: typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(signal) ? signal : 'none',
    stdoutBytes: byteCount(ownValue(value, 'stdoutBytes'), ownValue(value, 'stdout')),
    stderrBytes: byteCount(ownValue(value, 'stderrBytes'), ownValue(value, 'stderr')),
  };
};

const metadataText = (
  { status, signal, stdoutBytes, stderrBytes },
  childPid = null,
  deadlineObserved = null,
  childExit = null,
) =>
  `${childPid === null ? '' : ` childPid=${childPid}`}${deadlineObserved === null ? '' : ` deadlineObserved=${deadlineObserved}`}${childExit === null ? '' : ` childExitStatus=${childExit.status} childExitSignal=${childExit.signal}`} status=${status} signal=${signal} stdoutBytes=${stdoutBytes} stderrBytes=${stderrBytes}`;

const CAPTURE_CATEGORIES = new Set(['git-subprocess', 'node-subprocess', 'fixture-stage']);
const MAX_CAPTURE_RECORDS = 32;

const captureCategory = (label) => {
  if (!CAPTURE_CATEGORIES.has(label)) {
    throw new Error(
      'capture category must be one of git-subprocess, node-subprocess, fixture-stage',
    );
  }
  return label;
};

const elapsed = (now, started) => Math.max(0, Math.round(now() - started));

export const createStageDiagnostics = ({
  now = () => performance.now(),
  emit = console.error,
  failureOnly = false,
} = {}) => {
  const begin = (label) => {
    if (typeof label !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(label)) {
      throw new Error('stage label must be 1-64 lowercase letters, digits or hyphens');
    }
    const started = now();
    emit(`stage=${label} event=START`);
    return (event, error) =>
      emit(
        `stage=${label} event=${event} elapsedMs=${Math.max(0, Math.round(now() - started))}${event === 'FAILED' ? metadataText(metadataOf(error)) : ''}`,
      );
  };
  return {
    runSync(label, operation) {
      const finish = begin(label);
      try {
        const value = operation();
        finish('COMPLETE');
        return value;
      } catch (error) {
        finish('FAILED', error);
        throw error;
      }
    },
    async run(label, operation) {
      const finish = begin(label);
      try {
        const value = await operation();
        finish('COMPLETE');
        return value;
      } catch (error) {
        finish('FAILED', error);
        throw error;
      }
    },
    ...(failureOnly
      ? {
          testCapture() {
            const records = [];
            let nextOrdinal = 0;
            const beginCapture = (label) => {
              captureCategory(label);
              nextOrdinal += 1;
              if (records.length >= MAX_CAPTURE_RECORDS) records.shift();
              const record = {
                label,
                ordinal: nextOrdinal,
                started: now(),
                finished: null,
                metadata: null,
                childPid: null,
                deadlineObserved: null,
                childExit: null,
              };
              records.push(record);
              return record;
            };
            const settle = (record, outcome) => {
              if (!record || record.finished !== null) return;
              record.finished = now();
              record.metadata = metadataOf(outcome);
            };
            const runSync = (label, operation) => {
              const record = beginCapture(label);
              try {
                const value = operation();
                settle(record, value);
                return value;
              } catch (error) {
                settle(record, error);
                throw error;
              }
            };
            const run = async (label, operation) => {
              const record = beginCapture(label);
              const lifecycle = {
                onSpawn(pid) {
                  try {
                    if (Number.isSafeInteger(pid) && pid > 0) {
                      record.childPid = pid;
                      record.deadlineObserved = false;
                    }
                  } catch {
                    // Diagnostics cannot affect the command lifecycle.
                  }
                },
                onDeadline() {
                  record.deadlineObserved = true;
                },
                onExit(code, signal) {
                  record.childExit = metadataOf({ code, signal });
                },
              };
              try {
                const value = await operation(lifecycle);
                settle(record, value);
                return value;
              } catch (error) {
                settle(record, error);
                throw error;
              }
            };
            return {
              runSync,
              run,
              captureFailure() {
                for (const record of records) {
                  const finished = record.finished;
                  const state = finished === null ? 'pending' : 'settled';
                  const duration =
                    finished === null
                      ? elapsed(now, record.started)
                      : Math.max(0, Math.round(finished - record.started));
                  emit(
                    `stage=${record.label} ordinal=${record.ordinal} event=FAILED state=${state} elapsedMs=${duration}${metadataText(record.metadata ?? metadataOf(undefined), record.childPid, record.deadlineObserved, record.childExit)}`,
                  );
                }
              },
            };
          },
        }
      : {}),
  };
};
