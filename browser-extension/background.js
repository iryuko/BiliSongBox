const protectedStorage = chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
const localOrigin = (url) =>
  url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.username && !url.password;
const roomNumber = /^[1-9]\d{0,18}$/;
// Diagnostics are ephemeral. Do not store chats, page URLs or credentials.
let generation = 0;
let heartbeat;
let otherRoomAt = 0;

async function diagnose(url, roomId) {
  const { pairing } = await chrome.storage.local.get('pairing');
  if (!pairing || pairing.origin !== url.origin || pairing.roomId !== roomId) return 'pair';
  if (heartbeat && Date.now() - heartbeat.at < 12000) return heartbeat.code;
  if (!await chrome.permissions.contains({ origins: ['https://live.bilibili.com/*'] })) return 'permission';
  if (Date.now() - otherRoomAt < 12000) return 'different';
  return 'waiting';
}

async function handle(message, sender) {
  await protectedStorage;
  if (!sender.tab || sender.frameId !== 0 || sender.id !== chrome.runtime.id) return { ok: false, status: 403 };
  const url = new URL(sender.url);
  if (message?.type === 'diagnose') {
    if (!localOrigin(url) || url.pathname !== '/console' || !roomNumber.test(message.roomId))
      return { ok: false, status: 403 };
    return { ok: true, code: await diagnose(url, message.roomId) };
  }
  if (message?.type === 'pair') {
    if (!localOrigin(url) || url.pathname !== '/console' || !roomNumber.test(message.roomId) ||
        typeof message.token !== 'string' || !/^[\w-]{43}$/.test(message.token))
      return { ok: false, status: 403 };
    await chrome.storage.local.set({ pairing: { origin: url.origin, roomId: message.roomId, token: message.token } });
    generation++;
    heartbeat = undefined;
    otherRoomAt = 0;
    return { ok: true };
  }
  const room = /^\/(?:blanc\/)?([1-9]\d{0,18})\/?$/.exec(url.pathname);
  if (message?.type !== 'room' || url.origin !== 'https://live.bilibili.com' || !room || room[1] !== message.body?.roomId)
    return { ok: false, status: 403 };
  const start = generation;
  const { pairing } = await chrome.storage.local.get('pairing');
  // Only our isolated top-level room script can attest to the canonical player frame.
  const canonical = !url.pathname.startsWith('/blanc/') && roomNumber.test(message.canonicalRoomId)
    ? message.canonicalRoomId : null;
  if (!pairing || ![room[1], canonical].includes(pairing.roomId) || !localOrigin(new URL(pairing.origin))) {
    if (pairing && start === generation) otherRoomAt = Date.now();
    return { ok: true, active: false, lease: null, ack: 0 };
  }
  const record = code => {
    if (start === generation && !message.body.release) heartbeat = { at: Date.now(), code };
  };
  try {
    const response = await fetch(new URL('/api/v1/browser/events', pairing.origin), {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + pairing.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...message.body, roomId: pairing.roomId }),
    });
    if (!response.ok) {
      record(response.status === 403 ? 'expired' : response.status === 409 ? 'retry' : 'rejected');
      return { ok: false, status: response.status };
    }
    const result = await response.json();
    if (result.active) record(message.loading ? 'loading' : !message.body.panelReady ? 'panel'
      : result.coveredBy ? 'standby' : 'connected');
    return result;
  } catch {
    record('network');
    return { ok: false, status: 0 };
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  handle(message, sender).then(reply, () => reply({ ok: false, status: 0 }));
  return true;
});
