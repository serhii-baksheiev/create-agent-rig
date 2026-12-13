import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getSystemErrorMap, inspect } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_DEBUG_LOGS,
  OUTPUT_TAIL,
  commandFailureReport,
  npmDebugLogs,
  packageManagerInvocation,
  redactUrlCredentials,
  run,
} from '../e2e/run.js';
import { skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-70: the `npx` install paths threw Node's bare `Command failed: <cmd>`, so a
 * CI failure carried no reason at all — the child's output, the one thing that
 * says whether the install step finished, was discarded.
 *
 * 🔴 **These live in the `template` project, not beside the helper in `e2e`, on
 * purpose.** `ci.yml` runs `pnpm test:unit`, which is the `unit` and
 * `template` projects; `e2e.yml`'s `pull_request` filter is `packages/cli/**` and
 * `templates/**`. A test of this helper placed under `test/e2e/` is therefore
 * run by NO pre-merge job when the only changed paths are `test/e2e/**` — which
 * is exactly the shape of the change that introduced it. These assertions are
 * pure (no spawning, no network), so they belong where a check reaches them.
 */
/**
 * 🔴 Both readers TRUNCATE before they mask, and `redactUrlCredentials` anchors
 * on the `//user:` prefix — so when the cut lands inside a URL's userinfo the
 * surviving password suffix has lost the prefix the regex needs, and is emitted
 * verbatim into a CI log. These fixtures walk the cut across a realistic npm
 * fetch line, so the assertions below state the property (no cut position
 * leaks) rather than pinning one lucky offset.
 *
 * The credential is assembled at runtime from neutral fragments rather than
 * written out — a fixture that needs a credential SHAPE builds it, so this
 * repository's own sweep does not report its test data as a leak
 * (`.claude/rules/autonomy.md`, "Never"). The fragments are long and
 * distinctive on purpose: "no leak" is only a real assertion if a surviving
 * piece of the password could not appear in the text by chance.
 */
const CUT_USER = 'ciuser';
const CUT_PASSWORD = ['p4ss', 'w0rd', 'BOUNDARY', 'X7QZV9'].join('');
const cutFetchLine = (n: number) =>
  `${n} http fetch GET 200 https://${CUT_USER}:${CUT_PASSWORD}@registry.example/create-agent-rig 45ms (cache miss)`;

/** The line the cut falls inside, and the two positions of interest within it. */
const STRADDLING = cutFetchLine(366);
const URL_AT = STRADDLING.indexOf('https://');
const PASSWORD_AT = STRADDLING.indexOf(CUT_PASSWORD);

/**
 * Text whose last `OUTPUT_TAIL` characters begin exactly `offset` characters
 * into the straddling line: the reader keeps `STRADDLING.slice(offset)`, then a
 * whole credentialed line (which must still come out masked), then filler.
 */
const straddled = (offset: number): string => {
  const whole = `${cutFetchLine(367)}\n`;
  // The line break after the straddling line is not decoration: npm writes
  // newline-terminated lines, and without it the fragment the cut leaves and
  // the following whole line would be ONE line, which no log ever contains.
  // The `- 1` keeps the cut landing exactly `offset` into the straddling line.
  const pad = OUTPUT_TAIL + offset - STRADDLING.length - whole.length - 1;
  return 'n'.repeat(OUTPUT_TAIL) + STRADDLING + '\n' + whole + 'z'.repeat(pad);
};

/**
 * The same cut, in a file that holds NO line break anywhere — so the kept
 * window is one unterminated fragment: the `//user:` the mask anchors on is
 * outside it, and there is no later whole line to fall back to. Nothing in this
 * window can be masked, which is the case `straddled` cannot reach.
 */
const unbroken = (offset: number): string => {
  const pad = OUTPUT_TAIL + offset - STRADDLING.length;
  return 'n'.repeat(OUTPUT_TAIL) + STRADDLING + 'z'.repeat(pad);
};

/** Every cut position from the start of the URL to just past the password. */
const CUTS = Array.from(
  { length: PASSWORD_AT - URL_AT + CUT_PASSWORD.length + 4 },
  (_, index) => URL_AT + index,
);

/**
 * Text leaks when a distinctive tail of the password survives it, or when any
 * `@registry.example` is reached without `***` in front of it — the second
 * catches a cut that left only two or three password characters behind.
 */
const PASSWORD_TAILS = Array.from({ length: CUT_PASSWORD.length - 3 }, (_, index) =>
  CUT_PASSWORD.slice(index),
);
const leaksCredential = (text: string): boolean =>
  PASSWORD_TAILS.some((fragment) => text.includes(fragment)) ||
  text
    .split('@registry.example')
    .slice(0, -1)
    .some((before) => !before.endsWith('***'));

describe('commandFailureReport', () => {
  const failure = (over: Record<string, unknown> = {}) =>
    Object.assign(new Error('Command failed: npx --yes create-agent-rig'), {
      code: 1,
      stderr: 'npm error code ETARGET\nnpm error notarget No matching version',
      stdout: '',
      ...over,
    });

  it('says the command did not complete, so it is not read as a bad generated project', () => {
    expect(commandFailureReport('npx --yes create-agent-rig app', failure())).toMatch(
      /did not complete/i,
    );
  });

  it('names the command that failed', () => {
    expect(commandFailureReport('npx --yes create-agent-rig app', failure())).toContain(
      'npx --yes create-agent-rig app',
    );
  });

  it("carries the child's exit code", () => {
    expect(commandFailureReport('npx x', failure({ code: 254 }))).toMatch(/exit code 254/i);
  });

  // A spawn failure carries an errno where an exited child carries a number;
  // calling `ENOENT` an exit code misreports what happened.
  it('says a command did not START when the failure is an errno, not an exit status', () => {
    const report = commandFailureReport('npx x', failure({ code: 'ENOENT' }));
    expect(report).toMatch(/did not start: ENOENT/);
    expect(report).not.toMatch(/exit code ENOENT/);
  });

  it("carries the child's stderr verbatim — the reason the next failure is self-diagnosing", () => {
    const report = commandFailureReport('npx x', failure());
    expect(report).toContain('npm error code ETARGET');
    expect(report).toContain('npm error notarget No matching version');
  });

  it("carries the child's stdout when there is one", () => {
    expect(commandFailureReport('npx x', failure({ stdout: 'wrote git-app/' }))).toContain(
      'wrote git-app/',
    );
  });

  it('reports a signal when the child was killed rather than exiting', () => {
    expect(commandFailureReport('npx x', failure({ code: undefined, signal: 'SIGKILL' }))).toMatch(
      /SIGKILL/,
    );
  });

  it('keeps the TAIL of a long stream and says how much it dropped — never megabytes of log', () => {
    const noise = 'x'.repeat(OUTPUT_TAIL * 3);
    const report = commandFailureReport('npx x', failure({ stderr: `${noise}\nTHE REAL REASON` }));
    expect(report).toContain('THE REAL REASON');
    expect(report).toMatch(/truncated/i);
    expect(report.length).toBeLessThan(OUTPUT_TAIL * 2 + 2000);
  });

  // 🔴 `tail()` runs BEFORE `redactUrlCredentials`, so the first line of a
  // truncated section is whatever the cut left behind — and a password suffix
  // no longer carries the `//user:` prefix the mask anchors on.
  it('masks a credential the stderr truncation cut through, wherever the cut lands', () => {
    // The sweep would also pass on a report that carried nothing, so first pin
    // that a cut section is still a section: masked line, truncation notice.
    const sample = commandFailureReport('npx x', failure({ stderr: straddled(PASSWORD_AT + 4) }));
    expect(sample).toContain(`${CUT_USER}:***@`);
    expect(sample).toMatch(/truncated/i);

    const leaked = CUTS.filter((offset) =>
      leaksCredential(commandFailureReport('npx x', failure({ stderr: straddled(offset) }))),
    );
    expect(leaked).toEqual([]);
  });

  it('masks a credential the stdout truncation cut through, wherever the cut lands', () => {
    const cut = (offset: number) => failure({ stderr: '', stdout: straddled(offset) });
    const sample = commandFailureReport('npx x', cut(PASSWORD_AT + 4));
    expect(sample).toContain(`${CUT_USER}:***@`);
    expect(sample).toMatch(/truncated/i);

    const leaked = CUTS.filter((offset) =>
      leaksCredential(commandFailureReport('npx x', cut(offset))),
    );
    expect(leaked).toEqual([]);
  });

  it('says so plainly when the child produced no output at all', () => {
    expect(commandFailureReport('npx x', failure({ stderr: '', stdout: '' }))).toMatch(
      /no output/i,
    );
  });

  it('survives a rejection that is not an execFile error, rather than throwing itself', () => {
    expect(() => commandFailureReport('npx x', 'not an error object')).not.toThrow();
    expect(commandFailureReport('npx x', undefined)).toMatch(/did not complete/i);
  });
});

// Measured on npm 11.3.0: a registry configured as https://user:password@host is
// written UNREDACTED into the debug log on `silly packumentCache` and
// `http fetch GET` lines. This report is printed into a CI log.
describe('redactUrlCredentials', () => {
  // Assembled at runtime rather than written out, for the same reason the
  // `run` fixtures below are: a tracked `user:password@host` literal is
  // reported as a leak by this repository's own sweep and by the registry
  // scanner, and these tests need the credential SHAPE, never a value —
  // `.claude/rules/autonomy.md`, "Never".
  const secret = ['p4ss', 'w0rd', 'SECRET'].join('');
  const credentialed = (suffix: string) => `https://ciuser:${secret}@registry.example${suffix}`;

  it('masks a password embedded in a URL, and keeps the user', () => {
    expect(redactUrlCredentials(credentialed('/pkg'))).toBe(
      'https://ciuser:***@registry.example/pkg',
    );
  });

  it('masks it wherever it appears — stderr, the command line, and the logs', () => {
    const report = commandFailureReport(
      `npx --registry=${credentialed('')} x`,
      { code: 1, stderr: `http fetch GET ${credentialed('/npm')}` },
      `[a.log]\nsilly packumentCache ${credentialed('/pkg')}`,
    );
    expect(report).not.toContain(secret);
    expect(report.match(/ciuser:\*\*\*@/g)).toHaveLength(3);
  });

  it('leaves an ordinary URL alone', () => {
    const plain = 'https://registry.npmjs.org/create-agent-rig';
    expect(redactUrlCredentials(plain)).toBe(plain);
  });

  // The report masks the logs itself rather than trusting whoever assembled
  // them, so the substitution runs twice on the normal path and must be safe.
  it('is idempotent, because the report masks what npmDebugLogs already masked', () => {
    const once = redactUrlCredentials(credentialed('/pkg'));
    expect(redactUrlCredentials(once)).toBe(once);
  });
});

describe('npmDebugLogs', () => {
  let cache: string;
  const writeLog = (name: string, body: string) => writeFile(path.join(cache, '_logs', name), body);

  beforeEach(async () => {
    cache = await mkdtemp(path.join(tmpdir(), 'rp70-cache-'));
    await mkdir(path.join(cache, '_logs'), { recursive: true });
  });

  afterEach(async () => {
    await removeFixture(cache);
  });

  // `npx` leaves two logs, and the outer `npm exec` one is written LAST while
  // carrying nothing. Picking by recency returned the empty one.
  it('reads every log, because the one carrying the failure is not the newest', async () => {
    await writeLog('2026-08-31T19_07_27_908Z-debug-0.log', 'outer npm exec, nothing useful');
    await new Promise((r) => setTimeout(r, 20));
    await writeLog('2026-08-31T19_07_32_294Z-debug-0.log', 'PREPARE SAYS: the build failed here');
    await writeLog('2026-08-31T19_07_27_908Z-debug-0.log', 'outer npm exec, nothing useful');

    const logs = npmDebugLogs(cache);
    expect(logs).toContain('PREPARE SAYS: the build failed here');
    expect(logs).toContain('outer npm exec, nothing useful');
  });

  // 🔴 The defect a reviewer measured: the report used to tail the already-tailed
  // join, and because the logs arrive newest-first the budget was spent on the
  // OLDEST one — dropping the log this helper exists to surface. Two realistic
  // logs is the only configuration `npx` actually produces.
  it("keeps the newest log's reason even when an older log fills the budget", () => {
    const older = 'z'.repeat(OUTPUT_TAIL * 2);
    const report = commandFailureReport(
      'npx x',
      { code: 1, stderr: '', stdout: '' },
      `[2026-08-31T19_07_32Z-debug-0.log]\nPREPARE SAYS: the build failed here\n[2026-08-31T19_07_27Z-debug-0.log]\n${older}`,
    );
    expect(report).toContain('PREPARE SAYS: the build failed here');
  });

  it('names each log it read, so a reader knows which file said what', async () => {
    await writeLog('a-debug-0.log', 'first');
    expect(npmDebugLogs(cache)).toContain('[a-debug-0.log]');
  });

  it('the report carries the logs — the only place a silent failure states its reason', async () => {
    await writeLog('a-debug-0.log', 'PREPARE SAYS: the build failed here');
    const report = commandFailureReport(
      'npx --package=git+file:///repo create-agent-rig app',
      { code: 1, stderr: '', stdout: '' },
      npmDebugLogs(cache),
    );
    expect(report).toContain('PREPARE SAYS: the build failed here');
    expect(report).toMatch(/npm debug logs/i);
    expect(report).toMatch(/no output/i);
  });

  it('returns nothing rather than throwing when there is no cache, no dir, or no log', () => {
    expect(npmDebugLogs(undefined)).toBe('');
    expect(npmDebugLogs(path.join(tmpdir(), 'rp70-absent-dir'))).toBe('');
    expect(npmDebugLogs(cache)).toBe('');
  });

  // One unreadable file used to cost all four, including the reason-carrier.
  it('loses only the file it cannot read, never the log beside it', async () => {
    await writeLog('b-debug-0.log', 'PREPARE SAYS: the build failed here');
    await mkdir(path.join(cache, '_logs', 'a-debug-0.log')); // a directory: open succeeds, read fails
    const logs = npmDebugLogs(cache);
    expect(logs).toContain('PREPARE SAYS: the build failed here');
    expect(logs).toContain('a-debug-0.log');
  });

  it('reads a bounded number of logs however many the directory holds', async () => {
    for (let i = 0; i < MAX_DEBUG_LOGS + 6; i += 1) await writeLog(`log-${i}-debug-0.log`, `L${i}`);
    expect(npmDebugLogs(cache).match(/-debug-0\.log\]/g)).toHaveLength(MAX_DEBUG_LOGS);
  });

  it('reads only the tail of a large log, and says how many bytes it skipped', async () => {
    const noise = 'y'.repeat(OUTPUT_TAIL * 3);
    await writeLog('a-debug-0.log', `${noise}\nTHE REAL REASON`);
    const logs = npmDebugLogs(cache);
    expect(logs).toContain('THE REAL REASON');
    expect(logs).toMatch(/truncated/i);
    // the whole file is never carried: the tail plus a short header, not 3x
    expect(logs.length).toBeLessThan(OUTPUT_TAIL + 200);
  });

  // 🔴 Here redact-before-truncate is not even available: `readTail` reads only
  // the last OUTPUT_TAIL bytes, so when the read begins inside a URL's userinfo
  // the surviving password suffix reaches the mask with no `//user:` in front
  // of it — and npm writes these URLs into the log unredacted.
  // RP-218: this used to rewrite ONE fixture file 41 times, reading it back
  // in between each rewrite — a serialized rewrite-then-read-back that a
  // sibling fsync-heavy workload stretched past the 15 s testTimeout (the
  // measurements are on RP-218). Writing every offset's fixture into its own
  // `_logs` directory, concurrently, removes that serialization. The oracle — real
  // `npmDebugLogs`, real files, all 41 offsets, the same `leaksCredential`
  // check — is unchanged; only the interleaved rewrite-then-read-back is gone.
  // The per-offset directories live under `cache`, so `afterEach`'s
  // `removeFixture(cache)` above still removes all of them.
  it('masks a credential the log tail began inside, wherever the read starts', async () => {
    const dirFor = (offset: number) => path.join(cache, `cut-${offset}`);
    await Promise.all(
      CUTS.map(async (offset) => {
        await mkdir(path.join(dirFor(offset), '_logs'), { recursive: true });
        await writeFile(path.join(dirFor(offset), '_logs', 'a-debug-0.log'), straddled(offset));
      }),
    );

    const sample = npmDebugLogs(dirFor(PASSWORD_AT + 4));
    expect(sample).toContain(`${CUT_USER}:***@`);
    expect(sample).toMatch(/truncated/i);

    const leaked = CUTS.filter((offset) => leaksCredential(npmDebugLogs(dirFor(offset))));
    expect(leaked).toEqual([]);
  });

  // 🔴 The fail-closed branch of the same reader, which every fixture above
  // walks straight past: those windows all contain a line break, so a whole
  // line always survives to be masked. A window with NO break has nothing that
  // can be masked at all, and publishing it anyway republishes the very leak
  // this file exists to refuse — so it yields a notice and no body.
  it('publishes no body when the log tail holds no whole line that could be masked', async () => {
    await writeLog('a-debug-0.log', unbroken(PASSWORD_AT + 4));
    const unmaskable = npmDebugLogs(cache);

    expect(unmaskable).toContain('[a-debug-0.log]');
    expect(unmaskable).toMatch(/truncated/i);
    expect(leaksCredential(unmaskable)).toBe(false);
    // The property, not the notice's wording: whatever it says, it is the last
    // thing said — nothing from the unmaskable window follows it.
    const lines = unmaskable.split('\n');
    const noticeAt = lines.findIndex((line) => /truncated/i.test(line));
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(
      lines
        .slice(noticeAt + 1)
        .join('')
        .trim(),
    ).toBe('');

    // The control, and the reason the emptiness above is evidence: the same
    // file with the line break restored still publishes its later lines, masked.
    // Without this, "no body" would also be satisfied by a reader that had
    // stopped returning anything at all.
    await writeLog('a-debug-0.log', straddled(PASSWORD_AT + 4));
    const maskable = npmDebugLogs(cache);
    expect(maskable).toContain(`${CUT_USER}:***@`);
    expect(maskable.split('\n').length).toBeGreaterThan(lines.length);
  });
});

