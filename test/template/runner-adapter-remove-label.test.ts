import path from 'node:path';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stubCommand } from '../helpers/stub-command.js';
import { removeFixture } from '../helpers/remove-fixture.js';

/** RP-619 PR3b — native hand-back removes only its ownership marker. */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const queueDir = path.join(
  repoRoot,
  'templates',
  'agent-os',
  'universal',
  '.claude',
  'scripts',
  'queue',
);
const load = (file: string) =>
  import(`${pathToFileURL(path.join(queueDir, file)).href}?${Date.now()}-${Math.random()}`);

describe('RP-619 hand-back adapter contract', () => {
  it('requires every tracker adapter to expose removeLabel', async () => {
    const { ADAPTER_CONTRACT } = await load('core.mjs');
    expect(ADAPTER_CONTRACT).toContain('removeLabel');
    for (const file of ['jira.mjs', 'github-issues.mjs', 'plan-md.mjs']) {
      const adapter = await load(file);
      expect(typeof adapter.removeLabel, `${file}.removeLabel`).toBe('function');
    }
  });
});

describe('RP-619 hand-back removes runner ownership without changing task state', () => {
  it('Jira removes only runner-owned, preserving every other label and never transitions the issue', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const reads = calls.filter((call) => call.init?.method === 'GET').length;
      const body =
        init?.method === 'PUT'
          ? {}
          : {
              fields: {
                labels:
                  reads === 1
                    ? ['runner-owned', 'keep-core', 'elevated']
                    : ['keep-core', 'elevated'],
              },
            };
      return new Response(init?.method === 'PUT' ? null : JSON.stringify(body), {
        status: init?.method === 'PUT' ? 204 : 200,
        statusText: 'OK',
      });
    }) as typeof fetch;
    try {
      const { removeLabel } = await load('jira.mjs');
      const result = await removeLabel({ id: 'RP-619' }, 'runner-owned', {
        env: {
          JIRA_BASE_URL: 'https://jira.example.invalid',
          JIRA_EMAIL: 'runner@example.invalid',
          JIRA_API_TOKEN: 'shape-only',
        },
      });
      expect(result).toMatchObject({ ok: true });
      const mutation = calls.find((call) => call.init?.method === 'PUT');
      expect(mutation?.url).toBe('https://jira.example.invalid/rest/api/3/issue/RP-619');
      expect(JSON.parse(String(mutation?.init?.body))).toEqual({
        update: { labels: [{ remove: 'runner-owned' }] },
      });
      expect(calls.filter((call) => call.init?.method === 'GET')).toHaveLength(2);
      expect(calls.some((call) => /\/transitions(?:$|\?)/.test(call.url))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('Jira reports failure when the post-update label readback is malformed', async () => {
    const originalFetch = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'GET') reads += 1;
      const body =
        init?.method === 'PUT'
          ? {}
          : reads === 1
            ? { fields: { labels: ['runner-owned'] } }
            : { fields: { labels: 'not-an-array' } };
      return new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
    }) as typeof fetch;
    try {
      const { removeLabel } = await load('jira.mjs');
      await expect(
        removeLabel({ id: 'RP-619' }, 'runner-owned', {
          env: {
            JIRA_BASE_URL: 'https://jira.example.invalid',
            JIRA_EMAIL: 'x',
            JIRA_API_TOKEN: 'y',
          },
        }),
      ).resolves.toMatchObject({ ok: false });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('Jira reports failure when runner-owned remains in the post-update readback', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      void args;
      const body = { fields: { labels: ['runner-owned', 'keep-core'] } };
      return new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
    }) as typeof fetch;
    try {
      const { removeLabel } = await load('jira.mjs');
      await expect(
        removeLabel({ id: 'RP-619' }, 'runner-owned', {
          env: {
            JIRA_BASE_URL: 'https://jira.example.invalid',
            JIRA_EMAIL: 'x',
            JIRA_API_TOKEN: 'y',
          },
        }),
      ).resolves.toMatchObject({ ok: false });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('Jira refuses malformed, non-string, or absent pre-update ownership without sending a PUT', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const { removeLabel } = await load('jira.mjs');
      for (const labels of ['malformed', ['runner-owned', { name: 42 }], ['keep-core']]) {
        const methods: string[] = [];
        globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
          methods.push(init?.method ?? 'missing');
          const body = { fields: { labels } };
          return new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
        }) as typeof fetch;
        await expect
          .soft(
            removeLabel({ id: 'RP-619' }, 'runner-owned', {
              env: {
                JIRA_BASE_URL: 'https://jira.example.invalid',
                JIRA_EMAIL: 'x',
                JIRA_API_TOKEN: 'y',
              },
            }),
          )
          .resolves.toMatchObject({ ok: false });
        expect.soft(methods).toEqual(['GET']);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('Jira refuses an otherwise valid pre-read that lacks runner-owned without a mutation or a post-read', async () => {
    const originalFetch = globalThis.fetch;
    const methods: string[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      methods.push(init?.method ?? 'missing');
      const body = { fields: { labels: ['keep-core'] } };
      return new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
    }) as typeof fetch;
    try {
      const { removeLabel } = await load('jira.mjs');
      await expect(
        removeLabel({ id: 'RP-619' }, 'runner-owned', {
          env: {
            JIRA_BASE_URL: 'https://jira.example.invalid',
            JIRA_EMAIL: 'x',
            JIRA_API_TOKEN: 'y',
          },
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(methods).toEqual(['GET']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('GitHub deletes the exact encoded runner-owned issue label', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-remove-label-gh-'));
    const capture = path.join(root, 'gh-calls.txt');
    await writeFile(capture, '');
    const gh = await stubCommand(
      'gh',
      `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(capture)}, args.join(' ') + '\\n'); return { stdout: '' };`,
    );
    try {
      const { removeLabel } = await load('github-issues.mjs');
      expect(await removeLabel({ id: '619' }, 'runner-owned')).toMatchObject({ ok: true });
      const call = await readFile(capture, 'utf8');
      expect(call).toMatch(/api .*issues\/619\/labels\/runner-owned/);
      expect(call).toMatch(/(?:-X DELETE|--method DELETE)/);
    } finally {
      gh.restore();
      await removeFixture(root);
    }
  });

  it('refuses unsafe ticket ids and labels before any adapter writes', async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      throw new Error('must not call');
    }) as typeof fetch;
    try {
      const { removeLabel } = await load('jira.mjs');
      await expect(
        removeLabel({ id: 'RP-619/../../other' }, 'runner-owned\nother', {
          env: {
            JIRA_BASE_URL: 'https://jira.example.invalid',
            JIRA_EMAIL: 'x',
            JIRA_API_TOKEN: 'y',
          },
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('PLAN removes only the selected trailing runner-owned marker', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-remove-label-plan-'));
    try {
      const plan = path.join(root, 'PLAN.md');
      await writeFile(
        plan,
        '# Plan\n\n## Agent queue\n- Keep exact text [runner-owned] [elevated]\n- Another [runner-owned]\n\n## Operator queue\n',
      );
      const { parsePlan, removeLabel } = await load('plan-md.mjs');
      const item = parsePlan(await readFile(plan, 'utf8'))[0];
      expect(await removeLabel(item, 'runner-owned', { planPath: plan })).toMatchObject({
        ok: true,
      });
      await expect(readFile(plan, 'utf8')).resolves.toBe(
        '# Plan\n\n## Agent queue\n- Keep exact text [elevated]\n- Another [runner-owned]\n\n## Operator queue\n',
      );
    } finally {
      await removeFixture(root);
    }
  });

  it('PLAN fails closed without writing for stale captures, duplicate ownership markers, or a physically changed queue line', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-remove-label-plan-refusals-'));
    const plan = path.join(root, 'PLAN.md');
    const { parsePlan, removeLabel } = await load('plan-md.mjs');
    const cases = [
      {
        before: '## Agent queue\n- owned [runner-owned]\n\n## Operator queue\n',
        after: '## Agent queue\n- inserted\n- owned [runner-owned]\n\n## Operator queue\n',
      },
      {
        before: '## Agent queue\n- owned [runner-owned]\n\n## Operator queue\n',
        after: '## Agent queue\n- owned [runner-owned] [runner-owned]\n\n## Operator queue\n',
      },
      {
        before: '## Agent queue\n- owned [runner-owned]\n\n## Operator queue\n',
        after: '## Agent queue\nnot-a-queue-item [runner-owned]\n\n## Operator queue\n',
      },
    ];

    try {
      for (const scenario of cases) {
        await writeFile(plan, scenario.before, 'utf8');
        const ticket = parsePlan(scenario.before)[0]!;
        await writeFile(plan, scenario.after, 'utf8');
        const result = await removeLabel(ticket, 'runner-owned', { planPath: plan });
        expect.soft(result).toMatchObject({ ok: false });
        await expect.soft(readFile(plan, 'utf8')).resolves.toBe(scenario.after);
      }
    } finally {
      await removeFixture(root);
    }
  });

  it('PLAN refuses malformed captured ticket identities without changing bytes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-remove-label-plan-malformed-'));
    const plan = path.join(root, 'PLAN.md');
    const before = '## Agent queue\n- owned [runner-owned]\n\n## Operator queue\n';
    try {
      const { parsePlan, removeLabel } = await load('plan-md.mjs');
      await writeFile(plan, before, 'utf8');
      const ticket = parsePlan(before)[0]!;
      for (const malformed of [
        { ...ticket, id: '1\n2' },
        { ...ticket, line: -1 },
        { ...ticket, raw: 'owned [runner-owned]\n- injected' },
      ]) {
        await expect
          .soft(removeLabel(malformed, 'runner-owned', { planPath: plan }))
          .resolves.toMatchObject({ ok: false });
        await expect.soft(readFile(plan, 'utf8')).resolves.toBe(before);
      }
    } finally {
      await removeFixture(root);
    }
  });

  it('PLAN refuses labels other than the exact runner-owned marker without changing bytes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rp619-remove-label-plan-label-'));
    const plan = path.join(root, 'PLAN.md');
    const before = '## Agent queue\n- owned [runner-owned]\n\n## Operator queue\n';
    try {
      const { parsePlan, removeLabel } = await load('plan-md.mjs');
      const ticket = parsePlan(before)[0]!;
      for (const label of ['keep-core', 'runner-owned\nother']) {
        await writeFile(plan, before, 'utf8');
        await expect
          .soft(removeLabel(ticket, label, { planPath: plan }))
          .resolves.toMatchObject({ ok: false });
        await expect.soft(readFile(plan, 'utf8')).resolves.toBe(before);
      }
    } finally {
      await removeFixture(root);
    }
  });
});
