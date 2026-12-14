#!/usr/bin/env node
// The queue CLI — one command over whichever adapter this project uses.
//
//   node .claude/scripts/queue/index.mjs next            # the item to take, and why
//   node .claude/scripts/queue/index.mjs next --json
//   node .claude/scripts/queue/index.mjs list            # every item, with skip reasons
//   node .claude/scripts/queue/index.mjs hygiene         # stale labels, link anomalies, overtaken proposals
//   node .claude/scripts/queue/index.mjs gate-round --check --branch <b>       # read-only budget check
//   node .claude/scripts/queue/index.mjs gate-round --reserve --branch <b>     # admit one reviewer launch
//   node .claude/scripts/queue/index.mjs gate-round --reservation <token> --branch <b> # record its fan-out
//   node .claude/scripts/queue/index.mjs board [<name>]       # the active board; or switch this checkout to <name>
//
// The adapter comes from `.claude/queue.json` (`{"adapter": "plan-md"}`) and
// defaults to `plan-md`, which is the only adapter that works in a freshly
// generated project. An unknown adapter is a hard error, never a fallback: a loop
// that silently reads the wrong queue is worse than one that refuses to start.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import {
  asOfOf,
  citedPathsOf,
  DEFAULT_STALE_IN_PROGRESS_DAYS,
  hygieneOf,
  overtakenOf,
  selectNext,
  staleInProgressOf,
  stopConditionOf,
} from './core.mjs';
import { RUN_STOP_CLASS } from './stop-class.mjs';
import { changedSinceOf, headShaOf } from './as-of.mjs';
// One resolver, imported rather than re-derived: writer and reader disagreeing
// about which checkout they are in is the whole of the worktree defect. It lives
// apart from `state.mjs` so the read path does not drag the tier computation —
// and `detect-missed-gate.mjs` behind it — into a CLI that never calls either.
import {
  attemptRecordPathOf,
  checkoutIsShippable,
  commonDirOf,
  mainCheckoutRoot,
} from './checkout.mjs';
import { revalidateClaim, targetShaOf, unverifiableResult } from '../lib/claim-records.mjs';
import { withoutGitLocation } from '../git-env.mjs';

const ADAPTERS = {
  'plan-md': './plan-md.mjs',
  'github-issues': './github-issues.mjs',
  jira: './jira.mjs',
};

export const resolveAdapter = async (adapterName) => {
  const modulePath = ADAPTERS[adapterName];
  if (!modulePath) {
    throw new Error(
      `unknown queue adapter: ${adapterName}. Known adapters: ${Object.keys(ADAPTERS).join(', ')}.`,
    );
  }
  // Resolved against this file's own URL, not the cwd: the CLI runs from the
  // project root, from a worktree, and from a test harness.
  return import(new URL(modulePath, import.meta.url).href);
};

export const COMMANDS = ['next', 'list', 'hygiene', 'gate-round', 'board', 'import'];

// Config loading and board resolution live in `queue-config.mjs` now
// (RP-279): see that file's header for why — `spec-kit-jira.mjs` needs the
// identical resolution, including the board selector, without statically
// importing this CLI entry module itself. Imported (for the `board` command
// below) and re-exported (so every existing import of these names from this
// file is unaffected).
import { assertSafeBoardName, boardNamesOf, boardPathFor, loadConfig } from './queue-config.mjs';
export { boardPathFor, loadConfig, resolveBoard } from './queue-config.mjs';

/**
 * The state file that travels with a config: `<name>.json` → `<name>.state.json`.
 *
 * Derived from the config path rather than from the project root on purpose. The
 * two must stay a pair: a run pointed at a temp config by `--config` would
 * otherwise read the developer's own leftover state and let a tier from an
 * unrelated checkout decide its selection.
 */
export const statePathFor = (configPath) => configPath.replace(/(\.json)?$/, '.state.json');

/**
 * The project root a config path implies, or `null` when it implies none.
 *
 * A config inside a directory named `.claude` names a project: the rig puts it
 * there, so its parent is the root. Anything else — `--config /tmp/x.json`, a
 * config nested for a test fixture — is a bare file with no project around it,
 * and this returns `null` so the caller keeps whatever default it had.
 *
 * 🔴 Deliberately NOT `join(dirname(configPath), '..')`, which assumes every
 * config sits in a `.claude` directory: pointed at `<dir>/.claude-queue.json` it
 * climbs a level out of the project and looks for the plan in the parent.
 */
export const projectRootOfConfig = (configPath) => {
  const dir = dirname(configPath);
  return basename(dir) === '.claude' ? dirname(dir) : null;
};

/**
 * The adapter options the CLI hands down, with a plan path that does not depend
 * on the directory the command was typed in.
 *
 * 🔴 The asymmetry this closes: this file resolves its config from
 * `import.meta.url`, so the config is found from any directory — while
 * `plan-md`'s default is the bare relative `'PLAN.md'`, resolved against `cwd`.
 * Running the CLI from a subdirectory therefore found the adapter and then
 * reported `queue-unreadable`, which a run reads as a broken queue rather than as
 * a wrong directory.
 *
 * Two things are left exactly as they were, and both are load-bearing. An
 * explicit `options.planPath` still wins. And when the config implies no project
 * root, nothing is injected — so `plan-md`'s own `'PLAN.md'` still resolves
 * against the caller's cwd, which is the right answer when the adapter is
 * imported directly rather than through this CLI, as the `loop` skill does for
 * `proposeTriage`.
 */
export const optionsWithPlanPath = (options, configPath) => {
  const root = projectRootOfConfig(configPath);
  if (options?.planPath || root === null) return { ...options };
  return { ...options, planPath: join(root, 'PLAN.md') };
};

/**
 * Every tier a state file may carry, and the reason there are four.
 *
 * `state.mjs` writes three of them: `normal`, and the elevated tier split into
 * `elevated-prose` and `elevated-mechanism` — only the last of which spaces the
 * next item (`core.mjs`). The fourth, the bare `elevated`, is what a state file
 * written before that split still holds; it stays **readable** because a
 * checkout that upgrades mid-run would otherwise refuse to select at all, and
 * `core.mjs` reads it restrictively, so the legacy value rations exactly as it
 * did when it was written.
 */
const KNOWN_TIERS = ['normal', 'elevated', 'elevated-prose', 'elevated-mechanism'];

/**
 * Per-checkout state, kept OUT of the composed config.
 *
 * The config is a template-layer file: a runtime value written into it is drift
 * here and an upgrade conflict in a generated project. So the tier of the last
 * closed item lands beside it, in a gitignored file.
 *
 * Missing is not an error — it means no item has closed yet, and selection
 * proceeds with no spacing. Present-and-unparseable IS: the tier is then
 * *unknown*, and the silent reading of unknown is `null`, which is the
 * permissive value that lets a second elevated item straight through. That is
 * the exact failure this state file exists to end, so it refuses instead.
 */
