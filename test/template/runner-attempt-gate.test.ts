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
    });
    expect(path.dirname(gateRunDir)).toBe(path.join(attemptDir, 'gate'));
    expect(existsSync(gateRunDir)).toBe(true);
    expect(JSON.parse(readFileSync(path.join(gateRunDir, 'result.json'), 'utf8'))).toEqual(ship);
    const gate = { round: 1, head: HEAD, result: 'ship', reason: 'ship', runDir: gateRunDir };
    expect(recorded).toEqual([gate]);
    expect(events).toEqual([{ kind: 'gate-terminal', data: { item: 'RP-1', ...gate } }]);
    expect(steps).toEqual(['record', 'event']);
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
    expect(recorded[0]).toMatchObject({
      result: answer.result,
      reason: answer.reason,
      round: answer.round,
    });
  });

  it('the kill switch stops the runner before anything starts or is written', async () => {
    expect(await gateAttempt(input(), ports({ brakeIsOn: () => true }))).toEqual({ stop: true });
    expect([calls, rounds, recorded, events]).toEqual([[], [], [], []]);
  });

  it.each([[undefined], [null], ['a'.repeat(39)], ['A'.repeat(40)], ['main']])(
    'holds when the verified head is %j',
    async (head) => {
      expect(await gateAttempt(input({ head }), ports())).toEqual({ stop: false });
      expect([calls, rounds]).toEqual([[], []]);
      expect(recorded).toEqual([
        { round: null, head: null, result: 'hold', reason: 'gate-head-unreadable', runDir: null },
      ]);
    },
  );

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

  it('accepts 64-digit commit ids', async () => {
    const long = 'c'.repeat(64);
    const git = (args: string[]) => ({ status: 0, stdout: args[0] === 'rev-parse' ? long : '' });
    await gateAttempt(input({ head: long }), ports({ git }));
    expect(rounds[0]).toMatchObject({ head: long, base: long });
  });

  it('a round that throws is a hold, with the message cleaned and kept', async () => {
    const runGateRound = async () => {
      throw new Error('broke\u001b[31m here');
    };
    expect(await gateAttempt(input(), ports({ runGateRound }))).toEqual({ stop: false });
    expect(recorded[0]).toMatchObject({ round: null, result: 'hold', reason: 'gate-round-error' });
    const saved = readFileSync(path.join(String(recorded[0]!.runDir), 'result.json'), 'utf8');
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

  it('a run directory that cannot be made is a hold, and no round starts', async () => {
    const file = path.join(attemptDir, 'gate');
    writeFileSync(file, 'in the way');
    expect(await gateAttempt(input(), ports())).toEqual({ stop: false });
    expect(rounds).toEqual([]);
    expect(recorded[0]).toMatchObject({ result: 'hold', reason: 'gate-round-error', runDir: null });
  });
});
