// PreToolUse hook: the pre-commit gate may not be bypassed. A red check is a
// signal to fix, never to silence — so `--no-verify` (and `git commit -n`) is
// refused at the tool layer.
//
// Contract (Claude Code): JSON on stdin; exit 0 = allow, exit 2 = block, and
// stderr is shown to the agent as the reason.
//
// Stated limit: it strips QUOTED text so prose about the flag is not a
// bypass. RP-522 (owner decision c25558, option (a)) also treats a heredoc
// BODY as data, not a command — `git commit -F - <<'EOF'` /
// `fix: explain the --no-verify flag` / `EOF` is ALLOWED, because nothing on
// that body line is ever executed. `maskedTextOf` below drops such a body
// (quoted or unquoted delimiter alike, with `<<-` stripping leading tabs
// from the terminator line only) up to its exact terminator; the marker
// line itself and anything after the terminator stay inspected; no
// terminator found keeps the remainder inspected rather than dropping it
// silently. `<<<` here-strings and `$((..<<..))` arithmetic are NOT
// heredocs. On any doubt the marker is not trusted at all, and the input is
// kept intact rather than guessed at (.claude/rules/invariants.md, "keep
// the input intact"): a marker is masked only when its own LINE is plain
// text — letters, digits, `_`, spaces/tabs, `.`, `-`, `<`, `>`, and a quote
// — because any other character (`$ ( ) { }` a backtick, `#`, `;`, `|`,
// `&`, a backslash, …) can mean `<<` is not really the heredoc operator
// there, or that the line's own grammar closes before the body does. The
// same caution applies to an UNQUOTED delimiter's body: a real shell still
// runs its `$(...)`/backtick substitutions, so this scan keeps the WHOLE
// body visible whenever it contains a `$` or a backtick anywhere, rather
// than try to tell the substitution apart from the inert rest of the body.
// None of this turns the file into a real parser: it owns exactly one
// invariant and stays readable because of it (see
// .claude/rules/invariants.md, "One invariant per hook").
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
import { readHookInput, refusalText, shellCommandOf } from './lib/hook-input.mjs';
import { SHELL_TOOLS } from '../scripts/lib/shell-tools.mjs';

// RP-522 (owner decision c25558, option (a)): a command long enough to
// crash the scan below must not read as an allow. The `try`/`catch` around
// the scan is a second, independent refusal for anything else that throws
// while scanning a non-empty command. Both fail CLOSED there — the
// opposite of this file's usual fail-OPEN default — because a command this
// scan cannot finish reading is exactly the shape an obfuscated bypass
// would take (.claude/rules/invariants.md, "A guard that fails open must
// do provably bounded work"). An empty or absent command never reaches
// either check and keeps allowing.
const MAX_COMMAND_LENGTH = 100_000;

const OVERSIZED_MESSAGE =
  `BLOCKED — this command is longer than ${MAX_COMMAND_LENGTH} characters, too ` +
  'large to scan safely in one pass. Split it into smaller commands or ' +
  'simplify it and retry.\n';

const CRASH_MESSAGE =
  'BLOCKED — this guard could not finish scanning the command text, so it ' +
  'refuses rather than risk silently allowing a pre-commit bypass. Split the ' +
  'command into smaller pieces or simplify it and retry.\n';

