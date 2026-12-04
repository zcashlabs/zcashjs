// Per-call latency of a wallet method as calls accumulate, with no forced GC (#341).
// Each wallet call composes its signal with the wallet's lifetime signal (and the
// caller's, when it passes one). A follower that is only released by GC makes every
// later call slower on Hermes, whose young-gen collections keep WeakRef targets alive:
// the cost per call then grows with the number of calls made so far. Retained bytes
// after gc() stay small either way, so only latency shows it.
//
// Robust on a loaded machine: each figure is the best (lowest) average over a few
// windows of `window` calls, and load spikes only ever raise an average. Growth with the
// number of calls raises every late window, so it still shows.
export async function latencyCheck(call, { calls = 20000, window = 1000, best = 3, warmup = 200 } = {}) {
  for (let i = 0; i < warmup; i++) await call();
  const windows = [];
  for (let done = 0; done < calls; done += window) {
    const start = performance.now();
    for (let i = 0; i < window; i++) await call();
    windows.push((performance.now() - start) / window);
  }
  const round = ms => Math.round(ms * 1000) / 1000;
  const first = Math.min(...windows.slice(0, best)), last = Math.min(...windows.slice(-best));
  return {
    calls,
    firstMsPerCall: round(first),
    lastMsPerCall: round(last),
    // Flat: within 3x of the start, with 0.5 ms of slack for timer and scheduling noise.
    flat: last <= 3 * first + 0.5,
    windowsMsPerCall: windows.map(round),
  };
}
