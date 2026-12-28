import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `runner/gate-loop.mjs`: a held gate round starts one fix session, then a new
 * round reviews the new head. Every port is a hand-written fake.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const moduleUrl = pathToFileURL(path.join(runnerDir, 'gate-loop.mjs')).href;
const load = () =>
  import(moduleUrl) as Promise<{
    gateLoop: (
      ctx: { head: string; itemText: string; branch: string },
      ports: {
        runRound: (input: { head: string }) => Promise<{ stop: boolean; answer: Answer }>;
        mayContinue: () => Promise<boolean>;
        buildFixPrompt: (blockers: unknown[]) => Promise<string> | string;
        runFix: (input: { prompt: string; number: number }) => Promise<FixResult>;
        recordHold: (input: {
          reason: string;
          head: string;
          round: unknown;
        }) => Promise<void> | void;
      },
    ) => Promise<{
      stop: boolean;
      result?: FixResult;
      error?: Error;
      // RP-620 slice 5a: present exactly when the last round shipped.
      answer?: Answer;
      head?: string;
    }>;
  }>;

type Answer = {
  result: 'ship' | 'hold' | 'incomplete';
  reason: string;
  blockers?: unknown[];
  round: { number: number; max: number } | null;
};
type FixResult = {
  outcome: string;
  reason?: string;
  stop: boolean;
  verifiedHead?: string | null;
};

const CTX = { head: 'h'.repeat(40), itemText: 'do the thing', branch: 'runner/rp-620-example' };

/** A string whose UTF-8 byte length is exactly `n`, containing a 4-byte emoji. */
const stringOfByteLength = (n: number): string => `${'x'.repeat(n - 4)}😀`;

/** Records every call, in order, across every port — the one source of truth for ordering/counts. */
type Call = { port: string; args: unknown };
const recorder = () => {
  const calls: Call[] = [];
  return {
    calls,
    record: (port: string, args: unknown) => calls.push({ port, args }),
    countOf: (port: string) => calls.filter((c) => c.port === port).length,
  };
};

const shipAnswer = (): Answer => ({ result: 'ship', reason: 'ship', round: { number: 1, max: 3 } });
const incompleteAnswer = (): Answer => ({
  result: 'incomplete',
  reason: 'reviewer-incomplete',
  round: { number: 1, max: 3 },
});
const holdAnswer = (reason: string, round: Answer['round'] = { number: 1, max: 3 }): Answer => ({
  result: 'hold',
  reason,
  round,
});
const reviewerHold = (
  round: Answer['round'],
  blockers: unknown[] = [{ rule: 'x', note: 'found', role: 'code-reviewer' }],
): Answer => ({ result: 'hold', reason: 'reviewer-hold', blockers, round });

/** A full port set; every field here is overridable per test via `overrides`. */
const ports = (
  rec: ReturnType<typeof recorder>,
  overrides: Partial<{
    runRound: (input: { head: string }) => Promise<{ stop: boolean; answer: Answer }>;
    mayContinue: () => Promise<boolean>;
    buildFixPrompt: (blockers: unknown[]) => Promise<string> | string;
    runFix: (input: { prompt: string; number: number }) => Promise<FixResult>;
    recordHold: (input: { reason: string; head: string; round: unknown }) => Promise<void> | void;
  }> = {},
) => ({
  runRound: async (input: { head: string }) => {
    rec.record('runRound', input);
    return overrides.runRound ? overrides.runRound(input) : { stop: false, answer: shipAnswer() };
  },
  mayContinue: async () => {
    rec.record('mayContinue', undefined);
    return overrides.mayContinue ? overrides.mayContinue() : true;
  },
  buildFixPrompt: async (blockers: unknown[]) => {
    rec.record('buildFixPrompt', blockers);
    return overrides.buildFixPrompt ? overrides.buildFixPrompt(blockers) : 'fix prompt';
  },
  runFix: async (input: { prompt: string; number: number }) => {
    rec.record('runFix', input);
    return overrides.runFix
      ? overrides.runFix(input)
      : { outcome: 'completed', stop: false, verifiedHead: 'd'.repeat(40) };
  },
  recordHold: async (input: { reason: string; head: string; round: unknown }) => {
    rec.record('recordHold', input);
    return overrides.recordHold ? overrides.recordHold(input) : undefined;
  },
});

