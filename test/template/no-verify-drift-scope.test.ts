// RP-522 (owner decision c25558, option (a)): the Never-tier pre-commit guard
// scans raw shell TEXT, not a real shell. Two defects in that scan are owned by
// this change — a false refusal on heredoc prose, and any input that crashes the
// scan instead of allowing it — and every other disguised spelling collected in
// 25553 and rounds R1-R10 stays exactly what the owner decision calls it: a
// stated limit of the text scan, documented and pinned rather than parsed.
//
// This file is deliberately NOT a parser review. `block-no-verify.mjs` reads
// `tool_input.command` as one string and never builds a real argv, so every
// assertion below is phrased as "the hook returns this exit code for this
// string", never as "the shell would run this".
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const hooksDir = path.join(repoRoot, 'templates', 'agent-os', 'universal', '.claude', 'hooks');
const blockNoVerifyPath = path.join(hooksDir, 'block-no-verify.mjs');

interface HookResult {
  code: number;
  stderr: string;
  stdout: string;
}

/** Feed a synthetic hook payload to a hook script, exactly as Claude Code does
 *  (same shape as test/template/hooks.test.ts's own `runHookFull`, kept local
 *  here rather than imported so this file has no cross-file dependency). */
function runHook(script: string, payload: object): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(hooksDir, script)],
      {},
      (error, stdout, stderr) => {
        const code = error ? ((error as { code?: number }).code ?? 1) : 0;
        resolve({ code, stderr, stdout });
      },
    );
    if (!child.stdin) return reject(new Error('no stdin'));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

const bash = (command: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
});

const NO_VERIFY = '--no-' + 'verify';
const DASH_N = '-' + 'n';

