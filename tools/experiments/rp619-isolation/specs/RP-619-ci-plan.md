# RP-619 §3 D-CI — running CI on `runner/*` branches

Evidence read at HEAD `e71403ea` = `origin/master` (`ci.yml` blob `8188518b`,
`e2e.yml` blob `08ee7729`, identical on both — no drift). Design note:
`RP-619-design-note-isolation-push.md` §3 "Push and CI", §2.5.

## 1. Who controls the check definitions

`workflow_dispatch --ref <branch>` and a `push` both execute the workflow
YAML **on that branch's tree**, not master's. Worse: a _new_ file under
`.github/workflows/` with `on: push` fires on the runner's own push
immediately, no dispatch needed — `ci.yml:6-9` and `e2e.yml:6-9` only
restrict their own `push.branches` to `[master]`; that restricts those two
files, not one the branch adds.

Nothing mechanical stops this today. `.github/workflows/` is **not** in
`RULEBOOK_PREFIXES` (`unattended-flag.mjs:109-139`), so `guard-rulebook`
never sees it; it is only in the review-tier `elevated-paths` block
(`AGENTS.md:244`, with `package.json`, `scripts/`, `.husky/`, which
`ci.yml:36,63,68-70` also read via install/lint/typecheck/test) — a list the
runner's own push-time check (design note §2.5 "Paths") never consults; that
check tests only the item's `scope` glob. A broad or CI-related item's scope
can legally include its own check definitions.

Options:

