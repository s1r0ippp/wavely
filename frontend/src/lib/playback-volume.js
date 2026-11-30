// Independent of the hooks: uncaptured elements and captured graphs share the
// same desired level, including a spare element waiting to crossfade.
const playback = new WeakMap();

function stateFor(element) {
  let state = playback.get(element);
  if (!state) {
    state = { volume: element.volume, muted: element.muted, output: null };
    playback.set(element, state);
  }
  return state;
}

function apply(element, state) {
  if (state.output) {
    // Set the output first so resetting the source cannot produce a unity blast.
    state.output.gain.value = state.muted ? 0 : state.volume;
    element.volume = 1;
    element.muted = false;
  } else {
    element.volume = state.volume;
    element.muted = state.muted;
  }
}

export function setPlaybackVolume(element, value) {
  const volume = Number(value);
  if (!Number.isFinite(volume)) return;
  const state = stateFor(element);
  state.volume = Math.max(0, Math.min(1, volume));
  apply(element, state);
}

export function getPlaybackVolume(element) {
  return playback.get(element)?.volume ?? element.volume;
}

export function setPlaybackMuted(element, value) {
  const state = stateFor(element);
  state.muted = Boolean(value);
  apply(element, state);
}

export function attachPlaybackOutput(element, gainNode) {
  const state = stateFor(element);
  // Until capture, native media properties remain the source of truth.
  if (!state.output) {
    state.volume = element.volume;
    state.muted = element.muted;
  }
  state.output = gainNode;
  apply(element, state);
}
