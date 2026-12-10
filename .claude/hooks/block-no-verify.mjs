// PreToolUse hook: the pre-commit gate may not be bypassed. A red check is a
// signal to fix, never to silence — so `--no-verify` (and `git commit -n`) is
// refused at the tool layer.
//
// Contract (Claude Code): JSON on stdin; exit 0 = allow, exit 2 = block, and
// stderr is shown to the agent as the reason.
//
// RP-522 (owner decision c25558, option (a)): `maskedTextOf` treats a
// heredoc BODY as data, not a command, only when the WHOLE command is
// exactly one heredoc matching `FIRST_LINE_GIT_COMMIT` or `FIRST_LINE_CAT`
// below, with its terminator line as the command's last line. See
// test/template/no-verify-drift-scope.test.ts (absent in a generated rig) ›
// "allows a commit message that merely mentions --no-verify or -n inside a
// heredoc body". Anything else is left out of masking entirely: the whole
// command scans exactly as written, as if `maskedTextOf` had never been
// called. See the same test file › "still refuses when anything follows
// the heredoc terminator line". This file owns exactly one invariant and
// stays readable because of it (see .claude/rules/invariants.md, "One
// invariant per hook").
//
// Every other disguised spelling collected in RP-522's rounds stays exactly
// what the owner decision calls it: a stated LIMIT of the text scan,
// documented here and pinned by test rather than parsed — each one is
// allowed by design, because this text scan cannot see it. Every token
// below is pinned in
// test/template/no-verify-drift-scope.test.ts (absent in a generated rig) ›
// "still allows every spelling in LIMIT_CLASSES, by design, today":
//
// A — allowed by design, this text scan cannot see it: `HUSKY=0 git commit`,
//     `declare -x HUSKY`, `set -a`, `-c core.hooksPath`,
//     `git config core.hooksPath`, `export GIT_DIR`, `env -C`, `pushd`,
//     `builtin cd`, `export GIT_CONFIG_GLOBAL`, `export HOME`.
// B — allowed by design, this text scan cannot see it: `bash -c '`,
//     `nested bash -c`, `env -S`, `eval "`, `$"`, `alias.`, `: "$(`.
// C — allowed by design, this text scan cannot see it: an `abbreviat`ion
//     such as `--no-veri`.
// D — allowed by design, this text scan cannot see it: `NV=`, `$GIT`,
//     `xargs`.
// Heredoc text is treated as data only in the two first-line shapes named
// above, and only when the heredoc is the whole command. Any other heredoc
// remains in the normal text scan, which strips quoted strings and looks only
// for recognised `git commit` or `git push` segments. It does not parse nested
// shell strings, so `bash -c "git commit --no-verify -m x"` is allowed,
// including inside another heredoc. It also does not connect tool calls: a
// `cat > x.sh` call may write a command that a later call executes.
import { readHookInput, refusalText, shellCommandOf } from './lib/hook-input.mjs';
import { SHELL_TOOLS } from '../scripts/lib/shell-tools.mjs';

// A command longer than this refuses outright, before any of the scanning
// below runs (.claude/rules/invariants.md, "a bound was crossed"). See
// test/template/no-verify-drift-scope.test.ts (absent in a generated rig) ›
// "refuses, rather than crashes on, a --no-verify commit with an oversized
// quoted argument".
const MAX_COMMAND_LENGTH = 100_000;

const OVERSIZED_MESSAGE =
  `BLOCKED — this command is longer than ${MAX_COMMAND_LENGTH} characters, too ` +
  'large to scan safely in one pass. Split it into smaller commands or ' +
  'simplify it and retry.\n';

// Shape 1 — the only `git` line this hook ever masks a heredoc after: a
// `git commit -F -` line, then the heredoc marker, and nothing else. Every
// gap is `[ \t]` only — not `\s` — because `\s` also matches a vertical
// tab, form feed or carriage return, none of which bash treats as a blank
// there. See
// test/template/no-verify-drift-scope.test.ts (absent in a generated rig) ›
// "still refuses a real --no-verify/-n flag that sits outside the heredoc
// body", › "still refuses when a vertical tab, form feed or carriage
// return sits where the heredoc marker's space would", and › "masks only
// the two tested first-line spellings; any other spelling scans the
// heredoc whole".
const FIRST_LINE_GIT_COMMIT =
  /^git[ \t]+commit[ \t]+-F[ \t]+-[ \t]+<<(-)?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]{0,31})\2$/;

// Shape 2: a `cat` line with an optional plain `>` redirect, then the
// heredoc marker, and nothing else. See the same test file › "allows a
// commit message that merely mentions --no-verify or -n inside a heredoc
// body".
const FIRST_LINE_CAT =
  /^cat(?:[ \t]+>[ \t]*[A-Za-z0-9_.-]+)?[ \t]+<<(-)?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]{0,31})\2$/;

