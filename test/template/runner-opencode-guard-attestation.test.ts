// RP-680 (`docs/decisions/runner-layer.md`, "Decision 8" — "Shape.") — the
// acceptance gate and the attestation records `judgeToolCall` writes.
//
// The record shapes below are the interface contract agreed with slice B
// (the dispatcher reads this same file): the load record is
// `{ kind: 'load', pluginFile, digest, cwd, pid }`; a call record is
// `{ kind: 'call', id, tool, session, verdict, guards: [{guard, verdict}],
// reason? }`, `reason` present only for a refusal, and never any part of the
// tool's own input. Both land as one JSON line each in `ATTESTATION_FILE`
// (`opencode-guard.jsonl`) under the attempt directory (`runDir`,
// `RIG_OPENCODE_ATTEMPT_DIR` in the real plugin). The acceptance gate is
// `ACCEPTANCE_FILE` (`opencode-guard.accepted`) in that same directory:
// Decision 8 — "The plugin refuses every call until the dispatcher has
// accepted its load record and written an acceptance file into the attempt
// directory."
//
// `opencode-guard.mjs` does not exist yet. Every test below is RED for that
// reason.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeFixture } from '../helpers/remove-fixture.js';
import { GITHUB_PAT } from './secrets-fixtures.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const universal = path.join(repoRoot, 'templates', 'agent-os', 'universal');
const moduleUrl = pathToFileURL(
  path.join(universal, '.claude', 'scripts', 'runner', 'opencode-guard.mjs'),
).href;
const load = () => import(moduleUrl);

const pending: string[] = [];
afterEach(async () => {
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir) await removeFixture(dir);
  }
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), prefix)));
  pending.push(dir);
  return dir;
}

/** A stub `runGuard` that always answers the same decision, recording nothing. */
function alwaysAllow() {
  return async () => ({ decision: 'allow' as const });
}

