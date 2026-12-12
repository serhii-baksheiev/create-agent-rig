import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/**
 * RP-619 G9 — durable terminal records for runner attempts.
 *
 * The small persistence surface is deliberately separate from orchestration:
 *   listRecords({ commonDir }) -> record[] sorted by item. It enumerates only
 *     validated *.json records; an unreadable record fails the scan closed.
 *   recordFlagIntent({ commonDir, item, token, flagIntent }) -> record, and
 *     refuses a token that is not the acquired record's token.
 *   recordTerminal({ commonDir, item, token, outcome, now }) -> record. It
 *     writes `terminal` before a journal is consulted or appended.
 *   TERMINAL_STEPS = ['store', 'journal', 'release'] and
 *   reconcileTerminal({ commonDir, item, journal, afterStep }) resumes a
 *     terminal record. `journal.hasTerminal(token)` is checked before
 *     `journal.appendTerminal(entry)`; a pre-existing token is checkpointed
 *     without a second append. The durable `terminalJournaled` marker is
 *     written before release. `runAttempt` and startup reconciliation can call
 *     this single helper; it does not select, dispatch, or own a loop.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const attemptsModuleUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'runner',
    'attempts.mjs',
  ),
).href;
const load = () => import(attemptsModuleUrl);

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeFixture(dir);
  }
});

const newStore = async () => {
  const commonDir = await realpath(await mkdtemp(path.join(tmpdir(), 'rig-runner-terminal-')));
  tempRoots.push(commonDir);
  return commonDir;
};

const acquire = (
  api: Awaited<ReturnType<typeof load>>,
  commonDir: string,
  item: string,
  token = 'tok',
) =>
  api.acquire({
    commonDir,
    item,
    token,
    baseSha: 'base-sha',
    branch: `runner/${item}`,
    worktree: `/tmp/${item}`,
    now: '2026-12-10T00:00:00.000Z',
  });

describe('RP-619 G9 — listRecords', () => {
  it('returns no records when the attempt store has never been created', async () => {
    const api = await load();
    const commonDir = await newStore();

    expect(api.listRecords({ commonDir })).toEqual([]);
  });

  it('fails closed when a record filename does not match its required item field', async () => {
    const api = await load();
    const commonDir = await newStore();
    acquire(api, commonDir, 'RP-619-bound', 'b1');
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', 'RP-619-bound.json');
    await writeFile(recordPath, JSON.stringify({ item: 'RP-619-other', token: 'b1' }));

    expect(() => api.listRecords({ commonDir })).toThrow(/RP-619-bound|item|unreadable/i);
  });

  it('fails closed when a JSON attempt record omits its required item field', async () => {
    const api = await load();
    const commonDir = await newStore();
    acquire(api, commonDir, 'RP-619-missing-item', 'm1');
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', 'RP-619-missing-item.json');
    await writeFile(recordPath, JSON.stringify({ token: 'm1' }));

    expect(() => api.listRecords({ commonDir })).toThrow(/RP-619-missing-item|item|unreadable/i);
  });

  it('lists every validated attempt record and nothing outside its store, while an unreadable JSON record fails closed', async () => {
    const api = await load();
    const commonDir = await newStore();
    acquire(api, commonDir, 'RP-619-A', 'a');
    acquire(api, commonDir, 'RP-619-B', 'b');
    const attemptsDir = path.join(commonDir, 'rig-runner', 'attempts');
    await writeFile(path.join(attemptsDir, '.RP-619-A.tmp'), '{"not":"a record"}');
    await writeFile(path.join(attemptsDir, 'notes.txt'), 'outside the store');

    expect(api.listRecords({ commonDir })).toEqual([
      expect.objectContaining({ item: 'RP-619-A', token: 'a' }),
      expect.objectContaining({ item: 'RP-619-B', token: 'b' }),
    ]);

    await writeFile(path.join(attemptsDir, 'RP-619-C.json'), '{truncated');
    expect(() => api.listRecords({ commonDir })).toThrow(/RP-619-C|unreadable|record/i);
  });
});

describe('RP-619 G9 — recordFlagIntent', () => {
  it('persists a matching token-bound flag intent before arming, and rejects a foreign token without changing the record', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-flag';
    acquire(api, commonDir, item, 'winner-token');
    const flagIntent = {
      token: 'winner-token',
      worktree: '/tmp/RP-619-flag',
      runDir: '/tmp/attempt',
    };

    api.recordFlagIntent({ commonDir, item, token: 'winner-token', flagIntent });
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    const beforeForeignAttempt = await readFile(recordPath, 'utf8');
    expect(JSON.parse(beforeForeignAttempt)).toEqual(
      expect.objectContaining({ token: 'winner-token', flagIntent }),
    );

    expect(() =>
      api.recordFlagIntent({
        commonDir,
        item,
        token: 'foreign-token',
        flagIntent: { ...flagIntent, token: 'foreign-token' },
      }),
    ).toThrow(/token/i);
    expect(await readFile(recordPath, 'utf8')).toBe(beforeForeignAttempt);
  });
});

describe('RP-619 G9 — recordTerminal', () => {
  it('holds an unreadable record in place instead of attempting terminal reconciliation or release', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-unreadable-terminal';
    acquire(api, commonDir, item, 'u1');
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    const damaged = '{partial';
    await writeFile(recordPath, damaged);
    let journalCalls = 0;

    await expect(
      api.reconcileTerminal({
        commonDir,
        item,
        journal: {
          hasTerminal: () => {
            journalCalls += 1;
            return false;
          },
          appendTerminal: () => {
            journalCalls += 1;
          },
        },
        afterStep: () => {},
      }),
    ).rejects.toThrow(/unreadable|cannot reconcile/i);

    expect(journalCalls).toBe(0);
    expect(await readFile(recordPath, 'utf8')).toBe(damaged);
  });

  it('refuses to journal or release a nonterminal record during terminal recovery', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-nonterminal';
    acquire(api, commonDir, item, 'n1');
    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    const before = await readFile(recordPath, 'utf8');
    let journalCalls = 0;
    let failure: unknown;

    try {
      await api.reconcileTerminal({
        commonDir,
        item,
        journal: {
          hasTerminal: () => {
            journalCalls += 1;
            return false;
          },
          appendTerminal: () => {
            journalCalls += 1;
          },
        },
        afterStep: () => {},
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(journalCalls).toBe(0);
    expect(await readFile(recordPath, 'utf8')).toBe(before);
  });

  it('writes the terminal outcome into the attempt record before terminal reconciliation can journal it', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-terminal';
    acquire(api, commonDir, item, 'terminal-token');
    const outcome = { verdict: 'completed', pushedHead: 'abc123', checks: ['dod-0'] };
    let journalCalls = 0;

    api.recordTerminal({
      commonDir,
      item,
      token: 'terminal-token',
      outcome,
      now: '2026-12-10T00:01:00.000Z',
    });

    const recordPath = path.join(commonDir, 'rig-runner', 'attempts', `${item}.json`);
    expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual(
      expect.objectContaining({
        token: 'terminal-token',
        terminal: expect.objectContaining({ outcome }),
      }),
    );
    expect(journalCalls).toBe(0);

    await api.reconcileTerminal({
      commonDir,
      item,
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => {
          journalCalls += 1;
        },
      },
      afterStep: () => {},
    });
    expect(journalCalls).toBe(1);
  });

  it('keeps a terminal record after the journal rejects, so a later reconciliation can record it once', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-terminal-journal-failure';
    const runId = 'jf1';
    acquire(api, commonDir, item, runId);
    api.recordTerminal({
      commonDir,
      item,
      token: runId,
      outcome: { verdict: 'hold' },
      now: '2026-12-10T00:01:00.000Z',
    });

    await expect(
      api.reconcileTerminal({
        commonDir,
        item,
        journal: {
          hasTerminal: () => false,
          appendTerminal: () => {
            throw new Error('journal unavailable');
          },
        },
        afterStep: () => {},
      }),
    ).rejects.toThrow('journal unavailable');

    expect(api.listRecords({ commonDir })).toEqual([
      expect.objectContaining({ item, token: runId, terminal: expect.any(Object) }),
    ]);

    let appendCalls = 0;
    await api.reconcileTerminal({
      commonDir,
      item,
      journal: {
        hasTerminal: () => false,
        appendTerminal: () => {
          appendCalls += 1;
        },
      },
      afterStep: () => {},
    });
    expect(appendCalls).toBe(1);
    expect(api.listRecords({ commonDir })).toEqual([]);
  });

  it('retains a completed terminal in full after its terminal journal is acknowledged, without a duplicate append on recovery', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-completed-awaiting-hand-back';
    const token = 'completed-token';
    acquire(api, commonDir, item, token);
    const outcome = { outcome: 'completed', reason: 'pushed-ahead-checks-green' };
    api.recordTerminal({
      commonDir,
      item,
      token,
      outcome,
      now: '2026-12-12T00:01:00.000Z',
    });
    const appended: string[] = [];
    const journal = {
      hasTerminal: (candidate: string) => appended.includes(candidate),
      appendTerminal: (entry: { token: string }) => appended.push(entry.token),
    };

    await api.reconcileTerminal({ commonDir, item, journal, afterStep: () => {} });
    await api.reconcileTerminal({ commonDir, item, journal, afterStep: () => {} });

    expect(appended).toEqual([token]);
    expect(api.listRecords({ commonDir })).toEqual([
      expect.objectContaining({
        item,
        token,
        baseSha: 'base-sha',
        branch: `runner/${item}`,
        worktree: `/tmp/${item}`,
        terminal: expect.objectContaining({ outcome }),
        terminalJournaled: true,
      }),
    ]);
  });

  it('keeps a completed record unacknowledged after journal failure and retains it after the later acknowledgement', async () => {
    const api = await load();
    const commonDir = await newStore();
    const item = 'RP-619-completed-journal-retry';
    const runId = 'cj1';
    acquire(api, commonDir, item, runId);
    api.recordTerminal({
      commonDir,
      item,
      token: runId,
      outcome: { outcome: 'completed', reason: 'pushed-ahead-checks-green' },
      now: '2026-12-12T00:01:00.000Z',
    });

    await expect(
      api.reconcileTerminal({
        commonDir,
        item,
        journal: {
          hasTerminal: () => false,
          appendTerminal: () => {
            throw new Error('journal unavailable');
          },
        },
        afterStep: () => {},
      }),
    ).rejects.toThrow('journal unavailable');

    const afterJournalFailure = api.listRecords({ commonDir });
    expect(afterJournalFailure).toEqual([expect.objectContaining({ item, token: runId })]);
    expect(afterJournalFailure[0]).not.toHaveProperty('terminalJournaled');

    await api.reconcileTerminal({
      commonDir,
      item,
      journal: { hasTerminal: () => false, appendTerminal: () => {} },
      afterStep: () => {},
    });

    expect(api.listRecords({ commonDir })).toEqual([
      expect.objectContaining({ item, token: runId, terminalJournaled: true }),
    ]);
  });
});

describe('RP-619 G9 — TERMINAL_STEPS recovery', () => {
  it('recovers each terminal kill point without duplicating the terminal journal entry', async () => {
    const api = await load();
    for (const killAt of ['store', 'journal', 'release']) {
      const commonDir = await newStore();
      const item = `RP-619-terminal-${killAt}`;
      const runId = `r-${killAt}`;
      acquire(api, commonDir, item, runId);
      api.recordTerminal({
        commonDir,
        item,
        token: runId,
        outcome: { verdict: 'completed' },
        now: '2026-12-10T00:01:00.000Z',
      });

      const appended: string[] = [];
      const journal = {
        hasTerminal: (candidate: string) => appended.includes(candidate),
        appendTerminal: (entry: { token: string }) => {
          appended.push(entry.token);
        },
      };

      await expect(
        api.reconcileTerminal({
          commonDir,
          item,
          journal,
          afterStep: (step: string) => {
            if (step === killAt) throw new Error(`killed after ${step}`);
          },
        }),
      ).rejects.toThrow(`killed after ${killAt}`);

      await api.reconcileTerminal({ commonDir, item, journal, afterStep: () => {} });
      expect(appended).toEqual([runId]);
      expect(api.listRecords({ commonDir })).toEqual([]);
    }
  });
});
