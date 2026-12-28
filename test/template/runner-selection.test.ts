import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G12–G13 — runner-owned PLAN entries, runner selection and stops.
 *
 * Required runner surface:
 * - `selectRunnerItems({ adapter, selectOptions }, { selectNext })` lists the
 *   adapter, considers only runner-owned entries, calls core selection with a
 *   copy whose `runner-owned` label is removed, and returns the original ticket;
 * - `preAttemptStop({ candidates }, { brakeIsOn, readRunState, stopConditionOf })`
 *   returns a stop before any attempt when the brake, a deployment regression,
 *   or unreadable run state is present;
 * - `main(argv, deps)` refuses win32 before it selects or spawns an attempt.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'scripts');
const planModuleUrl = pathToFileURL(path.join(scriptsDir, 'queue', 'plan-md.mjs')).href;
const coreModuleUrl = pathToFileURL(path.join(scriptsDir, 'queue', 'core.mjs')).href;
const runStateModuleUrl = pathToFileURL(path.join(scriptsDir, 'run-state.mjs')).href;
const runnerModuleUrl = pathToFileURL(path.join(scriptsDir, 'runner', 'runner.mjs')).href;

const loadPlan = () => import(planModuleUrl);
const loadCore = () => import(coreModuleUrl);
const loadRunState = () => import(runStateModuleUrl);
const loadRunner = () => import(runnerModuleUrl);

describe('RP-619 G12 — PLAN marker', () => {
  it('parses [runner-owned] as a label while stripping it from the displayed title', async () => {
    const { parsePlan } = await loadPlan();

    expect(parsePlan('## Agent queue\n- [runner-owned] dispatch the preview\n')).toEqual([
      expect.objectContaining({
        id: '1',
        labels: ['runner-owned'],
        title: 'dispatch the preview',
      }),
    ]);
  });

  it('keeps a runner-owned PLAN item out of legacy selectNext', async () => {
    const [{ parsePlan }, { selectNext }] = await Promise.all([loadPlan(), loadCore()]);
    const tickets = parsePlan('## Agent queue\n- [runner-owned] dispatch the preview\n');

    const selection = selectNext(tickets, {});

    expect(selection.ticket).toBeNull();
    expect(selection.skipped).toEqual([
      expect.objectContaining({ id: '1', causes: expect.arrayContaining(['runner-owned']) }),
    ]);
  });
});