async function readAttestationLines(runDir: string, ATTESTATION_FILE: string): Promise<unknown[]> {
  const text = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

describe('RP-680 Decision 8 — the acceptance gate', () => {
  it('refuses every call, including `read`, while no acceptance file exists', async () => {
    const { judgeToolCall } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    let called = false;
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: async () => {
        called = true;
        return { decision: 'allow' as const };
      },
    };

    const verdict = await judgeToolCall({ tool: 'read', input: { path: 'a.txt' } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(called).toBe(false);
  });

  it('allows `read` once the acceptance file exists in the attempt directory', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall({ tool: 'read', input: { path: 'a.txt' } }, ctx);

    expect(verdict.decision).toBe('allow');
  });
});

describe('RP-680 Decision 8 — attestation record formatters', () => {
  it('loadRecord carries exactly kind/pluginFile/digest/cwd/pid', async () => {
    const { loadRecord } = await load();

    const record = loadRecord({ pluginFile: '/x/index.js', digest: 'abc123', cwd: '/x', pid: 42 });

    expect(record).toEqual({
      kind: 'load',
      pluginFile: '/x/index.js',
      digest: 'abc123',
      cwd: '/x',
      pid: 42,
    });
  });

  it('callRecord carries exactly kind/id/tool/session/verdict/guards, and reason only when given', async () => {
    const { callRecord } = await load();

    const allowed = callRecord({
      id: 'call-1',
      tool: 'shell',
      session: 'ses_1',
      verdict: 'allow',
      guards: [{ guard: '.claude/hooks/guard-bash.mjs', verdict: 'allow' }],
    });
    expect(allowed).toEqual({
      kind: 'call',
      id: 'call-1',
      tool: 'shell',
      session: 'ses_1',
      verdict: 'allow',
      guards: [{ guard: '.claude/hooks/guard-bash.mjs', verdict: 'allow' }],
    });
    expect(allowed).not.toHaveProperty('reason');

    const refused = callRecord({
      id: 'call-2',
      tool: 'shell',
      session: 'ses_1',
      verdict: 'refuse',
      guards: [{ guard: '.claude/hooks/guard-bash.mjs', verdict: 'refuse' }],
      reason: 'blocked',
    });
    expect(refused.reason).toBe('blocked');
  });

  it('appendRecord appends one JSON line per call, independently parseable', async () => {
    const { appendRecord, loadRecord, callRecord, ATTESTATION_FILE } = await load();
    const runDir = await scratchDir('rig-opencode-rundir-');

    await appendRecord(
      runDir,
      loadRecord({ pluginFile: '/x/index.js', digest: 'abc', cwd: '/x', pid: 1 }),
    );
    await appendRecord(
      runDir,
      callRecord({ id: 'c1', tool: 'read', session: 's1', verdict: 'allow', guards: [] }),
    );

    const records = await readAttestationLines(runDir, ATTESTATION_FILE);
    expect(records).toEqual([
      { kind: 'load', pluginFile: '/x/index.js', digest: 'abc', cwd: '/x', pid: 1 },
      { kind: 'call', id: 'c1', tool: 'read', session: 's1', verdict: 'allow', guards: [] },
    ]);
  });
});

describe("RP-680 Decision 8 — judgeToolCall never lets a tool's input reach the attestation file", () => {
  it("writes a call record with no trace of a write call's own content", async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = universal; // real settings.json wiring: guard-secret-file, guard-rulebook, probity-gate
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      {
        tool: 'write',
        input: { path: 'secret.txt', content: GITHUB_PAT },
        id: 'call-1',
        session: 'ses-1',
      },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
    const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    expect(raw).not.toContain(GITHUB_PAT);
    const records = await readAttestationLines(runDir, ATTESTATION_FILE);
    const callRecords = records.filter((r) => (r as { kind?: string }).kind === 'call');
    expect(callRecords).toHaveLength(1);
    expect(callRecords[0]).toMatchObject({
      kind: 'call',
      id: 'call-1',
      tool: 'write',
      session: 'ses-1',
      verdict: 'allow',
      guards: [
        { guard: '.claude/hooks/guard-secret-file.mjs', verdict: 'allow' },
        { guard: '.claude/hooks/guard-rulebook.mjs', verdict: 'allow' },
        { guard: '.claude/hooks/probity-gate.mjs', verdict: 'allow' },
      ],
    });
  });

  it('refuses the call when its own call record cannot be written, even though every guard allowed it', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    // A directory sitting exactly at the attestation file's own path makes
    // appendRecord's write fail (EISDIR) regardless of this process's uid —
    // portable, unlike a permission-bit fixture.
    await mkdir(path.join(runDir, ATTESTATION_FILE), { recursive: true });
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall({ tool: 'read', input: { path: 'a.txt' } }, ctx);

    expect(verdict.decision).toBe('refuse');
  });
});

