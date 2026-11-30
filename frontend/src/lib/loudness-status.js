let status = null;
let owner;
const listeners = new Set();

// Stable snapshots are suitable for useSyncExternalStore in the parent UI.
export function readLoudnessStatus() { return status; }

export function subscribeLoudnessStatus(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of [...listeners]) listener();
}

// Each prepared/attached session supersedes all previous writers, even for the
// same track key. Late worklet responses and cleanup cannot publish backwards.
export function beginLoudnessStatus(initial) {
  const token = {};
  owner = token;
  status = initial === null ? null : Object.freeze({
    phase: 'measuring', seconds: 0, lufs: null, appliedDb: 0, desiredDb: null,
    error: null, ...initial,
  });
  notify();
  return {
    update(patch) {
      if (owner !== token || status === null) return;
      status = Object.freeze({ ...status, ...patch });
      notify();
    },
    clear() {
      if (owner !== token) return;
      owner = undefined;
      status = null;
      notify();
    },
  };
}
