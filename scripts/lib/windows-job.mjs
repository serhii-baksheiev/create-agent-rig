// RP-666 — the JS-side half of the Windows Job live-completion handshake,
// isolated here so it can be driven by fake ports instead of a real Windows
// Job. See test/template/test-launcher.test.ts ›
// "anchors its acknowledgment deadline to when the ready marker appears,
// not to when it is first called" for the exported contract. A deadline
// measured from THIS function's own call time would give up waiting for
// the ready marker before the wrapped command — whose runtime is unknown
// in advance — ever writes it, so this never gives up on its own; it polls
// until the completion write lands after a live marker, or `stopped()` says
// the caller is already finishing for some unrelated reason. A rejected
// completion write is retried from the top (re-reading the marker, then
// writing again) rather than left to escape as an unhandled rejection — see
// test/template/test-launcher.test.ts › "a writeComplete that rejects does
// not reject acknowledgeLiveWindowsJob, and the write is retried".
export async function acknowledgeLiveWindowsJob({ sleep, readReady, writeComplete, stopped }) {
  while (!stopped()) {
    try {
      const ready = await readReady();
      if (ready?.State === 'live') {
        if (stopped()) return;
        await writeComplete();
        return;
      }
    } catch {
      // The marker is not there yet, or either operation above rejected for
      // any other reason (including the completion write): retry from the
      // top after the poll delay below, bounded by `stopped()`.
    }
    await sleep(10);
  }
}
