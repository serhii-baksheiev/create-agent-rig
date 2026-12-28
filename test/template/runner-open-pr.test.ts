import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';

/** `runner/open-pr.mjs`: the pull request after a shipped gate round. Ports are hand-written fakes. */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const runnerDir = path.join(universal, '.claude', 'scripts', 'runner');
const moduleUrl = pathToFileURL(path.join(runnerDir, 'open-pr.mjs')).href;

type GhResult = { status: number; stdout: string; stderr: string; timedOut?: boolean };
type Round = { number: number; max: number };
type OpenPrInput = {
  item: string;
  title: string;
  branch: string;
  base: string;
  head: string;
  runDir: string;
  round: Round;
  reviewers: string[];
  requiredChecks: string[];
};
type OpenPrResult = {
  result: 'opened' | 'reused' | 'hold';
  reason?: string;
  number?: number;
  url?: string;
  stop?: boolean;
  message?: string;
};
type Ports = {
  brakeIsOn: () => boolean;
  remoteHead: () => string | null;
  gh: (args: string[]) => Promise<GhResult> | GhResult;
};

const load = () =>
  import(moduleUrl) as Promise<{
    openPullRequest: (input: OpenPrInput, ports: Ports) => Promise<OpenPrResult>;
  }>;

const ITEM = 'RP-620';
const BRANCH = 'runner/RP-620-abc12345';
const BASE = 'main';
const HEAD = 'h'.repeat(40);
let RUN_DIR = '';
beforeAll(async () => {
  RUN_DIR = await mkdtemp(path.join(tmpdir(), 'rp-620-open-pr-run-'));
});
afterAll(() => removeFixture(RUN_DIR));
const ITEM_TITLE = 'Do the thing';
const EXPECTED_TITLE = `${ITEM}: ${ITEM_TITLE}`;
const LIST_ARGS = [
  'pr',
  'list',
  '--head',
  BRANCH,
  '--base',
  BASE,
  '--state',
  'open',
  '--json',
  'number,url,headRefOid',
];
const bodyFilePath = (runDir: string) => path.join(runDir, 'pull-request.md');

const baseArgs = (overrides: Partial<OpenPrInput> = {}): OpenPrInput => ({
  item: ITEM,
  title: ITEM_TITLE,
  branch: BRANCH,
  base: BASE,
  head: HEAD,
  runDir: RUN_DIR,
  round: { number: 2, max: 3 },
  reviewers: ['code-reviewer'],
  requiredChecks: [],
  ...overrides,
});

/** Records every call, in order, across every port — the one source of truth for ordering/counts. */
type Call = { port: string; args?: unknown };
const recorder = () => {
  const calls: Call[] = [];
  return {
    calls,
    record: (port: string, args?: unknown) => calls.push({ port, args }),
    countOf: (port: string) => calls.filter((c) => c.port === port).length,
  };
};

const emptyList = (): GhResult => ({ status: 0, stdout: '[]', stderr: '', timedOut: false });

/** A full port set; every field here is overridable per test via `overrides`. */
const ports = (
  rec: ReturnType<typeof recorder>,
  overrides: Partial<{
    brakeIsOn: () => boolean;
    remoteHead: () => string | null;
    gh: (args: string[]) => Promise<GhResult> | GhResult;
  }> = {},
): Ports => ({
  brakeIsOn: () => {
    rec.record('brakeIsOn');
    return overrides.brakeIsOn ? overrides.brakeIsOn() : false;
  },
  remoteHead: () => {
    rec.record('remoteHead');
    return overrides.remoteHead ? overrides.remoteHead() : HEAD;
  },
  gh: async (args: string[]) => {
    rec.record('gh', args);
    return overrides.gh ? await overrides.gh(args) : emptyList();
  },
});

