import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/** The step between a completed attempt and its gate round, with every port faked. */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { gateAttempt } = await import(
  pathToFileURL(
    path.join(repoRoot, 'templates/agent-os/universal/.claude/scripts/runner/attempt-gate.mjs'),
  ).href
);

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const BRANCH = 'runner/RP-1-abc';
const GIT_CALLS = [
  ['fetch', '--no-tags', 'origin', `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`],
  ['branch', `--set-upstream-to=origin/${BRANCH}`, BRANCH],
  ['fetch', '--no-tags', 'origin', 'refs/heads/main'],
  ['rev-parse', '--verify', 'FETCH_HEAD'],
];

type Json = Record<string, unknown>;
let attemptDir: string;
let calls: string[][];
let steps: string[];
let events: Json[];
let recorded: Json[];
let rounds: Json[];

beforeEach(() => {
  attemptDir = mkdtempSync(path.join(tmpdir(), 'attempt-gate-'));
  calls = [];
  steps = [];
  events = [];
  recorded = [];
  rounds = [];
});
afterEach(() => removeFixture(attemptDir));

const ship = { result: 'ship', reason: 'ship', round: 1, blockers: [], usage: [] };
const input = (extra: Json = {}): Json => ({
  item: 'RP-1',
  itemText: 'the item',
  branch: BRANCH,
  worktree: '/w',
  attemptDir,
  defaultBranch: 'main',
  configPath: '/c/runner.json',
  config: { gate: { enabled: true } },
  head: HEAD,
  ...extra,
});
const ports = (extra: Json = {}): Json => ({
  brakeIsOn: () => false,
  git: (args: string[], cwd: string) => {
    expect(cwd).toBe('/w');
    calls.push(args);
    return { status: 0, stdout: args[0] === 'rev-parse' ? `${BASE}\n` : '' };
  },
  runGateRound: async (params: Json) => {
    rounds.push(params);
    return ship;
  },
  verifyScripts: () => ({ ok: true }),
  recordGate: (gate: Json) => {
    steps.push('record');
    recorded.push(gate);
  },
  recordEvent: async (event: Json) => {
    steps.push('event');
    events.push(event);
  },
  ...extra,
});
const failing = (index: number, answer: Json) => ({
  git: (args: string[]) => {
    calls.push(args);
    return calls.length === index + 1
      ? answer
      : { status: 0, stdout: args[0] === 'rev-parse' ? BASE : '' };
  },
});

