import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { gitEnv } from '../../packages/cli/src/lib/git-env.js';
import { onlyOnDarwin, skipUnless } from '../helpers/env.js';
import { removeFixture } from '../helpers/remove-fixture.js';
import { stubCommand } from '../helpers/stub-command.js';

/**
 * RP-620 — with `gate.enabled`, one gate round after a completed attempt,
 * driven through the real `runner.mjs`. A finished PLAN.md item always holds
 * at revalidation, so the tests that need a reviewer replace that one script.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');

const { gateRoundsFor } = (await import(
  pathToFileURL(path.join(universal, '.claude', 'scripts', 'queue', 'gate-rounds.mjs')).href
)) as { gateRoundsFor: (input: { branch: string; projectRoot: string }) => number };
const { clearUnattended, readUnattended, writeUnattended } = (await import(
  pathToFileURL(path.join(universal, '.claude', 'scripts', 'unattended-flag.mjs')).href
)) as {
  readUnattended: (env?: NodeJS.ProcessEnv) => { on: boolean };
  writeUnattended: (entry: object, env?: NodeJS.ProcessEnv) => void;
  clearUnattended: (env?: NodeJS.ProcessEnv) => void;
};

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await removeFixture(root);
  }
});

type Result = { code: number; stdout: string; stderr: string };
const run = promisify(execFile);
const invoke = (cwd: string, env: NodeJS.ProcessEnv): Promise<Result> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs'],
      { cwd, env, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

const fileText = async (file: string): Promise<string | null> => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const DOD_COMMAND = 'node -e "process.exit(0)"';
const FAKE_INIT = { type: 'system', subtype: 'init', mcp_servers: [], tools: [] };
const FAKE_RESULT = {
  type: 'result',
  subtype: 'success',
  usage: { input_tokens: 1, output_tokens: 1 },
  num_turns: 1,
};
const FAKE_CLAUDE_STREAM = `${JSON.stringify(FAKE_INIT)}\n${JSON.stringify(FAKE_RESULT)}\n`;

// The one plan-md item id every fixture below uses — the first (and only)
// `[runner-owned]` line in `PLAN.md`, which `plan-md.mjs`'s own position-based
// id always assigns "1" (confirmed by `runner-cli.test.ts`'s own
// `runner\/1-([0-9a-f]{8})` branch-name assertion, which this file reuses
// rather than re-deriving a different id scheme).
const ITEM_ID = '1';

const attemptRecordPath = (root: string) =>
  path.join(root, '.git', 'rig-runner', 'attempts', `${ITEM_ID}.json`);

const readAttemptRecord = async (root: string): Promise<Record<string, unknown> | null> => {
  const text = await fileText(attemptRecordPath(root));
  return text === null ? null : (JSON.parse(text) as Record<string, unknown>);
};

const attemptTokenDirs = async (root: string, runDir: string): Promise<string[]> => {
  try {
    return await readdir(path.join(runDir, 'attempts'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};

type JournalEvent = { kind: string; data?: Record<string, unknown>; stop?: string };
const journalEventsBelow = async (
  dir: string,
): Promise<Array<{ file: string; event: JournalEvent }>> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found = await Promise.all(
    entries.map(async (entry) => {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) return journalEventsBelow(child);
      if (entry.name !== 'events.jsonl') return [];
      const text = await readFile(child, 'utf8');
      return text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => ({ file: child, event: JSON.parse(line) as JournalEvent }));
    }),
  );
  return found.flat();
};

/**
 * The one existing, readable directory under `attemptDir` that holds `file`'s
 * own `events.jsonl` — "a new run directory of its own under the attempt
 * directory" (claim B6), read back rather than assumed. Throws if `attemptDir`
 * itself is the only directory found (nothing new was created).
 */
const gateRunDirOf = (attemptDir: string, file: string): string => {
  const dir = path.dirname(file);
  if (dir === attemptDir) {
    throw new Error(
      `events.jsonl at ${file} sits directly in the attempt directory, not a round's own subdirectory`,
    );
  }
  expect(dir.startsWith(`${attemptDir}${path.sep}`)).toBe(true);
  // Throws if unreadable/nonexistent — the one check this helper exists for.
  realpathSync(dir);
  return dir;
};

/** Every distinct directory under `attemptDir` holding its own `events.jsonl`. */
const runDirsBelow = async (attemptDir: string): Promise<string[]> => {
  const found = await journalEventsBelow(attemptDir);
  return [...new Set(found.map(({ file }) => path.dirname(file)))];
};

/**
 * The lines of the fake `claude` binary every gate-wiring fixture writes.
 * `--agent <role>` on argv is a reviewer session; its absence is the attempt
 * session (unchanged from `runner-cli.test.ts`'s own fixture). Both branches
 * read from, or write to, only FIXED ABSOLUTE paths this function embeds as
 * literals — never an environment variable — because `minimalChildEnv`
 * strips everything but `PATH`/`HOME`/`TMPDIR`/`LANG`/`USER` before either
 * child ever starts (`claude-dispatch.mjs`'s `MINIMAL_CHILD_ENV_ALLOWLIST`).
 *
 * `controlFile` (reviewer mode): a JSON object read fresh on every reviewer
 * launch — `{ verdict?: 'SHIP' | 'HOLD', blockers?: object[], hang?: true }`.
 * Absent or unreadable defaults to a clean SHIP. `hang: true` skips writing
 * any answer at all, deletes check-run's own stdout/stderr capture files out
 * from under its still-open fd (see the inline comment at the `hang` branch
 * for why this is check-run's own `outputFileScan: 'failed'`, never a crash),
 * and then hangs itself — the fixture `B9` needs to produce the unclean exit
 * `stopClassOf` treats as `stop-runner`.
 *
 * `promptSeenFile` (reviewer mode, optional): the raw prompt text received on
 * stdin, written verbatim — `B5` recovers the `base` the round used from it,
 * since nothing else journals that value.
 *
 * Without `--agent`, a prompt that lacks the PLAN.md sentence is a fix session:
 * it runs `control.fixSession` (`changeFile` or `outOfScopeFile` is committed
 * and pushed; neither means no change). `control.reviewerSequence` gives each
 * reviewer launch the next verdict, and repeats the last one.
 *
 * `B5` advances the default branch from an independent clone of `origin`,
 * never from inside the attempt's own worktree: `attribution.mjs`'s
 * `attributeDefaultMove` reads the ATTEMPT WORKTREE's own reflog to decide
 * whether a default-branch move is the attempt's own (→ a hold the observer
 * never lets reach `completed`) or external (→ merely recorded). A move made
 * from a second clone never appears in the attempt worktree's reflog, so it
 * reads as external and the attempt still reaches `completed` — which is
 * what `B5` needs to reach the gate round at all.
 */