// A heredoc marker, quoted or not — optional `-` (strips leading tabs from
// the terminator line only), optional spaces, an optional matching quote
// pair, then the word. The lookahead requires the word to be cleanly
// delimited — `<<EOF"X"` concatenates to the marker "EOFX" for the shell,
// so a bare "EOF" later is not its terminator.
const HEREDOC_MARKER = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?=[\s;|&<>()`]|$)/;

// A ceiling on the number of heredocs inspected per command. Past the
// budget, `<<` is read as two ordinary characters, and the text after it
// is not treated as a heredoc marker at all.
const HEREDOC_BUDGET = 64;

// A marker's own line is masked only when every character on it is one of
// these — letters, digits, `_`, space/tab, `.`, `-`, `<`, `>`, a single or
// double quote. Anything else on that line (`$ ( ) { }` a backtick, `#`,
// `;`, `|`, `&`, a backslash, …) means the marker is left unmasked instead.
const PLAIN_MARKER_LINE = /^[A-Za-z0-9_ \t.<>'"-]*$/;

/**
 * One forward pass over the raw command: quoted text is blanked (a commit
 * message that merely mentions the flag is prose, not a bypass) and a
 * heredoc body — quoted or unquoted delimiter alike — is dropped, up to its
 * terminator (data, not a command) — except an UNQUOTED delimiter's body is
 * kept WHOLE instead, visible to the scan below, whenever it contains a `$`
 * or a backtick anywhere: a real shell still runs that body's command and
 * backtick substitutions, and rather than guess which part of the body is
 * the substitution and which is inert, this keeps the input intact. A
 * marker is masked only when `PLAIN_MARKER_LINE` matches its own line; on
 * any other line the marker is left unmasked, same as one that never
 * matched at all.
 *
 * An unterminated quote is left as a literal character rather than
 * swallowing the rest of the command — the old regex this replaces could
 * not match one either.
 */
function maskedTextOf(raw) {
  let out = '';
  let i = 0;
  let heredocBudget = HEREDOC_BUDGET;
  let pendingHeredoc = null;

  while (i < raw.length) {
    const ch = raw[i];

    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
      // Arithmetic: `$((1<<n))` is a left shift, not a heredoc marker.
      const end = raw.indexOf('))', i + 3);
      const stop = end === -1 ? raw.length : end + 2;
      out += raw.slice(i, stop);
      i = stop;
      continue;
    }

    if (ch === '<' && raw[i + 1] === '<') {
      if (raw[i + 2] === '<') {
        // A here-string, not a heredoc: no terminator line follows it.
        out += '<<<';
        i += 3;
        continue;
      }
      if (heredocBudget > 0) {
        const marker = HEREDOC_MARKER.exec(raw.slice(i, i + 64));
        if (marker) {
          heredocBudget -= 1;
          const lineStart = raw.lastIndexOf('\n', i - 1) + 1;
          const nextNewline = raw.indexOf('\n', i);
          const line = raw.slice(lineStart, nextNewline === -1 ? raw.length : nextNewline);
          if (PLAIN_MARKER_LINE.test(line)) {
            pendingHeredoc = {
              word: marker[3],
              tabs: marker[1] === '-',
              quoted: marker[2] !== '',
            };
            out += marker[0];
            i += marker[0].length;
            continue;
          }
          // The marker's own line is not plain text: fall through below and
          // read `<<` as two ordinary characters instead.
        }
      }
      out += '<<';
      i += 2;
      continue;
    }

    if (ch === '\n' && pendingHeredoc) {
      const { word, tabs, quoted } = pendingHeredoc;
      const terminator = new RegExp(`\\n${tabs ? '\\t*' : ''}${word}(?=\\n|$)`);
      const found = terminator.exec(raw.slice(i));
      pendingHeredoc = null;
      if (found) {
        const body = raw.slice(i + 1, i + found.index);
        out += '\n';
        if (!quoted && (body.includes('$') || body.includes('`'))) out += body;
        i = i + found.index + found[0].length;
        continue;
      }
      // No terminator ever arrives: inspect the whole remainder as ordinary
      // text rather than drop it silently. Falls through to the plain-`\n`
      // case below.
    }

    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end === -1) {
        out += ch;
        i += 1;
        continue;
      }
      out += '""';
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      while (j < raw.length) {
        if (raw[j] === '\\' && j + 1 < raw.length) {
          j += 2;
          continue;
        }
        if (raw[j] === '"') break;
        j += 1;
      }
      if (j >= raw.length) {
        out += ch;
        i += 1;
        continue;
      }
      out += '""';
      i = j + 1;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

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
  // Positive test, not a list of the others: a member added later must not
  // reach the scan below with `undefined`, which would make an absent
  // command refuse instead of allow.
  if (parsed.kind !== 'string') return 0;
  const raw = parsed.command;
  if (raw.length === 0) return 0; // nothing to scan; empty always allows

  // RP-522: refuse before any scanning below runs.
  if (raw.length > MAX_COMMAND_LENGTH) {
    process.stderr.write(OVERSIZED_MESSAGE);
    return 2;
  }

  try {
    // Strip quoted segments first: a commit message that merely MENTIONS a
    // forbidden flag is prose, not a bypass. Only unquoted flags count.
    const command = maskedTextOf(raw);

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
  } catch {
    // RP-522: a second, independent fail-closed refusal for anything else
    // that throws while scanning a non-empty command (see the comment
    // above `MAX_COMMAND_LENGTH`).
    process.stderr.write(CRASH_MESSAGE);
    return 2;
  }
}

process.exit(main());
