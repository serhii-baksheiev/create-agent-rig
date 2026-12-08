import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// RP-606 — Node 24 and 26 run beside the Node 22 floor, and the five job ids
// a recent merged head recorded as check runs keep their names. No YAML
// parser is used — this repo has none — so every check below is a targeted
// text check, the same style as root-ci.test.ts and windows-lane.test.ts.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');

type Source = { name: string; body: string };

const workflows = async (): Promise<Source[]> => {
  const names = (await readdir(workflowsDir)).filter((n) => /\.ya?ml$/.test(n));
  return Promise.all(
    names.map(async (name) => ({
      name,
      body: await readFile(path.join(workflowsDir, name), 'utf8'),
    })),
  );
};

const workflowJobs = (body: string): { name: string; body: string }[] => {
  const jobs = body.match(/^jobs:\n([\s\S]*)$/m)?.[1] ?? '';
  return [...jobs.matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=^ {2}[\w-]+:\n|(?![\s\S]))/gm)].map(
    (match) => ({ name: match[1]!, body: match[0]! }),
  );
};

/** For a PRESENCE claim only — see windows-lane.test.ts's own note on this helper. */
const executable = (body: string) =>
  body
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s#.*$/, ''))
    .join('\n');

const flat = (body: string) => body.replace(/\r?\n\s*/g, ' ');

const runsOn = (jobBody: string): 'ubuntu' | 'windows' | 'macos' | undefined => {
  const m = executable(jobBody).match(/^ {4}runs-on:\s*(\w+)-latest\s*$/m);
  const value = m?.[1];
  return value === 'ubuntu' || value === 'windows' || value === 'macos' ? value : undefined;
};

/**
 * The Node major versions a job actually runs, read from comment-stripped
 * text (a PRESENCE claim — see `executable()`'s own note). Resolves a
 * literal `node-version: N`, or a `${{ matrix.<key> }}` reference against
 * that job's own `<key>: [..]` / block-list matrix entry.
 */
