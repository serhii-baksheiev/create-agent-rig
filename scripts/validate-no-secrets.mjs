// The CI half of AR-49(b): the sweep that looks for a credential in everything
// this repository tracks, and in everything about to be committed.
//
// Deliberately phrased as what it LOOKS AT rather than as what it guarantees.
// The limits block below says what it cannot see, and a guarantee written above
// it would be read instead of it.
//
// Three modes, one vocabulary:
//
//   node scripts/validate-no-secrets.mjs             every TRACKED file (CI)
//   node scripts/validate-no-secrets.mjs --staged    only what is STAGED (pre-commit)
//   node scripts/validate-no-secrets.mjs --self-test the scanner still detects
//
// The vocabulary is `.claude/scripts/lib/secrets.mjs` — the same module
// `guard-secret-file` reads and the same one `dogfood.test.ts` derives the
// ignore blocks from. `.claude/rules/invariants.md`: one mechanism, one
// implementation. Three lists would disagree, and the copy nobody runs is the
// one that is wrong.
//
// 🔴 IT NEVER PRINTS WHAT IT FOUND. A validator that quotes the credential has
// copied it into a CI log, a PR check annotation and a terminal scrollback — it
// has leaked the secret in the act of reporting it. Every line below is
// `path:line — pattern-id`.
//
// 🔴 AND IT NEVER WRITES ITS OWN FIXTURES OUT. `--self-test` assembles every
// shape at run time, for the same reason `test/template/secrets-fixtures.ts`
// does: a credential-shaped literal in this file makes the default sweep report
// its own scanner, on the day this file is tracked. That this file is clean by
// its own definition is asserted rather than asserted-in-prose: see
// validate-no-secrets.test.ts › "carries no literal credential in its own
// source".
//
// 🔴 LIMITS — what this sweep cannot see. `.claude/rules/invariants.md` asks for
// these in the file, next to the guarantee, because the `clean` line is where a
// reader forms their belief. Each is pinned by a test:
//
//   - Readable content with NUL or non-UTF-8 bytes is scanned. See
//     validate-no-secrets.test.ts › "rejects tracked credential shapes with NUL
//     and non-UTF-8 bytes on either side" and › "accepts benign NUL text and
//     non-UTF-8 binary bytes only after actually inspecting them".
//   - NUL-bearing content is also read with its NULs removed (› "rejects a
//     shape split by a NUL inside UTF-8 text on a later line, at its true
//     line"), as UTF-16LE and UTF-16BE from byte offsets 0 and 1 (› "rejects
//     tracked UTF-16LE and UTF-16BE files carrying a credential shape", ›
//     "rejects a UTF-16 credential shape that touches non-ASCII characters on
//     either side", › "rejects UTF-16 that starts at an odd byte offset with a
//     non-ASCII character before the shape", › "rejects a staged UTF-16LE
//     credential shape read from the index"), and as UTF-32LE and UTF-32BE
//     from byte offsets 0 to 3 (› "rejects UTF-32 shapes beside a
//     supplementary character whose low word reads as a letter", › "rejects
//     UTF-32 that starts one, two or three bytes into the file", › "rejects
//     UTF-32 and big-endian UTF-16 shapes whose neighbouring character only a
//     matching decode separates", › "reports the true line of a UTF-32LE
//     credential shape below other lines", › "rejects big-endian UTF-16 and
//     UTF-32 that start one, two or three bytes into the file", › "rejects
//     big-endian UTF-32 beside a supplementary character from byte offsets one
//     to three"). A decoded reading that still carries U+0000 is also read
//     with it removed (› "rejects a UTF-16 or UTF-32 shape split by a U+0000
//     beside a non-ASCII character", › "rejects a shape split by a U+0000 in
//     each other UTF-16 and UTF-32 reading, at every offset"). A shape several readings find at
//     the same line is reported once: › "reports the true line of a UTF-16
//     credential shape below other lines, once per finding".
//   - An UNREADABLE worktree file or index blob is counted as unread and makes
//     the sweep fail closed rather than report clean. See
//     validate-no-secrets.test.ts › "RP-597 rejects and reports a tracked file
//     it cannot actually read" and › "rejects and reports a staged path whose
//     index blob cannot be read".
//   - It reads the TRACKED set (or the STAGED set). A credential in a file git
//     does not track is out of scope on purpose — a local `.env` is the point of
//     `.gitignore` — see › "leaves an untracked file alone, however loudly it
//     carries a credential".
//   - It is a text scan over known shapes, not an entropy analyser. What the
//     shapes do and do not match is `secrets.mjs`'s own limits block.
//   - `--staged` runs from `pre-commit`, and git does NOT run that hook for a
//     merge — it runs `pre-merge-commit`. So a credential can enter through a
//     merge commit and is caught by the next CI sweep rather than at the moment
//     it lands.
//
// The 2 MB bound `findSecretValues` applies by default is deliberately NOT one
// of them: that cap exists so a FAIL-OPEN hook cannot be made to hang, and this
// sweep fails closed. It reads whole files — see › "finds a credential past the
// two-megabyte mark the hook stops at".
//
// 🔴 WHY `--self-test` EXISTS AT ALL. A scanner that has silently stopped
// matching reports a clean tree forever, and a clean tree is exactly what
// everyone expects to see — the failure is invisible by construction. So the
// mode asserts each pattern still fires on a shape built for it, and names every
// id the vocabulary defines, so a pattern added without a fixture fails rather
// than riding along uncovered.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { findSecretValues, isCredentialPath, SECRET_VALUE_PATTERNS } = await import(
  pathToFileURL(path.join(here, '..', '.claude', 'scripts', 'lib', 'secrets.mjs')).href
);