- **(a/b) Forbid `.github/` and the check-defining scripts at push-verify
  time, independent of item scope.** Only this closes the "new workflow file
  fires on push" case. Needs a §2.5 addition: tree equality,
  `<built>:.github == <base>:.github`, plus the same for `package.json`/
  `scripts/`/`.husky/` and the configs the required jobs invoke — not an
  opt-out-able glob. Pinning the workflow file alone is insufficient either
  way: `pnpm test` (`package.json:41`) runs `vitest run`, so test files and
  configs still execute branch code under a pinned definition — a green run
  proves the pinned _steps_ ran, not that the code under test is benign
  (that containment is §1/§7 of the design note, not CI's).
- **(c) Dispatch from master's own definition** (`workflow_dispatch --ref
master` + a SHA input, the shape `e2e.yml:70` uses for `release_sha`) runs
  the trusted YAML, but the run's `head_sha` becomes master's, not `<built>`
  — breaking §3's `head_sha=<built>` correlation — and reintroduces the
  `pull_request_target` hazard class: untrusted code in a context nominally
  tied to the trusted ref. Small blast radius only because there are zero
  secrets/environments today (§4); the first `secrets.*` on `ci.yml` makes it
  a pwn-request. **Rejected as primary**, same as `pull_request_target`.
- **(d) Pin a required check to the default-branch definition.** Nothing to
  pin to: `GET /branches/master/protection` → 404 ("Branch not protected");
  the one ruleset, `"No Push Master"` (id 19633773), is
  `enforcement: "disabled"`, empty `ref_name`, rules `[deletion,
non_fast_forward]` only — no status-check rule. Even configured, it would
  gate merges into master, not `gh workflow run` against `runner/*`.

**For this point:** (a) mandatory; (c)/`pull_request_target` rejected; (d) a
separate, currently-absent merge-time gate, not a substitute.

## 2. Where the untrusted tree executes

Every job declares `runs-on: ubuntu-latest`/`windows-latest`/`macos-latest`
literally (`ci.yml:25,39,53,87`; `e2e.yml:46,82,118,155,192,229,266,319,371`)
— no `self-hosted` label, matching `docs/runners.md`'s hosted-only ruling.
Confirmed at the settings level too: `GET /actions/runners` →
`{"total_count":0,"runners":[]}` — no self-hosted runner is even registered.

## 3. Token permissions

Both files set `permissions: contents: read` once, at the top level
(`ci.yml:11-12`, `e2e.yml:28-29`); no job overrides it, and none adds
`id-token`, `checks: write` or `contents: write`. `GET /actions/permissions`
→ `{"enabled":true,"allowed_actions":"all","sha_pinning_required":false}` —
third-party actions here are mostly pinned by tag, not SHA (`astral-sh/
setup-uv` is the one pinned by SHA, `e2e.yml:300,355,407`); a residual gap,
filed as an open question rather than solved here.

## 4. Why branch code cannot see release secrets

The one `secrets.*`-shaped grep hit in either workflow is not a secret use:
`ci.yml:68` is `node scripts/validate-no-secrets.mjs`, a scanner invocation.
No `environment:`, no `id-token`, no `npm publish` step — publishing is
manual (`AGENTS.md`: "Only the repo root publishes... the script is the real
lock"). Settings confirm it: `GET /actions/secrets` → `{"total_count":0}`,
`GET /environments` → `{"total_count":0}`. There is nothing for a `runner/*`
branch's CI run to read even if it tried.

## 5. SHA equality is not proof the definitions were trusted

The design note's §3 plan trusts a required job by name + `head_sha` alone:
dispatch, then record run ids "found by `head_sha=<built>`," then require
every named job green. That proves the run executed _against_ `<built>`, not
_which definition_ produced the green — a check-run named `ci` can come from
any workflow in that tree, including one the branch added (§1).

What additionally proves it:

- **Run, not check-run.** `GET /actions/runs?head_sha=<built>` gives the
  `path`/`workflow_id` the run came from — read before trusting any job in it.
- **Blob equality**, not file-name equality: diff the blob at that `path` in
  `<built>` against the trusted blob — the same `.github`-tree-equality proof
  as §1 (which side is "trusted" when the default branch moves mid-attempt is
  open question 2 below).
- **Check-run `app`.** A workflow can grant itself `checks: write` (allowed
  under `allowed_actions: "all"`) and forge a check run named `ci` without
  running anything. Trust only `app.slug` = the native Actions app, tied to
  the run above — name matching alone does not rule this out.
- **Required-check configuration** gives none of this for free (§1d) — the
  proof is entirely the runner's own responsibility.

## Recommendation

Adopt (a): a hard, scope-independent refusal in §2.5 over `.github/`,
`package.json`, `scripts/`, `.husky/`, and the required jobs' configs, as
tree equality against the base, not a glob. Keep dispatching
`workflow_dispatch` against the runner branch itself (preserves
`head_sha=<built>`), but gate trust on the §5 sequence (run → path → blob
equality → `app.slug`), never name+SHA alone. Do not adopt
`pull_request_target` or dispatch-from-master; today's small blast radius is
a property of this repo's current secrets/environments (zero), not a
guarantee the mechanism itself provides.

## What must change, and that it is not enabled now

- No code implements the §2.5 tree-equality refusal, the run→path→blob
  check, or the `app.slug` restriction — all unwritten, not in `runner.json`.
- `ci.yml` has no `workflow_dispatch` yet (`ci.yml:6-9`); the design note
  already names adding one as its own elevated, reviewed change.
- No branch protection or ruleset on master requires a status check (§1d);
  this gate is additive to that absence, not dependent on fixing it.
- Nothing here is live: no `runner.json`, no runner pushing a `runner/*`
  branch yet, and this document changes no workflow file.

## Open questions for the owner

1. Does forbidding `.github/`/`package.json`/`scripts/`/`.husky/` outright
   permanently unscope a legitimate CI-maintenance item, or does it need an
   explicit, separately-reviewed bypass?
2. For §5's blob-equality proof: trusted side is the base fixed at attempt
   start, or master's head at verification time, when the default moved?
3. Is a ruleset rule pinning a workflow's source path/ref independent of the
   head branch (what makes §1d real) available on this repo's plan? Not
   verifiable from here.
4. Fold the tag-vs-SHA action-pinning gap (§3) into this pass, or file it
   separately?
