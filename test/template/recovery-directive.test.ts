// RP-553 native directive provenance: only a real, bounded harness user turn
// may supply the narrow work-only directive needed by a later admission.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { withoutGitLocation } = (await import(
  pathToFileURL(path.join(repoRoot, '.claude', 'scripts', 'git-env.mjs')).href
)) as { withoutGitLocation: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };
const recoveryAdmissionUrl = pathToFileURL(
  path.join(
    repoRoot,
    'templates',
    'agent-os',
    'universal',
    '.claude',
    'scripts',
    'lib',
    'recovery-admission.mjs',
  ),
).href;

type Directive = {
  schemaVersion: 1;
  directiveId: 'directive-1';
  ticket: 'RP-598';
  authority: 'owner' | 'delegated';
  requestSha256: string;
  capability: 'work-only';
};

type DirectiveInspection = {
  status: 'NATIVE_DIRECTIVE_OBSERVED';
  directive: Directive;
  reference: {
    harness: 'codex' | 'claude';
    sessionId: string;
    recordId: string;
    recordSha256: string;
    contentSha256: string;
    at: string;
  };
};

type RecoveryAdmission = {
  inspectRecoveryDirective?: (
    input: {
      projectRoot: string;
      harness: 'codex' | 'claude';
      sessionId: string;
      recordId: string;
      transcriptPath: string;
      requestSha256: string;
    },
    dependencies: { nativeStoreRoot: string },
  ) => DirectiveInspection;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: withoutGitLocation() }).trim();