/** The id a finding carries when the PATH is the problem, not the content. */
const CREDENTIAL_PATH_ID = 'credential-path';

/**
 * Findings excused from the sweep — each naming a PATH, the ONE finding id it
 * excuses, and the reason.
 *
 * 🔴 An entry excuses one finding, never a file. Keyed on the path alone it was
 * a standing licence: an exemption taken out for a `credential-path` false
 * positive on a documentation directory went on to report a real token in that
 * same file as clean, exit 0, with no staleness finding to say so. Measured end
 * to end. See validate-no-secrets.test.ts › "does NOT excuse a different id on
 * the same path".
 *
 * 🔴 It ships EMPTY, and that is a property worth defending rather than a
 * placeholder. The suites that need synthetic credentials assemble them at run
 * time, so nothing here needs excusing. An empty list is a state a reader can
 * verify at a glance; a populated one asks them to trust a reason they cannot
 * check, and is indistinguishable from a real leak somebody silenced.
 *
 * Before adding one, try assembly — it needs no entry, no reason and no upkeep.
 */
export const EXEMPTIONS = [];

/** The key an exemption and a finding are matched on. */
const excusalKey = (entryPath, id) => `${entryPath}\u0000${id}`;

/**
 * What is wrong with the exemption list itself, as findings about the list.
 *
 * A stale exemption is the failure this guards: an entry outlives the finding it
 * excused, and then stands as permanent cover for whatever lands on that path
 * next. So the list is checked against reality every run — and the last check is
 * why an entry has to name an id rather than only a path.
 */
export function exemptionProblems({ exemptions = [], tracked = [], offending = [] } = {}) {
  const trackedSet = new Set(tracked);
  // Findings only, never bare paths. A string form was accepted here and could
  // not work — it entered the set unkeyed while every lookup is keyed — so a
  // caller using it got `exemption-no-longer-needed` on every entry. Deleted
  // rather than fixed: nothing wanted it.
  const offendingSet = new Set(offending.map((finding) => excusalKey(finding.path, finding.id)));
  const problems = [];
  for (const entry of exemptions) {
    const entryPath = String(entry?.path ?? '');
    const entryId = String(entry?.id ?? '');
    if (String(entry?.reason ?? '').trim() === '')
      problems.push({ kind: 'exemption-without-reason', path: entryPath });
    if (entryId === '') problems.push({ kind: 'exemption-without-id', path: entryPath });
    if (!trackedSet.has(entryPath))
      problems.push({ kind: 'exemption-not-tracked', path: entryPath });
    else if (entryId !== '' && !offendingSet.has(excusalKey(entryPath, entryId)))
      problems.push({ kind: 'exemption-no-longer-needed', path: entryPath });
  }
  return problems;
}