describe('openPullRequest: the kill switch refuses before any gh call', () => {
  it.each<[string, Partial<Ports>, string, string[]]>([
    ['the kill switch is on', { brakeIsOn: () => true }, 'kill-switch', ['brakeIsOn']],
  ])(
    '%s: hold %s, stop:true, no gh call, and nothing past %s',
    async (_name, overrides, reason, expectedPorts) => {
      const { openPullRequest } = await load();
      const rec = recorder();
      const result = await openPullRequest(baseArgs(), ports(rec, overrides));

      expect(result).toEqual({ result: 'hold', reason, stop: true });
      expect(rec.countOf('gh')).toBe(0);
      expect(rec.calls.map((c) => c.port)).toEqual(expectedPorts);
    },
  );
});

describe('openPullRequest: a remote head that moved or cannot be read refuses before any gh call', () => {
  it.each<[string, () => string | null]>([
    ['a different head than the one this round reviewed', () => 'd'.repeat(40)],
    ['no remote head at all (null)', () => null],
  ])('remoteHead() returning %s: hold pr-head-changed, no gh call', async (_name, remoteHeadFn) => {
    const { openPullRequest } = await load();
    const rec = recorder();
    const result = await openPullRequest(baseArgs(), ports(rec, { remoteHead: remoteHeadFn }));

    expect(result).toEqual({ result: 'hold', reason: 'pr-head-changed' });
    expect(rec.countOf('gh')).toBe(0);
    expect(rec.calls.map((c) => c.port)).toEqual(['brakeIsOn', 'remoteHead']);
  });
});

describe('openPullRequest: looks for an open PR of this branch first', () => {
  it.each<[string, GhResult]>([
    ['a non-zero exit status', { status: 1, stdout: '[]', stderr: 'boom\nmore', timedOut: false }],
    ['a timed-out call', { status: 0, stdout: '[]', stderr: '', timedOut: true }],
    ['stdout that is not JSON', { status: 0, stdout: 'not json{', stderr: '', timedOut: false }],
    [
      'stdout that parses but is not a list',
      {
        status: 0,
        stdout: JSON.stringify({ number: 1, url: 'x', headRefOid: HEAD }),
        stderr: '',
        timedOut: false,
      },
    ],
    ...[{ number: '1' }, { url: null }].map((wrong): [string, GhResult] => [
      `an entry with ${JSON.stringify(wrong)}`,
      {
        status: 0,
        stdout: JSON.stringify([{ number: 1, url: 'u', headRefOid: HEAD, ...wrong }]),
        stderr: '',
      },
    ]),
    [
      'an entry missing headRefOid (the wrong shape)',
      {
        status: 0,
        stdout: JSON.stringify([{ number: 1, url: 'https://example.invalid/pr/1' }]),
        stderr: '',
        timedOut: false,
      },
    ],
  ])('%s: hold pr-lookup-failed, and nothing is created', async (_name, listResponse) => {
    const { openPullRequest } = await load();
    const rec = recorder();
    const result = await openPullRequest(baseArgs(), ports(rec, { gh: async () => listResponse }));

    const message = listResponse.stderr === '' ? 'no readable answer from gh' : 'boom';
    expect(result).toEqual({ result: 'hold', reason: 'pr-lookup-failed', message });
    const ghCalls = rec.calls.filter((c) => c.port === 'gh');
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]!.args).toEqual(LIST_ARGS);
  });
});

describe('openPullRequest: an existing open PR is reused, or held, never recreated', () => {
  it.each<[string, Array<Record<string, unknown>>, OpenPrResult]>([
    [
      'exactly one open PR, already at this head',
      [{ number: 42, url: 'https://example.invalid/pr/42', headRefOid: HEAD }],
      { result: 'reused', number: 42, url: 'https://example.invalid/pr/42' },
    ],
    [
      'exactly one open PR, at a different head',
      [{ number: 42, url: 'https://example.invalid/pr/42', headRefOid: 'e'.repeat(40) }],
      { result: 'hold', reason: 'pr-head-changed' },
    ],
    [
      'more than one open PR for this branch',
      [
        { number: 42, url: 'https://example.invalid/pr/42', headRefOid: HEAD },
        { number: 43, url: 'https://example.invalid/pr/43', headRefOid: HEAD },
      ],
      { result: 'hold', reason: 'pr-ambiguous' },
    ],
  ])('%s: %j, and nothing is created', async (_name, prs, expected) => {
    const { openPullRequest } = await load();
    const rec = recorder();
    const result = await openPullRequest(
      baseArgs(),
      ports(rec, {
        gh: async () => ({ status: 0, stdout: JSON.stringify(prs), stderr: '', timedOut: false }),
      }),
    );

    expect(result).toEqual(expected);
    expect(rec.calls.filter((c) => c.port === 'gh')).toHaveLength(1);
  });
});

