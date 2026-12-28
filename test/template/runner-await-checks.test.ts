import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/** `runner/await-checks.mjs`: the wait for the required checks of one commit. Ports are fakes. */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const moduleUrl = pathToFileURL(
  path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/runner/await-checks.mjs'),
).href;

const HEAD = 'a'.repeat(40);
type Run = { name: string; status: string; conclusion: string | null };
type Answer = { status: number; stdout: string; stderr: string; timedOut?: boolean };

const done = (conclusion: string, name = 'ci'): Run => ({ name, status: 'completed', conclusion });
const running: Run = { name: 'ci', status: 'in_progress', conclusion: null };
const answer = (runs: Run[], total = runs.length): Answer => ({
  status: 0,
  stdout: JSON.stringify({ total_count: total, check_runs: runs }),
  stderr: '',
});

/** `polls[n]` answers the nth look at a check; the last one repeats. The clock moves only in `sleep`. */
const wait = async (
  polls: Record<string, Answer[]>,
  { waitS = 100, brakeAt = Infinity }: { waitS?: number; brakeAt?: number } = {},
) => {
  const { awaitChecks } = (await import(moduleUrl)) as {
    awaitChecks: (ctx: object, ports: object) => Promise<unknown>;
  };
  let clock = 1_000;
  let looks = 0;
  const calls: string[][] = [];
  const slept: number[] = [];
  const result = await awaitChecks(
    { head: HEAD, names: Object.keys(polls), waitS },
    {
      gh: async (args: string[]) => {
        calls.push(args);
        const name = Object.keys(polls).find((known) =>
          args[1]!.includes(`check_name=${encodeURIComponent(known)}&`),
        )!;
        const list = polls[name]!;
        return list.length > 1 ? list.shift() : list[0];
      },
      brakeIsOn: () => (looks += 1) > brakeAt,
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
      },
    },
  );
  return { result, calls, slept };
};

describe('awaitChecks', () => {
  it('asks for each named check of the exact commit and ends when all are green', async () => {
    const { result, calls, slept } = await wait({
      ci: [answer([running]), answer([done('success')])],
      'e2e & more': [answer([done('success', 'e2e & more')])],
    });
    expect(result).toEqual({ result: 'green' });
    const url = (name: string) =>
      `repos/{owner}/{repo}/commits/${HEAD}/check-runs?check_name=${name}&per_page=100`;
    expect(calls).toEqual(
      ['ci', 'e2e%20%26%20more', 'ci', 'e2e%20%26%20more'].map((name) => ['api', url(name)]),
    );
    expect(slept).toEqual([30_000]);
  });

  it.each(['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure'])(
    'a check that ended as %s is red at once, a green rerun beside it or not',
    async (conclusion) => {
      const { result, slept } = await wait({
        ci: [answer([done('success'), done(conclusion)])],
        e2e: [answer([])],
      });
      expect(result).toEqual({ result: 'red', checks: ['ci'] });
      expect(slept).toEqual([]);
    },
  );

  it.each<[string, Answer]>([
    ['not registered', answer([])],
    ['only skipped', answer([done('skipped')])],
    ['only neutral', answer([done('neutral')])],
    ['still running beside a green one', answer([done('success'), running])],
    ['of another name', answer([done('success', 'CI')])],
    ['one of more runs than were listed', answer([done('success')], 2)],
    ['a failed call', { ...answer([done('success')]), status: 1 }],
    ['a timed-out call', { ...answer([done('success')]), timedOut: true }],
    ['not JSON', { status: 0, stdout: 'x', stderr: '' }],
    ['no list', { status: 0, stdout: '{"total_count":0}', stderr: '' }],
    ['null', { status: 0, stdout: 'null', stderr: '' }],
    [
      'a list of nothing',
      { status: 0, stdout: '{"total_count":1,"check_runs":[null]}', stderr: '' },
    ],
  ])('a check that is %s is never green, and the wait ends on time', async (_name, reply) => {
    const { result, slept } = await wait({
      ok: [answer([done('success', 'ok')])],
      ci: [reply],
    });
    expect(result).toEqual({ result: 'timeout', checks: ['ci'] });
    expect(slept).toEqual([30_000, 30_000, 30_000, 10_000]);
  });

  it('a skipped run beside a green one does not hide it', async () => {
    const { result } = await wait({ ci: [answer([done('skipped'), done('success')])] });
    expect(result).toEqual({ result: 'green' });
  });

  it('the kill switch ends the wait before the next look', async () => {
    const { result, calls } = await wait({ ci: [answer([running])] }, { brakeAt: 2 });
    expect(result).toEqual({ result: 'kill-switch', checks: ['ci'] });
    expect(calls).toHaveLength(2);
  });

  it('the kill switch set before the first look asks nothing and names every check', async () => {
    const { result, calls } = await wait({ ci: [answer([])], e2e: [answer([])] }, { brakeAt: 0 });
    expect(result).toEqual({ result: 'kill-switch', checks: ['ci', 'e2e'] });
    expect(calls).toEqual([]);
  });
});
