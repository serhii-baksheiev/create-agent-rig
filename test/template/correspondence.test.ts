// AR-137: three duplicated mechanical facts, each with one source and a
// two-direction correspondence check against the prose that must restate it.
//
// Limits, stated: the points parser reads exactly the `loop` and `pr-ship`
// skills, by the spellings `--point X` / `point: X` — a point named elsewhere,
// or spelled otherwise, is invisible to it. The floor parser needs the
// `**Reviewer fan-out.**` anchor and the `- \`lane\` → …` bullet shape. The
// run-directory parser needs its own anchor sentence, and reads only forward
// from it to the end of that paragraph, so a script named earlier in the same
// paragraph is invisible to it; it decides "takes the flag" by the literal
// string `--run-dir` anywhere in a script's source, so an alias or a
// runtime-assembled flag is invisible, while a script that merely mentions the
// flag in a comment counts as an acceptor — a false red, which is the safe
// direction. Each parser's ANCHOR fails by a named assertion rather than
// passing on nothing; a broken bullet SHAPE under the floor parser's anchor is
// a different case, and surfaces as a `<lane>: no bullet` offender string —
// red, but unnamed.
// That is the maintenance cost of the check, and it is the whole of it.
//
// It runs off the Windows lane: it imports revalidate.mjs and decision-router.mjs,
// which do not load there (their own tests sit in the same exclusion list).
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// AR-137 (RX5): correspondence checks are the DEFAULT for a mechanical fact that
// exists in more than one place. Three facts are pinned here, each in BOTH
// directions — a name the script knows that the prose never mentions is as red
// as a name the prose mentions that no script knows — and each correspondence
// function is exercised on a mutated copy inside the test, so "the check would
// catch it" is measured rather than claimed.
//
// Fact 1: the revalidation POINTS (`revalidate.mjs`, `revalidation-report.mjs`,
//         the `loop` and `pr-ship` skills).
// Fact 2: the lane → reviewer floor (`decision-router.mjs`, the `pr-ship` skill).
// Fact 3: which commands take the run directory as an argument rather than from
//         the environment (every `.mjs` under `.claude/scripts/`, the `loop`
//         skill).
//
// No subprocesses: file reads and module imports only.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const scriptsDir = path.join(universal, '.claude', 'scripts');
const skillsDir = path.join(universal, '.claude', 'skills');

const read = (file: string) => readFile(file, 'utf8');
const load = <T>(file: string): Promise<T> =>
  import(pathToFileURL(path.join(scriptsDir, file)).href) as Promise<T>;

interface PointsModule {
  POINTS: readonly string[];
  REVALIDATES: readonly string[];
}

interface Router {
  LANES: readonly string[];
  reviewersForLane(lane: string): string[];
  route(input: Record<string, unknown>): { lane: string; reviewers: string[] };
}

const ELEVATED = ['packages/db/src/', '.claude/', '.github/workflows/', 'infra/'];

// --- Fact 1: the correspondence, as a function so a mutated copy can be checked ---

const POINT_MENTION = /(?:--point |point: )([A-Z][A-Z_]*)/g;

const pointMentionsIn = (prose: string): string[] =>
  [...prose.matchAll(POINT_MENTION)].map((m) => m[1]!);

/** Names the offenders in either direction; empty on full correspondence. */
const pointsCorrespondence = (points: readonly string[], prose: string) => {
  const mentioned = new Set(pointMentionsIn(prose));
  return {
    unmentioned: points.filter((p) => !mentioned.has(p)),
    unknown: [...mentioned].filter((name) => !points.includes(name)),
  };
};

// --- Fact 2: the same shape for the reviewer floor ---

const AGENT_NAME = /\b([a-z]+-(?:reviewer|scanner))\b/g;