describe('openPullRequest: no open PR creates one, then re-reads the PR from a second lookup', () => {
  it.each<[string, GhResult]>([
    [
      'gh pr create succeeds',
      { status: 0, stdout: 'https://example.invalid/pr/999\n', stderr: '', timedOut: false },
    ],
    ['gh pr create fails (non-zero)', { status: 1, stdout: '', stderr: 'boom', timedOut: false }],
    ['gh pr create times out', { status: 0, stdout: '', stderr: '', timedOut: true }],
  ])(
    "%s, but the second lookup finds the PR: 'opened', using the SECOND lookup's own number/url, never create's own stdout",
    async (_name, createResponse) => {
      const { openPullRequest } = await load();
      const rec = recorder();
      let listCall = 0;
      const secondPr = { number: 7, url: 'https://example.invalid/pr/7', headRefOid: HEAD };

      const result = await openPullRequest(
        baseArgs(),
        ports(rec, {
          gh: async (args) => {
            if (args[0] === 'pr' && args[1] === 'list') {
              listCall += 1;
              return listCall === 1
                ? emptyList()
                : { status: 0, stdout: JSON.stringify([secondPr]), stderr: '', timedOut: false };
            }
            if (args[0] === 'pr' && args[1] === 'create') return createResponse;
            throw new Error(`unexpected gh subcommand: ${JSON.stringify(args)}`);
          },
        }),
      );

      expect(result).toEqual({ result: 'opened', number: 7, url: 'https://example.invalid/pr/7' });
      const ghCalls = rec.calls.filter((c) => c.port === 'gh');
      expect(ghCalls).toHaveLength(3);
      expect(ghCalls[0]!.args).toEqual(LIST_ARGS);
      expect(ghCalls[1]!.args).toEqual([
        'pr',
        'create',
        '--base',
        BASE,
        '--head',
        BRANCH,
        '--title',
        EXPECTED_TITLE,
        '--body-file',
        bodyFilePath(RUN_DIR),
      ]);
      expect(ghCalls[2]!.args).toEqual(LIST_ARGS);
    },
  );

  it.each<[string, GhResult[], OpenPrResult]>([
    ['none', [emptyList()], { result: 'hold', reason: 'pr-create-failed', message: 'not allowed' }],
    [
      'an unreadable answer',
      [{ status: 1, stdout: '', stderr: 'offline' }],
      { result: 'hold', reason: 'pr-lookup-failed', message: 'offline' },
    ],
    [
      'the branch at another head',
      [
        {
          status: 0,
          stdout: JSON.stringify([{ number: 7, url: 'u', headRefOid: 'e'.repeat(40) }]),
          stderr: '',
        },
      ],
      { result: 'hold', reason: 'pr-head-changed' },
    ],
  ])('create fails and the second lookup finds %s', async (_name, [second], expected) => {
    const { openPullRequest } = await load();
    const answers = [emptyList(), { status: 1, stdout: '', stderr: 'not allowed' }, second!];
    const gh = async () => answers.shift()!;
    expect(await openPullRequest(baseArgs(), ports(recorder(), { gh }))).toEqual(expected);
    expect(answers).toEqual([]);
  });

  it('no open PR, create reports success, but the second lookup still finds none: hold pr-create-failed', async () => {
    const { openPullRequest } = await load();
    const rec = recorder();
    const result = await openPullRequest(
      baseArgs(),
      ports(rec, {
        gh: async (args) =>
          args[0] === 'pr' && args[1] === 'list'
            ? emptyList()
            : {
                status: 0,
                stdout: 'https://example.invalid/pr/999\n',
                stderr: '',
                timedOut: false,
              },
      }),
    );

    expect(result).toEqual({
      result: 'hold',
      reason: 'pr-create-failed',
      message: 'no readable answer from gh',
    });
    expect(rec.calls.filter((c) => c.port === 'gh')).toHaveLength(3);
  });
});