/**
 * A git command in the current working directory.
 *
 * 🔴 THE ENVIRONMENT DEPENDS ON WHO IS ASKING, and getting this wrong was a
 * total bypass of the pre-commit layer.
 *
 * A standalone run (CI) must not inherit `GIT_DIR`/`GIT_INDEX_FILE` from
 * whatever spawned it: those aim git at another repository, and the sweep would
 * report that tree's cleanliness as this one's.
 *
 * A `--staged` run is the opposite case. It is git's own child — the `pre-commit`
 * hook — and during `git commit -a` git builds a TEMPORARY index holding exactly
 * the changes being committed and points `GIT_INDEX_FILE` at it. Stripping that
 * makes `git diff --cached` read `.git/index`, which has none of them: the sweep
 * then reports `0 staged file(s)` and the commit sails through. Measured, with a
 * real commit carrying a real key shape. So in that mode git's own environment
 * is authoritative and is left alone — see validate-no-secrets.test.ts ›
 * "refuses a credential committed with `git commit -am`, not only one that was
 * `git add`ed".
 */
const git = (args, { inheritLocation = false, encoding = 'utf8' } = {}) => {
  const env = { ...process.env };
  if (!inheritLocation)
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
      delete env[key];
  return execFileSync('git', args, {
    encoding,
    env,
    maxBuffer: 256 * 1024 * 1024,
    // git's own diagnostics are not this tool's report; a raw `fatal:` line in
    // pre-commit output reads as a crash in the guard.
    stdio: ['ignore', 'pipe', 'ignore'],
  });
};

const zeroSeparated = (output) =>
  String(output)
    .split('\0')
    .filter((entry) => entry !== '');

const trackedFiles = () => zeroSeparated(git(['ls-files', '-z']));

// `--diff-filter=d` drops DELETIONS. Without it the path arm fires on the very
// commit that removes a credential file — the guard refusing the remediation its
// own message prescribes, with `--no-verify` hook-blocked, leaving the author
// nothing but to route around the guard. See validate-no-secrets.test.ts › "lets
// the commit that REMOVES a credential file through".
const stagedFiles = () =>
  zeroSeparated(
    git(['diff', '--cached', '--name-only', '--diff-filter=d', '-z'], { inheritLocation: true }),
  );

/** The raw bytes of a file, or `null` when it cannot be read — never a throw. */
const textOf = (read) => {
  try {
    return read();
  } catch {
    return null;
  }
};

const worktreeText = (relativePath) =>
  textOf(() => readFileSync(path.join(process.cwd(), relativePath)));

// 🔴 From the INDEX, not the worktree. `--staged` answers "what would this
// commit contain", and a file edited after `git add` differs from what is
// staged — reading the worktree would refuse a commit over text nobody is
// committing, or wave through text nobody has on disk.
const indexText = (relativePath) =>
  textOf(() => git(['show', `:0:${relativePath}`], { inheritLocation: true, encoding: 'buffer' }));

/**
 * The whole file, not the first two megabytes.
 *
 * `findSecretValues` defaults to a 2 MB cap so a FAIL-OPEN hook cannot be made
 * to hang by a crafted payload. This sweep fails closed and runs in CI, where a
 * truncated read is a blind spot reported as `clean`. So the cap is lifted here,
 * deliberately and in one place.
 *
 * ⚠ Uncapped is not unlimited: a single line of roughly six megabytes overflows
 * V8's regexp stack and the run ends in a `RangeError`. That is exit 1 with no
 * finding printed and no file content in the trace — it fails CLOSED, which is
 * the right direction for a CI gate, but it ends as a crash rather than as a
 * report. Measured; unchanged by the cap being lifted.
 */