export const loadState = (statePath) => {
  let raw;
  try {
    raw = readFileSync(statePath, 'utf8');
  } catch (error) {
    // 🔴 ONLY a genuinely absent file means "nothing has closed yet". A bare
    // `catch` here read EACCES, a directory at the path, and a file left by a
    // container run under another uid as "absent" — each of them silently
    // yielding the permissive `null`, with nothing printed. One failed write
    // would have disabled the ration for good, and no adversary is needed.
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return {};
    throw new Error(
      `${statePath} exists but could not be read (${error?.code ?? 'unknown error'}), ` +
        'so the last completed tier is unknown. Refusing rather than continuing: ' +
        'unknown reads as "nothing has closed yet", which is the value that lets a ' +
        'second elevated item through.',
      { cause: error },
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `${statePath} exists but is not valid JSON, so the last completed tier cannot ` +
        `be read: ${String(error?.message ?? error).split('\n')[0]}. Delete the file ` +
        'if you are unsure — an absent state means "nothing has closed yet", which is ' +
        'safe; a tier that cannot be read would silently disable the elevated ration.',
      { cause: error },
    );
  }

  // Syntax is not shape. `"elevated"`, `["elevated"]`, `123` and `"Elevated"` all
  // parse, and a state file shaped like any of them carries no tier at all — the
  // dereference below answers `undefined`, which reads as "nothing has closed
  // yet" and hands out an elevated item while the file looks like a working one.
  // (`core.mjs` now holds on an unrecognised tier rather than shrugging, but a
  // top-level array or number never reaches it as a tier in the first place.)
  // A top-level `null` was worse still: it parsed, then threw a raw TypeError
  // from the dereference, past the message that says the file is safe to delete.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `${statePath} is valid JSON but not a state object, so the last completed tier ` +
        'cannot be read. Expected `{ "lastCompletedTier": "normal" | "elevated-prose" ' +
        '| "elevated-mechanism" }` — the legacy `"elevated"` is still accepted, and ' +
        'held. ' +
        'Delete the file if you are unsure — an absent state means "nothing has ' +
        'closed yet", which is safe.',
    );
  }

  // `null` is allowed and means exactly what an absent file means: nothing has
  // closed yet. It is the honest spelling of an absence, and refusing it would
  // protect nothing — deleting the file has the identical effect.
  const tier = parsed.lastCompletedTier;
  if (tier !== undefined && tier !== null && !KNOWN_TIERS.includes(tier)) {
    throw new Error(
      `${statePath} carries lastCompletedTier: ${JSON.stringify(tier)}, which is not ` +
        `one of ${KNOWN_TIERS.map((t) => `"${t}"`).join(' | ')}. A tier outside the ` +
        'vocabulary rations on a value nobody wrote, so it would report a working ' +
        'state file while the spacing rule ran on a guess. Delete the file if you ' +
        'are unsure.',
    );
  }

  return parsed;
};

const parseArgs = (argv) => {
  const args = {
    command: argv[0] ?? 'next', json: false, config: null, branch: null, name: null,
    source: null, target: null, tasksPath: null, dryRun: false, unknownOptions: [],
    ticket: null, authorized: false, check: false, reserve: false, release: false, reconcile: false, reservation: null,
  };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--config') args.config = argv[++i];
    else if (argv[i] === '--branch') args.branch = argv[++i];
    else if (argv[i] === '--ticket') args.ticket = argv[++i];
    else if (argv[i] === '--authorized') args.authorized = true;
    else if (argv[i] === '--check') args.check = true;
    else if (argv[i] === '--reserve') args.reserve = true;
    else if (argv[i] === '--release') args.release = true;
    else if (argv[i] === '--reconcile') args.reconcile = true;
    else if (argv[i] === '--reservation') args.reservation = argv[++i];
    else if (argv[i] === '--to') args.target = argv[++i];
    else if (argv[i] === '--tasks') args.tasksPath = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i].startsWith('--')) args.unknownOptions.push(argv[i]);
    else if (!argv[i].startsWith('--') && args.source === null && args.command === 'import') args.source = argv[i];
    else if (!argv[i].startsWith('--') && args.name === null) args.name = argv[i];
  }
  return args;
};

const renderNext = (result, stop, revalidation = null) => {
  if (stop) {
    const label = stop.kind.replaceAll('-', ' ');
    return `queue: ${label}${stop.success ? '' : ' (needs attention)'}\n  ${stop.why}\n`;
  }
  const lines = [`next: ${result.ticket.id} — ${result.ticket.title} [${result.ticket.tier}]`];
  // CURRENT and BASELINE_CREATED stay quiet. Every blocking claim result is
  // visible in text mode too; an exit code with no reason is not operable.
  if (revalidation?.action === 'hold' || revalidation?.action === 'unverifiable') {
    const detail =
      revalidation.source.length > 0
        ? revalidation.source.join(', ')
        : (revalidation.evidence?.error ?? revalidation.sourcePointer);
    lines.push(
      `revalidate: ${revalidation.ticket} ${revalidation.action} — ${detail} — ` +
        're-read the item before acting',
    );
  }
  if (result.skipped.length > 0) {
    lines.push('', 'skipped:');
    for (const skip of result.skipped) lines.push(`  ${skip.id} — ${skip.reason}`);
  }
  return `${lines.join('\n')}\n`;
};

/**
 * Was this file invoked directly?
 *
 * Compared by REALPATH on both sides: ESM resolves `import.meta.url` through
 * symlinks while `process.argv[1]` keeps the path as typed, so a project living
 * under a symlinked directory (a macOS temp dir, a symlinked home, a checkout
 * behind a link) would fail a naive equality check — and the script would exit 0
 * having printed nothing, which reads exactly like "no findings".
 */
const invokedDirectly = () => {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(fileURLToPath(import.meta.url)) === real(process.argv[1]);
};