/**
 * The ONE heredoc this hook ever treats as data: its marker must be on the
 * command's first line, matching `FIRST_LINE_GIT_COMMIT` or `FIRST_LINE_CAT`
 * exactly, AND its terminator line must be the command's last line. When
 * either condition fails, this returns `raw` unchanged and nothing
 * anywhere in the command is masked. See
 * test/template/no-verify-drift-scope.test.ts (absent in a generated rig) ›
 * "still refuses when a second heredoc marker shares the line or a marker
 * hides inside another body", › "still refuses when the delimiter is
 * longer than the scan trusts", and › "still refuses when anything follows
 * the heredoc terminator line".
 *
 * The body is dropped only up to a line equal to the delimiter (leading
 * tabs stripped first for `<<-`). For an unquoted delimiter, a body
 * containing `$`, a backtick or a backslash is not masked either. See the
 * same file › "still refuses a real --no-verify/-n flag that sits outside
 * the heredoc body", and › "still refuses when a backslash-newline in an
 * unquoted body joins into the terminator".
 *
 * A command containing an ASCII C0 control character other than tab or
 * newline, or ASCII DEL, is never masked at all. See the same file › "an
 * ASCII C0 control character other than tab or newline, or ASCII DEL,
 * anywhere in the command disables heredoc masking".
 */
function maskedTextOf(raw) {
  // eslint-disable-next-line no-control-regex -- the forbidden control range IS the subject of this check
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(raw)) return raw;
  const lines = raw.split('\n');
  const match = FIRST_LINE_GIT_COMMIT.exec(lines[0]) ?? FIRST_LINE_CAT.exec(lines[0]);
  if (!match) return raw;
  const [, dash, quoteChar, word] = match;
  const tabs = dash === '-';
  const quoted = quoteChar !== '';

  let terminatorIndex = -1;
  for (let idx = 1; idx < lines.length; idx += 1) {
    const candidate = tabs ? lines[idx].replace(/^\t+/, '') : lines[idx];
    if (candidate === word) {
      terminatorIndex = idx;
      break;
    }
  }
  if (terminatorIndex === -1) return raw;

  const isLastLine =
    terminatorIndex === lines.length - 1 ||
    (terminatorIndex === lines.length - 2 && lines[lines.length - 1] === '');
  if (!isLastLine) return raw;

  if (!quoted && /[$`\\]/.test(lines.slice(1, terminatorIndex).join('\n'))) return raw;

  return [lines[0], ...lines.slice(terminatorIndex)].join('\n');
}

// Strips QUOTED text so a commit message that merely mentions the flag is
// prose, not a bypass. See
// test/template/no-verify-drift-scope.test.ts (absent in a generated rig) ›
// "still allows every spelling in LIMIT_CLASSES, by design, today" (the
// Class B rows this also leaves unexpanded).
const QUOTED_SPAN = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

function main() {
  const input = readHookInput();
  if (input === null) return 0;
  // One list, not a literal: this hook was launched for every shell surface
  // and then excused itself from all but Bash, so the pre-commit gate stayed
  // bypassable on the other one.
  if (!SHELL_TOOLS.includes(input.tool_name)) return 0;
  // Three outcomes, from the one shared contract (RP-80). `String(argv)` used
  // to stand here, and it did not merely fail to read an array — it produced a
  // plausible-looking string: `["git","commit","--no-verify"]` became
  // `git,commit,--no-verify`, where the tokeniser below never splits on a comma,
  // so the one flag this hook exists to refuse was silently absent. A guard that
  // converts what it cannot read into something it can is worse than one that
  // refuses, because it reports a check it did not perform.
  const parsed = shellCommandOf(input);
  if (parsed.kind === 'unreadable') {
    process.stderr.write(`${refusalText(parsed)}\n`);
    return 2;
  }
  if (parsed.kind !== 'string') return 0;
  const raw = parsed.command;
  if (raw.length === 0) return 0;

  if (raw.length > MAX_COMMAND_LENGTH) {
    process.stderr.write(OVERSIZED_MESSAGE);
    return 2;
  }

  const command = maskedTextOf(raw).replace(QUOTED_SPAN, '""');

  // Examine each git commit/push invocation separately (pipelines, && chains).
  const gitSegment = /\bgit\b[^|&;]*\b(commit|push)\b[^|&;]*/g;
  for (const match of command.matchAll(gitSegment)) {
    const [segment, verb] = match;
    const bypasses =
      /(^|\s)--no-verify\b/.test(segment) ||
      // `-n` is --no-verify for commit only (for push it means --dry-run), and it
      // counts inside a COMBINED cluster: `git commit -nm "msg"` bypassed the
      // pre-commit gate outright, which is the one thing this hook exists to stop.
      (verb === 'commit' && /(^|\s)-[a-zA-Z]*n[a-zA-Z]*(\s|$)/.test(segment));
    if (bypasses) {
      process.stderr.write(
        'BLOCKED — bypassing pre-commit checks is never allowed. ' +
          'If a check fails, fix the failure (or stop and report why it cannot be fixed); ' +
          'see .claude/rules/workflow.md.\n',
      );
      return 2;
    }
  }
  return 0;
}

process.exit(main());