const claudeScriptSource = ({
  marker,
  controlFile,
  promptSeenFile,
}: {
  marker: string;
  controlFile?: string;
  promptSeenFile?: string;
}): string => {
  const lines: string[] = [];
  lines.push(`#!${process.execPath}`);
  lines.push("import { execFileSync } from 'node:child_process';");
  lines.push(
    "import { readFileSync, writeFileSync, readdirSync, renameSync, mkdirSync } from 'node:fs';",
  );
  lines.push("import { tmpdir } from 'node:os';");
  lines.push("import path from 'node:path';");
  lines.push('const argv = process.argv.slice(2);');
  lines.push("const agentIdx = argv.indexOf('--agent');");
  lines.push('if (agentIdx !== -1) {');
  lines.push('  const role = argv[agentIdx + 1];');
  lines.push('  let control = {};');
  if (controlFile) {
    lines.push(
      `  try { control = JSON.parse(readFileSync(${JSON.stringify(controlFile)}, 'utf8')); } catch {}`,
    );
  }
  if (promptSeenFile) {
    lines.push("  let prompt = '';");
    lines.push("  try { prompt = readFileSync(0, 'utf8'); } catch {}");
    lines.push(`  try { writeFileSync(${JSON.stringify(promptSeenFile)}, prompt); } catch {}`);
  }
  lines.push('  if (control.hang) {');
  // `check-run.mjs` captures its DIRECT child's stdout/stderr to two files
  // under `os.tmpdir()`, named `check-run-<pid>-<rand>-std{out,err}.tmp`.
  // Its own survivor scan (`findOutputHolders`) first re-`lstat`s each
  // capture path and compares `dev`/`ino` against the still-open fd
  // (`inodeMatches`) before ever running `lsof` — a real "process left a
  // survivor holding the file" is only ONE way to fail that; this fixture
  // uses a far more reliable one the same code path treats identically:
  // atomically replacing the capture file's directory entry with a
  // DIFFERENT file at the same path, out from under check-run's still-open
  // fd. `rename` is atomic, so the path never goes missing — a plain
  // `unlink` was tried first and discarded: it made check-run's OWN later
  // cleanup unlink of that now-gone path throw uncaught (crashing the
  // check before it could even write the record this fixture needs). After
  // the swap, `inodeMatches` sees a real file at the path whose `dev`/`ino`
  // no longer match the fd's — a clean mismatch, not a thrown exception —
  // so `findOutputHolders` reports `scan: 'failed'`. That alone makes
  // `outputFileScan !== 'complete'`, which `stopClassOf` (by its own
  // ALLOW-list, not deny-list, design: "anything missing, malformed or
  // merely unrecognised stops the runner") reads as `action: 'stop-runner'`
  // on its own — without needing any process to out-survive check-run's
  // own grace-then-SIGKILL reap, which succeeds against an ordinary child
  // regardless of how it is spawned and would otherwise race this fixture
  // against that 1-second reap loop every run.
  lines.push('    try {');
  lines.push('      const dir = tmpdir();');
  // check-run is this process's grandparent, and its pid is in the file names;
  // the temp directory also holds the capture files of tests running beside.
  lines.push(
    "      const checkRun = execFileSync('ps', ['-o', 'ppid=', '-p', String(process.ppid)], { encoding: 'utf8' }).trim();",
  );
  lines.push(
    "      for (const n of readdirSync(dir).filter((n) => n.startsWith('check-run-' + checkRun + '-'))) {",
  );
  lines.push('        const target = path.join(dir, n);');
  lines.push("        const swap = target + '.swap';");
  lines.push("        writeFileSync(swap, 'swapped');");
  lines.push('        renameSync(swap, target);');
  lines.push('      }');
  lines.push('    } catch {}');
  lines.push('    setInterval(function () {}, 1000);');
  lines.push('  } else {');
  lines.push("    const roleText = readFileSync('.claude/agents/' + role + '.md', 'utf8');");
  lines.push('    const modelMatch = /model:\\s*(\\S+)/.exec(roleText);');
  lines.push("    const model = modelMatch ? modelMatch[1] : 'unknown';");
  lines.push(
    "    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();",
  );
  lines.push('    let verdict;');
  lines.push('    if (Array.isArray(control.reviewerSequence)) {');
  if (controlFile) {
    lines.push(`      const countFile = ${JSON.stringify(controlFile)} + '.reviewer-seq-count';`);
  } else {
    lines.push("      const countFile = '';");
  }
  lines.push('      let n = 0;');
  lines.push("      try { n = parseInt(readFileSync(countFile, 'utf8'), 10) || 0; } catch {}");
  lines.push('      const idx = Math.min(n, control.reviewerSequence.length - 1);');
  lines.push('      verdict = control.reviewerSequence[idx];');
  lines.push('      try { writeFileSync(countFile, String(n + 1)); } catch {}');
  lines.push('    } else {');
  lines.push("      verdict = control.verdict === undefined ? 'SHIP' : control.verdict;");
  lines.push('    }');
  lines.push("    const blockers = verdict === 'SHIP' ? [] : (control.blockers ?? []);");
  lines.push(
    '    const verdictBlock = { gate: role, verdict: verdict, blockers: blockers, advisories: [], evidence: [], headSha: head };',
  );
  lines.push('    const fence = String.fromCharCode(96, 96, 96);');
  lines.push(
    "    const text = 'Reviewed.\\n' + fence + 'json\\n' + JSON.stringify(verdictBlock) + '\\n' + fence + '\\n';",
  );
  lines.push(
    '    const init = { type: "system", subtype: "init", mcp_servers: [], tools: [], model: model };',
  );
  lines.push(
    '    const resultEvt = { type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 } };',
  );
  lines.push(
    '    process.stdout.write(JSON.stringify(init) + "\\n" + JSON.stringify(resultEvt) + "\\n");',
  );
  lines.push('  }');
  lines.push('} else {');
  lines.push("  let attemptPrompt = '';");
  lines.push("  try { attemptPrompt = readFileSync(0, 'utf8'); } catch {}");
  lines.push('  let attemptControl = {};');
  if (controlFile) {
    lines.push(
      `  try { attemptControl = JSON.parse(readFileSync(${JSON.stringify(controlFile)}, 'utf8')); } catch {}`,
    );
  }
  lines.push(
    "  const isFixSession = attemptPrompt.indexOf('remove only its selected line from PLAN.md') === -1;",
  );
  lines.push(`  writeFileSync(${JSON.stringify(marker)}, 'called');`);
  lines.push(`  process.stdout.write(${JSON.stringify(FAKE_CLAUDE_STREAM)});`);
  lines.push('  if (!isFixSession) {');
  lines.push("    const plan = readFileSync('PLAN.md', 'utf8').split('\\n');");
  lines.push('    const selected = plan.findIndex((line) => /\\[runner-owned\\]/i.test(line));');
  lines.push('    if (selected >= 0) plan.splice(selected, 1);');
  lines.push("    writeFileSync('PLAN.md', plan.join('\\n'));");
  lines.push("    writeFileSync('runner-change.txt', 'completed\\n');");
  lines.push("    execFileSync('git', ['add', 'PLAN.md', 'runner-change.txt']);");
  lines.push("    execFileSync('git', ['commit', '-m', 'runner fixture']);");
  lines.push("    execFileSync('git', ['push', 'origin', 'HEAD']);");
  lines.push('  } else if (attemptControl.fixSession) {');
  lines.push('    const fix = attemptControl.fixSession;');
  lines.push('    if (fix.marker) writeFileSync(fix.marker, String(Date.now()));');
  lines.push('    const changeFile = fix.changeFile || fix.outOfScopeFile || null;');
  lines.push('    if (changeFile) {');
  lines.push("      writeFileSync(changeFile, 'fixed\\n');");
  lines.push("      execFileSync('git', ['add', changeFile]);");
  lines.push("      execFileSync('git', ['commit', '-m', 'fix session change']);");
  lines.push("      execFileSync('git', ['push', 'origin', 'HEAD']);");
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
};

const STUB_REVALIDATE_SOURCE = [
  `#!${process.execPath}`,
  "process.stdout.write('revalidate BEFORE_PR: stub continue\\n');",
  'process.exit(0);',
  '',
].join('\n');

type FixtureOptions = {
  gate?: Record<string, unknown>;
  dodCommands?: string[];
  stubRevalidate?: boolean;
  directoryPrefix?: string;
};

/**
 * One disposable git fixture: `root` is the main checkout, pushed to a bare
 * `origin`, with a single `[runner-owned]` plan item. `gate` is merged into
 * `.claude/runner.json` as the `gate` key (omit for a gate-disabled fixture).
 */
const fixture = async ({
  gate,
  dodCommands = [DOD_COMMAND],
  stubRevalidate = false,
  directoryPrefix = 'runner-gate-wiring-',
}: FixtureOptions = {}) => {
  const root = await mkdtemp(path.join(tmpdir(), directoryPrefix));
  roots.push(root);
  await run('git', ['init', '-q', root], { env: gitEnv() });
  await cp(path.join(universal, '.claude'), path.join(root, '.claude'), { recursive: true });
  await writeFile(
    path.join(root, 'PLAN.md'),
    '## Agent queue\n- ship runner fixture [runner-owned]\n\n## Operator queue\n',
    'utf8',
  );
  // decision-router.mjs refuses to route at all without a declared
  // `elevated-paths` block somewhere it reads (AGENTS.md or a rule file) —
  // same fixture convention runner-gate-round.test.ts uses.
  await writeFile(
    path.join(root, 'AGENTS.md'),
    '# fixture\n\n```elevated-paths\ninfra/\n```\n',
    'utf8',
  );
  // `timeoutS`/`graceS` bound the reviewer launch `check-run.mjs` wraps
  // (gate-round.mjs reads them flat, off this same runner config — not
  // nested under `gate`); without them `check-run.mjs`'s own `Number(...)`
  // parse of an absent flag value fails and it enforces no timeout at all,
  // which is fatal to B9's hanging-reviewer fixture.
  const runnerConfig: Record<string, unknown> = {
    permissionMode: 'auto',
    maxTurns: 1,
    timeoutS: 5,
    graceS: 2,
  };
  if (gate !== undefined) runnerConfig.gate = gate;
  await writeFile(path.join(root, '.claude', 'runner.json'), JSON.stringify(runnerConfig), 'utf8');
  // `items` scope — P8 refuses dispatch without one for a `[runner-owned]`
  // item; `**` matches every path, exactly as `runner-cli.test.ts`'s own
  // fixture defaults to.
  const configured = JSON.parse(
    await readFile(path.join(root, '.claude', 'runner.json'), 'utf8'),
  ) as Record<string, unknown>;
  configured.items = { 'ship runner fixture': { scope: ['**'] } };
  await writeFile(path.join(root, '.claude', 'runner.json'), JSON.stringify(configured), 'utf8');

  if (stubRevalidate) {
    await writeFile(
      path.join(root, '.claude', 'scripts', 'revalidate.mjs'),
      STUB_REVALIDATE_SOURCE,
      'utf8',
    );
  }

  await writeFile(
    path.join(root, '.claude', 'hooks', 'dod-checks.json'),
    `${JSON.stringify(dodCommands)}\n`,
  );
  await writeFile(path.join(root, 'baseline.txt'), 'baseline\n', 'utf8');
  await run('git', ['-C', root, 'config', 'user.name', 'Gate wiring fixture'], { env: gitEnv() });
  await run('git', ['-C', root, 'config', 'user.email', 'gate-wiring-fixture@example.invalid'], {
    env: gitEnv(),
  });
  await run('git', ['-C', root, 'add', '.'], { env: gitEnv() });
  await run('git', ['-C', root, 'commit', '-qm', 'baseline'], { env: gitEnv() });
  const origin = path.join(root, 'origin.git');
  await run('git', ['init', '--bare', '-q', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'remote', 'add', 'origin', origin], { env: gitEnv() });
  await run('git', ['-C', root, 'push', '-u', 'origin', 'HEAD'], { env: gitEnv() });
  const originDefault = (
    await run('git', ['--git-dir', origin, 'symbolic-ref', '--short', 'HEAD'], { env: gitEnv() })
  ).stdout.trim();

  const runDir = path.join(root, '.claude', 'runs', 'cli');
  await mkdir(runDir, { recursive: true });
  const marker = path.join(root, 'claude-invoked');
  const bin = path.join(root, 'bin');
  await mkdir(bin);

  return {
    root,
    runDir,
    marker,
    origin,
    originDefault,
    bin,
    env: {
      ...process.env,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      RIG_RUN_DIR: runDir,
    },
  };
};