const NO_SCAN_LIMIT = Number.MAX_SAFE_INTEGER;

/** Every finding in one file, path arm first, as data rather than as text. */
/** One UTF-32 reading from `offset`; a value that is no code point reads as U+FFFD. */
const utf32Reading = (bytes, offset, littleEndian) => {
  const characters = [];
  for (let at = offset; at + 4 <= bytes.length; at += 4) {
    const point = littleEndian ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
    const valid = point <= 0x10ffff && (point < 0xd800 || point > 0xdfff);
    characters.push(valid ? String.fromCodePoint(point) : '�');
  }
  return characters.join('');
};

/**
 * The readings of one file, yielded one at a time so only one is held.
 * Content without a NUL is read as UTF-8 alone. NUL-bearing content is also
 * read with its NULs removed (shapes NULs were merely inserted into), as
 * UTF-16 in both byte orders from offsets 0 and 1 (appended UTF-16 can start
 * at an odd one), and as UTF-32 in both byte orders from offsets 0 to 3.
 */
function* decodedReadingsOf(bytes) {
  for (const offset of [0, 1]) {
    const start = Math.min(offset, bytes.length);
    const pairs = Buffer.from(bytes.subarray(start, bytes.length - ((bytes.length - start) % 2)));
    // `swap16` reorders `pairs` in place, so the little-endian reading comes first.
    yield pairs.toString('utf16le');
    yield pairs.swap16().toString('utf16le');
  }
  for (const offset of [0, 1, 2, 3])
    for (const littleEndian of [true, false]) yield utf32Reading(bytes, offset, littleEndian);
}

function* viewsOf(bytes, utf8) {
  yield utf8;
  if (!bytes.includes(0)) return;
  yield utf8.replaceAll('\0', '');
  // A decoded reading can still carry U+0000 inside a shape; it is read both
  // as decoded and with those removed.
  for (const reading of decodedReadingsOf(bytes)) {
    yield reading;
    if (reading.includes('\0')) yield reading.replaceAll('\0', '');
  }
}

/**
 * Findings whose leading word boundary was obscured only by a NUL split.
 *
 * The ordinary view keeps the vocabulary's boundaries intact. This recovery
 * pass is narrower: it relaxes a leading boundary only for a vocabulary match
 * that contains a NUL which was removed from this UTF-8 reading, then confirms
 * that the unmodified vocabulary accepts the recovered candidate by itself.
 */
const nulSplitFindings = (utf8) => {
  if (!utf8.includes('\0')) return [];

  const nulPositions = [];
  let normalizedIndex = 0;
  for (const character of utf8) {
    if (character === '\0') nulPositions.push(normalizedIndex);
    else normalizedIndex += character.length;
  }
  const normalized = utf8.replaceAll('\0', '');
  const findings = [];

  for (const entry of SECRET_VALUE_PATTERNS) {
    // Only the leading `\\b` can be obscured by an ASCII word prefix. Keep
    // every other vocabulary rule, including any trailing boundary, intact.
    if (!entry.pattern.source.startsWith('\\b')) continue;
    const flags = `${entry.pattern.flags.replaceAll('g', '').replaceAll('y', '')}g`;
    const relaxed = new RegExp(entry.pattern.source.slice(2), flags);
    let nulPosition = 0;
    let line = 1;
    let nextLine = normalized.indexOf('\n');
    for (let match = relaxed.exec(normalized); match !== null; match = relaxed.exec(normalized)) {
      const [candidate] = match;
      while (nulPosition < nulPositions.length && nulPositions[nulPosition] <= match.index)
        nulPosition += 1;
      const crossesNul = nulPositions[nulPosition] < match.index + candidate.length;
      while (nextLine !== -1 && nextLine < match.index) {
        line += 1;
        nextLine = normalized.indexOf('\n', nextLine + 1);
      }
      if (
        crossesNul &&
        findSecretValues(candidate, { limit: NO_SCAN_LIMIT }).some(
          (finding) => finding.id === entry.id,
        )
      )
        findings.push({
          id: entry.id,
          line,
        });
    }
  }
  return findings;
};