if (invokedDirectly()) {
  const args = parseArgs(process.argv.slice(2));
  const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

  // An unrecognised command used to behave as `next`, discarding its argument —
  // so `claim 1` silently printed a selection and claimed nothing.
  if (!COMMANDS.includes(args.command)) {
    process.stderr.write(
      `unknown command: ${args.command}. Known commands: ${COMMANDS.join(', ')}. ` +
        'The write operations (claim, close, comment, escalate, proposeTriage) are ' +
        "the adapter's own API — import the adapter module rather than this CLI.\n",
    );
    process.exit(1);
  }

  // This narrow projection bypasses queue configuration: it writes GitHub
  // Issues, after which the ordinary GitHub queue reads the dependency bodies.
  if (args.command === 'import') {
    if (
      args.source !== 'spec-kit' ||
      (args.target !== 'github-issues' && args.target !== 'jira') ||
      args.unknownOptions.length > 0 ||
      args.name !== null ||
      args.config !== null ||
      args.branch !== null
    ) {
      process.stderr.write(
        'usage: queue import spec-kit --to <github-issues|jira> [--tasks specs/<feature>/tasks.md] [--dry-run] [--json]\n',
      );
      process.exit(1);
    }
    try {
      const { importSpecKit } = await import('./spec-kit-import.mjs');
      const report = await importSpecKit({
        projectRoot,
        tasksPath: args.tasksPath,
        dryRun: args.dryRun,
        target: args.target,
      });
      process.stdout.write(args.json ? `${JSON.stringify(report)}\n` : `${JSON.stringify(report, null, 2)}\n`);
      process.exit(0);
    } catch (error) {
      process.stderr.write(`spec-kit import: ${error.message}\n`);
      process.exit(1);
    }
  }

  // `board` is local too: it reads the config and writes the selector beside it,
  // and never touches the tracker. Switching is refused on a config that declares
  // no boards — the selector would then be a file nothing reads.
  if (args.command === 'board') {
    try {
      // Resolve before deriving either the checkout root or the selector path.
      // Otherwise a symlinked `.claude` lets the caller authorize one checkout
      // while the write follows the link into another unattended checkout.
      const configPath = realpathSync(args.config ?? join(projectRoot, '.claude', 'queue.json'));
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      if (raw?.boards === undefined) {
        throw new Error(`${configPath} declares no boards, so there is nothing to switch between.`);
      }
      if (raw.boards === null || typeof raw.boards !== 'object' || Array.isArray(raw.boards)) {
        throw new Error(`${configPath}: "boards" must be an object of <name> → options. Nothing was written.`);
      }
      const boardNames = boardNamesOf(raw.boards, configPath);
      if (args.name !== null) {
        assertSafeBoardName(args.name, 'the requested board');
        if (!boardNames.includes(args.name)) {
          throw new Error(
            `${JSON.stringify(args.name)} is not a declared board. Declared: ` +
            `${boardNames.join(', ')}. Nothing was written.`,
          );
        }
        // Loaded only on the mutation path. `next`, `list` and `hygiene` also
        // run in partial-install diagnostics where this sibling is deliberately
        // absent; a static import would replace their own actionable refusal
        // with ERR_MODULE_NOT_FOUND before the command could start.
        const { readUnattended } = await import('../unattended-flag.mjs');
        const callerRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
        const targetRoot = projectRootOfConfig(configPath) ?? callerRoot;
        const guardedRoots = [...new Set([callerRoot, targetRoot])];
        const unattended = guardedRoots
          .map((root) => ({ root, mode: readUnattended({ ...process.env, CLAUDE_PROJECT_DIR: root }) }))
          .find(({ mode }) => mode.on);
        if (unattended) {
          throw new Error(
            `board switching is refused while checkout ${unattended.root} is unattended. ` +
              'The read-only `board` report remains available; disarm the loop before re-aiming its queue.',
          );
        }
        writeFileSync(boardPathFor(configPath), `${args.name}\n`);
      }
      const config = loadConfig(configPath);
      const report = { board: config.board, boards: boardNames, options: config.options };
      process.stdout.write(
        args.json
          ? `${JSON.stringify(report)}\n`
          : `board: ${report.board}${args.name !== null ? ' (switched)' : ''}\n` +
              `  declared: ${report.boards.join(', ')}\n` +
              `  selector: ${boardPathFor(configPath)}\n`,
      );
      process.exit(0);
    } catch (error) {
      process.stderr.write(`board could not run: ${error.message}\n`);
      process.exit(1);
    }
  }

  // 🔴 **`gate-round` returns before the tracker is ever touched, and that is
  // load-bearing rather than an optimisation.** `pr-ship` calls this once per
  // round, and every other command below reaches the adapter — so routing this one
  // through the normal path would spend a network call per gate round and, worse,
  // would refuse to count a round while the tracker is unreachable. The counter is
  // a local file and a local config; a Jira outage must not hand a run unlimited
  // rounds.
  if (args.command === 'gate-round') {
    let gateRoundStateMayHavePersisted = false;
    try {
      if (
        (args.check && (args.reserve || args.release || args.reconcile || args.reservation !== null)) ||
        (args.reserve && (args.release || args.reconcile)) ||
        (args.reconcile && args.reservation !== null)
      ) {
        throw new Error('gate-round modes and reservation tokens cannot be combined this way.');
      }
      // 🔴 Inside the `try`, and a review round is why. Left outside it, a rig whose
      // `.claude/scripts/` predates this CLI printed a raw `ERR_MODULE_NOT_FOUND`
      // and exited 1 — which `pr-ship` step 0 would have read as "rounds
      // exhausted" and escalated a healthy item on. This file already records that
      // exact lesson about `resolveAdapter` fifty lines below; the reason it
      // repeated is that the lesson was written as prose and not as a test.
      const { gateRoundVerdict } = await import('./core.mjs');
      const {
        reconcileEvidenceGateRounds,
        consumeReservedEvidenceGateRound,
        gateRoundReservationFor,
        gateRoundsPathFor,
        releaseGateRoundReservation,
        reserveGateRound,
      } =
        await import('./gate-rounds.mjs');

      const configPath = args.config ?? join(projectRoot, '.claude', 'queue.json');
      const config = loadConfig(configPath);
      // An explicit `--config` keeps its counter beside it, so a run pointed at a
      // temp config never touches this checkout's real counts.
      const roundsPath = args.config
        ? configPath.replace(/(\.json)?$/, '.gate-rounds.json')
        : gateRoundsPathFor(projectRoot);

      // 🔴 Validate the cap BEFORE counting. A review round measured what the other
      // order costs: with `maxGateRounds: 0` every attempt recorded a round and then
      // exited 1, while this command's own message told the caller to fix the cause
      // and run step 0 again — so three attempts at a broken config left the branch
      // at three rounds and the next honest call refused a healthy item. A failed
      // run must not spend budget, and the message below must not have to lie about
      // whether it did.
      const verdictFor = (rounds) => gateRoundVerdict(rounds, config.options?.maxGateRounds);
      verdictFor(0);

      // 🔴 And refuse a checkout that cannot ship BEFORE counting (AR-141): a
      // dirty tree or an unpushed HEAD means the round — and the fan-out's
      // verdicts — would name a head that never reaches CI. Two rounds were once
      // counted ahead of a commit pre-commit then refused. Thrown, so it lands
      // in the exit-1 path below: not an exhausted cap, nothing counted.
      const gitRoot = projectRootOfConfig(configPath) ?? projectRoot;
      const shippable = checkoutIsShippable(gitRoot, { counterPath: roundsPath });
      if (!shippable.ok) throw new Error(`${shippable.why} (nothing was counted)`);

      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: gitRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: withoutGitLocation(),
      }).trim();
      let runDir = null;
      let decisions = [];
      let runSeqFloor = 0;
      let readRun;
      let withRunJournalLocks;
      if (process.env.RIG_RUN_DIR) {
        runDir = realpathSync(process.env.RIG_RUN_DIR);
        ({ readRun, withRunJournalLocks } = await import('../run-journal.mjs'));
        ({ decisions } = readRun({ runDir }));
        runSeqFloor = Math.max(0, ...decisions.map((decision) => decision.seq));
      }
      const isValidReviewerFanOut = (decision, expectedHead = head) =>
        decision.gate === 'reviewer-fan-out' &&
        decision.verdict === 'launched' &&
        decision.headSha === expectedHead &&
        Array.isArray(decision.reviewers) &&
        decision.reviewers.length > 0 &&
        decision.reviewers.every((reviewer) => typeof reviewer === 'string' && reviewer.trim() !== '');
      const fanOutsForReservation = (reservation, records = decisions) =>
        reservation !== null
          ? records.filter(
              (decision) =>
                isValidReviewerFanOut(decision, reservation.head) &&
                decision.seq > reservation.seqFloor &&
                decision.why === `gate-round reservation: ${reservation.token}`,
            )
          : [];
      const evidenceIdentitiesForReservation = (reservation, records) =>
        fanOutsForReservation(reservation, records).map((decision) =>
          JSON.stringify([reservation.runDir, decision.seq]),
        );
      const hasUnaccountedReservationEvidence = ({
        receipts = {},
        reservations = [],
        completedReservations = [],
        releasedReservations = [],
      }) => {
        const bindings = [...reservations, ...completedReservations, ...releasedReservations]
          .filter((reservation) => reservation.branch === args.branch);
        return bindings.some((reservation) => {
          const { decisions: freshDecisions } = readRun({ runDir: reservation.runDir });
          const unrecorded = evidenceIdentitiesForReservation(reservation, freshDecisions)
            .filter((identity) => !(receipts[args.branch] ?? []).includes(identity));
          const allowance = reservations.includes(reservation) ? 1 : 0;
          return unrecorded.length > allowance;
        });
      };

      // RP-442: past the base cap, `--authorized` buys exactly one round, and
      // only for a durable extra-gate-round authorization bound to this ticket,
      // branch and head that no reviewer has answered yet. Refused without
      // counting, like an exhausted cap.
      const { gateRoundsFor } = await import('./gate-rounds.mjs');
      const spent = gateRoundsFor({ branch: args.branch, roundsPath });
      if (args.authorized && !runDir) {
        throw new Error('--authorized needs the declared RIG_RUN_DIR that holds its authority evidence.');
      }
      if (args.check && args.authorized && spent >= verdictFor(0).max) {
        const { authorizedRoundFor, delegatedRoundBudget } = await import('../delegated-decision.mjs');
        const total = verdictFor(0).max + delegatedRoundBudget(config);
        const authorization =
          spent >= total
            ? { ok: false, why: `${args.branch} has spent ${spent} gate rounds, the cap of ${total}.` }
            : authorizedRoundFor({
                projectRoot: gitRoot,
                ticket: args.ticket,
                branch: args.branch,
                runDir,
              });
        if (!authorization.ok) {
          process.stderr.write(`DELEGATED ROUND REFUSED — ${authorization.why} Nothing was counted.\n`);
          process.exit(2);
        }
        process.stdout.write(`gate round precheck on ${args.branch}: ${spent} of ${total} spent.\n`);
        process.exit(0);
      }
      if (args.reserve) {
        if (!runDir) throw new Error('--reserve needs a declared RIG_RUN_DIR to bind the launch to its journal.');
        if (args.reservation !== null) {
          const active = gateRoundReservationFor({
            branch: args.branch,
            roundsPath,
            token: args.reservation,
          });
          if (active === null || active.head !== head || active.runDir !== runDir) {
            throw new Error('the gate-round reservation does not belong to this branch, head and run.');
          }
          process.stdout.write(`gate round reservation ${args.reservation} resumed; no launch permission was granted.\n`);
          process.exit(0);
        }
        let max = verdictFor(0).max;
        let ticket = null;
        let authorizationHead = null;
        let authorizationJournalDirsFor = null;
        let authorizationFor = null;
        let lockedAuthorizationJournalDirs = [];
        if (spent >= max && args.authorized) {
          const { authorizedRoundFor, delegatedRoundBudget, journalDecisionRunDirs } =
            await import('../delegated-decision.mjs');
          max += delegatedRoundBudget(config);
          const authorization =
            spent >= max
              ? { ok: false, why: `${args.branch} has spent ${spent} gate rounds, the cap of ${max}.` }
              : authorizedRoundFor({
                  projectRoot: gitRoot,
                  ticket: args.ticket,
                  branch: args.branch,
                  runDir,
                });
          if (!authorization.ok) {
            process.stderr.write(`DELEGATED ROUND REFUSED — ${authorization.why} Nothing was counted.\n`);
            process.exit(2);
          }
          ticket = args.ticket;
          authorizationHead = authorization.head;
          authorizationJournalDirsFor = journalDecisionRunDirs;
          authorizationFor = authorizedRoundFor;
        }
        const reservation = {
          branch: args.branch,
          head,
          runDir,
          seqFloor: runSeqFloor,
          token: randomUUID(),
          ticket,
          authorizationHead,
        };
        gateRoundStateMayHavePersisted = true;
        const reserved = reserveGateRound({
          branch: args.branch,
          roundsPath,
          reservation,
          max,
          hasUnaccountedEvidence: hasUnaccountedReservationEvidence,
          withEvidenceLock: ({ reservations, completedReservations, releasedReservations }, transition) => {
            const bindings = [...reservations, ...completedReservations, ...releasedReservations]
              .filter((candidate) => candidate.branch === args.branch);
            const authorizationJournalDirs =
              authorizationHead === null ? [] : authorizationJournalDirsFor(gitRoot, runDir);
            lockedAuthorizationJournalDirs = authorizationJournalDirs;
            return withRunJournalLocks(
              [
                ...bindings.map((candidate) => candidate.runDir),
                ...authorizationJournalDirs,
              ],
              () => {
                if (authorizationHead !== null) {
                  const fresh = authorizationFor({
                    projectRoot: gitRoot,
                    ticket: args.ticket,
                    branch: args.branch,
                    runDir,
                    journalDirs: authorizationJournalDirs,
                  });
                  if (!fresh.ok || fresh.head !== authorizationHead) {
                    return {
                      reserved: false,
                      authorizationRefused: true,
                      why: fresh.ok
                        ? 'the authorization changed while its journal boundary was held.'
                        : fresh.why,
                    };
                  }
                }
                return transition();
              },
            );
          },
          afterPersist: () => {
            if (authorizationHead === null) return null;
            const currentJournalDirs = authorizationJournalDirsFor(gitRoot, runDir);
            const lockedJournalDirs = new Set(lockedAuthorizationJournalDirs);
            const addedJournalDirs = currentJournalDirs.filter((dir) => !lockedJournalDirs.has(dir));
            const validate = () => {
              const fresh = authorizationFor({
                projectRoot: gitRoot,
                ticket: args.ticket,
                branch: args.branch,
                runDir,
                journalDirs: currentJournalDirs,
              });
              if (!fresh.ok || fresh.head !== authorizationHead) {
                return {
                  refused: true,
                  why: fresh.ok
                    ? 'the authorization changed after reservation persistence.'
                    : fresh.why,
                };
              }
              return null;
            };
            return addedJournalDirs.length > 0
              ? withRunJournalLocks(addedJournalDirs, validate)
              : validate();
          },
        });
        if (reserved.exhausted) {
          process.stderr.write(
            `GATE ROUNDS EXHAUSTED — ${reserved.spent} rounds plus ${reserved.held} reservation on ` +
              `${args.branch}, cap is ${max}.\n`,
          );
          process.exit(2);
        }
        if (reserved.pending) {
          throw new Error('this run already holds a gate-round reservation.');
        }
        if (reserved.pendingEvidence) {
          throw new Error(
            'a prior gate-round reservation has unaccounted reviewer fan-out evidence; consume it before admitting another launch.',
          );
        }
        if (reserved.authorizationUsed) {
          process.stderr.write(
            'DELEGATED ROUND REFUSED — this committed authorization already admitted a reservation. Nothing was counted.\n',
          );
          process.exit(2);
        }
        if (reserved.authorizationRefused) {
          process.stderr.write(`DELEGATED ROUND REFUSED — ${reserved.why} Nothing was counted.\n`);
          process.exit(2);
        }
        process.stdout.write(`gate round reservation ${reservation.token} created.\n`);
        process.exit(0);
      }
      if (args.release) {
        const reservation = gateRoundReservationFor({
          branch: args.branch,
          roundsPath,
          token: args.reservation,
        });
        if (reservation === null || reservation.runDir !== runDir) {
          throw new Error('the gate-round reservation does not belong to this declared run.');
        }
        gateRoundStateMayHavePersisted = true;
        const released = releaseGateRoundReservation({
          branch: args.branch,
          roundsPath,
          token: args.reservation,
          hasEvidenceForReservation: (binding) => {
            const { decisions: freshDecisions } = readRun({ runDir: binding.runDir });
            return fanOutsForReservation(binding, freshDecisions).length > 0;
          },
          withEvidenceLock: (binding, transition) =>
            withRunJournalLocks([binding.runDir], transition),
        });
        if (released.pendingEvidence) {
          throw new Error('the reservation already has matching reviewer fan-out evidence and cannot be released.');
        }
        process.stdout.write(`gate round reservation ${args.reservation} released.\n`);
        process.exit(0);
      }
      if (args.reconcile) {
        if (!runDir) throw new Error('--reconcile needs a declared RIG_RUN_DIR to scope historic evidence.');
        gateRoundStateMayHavePersisted = true;
        const reconciled = reconcileEvidenceGateRounds({
          branch: args.branch,
          roundsPath,
          evidenceIdentities: decisions
            .filter((decision) => isValidReviewerFanOut(decision) && decision.why === null)
            .map((decision) => JSON.stringify([runDir, decision.seq])),
        });
        process.stdout.write(`reconciled ${reconciled.recorded} historic reviewer fan-out record(s).\n`);
        if (reconciled.rounds > verdictFor(0).max) {
          process.stderr.write(
            `GATE ROUNDS EXHAUSTED — ${reconciled.rounds} rounds on ${args.branch}, cap is ${verdictFor(0).max}.\n`,
          );
          process.exit(2);
        }
        process.exit(0);
      }
      if (args.reservation !== null) {
        if (!runDir) throw new Error('--reservation needs the declared run that holds it.');
        let binding = null;
        let fanOuts = 0;
        gateRoundStateMayHavePersisted = true;
        const consumed = consumeReservedEvidenceGateRound({
          branch: args.branch,
          roundsPath,
          token: args.reservation,
          evidenceForReservation: (candidate) => {
            if (candidate.runDir !== runDir) {
              throw new Error('the gate-round reservation does not belong to this declared run.');
            }
            binding = candidate;
            const { decisions: freshDecisions } = readRun({ runDir: candidate.runDir });
            const evidence = evidenceIdentitiesForReservation(candidate, freshDecisions);
            fanOuts = evidence.length;
            return evidence;
          },
          withEvidenceLock: (candidate, transition) =>
            withRunJournalLocks([candidate.runDir], transition),
        });
        fanOuts = consumed.completed?.fanOuts ?? consumed.fanOuts ?? fanOuts;
        if (fanOuts > 1) {
          throw new Error(
            'the reservation covered one launch but has multiple matching reviewer fan-outs; reconcile the extra evidence before continuing.',
          );
        }
        if (consumed.completed) {
          process.stdout.write(`gate round reservation ${args.reservation} was already consumed as round ${consumed.rounds}.\n`);
          process.exit(0);
        }
        if (consumed.released) {
          throw new Error(
            'the released reservation received reviewer fan-out evidence; it was counted but remains a canceled launch.',
          );
        }
        const max =
          binding.ticket !== null && binding.authorizationHead !== null
            ? verdictFor(0).max + (await import('../delegated-decision.mjs')).delegatedRoundBudget(config)
            : verdictFor(0).max;
        const verdict = gateRoundVerdict(consumed.rounds, max);
        process.stdout.write(
          `gate round reservation ${args.reservation} consumed as round ${consumed.rounds}.\n` +
            `gate round ${verdict.rounds} of ${verdict.max} on ${args.branch}.\n` +
            (verdict.rounds === verdict.max
              ? '  This is the last round this branch gets. If it holds again, the item ' +
                'is escalated rather than re-reviewed.\n'
              : ''),
        );
        process.exit(0);
      }
      if (args.check && spent < verdictFor(0).max) {
        process.stdout.write(
          `gate round precheck on ${args.branch}: ${spent} of ${verdictFor(0).max} spent.\n`,
        );
        process.exit(0);
      }
      if (!args.check && !args.authorized && spent >= verdictFor(0).max) {
        const verdict = verdictFor(spent + 1);
        process.stderr.write(
          `GATE ROUNDS EXHAUSTED — ${spent} rounds on ${args.branch}, cap is ` +
            `${verdict.max}: ${verdict.stop}.\n` +
            '  Do not run another round. The item stops here and goes back to a human ' +
            'with the round count and whatever the last gate reported. Whether those ' +
            'rounds were paying off is the reader\'s judgement — this command measured ' +
            'only the count (AR-115).\n' +
            '  Raising the cap to get one more pass on THIS item is the move this ' +
            'refusal exists to prevent.\n',
        );
        process.exit(2);
      }
      if (!args.check) {
        throw new Error('a reservation token is required to consume a reviewer fan-out; use --reconcile for historic tokenless evidence.');
      }
      const verdict = verdictFor(spent + 1);
      process.stderr.write(
        `GATE ROUNDS EXHAUSTED — ${spent} rounds on ${args.branch}, cap is ` +
          `${verdict.max}: ${verdict.stop}.\n` +
          '  Do not run another round. The item stops here and goes back to a human ' +
          'with the round count and whatever the last gate reported. Whether those ' +
          'rounds were paying off is the reader\'s judgement — this command measured ' +
          'only the count (AR-115).\n' +
          '  Raising the cap to get one more pass on THIS item is the move this ' +
          'refusal exists to prevent.\n',
      );
      process.exit(2);
    } catch (error) {
      // 🔴 Exit 1, never 2, and the message says so. Exit 2 means one thing only —
      // the rounds are spent — because `pr-ship` acts on it by ending the task. A
      // broken config, an unreadable counter or a detached checkout must not be
      // read as a spent cap.
      process.stderr.write(
        `gate-round could not run: ${error.message}\n` +
          (gateRoundStateMayHavePersisted
            ? '  This is NOT an exhausted cap (that is exit 2). Gate-round state or a receipt may have ' +
              'persisted. Inspect the counter and receipt before deciding whether to retry.\n'
            : '  This is NOT an exhausted cap (that is exit 2). Fix the cause and run step ' +
              '0 again: a bad config, a bad cap, a detached checkout, a dirty tree or an ' +
              'unpushed HEAD is refused before any round is counted, so retrying costs nothing.\n'),
      );
      process.exit(1);
    }
  }

  // A missing module is NOT read as "no state". A run that could not read its
  // state would silently lose the escalation streak and the regression verdict
  // — the two conditions that exist to stop it — so this fails closed, into a
  // message the operator can act on.
  //
  // 🔴 **Loaded unconditionally, and ahead of the adapter, because the adapters
  // import it statically.** An earlier version loaded it dynamically and only
  // behind `RIG_RUN_DIR`, reasoning that a rig carrying an older
  // `.claude/scripts/` should still get a readable message. That reasoning was
  // sound and the code did not deliver it: all three adapters now
  // `import { recordEscalation } from '../run-state.mjs'`, so a rig missing the
  // module died inside `resolveAdapter` below and the operator saw a raw
  // `Cannot find module` naming an adapter. The refusal was unreachable — and
  // its test passed anyway, because the module's own filename satisfied the
  // pattern it matched on. The load lives here; the READ stays behind the
  // declaration, because a session with no run directory has no state to read
  // and must keep working exactly as before.
  let readStateForSelection;
  let stopInputsOf;
  let recordTakeUp;
  let recordRevalidationHold;
  let previousTakeUp;
  let previousRunEvidence;
  try {
    ({
      readStateForSelection,
      stopInputsOf,
      recordTakeUp,
      recordRevalidationHold,
      previousTakeUp,
      previousRunEvidence,
    } = await import('../run-state.mjs'));
  } catch (error) {
    process.stderr.write(
      `run state: ${error.message}\n` +
        '  the run state module could not be loaded, so the escalation streak and the ' +
        'deploy verdict cannot be read. Those are stop conditions, and a run that ' +
        'cannot read them must not select work.\n',
    );
    process.exit(1);
  }

  let config;
  let state;
  let adapter;
  // Declared out here because the plan path is derived from it further down.
  let configPath;
  try {
    configPath = args.config ?? join(projectRoot, '.claude', 'queue.json');
    config = loadConfig(configPath);
    // An explicit `--config` keeps its own state beside it, verbatim: a run
    // pointed at a temp config must not pick up this checkout's real tier.
    // Without one, the state comes from the MAIN checkout, so a selection made
    // inside a worktree sees what a close made anywhere recorded.
    state = loadState(
      args.config
        ? statePathFor(configPath)
        : join(mainCheckoutRoot(projectRoot), '.claude', 'queue.state.json'),
    );
    adapter = await resolveAdapter(config.adapter ?? 'plan-md');
    if (
      config.options?.scope !== undefined &&
      config.options.scope !== null &&
      adapter.supportsScope === false
    ) {
      throw new Error(
        `${adapter.name} does not support options.scope: PLAN.md markers are not tracker labels, so ` +
          'a label scope cannot select a narrower queue. Use a tracker adapter with labels instead.',
      );
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }

  // 🔴 The run-level stop is decided BEFORE the queue is read, because those
  // conditions are not about the queue. A run that has escalated twice in a row
  // has hit a systemic wall, and a run that deployed a regression must start no
  // new work on top of it — asking the tracker first would spend a network call
  // and, worse, would report `queue-unreadable` for an unreachable tracker when
  // the truthful answer is that this run was already over.
  //
  // The values come from the run's own state file rather than from the
  // session's memory, which is what three of `stopConditionOf`'s parameters
  // were waiting for: every branch was live, and nothing ever supplied them.
  //
  // The fourth, `killSwitch`, is still not passed here and that is deliberate —
  // `guard-bash` denies the merge at the tool layer and preflight reads the flag,
  // so a second answer to "is the brake on" would be the disagreement
  // `invariants.md` forbids. Selection therefore does NOT stop on the brake, and
  // the `loop` skill tells the run to keep checking it between tasks.
  //
  let runState;
  try {
    runState = process.env.RIG_RUN_DIR
      ? readStateForSelection(process.env.RIG_RUN_DIR)
      : {};
  } catch (error) {
    const stop = {
      kind: 'run-state-unreadable',
      success: false,
      why: `${error.message}; the run may contain a stop condition, so selection is refused.`,
      stopClass: RUN_STOP_CLASS['run-state-unreadable'],
    };
    process.stdout.write(
      args.json
        ? `${JSON.stringify({ stop, revalidation: null }, null, 2)}\n`
        : `queue: ${stop.kind}\n  ${stop.why}\n`,
    );
    process.exit(1);
  }
  // `state.json` is the fast stop input; the append-only journal is the durable
  // run evidence that can reconstruct it after an absent or valid-but-empty
  // state file. Reuse the shared temporal resolution rule rather than growing
  // a second definition of "unresolved" in selection. A broken journal keeps
  // its established lost-trace behaviour; a readable unresolved detection can
  // never be erased merely by deleting the derived state cache.
  if (process.env.RIG_RUN_DIR && !runState.revalidationHold) {
    try {
      const [{ readRun }, { unresolvedBlockingDetectionOf }] = await Promise.all([
        import('../run-journal.mjs'),
        import('../lib/revalidation-evidence.mjs'),
      ]);
      const recovered = unresolvedBlockingDetectionOf(
        readRun({ runDir: process.env.RIG_RUN_DIR }).events,
      );
      if (recovered) runState = { ...runState, revalidationHold: recovered };
    } catch {
      // The journal's read/write failure contract is handled at its existing
      // call site below. This reconciliation only restores evidence it can
      // validate; it never guesses a detection from unreadable bytes.
    }
  }
  let stopInputs;
  try {
    // Read through the module that owns the vocabulary, never field by field
    // here: a value the reader cannot interpret must not arrive as "no stop",
    // and deciding that at the call site is how the two halves drift.
    stopInputs = stopInputsOf(runState);
  } catch (error) {
    process.stderr.write(
      `${error.message}\n  the run declared a state file this cannot act on, so no ` +
        'item is selected. Stop conditions read from it, and an unreadable one is ' +
        'not the same as an absent one.\n',
    );
    process.exit(1);
  }
  const runStop = stopConditionOf({
    // `candidates: 1` says "not the empty-queue case" — the queue has not been
    // read yet and must not be reported on here. Only the conditions that
    // outrank it can fire from this call.
    candidates: 1,
    ...stopInputs,
  });
  if (runStop) {
    // `renderNext`, not a second copy of its format — an operator reading two
    // differently-worded stop lines has no way to know they came from one rule.
    process.stdout.write(
      args.json ? `${JSON.stringify({ stop: runStop }, null, 2)}\n` : renderNext(null, runStop),
    );
    // The exit code follows `stop.success`, exactly as the empty-queue path
    // does. A budget stop is a clean end of session — reporting it as a failure
    // would tell a wrapper that the run broke, and `--json` already says
    // `"success": true` right beside the code that contradicted it.
    process.exit(runStop.success ? 0 : 1);
  }

  let tickets;
  try {
    // Awaited so an adapter may be async (jira) or plain (plan-md, github-issues)
    // without the CLI caring which.
    tickets = await adapter.listEligible(optionsWithPlanPath(config.options, configPath));
  } catch (error) {
    // Never fall back to memory or to a stale copy for a queue.
    const stop = stopConditionOf({ queueReadable: false });
    process.stdout.write(
      args.json
        ? `${JSON.stringify({ stop, error: String(error.message ?? error) }, null, 2)}\n`
        : `queue: ${stop.kind}\n  ${stop.why}\n  ${error.message ?? error}\n`,
    );
    process.exit(1);
  }

  if (args.command === 'hygiene') {
    // RP-223: `options.staleInProgressDays` follows the same validate-before-use
    // convention as `options.maxGateRounds` (`gateRoundVerdict`, above) — a bad
    // value is refused loudly, naming the key, rather than silently defaulted.
    const staleInProgressDaysOption = config.options?.staleInProgressDays;
    if (
      staleInProgressDaysOption !== undefined &&
      (typeof staleInProgressDaysOption !== 'number' ||
        !Number.isFinite(staleInProgressDaysOption) ||
        staleInProgressDaysOption <= 0)
    ) {
      process.stderr.write(
        `options.staleInProgressDays must be a positive finite number, got ` +
          `${JSON.stringify(staleInProgressDaysOption)}.\n`,
      );
      process.exit(1);
    }
    const staleInProgressDays = staleInProgressDaysOption ?? DEFAULT_STALE_IN_PROGRESS_DAYS;

    // The proposals on file are checked too (AR-116): a proposal names the commit
    // it was measured against, and one whose cited paths moved since is reported
    // as possibly overtaken. Git runs here, once per distinct `asOf`, against the
    // project this script belongs to; `core.mjs` only decides.
    const proposals = await adapter.listProposals(optionsWithPlanPath(config.options, configPath));
    // The checkout the proposals describe is the project the config names — an
    // explicit `--config <root>/.claude/queue.json` points at that root — and
    // this script's own project only when the config implies none.
    const gitRoot = projectRootOfConfig(configPath) ?? projectRoot;
    const head = headShaOf({ cwd: gitRoot });
    const changedByAsOf = new Map();
    const overtaken = proposals
      .map((proposal) => {
        const asOf = asOfOf(proposal.body);
        if (asOf && !changedByAsOf.has(asOf)) {
          changedByAsOf.set(asOf, changedSinceOf({ cwd: gitRoot, asOf, head: head ?? 'HEAD' }));
        }
        return overtakenOf({
          id: proposal.id,
          asOf,
          citedPaths: citedPathsOf(proposal.body),
          head,
          changedSince: asOf ? changedByAsOf.get(asOf) : null,
        });
      })
      .filter(Boolean);
    const owner = config.options?.owner ?? null;
    // `Date.now()` at the edge only — `staleInProgressOf` itself takes `now` as
    // a parameter and never reads the clock (`.claude/rules/node-ts.md`).
    const now = Date.now();
    const findings = [
      ...tickets
        .map((ticket) => staleInProgressOf(ticket, { now, days: staleInProgressDays }))
        .filter(Boolean),
      ...tickets.map((ticket) => hygieneOf(ticket, { owner })).filter(Boolean),
      ...overtaken,
    ];
    process.stdout.write(
      args.json
        ? `${JSON.stringify({ findings }, null, 2)}\n`
        : findings.length === 0
          ? `queue hygiene: ${tickets.length} item(s) and ${proposals.length} proposal(s) ` +
            'checked — nothing stale.\n'
          : `${findings.map((f) => `  [${f.kind}] ${f.id} — ${f.why}`).join('\n')}\n`,
    );
    process.exit(0);
  }

  // RP-221: this run's own tracker identity — the tracker account the
  // credentials belong to, never anything about the harness or machine
  // running the loop — resolved here for `selectNext` below. This CLI never
  // calls `adapter.claim()` at all (the loop skill's take-up step calls it
  // separately, from its own process); round 2 gave `claim()` the same
  // resolution as a fallback for when its own `currentActor` option is
  // omitted, so nothing here needs to thread this value into a claim call
  // that does not exist on this path. `plan-md` exports no `currentActor`
  // (it has no tracker account to ask), so this stays `null` there and every
  // item is unaffected, exactly as before. Never logged, never journalled,
  // never written to stdout: only `selectNext` ever sees it.
  const currentActor =
    typeof adapter.currentActor === 'function' ? await adapter.currentActor() : null;

  // RP-273: `options.scope` — already board-overlaid by `resolveBoard`, so
  // `boards.<name>.scope` reaches here the same way `options.scope` does. A
  // malformed scope is refused loudly, naming `scope`, rather than silently
  // running unscoped: see the `catch` around this call.
  const scope = config.options?.scope ?? null;
  // Hoisted so the RP-618 refusal-2 re-selection loop below can call
  // `selectNext` again, against a tickets list with the attempt-held id(s)
  // removed, with exactly the same options the first call used.
  const selectOptions = {
    // The state file wins: it is what a close actually recorded. A tier left
    // in the config is a hand-written hint at best, and it is the composed
    // file, so it cannot be the live value.
    lastCompletedTier: state.lastCompletedTier ?? config.lastCompletedTier ?? null,
    // Same precedence, for the same reason as the tier above: `queue.json` is
    // composed by the sync script and drift-checked, so declaring a trigger
    // fired there means editing a generated file — and the declaration is a
    // fact about THIS run, not about the rig's configuration.
    //
    // The config keeps working as a fallback rather than being dropped:
    // nothing in this repository or its templates ever writes the key, but a
    // rig owner who hand-added one would otherwise find their auto-trigger
    // items silently unselectable, and an item that stops being offered
    // announces itself nowhere.
    //
    // Replacement, not a merge: a per-key merge would make a stale config
    // entry impossible to retract, so "not this time" would again require
    // editing the generated file this move exists to get out of.
    triggersFired: runState.triggersFired ?? config.triggersFired ?? null,
    // This checkout's name, for the owner marker (AR-132). Absent means the
    // checkout cannot confirm a match, and an owned item is held.
    owner: config.options?.owner ?? null,
    currentActor,
    scope,
  };
  const selectNextOrDie = (candidateTickets) => {
    try {
      return selectNext(candidateTickets, selectOptions);
    } catch (error) {
      // RP-273: a malformed scope throws inside `selectNext`, naming `scope` —
      // refused rather than silently running unscoped. One line on stderr, no
      // stack trace, nothing selected.
      process.stderr.write(`queue: selection refused — ${error.message}\n`);
      process.exit(1);
    }
  };
  let result = selectNextOrDie(tickets);
  // `claimRoot` is the config-implied project root (the same root the claim
  // write below uses) — hoisted here, ahead of the `stop`/`list` logic, so
  // the RP-618 refusal immediately below can resolve the runner's store
  // against the same root before either one runs.
  const configuredProjectRoot = projectRootOfConfig(configPath);
  const claimRoot = configuredProjectRoot ?? projectRoot;

  // RP-618 refusal 2 (design note v2, item c): `next` refuses an item that
  // has an attempt record in the runner's store, before the SELECT write
  // further below — skipping only that item and trying the next eligible
  // candidate, never nulling the whole selection while one remains
  // (controller decision D1; turns green
  // `test/template/queue-runner-refusal.test.ts` (absent in a generated rig)
  // › "AR-1 carries the attempt record and is skipped with a cause core.mjs
  // recognises; AR-2 is selected"). The held item's cause is `in-progress`,
  // reused from `core.mjs`'s own closed vocabulary rather than a new,
  // unrecognised string — the runner holding an attempt record is exactly
  // "another session may be on it", the same reading that cause already
  // carries.
  //
  // The store directory simply not existing is read as "no store": inert,
  // exactly as it is for a workflow-only install that never shipped the
  // runner layer. A `commonDirOf` throw (dubious ownership, a git too old
  // for `--path-format`, a broken binary) HOLDS `next` instead of silently
  // reading it as "no store" (controller decision D2; turns green the same
  // test file › "commonDirOf raising (dubious ownership) holds AR-1 rather
  // than selecting and claiming it").
  if (args.command === 'next') {
    const heldByAttempt = [];
    // RP-618 gate-round-1 blocker fix: an id the runner's own validated
    // record-path builder (`attemptRecordPathOf`, `queue/checkout.mjs`) rejects
    // is never joined into a store path at all — it is skipped with a
    // recognised cause, exactly like a held attempt record, and selection
    // continues rather than crashing on `claim-records.mjs`'s own
    // `ticketIdOf` further below. `attemptRecordPathOf` is imported — the one
    // validated builder, not a second copy of its regex — so this check and
    // `runner/attempts.mjs`'s own acquire path stay the same decision.
    const heldByInvalidId = [];
    // `commonDirOf` is resolved ONCE, ahead of the loop: a failure here is a
    // store failure, never the invalid-id reason below — see
    // `test/template/queue-runner-refusal.test.ts` (absent in a generated
    // rig) › "holds next on a commonDirOf failure, and valid ids AR-1/AR-2
    // are never reported as an invalid attempt-store key".
    let storeFailureReason = null;
    let commonDir;
    try {
      commonDir = commonDirOf(claimRoot);
    } catch (error) {
      storeFailureReason = `the runner attempt store could not be resolved: ${error.message}`;
    }
    while (result.ticket && storeFailureReason === null) {
      let attemptPath;
      try {
        attemptPath = attemptRecordPathOf(commonDir, result.ticket.id);
      } catch {
        heldByInvalidId.push(result.ticket.id);
        result = selectNextOrDie(
          tickets.filter(
            (ticket) =>
              !heldByAttempt.includes(ticket.id) && !heldByInvalidId.includes(ticket.id),
          ),
        );
        continue;
      }
      let hasAttemptRecord;
      try {
        // `statSync` rather than `existsSync`: only ENOENT/ENOTDIR reads as
        // "no record"; any other error holds `next` — see the generator's
        // test/template/queue-runner-refusal.test.ts (absent in a generated
        // rig) › "an unreadable attempts
        // directory holds next rather than selecting as if no record existed".
        statSync(attemptPath);
        hasAttemptRecord = true;
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          hasAttemptRecord = false;
        } else {
          storeFailureReason = `the runner attempt store could not be resolved: ${error.message}`;
          break;
        }
      }
      if (!hasAttemptRecord) break;
      heldByAttempt.push(result.ticket.id);
      result = selectNextOrDie(
        tickets.filter(
          (ticket) => !heldByAttempt.includes(ticket.id) && !heldByInvalidId.includes(ticket.id),
        ),
      );
    }
    const attemptSkips = heldByAttempt.map((id) => ({
      id,
      reason:
        'runner-attempt — the runner holds an attempt record for this item; the 1.x loop does not take it',
      causes: ['in-progress'],
    }));
    const invalidIdSkips = heldByInvalidId.map((id) => ({
      id,
      reason:
        'runner-attempt — this id is not a valid runner attempt-store key and is never joined into the store path',
      causes: ['in-progress'],
    }));
    if (storeFailureReason !== null && result.ticket) {
      attemptSkips.push({ id: result.ticket.id, reason: storeFailureReason, causes: ['in-progress'] });
      result = { ...result, ticket: null };
    }
    if (attemptSkips.length > 0 || invalidIdSkips.length > 0) {
      result = { ...result, skipped: [...result.skipped, ...attemptSkips, ...invalidIdSkips] };
    }
  }

  // The skipped records travel with the count: without them "nothing left" and
  // "everything left is held back" both print as an empty queue, and only one of
  // the two means the queue needs refilling.
  const stop = result.ticket
    ? null
    : stopConditionOf({ candidates: 0, skipped: result.skipped });

  if (args.command === 'list') {
    await new Promise((resolve, reject) => {
      process.stdout.write(`${JSON.stringify({ tickets, ...result }, null, 2)}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    process.exit(0);
  }

  // 🔴 A journal nothing calls records nothing. Selection is a gate — it decides
  // what the run works on and why every other item was passed over — so this is
  // the call site the run journal ships with, rather than a writer nobody
  // invokes.
  //
  // It writes only when the run DECLARED its directory. Inventing one here would
  // make this CLI a second owner of the `.claude/runs/<run-id>/` convention, and
  // a default derived from `projectRoot` would land the trace inside the very
  // template tree this repository publishes.
  const runDir = process.env.RIG_RUN_DIR;
  // Revalidation at SELECT: the selected item against its durable claim
  // fingerprints. It runs with or without a declared run; only the evidence
  // log is run-scoped. Otherwise an attended first SELECT would bypass the
  // cross-harness baseline the next unattended resume requires.
  //
  // Take-up markers remain attached as compatibility evidence. `baseline`
  // says where that evidence came from; neither it nor `updatedAt` contributes
  // to the claim result or decides whether the first claim may be created.
  let revalidation = null;
  if (result.ticket && configuredProjectRoot !== null) {
    const own = runDir ? runState.takeUps?.[result.ticket.id] : undefined;
    const prior =
      runDir && own === undefined && typeof previousTakeUp === 'function'
        ? previousTakeUp(runDir, result.ticket.id)
        : null;
    const snapshot = own ?? prior?.updatedAt ?? null;
    // SELECT events are the sole authority for whether this is first sight or
    // a resume. A take-up may still supply the compatibility snapshot above,
    // but it never enters this decision. Every sibling journal comes from the
    // same bounded resolver as the marker lookup so the evidence windows cannot
    // drift apart.
    let selectedBefore = false;
    let resumeEvidenceError = null;
    if (runDir) {
      let journal = null;
      try {
        journal = await import('../run-journal.mjs');
      } catch {
        selectedBefore = true;
        resumeEvidenceError = 'current run journal module is unreadable or missing';
      }
      const selectedIn = (candidateRunDir) =>
        journal.readRun({ runDir: candidateRunDir }).events.some(
          (event) =>
            event.kind === 'revalidation' &&
            event.data?.point === 'SELECT' &&
            String(event.data?.ticket) === String(result.ticket.id) &&
            typeof event.data?.result === 'string' &&
            typeof event.data?.sourcePointer === 'string',
        );
      if (journal) {
        try {
          selectedBefore = selectedIn(runDir);
        } catch {
          selectedBefore = true;
          resumeEvidenceError = 'current run journal is unreadable or invalid';
        }
      }
      if (journal && !selectedBefore) {
        let candidates = [];
        let complete;
        try {
          const previous = previousRunEvidence(runDir);
          candidates = previous.runDirs;
          complete = previous.complete;
        } catch {
          complete = false;
        }
        let unreadablePrior = false;
        for (const candidateRunDir of candidates) {
          try {
            if (selectedIn(candidateRunDir)) {
              selectedBefore = true;
              break;
            }
          } catch {
            unreadablePrior = true;
          }
        }
        if (!selectedBefore && (!complete || unreadablePrior)) {
          selectedBefore = true;
          resumeEvidenceError = !complete
            ? 'prior run journal search is incomplete or truncated by its safety limit'
            : 'prior run journal is unreadable or invalid';
        }
      }
    }
    const targetSha = targetShaOf(claimRoot);
    let claim = null;
    if (targetSha === null) {
      try {
        execFileSync('git', ['-C', claimRoot, 'config', '--get', 'remote.origin.url'], {
          env: withoutGitLocation(),
          stdio: 'ignore',
        });
        claim = unverifiableResult({
          ticket: result.ticket,
          point: 'SELECT',
          reason: 'configured origin has no usable remote default',
        });
      } catch (error) {
        if (error?.status !== 1) {
          claim = unverifiableResult({
            ticket: result.ticket,
            point: 'SELECT',
            reason: 'configured origin could not be inspected',
          });
        }
      }
    }
    claim ??= revalidateClaim({
      projectRoot: claimRoot,
      ticket: result.ticket,
      point: 'SELECT',
      claimedState: adapter.claimedState,
      targetSha,
      allowCreate: true,
      isResume: selectedBefore,
    });
    if (resumeEvidenceError && claim.result === 'UNVERIFIABLE') {
      claim = {
        ...claim,
        evidence: {
          ...claim.evidence,
          error: `${resumeEvidenceError}; ${claim.evidence?.error ?? 'claim cannot be verified'}`,
        },
      };
    }
    revalidation = {
      ...claim,
      observedAt: new Date().toISOString(),
      task: { from: snapshot, to: result.ticket.updatedAt ?? null },
      baseline: own !== undefined ? 'this-run' : prior ? 'previous-run' : null,
      ...(prior ? { baselineRun: prior.runDir } : {}),
    };
  }
  if (runDir) {
    let journal = null;
    try {
      journal = await import('../run-journal.mjs');
      journal.recordDecision({
        runDir,
        gate: 'item-selection',
        verdict: result.ticket ? `taken ${result.ticket.id}` : `stopped ${stop.kind}`,
        why: result.ticket ? result.ticket.title : stop.why,
        // The edge is where the clock is read: the journal itself takes `now` as
        // an argument, which is what keeps its records reproducible.
        now: new Date().toISOString(),
      });
      if (revalidation) {
        // The selection decision keeps its place as the run's first record; the
        // evidence log comes next, and only then (below, after the journal) does
        // the baseline move — a snapshot written before its event would leave a
        // crashed run with a marker and no record of what it was compared against.
        if (typeof journal.recordEvent === 'function') {
          journal.recordEvent({
            runDir,
            kind: 'revalidation',
            data: revalidation,
            now: new Date().toISOString(),
          });
        } else {
          // A rig carrying a run journal older than this CLI: the selection
          // stands, the comparison was made, only its record has nowhere to go.
          process.stderr.write(
            'run journal: this journal predates revalidation events, so the ' +
              'revalidation was not recorded.\n',
          );
        }
      }
    } catch (error) {
      // 🔴 Two failures wearing one face, and treating them alike was a defect
      // this gate caught. The journal asks the module which one this is — never
      // the message text, which would put the decision in two files and let them
      // drift the day someone improves the wording.
      // `?.` would guard a MISSING module and not a missing export. A rig can
      // carry a run journal older than this CLI — `upgrade` leaves a
      // locally-edited copy beside a new caller — and calling through to an
      // absent export crashed the CLI inside its own error handler: a raw stack
      // trace instead of the failure it was reporting.
      const classify = journal?.isTraceExhausted;
      if (typeof classify === 'function' && classify(error)) {
        // The trace is over and the work is not. This journal cannot accept
        // another record — it is append-only and every write re-reads it — so
        // exiting here would make one collision between two sessions leave the
        // queue unselectable FOREVER. Loud on stderr, and the selection still
        // goes out on stdout, because the queue was never the thing that failed.
        process.stderr.write(
          `run journal: ${error.message}\n` +
            `  the selection below was NOT recorded in ${runDir}. This run's trace ends ` +
            'here; the queue is fine, and a new run needs a new run directory.\n',
        );
      } else {
        // The other half: the declaration is empty, its directory is not there,
        // the path is not a directory, or the journal module is missing. Each is
        // the run pointing at something that was never set up — one `mkdir` or
        // one corrected variable away — and continuing would produce a run with
        // no trace at all, so this half does stop the selection. (A directory
        // deleted mid-run lands here too, and the same `mkdir` restores it.)
        process.stderr.write(`run journal: ${error.message}\n`);
        process.exit(1);
      }
    }
  }

  if (revalidation) {
    if (revalidation.action === 'hold' || revalidation.action === 'unverifiable') {
      recordRevalidationHold(runDir, revalidation);
    }
    // Its own try, after the journal's: a state file that cannot be written is
    // not the journal failing, and the selection stands either way — the
    // comparison was made and recorded; only the next baseline is lost.
    try {
      recordTakeUp(runDir, { id: result.ticket.id, updatedAt: result.ticket.updatedAt });
    } catch (error) {
      process.stderr.write(
        `run state: the take-up snapshot was NOT recorded in ${runDir} — ${error.message}\n` +
          '  the selection below stands; the baseline was not moved — the next revalidation ' +
          'of this item compares against the previous one, if any, or has none.\n',
      );
    }
  }

  process.stdout.write(
    args.json
      ? `${JSON.stringify({ ticket: result.ticket, skipped: result.skipped, stop, revalidation }, null, 2)}\n`
      : renderNext(result, stop, revalidation),
  );
  process.exit(revalidation?.action === 'hold' || revalidation?.action === 'unverifiable' ? 2 : 0);
}