/** Writes `source` as the fixture's `claude` binary. */
const installClaude = async (bin: string, source: string) => {
  const file = path.join(bin, 'claude');
  await writeFile(file, source, 'utf8');
  await chmod(file, 0o755);
};

/** A `gh` stub reporting no known GitHub host — reused verbatim from `runner-cli.test.ts`'s own fixture, which already proves it lets `duplicate-work.mjs` answer clean. */
const noGithubHostStub = (before = '') =>
  stubCommand(
    'gh',
    `${before} process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };`,
  );

const invokeWithGh = async (
  root: string,
  env: NodeJS.ProcessEnv,
  bin: string,
  before = '',
): Promise<Result> => {
  const gh = await noGithubHostStub(before);
  try {
    return await invoke(root, {
      ...env,
      ...gh.env,
      PATH: `${bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
    });
  } finally {
    gh.restore();
  }
};

const theOneAttemptTokenDir = async (root: string, runDir: string): Promise<string> => {
  const dirs = await attemptTokenDirs(root, runDir);
  expect(dirs, 'expected exactly one attempt directory').toHaveLength(1);
  return path.join(runDir, 'attempts', dirs[0]!);
};

const addSecondItem = async (root: string) => {
  const plan = path.join(root, 'PLAN.md');
  const line = '- ship runner fixture [runner-owned]\n';
  const second = 'a second runner-owned item';
  await writeFile(
    plan,
    (await readFile(plan, 'utf8')).replace(line, `${line}- ${second} [runner-owned]\n`),
  );
  const configPath = path.join(root, '.claude', 'runner.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
  const items = { ...(config.items as object), [second]: { scope: ['**'] } };
  await writeFile(configPath, JSON.stringify({ ...config, items, maxAttemptsPerRun: 2 }));
};

/** A held attempt releases its record, so the journal is what shows it was taken. */
const expectSecondItemUntouched = async (runDir: string) => {
  const items = (await journalEventsBelow(runDir)).map(({ event }) => event.data?.item);
  expect(items).toContain(ITEM_ID);
  expect(items).not.toContain('2');
};

describe('RP-620 — gate wiring, one round after a completed attempt', () => {
  it('without gate.enabled, no gate process starts; the record and journal are exactly as today', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture();
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(await fileText(rig.marker)).toBe('called');

    const record = await readAttemptRecord(rig.root);
    expect(record).not.toBeNull();
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    expect(record).not.toHaveProperty('gate');

    const allEvents = await journalEventsBelow(rig.runDir);
    expect(allEvents.some(({ event }) => event.kind.startsWith('gate'))).toBe(false);
    expect(allEvents.some(({ event }) => event.kind === 'reviewer-fan-out')).toBe(false);
    // No reviewer agent directory was ever read — the attempt worktree never
    // needed one, and no review worktree exists anywhere under the root's
    // own worktrees directory beyond the attempt's own.
    const worktreeNames = await readdir(path.join(rig.root, '.claude', 'worktrees'));
    expect(worktreeNames).toHaveLength(1);
  });

  it('a completed attempt with gate.enabled:true starts one round for the head the observer verified', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record).not.toBeNull();
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    expect(record).toHaveProperty('gate');
    const gate = record!.gate as Record<string, unknown>;
    expect(gate).toHaveProperty('head');
    expect(gate).toHaveProperty('result');
    expect(gate).toHaveProperty('reason');

    const attemptDir = await theOneAttemptTokenDir(rig.root, rig.runDir);
    const allEvents = await journalEventsBelow(attemptDir);
    expect(
      allEvents.some(({ event }) => event.kind === 'revalidation'),
      'the round reached its revalidation step at all',
    ).toBe(true);
  });

  it('an attempt that does not complete starts no round', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    // A failing DoD check keeps the outcome from ever being 'completed'.
    await writeFile(
      path.join(rig.root, '.claude', 'hooks', 'dod-checks.json'),
      `${JSON.stringify(['node -e "process.exit(1)"'])}\n`,
    );
    await run('git', ['-C', rig.root, 'add', '.claude/hooks/dod-checks.json'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'failing dod'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    // A `checks-failed` outcome already releases the attempt record today
    // (so the item can be retried) — this fixture pins that existing
    // behaviour rather than assuming the record survives. Either way, no
    // `gate` field and no gate-only journal event may appear: a round never
    // starts for an attempt that never reached `completed`.
    const record = await readAttemptRecord(rig.root);
    if (record !== null) {
      expect(record.terminal).not.toMatchObject({ outcome: { outcome: 'completed' } });
      expect(record).not.toHaveProperty('gate');
    }
    const attemptDir = await theOneAttemptTokenDir(rig.root, rig.runDir);
    const allEvents = await journalEventsBelow(attemptDir);
    expect(allEvents.some(({ event }) => event.kind === 'revalidation')).toBe(false);
    expect(allEvents.some(({ event }) => event.kind === 'gate-terminal')).toBe(false);
  });

  it('the branch, pushed without -u, gets its upstream set before the round reaches its own checkout checks', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    // The fixture's own attempt-branch push carries no `-u` — matching
    // `runCliAttempt`'s real push. Confirmed
    // below by reading `branch.<name>.remote` AFTER the run, which an
    // unpushed-upstream branch never has to begin with.
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    const branch = record!.branch as string;
    const attemptDir = await theOneAttemptTokenDir(rig.root, rig.runDir);
    const worktree = path.join(
      rig.root,
      '.claude',
      'worktrees',
      path.basename(record!.worktree as string),
    );

    const upstream = await run('git', ['-C', worktree, 'config', `branch.${branch}.remote`], {
      env: gitEnv(),
    }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
    expect(upstream.stdout.trim(), 'the round wiring must set the branch upstream to origin').toBe(
      'origin',
    );

    // Reaching the revalidation hold rather than holding at
    // gate-round's own `--check` step is itself proof the upstream-missing
    // failure `checkoutIsShippable` would otherwise report never happened.
    const allEvents = await journalEventsBelow(attemptDir);
    expect(allEvents.some(({ event }) => event.kind === 'revalidation')).toBe(true);
    const gate = (record as Record<string, unknown>).gate as Record<string, unknown> | undefined;
    expect(gate?.reason).not.toBe('gate-round-failed');
  });

  it('a worktree dirtied by a DoD check after the outside checks holds the round, without being cleaned', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      gate: { enabled: true },
      dodCommands: [
        DOD_COMMAND,
        "node -e \"require('fs').writeFileSync('dirty-marker.txt', 'dirty')\"",
      ],
    });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const worktree = path.join(
      rig.root,
      '.claude',
      'worktrees',
      path.basename(record!.worktree as string),
    );
    // Never cleaned or reset: the file the DoD check left behind is still
    // there, untracked, exactly as the check left it.
    expect(await fileText(path.join(worktree, 'dirty-marker.txt'))).toBe('dirty');
    const status = await run('git', ['-C', worktree, 'status', '--porcelain'], { env: gitEnv() });
    expect(status.stdout).toContain('dirty-marker.txt');

    const gate = record!.gate as Record<string, unknown>;
    expect(['checkout-dirty', 'gate-worktree-dirty']).toContain(gate.reason);
  });

  it('a head moved by a DoD check after the outside checks holds the round, without being reset', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({
      gate: { enabled: true },
      dodCommands: [DOD_COMMAND, "git commit --allow-empty -m 'moved by a dod check'"],
    });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const worktree = path.join(
      rig.root,
      '.claude',
      'worktrees',
      path.basename(record!.worktree as string),
    );
    const currentHead = (
      await run('git', ['-C', worktree, 'rev-parse', 'HEAD'], { env: gitEnv() })
    ).stdout.trim();
    const pushedHead = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${record!.branch}`], {
        env: gitEnv(),
      })
    ).stdout.trim();
    // Never reset: the local worktree's HEAD is still the moved commit, not
    // the pushed head the round was asked to review.
    expect(currentHead).not.toBe(pushedHead);

    const gate = record!.gate as Record<string, unknown>;
    expect(['checkout-mismatch', 'gate-head-moved']).toContain(gate.reason);
  });

  it('the round gets its own, existing, readable run directory under the attempt directory', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const attemptDir = await theOneAttemptTokenDir(rig.root, rig.runDir);
    const found = await journalEventsBelow(attemptDir);
    const revalidationEntry = found.find(({ event }) => event.kind === 'revalidation');
    expect(
      revalidationEntry,
      'expected a revalidation event under the attempt directory',
    ).toBeDefined();
    const gateRunDir = gateRunDirOf(attemptDir, revalidationEntry!.file);
    expect(gateRunDir).not.toBe(attemptDir);
  });

  it('a hold keeps the attempt terminal completed, journals a gate-terminal event, keeps the record, and still allows hand-back', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.result).toBe('hold');

    const allEvents = await journalEventsBelow(rig.runDir);
    expect(
      allEvents.some(({ event }) => event.kind === 'gate-terminal'),
      'expected a separate gate-terminal journal event, never folded into attempt-terminal',
    ).toBe(true);

    // The record is retained — not released — by the hold.
    expect(await readAttemptRecord(rig.root)).not.toBeNull();

    // A fresh run directory: hand-back writes its own native journal, never
    // the loop's own run-dir (already carries that run's end marker).
    const handBackRunDir = path.join(rig.root, '.claude', 'runs', 'hand-back');
    await mkdir(handBackRunDir, { recursive: true });
    const handBackResult = await new Promise<Result>((resolve) => {
      execFile(
        process.execPath,
        ['.claude/scripts/runner/runner.mjs', 'hand-back', ITEM_ID],
        { cwd: rig.root, env: { ...rig.env, RIG_RUN_DIR: handBackRunDir }, maxBuffer: 256 * 1024 },
        (error, stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
    });
    expect(handBackResult.code, `${handBackResult.stdout}\n${handBackResult.stderr}`).toBe(0);
    expect(await readAttemptRecord(rig.root)).toBeNull();
  });

  it('a ship whose pull requests cannot be read stays completed, opens none and merges nothing', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const prMarker = path.join(rig.root, 'gh-pr-write-called');
    const gh = await stubCommand(
      'gh',
      `if (args[1] === 'create' || args[1] === 'merge') { require('fs').writeFileSync(${JSON.stringify(prMarker)}, 'called'); return { exitCode: 0, stdout: 'https://example.invalid/pr/1\\n' }; } ` +
        "if (args[1] === 'list') return { exitCode: 1, stdout: '[]' }; " +
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n'); return { exitCode: 1 };",
    );
    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.result, JSON.stringify(gate)).toBe('ship');
    expect(gate).not.toHaveProperty('pr');
    const prEvents = (await journalEventsBelow(rig.runDir)).filter(
      ({ event }) => event.kind === 'pull-request',
    );
    expect(prEvents.map(({ event }) => event.data)).toMatchObject([
      { item: ITEM_ID, result: 'hold', reason: 'pr-lookup-failed' },
    ]);
    expect(result.stderr).toMatch(
      new RegExp(`^no pull request for ${ITEM_ID}: pr-lookup-failed: `, 'm'),
    );

    expect(await fileText(prMarker)).toBeNull();
  });

  it("the round's base is the default branch's freshly fetched origin head, not the attempt's starting commit", async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    const promptSeenFile = path.join(rig.root, 'reviewer-prompt-seen.txt');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(
      rig.bin,
      claudeScriptSource({ marker: rig.marker, controlFile, promptSeenFile }),
    );

    const startingHead = (
      await run('git', ['-C', rig.root, 'rev-parse', 'HEAD'], { env: gitEnv() })
    ).stdout.trim();

    // Advance the default branch from an INDEPENDENT clone of `origin` —
    // never the main checkout and never the attempt's own worktree — so
    // `attribution.mjs` reads this move as external (not the attempt's own,
    // which would hold) and `rig.root`'s own local ref to the default
    // branch is left exactly where it was at acquire time. Only the gate
    // round's own fresh fetch, done later from the attempt's worktree,
    // ever learns about this move.
    const otherClone = await mkdtemp(path.join(tmpdir(), 'runner-gate-wiring-other-clone-'));
    roots.push(otherClone);
    await run('git', ['clone', '-q', rig.origin, otherClone], { env: gitEnv() });
    await run('git', ['-C', otherClone, 'config', 'user.name', 'Other clone'], { env: gitEnv() });
    await run('git', ['-C', otherClone, 'config', 'user.email', 'other-clone@example.invalid'], {
      env: gitEnv(),
    });
    await writeFile(path.join(otherClone, 'main-advance.txt'), 'advanced\n', 'utf8');
    await run('git', ['-C', otherClone, 'add', 'main-advance.txt'], { env: gitEnv() });
    await run('git', ['-C', otherClone, 'commit', '-qm', 'advance main'], { env: gitEnv() });
    await run('git', ['-C', otherClone, 'push', 'origin', `HEAD:${rig.originDefault}`], {
      env: gitEnv(),
    });

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const advancedDefaultHead = (
      await run('git', ['--git-dir', rig.origin, 'rev-parse', `refs/heads/${rig.originDefault}`], {
        env: gitEnv(),
      })
    ).stdout.trim();
    expect(advancedDefaultHead).not.toBe(startingHead);

    const prompt = await fileText(promptSeenFile);
    expect(prompt, 'expected the reviewer to have been launched at all').not.toBeNull();
    const match = /merge base with (\S+) in this checkout/.exec(prompt!);
    expect(match, prompt!).not.toBeNull();
    const seenBase = match![1];
    expect(seenBase).toMatch(/^[0-9a-f]{40}$/);
    expect(seenBase).toBe(advancedDefaultHead);
    expect(seenBase).not.toBe(startingHead);
  });

  it('a round that answers stop (reviewer processes left behind) stops the runner before the next item', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    // Two runner-owned items, so "stops before the next item" is observable.
    await writeFile(
      path.join(rig.root, 'PLAN.md'),
      '## Agent queue\n- ship runner fixture [runner-owned]\n' +
        '- a second runner-owned item [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    const configured = JSON.parse(
      await readFile(path.join(rig.root, '.claude', 'runner.json'), 'utf8'),
    ) as Record<string, unknown>;
    (configured as { items: Record<string, unknown> }).items = {
      'ship runner fixture': { scope: ['**'] },
      'a second runner-owned item': { scope: ['**'] },
    };
    configured.maxAttemptsPerRun = 2;
    await writeFile(
      path.join(rig.root, '.claude', 'runner.json'),
      JSON.stringify(configured),
      'utf8',
    );
    await run('git', ['-C', rig.root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'two items'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ hang: true }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    // A capture file of a test running beside this one, newer than the reviewer's own.
    const neighbour = path.join(tmpdir(), `check-run-${process.pid}-abcdef-stdout.tmp`);
    await writeFile(neighbour, 'neighbour', 'utf8');
    roots.push(neighbour);
    await utimes(neighbour, new Date(), new Date(Date.now() + 3_600_000));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(await readFile(neighbour, 'utf8')).toBe('neighbour');
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.result).toBe('hold');
    expect(String(gate.reason)).toMatch(/survivor/);

    await expectSecondItemUntouched(rig.runDir);
  }, 30_000);

  it('a PLAN.md item holds with a named reason before any reviewer starts', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.result).toBe('hold');
    expect(gate.reason).toBe('revalidation');

    // No reviewer ever ran: no `.claude/agents` directory was read from a
    // review worktree, and no `reviewer-fan-out` decision was journalled.
    const attemptDir = await theOneAttemptTokenDir(rig.root, rig.runDir);
    const allEvents = await journalEventsBelow(attemptDir);
    expect(allEvents.some(({ event }) => event.kind === 'reviewer-fan-out')).toBe(false);
    const worktreeNames = await readdir(path.join(rig.root, '.claude', 'worktrees'));
    // Only the attempt's own worktree — no review worktree was ever added.
    expect(worktreeNames).toHaveLength(1);
  });

  it('the kill switch stops the runner before the round starts', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    await writeFile(
      path.join(rig.root, 'PLAN.md'),
      '## Agent queue\n- ship runner fixture [runner-owned]\n' +
        '- a second runner-owned item [runner-owned]\n\n## Operator queue\n',
      'utf8',
    );
    const configured = JSON.parse(
      await readFile(path.join(rig.root, '.claude', 'runner.json'), 'utf8'),
    ) as Record<string, unknown>;
    configured.items = {
      'ship runner fixture': { scope: ['**'] },
      'a second runner-owned item': { scope: ['**'] },
    };
    configured.maxAttemptsPerRun = 2;
    await writeFile(
      path.join(rig.root, '.claude', 'runner.json'),
      JSON.stringify(configured),
      'utf8',
    );
    await run('git', ['-C', rig.root, 'add', '.'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'two items'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

    // The brake, armed as part of the attempt session's own last act — so it
    // is in place by the time the wiring checks it, right after the
    // attempt completes, before it would start the round.
    const stopFlagDir = path.join(rig.root, 'home', '.claude');
    const stopFlagPath = path.join(stopFlagDir, '__PROJECT_NAME__-loop-STOP');
    const source = claudeScriptSource({ marker: rig.marker }).split('\n');
    const armIndex = source.findIndex((line) =>
      line.includes('writeFileSync(' + JSON.stringify(rig.marker)),
    );
    source.splice(
      armIndex,
      0,
      `  mkdirSync(${JSON.stringify(stopFlagDir)}, { recursive: true });`,
      `  writeFileSync(${JSON.stringify(stopFlagPath)}, '');`,
    );
    await installClaude(rig.bin, source.join('\n'));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    // No round ran at all: the kill switch, checked before the round starts,
    // never let the wiring reach `runGateRound`.
    expect(record).not.toHaveProperty('gate');

    await expectSecondItemUntouched(rig.runDir);
  });

  it('a completed attempt that asks the runner to stop starts no round', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    // The outside check leaves the run journal read-only, so the finished
    // attempt cannot be journalled and answers `completed` with `stop`.
    const journalFile = path.join(rig.runDir, 'events.jsonl');
    await writeFile(
      path.join(rig.root, '.claude', 'hooks', 'dod-checks.json'),
      `${JSON.stringify([`chmod 444 '${journalFile}'`])}\n`,
    );
    await run('git', ['-C', rig.root, 'add', '.claude/hooks/dod-checks.json'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'read-only journal'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    await invokeWithGh(rig.root, rig.env, rig.bin);

    expect((await stat(journalFile)).mode & 0o777).toBe(0o444);
    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    expect(record).not.toHaveProperty('gate');
  });

  it("the upstream-setting git call the round's wiring adds is bounded by the shared git timeout constant", async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true } });
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const realGit = (await run('which', ['git'])).stdout.trim();
    const gitBinDir = path.join(rig.root, 'git-bin');
    await mkdir(gitBinDir);
    // Passes every call through to the real git unchanged, except a
    // `branch --set-upstream-to=...` call, which this slice's own wiring is
    // the only call site that can ever make (no other existing git call in
    // runner.mjs sets an upstream) — that one hangs forever, so the test can
    // tell a bounded timeout from an unbounded wait.
    await writeFile(
      path.join(gitBinDir, 'git'),
      `#!${process.execPath}\n` +
        `import { spawnSync } from 'node:child_process';\n` +
        `const argv = process.argv.slice(2);\n` +
        `const isSetUpstream = argv.some((a) => a.startsWith('--set-upstream-to'));\n` +
        `if (isSetUpstream) {\n` +
        `  setTimeout(() => {}, 60000);\n` +
        `} else {\n` +
        `  const result = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' });\n` +
        `  process.exit(result.status ?? 1);\n` +
        `}\n`,
      'utf8',
    );
    await chmod(path.join(gitBinDir, 'git'), 0o755);

    const started = Date.now();
    const result = await invokeWithGh(
      rig.root,
      { ...rig.env, RIG_GIT_CHILD_TIMEOUT_MS: '3000' },
      `${gitBinDir}${path.delimiter}${rig.bin}`,
    );
    const elapsedMs = Date.now() - started;
    // The same signal every other gate test in this file uses: the CLI
    // completes, even though one attempt's own gate round hit a bounded,
    // failed git call — it must never be what makes the WHOLE invocation
    // hang or exit abnormally.
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(
      elapsedMs,
      'a bounded git call should fail within a few seconds, not hang for the full 60s the stub sleeps',
    ).toBeLessThan(15_000);
  }, 30_000);
});