describe('recovery-admission.mjs — native owner directive', () => {
  it('derives a bounded Codex owner directive from a same-repository native user record without retaining its transcript', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'a'.repeat(64);
    const directive: Directive = {
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    };
    const content = JSON.stringify(directive);
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot, cli_version: '0.172.0' },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, `${meta}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');

    expect(
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toEqual({
      status: 'NATIVE_DIRECTIVE_OBSERVED',
      directive,
      reference: {
        harness: 'codex',
        sessionId,
        recordId,
        recordSha256: sha256(user),
        contentSha256: sha256(content),
        at: '2026-11-28T08:00:00.000Z',
      },
    });
  });

  it('derives a bounded native delegated directive when its exact request binding is present', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-delegated-project-'));
    const nativeStoreRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-directive-delegated-store-'),
    );
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '8'.repeat(64);
    const directive: Directive = {
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'delegated',
      requestSha256,
      capability: 'work-only',
    };
    const content = JSON.stringify(directive);
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-delegated=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toEqual({
      status: 'NATIVE_DIRECTIVE_OBSERVED',
      directive,
      reference: {
        harness: 'codex',
        sessionId,
        recordId,
        recordSha256: sha256(user),
        contentSha256: sha256(content),
        at: '2026-11-28T08:00:00.000Z',
      },
    });
  });

  it('refuses a genuine native directive that requests SHIP rather than work-only capability', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-ship-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-ship-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '9'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'ship',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-ship=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine native directive with a path-shaped directive identity', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-id-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-id-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'a'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: '../directive',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-id=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine native directive with an unsupported authority', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-authority-project-'));
    const nativeStoreRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-directive-authority-store-'),
    );
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'b'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'queue',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-authority=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine native directive with an unsupported schema version', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-version-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-version-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'c'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 2,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-version=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a matching but non-hex request binding instead of treating it as a mismatch', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-nonhex-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-nonhex-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'not-a-sha256';
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-nonhex=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine native owner text that is not a directive envelope', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-note-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-note-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'd'.repeat(64);
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: 'continue when ready' }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-note=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine native directive with a path-shaped ticket', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-ticket-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-ticket-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);
    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'e'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: '../RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);
    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-ticket=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        { projectRoot, harness: 'codex', sessionId, recordId, transcriptPath, requestSha256 },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('derives the same bounded directive from a typed human Claude user record', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-claude-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-claude-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '9efa5186-30e0-409c-bfe3-91221a1c0452';
    const recordId = '24558046-eeeb-4a56-962d-a1782b0b9e11';
    const requestSha256 = 'b'.repeat(64);
    const directive: Directive = {
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    };
    const content = JSON.stringify(directive);
    const user = JSON.stringify({
      type: 'user',
      sessionId,
      uuid: recordId,
      timestamp: '2026-11-28T08:00:00.000Z',
      version: '2.1.302',
      cwd: projectRoot,
      origin: { kind: 'human' },
      promptSource: 'typed',
      turnOrigin: 'human',
      entrypoint: 'cli',
      isSidechain: false,
      userType: 'external',
      message: { role: 'user', content },
    });
    const transcriptPath = path.join(nativeStoreRoot, `${sessionId}.jsonl`);
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, `${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-claude=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');

    expect(
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'claude',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toEqual({
      status: 'NATIVE_DIRECTIVE_OBSERVED',
      directive,
      reference: {
        harness: 'claude',
        sessionId,
        recordId,
        recordSha256: sha256(user),
        contentSha256: sha256(content),
        at: '2026-11-28T08:00:00.000Z',
      },
    });
  });

  it('refuses a Codex hook-generated user-role record instead of treating it as an owner directive', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-hook-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-hook-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a220a8-e1b5-7782-ba8a-dd082585337b';
    const requestSha256 = 'c'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const hook = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['unknown'],
          content_item_metadata: [{ provenance: { type: 'harness', hook: true } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${hook}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-hook=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a Codex assistant record carrying an otherwise valid directive envelope', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-assistant-project-'));
    const nativeStoreRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-directive-assistant-store-'),
    );
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'd'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const assistant = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'assistant',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${assistant}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-assistant=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a Claude tool-result user record instead of treating it as a typed owner directive', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-tool-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-tool-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '9efa5186-30e0-409c-bfe3-91221a1c0452';
    const recordId = 'cfe7035a-8704-4337-8d38-453b2ab7dc99';
    const requestSha256 = 'e'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const toolResult = JSON.stringify({
      type: 'user',
      sessionId,
      uuid: recordId,
      timestamp: '2026-11-28T08:00:00.000Z',
      version: '2.1.302',
      cwd: projectRoot,
      origin: { kind: 'human' },
      promptSource: 'typed',
      turnOrigin: 'human',
      entrypoint: 'cli',
      isSidechain: false,
      userType: 'external',
      toolUseResult: true,
      sourceToolAssistantUUID: 'assistant-tool',
      message: { role: 'user', content: [{ type: 'tool_result', content }] },
    });
    const transcriptPath = path.join(nativeStoreRoot, `${sessionId}.jsonl`);
    await writeFile(transcriptPath, `${toolResult}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-tool=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'claude',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a Codex transcript whose native session metadata names another session', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-session-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-session-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = 'f'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: '01a22000-0000-7000-8000-000000000000', cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-session=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a well-shaped Codex transcript outside the trusted native store', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-path-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-path-store-'));
    const foreignStore = await mkdtemp(path.join(tmpdir(), 'recovery-directive-path-foreign-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '1'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      foreignStore,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-path=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine Codex owner record whose directive binds a different request hash', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-hash-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-hash-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '2'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256: '3'.repeat(64),
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-hash=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine Codex owner record whose directive envelope has an unknown field', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-envelope-project-'));
    const nativeStoreRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-directive-envelope-store-'),
    );
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '4'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
      operatorNote: 'must not be persisted',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-envelope=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a Codex transcript with two matching owner record ids instead of selecting one', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-ambiguous-project-'));
    const nativeStoreRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-directive-ambiguous-store-'),
    );
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '5'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: projectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-ambiguous=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses when the requested native directive record is absent', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-missing-project-'));
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-missing-store-'));
    await writeFile(path.join(projectRoot, 'seed.txt'), 'seed\n');
    git(path.dirname(projectRoot), ['init', '-q', '-b', 'main', projectRoot]);
    git(projectRoot, ['add', 'seed.txt']);
    git(projectRoot, [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'seed',
    ]);

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: projectRoot } })}\n`,
    );

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-missing=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256: '6'.repeat(64),
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });

  it('refuses a genuine Codex owner record from a different Git repository', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-project-root-'));
    const foreignProjectRoot = await mkdtemp(
      path.join(tmpdir(), 'recovery-directive-project-foreign-'),
    );
    const nativeStoreRoot = await mkdtemp(path.join(tmpdir(), 'recovery-directive-cwd-store-'));
    for (const root of [projectRoot, foreignProjectRoot]) {
      await writeFile(path.join(root, 'seed.txt'), 'seed\n');
      git(path.dirname(root), ['init', '-q', '-b', 'main', root]);
      git(root, ['add', 'seed.txt']);
      git(root, [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        'commit',
        '-qm',
        'seed',
      ]);
    }

    const sessionId = '01a22082-358f-7c32-8f28-e8d26161fe60';
    const recordId = 'msg_01a22082-498d-7411-96a8-4d6330af72d2';
    const requestSha256 = '7'.repeat(64);
    const content = JSON.stringify({
      schemaVersion: 1,
      directiveId: 'directive-1',
      ticket: 'RP-598',
      authority: 'owner',
      requestSha256,
      capability: 'work-only',
    });
    const meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: foreignProjectRoot },
    });
    const user = JSON.stringify({
      timestamp: '2026-11-28T08:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: recordId,
        role: 'user',
        content: [{ type: 'input_text', text: content }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: 'user' } }],
        },
      },
    });
    const transcriptPath = path.join(
      nativeStoreRoot,
      `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`,
    );
    await writeFile(transcriptPath, `${meta}\n${user}\n`);

    const admission = (await import(
      `${recoveryAdmissionUrl}?directive-cwd=${Date.now()}`
    )) as RecoveryAdmission;
    expect(
      admission.inspectRecoveryDirective,
      'native directive inspection is not exported yet',
    ).toBeTypeOf('function');
    expect(() =>
      admission.inspectRecoveryDirective!(
        {
          projectRoot,
          harness: 'codex',
          sessionId,
          recordId,
          transcriptPath,
          requestSha256,
        },
        { nativeStoreRoot },
      ),
    ).toThrow(/directive|native|owner|unverifiable/i);
  });
});