describe("RP-680 Decision 8 — a refusal's own reason never carries the tool's input", () => {
  /** The attestation file's raw text, or '' when no such file exists (e.g. the acceptance gate). */
  async function attestationTextOrEmpty(runDir: string, ATTESTATION_FILE: string): Promise<string> {
    try {
      return await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  it("does not quote an unknown tool call's own input in its refusal reason", async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const marker = 'MARKER-UNKNOWN-TOOL-SHOULD-NOT-LEAK-9f12';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall({ tool: 'glob', input: { pattern: marker } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).not.toContain(marker);
    const raw = await attestationTextOrEmpty(runDir, ATTESTATION_FILE);
    expect(raw).not.toContain(marker);
  });

  it("does not quote a shell call's own extra field in its refusal reason", async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const marker = 'MARKER-EXTRA-FIELD-SHOULD-NOT-LEAK-1a7e';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: 'echo hi', [marker]: marker } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).not.toContain(marker);
    const raw = await attestationTextOrEmpty(runDir, ATTESTATION_FILE);
    expect(raw).not.toContain(marker);
  });

  it("does not quote a shell call's own command in its refusal reason when its workdir is unreadable", async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const marker = 'MARKER-WORKDIR-COMMAND-SHOULD-NOT-LEAK-3c90';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      { tool: 'shell', input: { command: `echo ${marker}`, workdir: "/tmp/o'brien" } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).not.toContain(marker);
    const raw = await attestationTextOrEmpty(runDir, ATTESTATION_FILE);
    expect(raw).not.toContain(marker);
  });

  it("does not quote a read call's own path in its refusal reason while no acceptance file exists", async () => {
    const { judgeToolCall, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    // Deliberately no acceptance file written here — this is the acceptance
    // gate's own refusal path, which returns before any attestation write.
    const marker = 'MARKER-NO-ACCEPTANCE-SHOULD-NOT-LEAK-6e45';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall({ tool: 'read', input: { path: marker } }, ctx);

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).not.toContain(marker);
    const raw = await attestationTextOrEmpty(runDir, ATTESTATION_FILE);
    expect(raw).not.toContain(marker);
  });

  it("does not quote a write call's own content when the checkout's wiring cannot be read", async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    // A fresh scratch checkout has no .claude/settings.json at all —
    // loadChain returns null, and the write/edit chain is unreadable.
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const marker = 'MARKER-UNREADABLE-WIRING-SHOULD-NOT-LEAK-8b31';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'notes.txt', content: marker } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).not.toContain(marker);
    const raw = await attestationTextOrEmpty(runDir, ATTESTATION_FILE);
    expect(raw).not.toContain(marker);
  });

  it("does not quote the tool's input even when a guard's own refusal reason is generic and never echoes it", async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = universal; // real settings.json wiring: guard-secret-file, guard-rulebook, probity-gate
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const marker = 'MARKER-GUARD-REFUSAL-SHOULD-NOT-LEAK-2d64';
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: async () => ({
        decision: 'refuse' as const,
        reason: 'a guard said no, generically',
      }),
    };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'notes.txt', content: marker } },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).not.toContain(marker);
    const raw = await attestationTextOrEmpty(runDir, ATTESTATION_FILE);
    expect(raw).not.toContain(marker);
  });

  // RP-680 — the counterpart to the test above, with a REAL
  // guard shape rather than a stub: a fixture guard that refuses by exit 2
  // and a stderr message that names the input path, the way
  // `guard-secret-file.mjs` actually does. The VERDICT returned to the
  // caller still carries that reason (the session must see why — Decision 8
  // never asks a guard to hide its own reason from the session, only the
  // attestation file never derives from guard output or tool input). The
  // persisted attestation record must carry neither the path nor any part of
  // that stderr text.
  it(
    "does not carry a real guard's own refusal text — including the input path it quotes — " +
      'in the attestation record, even though the returned verdict still does',
    async () => {
      const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
      const checkoutDir = await scratchDir('rig-opencode-checkout-');
      const worktreeDir = await scratchDir('rig-opencode-worktree-');
      const runDir = await scratchDir('rig-opencode-rundir-');
      await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
      const hooksDir = path.join(checkoutDir, '.claude', 'hooks');
      await mkdir(hooksDir, { recursive: true });
      await writeFile(
        path.join(hooksDir, 'fixture-credential-guard.mjs'),
        `
import { readFileSync } from 'node:fs';
const payload = JSON.parse(readFileSync(0, 'utf8'));
const target = payload.tool_input.file_path;
process.stderr.write(\`BLOCKED — "\${target}" is a credential file\\n\`);
process.exit(2);
`,
        'utf8',
      );
      await mkdir(path.join(checkoutDir, '.claude'), { recursive: true });
      await writeFile(
        path.join(checkoutDir, '.claude', 'settings.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Write',
                hooks: [
                  {
                    type: 'command',
                    command:
                      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-credential-guard.mjs"',
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      const ctx = {
        checkoutDir,
        worktreeDir,
        runDir,
        runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
      };
      const expectedPath = path.join(worktreeDir, 'secret.txt');

      const verdict = await judgeToolCall(
        {
          tool: 'write',
          input: { path: 'secret.txt', content: 'hi' },
          id: 'call-1',
          session: 'ses-1',
        },
        ctx,
      );

      expect(verdict.decision).toBe('refuse');
      // The session must still see why — this is not the thing being refused.
      expect(verdict.reason).toContain(expectedPath);
      expect(verdict.reason).toContain('is a credential file');

      const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
      expect(raw).not.toContain(expectedPath);
      expect(raw).not.toContain('is a credential file');
      expect(raw).not.toContain('BLOCKED');
      const records = await readAttestationLines(runDir, ATTESTATION_FILE);
      const callRecords = records.filter((r) => (r as { kind?: string }).kind === 'call');
      expect(callRecords).toHaveLength(1);
      expect(callRecords[0]).toMatchObject({
        kind: 'call',
        id: 'call-1',
        tool: 'write',
        session: 'ses-1',
        verdict: 'refuse',
        guards: [{ guard: '.claude/hooks/fixture-credential-guard.mjs', verdict: 'refuse' }],
      });
    },
  );
});

describe('RP-689 — a refusal the plugin itself made names the rule in the attestation record', () => {
  async function firstCallRecord(runDir: string, ATTESTATION_FILE: string) {
    const records = await readAttestationLines(runDir, ATTESTATION_FILE);
    const callRecords = records.filter((r) => (r as { kind?: string }).kind === 'call');
    expect(callRecords).toHaveLength(1);
    return callRecords[0] as Record<string, unknown>;
  }

  it('names "read call carries a field beyond path" for a read call with an extra field, without leaking that field\'s name or value', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const pathMarker = 'MARKER-READ-PATH-RP689-4d21';
    const extraMarker = 'MARKER-READ-EXTRA-FIELD-RP689-7a3f';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      {
        tool: 'read',
        input: { path: pathMarker, [extraMarker]: extraMarker },
        id: 'c1',
        session: 's1',
      },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    const record = await firstCallRecord(runDir, ATTESTATION_FILE);
    expect(record.reason).toBe('read call carries a field beyond path');
    const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    expect(raw).not.toContain(pathMarker);
    expect(raw).not.toContain(extraMarker);
  });

  it('names "shell call carries a field beyond command/workdir" for a shell call with an extra field, without leaking that field\'s name or value', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const commandMarker = 'MARKER-SHELL-COMMAND-RP689-9c04';
    const extraMarker = 'MARKER-SHELL-EXTRA-FIELD-RP689-2e88';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      {
        tool: 'shell',
        input: { command: commandMarker, [extraMarker]: extraMarker },
        id: 'c1',
        session: 's1',
      },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    const record = await firstCallRecord(runDir, ATTESTATION_FILE);
    expect(record.reason).toBe('shell call carries a field beyond command/workdir');
    const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    expect(raw).not.toContain(commandMarker);
    expect(raw).not.toContain(extraMarker);
  });

  it('names "write call is missing a string path/content" for a write call missing a string path, without leaking the content value', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const contentMarker = 'MARKER-WRITE-CONTENT-RP689-5f17';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { content: contentMarker }, id: 'c1', session: 's1' },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    const record = await firstCallRecord(runDir, ATTESTATION_FILE);
    expect(record.reason).toBe('write call is missing a string path/content');
    const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    expect(raw).not.toContain(contentMarker);
  });

  it('names "shell workdir is unreadable" for a shell call whose workdir carries a quote, without leaking the command', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const commandMarker = 'MARKER-SHELL-WORKDIR-COMMAND-RP689-6b90';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      {
        tool: 'shell',
        input: { command: commandMarker, workdir: "/tmp/o'brien" },
        id: 'c1',
        session: 's1',
      },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    const record = await firstCallRecord(runDir, ATTESTATION_FILE);
    expect(record.reason).toBe('shell workdir is unreadable');
    const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    expect(raw).not.toContain(commandMarker);
  });

  it('names the fixed text "tool is outside the closed list" in the attestation record, while the returned verdict still names the tool', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const patternMarker = 'MARKER-GLOB-PATTERN-RP689-3d55';
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      { tool: 'glob', input: { pattern: patternMarker }, id: 'c1', session: 's1' },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('tool is outside the closed list: glob');
    const record = await firstCallRecord(runDir, ATTESTATION_FILE);
    expect(record.reason).toBe('tool is outside the closed list');
    const raw = await readFile(path.join(runDir, ATTESTATION_FILE), 'utf8');
    expect(raw).not.toContain(patternMarker);
  });
});