/** A clearly-invalid pid on every platform this suite runs on. */
const DEAD_PID = 2147483647;

/** The record as a runner leaves it when it dies during the round. */
const craftInterruptedGate = async (root: string) => {
  const before = await readAttemptRecord(root);
  const runDir = (before!.gate as Record<string, unknown>).runDir as string;
  const crafted = {
    ...before,
    gate: { running: true, runDir, runnerPid: DEAD_PID, reviewerPid: DEAD_PID },
  };
  await writeFile(attemptRecordPath(root), JSON.stringify(crafted), 'utf8');
  return { before, runDir };
};

const runHandBack = (root: string, env: NodeJS.ProcessEnv, runDir: string): Promise<Result> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ['.claude/scripts/runner/runner.mjs', 'hand-back', ITEM_ID],
      { cwd: root, env: { ...env, RIG_RUN_DIR: runDir }, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

describe('RP-620 — a runner that died during a gate round', () => {
  it('hand-back refuses while gate.running is true, naming the gate round, and changes nothing', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    await craftInterruptedGate(rig.root);
    const running = await readAttemptRecord(rig.root);
    const handBackRunDir = path.join(rig.root, '.claude', 'runs', 'hand-back-refused');
    await mkdir(handBackRunDir, { recursive: true });
    for (const gate of [running!.gate, null, [], 'running', { running: false }]) {
      const crafted = JSON.stringify({ ...running, gate });
      await writeFile(attemptRecordPath(rig.root), crafted, 'utf8');
      const refused = await runHandBack(rig.root, rig.env, handBackRunDir);
      expect(refused.code, crafted).not.toBe(0);
      expect(refused.stderr).toContain(`the gate round of ${ITEM_ID} has not been closed`);
      expect(await fileText(attemptRecordPath(rig.root))).toBe(crafted);
    }
  });

  it('a completed record with a dead reviewer pid makes the next start stop, leaving the reason in the record and journal', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const first = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0);

    const { before, runDir } = await craftInterruptedGate(rig.root);
    const token = (before as { token: string }).token;

    // A fresh run directory for the second start — the first run's own
    // already carries its end marker, which refuses a second record.
    const secondRunDir = path.join(rig.root, '.claude', 'runs', 'cli-2');
    await mkdir(secondRunDir, { recursive: true });
    const second = await invokeWithGh(rig.root, { ...rig.env, RIG_RUN_DIR: secondRunDir }, rig.bin);
    expect(second.code, `${second.stdout}\n${second.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record).not.toBeNull();
    expect(record!.gate).toEqual({
      round: null,
      head: null,
      result: 'hold',
      reason: 'gate-interrupted',
      runDir,
    });
    expect(record!.terminal).toEqual(before!.terminal);

    const allEvents = await journalEventsBelow(secondRunDir);
    const gateTerminal = allEvents.find(({ event }) => event.kind === 'gate-terminal');
    expect(gateTerminal, 'expected a gate-terminal event recording the interruption').toBeDefined();
    expect(gateTerminal!.event.data).toMatchObject({
      item: ITEM_ID,
      token,
      result: 'hold',
      reason: 'gate-interrupted',
      runDir,
    });

    // Rule 12's last sentence: once this has run, hand-back is accepted as
    // today — the same path the existing "a hold..." test already proves.
    const handBackRunDir = path.join(rig.root, '.claude', 'runs', 'hand-back-after-interrupt');
    await mkdir(handBackRunDir, { recursive: true });
    const handBackResult = await runHandBack(rig.root, rig.env, handBackRunDir);
    expect(handBackResult.code, `${handBackResult.stdout}\n${handBackResult.stderr}`).toBe(0);
    expect(await readAttemptRecord(rig.root)).toBeNull();
  });
});

describe('RP-620 — a held round starts one fix session, then re-rounds the new head', () => {
  it('HOLD then SHIP runs exactly one fix session, counts two rounds for the branch, and ends with gate.result ship, terminal completed', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    const fixMarker = path.join(rig.root, 'fix-session-called');
    const changeFile = 'fix-change.txt';
    await writeFile(
      controlFile,
      JSON.stringify({
        reviewerSequence: ['HOLD', 'SHIP'],
        blockers: [{ rule: 'x', note: 'found by the fixture' }],
        fixSession: { marker: fixMarker, changeFile },
      }),
      'utf8',
    );
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    expect(await fileText(fixMarker), 'expected the fix session to have run').not.toBeNull();

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.result).toBe('ship');

    const branch = record!.branch as string;
    expect(gateRoundsFor({ branch, projectRoot: rig.root })).toBe(2);
  });

  it('the fix session gets its own run directory under the attempt directory, its own check-run result, and the unattended flag is off afterwards', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    const fixMarker = path.join(rig.root, 'fix-session-called');
    const changeFile = 'fix-change.txt';
    await writeFile(
      controlFile,
      JSON.stringify({
        reviewerSequence: ['HOLD', 'SHIP'],
        blockers: [{ rule: 'x', note: 'found by the fixture' }],
        fixSession: { marker: fixMarker, changeFile },
      }),
      'utf8',
    );
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const attemptDir = await theOneAttemptTokenDir(rig.root, rig.runDir);
    // Excludes `attemptDir` itself — the attempt session's own top-level
    // journal, never a round's or a fix's own subdirectory.
    const dirs = (await runDirsBelow(attemptDir)).filter((d) => d !== attemptDir);
    for (const dir of dirs) expect(dir.startsWith(`${attemptDir}${path.sep}`)).toBe(true);

    // A round's own directory is `<attemptDir>/gate/round-<id>` exactly — a
    // reviewer's own launch nests one level deeper, under that same round
    // directory (`.../round-<id>/reviews/<id>`), so matching on "contains
    // /gate/" alone would wrongly count a reviewer launch as a second round.
    const isRoundDir = (d: string) =>
      path.basename(path.dirname(d)) === 'gate' && path.basename(d).startsWith('round-');
    const roundDirs = dirs.filter(isRoundDir);
    // Two gate rounds: round 1 (hold) and round 2 (ship).
    expect(roundDirs).toHaveLength(2);

    // A directory that sits inside neither round's own tree — the fix
    // session's own, never a reviewer launch's.
    const insideAnyRound = (d: string) => roundDirs.some((r) => d.startsWith(`${r}${path.sep}`));
    const fixCandidateDirs = dirs.filter((d) => !isRoundDir(d) && !insideAnyRound(d));
    expect(fixCandidateDirs.length).toBeGreaterThanOrEqual(1);

    const found = await journalEventsBelow(attemptDir);
    const fixCheckResult = found.find(
      ({ file, event }) =>
        fixCandidateDirs.includes(path.dirname(file)) && event.kind === 'check-result',
    );
    expect(
      fixCheckResult,
      'expected the fix session to have its own check-run result, outside both gate rounds',
    ).toBeDefined();

    expect(readUnattended(rig.env)).toEqual({ on: false });
  });

  it('a fix that pushes a file outside the item scope ends the attempt as hold with the scope reason, and starts no second round', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    // Narrow the declared scope to exactly what the FIRST session touches,
    // so a file the FIX session pushes outside it is refused.
    const runnerConfigPath = path.join(rig.root, '.claude', 'runner.json');
    const configured = JSON.parse(await readFile(runnerConfigPath, 'utf8')) as Record<
      string,
      unknown
    >;
    (configured as { items: Record<string, unknown> }).items = {
      'ship runner fixture': { scope: ['PLAN.md', 'runner-change.txt', 'baseline.txt'] },
    };
    await writeFile(runnerConfigPath, JSON.stringify(configured), 'utf8');
    await run('git', ['-C', rig.root, 'add', '.claude/runner.json'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'narrow scope'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });

    const controlFile = path.join(rig.root, 'gate-control.json');
    const fixMarker = path.join(rig.root, 'fix-session-called');
    const outOfScopeFile = 'out-of-scope.txt';
    await writeFile(
      controlFile,
      JSON.stringify({
        reviewerSequence: ['HOLD', 'SHIP'],
        blockers: [{ rule: 'x', note: 'found by the fixture' }],
        fixSession: { marker: fixMarker, outOfScopeFile },
      }),
      'utf8',
    );
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    expect(await fileText(fixMarker), 'expected the fix session to have run').not.toBeNull();

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({
      outcome: { outcome: 'hold', reason: 'diff-out-of-scope' },
    });

    const branch = record!.branch as string;
    expect(gateRoundsFor({ branch, projectRoot: rig.root })).toBe(1); // no second round

    const ends = (await journalEventsBelow(rig.runDir))
      .filter(({ event }) => event.kind === 'attempt-terminal')
      .map(({ event }) => [event.data?.session, event.data?.outcome]);
    expect(ends).toEqual([
      [1, 'completed'],
      [2, 'hold'],
    ]);

    // The kept record neither stops a later start nor lets the item be taken again.
    const laterRunDir = path.join(rig.root, '.claude', 'runs', 'cli-later');
    await mkdir(laterRunDir, { recursive: true });
    const later = await invokeWithGh(rig.root, { ...rig.env, RIG_RUN_DIR: laterRunDir }, rig.bin);
    expect(later.code, `${later.stdout}\n${later.stderr}`).toBe(0);
    const laterEvents = await journalEventsBelow(laterRunDir);
    expect(laterEvents.filter(({ event }) => event.kind === 'attempt-terminal')).toEqual([]);
    expect(await readAttemptRecord(rig.root)).toEqual(record);

    const handBackRunDir = path.join(rig.root, '.claude', 'runs', 'hand-back-held-fix');
    await mkdir(handBackRunDir, { recursive: true });
    const handBackResult = await runHandBack(rig.root, rig.env, handBackRunDir);
    expect(handBackResult.code, `${handBackResult.stdout}\n${handBackResult.stderr}`).toBe(0);
    expect(await readAttemptRecord(rig.root)).toBeNull();
  });

  it('a runner that died during a fix session is recovered: its flag is cleared and the record released', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(
      controlFile,
      JSON.stringify({
        reviewerSequence: ['HOLD', 'SHIP'],
        blockers: [{ rule: 'x', note: 'found by the fixture' }],
        fixSession: { changeFile: 'fix-change.txt' },
      }),
      'utf8',
    );
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));
    const first = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0);

    const { terminal, terminalJournaled, ...open } = (await readAttemptRecord(rig.root))!;
    expect([terminal, terminalJournaled, open.session]).toEqual([expect.anything(), true, 2]);
    const crafted = {
      ...open,
      registration: { ...(open.registration as object), checkRunPid: DEAD_PID },
    };
    await writeFile(attemptRecordPath(rig.root), JSON.stringify(crafted), 'utf8');
    const flagEnv = { ...rig.env, CLAUDE_PROJECT_DIR: open.worktree as string };
    onTestFinished(() => clearUnattended(flagEnv));
    writeUnattended(open.flagIntent as object, flagEnv);
    expect(readUnattended(flagEnv).on).toBe(true);

    const secondRunDir = path.join(rig.root, '.claude', 'runs', 'cli-2');
    await mkdir(secondRunDir, { recursive: true });
    const second = await invokeWithGh(rig.root, { ...rig.env, RIG_RUN_DIR: secondRunDir }, rig.bin);
    expect(second.code, `${second.stdout}\n${second.stderr}`).toBe(0);

    expect(readUnattended(flagEnv).on).toBe(false);
    expect(await readAttemptRecord(rig.root)).toBeNull();
    const end = (await journalEventsBelow(secondRunDir)).find(
      ({ event }) => event.kind === 'attempt-terminal',
    );
    expect(end?.event.data).toMatchObject({ item: ITEM_ID, session: 2, outcome: 'interrupted' });
  });

  it('a fix that changes nothing holds as fix-no-effect, the record stays completed, and hand-back still works', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    const fixMarker = path.join(rig.root, 'fix-session-called');
    await writeFile(
      controlFile,
      JSON.stringify({
        reviewerSequence: ['HOLD', 'SHIP'],
        blockers: [{ rule: 'x', note: 'found by the fixture' }],
        fixSession: { marker: fixMarker }, // no changeFile/outOfScopeFile: a no-op fix
      }),
      'utf8',
    );
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    expect(await fileText(fixMarker), 'expected the fix session to have run').not.toBeNull();

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });

    const allEvents = await journalEventsBelow(rig.runDir);
    const fixNoEffect = allEvents.find(({ event }) => event.data?.reason === 'fix-no-effect');
    expect(fixNoEffect, JSON.stringify(allEvents)).toBeDefined();

    const branch = record!.branch as string;
    expect(gateRoundsFor({ branch, projectRoot: rig.root })).toBe(1); // no second round

    const handBackRunDir = path.join(rig.root, '.claude', 'runs', 'hand-back-fix');
    await mkdir(handBackRunDir, { recursive: true });
    const handBackResult = await runHandBack(rig.root, rig.env, handBackRunDir);
    expect(handBackResult.code, `${handBackResult.stdout}\n${handBackResult.stderr}`).toBe(0);
    expect(await readAttemptRecord(rig.root)).toBeNull();
  });

  it('a fix session that cannot be prepared stops the runner and says why', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    const blockers = [{ rule: 'x', note: 'found by the fixture' }];
    await writeFile(controlFile, JSON.stringify({ verdict: 'HOLD', blockers }), 'utf8');
    // The reviewer leaves a file where the fix session's directory belongs.
    const source = claudeScriptSource({ marker: rig.marker, controlFile }).replace(
      'const role = argv[agentIdx + 1];',
      (line) =>
        `${line}\n  const attemptsDir = ${JSON.stringify(path.join(rig.runDir, 'attempts'))};\n` +
        "  for (const dir of readdirSync(attemptsDir)) writeFileSync(path.join(attemptsDir, dir, 'fix-1'), '');",
    );
    await installClaude(rig.bin, source);

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);

    expect(result.stderr).toMatch(/^gate loop stopped: .*EEXIST/m);
    const record = (await readAttemptRecord(rig.root))!;
    expect(record.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    expect(record).not.toHaveProperty('session');
  });

  const expectNoFixAfter = async (
    stopLines: (rig: Awaited<ReturnType<typeof fixture>>) => string[],
    reason = 'reviewer-hold',
  ) => {
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    const fixMarker = path.join(rig.root, 'fix-session-called');
    const changeFile = 'fix-change.txt';
    await writeFile(
      controlFile,
      JSON.stringify({
        verdict: 'HOLD',
        blockers: [{ rule: 'x', note: 'found by the fixture' }],
        fixSession: { marker: fixMarker, changeFile },
      }),
      'utf8',
    );
    const source = claudeScriptSource({ marker: rig.marker, controlFile }).split('\n');
    const roleLineIndex = source.findIndex((line) =>
      line.includes('const role = argv[agentIdx + 1];'),
    );
    expect(roleLineIndex).toBeGreaterThan(-1);
    source.splice(roleLineIndex + 1, 0, ...stopLines(rig));
    await installClaude(rig.bin, source.join('\n'));

    const result = await invokeWithGh(rig.root, rig.env, rig.bin);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    expect(await fileText(fixMarker)).toBeNull(); // no fix session ever started

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.reason).toBe(reason);

    const branch = record!.branch as string;
    expect(gateRoundsFor({ branch, projectRoot: rig.root })).toBe(1);
  };

  it('a runner script changed while a reviewer runs starts no fix session', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    await expectNoFixAfter((rig) => {
      const script = path.join(rig.root, '.claude', 'scripts', 'check-run.mjs');
      return [`  writeFileSync(${JSON.stringify(script)}, '\\n', { flag: 'a' });`];
    }, 'runner-scripts-changed');
  });

  it('the kill switch set while a reviewer runs starts no fix session', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    await expectNoFixAfter((rig) => {
      const dir = path.join(rig.root, 'home', '.claude');
      return [
        `  mkdirSync(${JSON.stringify(dir)}, { recursive: true });`,
        `  writeFileSync(${JSON.stringify(path.join(dir, '__PROJECT_NAME__-loop-STOP'))}, '');`,
      ];
    });
  });

  it('a failed deploy recorded while a reviewer runs starts no fix session', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    await expectNoFixAfter((rig) => [
      `  writeFileSync(${JSON.stringify(path.join(rig.runDir, 'state.json'))}, JSON.stringify({ lastDeployVerdict: 'REGRESSION' }));`,
    ]);
  });
});

/** `gh` with no open pull request at first; after `create` it lists one at the branch's real head. */
const prTrackingGhSource = ({
  root,
  counterFile,
  createMarker,
  prNumber = 42,
  conclusion,
  listedHead,
}: {
  root: string;
  counterFile: string;
  createMarker: string;
  prNumber?: number;
  conclusion?: string;
  listedHead?: string;
}): string =>
  [
    "const fs = require('fs');",
    "const cp = require('child_process');",
    `const ended = ${JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion }] })};`,
    `const reviewed = () => cp.execFileSync('git', ['-C', ${JSON.stringify(root)}, 'for-each-ref', '--format=%(objectname)', 'refs/heads/runner'], { encoding: 'utf8' }).trim();`,
    "if (args[0] === 'api' && args[1].includes('/check-runs?') && args[1].includes(reviewed())) return { exitCode: 0, stdout: JSON.stringify(ended) };",
    "if (args[0] === 'api') {",
    "  process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');",
    '  return { exitCode: 1 };',
    '}',
    "if (args[0] === 'pr' && process.env.GIT_WORK_TREE) return { exitCode: 1 };",
    "if (args[0] === 'pr' && args[1] === 'list') {",
    '  let n = 0;',
    `  try { n = parseInt(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8'), 10) || 0; } catch {}`,
    `  fs.writeFileSync(${JSON.stringify(counterFile)}, String(n + 1));`,
    "  if (n === 0) return { exitCode: 0, stdout: '[]' };",
    "  const headIdx = args.indexOf('--head');",
    "  const branch = headIdx !== -1 ? args[headIdx + 1] : '';",
    "  let sha = '';",
    '  try {',
    `    sha = cp.execFileSync('git', ['-C', ${JSON.stringify(root)}, 'rev-parse', 'refs/heads/' + branch], { encoding: 'utf8' }).trim();`,
    '  } catch {}',
    `  return { exitCode: 0, stdout: JSON.stringify([{ number: ${prNumber}, url: 'https://example.invalid/pr/${prNumber}', headRefOid: ${listedHead === undefined ? 'sha' : JSON.stringify(listedHead)} }]) };`,
    '}',
    "if (args[0] === 'pr' && args[1] === 'create') {",
    `  fs.writeFileSync(${JSON.stringify(createMarker)}, JSON.stringify(args));`,
    "  return { exitCode: 0, stdout: 'https://example.invalid/pr/999\\n' };",
    '}',
    "process.stderr.write('unexpected gh invocation in the pr-tracking stub: ' + args.join(' ') + '\\n');",
    'return { exitCode: 1 };',
  ].join('\n');

describe('after SHIP, the runner opens a pull request', () => {
  it('a SHIP gate round opens a PR: gate.pr gains number/url (from the second lookup, not from create), and the journal gets one pull-request event', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));

    const counterFile = path.join(rig.root, 'gh-pr-list-count');
    const createMarker = path.join(rig.root, 'gh-pr-create-args.json');
    const gh = await stubCommand(
      'gh',
      prTrackingGhSource({ root: rig.root, counterFile, createMarker, prNumber: 42 }),
    );

    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        GIT_WORK_TREE: rig.root,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown>;
    expect(gate.result, JSON.stringify(gate)).toBe('ship');
    expect(gate.pr).toEqual({ number: 42, url: 'https://example.invalid/pr/42' });
    expect(gate).not.toHaveProperty('checks');

    const args = JSON.parse((await fileText(createMarker)) ?? '[]') as string[];
    expect(args[args.indexOf('--title') + 1]).toBe(`${ITEM_ID}: ship runner fixture`);
    expect(await fileText(args[args.indexOf('--body-file') + 1] ?? '')).toContain(
      '\nReviewers: prose-reviewer.\n',
    );

    const allEvents = await journalEventsBelow(rig.runDir);
    const prEvents = allEvents.filter(({ event }) => event.kind === 'pull-request');
    expect(prEvents, JSON.stringify(allEvents.map(({ event }) => event.kind))).toHaveLength(1);
    expect(prEvents[0]!.event.data).toMatchObject({
      item: ITEM_ID,
      result: 'opened',
      number: 42,
      url: 'https://example.invalid/pr/42',
    });
  });

  it('journals the pull request even when the attempt record cannot take it', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate: true });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));
    const source = prTrackingGhSource({
      root: rig.root,
      counterFile: path.join(rig.root, 'gh-pr-list-count'),
      createMarker: path.join(rig.root, 'gh-pr-create-args.json'),
      prNumber: 42,
    });
    const breakRecord = `if (args[0] === 'pr' && args[1] === 'create') require('fs').writeFileSync(${JSON.stringify(attemptRecordPath(rig.root))}, '{');`;
    const result = await invokeWithGh(rig.root, rig.env, rig.bin, `${breakRecord}\n${source}`);

    expect(result.stderr).toMatch(/^pull request step stopped: /m);
    const events = (await journalEventsBelow(rig.runDir)).filter(
      ({ event }) => event.kind === 'pull-request',
    );
    expect(events.map(({ event }) => event.data)).toMatchObject([
      { item: ITEM_ID, result: 'opened', number: 42 },
    ]);
  });

  /** Runs `effect` in the coverage step, the last one of a round, and answers the pull-request event. */
  const pullRequestAfter = async (
    effect: (rig: Awaited<ReturnType<typeof fixture>>) => string,
    secondItem = false,
    gateResult = 'ship',
    openPullRequests: Array<Record<string, unknown>> = [],
  ) => {
    const rig = await fixture({
      gate: { enabled: true, requiredChecks: ['ci'], checkWaitS: 1 },
      stubRevalidate: true,
    });
    if (secondItem) await addSecondItem(rig.root);
    const scripts = path.join(rig.root, '.claude', 'scripts');
    await cp(path.join(scripts, 'verdict.mjs'), path.join(scripts, 'verdict-real.mjs'));
    await writeFile(
      path.join(scripts, 'verdict.mjs'),
      [
        "import { execFileSync } from 'node:child_process';",
        "import { appendFileSync } from 'node:fs';",
        `const git = (...args) => execFileSync('git', ['-C', ${JSON.stringify(rig.root)}, ...args], { encoding: 'utf8' }).trim();`,
        `if (process.argv[2] === 'coverage') { ${effect(rig)} }`,
        `execFileSync(process.execPath, [${JSON.stringify(path.join(scripts, 'verdict-real.mjs'))}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
      ].join('\n'),
    );
    await run('git', ['-C', rig.root, 'add', '.claude', 'PLAN.md'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'commit', '-qm', 'effect'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));
    const result = await invokeWithGh(
      rig.root,
      rig.env,
      rig.bin,
      `if (args[0] === 'pr' && args[1] === 'list') return { exitCode: 0, stdout: ${JSON.stringify(JSON.stringify(openPullRequests))} };`,
    );
    const record = (await readAttemptRecord(rig.root))!;
    expect((record.gate as { result: string }).result, result.stderr).toBe(gateResult);
    expect(record.gate).not.toHaveProperty('pr');
    expect(record.gate).not.toHaveProperty('checks');
    const events = (await journalEventsBelow(rig.runDir))
      .filter(({ event }) => event.kind === 'pull-request')
      .map(({ event }) => event.data);
    if (secondItem) await expectSecondItemUntouched(rig.runDir);
    return { events, stderr: result.stderr };
  };

  it('opens nothing when the branch moved on origin after the round', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { events } = await pullRequestAfter(
      () =>
        "const ref = git('ls-remote', 'origin', 'refs/heads/runner/*').split('\\t')[1]; git('push', '-qf', 'origin', 'HEAD:' + ref);",
    );
    expect(events).toMatchObject([{ item: ITEM_ID, result: 'hold', reason: 'pr-head-changed' }]);
  });

  it('journals an open pull request at another head, and keeps it out of the attempt record', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const other = { number: 42, url: 'https://example.invalid/pr/42', headRefOid: 'e'.repeat(40) };
    const { events } = await pullRequestAfter(() => '', false, 'ship', [other]);
    expect(events).toMatchObject([
      { item: ITEM_ID, result: 'hold', reason: 'pr-head-changed', number: 42 },
    ]);
  });

  it('the kill switch set after the round still lets the pull request open, and starts no further item', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { events } = await pullRequestAfter((rig) => {
      const dir = path.join(rig.root, 'home', '.claude');
      return `const { mkdirSync, writeFileSync } = await import('node:fs'); mkdirSync(${JSON.stringify(dir)}, { recursive: true }); writeFileSync(${JSON.stringify(path.join(dir, '__PROJECT_NAME__-loop-STOP'))}, '');`;
    }, true);
    // `gh pr create` ran and failed in the stub, so the step got past the switch.
    expect(events).toMatchObject([{ item: ITEM_ID, result: 'hold', reason: 'pr-create-failed' }]);
  });

  it('opens nothing when a runner script changed during the round', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { events } = await pullRequestAfter(
      (rig) =>
        `appendFileSync(${JSON.stringify(path.join(rig.root, '.claude', 'scripts', 'runner', 'open-pr.mjs'))}, '\\n');`,
      true,
      'hold',
    );
    expect(events).toEqual([]);
  });

  it('stops and says why when the step itself fails', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { events, stderr } = await pullRequestAfter(
      (rig) =>
        `const { mkdirSync, readdirSync } = await import('node:fs'); const attempts = ${JSON.stringify(path.join(rig.runDir, 'attempts'))}; mkdirSync(attempts + '/' + readdirSync(attempts)[0] + '/pull-request.md');`,
      true,
    );
    expect(events).toEqual([]);
    expect(stderr).toMatch(/^pull request step stopped: .*EISDIR/m);
  });

  const runWithCheck = async (conclusion: string, listedHead?: string) => {
    const gate = { enabled: true, requiredChecks: ['ci'], checkWaitS: 1 };
    const rig = await fixture({ gate, stubRevalidate: true });
    await addSecondItem(rig.root);
    await run('git', ['-C', rig.root, 'commit', '-qam', 'two items'], { env: gitEnv() });
    await run('git', ['-C', rig.root, 'push', 'origin', 'HEAD'], { env: gitEnv() });
    const controlFile = path.join(rig.root, 'gate-control.json');
    await writeFile(controlFile, JSON.stringify({ verdict: 'SHIP' }), 'utf8');
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));
    const createMarker = path.join(rig.root, 'gh-pr-create-args.json');
    const gh = await stubCommand(
      'gh',
      prTrackingGhSource({
        root: rig.root,
        counterFile: path.join(rig.root, 'gh-pr-list-count'),
        createMarker,
        conclusion,
        listedHead,
      }),
    );
    try {
      const result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    } finally {
      gh.restore();
    }
    const args = JSON.parse((await fileText(createMarker)) ?? '[]') as string[];
    expect(await fileText(args[args.indexOf('--body-file') + 1] ?? '')).toContain(
      '\nRequired checks (ci) ',
    );
    const checks = (await journalEventsBelow(rig.runDir))
      .filter(({ event }) => event.kind === 'pull-request-checks')
      .map(({ event }) => event.data);
    return { rig, checks, record: (await readAttemptRecord(rig.root))! };
  };

  it('a red required check is recorded on the attempt and stops the runner before the next item', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { rig, checks, record } = await runWithCheck('failure');
    expect(checks).toMatchObject([{ item: ITEM_ID, result: 'red', checks: ['ci'] }]);
    expect(record.gate).toMatchObject({
      result: 'ship',
      pr: { number: 42 },
      checks: { result: 'red', checks: ['ci'] },
    });
    await expectSecondItemUntouched(rig.runDir);
  });

  it('the checks of a pull request at another head are not awaited', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { rig, checks, record } = await runWithCheck('success', 'e'.repeat(40));
    expect(checks).toEqual([]);
    expect(record.gate).not.toHaveProperty('pr');
    const events = (await journalEventsBelow(rig.runDir)).filter(
      ({ event }) => event.kind === 'pull-request',
    );
    expect(events[0]!.event.data).toMatchObject({
      result: 'hold',
      reason: 'pr-head-changed',
      number: 42,
    });
  });

  it('green required checks let the runner take the next item', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const { rig, checks, record } = await runWithCheck('success');
    expect(checks[0]).toMatchObject({ item: ITEM_ID, result: 'green' });
    expect(record.gate).toMatchObject({ checks: { result: 'green' } });
    const items = (await journalEventsBelow(rig.runDir)).map(({ event }) => event.data?.item);
    expect(items).toContain('2');
  });

  it('gate.enabled absent: gh is never asked about a pull request at all, not even a list', async (ctx) => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture();
    await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));

    const createMarker = path.join(rig.root, 'gh-pr-create-args.json');
    const listMarker = path.join(rig.root, 'gh-pr-list-called');
    const gh = await stubCommand(
      'gh',
      [
        "const fs = require('fs');",
        "if (args[0] === 'pr' && args[1] === 'create') {",
        `  fs.writeFileSync(${JSON.stringify(createMarker)}, JSON.stringify(args));`,
        '  return { exitCode: 0, stdout: "https://example.invalid/pr/1\\n" };',
        '}',
        "if (args[0] === 'pr' && args[1] === 'list') {",
        `  fs.writeFileSync(${JSON.stringify(listMarker)}, 'called');`,
        "  return { exitCode: 0, stdout: '[]' };",
        '}',
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');",
        'return { exitCode: 1 };',
      ].join('\n'),
    );

    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record).not.toHaveProperty('gate');
    expect(await fileText(createMarker)).toBeNull();
    expect(await fileText(listMarker)).toBeNull();
  });

  const expectNoCreateCall = async (
    ctx: Parameters<typeof skipUnless>[0],
    configure: (rig: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
    stubRevalidate = false,
  ): Promise<void> => {
    skipUnless(ctx, onlyOnDarwin().ok, onlyOnDarwin().reason);
    const rig = await fixture({ gate: { enabled: true }, stubRevalidate });
    await configure(rig);

    const createMarker = path.join(rig.root, 'gh-pr-create-args.json');
    const gh = await stubCommand(
      'gh',
      [
        "const fs = require('fs');",
        "if (args[0] === 'pr' && args[1] === 'create') {",
        `  fs.writeFileSync(${JSON.stringify(createMarker)}, JSON.stringify(args));`,
        '  return { exitCode: 0, stdout: "https://example.invalid/pr/1\\n" };',
        '}',
        "if (args[0] === 'pr' && args[1] === 'list') return { exitCode: 0, stdout: '[]' };",
        "process.stderr.write('none of the git remotes configured for this repository point to a known GitHub host\\n');",
        'return { exitCode: 1 };',
      ].join('\n'),
    );

    let result: Result;
    try {
      result = await invoke(rig.root, {
        ...rig.env,
        ...gh.env,
        PATH: `${rig.bin}${path.delimiter}${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
    } finally {
      gh.restore();
    }
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const record = await readAttemptRecord(rig.root);
    expect(record!.terminal).toMatchObject({ outcome: { outcome: 'completed' } });
    const gate = record!.gate as Record<string, unknown> | undefined;
    expect(gate?.result).not.toBe('ship');
    expect(gate).not.toHaveProperty('pr');
    expect(await fileText(createMarker)).toBeNull();
  };

  it('a hold at revalidation, before any reviewer ever runs: never calls gh pr create, and the record gets no pr field', async (ctx) => {
    await expectNoCreateCall(ctx, async (rig) => {
      await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker }));
    });
  });

  it('a reviewer hold whose one fix changes nothing (fix-no-effect), never reaching ship: never calls gh pr create, and the record gets no pr field', async (ctx) => {
    await expectNoCreateCall(
      ctx,
      async (rig) => {
        const controlFile = path.join(rig.root, 'gate-control.json');
        await writeFile(
          controlFile,
          JSON.stringify({
            reviewerSequence: ['HOLD', 'SHIP'],
            blockers: [{ rule: 'x', note: 'found by the fixture' }],
          }),
          'utf8',
        );
        await installClaude(rig.bin, claudeScriptSource({ marker: rig.marker, controlFile }));
      },
      true,
    );
  });
});