describe('gateLoop: no fix on ship, incomplete, or a non-reviewer-hold', () => {
  // RP-620 slice 5a: on `ship`, the result also carries the round's own
  // `answer` and `head`, so the caller can open a PR — every other ending
  // here carries neither (see the dedicated describe block further below).
  it.each<[string, Answer, { stop: boolean; answer?: Answer; head?: string }]>([
    ['ship', shipAnswer(), { stop: false, answer: shipAnswer(), head: CTX.head }],
    ['incomplete (reviewer-incomplete)', incompleteAnswer(), { stop: false }],
    ['hold: gate-round-cap', holdAnswer('gate-round-cap'), { stop: false }],
    ['hold: duplicate-work', holdAnswer('duplicate-work'), { stop: false }],
    ['hold: gate-config-changed', holdAnswer('gate-config-changed'), { stop: false }],
    ['hold: checkout-dirty', holdAnswer('checkout-dirty'), { stop: false }],
    // reviewer-stale is deliberately adjacent to reviewer-hold in spelling and
    // origin (both come out of gate-round's own per-reviewer loop) — a naive
    // `reason.includes('reviewer')` check would wrongly start a fix here.
    ['hold: reviewer-stale', holdAnswer('reviewer-stale'), { stop: false }],
  ])(
    '%s never starts a fix, never asks mayContinue, and ends with the expected result',
    async (_name, answer, expected) => {
      const { gateLoop } = await load();
      const rec = recorder();
      const result = await gateLoop(
        CTX,
        ports(rec, { runRound: async () => ({ stop: false, answer }) }),
      );

      expect(result).toEqual(expected);
      expect(rec.countOf('mayContinue')).toBe(0);
      expect(rec.countOf('buildFixPrompt')).toBe(0);
      expect(rec.countOf('runFix')).toBe(0);
      expect(rec.countOf('recordHold')).toBe(0);
      expect(rec.countOf('runRound')).toBe(1);
    },
  );
});

describe("gateLoop: RP-620 slice 5a — ship carries the round's own answer and head; every other ending carries neither", () => {
  it("ship on the very first round: result has exactly that round's own answer and the original head", async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const result = await gateLoop(
      CTX,
      ports(rec, { runRound: async () => ({ stop: false, answer: shipAnswer() }) }),
    );

    expect(Object.hasOwn(result, 'answer')).toBe(true);
    expect(Object.hasOwn(result, 'head')).toBe(true);
    expect(result.answer).toEqual(shipAnswer());
    expect(result.head).toBe(CTX.head);
  });

  it("ship after one fix: head is the fix's own verifiedHead, never the original ctx.head", async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const newHead = 'c'.repeat(40);
    let roundCall = 0;
    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => {
          roundCall += 1;
          return roundCall === 1
            ? { stop: false, answer: reviewerHold({ number: 1, max: 3 }) }
            : { stop: false, answer: shipAnswer() };
        },
        runFix: async () => ({ outcome: 'completed', stop: false, verifiedHead: newHead }),
      }),
    );

    expect(result.head).toBe(newHead);
    expect(result.answer).toEqual(shipAnswer());
  });

  it.each<[string, Answer]>([
    ['incomplete', incompleteAnswer()],
    ['hold: gate-round-cap', holdAnswer('gate-round-cap')],
    [
      'hold: reviewer-hold, unfixable because the round cap is already spent',
      reviewerHold({ number: 3, max: 3 }),
    ],
  ])(
    '%s never carries answer or head at all — the keys are truly absent, not merely undefined',
    async (_name, answer) => {
      const { gateLoop } = await load();
      const rec = recorder();
      const result = await gateLoop(
        CTX,
        ports(rec, { runRound: async () => ({ stop: false, answer }) }),
      );

      expect(Object.hasOwn(result, 'answer')).toBe(false);
      expect(Object.hasOwn(result, 'head')).toBe(false);
    },
  );
});

describe('gateLoop: a round stop:true wins over reviewer-hold with room left to fix', () => {
  it('reviewer-hold with round.number < round.max, but the round itself says stop:true: no fix', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const answer = reviewerHold({ number: 1, max: 3 });
    const result = await gateLoop(
      CTX,
      ports(rec, { runRound: async () => ({ stop: true, answer }) }),
    );

    expect(result).toEqual({ stop: true });
    expect(rec.countOf('mayContinue')).toBe(0);
    expect(rec.countOf('buildFixPrompt')).toBe(0);
    expect(rec.countOf('runFix')).toBe(0);
  });

  it('a ship answer with stop:true ends the loop without a ship to act on', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const result = await gateLoop(
      CTX,
      ports(rec, { runRound: async () => ({ stop: true, answer: shipAnswer() }) }),
    );

    expect(result).toEqual({ stop: true });
  });
});