describe('gateAttempt', () => {
  it('prepares the branch, then runs one round against the fetched default branch', async () => {
    expect(await gateAttempt(input(), ports())).toEqual({ stop: false });
    expect(calls).toEqual(GIT_CALLS);
    expect(rounds).toHaveLength(1);
    const { gateRunDir, ...rest } = rounds[0] as { gateRunDir: string };
    expect(rest).toEqual({
      repoRoot: '/w',
      item: 'RP-1',
      itemText: 'the item',
      branch: BRANCH,
      base: BASE,
      head: HEAD,
      config: { gate: { enabled: true } },
      configPath: '/c/runner.json',
      onReviewer: expect.any(Function),
    });
    expect(path.dirname(gateRunDir)).toBe(path.join(attemptDir, 'gate'));
    expect(existsSync(gateRunDir)).toBe(true);
    expect(JSON.parse(readFileSync(path.join(gateRunDir, 'result.json'), 'utf8'))).toEqual(ship);
    // Rule A.1: a running marker, recorded before `runGateRound` is ever
    // called, naming the round's own directory and no reviewer yet.
    const running = {
      running: true,
      runDir: gateRunDir,
      runnerPid: process.pid,
      reviewerPid: null,
    };
    const gate = { round: 1, head: HEAD, result: 'ship', reason: 'ship', runDir: gateRunDir };
    expect(recorded).toEqual([running, gate]);
    expect(events).toEqual([{ kind: 'gate-terminal', data: { item: 'RP-1', ...gate } }]);
    expect(steps).toEqual(['record', 'record', 'event']);
  });

  it('gives every round its own run directory', async () => {
    await gateAttempt(input(), ports());
    await gateAttempt(input(), ports());
    expect(new Set(rounds.map((round) => round.gateRunDir)).size).toBe(2);
  });

  it.each([
    [{ result: 'hold', reason: 'reviewer-survivors', round: 2, stop: true }, true],
    [{ result: 'incomplete', reason: 'reviewer-incomplete', round: 3 }, false],
  ])('records %j and answers stop %s', async (answer, stop) => {
    const round = { runGateRound: async () => answer };
    expect(await gateAttempt(input(), ports(round))).toEqual({ stop });
    expect(recorded[0]).toMatchObject({ running: true, reviewerPid: null });
    expect(recorded[1]).toMatchObject({
      result: answer.result,
      reason: answer.reason,
      round: answer.round,
    });
  });

  it('a runner script changed during the round turns any answer into a stop', async () => {
    const answers: Json[] = [];
    const onAnswer = (answer: Json) => answers.push(answer);
    const verifyScripts = () => ({ ok: rounds.length === 0 });
    expect(await gateAttempt(input(), ports({ onAnswer, verifyScripts }))).toEqual({ stop: true });
    expect(recorded[1]).toMatchObject({
      result: 'hold',
      reason: 'runner-scripts-changed',
      round: 1,
    });
    expect(answers).toMatchObject([{ reason: 'runner-scripts-changed', stop: true }]);
  });

  it('a round that already stops the runner keeps its own reason', async () => {
    const answer = { result: 'hold', reason: 'reviewer-survivors', round: 2, stop: true };
    const changed = { runGateRound: async () => answer, verifyScripts: () => ({ ok: false }) };
    expect(await gateAttempt(input(), ports(changed))).toEqual({ stop: true });
    expect(recorded[1]).toMatchObject({ reason: 'reviewer-survivors' });
  });

  it('the kill switch stops the runner before anything starts or is written', async () => {
    expect(await gateAttempt(input(), ports({ brakeIsOn: () => true }))).toEqual({ stop: true });
    expect([calls, rounds, recorded, events]).toEqual([[], [], [], []]);
  });

  const DIGITS = '0123456789abcdef';
  it.each([
    [undefined],
    [null],
    ['main'],
    ['A'.repeat(40)],
    [`${'a'.repeat(39)}g`],
    [`g${'a'.repeat(39)}`],
    [`${'a'.repeat(63)}g`],
    ['a'.repeat(39)],
    ['a'.repeat(41)],
    ['a'.repeat(63)],
    ['a'.repeat(65)],
  ])('holds when the verified head is %j', async (head) => {
    expect(await gateAttempt(input({ head }), ports())).toEqual({ stop: false });
    expect([calls, rounds]).toEqual([[], []]);
    expect(recorded).toEqual([
      { round: null, head: null, result: 'hold', reason: 'gate-head-unreadable', runDir: null },
    ]);
  });

  it.each([
    ['the branch cannot be fetched', 0, { status: 1, stdout: '' }, 'gate-upstream-failed'],
    ['the upstream cannot be set', 1, { status: null, stdout: '' }, 'gate-upstream-failed'],
    ['the default branch cannot be fetched', 2, { status: 1, stdout: '' }, 'gate-base-unreadable'],
    ['the base cannot be read', 3, { status: 1, stdout: BASE }, 'gate-base-unreadable'],
    ['the base is not a commit id', 3, { status: 0, stdout: 'main' }, 'gate-base-unreadable'],
    ['the base is in capitals', 3, { status: 0, stdout: 'B'.repeat(40) }, 'gate-base-unreadable'],
  ])('holds when %s', async (_name, index, answer, reason) => {
    expect(await gateAttempt(input(), ports(failing(index, answer)))).toEqual({ stop: false });
    expect(calls).toEqual(GIT_CALLS.slice(0, index + 1));
    expect(rounds).toEqual([]);
    const gate = { round: null, head: HEAD, result: 'hold', reason, runDir: null };
    expect(recorded).toEqual([gate]);
    expect(events).toEqual([{ kind: 'gate-terminal', data: { item: 'RP-1', ...gate } }]);
  });

  it.each([
    ['40', `${DIGITS}${DIGITS}01234567`],
    ['64', DIGITS.repeat(4)],
  ])('accepts a commit id of %s digits', async (_name, long) => {
    const git = (args: string[]) => ({ status: 0, stdout: args[0] === 'rev-parse' ? long : '' });
    await gateAttempt(input({ head: long }), ports({ git }));
    expect(rounds[0]).toMatchObject({ head: long, base: long });
  });

  it('a round that throws is a hold, with the message cleaned and kept', async () => {
    const runGateRound = async () => {
      throw new Error('broke\u001b[31m here');
    };
    expect(await gateAttempt(input(), ports({ runGateRound }))).toEqual({ stop: false });
    expect(recorded[0]).toMatchObject({ running: true, reviewerPid: null });
    expect(recorded[1]).toMatchObject({ round: null, result: 'hold', reason: 'gate-round-error' });
    const saved = readFileSync(path.join(String(recorded[1]!.runDir), 'result.json'), 'utf8');
    expect(JSON.parse(saved).message).toContain('broke');
    expect(saved).not.toContain('\\u001b');
  });

  it.each([
    [
      'recordGate',
      {
        recordGate: () => {
          throw new Error('disk');
        },
      },
    ],
    [
      'recordEvent',
      {
        recordEvent: async () => {
          throw new Error('disk');
        },
      },
    ],
  ])('stops the runner when %s fails', async (_name, broken) => {
    expect(await gateAttempt(input(), ports(broken))).toEqual({ stop: true });
  });

  it('when the pre-round running marker fails, runGateRound is never called', async () => {
    const recordGate = () => {
      throw new Error('disk');
    };
    expect(await gateAttempt(input(), ports({ recordGate }))).toEqual({ stop: true });
    expect(rounds).toEqual([]);
  });

  describe('the onReviewer callback passed to runGateRound', () => {
    it("calls recordGate with the running marker and the given reviewerPid, for 'starting', a pid, and null", async () => {
      let gateRunDir = '';
      const runGateRound = async (params: Json & { onReviewer: (value: unknown) => void }) => {
        gateRunDir = params.gateRunDir as string;
        params.onReviewer('starting');
        params.onReviewer(4321);
        params.onReviewer(null);
        return ship;
      };
      await gateAttempt(input(), ports({ runGateRound }));
      expect(recorded).toEqual([
        { running: true, runDir: gateRunDir, runnerPid: process.pid, reviewerPid: null },
        { running: true, runDir: gateRunDir, runnerPid: process.pid, reviewerPid: 'starting' },
        { running: true, runDir: gateRunDir, runnerPid: process.pid, reviewerPid: 4321 },
        { running: true, runDir: gateRunDir, runnerPid: process.pid, reviewerPid: null },
        { round: 1, head: HEAD, result: 'ship', reason: 'ship', runDir: gateRunDir },
      ]);
    });

    it('rethrows when recordGate throws for it', async () => {
      let caught: unknown = null;
      let calls = 0;
      const recordGate = (gate: Json) => {
        calls += 1;
        recorded.push(gate);
        if (calls === 2) throw new Error('disk');
      };
      const runGateRound = async (params: Json & { onReviewer: (value: unknown) => void }) => {
        try {
          params.onReviewer('starting');
        } catch (error) {
          caught = error;
        }
        return ship;
      };
      await gateAttempt(input(), ports({ recordGate, runGateRound }));
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('disk');
    });
  });

  it('a run directory that cannot be made is a hold, and no round starts', async () => {
    const file = path.join(attemptDir, 'gate');
    writeFileSync(file, 'in the way');
    expect(await gateAttempt(input(), ports())).toEqual({ stop: false });
    expect(rounds).toEqual([]);
    expect(recorded[0]).toMatchObject({ result: 'hold', reason: 'gate-round-error', runDir: null });
  });
});
