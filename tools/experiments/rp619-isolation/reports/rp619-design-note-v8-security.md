# RP-619 design note v8 (§15 delta only): security-scanner

**What was read:**

- Note: `.claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md`, 543 lines. Scope is §15 only (lines 465-536), which takes precedence over §14. Line numbers below refer to this version.
- Code: the worktree `rel180-rp619a` at `47e1b0565dfca1f080751872af22314f8d3c93be`.
- Earlier report: my v7 report (SHIP).

**Probes.** No repository file was changed, no `claude` ran, and no container was started (the Docker daemon is not running). No image was pulled. No probe was needed: §15 changes host-side lifecycle and record handling, which are read from the text.

**Verdict: SHIP.** §15 reopens no security finding and adds no security blocker. My four v7 advisories are adopted. Three new surfaces need tightening, and all are advisories:

- the session journal now crosses to the host as a directory tree;
- the resume path for `completed` and `unchecked` attempts takes an origin branch as its base;
- the orphan-bundle path is built from a label value.

## Does §15 reopen a closed item?

| Earlier finding or advisory                                      | §15 change                                                                                                                                                                                                       | Result                                                                                                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| v7 A1, lock-reclaim race                                         | Lines 492-494: atomic-rename reclaim with a pid, nonce and start-time re-check; own nonce re-read after acquiring; EPERM counts as alive; a named test pins the PID-namespace limit (line 495)                   | **Closed.**                                                                                                       |
| v7 A2, bundling before removing objects with no record           | Line 486: a removal record first, then bundle (or record that none existed), then remove and delete without following symlinks; records written before any container. Line 534: orphan bundles go to the archive | **Closed**, with A3 below.                                                                                        |
| v7 A3, archive size bound                                        | Line 497                                                                                                                                                                                                         | **Closed.**                                                                                                       |
| v7 A4, `p2b.head` as metadata                                    | Line 498                                                                                                                                                                                                         | **Closed.**                                                                                                       |
| Never kill a live session                                        | Lines 481-484: registration-gap and live-check-run records are HOLD, and their containers are untouched; removal applies only to records proven dead                                                             | **Strengthened.**                                                                                                 |
| Push integrity (single ref, scope, sweep, create-only, `*` flag) | Lines 530-533: phase-`push` reconcile uses `ls-remote` and resolves from the **record's** P3 result; any other SHA is `push-unverified` plus stop                                                                | **Unchanged and still closed.** `checks-failed` is never pushed, and nothing session-written decides the outcome. |
| SIGINT kill                                                      | Line 490: SIGTERM and SIGHUP are handled the same way                                                                                                                                                            | **Strengthened.**                                                                                                 |

## Blockers

None.

## Advisories

- **A1. The journal must not cross to the host as a tree that can contain symlinks (line 517).**
  - P2b "copies the journal into `out-p2/`". The journal directory `clone/.rig-session-run/` is session-controlled, and a plain `cp -r` inside P2b copies symlinks _as symlinks_.
  - The session can make `.rig-session-run` itself, or a subdirectory, an absolute symlink such as `/Users/<op>/.config/create-agent-rig`. The target does not exist in the container but does on the host.
  - On the host, `O_NOFOLLOW` protects only the **last** path component, so `out-p2/<journal>/<fixed-name>` would be read through a host-side symlinked directory.
  - The impact is limited: the runner reads fixed names, parses them as JSON, and the session is already gone. But the content feeds the DoD measurement, which may be projected to the tracker.
  - **Fix:** have P2b serialise the journal into **one regular file** (for example, concatenated JSONL produced without following or copying symlinks), and have the host read only that file with `O_NOFOLLOW|O_NONBLOCK` and the size bound. Alternatively, walk every component with `lstat` and refuse any symlink.
- **A2. The resume base for `completed` and `unchecked` must be the runner's own commit (line 519).**
  - The c25565 resume path starts the next attempt from origin's `runner/*` branch.
  - Anyone with write access to origin (not the session) can move that branch to unverified content. The DoD list is then read "in the mirror at the base", and the scope diff is computed against that base.
  - **Fix:** resume only when `ls-remote` shows the branch tip **equal to the record's `<built>`** SHA. Otherwise start from the default branch and record why.
- **A3. Validate the token before building a path from it (line 534).**
  - `orphan-<token>.bundle` and `<state>/<token>/` are built from a `rig.attempt` **label value** on an object with no record. The session cannot set labels (it has no Docker access), but anything else with Docker access can.
  - Validate the token against the same regex used to create it before building any path, and refuse (record and stop) otherwise.
  - Count orphan bundles in the archive's count and size bound.
- **A4. Make the platform scope mechanical (line 522).** "macOS only" is stated, but `runner.mjs` `main()` refuses only win32 (`runner.mjs:181-184`, "runner is supported on macOS, not win32"). Make it refuse every non-`darwin` platform. Then the withdrawn Linux claim is enforced, not only declared.
- **A5. Clean up the secret for held records (lines 481-482).** Registration-gap and live-check-run records keep their containers. Make sure their `<state>/<token>/secret/` env-file (0700, never mounted) is also deleted when it is no longer needed, not left until operator resolution.

```json
{
  "gate": "security-scanner",
  "verdict": "SHIP",
  "blockers": [],
  "advisories": [
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 517,
      "note": "P2b copying the session-controlled journal tree into out-p2 can carry absolute symlinks (cp -r keeps them), which resolve on the host; O_NOFOLLOW guards only the last component. Have P2b serialise the journal into one regular file read with O_NOFOLLOW|O_NONBLOCK and the size bound, or lstat-walk and refuse any symlink."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 519,
      "note": "The c25565 resume from origin's runner/* branch must require ls-remote tip == the record's <built>; otherwise anyone with origin write can steer the next attempt's base (DoD list, scope diff). Fall back to the default branch and record why."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 534,
      "note": "orphan-<token>.bundle and <state>/<token>/ are built from a rig.attempt label value; validate it with the creation regex before building paths, and count orphan bundles in the archive bound."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 522,
      "note": "macOS-only is declared, but runner.mjs:181-184 refuses only win32; refuse every non-darwin platform so the withdrawn Linux claim is enforced."
    },
    {
      "file": ".claude/runs/rel180-helpers/specs/RP-619-design-note-isolation-push.md",
      "line": 481,
      "note": "For registration-gap and live-check-run HOLD records, whose containers are kept, ensure the <state>/<token>/secret/ env-file is deleted once unneeded rather than left until operator resolution."
    }
  ],
  "evidence": [
    "Read §15 (lines 465-536) only, against the v1-v7 closures; all four v7 advisories are adopted at lines 486, 492-498 and 534.",
    "runner.mjs:181-184 at 47e1b056: main() refuses only platform === 'win32'.",
    "No probe needed (host lifecycle and record handling only). The Docker daemon is not running: no container started, no image pulled; no real claude session; no repository file changed."
  ],
  "headSha": "47e1b0565dfca1f080751872af22314f8d3c93be"
}
```