const findingsIn = (relativePath, text) => {
  const findings = [];
  if (isCredentialPath(relativePath))
    findings.push({ path: relativePath, id: CREDENTIAL_PATH_ID, line: null });
  if (text === null) return findings;
  // Readers hand over raw bytes; a caller may still pass a string.
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  const utf8 = typeof text === 'string' ? text : bytes.toString('utf8');
  const seen = new Set();
  const add = (finding) => {
    const key = `${finding.id}:${finding.line}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ path: relativePath, id: finding.id, line: finding.line });
  };
  for (const view of viewsOf(bytes, utf8))
    for (const finding of findSecretValues(view, { limit: NO_SCAN_LIMIT })) {
      add(finding);
    }
  for (const finding of nulSplitFindings(utf8)) add(finding);
  return findings;
};

const formatFinding = (finding) =>
  finding.line === null
    ? `${finding.path} — ${finding.id}`
    : `${finding.path}:${finding.line} — ${finding.id}`;

/**
 * The sweep, shared by both file-reading modes.
 *
 * 🔴 Findings stay STRUCTURED until the last moment. An earlier version excused
 * a file by re-parsing its own formatted line back into a path, which truncated
 * any path containing `:` — under-excusing the intended file and over-excusing
 * its siblings at once. A value that has been rendered for a human is not a
 * value to compute with.
 */
export function sweep(
  files,
  readText,
  label,
  { tracked = files, exemptions = EXEMPTIONS, auditList = true } = {},
) {
  const findings = [];
  let unread = 0;
  for (const relativePath of files) {
    const text = readText(relativePath);
    if (text === null) unread += 1;
    findings.push(...findingsIn(relativePath, text));
  }

  // 🔴 THE LIST IS AUDITED ONLY WHERE THE WHOLE TREE IS VISIBLE. A commit sees
  // one slice of it, so asking "is this entry still needed?" from `--staged`
  // compares an entry against a set that was never going to contain it. Round 1
  // fixed the `not-tracked` half of that and left `no-longer-needed` reading the
  // staged set, which still failed every commit that did not touch the exempt
  // path — under a headline saying a credential must never be committed, which
  // was not what had happened. See validate-no-secrets.test.ts › "does not
  // report a stale exemption from a commit that cannot see the whole tree".
  const listProblems = auditList
    ? exemptionProblems({ exemptions, tracked, offending: findings })
    : [];

  // 🔴 All-or-nothing, and deliberately so: one unusable entry suspends EVERY
  // excusal rather than honouring the rest. The direction is fail-closed — a
  // list that cannot be trusted excuses nothing. Pinned by test on the
  // SUPPRESSION rather than on the exit code, because a stale entry sets the
  // exit code by itself and the first version of that test could not see the
  // rule it was named for: see validate-no-secrets.test.ts › "stops excusing
  // anything while one entry is unusable, and says which finding came back".
  const excused = new Set(
    listProblems.length === 0 ? exemptions.map((entry) => excusalKey(entry.path, entry.id)) : [],
  );
  const lines = [
    ...findings
      .filter((finding) => !excused.has(excusalKey(finding.path, finding.id)))
      .map(formatFinding),
    ...listProblems.map(
      (problem) => `${problem.path} — ${problem.kind} (in this script's EXEMPTIONS list)`,
    ),
  ];

  const counted = `${files.length} ${label} scanned${unread > 0 ? `, ${unread} unread` : ''}`;
  if (lines.length === 0 && unread === 0) {
    // 🔴 The clean line states the SIZE of the set it read, and how much of it
    // it could not open. "Clean", "I found nothing to look at" and "I counted
    // files I never opened" print identically otherwise — and a wrong cwd, a
    // wrong repository or a tree of binaries all land in one of the last two.
    process.stdout.write(`clean — ${counted}, no credential found\n`);
    return 0;
  }
  process.stdout.write(
    `${lines.length} finding(s) — a credential must never be committed (${counted}):\n` +
      `${lines.map((line) => `${line}\n`).join('')}` +
      'The matched values are deliberately not printed. Open the lines above.\n',
  );
  return 1;
}