describe('RP-619 G13 — runner selection', () => {
  it('offers only runner-owned items through core selection with that ownership label stripped, preserving the original ticket and every other filter', async () => {
    const [{ selectRunnerItems }, { selectNext }] = await Promise.all([loadRunner(), loadCore()]);
    const offered = {
      id: 'RP-619-run',
      labels: ['runner-owned'],
      state: 'open',
      tier: 'normal',
      blockedBy: [],
      triage: false,
    };
    const inProgress = { ...offered, id: 'RP-619-busy', state: 'in-progress' };
    const unrelated = { ...offered, id: 'RP-619-other', labels: [] };
    const seen: Array<{ labels: string[]; id: string }> = [];

    const result = await selectRunnerItems(
      { adapter: { listEligible: () => [offered, inProgress, unrelated] }, selectOptions: {} },
      {
        selectNext: (tickets: Array<{ id: string; labels: string[] }>, options: object) => {
          seen.push(...tickets.map((ticket) => ({ id: ticket.id, labels: ticket.labels })));
          return selectNext(tickets, options);
        },
      },
    );

    expect(seen).toEqual([
      { id: 'RP-619-run', labels: [] },
      { id: 'RP-619-busy', labels: [] },
    ]);
    expect(result.ticket).toBe(offered);
    expect(offered.labels).toEqual(['runner-owned']);
    expect(result.skipped).toEqual([
      expect.objectContaining({
        id: 'RP-619-busy',
        causes: expect.arrayContaining(['in-progress']),
      }),
    ]);
  });

  it('stops before an attempt when the brake is set, the last deploy regressed, or run state cannot be read', async () => {
    const { preAttemptStop } = await loadRunner();
    const stopConditionOf = (inputs: { killSwitch?: boolean; lastDeployVerdict?: string }) => {
      if (inputs.killSwitch) return { kind: 'kill-switch' };
      if (inputs.lastDeployVerdict === 'REGRESSION') return { kind: 'runtime-regression' };
      return null;
    };
    const cases = [
      {
        name: 'brake',
        brakeIsOn: () => true,
        readRunState: () => ({ lastDeployVerdict: null }),
        expected: 'kill-switch',
      },
      {
        name: 'regression',
        brakeIsOn: () => false,
        readRunState: () => ({ lastDeployVerdict: 'REGRESSION' }),
        expected: 'runtime-regression',
      },
      {
        name: 'unreadable state',
        brakeIsOn: () => false,
        readRunState: () => {
          throw new Error('state unreadable');
        },
        expected: 'run-state-unreadable',
      },
    ];

    for (const row of cases) {
      const result = await preAttemptStop(
        { candidates: 1 },
        { brakeIsOn: row.brakeIsOn, readRunState: row.readRunState, stopConditionOf },
      );
      expect(result, row.name).toEqual(expect.objectContaining({ kind: row.expected }));
    }
  });

  it('keeps a live brake set even when stale persisted state says its kill switch is false', async () => {
    const [{ preAttemptStop }, { stopConditionOf }] = await Promise.all([loadRunner(), loadCore()]);

    const result = await preAttemptStop(
      { candidates: 1 },
      {
        brakeIsOn: () => true,
        readRunState: () => ({ killSwitch: false, lastDeployVerdict: null }),
        stopConditionOf,
      },
    );

    expect(result).toEqual(expect.objectContaining({ kind: 'kill-switch' }));
  });

  it('fails closed before an attempt when stopInputsOf rejects malformed persisted run state', async () => {
    const [{ preAttemptStop }, { stopConditionOf }, { stopInputsOf }] = await Promise.all([
      loadRunner(),
      loadCore(),
      loadRunState(),
    ]);

    const result = await preAttemptStop(
      { candidates: 1 },
      {
        brakeIsOn: () => false,
        readRunState: () => stopInputsOf({ lastDeployVerdict: { forged: 'REGRESSION' } }),
        stopConditionOf,
      },
    );

    expect(result).toEqual(
      expect.objectContaining({ kind: 'run-state-unreadable', success: false }),
    );
  });

  it('refuses win32 with an explicit reason before any attempt can start', async () => {
    const { main } = await loadRunner();
    let attempts = 0;
    let printed = '';

    const result = await main([], {
      platform: 'win32',
      print: (line: string) => {
        printed += line;
      },
      runLoop: () => {
        attempts += 1;
      },
    });

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'win32-unsupported' }));
    expect(printed).toMatch(/macOS|win32/i);
    expect(attempts).toBe(0);
  });

  it.each([
    ['linux', 'arm64'],
    ['freebsd', 'x64'],
  ])(
    'refuses %s %s before any attempt can start, naming what is supported',
    async (platform, arch) => {
      const { main } = await loadRunner();
      let printed = '';
      const result = await main([], {
        platform,
        arch,
        lsof: '/usr/bin/lsof',
        print: (line: string) => {
          printed += line;
        },
      });
      expect(result).toEqual({ ok: false, reason: 'platform-unsupported' });
      expect(printed).toContain('macOS and Linux x64');
      expect(printed).toContain(`not ${platform} ${arch}`);
    },
  );

  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'x64'],
  ])('lets %s %s through', async (platform, arch) => {
    const { main } = await loadRunner();
    expect(await main([], { platform, arch, lsof: '/usr/bin/lsof' })).toEqual({ ok: true });
  });

  it('refuses a host without lsof, naming it, before any attempt can start', async () => {
    const { main } = await loadRunner();
    let printed = '';
    const result = await main([], {
      platform: 'darwin',
      lsof: null,
      print: (line: string) => {
        printed += line;
      },
    });
    expect(result).toEqual({ ok: false, reason: 'lsof-missing' });
    expect(printed).toContain('lsof');
  });

  it('finds lsof only at an absolute path that exists', async () => {
    const { lsofPath } = await import(pathToFileURL(path.join(scriptsDir, 'lib', 'lsof.mjs')).href);
    expect(lsofPath([path.join(repoRoot, 'no-such-lsof')])).toBeNull();
    expect(lsofPath([path.join(repoRoot, 'no-such-lsof'), process.execPath])).toBe(
      process.execPath,
    );
    expect(existsSync('package.json')).toBe(true); // the test's own working directory
    expect(lsofPath(['package.json'])).toBeNull();
  });

  it.each([
    ['is refused when no lsof path exists', false],
    ['goes on when one does', true],
  ])('the command itself %s', async (_name, found) => {
    const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const real = fs.existsSync;
      fs.existsSync = (p) => (/lsof$/.test(p) ? ${found} : real(p));
      syncBuiltinESMExports();`;
    const cwd = mkdtempSync(path.join(tmpdir(), 'rp694-')); // no repository, so it ends either way
    try {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          `data:text/javascript,${encodeURIComponent(preload)}`,
          path.join(scriptsDir, 'runner', 'runner.mjs'),
        ],
        {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr.includes('rig runner: not a sandbox')).toBe(found);
      expect(result.stderr.startsWith('runner needs lsof')).toBe(!found);
    } finally {
      await removeFixture(cwd);
    }
  });
});