/**
 * 🔴 `run` builds a redacted report and then throws it with the ORIGINAL
 * `execFile` rejection as `cause`. That rejection's own `cmd`, `stderr` and
 * `stdout` are unredacted, and both Node and vitest render a cause chain when
 * an error goes unhandled — so the masking above is printed into a CI log
 * beside the raw value it masked.
 *
 * One short child process for the whole block: `process.execPath` writing a
 * credential-shaped URL to stderr and exiting non-zero is a real `execFile`
 * rejection with no npm and no network behind it.
 */
describe('run', () => {
  // Assembled at runtime rather than written out: a fixture that needs a
  // credential SHAPE builds it from neutral fragments, so the sweep does not
  // report its own test data as a leak — `.claude/rules/autonomy.md`, "Never".
  const user = 'ciuser';
  const password = ['p4ss', 'w0rd', 'RP70'].join('');
  const credentialUrl = `https://${user}:${password}@registry.example/pkg`;

  /** Every link of the `cause` chain, the thrown error first. Bounded. */
  const causeChain = (from: unknown): unknown[] => {
    const links: unknown[] = [];
    let current = from;
    for (let depth = 0; depth < 10 && current != null; depth += 1) {
      links.push(current);
      current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
    }
    return links;
  };

  let thrown: unknown;

  beforeAll(async () => {
    const stderrLine = `http fetch GET ${credentialUrl}`;
    const script = `process.stderr.write(${JSON.stringify(stderrLine)});process.exit(3)`;
    try {
      const resolved = await run(process.execPath, ['-e', script], {});
      thrown = new Error(`run resolved instead of rejecting: ${JSON.stringify(resolved)}`);
    } catch (error) {
      thrown = error;
    }
  });

  // The precondition every assertion below rests on: the child really failed
  // and `run` really replaced the rejection with its report.
  const failure = (): Error => {
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toMatch(/did not complete/i);
    return error;
  };

  it('keeps the raw streams and command line off the thrown error, so the redaction is not bypassed', () => {
    for (const link of causeChain(failure())) {
      expect(link).not.toHaveProperty('stderr');
      expect(link).not.toHaveProperty('stdout');
      expect(link).not.toHaveProperty('cmd');
    }
  });

  it('masks the credential everywhere the rendered error chain reaches, not only in the message', () => {
    expect(inspect(failure(), { depth: null })).not.toContain(password);
  });

  it('still carries the masked report as its own message, naming the exit code', () => {
    const message = failure().message;
    expect(message).toMatch(/exit code 3/);
    expect(message).toContain(`${user}:***@`);
    expect(message).not.toContain(password);
  });

  it('exposes nothing but exit metadata when it keeps a cause at all', () => {
    // Omitting the cause entirely satisfies the contract, so the assertion is
    // over the keys of whatever cause survives — never over its presence.
    const cause = (failure() as { cause?: unknown }).cause;
    const keys = typeof cause === 'object' && cause !== null ? Object.keys(cause) : [];
    expect(keys.filter((key) => key !== 'code' && key !== 'signal')).toEqual([]);
  });

  it('keeps only own safe scalar child metadata when a run rejects', async () => {
    const secret = ['RP659', 'private', 'child', 'output'].join('-');
    const stdout = `${secret}-stdout`;
    const stderr = `${secret}-stderr`;
    const script = [
      `process.stdout.write(${JSON.stringify(stdout)});`,
      `process.stderr.write(${JSON.stringify(stderr)});`,
      'process.exit(17);',
    ].join('');

    const rejection = await run(process.execPath, ['-e', script], {}).catch(
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);

    const failure = rejection as Error & Record<string, unknown>;
    expect(Object.keys(failure).sort()).toEqual(['code', 'signal', 'stderrBytes', 'stdoutBytes']);
    expect(failure.code).toBe(17);
    expect(failure.signal).toBeNull();
    expect(failure.stdoutBytes).toBe(Buffer.byteLength(stdout));
    expect(failure.stderrBytes).toBe(Buffer.byteLength(stderr));
    for (const unsafe of ['stdout', 'stderr', 'cmd', 'cwd', 'env']) {
      expect(Object.getOwnPropertyDescriptor(failure, unsafe)).toBeUndefined();
    }
  });

  it('counts captured buffer bytes without counting replacement text', async () => {
    const stdout = Buffer.from([0xff, 0xfe, 0x41]);
    const stderr = Buffer.from([0xc3, 0x28, 0x42]);
    const script = [
      "const fs = require('node:fs');",
      `fs.writeSync(1, Buffer.from(${JSON.stringify([...stdout])}));`,
      `fs.writeSync(2, Buffer.from(${JSON.stringify([...stderr])}));`,
      'process.exit(17);',
    ].join('');

    const rejection = await run(process.execPath, ['-e', script], { encoding: 'buffer' }).catch(
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);

    const failure = rejection as Error & Record<string, unknown>;
    expect(failure.message).toMatch(/exit code 17/i);
    expect(failure.code).toBe(17);
    expect(failure.signal).toBeNull();
    expect(failure.stdoutBytes).toBe(stdout.length);
    expect(failure.stderrBytes).toBe(stderr.length);
    for (const unsafe of ['stdout', 'stderr', 'cmd', 'cwd', 'env']) {
      expect(Object.getOwnPropertyDescriptor(failure, unsafe)).toBeUndefined();
    }
  });

  it('does not expose a spawn errno as child exit metadata', async () => {
    const missingCommand = path.join(tmpdir(), 'rp659-command-that-does-not-exist');
    const rejection = await run(missingCommand, [], {}).catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    const failure = rejection as Error & { code?: unknown; cause?: { code?: unknown } };
    expect(failure.code).toBeNull();
    expect(failure.cause?.code).toBeNull();
  });

  it('keeps canonical own spawn errnos diagnosable without exposing them as exit metadata', async () => {
    const canonicalErrnos = new Set([...getSystemErrorMap().values()].map(([name]) => name));
    const rejectedLaunch = async (
      code: unknown,
      kind: 'accessor' | 'inherited' | 'own' = 'own',
      onCodeRead?: () => void,
    ): Promise<unknown> => {
      const launchFailure = new Error('launch failed');
      if (kind === 'inherited') {
        Object.setPrototypeOf(
          launchFailure,
          Object.create(Error.prototype, { code: { value: code } }),
        );
      } else if (kind === 'accessor') {
        Object.defineProperty(launchFailure, 'code', {
          get: () => {
            onCodeRead?.();
            return code;
          },
        });
      } else {
        Object.defineProperty(launchFailure, 'code', { enumerable: true, value: code });
      }
      const options = {
        get cwd(): never {
          throw launchFailure;
        },
      };
      return run(process.execPath, ['--version'], options).catch((error: unknown) => error);
    };

    for (const code of ['EACCES', 'EPERM']) {
      expect(canonicalErrnos.has(code), `${code} must remain a Node system errno`).toBe(true);
      const rejection = (await rejectedLaunch(code)) as Error & {
        code?: unknown;
        cause?: { code?: unknown };
      };
      expect(rejection.code).toBeNull();
      expect(rejection.cause?.code).toBeNull();
      expect(rejection.message).toContain(`did not start: ${code}`);
    }

    const credentialLike = ['EACCES', 'p4ss', 'w0rd', 'RP659'].join('-');
    const unbounded = 'E'.repeat(4_096);
    for (const code of ['NOT_A_SYSTEM_ERRNO', credentialLike, unbounded]) {
      const rejection = (await rejectedLaunch(code)) as Error & {
        code?: unknown;
        cause?: { code?: unknown };
      };
      expect(rejection.code).toBeNull();
      expect(rejection.cause?.code).toBeNull();
      expect(rejection.message).toMatch(/no exit code reported/i);
      expect(rejection.message).not.toContain(code);
    }

    const inherited = (await rejectedLaunch('EACCES', 'inherited')) as Error;
    expect(inherited.message).toMatch(/no exit code reported/i);

    let accessorRead = false;
    const accessor = (await rejectedLaunch('EACCES', 'accessor', () => {
      accessorRead = true;
    })) as Error;
    expect(accessorRead).toBe(false);
    expect(accessor.message).toMatch(/no exit code reported/i);
  });

  it('does not inherit an unbounded exit code after timing out', async () => {
    const prototype = Object.prototype as { code?: unknown };
    const original = Object.getOwnPropertyDescriptor(prototype, 'code');
    Object.defineProperty(prototype, 'code', {
      configurable: true,
      value: 1_000_000,
      writable: true,
    });

    try {
      const script = "process.on('SIGTERM', () => process.exit(1));setInterval(() => {}, 1_000)";
      const rejection = await run(process.execPath, ['-e', script], { timeout: 200 }).catch(
        (error: unknown) => error,
      );

      expect(rejection).toBeInstanceOf(Error);
      const failure = rejection as Error & { code?: unknown; cause?: { code?: unknown } };
      expect(failure.message).toMatch(/timed out after 200 ms/i);
      expect(failure.code).not.toBe(1_000_000);
      expect(failure.code === null || failure.code === 1).toBe(true);
      const reportCode = Object.getOwnPropertyDescriptor(failure, 'code');
      const causeCode = Object.getOwnPropertyDescriptor(failure.cause ?? {}, 'code');
      expect(reportCode?.get).toBeUndefined();
      expect(reportCode?.value).toBe(failure.code);
      expect(causeCode?.get).toBeUndefined();
      expect(causeCode?.value).toBe(failure.code);
    } finally {
      if (original) Object.defineProperty(prototype, 'code', original);
      else delete prototype.code;
    }
  });

  it('does not expose an inherited unsafe signal from a rejected launch', async () => {
    const unsafeSignal = ['SIGTERM', 'forged metadata'].join('\n');
    const inherited = Object.create(Error.prototype, {
      signal: { value: unsafeSignal },
    });
    const launchFailure = Object.assign(new Error('launch failed'), { code: 17 });
    Object.setPrototypeOf(launchFailure, inherited);
    const options = {
      get cwd(): never {
        throw launchFailure;
      },
    };

    const rejection = await run(process.execPath, ['--version'], options).catch(
      (error: unknown) => error,
    );

    expect(rejection).toBeInstanceOf(Error);
    const failure = rejection as Error & {
      code?: unknown;
      signal?: unknown;
      cause?: Record<string, unknown>;
    };
    expect(failure.code).toBe(17);
    expect(failure.signal).toBeNull();
    expect(failure.cause?.code).toBe(17);
    expect(failure.cause?.signal).toBeNull();
    expect(failure.message).toMatch(/exit code 17/i);
    expect(failure.message).not.toContain('forged metadata');
  });

  it('keeps only a bounded own signal token from a rejected launch', async () => {
    const rejectedLaunch = async (signal: unknown, onSignalRead?: () => void): Promise<unknown> => {
      const launchFailure = Object.assign(new Error('launch failed'), { code: 17, signal });
      if (onSignalRead) {
        Object.defineProperty(launchFailure, 'signal', {
          enumerable: true,
          get: () => {
            onSignalRead();
            return signal;
          },
        });
      }
      const options = {
        get cwd(): never {
          throw launchFailure;
        },
      };
      return run(process.execPath, ['--version'], options).catch((error: unknown) => error);
    };

    const valid = (await rejectedLaunch('SIGTERM')) as Error & {
      signal?: unknown;
      cause?: Record<string, unknown>;
    };
    expect(valid.signal).toBe('SIGTERM');
    expect(valid.cause?.signal).toBe('SIGTERM');

    const unsafe = (await rejectedLaunch(['SIGTERM', ''].join('\n'))) as Error & {
      code?: unknown;
      signal?: unknown;
      cause?: Record<string, unknown>;
    };
    expect(unsafe.code).toBe(17);
    expect(unsafe.signal).toBeNull();
    expect(unsafe.cause?.signal).toBeNull();
    expect(unsafe.message).toMatch(/exit code 17/i);
    expect(unsafe.message).not.toMatch(/killed by signal/i);

    const unsafeSignals = [
      ['wrong prefix', 'TERM'],
      ['overlong token', `SIG${'A'.repeat(13)}`],
      ['invalid token character', 'SIGTERM!'],
      ['non-string value', { name: 'SIGTERM' }],
    ] as const;
    for (const [description, signal] of unsafeSignals) {
      const invalid = (await rejectedLaunch(signal)) as Error & {
        code?: unknown;
        signal?: unknown;
        cause?: Record<string, unknown>;
      };
      expect(invalid.code, description).toBe(17);
      expect(invalid.signal, description).toBeNull();
      expect(invalid.cause?.signal, description).toBeNull();
      expect(invalid.message, description).toMatch(/exit code 17/i);
    }

    let accessorRead = false;
    const accessor = (await rejectedLaunch('SIGTERM', () => {
      accessorRead = true;
    })) as Error & { signal?: unknown; cause?: Record<string, unknown> };
    expect(accessorRead).toBe(false);
    expect(accessor.signal).toBeNull();
    expect(accessor.cause?.signal).toBeNull();
  });

  it('keeps only a bounded own numeric exit status from a rejected launch', async () => {
    const rejectedLaunch = async (code: unknown, onCodeRead?: () => void): Promise<unknown> => {
      const launchFailure = Object.assign(new Error('launch failed'), { code });
      if (onCodeRead) {
        Object.defineProperty(launchFailure, 'code', {
          enumerable: true,
          get: () => {
            onCodeRead();
            return code;
          },
        });
      }
      const options = {
        get cwd(): never {
          throw launchFailure;
        },
      };
      return run(process.execPath, ['--version'], options).catch((error: unknown) => error);
    };

    const valid = (await rejectedLaunch(17)) as Error & {
      code?: unknown;
      cause?: Record<string, unknown>;
    };
    expect(valid.code).toBe(17);
    expect(valid.cause?.code).toBe(17);

    const rawStatus = ['untrusted', 'status'].join('-');
    const invalidStatuses: Array<[string, unknown]> = [
      ['NaN', Number.NaN],
      ['positive infinity', Number.POSITIVE_INFINITY],
      ['negative infinity', Number.NEGATIVE_INFINITY],
      ['fraction', 17.5],
      ['unsafe magnitude', Number.MAX_SAFE_INTEGER + 1],
      ['string', rawStatus],
      ['object', { status: 17 }],
    ];
    for (const [description, code] of invalidStatuses) {
      const invalid = (await rejectedLaunch(code)) as Error & {
        code?: unknown;
        cause?: Record<string, unknown>;
      };
      expect(invalid.code, description).toBeNull();
      expect(invalid.cause?.code, description).toBeNull();
      expect(invalid.message, description).toMatch(/no exit code reported/i);
    }

    let accessorRead = false;
    const accessor = (await rejectedLaunch(17, () => {
      accessorRead = true;
    })) as Error & { code?: unknown; cause?: Record<string, unknown> };
    expect(accessorRead).toBe(false);
    expect(accessor.code).toBeNull();
    expect(accessor.cause?.code).toBeNull();
  });

  // Shared by every deadline-driven case below: a generous bound against the
  // documented spawn-to-pid-write worst case (the sibling `run timeout
  // handling` describe's own `STALLED_CHILD_BOUND_MS` comment further down:
  // 285 ms median, 5 314 ms worst case on a loaded Windows host, for a
  // heavier script that also writes a startup line first). Both scripts
  // below do less work before writing their pid file, but reuse the same
  // figure rather than risk a tighter one the deadline could fire inside of —
  // which is exactly advisory A2's point about the 1 500 ms this used before.
  const DESCENDANT_DEADLINE_MS = 8_000;

  /**
   * RP-359: `exec`'s `timeout` kills only the direct child. A bootstrap child
   * (`npx` → `npm exec` → `npm install`) that stalls past its deadline leaves
   * every descendant it started running as an orphan — measured on a real e2e
   * fixture, `npm exec` and `npm install` were still alive ~40 s after the
   * fixture's own deadline, with stalled registry connections.
   *
   * This reproduces the shape without any network: the `run` child spawns one
   * grandchild of its own (not detached, so it inherits the child's process
   * group on POSIX — exactly the npx→npm chain's own shape) and then stalls
   * forever itself. An UNRELATED sentinel process, started directly by this
   * test rather than through `run`, stands in for "everything outside the
   * killed tree" — it must survive untouched.
   */
  it('cleans up only owned bootstrap descendants when its deadline expires', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'caf-run-descendants-'));
    const pidFile = path.join(tmp, 'grandchild.pid');

    // Not a descendant of the `run` child below — it must outlive the kill.
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const sentinelPid = sentinel.pid;
    if (sentinelPid == null) {
      throw new Error('the sentinel process did not report a pid');
    }

    let grandchildPid: number | undefined;
    try {
      // Spawned, not detached: a plain descendant of the `run` child, the
      // same shape as npx's own npm/node chain. Writes its pid synchronously
      // and then stalls, same as its parent.
      const script = [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n');

      let rejection: unknown;
      try {
        const resolved = await run(process.execPath, ['-e', script], {
          timeout: DESCENDANT_DEADLINE_MS,
          cwd: tmp,
        });
        rejection = new Error(`run resolved instead of rejecting: ${JSON.stringify(resolved)}`);
      } catch (error) {
        rejection = error;
      }

      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toContain('timed out after');

      grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(grandchildPid)).toBe(true);

      // Bounded poll: today the grandchild is never killed, so this proves
      // the behaviour by observation (ESRCH), not by inference from the
      // parent's own exit.
      const POLL_INTERVAL_MS = 50;
      const pollDeadline = Date.now() + 3_000;
      let grandchildAlive = true;
      while (Date.now() < pollDeadline) {
        try {
          process.kill(grandchildPid, 0);
        } catch {
          grandchildAlive = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
      expect(grandchildAlive).toBe(false);

      // The control: an unrelated process outside the killed tree is untouched.
      expect(() => process.kill(sentinelPid, 0)).not.toThrow();
    } finally {
      try {
        sentinel.kill('SIGKILL');
      } catch {
        // already gone
      }
      if (grandchildPid != null) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // already gone — the point of the test
        }
      }
      await removeFixture(tmp);
    }
  });

  // How long the race below waits past the deadline before concluding the
  // promise is simply never going to settle on its own. Generous on purpose:
  // the point is to tell "rejected, a little late" apart from "hung", not to
  // pin a tight figure.
  const RACE_MARGIN_MS = 4_000;

  /**
   * RP-359 cold review, B2: `killTree` kills every descendant it finds by
   * walking `ps`'s `ppid` column from the direct child's own pid — but that
   * walk runs only once the deadline fires, and if the direct child has by
   * then already EXITED, its pid is gone from `ps` entirely and the walk
   * finds nothing, even though a descendant it started is still alive
   * (reparented, so its `ppid` no longer names the dead child). `killTree`
   * also never touches `child.stdout`/`child.stderr` — only `execFile`'s own
   * `timeout` destroyed those, and `run` now disables it in favour of its own
   * deadline (see `run`'s own comment on why). So when that surviving
   * descendant still holds the direct child's stdout pipe open (inherited,
   * not piped afresh), the pipe never sees EOF: `exec`'s promise waits on the
   * child's `close` event, which Node does not emit until every stdio stream
   * has closed, and nothing here makes that happen.
   *
   * The shape, without any network: the direct child spawns a grandchild
   * with `stdio: 'inherit'` — so the grandchild holds the same stdout pipe
   * `exec` is reading — writes the grandchild's pid to a file, and exits
   * immediately itself. The grandchild then stalls forever, holding the pipe
   * open. `run`'s deadline still fires, but on the current implementation
   * nothing it does closes that pipe, so `run` never settles: measured at
   * 1 504 ms when the descendant does not hold the output open (the case
   * above) against 6 059 ms with a 6 s descendant here — unbounded if the
   * descendant simply never ends, which this fixture's grandchild does not.
   *
   * A bounded race stands in for "never", since a test cannot itself wait
   * forever: if `run` has not settled within `DESCENDANT_DEADLINE_MS +
   * RACE_MARGIN_MS`, the outcome is read as `'still-pending'` rather than
   * letting the test hang. Before RP-359 that is exactly what happened.
   */
  it(
    'still rejects at its deadline when the child has exited but a descendant holds its output open',
    // The worst-case wait (`DESCENDANT_DEADLINE_MS + RACE_MARGIN_MS` =
    // 12 000 ms) leaves too little margin against this file's 15 000 ms
    // default (`vitest.config.ts`'s `template` project) once spawn and
    // cleanup overhead is added, so this case states its own budget rather
    // than share that one — the same reason the sibling `run timeout
    // handling` describe below gives its slow case an explicit timeout.
    { timeout: 20_000 },
    async (context) => {
      skipUnless(
        context,
        process.platform !== 'win32',
        "a grandchild started with stdio 'inherit' does not keep an exited child's stdout pipe " +
          'open on win32 (measured on windows-latest at cfbd606: run() settled after 58 ms), so ' +
          'the held-pipe stall this case builds cannot be constructed there',
      );
      const tmp = await mkdtemp(path.join(tmpdir(), 'caf-run-held-output-'));
      const pidFile = path.join(tmp, 'grandchild.pid');
      let grandchildPid: number | undefined;
      let runPromise: Promise<{ stdout: string; stderr: string }> | undefined;

      try {
        // Not detached, and given `stdio: 'inherit'` rather than a fresh
        // pipe: the grandchild holds the exact same stdout pipe `exec` is
        // reading from the direct child. The direct child writes the
        // grandchild's pid and exits immediately — no stall of its own —
        // while the grandchild stalls forever, still holding that pipe open.
        const script = [
          "const { spawn } = require('node:child_process');",
          "const fs = require('node:fs');",
          "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));`,
          'process.exit(0);',
        ].join('\n');

        runPromise = run(process.execPath, ['-e', script], {
          timeout: DESCENDANT_DEADLINE_MS,
          cwd: tmp,
        });

        const sleep = (ms: number): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve, ms));

        const started = Date.now();
        const outcome = await Promise.race([
          runPromise.then(
            () => 'resolved' as const,
            () => 'rejected' as const,
          ),
          sleep(DESCENDANT_DEADLINE_MS + RACE_MARGIN_MS).then(() => 'still-pending' as const),
        ]);
        const elapsed = Date.now() - started;

        grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
        expect(Number.isInteger(grandchildPid)).toBe(true);

        expect(
          outcome,
          `run() ${outcome} after ${elapsed} ms against a ${DESCENDANT_DEADLINE_MS} ms deadline ` +
            `(race margin ${RACE_MARGIN_MS} ms) — a descendant still holding the child's stdout ` +
            `pipe open must not stop run() from rejecting at its deadline`,
        ).toBe('rejected');
        expect(elapsed).toBeLessThan(DESCENDANT_DEADLINE_MS + RACE_MARGIN_MS);
      } finally {
        // The pid file is written before the direct child's near-instant
        // exit, well inside the deadline, so it exists by now even on the
        // 'still-pending' path above — but read it defensively in case the
        // assertions above threw before this point was reached.
        if (grandchildPid == null) {
          try {
            grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
          } catch {
            // never written — nothing to kill
          }
        }
        if (grandchildPid != null && Number.isInteger(grandchildPid)) {
          try {
            process.kill(grandchildPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
        // Killing the grandchild above closes the pipe it was holding open,
        // which is what finally lets `exec`'s own promise settle — resolved
        // or rejected, either way `run` must not be left pending when this
        // test ends.
        if (runPromise) {
          await runPromise.then(
            () => undefined,
            () => undefined,
          );
        }
        await removeFixture(tmp);
      }
    },
  );
});

