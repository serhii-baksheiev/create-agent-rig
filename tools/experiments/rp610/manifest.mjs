import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutGitLocation } from '../../../.claude/scripts/git-env.mjs';
import { isRulebookPath } from '../../../.claude/scripts/unattended-flag.mjs';

const COMMIT_ID = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 10_000;

function label(entry, index) {
  return `entry ${index + 1} (pr ${String(entry?.pr)})`;
}

function oneLine(error) {
  const detail = error?.stderr?.toString().trim() || error?.message || String(error);
  return detail.replace(/\s*\n\s*/g, ' ');
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: withoutGitLocation(),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
  });
}

function parseNumstat(output) {
  const fields = output.split('\0');
  const changes = [];

  for (let index = 0; index < fields.length;) {
    const header = fields[index];
    index += 1;
    if (header === '') continue;

    const parts = header.split('\t');
    if (parts.length !== 3 || !/^(\d+|-)$/.test(parts[0]) || !/^(\d+|-)$/.test(parts[1])) {
      throw new Error('unexpected numstat record');
    }

    let paths;
    if (parts[2] === '') {
      if (index + 1 >= fields.length) throw new Error('incomplete rename record');
      paths = [fields[index], fields[index + 1]];
      index += 2;
    } else {
      paths = [parts[2]];
    }

    changes.push({
      insertions: parts[0] === '-' ? 0 : Number(parts[0]),
      deletions: parts[1] === '-' ? 0 : Number(parts[1]),
      paths,
    });
  }

  return changes;
}

export function checkManifest(entries, { repo }) {
  const problems = [];
  const list = Array.isArray(entries) ? entries : [];

  if (!Array.isArray(entries) || list.length < 10 || list.length > 12) {
    problems.push(`manifest must contain 10 to 12 entries; found ${list.length}`);
    return problems;
  }

  const seenPrs = new Set();
  list.forEach((entry, index) => {
    const name = label(entry, index);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${name}: entry must be an object`);
      return;
    }

    if (seenPrs.has(entry.pr)) problems.push(`${name}: repeated pr ${String(entry.pr)}`);
    seenPrs.add(entry.pr);

    const malformed = ['merge', 'parent'].filter(
      (field) => typeof entry[field] !== 'string' || !COMMIT_ID.test(entry[field]),
    );
    for (const field of malformed) {
      problems.push(`${name}: ${field} must be 40 lowercase hex characters`);
    }
    if (malformed.length > 0) return;

    let actualParent;
    try {
      actualParent = git(repo, ['rev-parse', '--verify', `${entry.merge}^1`]).trim();
    } catch (error) {
      problems.push(`${name}: git rev-parse merge^1 failed: ${oneLine(error)}`);
      return;
    }

    if (actualParent !== entry.parent) {
      problems.push(`${name}: merge^1 is ${actualParent}, not parent ${entry.parent}`);
      return;
    }

    let changes;
    try {
      changes = parseNumstat(git(repo, ['diff', '--numstat', '-z', entry.parent, entry.merge]));
    } catch (error) {
      problems.push(`${name}: git diff --numstat failed: ${oneLine(error)}`);
      return;
    }

    const counted = changes.filter((change) =>
      change.paths.some((path) => !path.startsWith('.rig/')),
    );
    const actual = counted.reduce(
      (totals, change) => ({
        files: totals.files + 1,
        insertions: totals.insertions + change.insertions,
        deletions: totals.deletions + change.deletions,
      }),
      { files: 0, insertions: 0, deletions: 0 },
    );

    for (const field of ['files', 'insertions', 'deletions']) {
      if (entry[field] !== actual[field]) {
        problems.push(`${name}: ${field} is ${String(entry[field])}, git reports ${actual[field]}`);
      }
    }

    for (const path of new Set(changes.flatMap((change) => change.paths))) {
      if (isRulebookPath(path)) problems.push(`${name}: changed rulebook path ${path}`);
    }
  });

  return problems;
}

function invokedDirectly() {
  return process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
}

if (invokedDirectly()) {
  const file = process.argv[2];
  if (!file) {
    process.stdout.write('usage: node tools/experiments/rp610/manifest.mjs <file>\n');
    process.exitCode = 1;
  } else {
    try {
      const entries = JSON.parse(readFileSync(file, 'utf8'));
      const problems = checkManifest(entries, { repo: process.cwd() });
      if (problems.length > 0) {
        process.stdout.write(`${problems.join('\n')}\n`);
        process.exitCode = 1;
      } else {
        process.stdout.write(`${entries.length} replays verified\n`);
      }
    } catch (error) {
      process.stdout.write(`cannot check ${file}: ${oneLine(error)}\n`);
      process.exitCode = 1;
    }
  }
}