const nodeVersions = (jobBody: string): number[] => {
  const text = executable(jobBody);
  const literal = [...text.matchAll(/node-version:\s*['"]?(\d+)(?:\.\d+)*['"]?/g)].map((m) =>
    Number(m[1]),
  );
  if (literal.length > 0) return literal;

  const ref = text.match(/node-version:\s*\$\{\{\s*matrix\.([\w-]+)\s*\}\}/);
  if (!ref) return [];
  const key = ref[1]!;

  const flow = text.match(new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`));
  if (flow)
    return flow[1]!
      .split(',')
      .map((v) => Number(v.trim()))
      .filter((v) => !Number.isNaN(v));

  const block = text.match(new RegExp(`\\b${key}:\\n((?:\\s*-\\s*.+\\n?)+)`));
  if (block) return [...block[1]!.matchAll(/-\s*['"]?(\d+)/g)].map((m) => Number(m[1]));

  return [];
};

/** Whether a job-level `if:` leaves the job reachable on the given trigger. */
const KNOWN_IF: Record<string, { pr: boolean; schedule: boolean }> = {
  '': { pr: true, schedule: true },
  "github.event_name != 'pull_request'": { pr: false, schedule: true },
  "github.event_name == 'schedule'": { pr: false, schedule: true },
};

/** `undefined` means an `if:` string this file does not recognize — treated as an offender, never guessed at. */
const jobReach = (jobBody: string): { pr: boolean; schedule: boolean } | undefined => {
  const ifMatch = executable(jobBody).match(/^ {4}if:\s*(.+?)\s*$/m);
  const cond = ifMatch?.[1] ?? '';
  return KNOWN_IF[cond];
};

/**
 * Whether the workflow's own `pull_request:` trigger (if any) is unfiltered
 * by `paths:`/`paths-ignore:`. The block boundary uses `(?![\s\S])` (end of
 * input) rather than a bare multiline `$`, because `$` matches before EVERY
 * line break in the block, not only its last one.
 */
const workflowPullRequest = (body: string): { present: boolean; unfiltered: boolean } => {
  const text = executable(body);
  const on = text.match(/^on:\n([\s\S]*?)(?=^permissions:|^jobs:)/m)?.[1] ?? '';
  const match = on.match(/^ {2}pull_request:([ \t]*\n([\s\S]*?))?(?=^ {2}[\w-]+:|(?![\s\S]))/m);
  if (!match) return { present: false, unfiltered: false };
  const block = match[2] ?? '';
  return { present: true, unfiltered: !/ {4}paths(?:-ignore)?:/.test(block) };
};

const workflowHasSchedule = (body: string): boolean => {
  const text = executable(body);
  const on = text.match(/^on:\n([\s\S]*?)(?=^permissions:|^jobs:)/m)?.[1] ?? '';
  return /^ {2}schedule:/m.test(on);
};

// --- the five required check names a renamed/added job must not disturb ---

const REQUIRED_JOBS: Record<string, readonly string[]> = {
  'ci.yml': ['ci', 'windows-smoke'],
  'e2e.yml': ['e2e', 'windows-e2e', 'macos-e2e'],
};

/** One offender string per violated rule: a required job missing, duplicated, off Node 22 (or carrying any other version alongside it), or carrying a job-level `strategy:`/`name:`/`uses:` key. */
const requiredJobOffenders = (sources: Source[]): string[] => {
  const offenders: string[] = [];
  for (const [workflowName, ids] of Object.entries(REQUIRED_JOBS)) {
    const source = sources.find((s) => s.name === workflowName);
    if (!source) {
      offenders.push(`${workflowName}: workflow missing`);
      continue;
    }
    const jobs = workflowJobs(source.body);
    for (const id of ids) {
      const matches = jobs.filter((job) => job.name === id);
      if (matches.length !== 1) {
        offenders.push(`${workflowName}: ${id} appears ${matches.length} times`);
        continue;
      }
      const job = matches[0]!;
      const versions = [...new Set(nodeVersions(job.body))];
      if (versions.length !== 1 || versions[0] !== 22)
        offenders.push(`${workflowName}: ${id} no longer runs only node 22`);
      if (/^ {4}(?:strategy|name|uses):/m.test(job.body))
        offenders.push(`${workflowName}: ${id} gained a rename-risk key`);
    }
  }
  return offenders;
};

// --- the new Node 24 / 26 lanes the item asks for ---

type Lane = {
  readonly version: 24 | 26;
  readonly os: 'ubuntu' | 'windows' | 'macos';
  readonly command: 'test:unit' | 'test';
  /**
   * 'pr' = must run on every PR; 'schedule' = at least nightly, and NOT also
   * reachable from an unfiltered pull_request trigger (see `laneOffenders`'s
   * `reach.pr === false` check) — a lane cannot claim both reaches at once.
   */
  readonly reach: 'pr' | 'schedule';
};

const REQUIRED_LANES: readonly Lane[] = [
  // The unit suite on Linux, on every pull request — the fallback floor the
  // item names explicitly ("run 24 and 26 on Linux for every PR").
  { version: 24, os: 'ubuntu', command: 'test:unit', reach: 'pr' },
  { version: 26, os: 'ubuntu', command: 'test:unit', reach: 'pr' },
  // The full suite, at least nightly on each OS, and off pull requests.
  { version: 24, os: 'ubuntu', command: 'test', reach: 'schedule' },
  { version: 26, os: 'ubuntu', command: 'test', reach: 'schedule' },
  { version: 24, os: 'windows', command: 'test', reach: 'schedule' },
  { version: 26, os: 'windows', command: 'test', reach: 'schedule' },
  { version: 24, os: 'macos', command: 'test', reach: 'schedule' },
  { version: 26, os: 'macos', command: 'test', reach: 'schedule' },
];

const hasCommand = (jobBody: string, command: 'test:unit' | 'test'): boolean =>
  command === 'test:unit'
    ? /\bpnpm test:unit\b/.test(flat(executable(jobBody)))
    : /\bpnpm test\b(?!:)/.test(flat(executable(jobBody)));

/** Every job in every source, carrying its own workflow's trigger shape. */
const allJobs = (sources: Source[]) =>
  sources.flatMap(({ name, body }) => {
    const pr = workflowPullRequest(body);
    const schedule = workflowHasSchedule(body);
    return workflowJobs(body).map((job) => ({ workflow: name, pr, schedule, ...job }));
  });

/** One offender string per required lane this file cannot find a matching job for. */
const laneOffenders = (sources: Source[], lanes: readonly Lane[] = REQUIRED_LANES): string[] => {
  const jobs = allJobs(sources);
  return lanes
    .filter((lane) => {
      return !jobs.some((job) => {
        if (runsOn(job.body) !== lane.os) return false;
        if (!nodeVersions(job.body).includes(lane.version)) return false;
        if (!hasCommand(job.body, lane.command)) return false;
        const reach = jobReach(job.body);
        if (!reach) return false; // an unrecognized `if:` is never read as satisfying a lane
        if (lane.reach === 'pr') return job.pr.present && job.pr.unfiltered && reach.pr;
        return job.schedule && reach.schedule && reach.pr === false;
      });
    })
    .map((lane) => `node ${lane.version} ${lane.os} pnpm ${lane.command} (${lane.reach})`);
};

/** A minimal, offender-free e2e.yml fixture, so a ci.yml-only mutation below reports exactly one offender. */
const VALID_E2E: Source = {
  name: 'e2e.yml',
  body: [
    'on:\n  push:\njobs:',
    '  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
    '  windows-e2e:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
    '  macos-e2e:\n    runs-on: macos-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
    '',
  ].join('\n'),
};

describe('the required checks keep their names and their Node 22 floor', () => {
  it('finds no offender among the five existing required jobs today', async () => {
    expect(requiredJobOffenders(await workflows())).toEqual([]);
  });

  it('flags a required job missing from its workflow', () => {
    expect(
      requiredJobOffenders([
        {
          name: 'ci.yml',
          body: 'on:\n  push:\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n',
        },
        VALID_E2E,
      ]),
    ).toEqual(['ci.yml: windows-smoke appears 0 times']);
  });

  it('flags a required job duplicated (e.g. split across two definitions)', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci appears 2 times',
    ]);
  });

  it('flags a required job that lost Node 22', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci no longer runs only node 22',
    ]);
  });

  it('flags a required job that gained a job-level strategy (a matrix), even one that still resolves to Node 22 alone', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    strategy:\n      matrix:\n        node: [22]\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${{ matrix.node }}',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci gained a rename-risk key',
    ]);
  });

  it('flags a required job that gained an explicit job-level name', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    name: CI (Linux)\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci gained a rename-risk key',
    ]);
  });

  it('flags a required job that smuggled in a second Node version alongside its own 22', () => {
    // The item asks for 24 and 26 to run in SEPARATE jobs — a second
    // setup-node/test:unit pair bolted onto the existing `ci` job must not
    // quietly satisfy that by widening the one required job instead.
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n      - run: pnpm test:unit\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n      - run: pnpm test:unit',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci no longer runs only node 22',
    ]);
  });

  it('flags a required job replaced with a job-level `uses:` (a reusable-workflow call)', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    uses: ./.github/workflows/_ci-impl.yml\n',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci no longer runs only node 22',
      'ci.yml: ci gained a rename-risk key',
    ]);
  });

  it('does not let a commented-out `node-version: 22` keep a required job counted as on Node 22', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          # node-version: 22\n          node-version: 24',
      '  windows-smoke:\n    runs-on: windows-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22',
      '',
    ].join('\n');
    expect(requiredJobOffenders([{ name: 'ci.yml', body }, VALID_E2E])).toEqual([
      'ci.yml: ci no longer runs only node 22',
    ]);
  });
});

describe('Node 24 and 26 run beside the Node 22 floor', () => {
  it('runs every required lane', async () => {
    expect(laneOffenders(await workflows())).toEqual([]);
  });

  const UNFILTERED_ON = 'on:\n  pull_request:\n  schedule:\n    - cron: "0 3 * * *"\n';

  const jobsYaml = (lanes: readonly Lane[]): string[] =>
    lanes.map((lane, index) => {
      const command = lane.command === 'test:unit' ? 'pnpm test:unit' : 'pnpm test';
      const ifLine = lane.reach === 'pr' ? '' : "    if: github.event_name == 'schedule'\n";
      return `  lane-${index}:\n    runs-on: ${lane.os}-latest\n${ifLine}    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${lane.version}\n      - run: ${command}\n`;
    });

  const fixtureWithLanes = (lanes: readonly Lane[], onBlock = UNFILTERED_ON): Source[] => [
    { name: 'fixture.yml', body: [onBlock, 'jobs:', ...jobsYaml(lanes)].join('\n') },
  ];

  it('is satisfied by a fixture carrying exactly the eight required lanes', () => {
    expect(laneOffenders(fixtureWithLanes([...REQUIRED_LANES]))).toEqual([]);
  });

  it.each(REQUIRED_LANES)(
    'flags a missing node $version $os pnpm $command ($reach) lane on its own',
    (missing) => {
      const present = REQUIRED_LANES.filter((lane) => lane !== missing);
      expect(laneOffenders(fixtureWithLanes(present))).toEqual([
        `node ${missing.version} ${missing.os} pnpm ${missing.command} (${missing.reach})`,
      ]);
    },
  );

  it('does not accept a schedule-only lane as satisfying an "every PR" requirement', () => {
    // A `pr`-reach lane must be reachable from an unfiltered pull_request
    // trigger; a lane that only ever fires on schedule must not quietly
    // cover that requirement.
    const prLane = REQUIRED_LANES.find((lane) => lane.reach === 'pr')!;
    const scheduleOnly = fixtureWithLanes(
      REQUIRED_LANES.map((lane) => (lane === prLane ? { ...lane, reach: 'schedule' } : lane)),
    );
    expect(laneOffenders(scheduleOnly)).toEqual([
      `node ${prLane.version} ${prLane.os} pnpm ${prLane.command} (pr)`,
    ]);
  });

  it('does not accept a job with no `if:` at all as satisfying a schedule-reach lane kept off pull requests', () => {
    // A `schedule`-reach lane must also stay unreachable from an "every PR"
    // trigger. A job with no `if:` at all runs on both triggers equally
    // (KNOWN_IF['']), so it must not quietly satisfy a schedule-reach lane
    // the way the two real workflow comments claim it cannot.
    const target = REQUIRED_LANES.find(
      (lane) => lane.reach === 'schedule' && lane.os === 'ubuntu' && lane.version === 24,
    )!;
    const lines = jobsYaml(REQUIRED_LANES).map((line, index) =>
      REQUIRED_LANES[index] === target
        ? line.replace("    if: github.event_name == 'schedule'\n", '')
        : line,
    );
    const fixture: Source[] = [
      { name: 'fixture.yml', body: [UNFILTERED_ON, 'jobs:', ...lines].join('\n') },
    ];
    expect(laneOffenders(fixture, REQUIRED_LANES)).toEqual([
      `node ${target.version} ${target.os} pnpm ${target.command} (${target.reach})`,
    ]);
  });

  const FILTERED_ON =
    'on:\n  pull_request:\n    paths:\n      - "packages/**"\n  schedule:\n    - cron: "0 3 * * *"\n';
  const FILTERED_ON_BRANCHES_FIRST =
    'on:\n  pull_request:\n    branches: [master]\n    paths:\n      - "packages/**"\n  schedule:\n    - cron: "0 3 * * *"\n';

  it('does not accept a filtered pull_request trigger as "every PR"', () => {
    const offenders = laneOffenders(fixtureWithLanes(REQUIRED_LANES, FILTERED_ON));
    const prLanes = REQUIRED_LANES.filter((lane) => lane.reach === 'pr');
    expect(offenders).toEqual(
      prLanes.map((lane) => `node ${lane.version} ${lane.os} pnpm ${lane.command} (pr)`),
    );
  });

  it('still detects a filtered pull_request trigger when `branches:` precedes `paths:`', () => {
    // Pins `workflowPullRequest`'s block-boundary choice: the filter must be
    // found regardless of which sibling key under `pull_request:` it follows.
    const offenders = laneOffenders(fixtureWithLanes(REQUIRED_LANES, FILTERED_ON_BRANCHES_FIRST));
    const prLanes = REQUIRED_LANES.filter((lane) => lane.reach === 'pr');
    expect(offenders).toEqual(
      prLanes.map((lane) => `node ${lane.version} ${lane.os} pnpm ${lane.command} (pr)`),
    );
  });

  it('does not let an unrecognized job-level `if:` satisfy any lane', () => {
    const body = [
      'on:\n  pull_request:\n  schedule:\n    - cron: "0 3 * * *"\n',
      'jobs:',
      "  lane-0:\n    runs-on: ubuntu-latest\n    if: github.event.label.name == 'nightly'\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n      - run: pnpm test:unit\n",
      '',
    ].join('\n');
    const lane: Lane = { version: 24, os: 'ubuntu', command: 'test:unit', reach: 'pr' };
    expect(laneOffenders([{ name: 'fixture.yml', body }], [lane])).toEqual([
      'node 24 ubuntu pnpm test:unit (pr)',
    ]);
  });

  it('does not let a commented-out `node-version: 24` satisfy a Node 24 lane', () => {
    const body = [
      'on:\n  pull_request:\n  schedule:\n    - cron: "0 3 * * *"\n',
      'jobs:',
      '  lane-0:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          # node-version: 24\n          node-version: 22\n      - run: pnpm test:unit\n',
      '',
    ].join('\n');
    const lane: Lane = { version: 24, os: 'ubuntu', command: 'test:unit', reach: 'pr' };
    expect(laneOffenders([{ name: 'fixture.yml', body }], [lane])).toEqual([
      'node 24 ubuntu pnpm test:unit (pr)',
    ]);
  });

  it('does not accept a bare "pnpm test" run as satisfying a "pnpm test:unit" lane', () => {
    const lanes = REQUIRED_LANES.filter((lane) => lane.command === 'test:unit');
    const fixture = fixtureWithLanes(lanes).map((source) => ({
      ...source,
      body: source.body.replace(/pnpm test:unit/g, 'pnpm test'),
    }));
    expect(laneOffenders(fixture, lanes)).toEqual(
      lanes.map((lane) => `node ${lane.version} ${lane.os} pnpm ${lane.command} (${lane.reach})`),
    );
  });

  it("resolves a matrix-expressed node-version against that job's own matrix list", () => {
    const body = [
      'on:\n  pull_request:\n  schedule:\n    - cron: "0 3 * * *"\n',
      'jobs:',
      '  extra-node:\n    strategy:\n      matrix:\n        node: [24, 26]\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${{ matrix.node }}\n      - run: pnpm test:unit\n',
      '',
    ].join('\n');
    const lanes: Lane[] = [
      { version: 24, os: 'ubuntu', command: 'test:unit', reach: 'pr' },
      { version: 26, os: 'ubuntu', command: 'test:unit', reach: 'pr' },
    ];
    expect(laneOffenders([{ name: 'fixture.yml', body }], lanes)).toEqual([]);
  });
});

describe("the new Node 24/26 jobs inherit their mirrored job's checkout depth", () => {
  /**
   * The `actions/checkout@v4` step's `fetch-depth`, defaulting to the
   * action's own default of 1 when the key is absent (a PRESENCE claim —
   * see `executable()`'s own note). `undefined` only when the job carries
   * no checkout step at all.
   */
  const checkoutFetchDepth = (jobBody: string): number | undefined => {
    const text = executable(jobBody);
    const step = text.match(/^ {6}- uses: actions\/checkout@v4\b([\s\S]*?)(?=^ {6}- |(?![\s\S]))/m);
    if (!step) return undefined;
    const depth = step[1]!.match(/fetch-depth:\s*(['"]?)(\d+)\1/);
    return depth ? Number(depth[2]) : 1;
  };

  const isNode22Only = (body: string): boolean => {
    const versions = [...new Set(nodeVersions(body))];
    return versions.length === 1 && versions[0] === 22;
  };

  const isNode2426Only = (body: string): boolean => {
    const versions = [...new Set(nodeVersions(body))];
    return versions.length === 1 && (versions[0] === 24 || versions[0] === 26);
  };

  /**
   * One offender per new Node 24/26 job whose checkout `fetch-depth` does
   * not match the Node-22-only job it mirrors — same `runs-on`, same
   * workflow file. The expected value is read from that Node 22 job alone
   * (never hardcoded to 0), so the rule stays "match your mirror",
   * independent of the new jobs themselves.
   */
  const fetchDepthOffenders = (sources: Source[]): string[] => {
    const offenders: string[] = [];
    for (const source of sources) {
      const jobs = workflowJobs(source.body);
      const newJobs = jobs.filter((job) => isNode2426Only(job.body));
      for (const job of newJobs) {
        const os = runsOn(job.body);
        const mirror = jobs.find(
          (candidate) =>
            candidate !== job && runsOn(candidate.body) === os && isNode22Only(candidate.body),
        );
        if (!mirror) {
          offenders.push(
            `${source.name}: ${job.name} has no Node 22 job on the same runner to mirror`,
          );
          continue;
        }
        const expected = checkoutFetchDepth(mirror.body);
        const actual = checkoutFetchDepth(job.body);
        if (actual !== expected) {
          offenders.push(
            `${source.name}: ${job.name} checks out with fetch-depth ${String(actual)}, not ${String(expected)} like ${mirror.name}`,
          );
        }
      }
    }
    return offenders;
  };

  it("matches the Node 22 mirror job's checkout fetch-depth in every workflow", async () => {
    expect(fetchDepthOffenders(await workflows())).toEqual([]);
  });

  it('flags a Node 24/26 job that has no Node 22 mirror on the same OS, instead of silently passing', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  lane-node-24:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n      - run: pnpm test',
      '',
    ].join('\n');
    expect(fetchDepthOffenders([{ name: 'fixture.yml', body }])).toEqual([
      'fixture.yml: lane-node-24 has no Node 22 job on the same runner to mirror',
    ]);
  });
});

describe("the new Node 24/26 e2e.yml jobs mirror their Node 22 job's release-acceptance checkout", () => {
  // Release-acceptance dispatch reads `inputs.release_sha` through a `ref:`
  // expression and a "Validate release candidate SHA" guard step on the
  // Node 22 job. A mirrored Node 24/26 job that lacks either checks out and
  // trusts the dispatch ref instead of the candidate — pinned here the same
  // way `fetchDepthOffenders` above pins the checkout depth: expected is
  // read from the mirror, never hardcoded.

  const isNode22Only = (body: string): boolean => {
    const versions = [...new Set(nodeVersions(body))];
    return versions.length === 1 && versions[0] === 22;
  };

  const isNode2426Only = (body: string): boolean => {
    const versions = [...new Set(nodeVersions(body))];
    return versions.length === 1 && (versions[0] === 24 || versions[0] === 26);
  };

  const checkoutStep = (jobBody: string): string | undefined =>
    executable(jobBody).match(
      /^ {6}- uses: actions\/checkout@v4\b([\s\S]*?)(?=^ {6}- |(?![\s\S]))/m,
    )?.[1];

  const checkoutRef = (jobBody: string): string | undefined => {
    const step = checkoutStep(jobBody) ?? '';
    return step.match(/^ {10}ref:\s*(.+?)\s*$/m)?.[1];
  };

  const hasShaGuard = (jobBody: string): boolean =>
    /^ {6}- name: Validate release candidate SHA\b/m.test(executable(jobBody));

  const releaseAcceptanceOffenders = (sources: Source[]): string[] => {
    const offenders: string[] = [];
    for (const source of sources) {
      const jobs = workflowJobs(source.body);
      const newJobs = jobs.filter((job) => isNode2426Only(job.body));
      for (const job of newJobs) {
        const os = runsOn(job.body);
        const mirror = jobs.find(
          (candidate) =>
            candidate !== job && runsOn(candidate.body) === os && isNode22Only(candidate.body),
        );
        if (!mirror) {
          offenders.push(
            `${source.name}: ${job.name} has no Node 22 job on the same runner to mirror`,
          );
          continue;
        }

        const expectedRef = checkoutRef(mirror.body);
        const actualRef = checkoutRef(job.body);
        if (actualRef !== expectedRef) {
          offenders.push(
            `${source.name}: ${job.name} checks out ref ${String(actualRef)}, not ${String(expectedRef)} like ${mirror.name}`,
          );
        }

        const expectedGuard = hasShaGuard(mirror.body);
        const actualGuard = hasShaGuard(job.body);
        if (actualGuard !== expectedGuard) {
          offenders.push(
            `${source.name}: ${job.name} ${actualGuard ? 'has' : 'lacks'} the SHA-guard step that ${mirror.name} ${expectedGuard ? 'has' : 'lacks'}`,
          );
        }
      }
    }
    return offenders;
  };

  it('finds no offender among the real e2e.yml Node 24/26 jobs', async () => {
    expect(releaseAcceptanceOffenders(await workflows())).toEqual([]);
  });

  it('flags a Node 24/26 job with no Node 22 mirror on the same OS, instead of silently passing the release-acceptance check', () => {
    const body = [
      'on:\n  push:\njobs:',
      '  lane-node-24:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n      - run: pnpm test',
      '',
    ].join('\n');
    expect(releaseAcceptanceOffenders([{ name: 'fixture.yml', body }])).toEqual([
      'fixture.yml: lane-node-24 has no Node 22 job on the same runner to mirror',
    ]);
  });
});

describe('the Node floor itself is untouched', () => {
  it('keeps package.json engines.node at >=22 — raising it is explicitly out of scope', async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toBe('>=22');
  });
});