describe('openPullRequest: never a merge, an auto-merge, a label, an edit, or a review call', () => {
  it('no gh call across a reused PR, a created PR, an ambiguous PR, or a failed lookup ever carries one of those arguments', async () => {
    const { openPullRequest } = await load();
    const allCalls: string[][] = [];
    const recordingPorts = (gh: (args: string[]) => Promise<GhResult>): Ports => ({
      brakeIsOn: () => false,
      remoteHead: () => HEAD,
      gh: async (args: string[]) => {
        allCalls.push(args);
        return gh(args);
      },
    });

    // reused
    await openPullRequest(
      baseArgs(),
      recordingPorts(async () => ({
        status: 0,
        stdout: JSON.stringify([
          { number: 1, url: 'https://example.invalid/pr/1', headRefOid: HEAD },
        ]),
        stderr: '',
        timedOut: false,
      })),
    );

    // created
    let listCall = 0;
    await openPullRequest(
      baseArgs(),
      recordingPorts(async (args) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          listCall += 1;
          return listCall === 1
            ? emptyList()
            : {
                status: 0,
                stdout: JSON.stringify([
                  { number: 2, url: 'https://example.invalid/pr/2', headRefOid: HEAD },
                ]),
                stderr: '',
                timedOut: false,
              };
        }
        return { status: 0, stdout: 'https://example.invalid/pr/2\n', stderr: '', timedOut: false };
      }),
    );

    // ambiguous
    await openPullRequest(
      baseArgs(),
      recordingPorts(async () => ({
        status: 0,
        stdout: JSON.stringify([
          { number: 1, url: 'https://example.invalid/pr/1', headRefOid: HEAD },
          { number: 2, url: 'https://example.invalid/pr/2', headRefOid: HEAD },
        ]),
        stderr: '',
        timedOut: false,
      })),
    );

    // lookup-failed
    await openPullRequest(
      baseArgs(),
      recordingPorts(async () => ({ status: 1, stdout: '', stderr: 'boom', timedOut: false })),
    );

    expect(allCalls.length).toBeGreaterThan(0);
    const forbidden = ['merge', '--auto', '--label', 'edit', 'review'];
    for (const args of allCalls) {
      for (const token of forbidden) {
        expect(args, JSON.stringify(args)).not.toContain(token);
      }
    }
  });
});

describe('openPullRequest: the PR title', () => {
  /** Runs the create path and returns exactly the `--title` value gh create received. */
  const titleOf = async (title: string): Promise<string> => {
    const { openPullRequest } = await load();
    const rec = recorder();
    await openPullRequest(
      baseArgs({ title }),
      ports(rec, {
        gh: async (args) =>
          args[0] === 'pr' && args[1] === 'list'
            ? emptyList()
            : { status: 0, stdout: '', stderr: '', timedOut: false },
      }),
    );
    const createCall = rec.calls.find(
      (c) => c.port === 'gh' && (c.args as string[])[1] === 'create',
    );
    const args = createCall!.args as string[];
    const idx = args.indexOf('--title');
    expect(idx).toBeGreaterThan(-1);
    return args[idx + 1]!;
  };

  it.each<[string, string, string]>([
    [
      'the first non-blank line of a multi-line text',
      'Do the thing\n\nMore details here',
      `${ITEM}: Do the thing`,
    ],
    [
      'leading blank lines are skipped',
      '\n\n  \nActual first line\nmore',
      `${ITEM}: Actual first line`,
    ],
    ['control characters are removed', 'Bad\u0000Title\u0007Here', `${ITEM}: BadTitleHere`],
    ['bidirectional override characters are removed', 'Evil\u202Etitle', `${ITEM}: Eviltitle`],
    [
      'an embedded line/paragraph separator is removed (line breaks impossible)',
      'Line\u2028Break\u2029Here',
      `${ITEM}: LineBreakHere`,
    ],
    [
      'a trailing carriage return on the line is stripped',
      'Windows line\r',
      `${ITEM}: Windows line`,
    ],
  ])('%s', async (_name, title, expected) => {
    expect(await titleOf(title)).toBe(expected);
  });

  it.each<[string, string]>([
    ['an empty title', ''],
    ['an title that is whitespace and control characters only', '   \n\t\u0000  \n\u202E '],
  ])('%s: the title is the item id alone, with no colon', async (_name, title) => {
    expect(await titleOf(title)).toBe(ITEM);
  });

  it('a title longer than 120 characters is truncated to exactly 120', async () => {
    const longLine = 'x'.repeat(200);
    const title = await titleOf(longLine);
    expect(title.length).toBe(120);
    expect(title).toBe(`${ITEM}: ${longLine}`.slice(0, 120));
  });

  it('a title at exactly 120 characters is not shortened further', async () => {
    const line = 'y'.repeat(120 - `${ITEM}: `.length);
    const title = await titleOf(line);
    expect(title).toBe(`${ITEM}: ${line}`);
    expect(title.length).toBe(120);
  });
});