describe('gateLoop: one fix on a fixable reviewer-hold, then a round on the new head', () => {
  it("passes exactly the hold answer's blockers to buildFixPrompt, runs the fix, then re-rounds on verifiedHead", async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const blockers = [
      {
        rule: 'secrets',
        note: 'possible leak',
        file: 'src/app.ts',
        line: 42,
        role: 'code-reviewer',
      },
    ];
    const firstAnswer = reviewerHold({ number: 1, max: 3 }, blockers);
    let roundCall = 0;
    const newHead = 'f'.repeat(40);
    const fixResult: FixResult = { outcome: 'completed', stop: false, verifiedHead: newHead };

    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => {
          roundCall += 1;
          return roundCall === 1
            ? { stop: false, answer: firstAnswer }
            : { stop: false, answer: shipAnswer() };
        },
        runFix: async () => fixResult,
      }),
    );

    expect(result).toEqual({ stop: false, result: fixResult, answer: shipAnswer(), head: newHead });

    // buildFixPrompt received exactly the hold's own blockers array.
    const buildCalls = rec.calls.filter((c) => c.port === 'buildFixPrompt');
    expect(buildCalls).toHaveLength(1);
    expect(buildCalls[0]!.args).toEqual(blockers);

    // runFix received the built prompt and the loop's own first fix number.
    const runFixCalls = rec.calls.filter((c) => c.port === 'runFix');
    expect(runFixCalls).toHaveLength(1);
    expect(runFixCalls[0]!.args).toEqual({ prompt: 'fix prompt', number: 1 });

    // Exactly two rounds: the initial head, then the fix's own verifiedHead.
    const roundCalls = rec.calls.filter((c) => c.port === 'runRound');
    expect(roundCalls.map((c) => c.args)).toEqual([{ head: CTX.head }, { head: newHead }]);

    // mayContinue: once before the fix, once before the round that follows it.
    expect(rec.countOf('mayContinue')).toBe(2);
    expect(rec.countOf('recordHold')).toBe(0);
  });
});

describe('gateLoop: a fix nobody can review is never started', () => {
  it.each<[string, Answer['round']]>([
    ['round.number === round.max (3 of 3)', { number: 3, max: 3 }],
    ['round.number > round.max (4 of 3)', { number: 4, max: 3 }],
    ['round.number is zero', { number: 0, max: 3 }],
    ['round.number is negative', { number: -1, max: 3 }],
    ['round.number is not an integer', { number: 1.5, max: 3 }],
    ['round.max is zero', { number: 1, max: 0 }],
    ['round.max is negative', { number: 1, max: -3 }],
    ['round.max is not an integer', { number: 1, max: 2.5 }],
    ['round.number is a numeric string', { number: '1', max: 3 } as unknown as Answer['round']],
    ['round.number is null', { number: null, max: 3 } as unknown as Answer['round']],
    ['round.max is undefined', { number: 1, max: undefined } as unknown as Answer['round']],
    ['round itself is null (an early hold, defensively)', null],
  ])('%s never starts a fix; the loop ends with stop:false', async (_name, round) => {
    const { gateLoop } = await load();
    const rec = recorder();
    const answer = reviewerHold(round);
    const result = await gateLoop(
      CTX,
      ports(rec, { runRound: async () => ({ stop: false, answer }) }),
    );

    expect(result).toEqual({ stop: false });
    expect(rec.countOf('mayContinue')).toBe(0);
    expect(rec.countOf('buildFixPrompt')).toBe(0);
    expect(rec.countOf('runFix')).toBe(0);
    expect(rec.countOf('recordHold')).toBe(0);
  });

  it('round.number === round.max - 1 is still fixable (the adjacent boundary, for contrast)', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    let roundCall = 0;
    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => {
          roundCall += 1;
          return roundCall === 1
            ? { stop: false, answer: reviewerHold({ number: 2, max: 3 }) }
            : { stop: false, answer: shipAnswer() };
        },
      }),
    );

    expect(result.stop).toBe(false);
    expect(rec.countOf('runFix')).toBe(1);
  });
});