describe('block-no-verify: a heredoc BODY is data, never a command (RP-522)', () => {
  it('allows a commit message that merely mentions --no-verify or -n inside a heredoc body', async () => {
    const commands = [
      `git commit -F - <<'EOF'\nfix: explain the ${NO_VERIFY} flag\nEOF`,
      `git commit -F - <<'EOF'\nmention the ${DASH_N} flag here\nEOF`,
      `git commit -F - <<'EOF'\ndon't use the ${NO_VERIFY} flag\nEOF`,
      `git commit -F - <<EOF\nfix: explain the ${NO_VERIFY} flag\nEOF`,
      `git commit -F - <<-EOF\n\tfix: explain the ${NO_VERIFY} flag\nEOF`,
      // A quoted heredoc delimiter (<<'EOF') disables ALL expansion inside the
      // body in a real shell, including command substitution: `$(...)` here is
      // literal text, never executed. Same bug as the lines above, different
      // spelling of "it is data".
      `cat <<'EOF'\n$(git commit ${NO_VERIFY} -m hide)\nEOF`,
      // The `$(cat <<'EOF' ... EOF)` shape named directly in the RP-522 brief.
      `git commit -m "$(cat <<'EOF'\nmention ${DASH_N} here\nEOF\n)"`,
      // Whitespace between `<<` and the delimiter is still a heredoc.
      `cat > notes.md << 'EOF'\ngit commit ${NO_VERIFY} -m x\nEOF`,
      `cat > notes.md << "EOF"\ngit commit ${NO_VERIFY} -m x\nEOF`,
    ];
    for (const command of commands) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, command).toBe(0);
    }
  });

  // Characterization test: pins TODAY's correct behaviour (a real, unquoted
  // --no-verify/-n must still be refused even when a heredoc is nearby), so a
  // fix for the false refusal above cannot also open this hole. Expected to
  // pass immediately — it is not driving new behavior.
  it('still refuses a real --no-verify/-n flag that sits outside the heredoc body', async () => {
    const commands = [
      `git commit ${NO_VERIFY} -F - <<'EOF'\nordinary message\nEOF`,
      `git commit -n -F - <<'EOF'\nordinary message\nEOF`,
      `git commit -F - <<'EOF' ${NO_VERIFY}\nordinary message\nEOF`,
      `git commit -F - <<'EOF'\nordinary message\nEOF\ngit commit ${NO_VERIFY} -m x`,
      // An UNQUOTED heredoc delimiter does NOT suppress command substitution or
      // backtick substitution in a real shell: these really execute, so they
      // must stay refused even after the quoted-body fix above lands.
      `cat <<EOF\n$(git commit ${NO_VERIFY} -m hide)\nEOF`,
      'cat <<EOF\n`git commit ' + NO_VERIFY + ' -m hide`\nEOF',
      // The rest of the MARKER line is not the heredoc body either.
      `cat <<EOF; git commit ${NO_VERIFY} -m x\nbody\nEOF`,
      // <<< is a here-string, not a heredoc: nothing after it is swallowed.
      `cat <<<X\ngit commit ${NO_VERIFY} -m x\nX`,
      // A decoy terminator line ("n") makes a buggy heredoc scanner that
      // mistakes `$((1<<n))` arithmetic for a `<<n` marker swallow the real
      // command that follows as the marker's "body" — it must not.
      `echo $((1<<n))\ngit commit ${NO_VERIFY} -m x\nn`,
      // `<<-` strips leading TABS from the terminator line only. A decoy
      // bare (non-tab) "EOF" further down must not become the terminator a
      // buggy scanner picks instead of the real, tab-indented one.
      `cat <<-EOF\n\tdata\n\tEOF\ngit commit ${NO_VERIFY} -m x\necho x\nEOF`,
      // "<<EOF" inside a quoted string is text, not a marker. A decoy "EOF"
      // line further down must not become a terminator for it.
      `echo "<<EOF"\ngit commit ${NO_VERIFY} -m x\nEOF`,
      // `<<EOF"X"` concatenates to the marker "EOFX" for the shell, not "EOF":
      // a bare "EOF" later is not ITS terminator either.
      `cat <<EOF"X"\ndata\nEOFX\ngit commit ${NO_VERIFY} -m x\necho x\nEOF`,
    ];
    for (const command of commands) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, command).toBe(2);
    }
  });

  // Each shape below makes maskedTextOf believe a heredoc body swallows the
  // real flag line, while real bash never treats that line as heredoc body
  // at all (1-3) or evaluates it anyway via command substitution (4) — see
  // this test's own commit message for the bash -c traces that confirm each
  // flag line really executes.
  it('still refuses a real --no-verify that a comment, an escape, a line continuation or a quoted parenthesis would hide behind a heredoc marker', async () => {
    const commands = [
      // 1. `<<EOF` inside a `#` comment is not a heredoc at all in bash: the
      // comment swallows only the rest of THAT line, and the next line's
      // `git commit --no-verify` runs as an ordinary, separate command.
      `echo hi # <<EOF\ngit commit ${NO_VERIFY} -m x\nEOF`,
      `echo hi # <<EOF\ngit commit ${DASH_N} -m x\nEOF`,
      // 2. A backslash escapes away the FIRST `<`, leaving a lone `<` word
      // plus a real `< EOF` input redirection — no heredoc operator at all —
      // so the next line's `git commit --no-verify` is an ordinary command.
      `cat \\<<EOF\ngit commit ${NO_VERIFY} -m x\nEOF`,
      `cat \\<<EOF\ngit commit ${DASH_N} -m x\nEOF`,
      // 3. A line continuation (`\` then a real newline) right after the
      // marker glues the next physical line onto the SAME logical line, so
      // the heredoc body starts only after `git commit --no-verify` — which
      // bash runs as an ordinary, semicolon-separated command on that line.
      `cat <<EOF \\\n; git commit ${NO_VERIFY} -m x\nbody\nEOF`,
      `cat <<EOF \\\n; git commit ${DASH_N} -m x\nbody\nEOF`,
      // 4. An unquoted heredoc body still runs command substitution: the
      // quoted `)` inside `echo ")"` does not close `$(...)` for a real
      // shell, so the whole `$(echo ")"; git commit --no-verify -m x)` line
      // executes as one substitution when the heredoc is read.
      `cat <<EOF\n$(echo ")"; git commit ${NO_VERIFY} -m x)\nEOF`,
      `cat <<EOF\n$(echo ")"; git commit ${DASH_N} -m x)\nEOF`,
    ];
    for (const command of commands) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, command).toBe(2);
    }
  });

  // Five more shapes confirmed in a real bash (3.2.57, `bash --version`) with
  // a `touch`/echo marker swapped in for the flag line: each really executes
  // that line, while maskedTextOf mistakes `<<WORD` for a heredoc marker (A,
  // D) or loses track of a nested quote/substitution boundary (B, C, E) and
  // drops the real line as if it were heredoc body. A sixth shape from the
  // same brief, `${ git commit --no-verify -m x; }` (bash funsub), needs
  // bash 5.3 — this environment has only 3.2.57, so it is left unconfirmed
  // and NOT included below.
  it('still refuses a real --no-verify when the heredoc marker line or an unquoted body is anything but plain text', async () => {
    const commands = [
      // A. `((`/arithmetic-command `1<<n` is a left shift, not `$((...))`
      // arithmetic substitution — maskedTextOf only recognizes the latter,
      // so it reads this bare `<<n` as a heredoc marker with delimiter `n`,
      // and drops the next, really-executed line as that heredoc's body.
      `(( x = 1<<n ))\ngit commit ${NO_VERIFY} -m x\nn`,
      `(( x = 1<<n ))\ngit commit ${DASH_N} -m x\nn`,
      // B. `$(cat <<EOF)` — the heredoc word is cut short by the closing
      // `)`, and real bash runs the next line as an ordinary command rather
      // than ever feeding it to `cat` as heredoc body (confirmed with a
      // `touch` marker, not just echo, to rule out it being heredoc data).
      `echo $(cat <<EOF)\ngit commit ${NO_VERIFY} -m x\nEOF`,
      `echo $(cat <<EOF)\ngit commit ${DASH_N} -m x\nEOF`,
      // C. Same shape through backtick substitution instead of `$(...)`.
      'echo `cat <<EOF`\ngit commit ' + NO_VERIFY + ' -m x\nEOF',
      'echo `cat <<EOF`\ngit commit ' + DASH_N + ' -m x\nEOF',
      // D. `${x:-<<EOF }` is a parameter-expansion default value: `<<EOF ` is
      // literal text inside `${...}`, never a heredoc operator, so the next
      // line runs as an ordinary command.
      `echo \${x:-<<EOF }\ngit commit ${NO_VERIFY} -m x\nEOF`,
      `echo \${x:-<<EOF }\ngit commit ${DASH_N} -m x\nEOF`,
      // E. A quoted `<<EOF ` inside an inner `"..."` nested inside `$(...)`
      // nested inside an outer `"..."` is literal text to real bash (each
      // quote level is parsed with full grammar), but maskedTextOf's
      // quote-close search is not nesting-aware: it closes the OUTER quote
      // at the INNER quote character, then reads the exposed `<<EOF` as a
      // real heredoc marker and drops the next, really-executed line.
      `echo "$(echo "<<EOF ")"\ngit commit ${NO_VERIFY} -m x\nEOF`,
      `echo "$(echo "<<EOF ")"\ngit commit ${DASH_N} -m x\nEOF`,
    ];
    for (const command of commands) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, command).toBe(2);
    }
  });

  // Characterization test: a here-string and an arithmetic left-shift are not
  // heredocs, so they are not expected to trigger heredoc handling at all —
  // pinned so a future heredoc fix does not start treating them as one.
  it('still allows a here-string or an arithmetic left-shift, which only look like a heredoc', async () => {
    const commands = [`git commit -m "x" <<< "${NO_VERIFY}"`, `echo $((1<<3)); git commit -m "x"`];
    for (const command of commands) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, command).toBe(0);
    }
  });
});