describe("RP-689 — a guard's own refusal, or a guard that could not run, carries no reason in the attestation record", () => {
  it('carries no reason key when a real guard script refuses the call', async () => {
    const { judgeToolCall, defaultRunGuard, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const hooksDir = path.join(checkoutDir, '.claude', 'hooks');
    await mkdir(hooksDir, { recursive: true });
    await writeFile(
      path.join(hooksDir, 'fixture-refuse-guard.mjs'),
      `
import { readFileSync } from 'node:fs';
readFileSync(0, 'utf8');
process.stderr.write('refused by fixture guard\\n');
process.exit(2);
`,
      'utf8',
    );
    await writeFile(
      path.join(checkoutDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Write',
              hooks: [
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/fixture-refuse-guard.mjs"',
                },
              ],
            },
          ],
        },
      }),
      'utf8',
    );
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: defaultRunGuard({ checkoutDir, worktreeDir }),
    };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'a.txt', content: 'hi' }, id: 'c1', session: 's1' },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toContain('refused by fixture guard');
    const records = await readAttestationLines(runDir, ATTESTATION_FILE);
    const callRecords = records.filter((r) => (r as { kind?: string }).kind === 'call');
    expect(callRecords).toHaveLength(1);
    expect(callRecords[0]).not.toHaveProperty('reason');
  });

  it('carries no reason key when a guard could not run at all', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = universal; // real settings.json wiring: guard-secret-file, guard-rulebook, probity-gate
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = {
      checkoutDir,
      worktreeDir,
      runDir,
      runGuard: async () => ({
        decision: 'refuse' as const,
        reason: 'guard failed to start: spawn node ENOENT',
      }),
    };

    const verdict = await judgeToolCall(
      { tool: 'write', input: { path: 'a.txt', content: 'hi' }, id: 'c1', session: 's1' },
      ctx,
    );

    expect(verdict.decision).toBe('refuse');
    expect(verdict.reason).toBe('guard failed to start: spawn node ENOENT');
    const records = await readAttestationLines(runDir, ATTESTATION_FILE);
    const callRecords = records.filter((r) => (r as { kind?: string }).kind === 'call');
    expect(callRecords).toHaveLength(1);
    expect(callRecords[0]).not.toHaveProperty('reason');
  });
});

describe('RP-689 — an allowed call carries no reason in the attestation record', () => {
  it('carries no reason key when the call is allowed', async () => {
    const { judgeToolCall, ACCEPTANCE_FILE, ATTESTATION_FILE } = await load();
    const checkoutDir = await scratchDir('rig-opencode-checkout-');
    const worktreeDir = await scratchDir('rig-opencode-worktree-');
    const runDir = await scratchDir('rig-opencode-rundir-');
    await writeFile(path.join(runDir, ACCEPTANCE_FILE), '{}');
    const ctx = { checkoutDir, worktreeDir, runDir, runGuard: alwaysAllow() };

    const verdict = await judgeToolCall(
      { tool: 'read', input: { path: 'a.txt' }, id: 'c1', session: 's1' },
      ctx,
    );

    expect(verdict.decision).toBe('allow');
    const records = await readAttestationLines(runDir, ATTESTATION_FILE);
    const callRecords = records.filter((r) => (r as { kind?: string }).kind === 'call');
    expect(callRecords).toHaveLength(1);
    expect(callRecords[0]).not.toHaveProperty('reason');
  });
});