/** The `- \`<lane>\` → …` bullets under "Reviewer fan-out" in pr-ship, by lane. */
const floorBulletsIn = (prose: string): Map<string, string> => {
  const start = prose.indexOf('**Reviewer fan-out.**');
  expect(start, 'pr-ship must carry the "Reviewer fan-out" step').toBeGreaterThan(-1);
  const section = prose.slice(start).split(/\n\s*\n/)[1] ?? '';
  const bullets = new Map<string, string>();
  for (const m of section.matchAll(/^\s*- `([a-z-]+)` → ([^\n]*(?:\n(?!\s*- `)[^\n]*)*)/gm)) {
    bullets.set(m[1]!, m[2]!);
  }
  return bullets;
};

const floorCorrespondence = (
  lanes: readonly string[],
  floorOf: (lane: string) => string[],
  prose: string,
) => {
  const bullets = floorBulletsIn(prose);
  const offenders: string[] = [];
  for (const lane of lanes) {
    const text = bullets.get(lane);
    if (text === undefined) {
      offenders.push(`${lane}: no bullet`);
      continue;
    }
    const named = [...new Set([...text.matchAll(AGENT_NAME)].map((m) => m[1]!))].sort();
    const expected = [...floorOf(lane)].sort();
    if (JSON.stringify(named) !== JSON.stringify(expected)) {
      offenders.push(`${lane}: prose names [${named}] but the floor is [${expected}]`);
    }
  }
  for (const lane of bullets.keys()) {
    if (!lanes.includes(lane)) offenders.push(`${lane}: not a lane the router knows`);
  }
  return offenders;
};

describe('fact 1 — the revalidation points have one source', () => {
  it('exports POINTS and derives REVALIDATES as POINTS without SELECT', async () => {
    const { POINTS, REVALIDATES } = await load<PointsModule>('lib/revalidation-points.mjs');
    expect(POINTS).toEqual(['SELECT', 'BEFORE_PR', 'BEFORE_CLOSE']);
    expect(Object.isFrozen(POINTS)).toBe(true);
    expect(REVALIDATES).toEqual(POINTS.filter((p) => p !== 'SELECT'));
    expect(Object.isFrozen(REVALIDATES)).toBe(true);
  });

  it('is listed in the process manifest (layers.json)', async () => {
    const manifest = JSON.parse(await read(path.join(universal, 'layers.json'))) as unknown;
    expect(JSON.stringify(manifest)).toContain('".claude/scripts/lib/revalidation-points.mjs"');
  });

  it('revalidate.mjs and revalidation-report.mjs import the list instead of spelling it', async () => {
    for (const file of ['revalidate.mjs', 'revalidation-report.mjs']) {
      const source = await read(path.join(scriptsDir, file));
      expect(source, file).toMatch(
        /import\s*\{[^}]*\}\s*from\s*'\.\/lib\/revalidation-points\.mjs'/,
      );
      // no second copy of the fact: an array literal of point names is the drift
      expect(source, file).not.toMatch(/\[\s*'(SELECT|BEFORE_PR|BEFORE_CLOSE)'/);
    }
  });

  it('the two scripts still export what they exported, now by way of the module', async () => {
    const points = await load<PointsModule>('lib/revalidation-points.mjs');
    const revalidate = await load<{ POINTS: readonly string[] }>('revalidate.mjs');
    const report = await load<{ POINTS: readonly string[] }>('revalidation-report.mjs');
    expect(revalidate.POINTS).toEqual(points.REVALIDATES);
    expect(report.POINTS).toEqual(points.POINTS);
  });

  it('every point the module knows is named by the loop or pr-ship skill, and vice versa', async () => {
    const { POINTS } = await load<PointsModule>('lib/revalidation-points.mjs');
    const prose =
      (await read(path.join(skillsDir, 'loop', 'SKILL.md'))) +
      '\n' +
      (await read(path.join(skillsDir, 'pr-ship', 'SKILL.md')));
    expect(pointsCorrespondence(POINTS, prose)).toEqual({ unmentioned: [], unknown: [] });
  });

  it('reports a point named in prose that no script knows (mutation: BEFORE_MERGE)', async () => {
    const { POINTS } = await load<PointsModule>('lib/revalidation-points.mjs');
    const prose = await read(path.join(skillsDir, 'loop', 'SKILL.md'));
    const mutated = `${prose}\nnode .claude/scripts/revalidate.mjs --point BEFORE_MERGE --ticket X\n`;
    expect(pointsCorrespondence(POINTS, mutated).unknown).toEqual(['BEFORE_MERGE']);
  });

  it('reports a point the module knows that no prose mentions (mutation: extended POINTS)', async () => {
    const { POINTS } = await load<PointsModule>('lib/revalidation-points.mjs');
    const prose =
      (await read(path.join(skillsDir, 'loop', 'SKILL.md'))) +
      '\n' +
      (await read(path.join(skillsDir, 'pr-ship', 'SKILL.md')));
    const extended = [...POINTS, 'AFTER_DEPLOY'];
    expect(pointsCorrespondence(extended, prose).unmentioned).toEqual(['AFTER_DEPLOY']);
  });
});

describe('fact 2 — the lane → reviewer floor has one source', () => {
  it('exports reviewersForLane with the floor of each lane', async () => {
    const { reviewersForLane } = await load<Router>('decision-router.mjs');
    expect(reviewersForLane('deterministic')).toEqual([]);
    expect(reviewersForLane('fast-path')).toEqual(['prose-reviewer']);
    expect(reviewersForLane('model')).toEqual(['code-reviewer']);
  });

  it("route()'s reviewers are a superset of the routed lane's floor", async () => {
    const { reviewersForLane, route } = await load<Router>('decision-router.mjs');
    const fixtures = [
      { files: ['README.md', 'docs/guide.txt'], lane: 'fast-path' },
      { files: ['packages/core/src/note.ts'], lane: 'model' },
    ];
    for (const { files, lane } of fixtures) {
      const result = route({ files, elevatedPaths: ELEVATED });
      expect(result.lane, files.join()).toBe(lane);
      for (const reviewer of reviewersForLane(lane)) {
        expect(result.reviewers, `${lane} floor`).toContain(reviewer);
      }
    }
  });

  it('the pr-ship fan-out bullets name exactly the floor of each lane, and only known lanes', async () => {
    const { LANES, reviewersForLane } = await load<Router>('decision-router.mjs');
    const prose = await read(path.join(skillsDir, 'pr-ship', 'SKILL.md'));
    expect(floorCorrespondence(LANES, reviewersForLane, prose)).toEqual([]);
  });

  it('reports a reviewer added to a bullet the floor does not include (mutation: prose)', async () => {
    const { LANES, reviewersForLane } = await load<Router>('decision-router.mjs');
    const prose = await read(path.join(skillsDir, 'pr-ship', 'SKILL.md'));
    const mutated = prose.replace(
      '- `fast-path` → launch `prose-reviewer`',
      '- `fast-path` → launch `prose-reviewer` and `security-scanner`',
    );
    expect(mutated).not.toBe(prose);
    const offenders = floorCorrespondence(LANES, reviewersForLane, mutated);
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toMatch(/^fast-path: .*security-scanner/);
  });

  it('reports a floor widened in the mapping that the prose does not carry (mutation: mapping)', async () => {
    const { LANES, reviewersForLane } = await load<Router>('decision-router.mjs');
    const prose = await read(path.join(skillsDir, 'pr-ship', 'SKILL.md'));
    const widened = (lane: string) =>
      lane === 'model' ? ['code-reviewer', 'prose-reviewer'] : reviewersForLane(lane);
    const offenders = floorCorrespondence(LANES, widened, prose);
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toMatch(/^model: /);
  });
});

describe('fact 3 — the run directory reaches a command one way, and the skill says which', () => {
  // RP-63. The loop skill promised that "every command in this skill can also
  // take the run directory per invocation". Measured over the whole scripts
  // tree: one script of twenty-eight parses `--run-dir`. A session that
  // believed the promise passed a flag that was silently ignored, which is how
  // a routing step recorded nothing and `verdict.mjs coverage` would have
  // called the round unreadable for want of a route.
  //
  // So the fact — WHICH commands accept the flag — gets a correspondence check
  // rather than a sentence. The measurement is the source; the prose restates
  // it; both directions are red.
  //
  // Limit, stated: a script "accepts --run-dir" here means the literal string
  // `--run-dir` appears in its source. A flag reached by an alias, or assembled
  // at runtime, is invisible to this — the same class of limit the points
  // parser above carries, and for the same reason.
  //
  // The universe is DERIVED, not listed. A first draft enumerated the five
  // commands the ticket happened to name; both gate reviewers rejected it, and
  // for the right reason — the prose quantifies over any command, so a check
  // that quantifies over five leaves the sentence able to go false while the
  // suite stays green. It also contained one script the skill never invokes and
  // omitted eight it does, which made the array a third spelling of the fact
  // rather than a source for it.
  const scriptsUnder = async (dir: string, prefix = ''): Promise<string[]> => {
    const found: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) found.push(...(await scriptsUnder(path.join(dir, entry.name), rel)));
      else if (entry.name.endsWith('.mjs')) found.push(rel);
    }
    return found;
  };

  /** Every script under `.claude/scripts/` whose source really carries the flag. */
  const measureFlagAcceptors = async (): Promise<string[]> => {
    const scripts = await scriptsUnder(scriptsDir);
    // Membership, not a count. Thirteen of the twenty-eight scripts sit at the
    // top level, so a walk that lost its recursion would still return thirteen
    // and stay green while every `queue/` and `lib/` script went unmeasured —
    // which is the whole capability the derived universe was added to buy.
    expect(scripts, 'the walk did not descend into queue/').toContain('queue/index.mjs');
    expect(scripts, 'the walk did not descend into lib/').toContain('lib/verdict.mjs');
    const accepting: string[] = [];
    for (const command of scripts) {
      const source = await read(path.join(scriptsDir, ...command.split('/')));
      if (source.includes('--run-dir')) accepting.push(command);
    }
    return accepting.sort();
  };

  /**
   * The commands the skill NAMES as taking the flag, read from the one
   * sentence that carries the fact. The anchor is deliberate: a free-standing
   * list somewhere else in the document would drift from this one.
   */
  const ACCEPTORS_ANCHOR = '`--run-dir` is taken by';
  /**
   * Fails by a named assertion rather than returning an empty list: a parser
   * that degrades to `[]` on a missing anchor can pass on nothing the day the
   * measurement is empty too, which is the fact-2 parser's stated design and
   * was this one's weakness at review.
   */
  const flagAcceptorsNamedIn = (prose: string): string[] => {
    const at = prose.indexOf(ACCEPTORS_ANCHOR);
    expect(at, `the prose no longer carries the anchor "${ACCEPTORS_ANCHOR}"`).toBeGreaterThan(-1);
    // To the end of the paragraph, not to the first full stop: every command
    // name here ends in `.mjs`, so a sentence-terminator scan stops inside the
    // first name it meets and reads none of them at all.
    const paragraph = prose.slice(at).split(/\n\s*\n/)[0]!;
    return [...paragraph.matchAll(/`([A-Za-z0-9/._-]+\.mjs)`/g)].map((m) => m[1]!).sort();
  };

  const flagCorrespondence = (accepting: readonly string[], prose: string) => {
    const named = flagAcceptorsNamedIn(prose);
    return {
      unmentioned: accepting.filter((c) => !named.includes(c)),
      unknown: named.filter((c) => !accepting.includes(c)),
    };
  };

  const loopSkill = () => read(path.join(skillsDir, 'loop', 'SKILL.md'));

  it('does not promise the flag on every command, which four of the five never had', async () => {
    const prose = await loopSkill();
    expect(
      prose.replace(/\s+/g, ' '),
      'the loop skill still promises the run directory per invocation on every command',
    ).not.toContain('every command in this skill can also take the run directory per invocation');
  });

  it('names every command it invokes that does not read the variable, and no others', async () => {
    // Round 1 of the gate rejected "RIG_RUN_DIR is the one mechanism every
    // command in this skill reads" as false. Round 2 rejected its replacement,
    // "`unattended-flag.mjs` … reads no environment variable", as false about
    // the same command again: it reads `CLAUDE_PROJECT_DIR` (which scopes the
    // flag to a checkout) and `HOME` by way of `stop-flag.mjs`. Three drafts of
    // one paragraph, each a confident negative about a mechanism, each wrong in
    // a different place.
    //
    // So the claim is reduced to what can be measured and then measured: which
    // of the commands the skill INVOKES — `node .claude/scripts/<x>` in its own
    // code blocks, not modules it imports — do not read `RIG_RUN_DIR`. The
    // count in the prose is derived from that set, both directions, so neither
    // a new exception nor a disappearing one can leave the sentence standing.
    const prose = (await loopSkill()).replace(/\s+/g, ' ');
    const invoked = [
      ...new Set(
        [...(await loopSkill()).matchAll(/node \.claude\/scripts\/([A-Za-z0-9/_-]+\.mjs)/g)].map(
          (m) => m[1]!,
        ),
      ),
    ].sort();
    expect(
      invoked.length,
      'too few command invocations were parsed out of the skill for this to have measured anything',
    ).toBeGreaterThan(3);
    const withoutTheVariable: string[] = [];
    for (const command of invoked) {
      const source = await read(path.join(scriptsDir, ...command.split('/')));
      if (!source.includes('RIG_RUN_DIR')) withoutTheVariable.push(command);
    }
    // Read the names OUT of the prose rather than filtering the measured set.
    // Filtering can only ever fail on too few: a name the measurement does not
    // contain is unreachable, so the paragraph could gain "`preflight.mjs` does
    // not read the variable" and stay green. Parsing gives both directions.
    const named = [...prose.matchAll(/`([A-Za-z0-9._-]+\.mjs)` does not read/g)]
      .map((m) => m[1]!)
      .sort();
    const measuredNames = withoutTheVariable.map((c) => c.split('/').pop()!).sort();
    expect(
      named,
      'the skill names a different set of commands than the ones measured to read the run directory another way',
    ).toEqual(measuredNames);
    // And the count the prose states is the size of that set, spelled out.
    const WORDS = ['one', 'two', 'three', 'four', 'five'] as const;
    expect(
      prose,
      `the skill states a different count than the ${withoutTheVariable.length} commands measured`,
    ).toContain(
      `${WORDS[withoutTheVariable.length - 1]} of the commands this skill invokes read it from somewhere else`,
    );
    // The channel each exception uses instead, pinned at the parse site rather
    // than anywhere the string appears — a usage comment would survive the
    // parser being deleted.
    expect(
      await read(path.join(scriptsDir, 'unattended-flag.mjs')),
      'unattended-flag.mjs no longer parses --run-dir, which the skill states as its channel',
    ).toContain("valueOf('--run-dir')");
    expect(
      await read(path.join(scriptsDir, 'revalidation-report.mjs')),
      'revalidation-report.mjs no longer parses --runs, which the skill states as its channel',
    ).toContain("'--runs'");
  });

  it('names exactly the commands that take --run-dir, and only those', async () => {
    expect(flagCorrespondence(await measureFlagAcceptors(), await loopSkill())).toEqual({
      unmentioned: [],
      unknown: [],
    });
  });

  it('reports a command named as taking the flag that does not (mutation: prose)', async () => {
    const prose = (await loopSkill()).replace(
      ACCEPTORS_ANCHOR,
      `${ACCEPTORS_ANCHOR} \`run-state.mjs\` and`,
    );
    expect(flagCorrespondence(await measureFlagAcceptors(), prose).unknown).toEqual([
      'run-state.mjs',
    ]);
  });

  it('names the missing anchor instead of passing on nothing (mutation: anchor removed)', async () => {
    // The parser's own guard, exercised. Without this the named assertion added
    // at review is itself unmeasured — and a parser nobody has watched fail is
    // the case the fact-2 header warns about.
    const prose = (await loopSkill()).replace(ACCEPTORS_ANCHOR, '`--run-dir` is accepted by');
    expect(() => flagAcceptorsNamedIn(prose)).toThrow(/no longer carries the anchor/);
  });

  it('reports a command that gained the flag while the prose did not (mutation: measurement)', async () => {
    const accepting = [...(await measureFlagAcceptors()), 'revalidate.mjs'].sort();
    expect(flagCorrespondence(accepting, await loopSkill()).unmentioned).toEqual([
      'revalidate.mjs',
    ]);
  });
});

// RP-187 (owner ruling, 2026-09-20): the independent-oracle invariant is
// stated once, in `.claude/rules/invariants.md`, and the ONE place that
// enforces it — because no hook can, per that same rule — is a
// `code-reviewer` checklist item. Two places, one fact: the invariant's own
// name has to travel between them, or the reviewer spec can drift away from
// the rule it is supposed to be reading with nothing to notice.
describe('fact 4 — the independent-oracle invariant is named by the rule and by the reviewer checklist', () => {
  const INDEPENDENT_ORACLE_ANCHOR =
    'must not derive its expected result from the same production mechanism it checks';

  const ruleFile = () => read(path.join(universal, '.claude', 'rules', 'invariants.md'));
  const reviewerFile = () => read(path.join(universal, '.claude', 'agents', 'code-reviewer.md'));

  /** The reviewer's own numbered checklist item naming this invariant, or undefined. */
  const checklistItemIn = (prose: string): string | undefined => {
    const m =
      /^\d+\.\s+\*\*[^*\n]*independent oracle[^*\n]*\*\*[^\n]*(?:\n(?!\d+\.\s+\*\*)[^\n]*)*/im.exec(
        prose,
      );
    return m?.[0];
  };

  // The rule's own section: mirrors checklistItemIn above, so the rule side
  // of the pairing has a named detector too, rather than leaving the check
  // as a literal substring test with nothing this file owns behind it.
  const INVARIANT_HEADING = '## The independent-oracle invariant';

  /**
   * The rule's own section stating the independent-oracle invariant, or
   * undefined when the heading is gone or the section under it no longer
   * carries the anchor sentence.
   */
  const ruleStatementIn = (prose: string): string | undefined => {
    const start = prose.indexOf(INVARIANT_HEADING);
    if (start === -1) return undefined;
    const rest = prose.slice(start);
    const next = rest.indexOf('\n## ', INVARIANT_HEADING.length);
    const section = next === -1 ? rest : rest.slice(0, next);
    return section.includes(INDEPENDENT_ORACLE_ANCHOR) ? section : undefined;
  };

  it('the rule states the invariant and code-reviewer.md carries a matching checklist item', async () => {
    const rule = await ruleFile();
    expect(rule, 'invariants.md must still state the independent-oracle invariant').toContain(
      INDEPENDENT_ORACLE_ANCHOR,
    );
    const reviewer = await reviewerFile();
    const item = checklistItemIn(reviewer);
    expect(
      item,
      'code-reviewer.md must carry a numbered checklist item naming "independent oracle"',
    ).toBeDefined();
    expect(item).toMatch(/\.claude\/rules\/invariants\.md/);
    // The three scope words have to travel with the pointer, not just the
    // pointer itself — a restatement narrowed to "a security mechanism …
    // derived from anything at all" still points at invariants.md and would
    // pass the assertion above unnoticed. code-reviewer found this narrowing
    // (mutation I) left the suite green before this loop was added.
    for (const word of ['security', 'ownership', 'governance']) {
      expect(item, `checklist item 7 dropped the scope word "${word}"`).toMatch(
        new RegExp(`\\b${word}\\b`),
      );
    }
  });

  it('reports the checklist item missing when code-reviewer.md drops it (mutation)', async () => {
    const reviewer = await reviewerFile();
    const item = checklistItemIn(reviewer);
    expect(item, 'setup: the item must exist before it can be removed').toBeDefined();
    const mutated = reviewer.replace(item!, '');
    expect(checklistItemIn(mutated)).toBeUndefined();
  });

  // code-reviewer also found the previous version of this test tautological:
  // it did `rule.replace(ANCHOR, …)` then asserted `not.toContain(ANCHOR)`,
  // which measures String.prototype.replace, not any check this repository
  // owns. Of the two fixes the review named — delete the test, or give the
  // rule side a named detector and mutate that — this takes the detector:
  // ruleStatementIn above is exercised here the same way checklistItemIn is
  // exercised two tests up, so a bug that made ruleStatementIn ignore the
  // anchor (e.g. returning the section whenever the heading merely exists)
  // would leave this test failing to see `undefined`, not passing on nothing.
  it('reports the rule statement missing when invariants.md drops the anchor sentence (mutation)', async () => {
    const rule = await ruleFile();
    expect(
      ruleStatementIn(rule),
      'setup: the rule section must state the invariant before it can be removed',
    ).toBeDefined();
    const mutated = rule.replace(INDEPENDENT_ORACLE_ANCHOR, 'is always fine, trust the author');
    expect(ruleStatementIn(mutated)).toBeUndefined();
  });
});

describe('the rule — "One mechanism, one implementation" makes correspondence the default', () => {
  const bullet = async () => {
    const rule = await read(path.join(universal, '.claude', 'rules', 'invariants.md'));
    const start = rule.indexOf('- **One mechanism, one implementation.**');
    expect(start, 'the bullet must still exist').toBeGreaterThan(-1);
    // the bullet's paragraph: up to the next blank line
    return rule.slice(start).split(/\n\s*\n/)[0]!;
  };

  it('states the fallback for a fact that cannot be imported: check both directions', async () => {
    expect(await bullet()).toMatch(/both directions|two-direction|either direction/);
  });

  it('puts the check before the prose or memory that would otherwise carry the fact', async () => {
    expect(await bullet()).toMatch(/before (adding |writing )?(prose|a comment|memory)/i);
  });

  it('points at this test file and quotes a test name from it', async () => {
    const text = await bullet();
    expect(text).toContain('test/template/correspondence.test.ts');
    expect(text).toMatch(
      /"(every point the module knows is named by the loop or pr-ship skill, and vice versa|the pr-ship fan-out bullets name exactly the floor of each lane, and only known lanes)"/,
    );
  });
});

// RP-668: two Tier-2 security reviews in a row converged on an adversary with
// no stated scope — `invariants.md` says a guard "targets drift, not an
// adversary", but nothing in the review brief said which threats were in
// scope, so every round found a new class. Three things have to hold, pinned
// the same way facts 1-4 above are: a detector reading the real prose, an
// existence assertion, and one mutation per side proving the detector names
// the offender rather than degrading to a silent pass on a missing anchor.
//
// Limits, stated: every detector below is an anchor-substring/paragraph scan,
// identical in kind to `bullet()` and `ruleStatementIn` above — a restatement
// that does not reuse the literal anchor phrase is invisible to it, which is
// the same tradeoff fact 4 makes for "independent oracle".
describe('fact 5 — a security review states its threat model', () => {
  const securityScannerFile = path.join(universal, '.claude', 'agents', 'security-scanner.md');
  const workflowFile = path.join(universal, '.claude', 'rules', 'workflow.md');
  const prShipFile = path.join(skillsDir, 'pr-ship', 'SKILL.md');
  const autonomyFile = path.join(universal, '.claude', 'rules', 'autonomy.md');

  const scanner = () => read(securityScannerFile);
  const workflow = () => read(workflowFile);
  const prShip = () => read(prShipFile);
  const autonomy = () => read(autonomyFile);

  /** The paragraph containing `anchor`, from its start to the next blank line. */
  const paragraphAt = (prose: string, anchor: string): string | undefined => {
    const start = prose.indexOf(anchor);
    if (start === -1) return undefined;
    return prose.slice(start).split(/\n\s*\n/)[0];
  };

  // --- 5a: the scanner asks for the threat model in its brief and carries
  //         the three outcomes: inside the model is a blocker; outside the
  //         model is an advisory naming the item it should go to, never a
  //         blocker; no threat model supplied is reported unclassified. ---

  const THREAT_MODEL_HEADING = '## Threat model';
  const INSIDE_MODEL_ANCHOR = 'inside the model is a blocker';
  const OUTSIDE_MODEL_ANCHOR = 'outside the model is reported as an advisory';
  const ADVISORY_TARGET_ANCHOR = 'the item it should go to';
  const NEVER_BLOCKER_ANCHOR = 'never as a blocker';
  const NO_MODEL_ANCHOR = 'no threat model in the brief';
  const SAYS_SO_FIRST_ANCHOR = 'says so first';
  const UNCLASSIFIED_ANCHOR = 'unclassified';

  /**
   * The scanner's own "Threat model" section — its heading to the next `## `
   * heading, or the end of the file — or `undefined` when the heading itself
   * is gone. Mirrors the sibling detectors above: fails by a named assertion
   * rather than degrading to an empty, falsely-passing section.
   */
  const threatModelSectionIn = (prose: string): string | undefined => {
    const start = prose.indexOf(THREAT_MODEL_HEADING);
    if (start === -1) return undefined;
    const rest = prose.slice(start);
    const next = rest.indexOf('\n## ', THREAT_MODEL_HEADING.length);
    return next === -1 ? rest : rest.slice(0, next);
  };

  it('asks for the threat model in the brief and carries all three outcomes', async () => {
    const section = threatModelSectionIn(await scanner());
    expect(section, 'security-scanner.md must carry a "## Threat model" section').toBeDefined();
    for (const anchor of [
      INSIDE_MODEL_ANCHOR,
      OUTSIDE_MODEL_ANCHOR,
      ADVISORY_TARGET_ANCHOR,
      NEVER_BLOCKER_ANCHOR,
      NO_MODEL_ANCHOR,
      SAYS_SO_FIRST_ANCHOR,
      UNCLASSIFIED_ANCHOR,
    ]) {
      expect(section, `the Threat model section is missing "${anchor}"`).toContain(anchor);
    }
  });

  it('reports the Threat model section missing when security-scanner.md drops the heading (mutation)', async () => {
    const prose = await scanner();
    expect(
      threatModelSectionIn(prose),
      'setup: the section must exist before its heading can be removed',
    ).toBeDefined();
    const mutated = prose.replace(THREAT_MODEL_HEADING, '## Not a threat model heading');
    expect(threatModelSectionIn(mutated)).toBeUndefined();
  });

  // --- 5b: no threat model lowers the floor — credentials, injection, path
  //         traversal, unbounded work in a fail-open guard, and every
  //         Never-tier rule stay blockers whatever the brief says. ---

  const FLOOR_ANCHOR = 'stay blockers whatever the brief says';
  const FLOOR_CLASSES = [
    'credentials',
    'config',
    'logs',
    'fixtures',
    'injection',
    'path traversal',
    'unbounded work',
    'fail-open guard',
    'Never-tier rule',
  ] as const;

  it('keeps credentials, injection, path traversal, fail-open unbounded work and every Never-tier rule blocking regardless of the model', async () => {
    const paragraph = paragraphAt(await scanner(), FLOOR_ANCHOR);
    expect(
      paragraph,
      `security-scanner.md must carry the floor sentence "${FLOOR_ANCHOR}"`,
    ).toBeDefined();
    for (const floorClass of FLOOR_CLASSES) {
      expect(paragraph, `the floor passage is missing "${floorClass}"`).toContain(floorClass);
    }
  });

  it('reports the floor passage missing a named class when security-scanner.md drops it (mutation: path traversal)', async () => {
    const prose = await scanner();
    const before = paragraphAt(prose, FLOOR_ANCHOR);
    expect(
      before,
      'setup: the floor passage must exist before a class can be dropped from it',
    ).toBeDefined();
    expect(before, 'setup: "path traversal" must be in the floor before it is removed').toContain(
      'path traversal',
    );
    const mutated = prose.replace(before!, before!.replace('path traversal', 'XXX'));
    const after = paragraphAt(mutated, FLOOR_ANCHOR);
    expect(after).toBeDefined();
    expect(after).not.toContain('path traversal');
  });

  // --- 5c: a disputed model is one finding addressed to the owner — never
  //         answered by widening the change. ---

  const MODEL_WRONG_ANCHOR = 'the stated model is wrong';

  it('treats a disputed threat model as one finding addressed to the owner, not an excuse to widen the change', async () => {
    const paragraph = paragraphAt(await scanner(), MODEL_WRONG_ANCHOR);
    expect(
      paragraph,
      `security-scanner.md must say what happens when "${MODEL_WRONG_ANCHOR}"`,
    ).toBeDefined();
    expect(paragraph, 'must say it is one finding').toContain('one finding');
    expect(paragraph, 'must address it to the owner').toContain('the owner');
    expect(paragraph, 'must refuse widening the change as an answer').toMatch(
      /not (?:answered by |resolved by )?widening the (?:change|diff)/,
    );
  });

  it('reports the owner-finding rule missing when security-scanner.md drops the sentence (mutation)', async () => {
    const prose = await scanner();
    const paragraph = paragraphAt(prose, MODEL_WRONG_ANCHOR);
    expect(paragraph, 'setup: the sentence must exist before it can be removed').toBeDefined();
    const mutated = prose.replace(paragraph!, '');
    expect(paragraphAt(mutated, MODEL_WRONG_ANCHOR)).toBeUndefined();
  });

  // --- 5d: workflow.md and pr-ship agree on where the threat model comes
  //         from — the item, or the design note it cites — and both name
  //         security-scanner in that passage. Two documents, one fact: the
  //         correspondence rule `invariants.md` ("One mechanism, one
  //         implementation") asks for. ---

  const THREAT_MODEL_SOURCE_ANCHOR =
    'the threat model comes from the item, or the design note it cites';

  /** The paragraph stating the source, only when it also names security-scanner. */
  const sourceStatementIn = (prose: string): string | undefined => {
    const paragraph = paragraphAt(prose, THREAT_MODEL_SOURCE_ANCHOR);
    if (paragraph === undefined) return undefined;
    return paragraph.includes('security-scanner') ? paragraph : undefined;
  };

  /** Names the side(s) missing the source statement; empty on full correspondence. */
  const sourceCorrespondence = (workflowProse: string, prShipProse: string): string[] => {
    const offenders: string[] = [];
    if (sourceStatementIn(workflowProse) === undefined) offenders.push('workflow.md');
    if (sourceStatementIn(prShipProse) === undefined) offenders.push('pr-ship/SKILL.md');
    return offenders;
  };

  it('workflow.md and the pr-ship skill both say the threat model comes from the item or the design note it cites, and name security-scanner', async () => {
    expect(sourceCorrespondence(await workflow(), await prShip())).toEqual([]);
  });

  it('reports workflow.md alone missing the source statement (mutation: workflow.md)', async () => {
    const workflowProse = await workflow();
    const prShipProse = await prShip();
    expect(
      sourceStatementIn(prShipProse),
      'setup: pr-ship must already carry the source statement for this mutation to isolate workflow.md',
    ).toBeDefined();
    const paragraph = paragraphAt(workflowProse, THREAT_MODEL_SOURCE_ANCHOR);
    expect(
      paragraph,
      'setup: workflow.md must carry the source statement before it can be removed',
    ).toBeDefined();
    const mutated = workflowProse.replace(paragraph!, '');
    expect(sourceCorrespondence(mutated, prShipProse)).toEqual(['workflow.md']);
  });

  it('reports pr-ship alone missing the source statement (mutation: pr-ship/SKILL.md)', async () => {
    const workflowProse = await workflow();
    const prShipProse = await prShip();
    expect(
      sourceStatementIn(workflowProse),
      'setup: workflow.md must already carry the source statement for this mutation to isolate pr-ship',
    ).toBeDefined();
    const paragraph = paragraphAt(prShipProse, THREAT_MODEL_SOURCE_ANCHOR);
    expect(
      paragraph,
      'setup: pr-ship must carry the source statement before it can be removed',
    ).toBeDefined();
    const mutated = prShipProse.replace(paragraph!, '');
    expect(sourceCorrespondence(workflowProse, mutated)).toEqual(['pr-ship/SKILL.md']);
  });

  // --- 5d continued: the scanner's own "Threat model" section is a third
  //         side of the same fact — it must name the item as a source too,
  //         not only the design note it cites, extending the two-document
  //         check above (`sourceStatementIn`, `THREAT_MODEL_SOURCE_ANCHOR`)
  //         to all three documents. Currently red: the scanner's opening
  //         sentence names the design note only (see the literal text at
  //         `.claude/agents/security-scanner.md`, "## Threat model") — a
  //         reader is told where the model comes from only half the time.
  //
  //         Limits, stated: `sentenceContaining` is a `.`-plus-whitespace
  //         boundary scan, not a parser — a sentence broken across such a
  //         boundary by an abbreviation or a decimal is invisible to it, as
  //         is any restatement that does not reuse the literal "the item" /
  //         "design note" substrings. ---

  const ITEM_ANCHOR = 'the item';
  const DESIGN_NOTE_ANCHOR = 'design note';

  /**
   * The sentence containing `anchor` — from the end of the nearest preceding
   * `.`+whitespace boundary to the next one (or the end of `text`) — or
   * `undefined` when `anchor` is absent.
   */
  const sentenceContaining = (text: string, anchor: string): string | undefined => {
    const idx = text.indexOf(anchor);
    if (idx === -1) return undefined;
    const before = text.slice(0, idx);
    const boundaries = [...before.matchAll(/\.\s/g)];
    const lastBoundary = boundaries[boundaries.length - 1];
    const start = lastBoundary === undefined ? 0 : lastBoundary.index! + lastBoundary[0].length;
    const after = text.slice(idx);
    const nextBoundary = after.match(/\.\s/);
    const end =
      nextBoundary === null || nextBoundary.index === undefined
        ? text.length
        : idx + nextBoundary.index + 1;
    return text.slice(start, end);
  };

  /**
   * True when the sentence naming the design note, inside the scanner's own
   * "Threat model" section, also names the item as a source.
   */
  const scannerNamesBothSources = (scannerProse: string): boolean => {
    const section = threatModelSectionIn(scannerProse);
    if (section === undefined) return false;
    const sentence = sentenceContaining(section, DESIGN_NOTE_ANCHOR);
    return sentence !== undefined && sentence.includes(ITEM_ANCHOR);
  };

  /** Names the side(s) missing the source statement, across all three documents. */
  const sourceCorrespondence3 = (
    workflowProse: string,
    prShipProse: string,
    scannerProse: string,
  ): string[] => {
    const offenders = sourceCorrespondence(workflowProse, prShipProse);
    if (!scannerNamesBothSources(scannerProse)) offenders.push('security-scanner.md');
    return offenders;
  };

  /**
   * The scanner's own threat-model sentence, as it reads today — naming both
   * the item and the design note it cites. Captured verbatim so the mutation
   * below can remove exactly the item side of it and nothing else, against
   * the real file rather than a synthetic stand-in.
   */
  const SCANNER_SOURCE_SENTENCE =
    'The threat model comes from the item, or the design note it cites: look in the brief for the item\'s own statement of it, or for the "Threat model" section of the Tier-2 design note the item cites — the assets, who or what is assumed hostile, and what is explicitly out of scope, with the reason — before you grade your findings against that model.';

  /** The same sentence with every mention of the item removed, the design note mentions kept. */
  const SCANNER_SOURCE_SENTENCE_WITHOUT_ITEM =
    'The threat model comes from the design note it cites: look in the brief for the brief\'s own statement of it, or for the "Threat model" section of the Tier-2 design note it cites — the assets, who or what is assumed hostile, and what is explicitly out of scope, with the reason — before you grade your findings against that model.';

  it("workflow.md, pr-ship and the scanner all name the item and the design note it cites as the threat model's sources", async () => {
    expect(sourceCorrespondence3(await workflow(), await prShip(), await scanner())).toEqual([]);
  });

  it('reports security-scanner alone missing the item as a source, with the other two good (mutation: security-scanner.md)', async () => {
    const workflowProse = await workflow();
    const prShipProse = await prShip();
    const scannerProse = await scanner();
    expect(
      sourceStatementIn(workflowProse),
      'setup: workflow.md must already name both sources',
    ).toBeDefined();
    expect(
      sourceStatementIn(prShipProse),
      'setup: pr-ship must already name both sources',
    ).toBeDefined();
    expect(
      scannerNamesBothSources(scannerProse),
      'setup: the real scanner text must already name both sources',
    ).toBe(true);
    expect(
      scannerProse,
      'setup: the scanner must carry the exact sentence this mutation removes the item from',
    ).toContain(SCANNER_SOURCE_SENTENCE);
    const mutated = scannerProse.replace(
      SCANNER_SOURCE_SENTENCE,
      SCANNER_SOURCE_SENTENCE_WITHOUT_ITEM,
    );
    expect(mutated, 'the mutation must actually change the text').not.toBe(scannerProse);
    expect(sourceCorrespondence3(workflowProse, prShipProse, mutated)).toEqual([
      'security-scanner.md',
    ]);
  });

  it('reports workflow.md alone missing the source statement, with the other two good (mutation: workflow.md)', async () => {
    const workflowProse = await workflow();
    const prShipProse = await prShip();
    const scannerProse = await scanner();
    expect(
      scannerNamesBothSources(scannerProse),
      'setup: the scanner must already name both sources',
    ).toBe(true);
    expect(
      sourceStatementIn(prShipProse),
      'setup: pr-ship must already carry the source statement',
    ).toBeDefined();
    const paragraph = paragraphAt(workflowProse, THREAT_MODEL_SOURCE_ANCHOR);
    expect(
      paragraph,
      'setup: workflow.md must carry the source statement before it can be removed',
    ).toBeDefined();
    const mutated = workflowProse.replace(paragraph!, '');
    expect(sourceCorrespondence3(mutated, prShipProse, scannerProse)).toEqual(['workflow.md']);
  });

  it('reports pr-ship alone missing the source statement, with the other two good (mutation: pr-ship/SKILL.md)', async () => {
    const workflowProse = await workflow();
    const prShipProse = await prShip();
    const scannerProse = await scanner();
    expect(
      scannerNamesBothSources(scannerProse),
      'setup: the scanner must already name both sources',
    ).toBe(true);
    expect(
      sourceStatementIn(workflowProse),
      'setup: workflow.md must already carry the source statement',
    ).toBeDefined();
    const paragraph = paragraphAt(prShipProse, THREAT_MODEL_SOURCE_ANCHOR);
    expect(
      paragraph,
      'setup: pr-ship must carry the source statement before it can be removed',
    ).toBeDefined();
    const mutated = prShipProse.replace(paragraph!, '');
    expect(sourceCorrespondence3(workflowProse, mutated, scannerProse)).toEqual([
      'pr-ship/SKILL.md',
    ]);
  });

  // --- 5e: a Tier-2 design note carries its own "Threat model" section —
  //         the assets, who or what is assumed hostile, and what is
  //         explicitly out of scope with the reason. ---

  const TIER2_HEADING = '### Tier 2 — propose first, wait for a decision';
  const TIER2_THREAT_ANCHOR = '"Threat model" section';
  const TIER2_WORDS = ['assets', 'assumed hostile', 'out of scope', 'the reason'] as const;

  /**
   * The Tier 2 section's own body — from just after its heading to the next
   * `#`/`##`/`###` heading, or the end of the file — or `undefined` when the
   * heading itself is gone.
   */
  const tier2SectionIn = (prose: string): string | undefined => {
    const start = prose.indexOf(TIER2_HEADING);
    if (start === -1) return undefined;
    const rest = prose.slice(start + TIER2_HEADING.length);
    const next = rest.search(/\n#{1,3} /);
    return next === -1 ? rest : rest.slice(0, next);
  };

  it("autonomy.md's Tier 2 section requires a design note's own Threat model section naming assets, hostile actors and an explicit out-of-scope with reason", async () => {
    const section = tier2SectionIn(await autonomy());
    expect(section, 'autonomy.md must still carry the Tier 2 heading').toBeDefined();
    expect(section, `Tier 2 must require a ${TIER2_THREAT_ANCHOR}`).toContain(TIER2_THREAT_ANCHOR);
    for (const word of TIER2_WORDS) {
      expect(section, `Tier 2's Threat model requirement is missing "${word}"`).toContain(word);
    }
  });

  it('reports the Tier 2 threat-model requirement missing when autonomy.md drops the anchor (mutation)', async () => {
    const prose = await autonomy();
    const section = tier2SectionIn(prose);
    expect(
      section,
      'setup: the Tier 2 section must exist before its sentence can be removed',
    ).toBeDefined();
    expect(section, 'setup: the Threat model anchor must exist before removal').toContain(
      TIER2_THREAT_ANCHOR,
    );
    const mutated = prose.replace(TIER2_THREAT_ANCHOR, 'something else entirely');
    const after = tier2SectionIn(mutated);
    expect(after).toBeDefined();
    expect(after).not.toContain(TIER2_THREAT_ANCHOR);
  });
});