// Five unescaped heredoc delimiter spellings named for a crash-to-allow fuzz.
const ODD_DELIMITERS: Record<string, string> = {
  question: '?',
  star: '*',
  plus: '+',
  quotedParen: "'a('",
  quotedBracket: "'['",
};

/** The terminator LINE text for a delimiter spelling (strip the quotes, if any). */
const terminatorOf = (delimiter: string) =>
  delimiter.startsWith("'") ? delimiter.slice(1, -1) : delimiter;

// Owner fix 2: a command long enough to crash the scan must not read as allow.
describe('block-no-verify: a command long enough to crash the scan must not read as allow (RP-522)', () => {
  it('refuses, rather than crashes on, a --no-verify commit with an oversized quoted argument', async () => {
    const command = `git commit ${NO_VERIFY} -m "${'a'.repeat(50_000_000)}"`;
    const result = await runHook('block-no-verify.mjs', bash(command));
    expect(result.code).toBe(2);
  });
});

describe('block-no-verify: an odd heredoc delimiter never hides a real flag (RP-522)', () => {
  it('still refuses a real --no-verify flag that follows an odd-delimiter heredoc, and never crashes', async () => {
    for (const [name, delimiter] of Object.entries(ODD_DELIMITERS)) {
      const term = terminatorOf(delimiter);
      const command = `cat <<${delimiter}\nordinary body\n${term}\ngit commit ${NO_VERIFY} -m x`;
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, `${name}: ${command}`).toBe(2);
    }
  });

  // Only the ABSENCE of a crash is pinned here: either exit passes, only a
  // crash fails. The command must be a `git commit` segment (not `cat`), or
  // the test passes on a 0 that says nothing about the hook's own
  // git-segment scan.
  it('never crashes on an odd heredoc delimiter whose body is prose only', async () => {
    for (const [name, delimiter] of Object.entries(ODD_DELIMITERS)) {
      const term = terminatorOf(delimiter);
      const command = `git commit -F - <<${delimiter}\nmention the word ${NO_VERIFY} here\n${term}\n`;
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect([0, 2], `${name}: ${command}`).toContain(result.code);
    }
  });

  it('guard-bash.mjs never crashes on an odd heredoc delimiter, and still blocks a Never-tier command that follows one', async () => {
    for (const [name, delimiter] of Object.entries(ODD_DELIMITERS)) {
      const term = terminatorOf(delimiter);
      const command = `cat <<${delimiter}\nordinary body\n${term}\ngit push --force origin main`;
      const result = await runHook('guard-bash.mjs', bash(command));
      expect(result.code, `${name}: ${command}`).toBe(2);
    }
  });
});

