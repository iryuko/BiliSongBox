const reactions = { request: 2000, thanks: 2400 };

// Short tracks get a single sing-along. For long songs, leave plenty of quiet time.
function singAlong(position, duration) {
  const length = duration > 0 ? duration : Infinity;
  const first = Math.min(16000, length * .5);
  const phrase = Math.min(3000, length * .42);
  return position >= first && (position - first) % 42000 < phrase;
}

// Observe the existing player. The mascot never claims audio or advances the queue.
export function createFoxTimeline() {
  let heard = null;
  let listeningSince = null;
  let receipt = null;
  let lastReceiptAt = -Infinity;
  let thanksUntil = 0;

  return function pose({ state, playing, received, positionMs, durationMs, ended }, time) {
    if (!state) {
      heard = listeningSince = receipt = null;
      thanksUntil = 0;
      return 'idle';
    }
    const { playing: song, queue, recent } = state;
    if (heard !== null && heard !== song?.seq) {
      // History is ordered by request number, which need not be playback order.
      if (!song && !queue.length && recent.some(row => row.seq === heard && row.status === 'done')) {
        thanksUntil = time + reactions.thanks;
      }
      heard = listeningSince = null;
    }
    if (song || queue.length) thanksUntil = 0;
    if (playing) {
      heard = song.seq;
      listeningSince ??= time;
    } else {
      listeningSince = null;
    }

    // A burst of chat messages shouldn't keep the fox holding a cassette forever.
    if (received && time - lastReceiptAt >= 6000 && queue.some(row => row.seq === received)) {
      receipt = received;
      lastReceiptAt = time;
    }
    if (receipt !== null) {
      if (time - lastReceiptAt < reactions.request && queue.some(row => row.seq === receipt)
          && !(playing && song.seq === receipt)) return 'request';
      receipt = null;
    }
    if (time < thanksUntil) return 'thanks';
    if (!song) return queue.length ? 'cue' : 'idle';
    // Hold the final listening pose until the service confirms how this song ended.
    if (!playing) return ended && heard === song.seq ? 'listen' : 'cue';
    if (time - listeningSince < 800) return 'listen';

    // Manual desktop confirmation can provide no clock. Count only this listening
    // interval, restarting it on resume instead of counting a pause as music.
    const measured = !state.desktopTarget?.manual && song.positionMs > 0;
    const position = positionMs ?? (measured ? song.positionMs : time - listeningSince);
    return singAlong(position, durationMs ?? song.track?.durationMs) ? 'sing' : 'listen';
  };
}

export function createFox(image) {
  const pose = createFoxTimeline();
  const frames = { idle: image };
  for (const name of ['request', 'cue', 'listen', 'sing', 'thanks']) {
    const frame = new Image();
    frame.alt = '';
    frame.draggable = false;
    frame.className = image.className;
    frame.dataset.pose = name;
    frame.src = new URL('art/fox-' + name + '.webp', import.meta.url);
    frames[name] = frame;
  }
  let next = image;
  function display() {
    if (image === next || !next.naturalWidth) return;
    image.replaceWith(next);
    image = next;
  }
  for (const frame of Object.values(frames)) frame.addEventListener('load', display, { once: true });
  let latest;
  let expiry;
  function update(snapshot) {
    latest = snapshot;
    const name = pose(snapshot, performance.now());
    if (next === frames[name]) return;
    clearTimeout(expiry);
    // No extra player polling. Expire one-shot gestures between normal state updates.
    if (reactions[name]) {
      expiry = setTimeout(() => update({ ...latest, received: null }), reactions[name]);
    }
    next = frames[name];
    display();
  }
  return update;
}
