import { configDefaults, defineConfig } from 'vitest/config';

// The e2e installs get a sequence group of their own, after unit/template: a
// template test that spawns git and the CLI timed out on the hosted Windows
// runner while the npm installs of test/e2e/git-install.test.ts ran beside it
// (RP-158) — pinned by test/template/vitest-e2e-group.test.ts.
//
// RP-178 removed the policy benchmark project that used to run last here: it
// spawned the real, shipped guards as child processes under a per-guard
// deadline, through its own benchmark runner rather than through the wiring a
// generated project actually uses — a parallel invocation path. The "policy"
// library surface (`packages/cli/src/policy/`) it also exercised was the
// unreachable part: nothing in the CLI ever called it. Guard behaviour is now
// covered directly, through the real wiring, in the template project, by
// test/template/guard-acceptance.test.ts.

// ci.yml passes --testTimeout=15000 on every lane, which overrides this. The
// full `pnpm test` of e2e.yml passes none, so Windows gets 45 s there: both
// workers on its runners slow down together for 11-15 s at a time.
const WINDOWS_OR_BASE_TEST_TIMEOUT_MS = process.platform === 'win32' ? 45_000 : 15_000;

export default defineConfig({
  test: {
    passWithNoTests: true,
    maxWorkers: 2,
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts'],
          setupFiles: ['test/setup-env.ts'],
          // RP-271: nothing stops a future unit test from arming the
          // checkout-scoped unattended flag the way template's
          // queue-board.test.ts does — see the global setup itself for why
          // this has to be a run-wide backstop rather than a per-test check.
          globalSetup: ['test/helpers/unattended-flag-leak-audit.ts'],
          // The figure ci.yml passes this lane as --testTimeout. The full
          // `pnpm test` of e2e.yml cannot pass that flag (it would override the
          // e2e project's figure below), so without this the unit project alone
          // ran on vitest's 5 s default there (RP-191) — pinned by
          // test/template/vitest-timeouts.test.ts.
          testTimeout: WINDOWS_OR_BASE_TEST_TIMEOUT_MS,
        },
      },
      {
        test: {
          name: 'template',
          include: ['test/template/**/*.test.ts', 'tools/dogfood/probity-ai.test.mjs'],
          exclude: [...configDefaults.exclude],
          setupFiles: ['test/setup-env.ts'],
          // RP-271: this is the project that currently arms the
          // checkout-scoped unattended flag (queue-board.test.ts) — see the
          // global setup itself for what it audits and its stated limit.
          globalSetup: ['test/helpers/unattended-flag-leak-audit.ts'],
          // The figure ci.yml passes as --testTimeout (test/template/vitest-timeouts.test.ts
          // pins the two equal). Tests here spawn stub `gh` subprocesses, and under a
          // full parallel `pnpm test` with e2e beside them (before e2e had a group of
          // its own) some crossed vitest's 5 s default while passing alone — the
          // measurements are on AR-143.
          testTimeout: WINDOWS_OR_BASE_TEST_TIMEOUT_MS,
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['test/e2e/**/*.test.ts'],
          setupFiles: ['test/setup-env.ts'],
          // One pack for the whole project — see test/e2e/pack-once.ts for the
          // race that per-file packing produced.
          globalSetup: ['test/e2e/pack-once.ts'],
          testTimeout: 300_000,
          hookTimeout: 300_000,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
