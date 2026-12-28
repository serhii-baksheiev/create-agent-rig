/** Opens one pull request for a branch whose gate round shipped. Never merges, labels or edits. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeDiagnostic } from '../reconcile-external-prs.mjs';

const MAX_TITLE = 120;
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const titleOf = (item, title) => {
  const line = title.split('\n').map((part) => part.replace(UNSEEN, '').trim()).find((part) => part !== '');
  return (line === undefined ? item : `${item}: ${line}`).slice(0, MAX_TITLE);
};

const bodyOf = ({ item, head, round, reviewers, requiredChecks }) =>
  [
    `Item: ${item}`,
    `Reviewed commit: ${head}`,
    `Gate round ${round.number}${round.max === null ? '' : ` of ${round.max}`} ended in SHIP.`,
    `Reviewers: ${reviewers.join(', ')}.`,
    '',
    'The runner never merges.',
    'Reviewers were chosen by paths only; triggers based on content were not applied.',
    'The Definition of Done list was not walked; only the configured checks ran.',
    requiredChecks.length === 0
      ? 'No required checks are configured, so none were awaited.'
      : `Required checks (${requiredChecks.join(', ')}) were not awaited yet.`,
    '',
  ].join('\n');

const hold = (reason, answer) => ({
  result: 'hold',
  reason,
  ...(answer && { message: sanitizeDiagnostic(answer.stderr) || 'no readable answer from gh' }),
});

const isPullRequest = (pr) =>
  Number.isInteger(pr?.number) && typeof pr.url === 'string' && typeof pr.headRefOid === 'string';

/** The branch's one open pull request at `head`, a hold, or `null` when there is none. */
const findOpen = async ({ branch, base, head }, gh) => {
  const answer = await gh([
    'pr', 'list', '--head', branch, '--base', base, '--state', 'open', '--json', 'number,url,headRefOid',
  ]);
  let list = null;
  try {
    if (answer.status === 0 && !answer.timedOut) list = JSON.parse(answer.stdout);
  } catch {
    // An unreadable answer is the hold below.
  }
  if (!Array.isArray(list) || !list.every(isPullRequest)) return hold('pr-lookup-failed', answer);
  if (list.length > 1) return hold('pr-ambiguous');
  const [found] = list;
  if (!found) return null;
  const { number, url, headRefOid } = found;
  return { ...(headRefOid !== head && hold('pr-head-changed')), number, url };
};

export const openPullRequest = async (ctx, { remoteHead, gh }) => {
  if (remoteHead() !== ctx.head) return hold('pr-head-changed');

  const existing = await findOpen(ctx, gh);
  if (existing) return { result: 'reused', ...existing };

  const bodyFile = join(ctx.runDir, 'pull-request.md');
  writeFileSync(bodyFile, bodyOf(ctx));
  const created = await gh([
    'pr', 'create', '--base', ctx.base, '--head', ctx.branch,
    '--title', titleOf(ctx.item, ctx.title), '--body-file', bodyFile,
  ]);
  // A failed or timed-out create may still have opened it, so the list decides.
  const opened = await findOpen(ctx, gh);
  return opened ? { result: 'opened', ...opened } : hold('pr-create-failed', created);
};