describe('gateLoop: mayContinue gates every fix and every round after the first', () => {
  it('false before the first fix ends the loop with stop:true, before any fix starts, and runs only one round', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const answer = reviewerHold({ number: 1, max: 3 });
    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => ({ stop: false, answer }),
        mayContinue: async () => false,
      }),
    );

    expect(result).toEqual({ stop: true });
    expect(rec.countOf('mayContinue')).toBe(1);
    expect(rec.countOf('buildFixPrompt')).toBe(0);
    expect(rec.countOf('runFix')).toBe(0);
    expect(rec.countOf('runRound')).toBe(1);
  });

  it("false before the round that follows a completed fix ends the loop with stop:true, keeping that fix's result, with no second round", async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const fixResult: FixResult = {
      outcome: 'completed',
      stop: false,
      verifiedHead: 'e'.repeat(40),
    };
    // true before the fix (call 1); false before the round that follows it (call 2).
    let mayContinueCall = 0;
    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => ({ stop: false, answer: reviewerHold({ number: 1, max: 3 }) }),
        mayContinue: async () => {
          mayContinueCall += 1;
          return mayContinueCall === 1;
        },
        runFix: async () => fixResult,
      }),
    );

    expect(result).toEqual({ stop: true, result: fixResult });
    expect(rec.countOf('mayContinue')).toBe(2);
    expect(rec.countOf('runRound')).toBe(1); // never a second round
    expect(rec.countOf('runFix')).toBe(1);
  });
});

describe('gateLoop: a 64 KiB prompt bound, with a multi-byte boundary', () => {
  it('the fixture strings are exactly 65536 and 65537 UTF-8 bytes, each containing a multi-byte character', () => {
    expect(Buffer.byteLength(stringOfByteLength(65536), 'utf8')).toBe(65536);
    expect(Buffer.byteLength(stringOfByteLength(65537), 'utf8')).toBe(65537);
    expect(stringOfByteLength(65536)).toContain('😀');
  });

  it('a 65537-byte prompt: recordHold(fix-prompt-too-large) with the round and head, no fix, stop:false', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const round = { number: 1, max: 3 };
    const big = stringOfByteLength(65537);
    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => ({ stop: false, answer: reviewerHold(round) }),
        buildFixPrompt: async () => big,
      }),
    );

    expect(result).toEqual({ stop: false });
    expect(rec.countOf('runFix')).toBe(0);
    const held = rec.calls.filter((c) => c.port === 'recordHold');
    expect(held).toHaveLength(1);
    expect(held[0]!.args).toEqual({ reason: 'fix-prompt-too-large', head: CTX.head, round });
  });

  it('a 65536-byte (exactly 64 KiB) prompt proceeds to the fix, unmodified', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const exact = stringOfByteLength(65536);
    let roundCall = 0;
    await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => {
          roundCall += 1;
          return roundCall === 1
            ? { stop: false, answer: reviewerHold({ number: 1, max: 3 }) }
            : { stop: false, answer: shipAnswer() };
        },
        buildFixPrompt: async () => exact,
      }),
    );

    expect(rec.countOf('recordHold')).toBe(0);
    const runFixCalls = rec.calls.filter((c) => c.port === 'runFix');
    expect(runFixCalls).toHaveLength(1);
    // the exact 65536-byte string reaches runFix byte-for-byte, never trimmed.
    expect((runFixCalls[0]!.args as { prompt: string }).prompt).toBe(exact);
  });
});

describe('gateLoop: a non-completed or stopping fix ends the loop with its own stop value', () => {
  it.each<[string, FixResult]>([
    ['outcome hold, stop false', { outcome: 'hold', reason: 'checks-failed', stop: false }],
    [
      'outcome interrupted, stop true',
      { outcome: 'interrupted', reason: 'interrupted', stop: true },
    ],
    [
      'outcome completed, but stop true',
      { outcome: 'completed', stop: true, verifiedHead: 'b'.repeat(40) },
    ],
  ])(
    '%s: the loop ends with that stop value, carrying the fix result, with no second round',
    async (_name, fixResult) => {
      const { gateLoop } = await load();
      const rec = recorder();
      const result = await gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => ({ stop: false, answer: reviewerHold({ number: 1, max: 3 }) }),
          runFix: async () => fixResult,
        }),
      );

      expect(result).toEqual({ stop: fixResult.stop, result: fixResult });
      expect(rec.countOf('runRound')).toBe(1);
      expect(rec.countOf('recordHold')).toBe(0);
    },
  );
});

describe('gateLoop: a completed fix that changed nothing holds as fix-no-effect', () => {
  it.each<[string, string | null | undefined]>([
    ['the same head it was given', CTX.head],
    ['a null verifiedHead', null],
    ['an absent verifiedHead', undefined],
    ['an empty-string verifiedHead', ''],
  ])(
    'verifiedHead %s: recordHold(fix-no-effect) with the prior head and round, no second round',
    async (_name, verifiedHead) => {
      const { gateLoop } = await load();
      const rec = recorder();
      const round = { number: 1, max: 3 };
      const fixResult: FixResult = { outcome: 'completed', stop: false, verifiedHead };
      const result = await gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => ({ stop: false, answer: reviewerHold(round) }),
          runFix: async () => fixResult,
        }),
      );

      expect(result).toEqual({ stop: false, result: fixResult });
      expect(rec.countOf('runRound')).toBe(1);
      const held = rec.calls.filter((c) => c.port === 'recordHold');
      expect(held).toHaveLength(1);
      expect(held[0]!.args).toEqual({ reason: 'fix-no-effect', head: CTX.head, round });
    },
  );
});