/**
 * RP-212 (review round 3): moved here, unchanged, from
 * test/template/package-manager-transport.test.ts. This case exercises
 * `run`'s own timeout reporting, not package-manager transport — but that
 * file's invariant (pinned in vitest-timeouts.test.ts) allows exactly one
 * vitest budget of its own, the CLI-start case, so a case this slow to start
 * had nowhere to carry a budget that actually covered it.
 *
 * A child given a `timeout` it overruns must be (a) actually killed — proven
 * by pid, not by inference — (b) rejected with an error that says it timed
 * out, and (c) rejected with that error carrying the output the child
 * produced before it stalled. Node's own `execFile` timeout already kills the
 * child and attaches its buffered output to the rejection; what it does not
 * do is say "timed out" anywhere in the message `run` builds — today's
 * wording only distinguishes "killed by signal" from "exit code", never a
 * deadline.
 */
describe('run timeout handling', () => {
  let work: string;

  beforeEach(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'caf-run-timeout-'));
  });

  afterEach(async () => {
    await removeFixture(work);
  });

  // Bounds the fake stalled child below so this case ends deterministically
  // instead of riding vitest's file-wide testTimeout. Must clear the child's
  // own spawn-to-write latency, not just the stall itself: measured across 35
  // runs on a loaded Windows host, spawn→write (the FAKE_PNPM_STARTED line,
  // then the pid file) took a median of 285 ms and a worst case of 5 314 ms,
  // with zero losses even at 3 000 ms. 8 000 ms sits comfortably above that
  // worst case.
  const STALLED_CHILD_BOUND_MS = 8_000;

  // The vitest case budget itself: spawn latency adds to the child bound
  // above rather than replacing it, so the case must clear both.
  const STALLED_CHILD_CASE_TIMEOUT_MS = 40_000;

  it(
    'kills a stalled child on timeout and reports that it timed out, with its output so far',
    { timeout: STALLED_CHILD_CASE_TIMEOUT_MS },
    async () => {
      const cliDir = path.join(work, 'stalled pnpm');
      await mkdir(cliDir);
      const cli = path.join(cliDir, 'pnpm.cjs');
      const pidFile = path.join(work, 'stalled-pnpm.pid');
      await writeFile(
        cli,
        [
          "process.stdout.write('FAKE_PNPM_STARTED\\n');",
          "require('node:fs').writeFileSync(process.argv[2], String(process.pid));",
          // The stall: far longer than any timeout this test passes, and far
          // longer than the test's own budget, so a missing kill hangs the test
          // rather than passing it by accident.
          'setTimeout(() => {}, 10 * 60 * 1000);',
        ].join('\n'),
      );

      const invocation = packageManagerInvocation(
        'pnpm',
        { ...process.env, npm_execpath: cli },
        'win32',
      );
      expect(invocation).toEqual({ file: process.execPath, prefix: [cli] });

      const failure = await run(invocation.file, [...invocation.prefix, pidFile], {
        cwd: work,
        timeout: STALLED_CHILD_BOUND_MS,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toMatch(/timed out/i);
      expect(message).toContain('FAKE_PNPM_STARTED');

      const pid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(pid)).toBe(true);
      // The child is actually gone, not merely reported as killed: signalling
      // pid 0 throws ESRCH once nothing holds that pid any more.
      expect(() => process.kill(pid, 0)).toThrow();
    },
  );
});