/**
 * Proof that each pattern still fires, on a shape assembled here rather than
 * written out. Assembly is the whole technique: a literal below would be found
 * by the default sweep the moment this file is tracked.
 */
function selfTest() {
  const join = (...parts) => parts.join('');
  const fixtures = {
    'atlassian-token': join('ATATT', '3xFfGF0T4Ph9Kx2Qm7Zb3Rv8Nc1Ld5Gj6Ws0Ey4Ui'),
    'github-pat': join('ghp', '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
    'cloud-access-key': join('AKIA', 'ABCDEFGHIJKLMNOP'),
    'anthropic-key': join('sk-ant', '-api03-Zq9Wx7Lv2Kd4Nb8Mc1Pf6Rt3Hy5Ug0Jn'),
    'private-key-block': join('-----BEGIN ', 'RSA ', 'PRIVATE', ' KEY-----'),
    'assigned-secret': join('JIRA_API_TOKEN=', 'zK3mQ7vR1nT9bX5dW2sL8pF4'),
    'slack-token': join('xoxb', '-2417923850-4192837465-aBcDeFgHiJkLmNoPqRsTuVwX'),
    'google-api-key': join('AIza', 'SyD-9fA2dC7bE1gH4jK6mN8pQ0rS3tU5vW7'),
    'stripe-live-key': join('sk_live', '_51HkQ2aBcDeFgHiJkLmNoPqRsTuVwXyZ0123'),
    'openai-project-key': join('sk-proj', '-Zq9Wx7Lv2Kd4Nb8Mc1Pf6Rt3Hy5Ug0Jn2Bs4Dt'),
    'npm-token': join('npm', '_aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX'),
    'gitlab-pat': join('glpat', '-aB1cD2eF3gH4iJ5kL6'),
  };

  const missing = [];
  for (const { id } of SECRET_VALUE_PATTERNS) {
    const fixture = fixtures[id];
    // A pattern with no fixture is not "probably fine" — it is a shape nothing
    // proves still matches, which is the state this mode exists to refuse.
    if (fixture === undefined) {
      missing.push(`${id} — no fixture covers this pattern`);
      continue;
    }
    const found = findSecretValues(fixture).some((finding) => finding.id === id);
    if (!found) missing.push(`${id} — stopped matching its own fixture`);
  }

  const covered = SECRET_VALUE_PATTERNS.map(({ id }) => id);
  if (missing.length === 0) {
    process.stdout.write(`self-test passed — every shape still detected: ${covered.join(', ')}\n`);
    return 0;
  }
  process.stdout.write(
    `self-test FAILED — the scanner is not detecting what it claims:\n` +
      `${missing.map((line) => `  - ${line}\n`).join('')}` +
      `covered ids: ${covered.join(', ')}\n`,
  );
  return 1;
}

export function main(argv = []) {
  if (argv.includes('--self-test')) return selfTest();
  if (argv.includes('--staged'))
    // No `tracked` here on purpose: with the audit off it would be an extra git
    // spawn feeding a parameter nothing reads. Round 1 passed it, round 2 turned
    // the audit off, and a pass-through that no test could distinguish from its
    // absence is exactly the "fix that survives deletion" this round was for.
    return sweep(stagedFiles(), indexText, 'staged file(s)', { auditList: false });
  return sweep(trackedFiles(), worktreeText, 'tracked file(s)');
}

// Importable without side effects: the exemption tests import this module.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