describe('openPullRequest: the PR body file', () => {
  const roots: string[] = [];
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) await removeFixture(root);
    }
  });

  const freshRunDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rp-620-open-pr-'));
    roots.push(dir);
    return dir;
  };

  /** Drives the create path to completion and returns the written body file's text. */
  const bodyOf = async (overrides: Partial<OpenPrInput>): Promise<string> => {
    const { openPullRequest } = await load();
    const runDir = await freshRunDir();
    const rec = recorder();
    let listCall = 0;
    await openPullRequest(
      baseArgs({ ...overrides, runDir }),
      ports(rec, {
        gh: async (args) => {
          if (args[0] === 'pr' && args[1] === 'list') {
            listCall += 1;
            return listCall === 1
              ? emptyList()
              : {
                  status: 0,
                  stdout: JSON.stringify([
                    { number: 1, url: 'https://example.invalid/pr/1', headRefOid: HEAD },
                  ]),
                  stderr: '',
                  timedOut: false,
                };
          }
          return {
            status: 0,
            stdout: 'https://example.invalid/pr/1\n',
            stderr: '',
            timedOut: false,
          };
        },
      }),
    );
    return readFile(bodyFilePath(runDir), 'utf8');
  };

  it('exact text for one full example: item id, reviewed commit, gate round, reviewers, and the four owner statements', async () => {
    const body = await bodyOf({
      round: { number: 2, max: 3 },
      reviewers: ['code-reviewer', 'security-scanner'],
      requiredChecks: ['ci', 'e2e'],
    });

    expect(body).toBe(
      [
        `Item: ${ITEM}`,
        `Reviewed commit: ${HEAD}`,
        'Gate round 2 of 3 ended in SHIP.',
        'Reviewers: code-reviewer, security-scanner.',
        '',
        'The runner never merges.',
        'Reviewers were chosen by paths only; triggers based on content were not applied.',
        'The Definition of Done was not walked.',
        'Required checks (ci, e2e) were not awaited yet.',
        '',
      ].join('\n'),
    );
  });

  it('an empty requiredChecks gets the exact sentence that none were awaited', async () => {
    const body = await bodyOf({ requiredChecks: [] });
    expect(body).toContain('No required checks are configured, so none were awaited.');
    expect(body).not.toMatch(/were not awaited yet/);
  });

  it('a non-empty requiredChecks names the checks and says they were not awaited yet', async () => {
    const body = await bodyOf({ requiredChecks: ['ci'] });
    expect(body).toContain('Required checks (ci) were not awaited yet.');
    expect(body).not.toMatch(/none were awaited/);
  });

  it('carries no sentence about who or what wrote it', async () => {
    const body = await bodyOf({});
    expect(body).not.toMatch(
      /generated|written by|wrote this|automatically|automated|this pr was/i,
    );
  });
});