describe('gateLoop: a round cap of 3, held every time: three rounds, two fixes', () => {
  it("rounds on H0, H1, H2; fixes H0->H1 and H1->H2; the third hold (3 of 3) ends it with the second fix's result", async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    const H1 = '1'.repeat(40);
    const H2 = '2'.repeat(40);
    let roundCall = 0;
    let fixCall = 0;
    const fix2Result: FixResult = { outcome: 'completed', stop: false, verifiedHead: H2 };

    const result = await gateLoop(
      CTX,
      ports(rec, {
        runRound: async (input) => {
          roundCall += 1;
          if (roundCall === 1) {
            expect(input).toEqual({ head: CTX.head });
            return { stop: false, answer: reviewerHold({ number: 1, max: 3 }) };
          }
          if (roundCall === 2) {
            expect(input).toEqual({ head: H1 });
            return { stop: false, answer: reviewerHold({ number: 2, max: 3 }) };
          }
          expect(input).toEqual({ head: H2 });
          return { stop: false, answer: reviewerHold({ number: 3, max: 3 }) };
        },
        runFix: async () => {
          fixCall += 1;
          if (fixCall === 1) return { outcome: 'completed', stop: false, verifiedHead: H1 };
          return fix2Result;
        },
      }),
    );

    expect(rec.countOf('runRound')).toBe(3);
    expect(rec.countOf('runFix')).toBe(2);
    expect(result).toEqual({ stop: false, result: fix2Result });
  });
});

describe('gateLoop: any throwing port ends the loop with stop:true, never a rejection', () => {
  it('runRound throws on the very first call', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    await expect(
      gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => {
            throw new Error('boom: runRound');
          },
        }),
      ),
    ).resolves.toEqual({ stop: true, error: expect.any(Error) });
  });

  it('mayContinue throws before the first fix', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    await expect(
      gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => ({ stop: false, answer: reviewerHold({ number: 1, max: 3 }) }),
          mayContinue: async () => {
            throw new Error('boom: mayContinue');
          },
        }),
      ),
    ).resolves.toEqual({ stop: true, error: expect.any(Error) });
  });

  it('buildFixPrompt throws', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    await expect(
      gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => ({ stop: false, answer: reviewerHold({ number: 1, max: 3 }) }),
          buildFixPrompt: async () => {
            throw new Error('boom: buildFixPrompt');
          },
        }),
      ),
    ).resolves.toEqual({ stop: true, error: expect.any(Error) });
  });

  it('runFix throws', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    await expect(
      gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => ({ stop: false, answer: reviewerHold({ number: 1, max: 3 }) }),
          runFix: async () => {
            throw new Error('boom: runFix');
          },
        }),
      ),
    ).resolves.toEqual({ stop: true, error: expect.any(Error) });
  });

  it('recordHold throws, reached via a too-large fix prompt', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    await expect(
      gateLoop(
        CTX,
        ports(rec, {
          runRound: async () => ({ stop: false, answer: reviewerHold({ number: 1, max: 3 }) }),
          buildFixPrompt: async () => stringOfByteLength(65537),
          recordHold: async () => {
            throw new Error('boom: recordHold');
          },
        }),
      ),
    ).resolves.toMatchObject({ stop: true });
  });
});

describe("gateLoop: runFix.number is this loop's own fix count, independent of round.number", () => {
  it('two fixes, with round.number 7 then 2 (deliberately non-sequential): runFix sees number 1 then 2', async () => {
    const { gateLoop } = await load();
    const rec = recorder();
    let roundCall = 0;
    await gateLoop(
      CTX,
      ports(rec, {
        runRound: async () => {
          roundCall += 1;
          if (roundCall === 1) return { stop: false, answer: reviewerHold({ number: 7, max: 10 }) };
          if (roundCall === 2) return { stop: false, answer: reviewerHold({ number: 2, max: 10 }) };
          return { stop: false, answer: shipAnswer() };
        },
      }),
    );

    const runFixCalls = rec.calls.filter((c) => c.port === 'runFix');
    expect(runFixCalls.map((c) => (c.args as { number: number }).number)).toEqual([1, 2]);
  });
});
