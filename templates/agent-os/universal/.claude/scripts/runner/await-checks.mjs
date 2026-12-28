/** Waits for the required checks of one commit. Only a success seen for every name is green. */
const POLL_MS = 30_000;
const NOT_A_FAILURE = new Set(['success', 'skipped', 'neutral']);

const stateOf = (name, answer) => {
  if (answer.status !== 0 || answer.timedOut) return 'open';
  let listed;
  try {
    listed = JSON.parse(answer.stdout);
  } catch {
    return 'open';
  }
  const runs = listed?.check_runs;
  if (!Array.isArray(runs) || listed.total_count !== runs.length) return 'open';
  if (!runs.every((run) => run?.name === name)) return 'open';
  if (runs.some((run) => run.status === 'completed' && !NOT_A_FAILURE.has(run.conclusion))) return 'red';
  const ended = runs.every((run) => run.status === 'completed');
  return ended && runs.some((run) => run.conclusion === 'success') ? 'green' : 'open';
};

export const awaitChecks = async ({ head, names, waitS }, { gh, brakeIsOn, now, sleep }) => {
  const deadline = now() + waitS * 1000;
  let open = names;
  for (;;) {
    if (brakeIsOn()) return { result: 'kill-switch', checks: open };
    const states = new Map();
    for (const name of names) {
      const query = `check_name=${encodeURIComponent(name)}&per_page=100`;
      states.set(name, stateOf(name, await gh(['api', `repos/{owner}/{repo}/commits/${head}/check-runs?${query}`])));
    }
    const red = names.filter((name) => states.get(name) === 'red');
    if (red.length > 0) return { result: 'red', checks: red };
    open = names.filter((name) => states.get(name) !== 'green');
    if (open.length === 0) return { result: 'green' };
    const left = deadline - now();
    if (left <= 0) return { result: 'timeout', checks: open };
    await sleep(Math.min(POLL_MS, left));
  }
};