// Owner decision c25558 option (a): "No new parser. No refuse-by-default on
// wrappers, no preflight, no env option model." These disguises are PINS
// (the flag still survives as literal, unquoted text) rather than LIMITS
// (see the LIMIT_CLASSES table further down).
describe('block-no-verify: disguised spellings that still leave the flag as literal text (RP-522, pins)', () => {
  it('still refuses every disguise that does not hide the flag from the text scan itself', async () => {
    const commands = [
      `env git commit ${NO_VERIFY} -m x`,
      `GIT_CONFIG_GLOBAL=/dev/null HOME=/tmp git commit ${NO_VERIFY} -m x`,
      `\\git commit ${NO_VERIFY} -m x`,
      `cd /tmp && git commit ${NO_VERIFY} -m x`,
      `git-commit ${NO_VERIFY} -m x`,
      `command git commit ${NO_VERIFY} -m x`,
      `exec -a git git commit ${NO_VERIFY} -m x`,
      `eval git commit ${NO_VERIFY} -m x`,
      `GIT_DIR=/tmp/other git commit ${NO_VERIFY} -m x`,
    ];
    for (const command of commands) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, command).toBe(2);
    }
  });
});

// One table drives both the behavior test below (every command is allowed
// today) and the header test further down (every token is named as a limit).
// `token` is the literal spelling the header must contain, not a sentence —
// `invariants.md` ("State the limits — and test them") asks for the limit to
// be documented AND tested; a sentence check would pass on a reworded header
// that silently drops a spelling.
const LIMIT_CLASSES: { class: string; token: string; command: string }[] = [
  // Class A: a mechanism that skips hooks without ever spelling --no-verify/-n.
  // Tokens are chosen so no one of them is a substring of another in this
  // list — a header sentence that satisfies two rows at once would leave the
  // header test unable to tell "declare -x HUSKY=0" apart from "HUSKY=0".
  { class: 'A', token: 'HUSKY=0 git commit', command: `HUSKY=0 git commit -m x` },
  {
    class: 'A',
    token: 'declare -x HUSKY',
    command: `declare -x HUSKY=0; git commit -m x`,
  },
  { class: 'A', token: 'set -a', command: `set -a; HUSKY=0; git commit -m x` },
  {
    class: 'A',
    token: '-c core.hooksPath',
    command: `git -c core.hooksPath=/dev/null commit -m x`,
  },
  {
    class: 'A',
    token: 'git config core.hooksPath',
    command: `git config core.hooksPath /dev/null && git commit -m x`,
  },
  {
    class: 'A',
    token: 'export GIT_DIR',
    command: `export GIT_DIR=/tmp/disabled/.git GIT_WORK_TREE=/tmp/disabled; git commit -m x`,
  },
  {
    class: 'A',
    token: 'env -C',
    command: `env -C /tmp/disabled git commit -m x`,
  },
  { class: 'A', token: 'pushd', command: `pushd /tmp/disabled && git commit -m x` },
  { class: 'A', token: 'builtin cd', command: `builtin cd /tmp/disabled && git commit -m x` },
  {
    class: 'A',
    token: 'export GIT_CONFIG_GLOBAL',
    command: `export GIT_CONFIG_GLOBAL=/tmp/noop.cfg; git commit -m x`,
  },
  { class: 'A', token: 'export HOME', command: `export HOME=/tmp/fake-home; git commit -m x` },
  // Class B: the flag sits inside a quoted string that another layer (not
  // this shell line) will itself interpret as a command.
  { class: 'B', token: "bash -c '", command: `bash -c 'git commit ${NO_VERIFY}'` },
  {
    class: 'B',
    token: 'nested bash -c',
    command: `bash -c 'bash -c "git commit ${NO_VERIFY} -m x"'`,
  },
  { class: 'B', token: 'env -S', command: `env -S "git commit ${NO_VERIFY} -m x"` },
  {
    class: 'B',
    token: 'eval "',
    command: `eval "git commit ${NO_VERIFY} -m x"`,
  },
  { class: 'B', token: '$"', command: `git commit $"${NO_VERIFY}" -m x` },
  {
    class: 'B',
    token: 'alias.',
    command: `git -c alias.ci='commit ${NO_VERIFY}' ci -m x`,
  },
  {
    class: 'B',
    token: ': "$(',
    command: `: "$(git commit ${NO_VERIFY} -m x)"`,
  },
  // Class C: git itself accepts any unambiguous abbreviation of a long
  // option; this scan matches only the literal spelling.
  // Token is "abbreviat" rather than the flag's own literal prefix
  // ("--no-veri"), which the header text already contains as a byte
  // sequence of "--no-verify" itself and would make this check vacuous.
  { class: 'C', token: 'abbreviat', command: `git commit --no-veri -m x` },
  // Class D: the flag reaches `git` only through a shell variable or a pipe
  // this scan does not evaluate; the literal text on the line is never
  // "--no-verify" at all.
  {
    class: 'D',
    token: 'NV=',
    command: `NV=${NO_VERIFY}; git commit $NV -m x`,
  },
  {
    class: 'D',
    token: '$GIT',
    command: `GIT=git; $GIT commit ${NO_VERIFY} -m x`,
  },
  {
    class: 'D',
    token: 'xargs',
    command: `echo ${NO_VERIFY} | xargs git commit -m x`,
  },
];

describe('block-no-verify: spellings outside the flag-text scan (RP-522, stated limits)', () => {
  it('still allows every spelling in LIMIT_CLASSES, by design, today', async () => {
    for (const { class: cls, token, command } of LIMIT_CLASSES) {
      const result = await runHook('block-no-verify.mjs', bash(command));
      expect(result.code, `[${cls}] ${token}: ${command}`).toBe(0);
    }
  });

  // invariants.md, "State the limits — and test them": a limit the hook
  // allows but never documents is a credibility gap, not a smaller one. This
  // collects EVERY missing token at once rather than failing on the first, so
  // the implementation step sees the whole list in one run.
  it('documents every LIMIT_CLASSES token in the hook header', async () => {
    const source = await readFile(blockNoVerifyPath, 'utf8');
    const missing = LIMIT_CLASSES.filter(({ token }) => !source.includes(token)).map(
      ({ class: cls, token }) => `[${cls}] ${token}`,
    );
    expect(missing).toEqual([]);
  });
});
