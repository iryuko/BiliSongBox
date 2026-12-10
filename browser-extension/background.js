const protectedStorage = chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
const localOrigin = (url) =>
  url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.username && !url.password;
const roomNumber = /^[1-9]\d{0,18}$/;

async function handle(message, sender) {
  await protectedStorage;
  if (!sender.tab || sender.frameId !== 0 || sender.id !== chrome.runtime.id) return { ok: false, status: 403 };
  const url = new URL(sender.url);
  if (message?.type === 'pair') {
    if (!localOrigin(url) || url.pathname !== '/console' || !roomNumber.test(message.roomId) ||
        typeof message.token !== 'string' || !/^[\w-]{43}$/.test(message.token))
      return { ok: false, status: 403 };
    await chrome.storage.local.set({ pairing: { origin: url.origin, roomId: message.roomId, token: message.token } });
    return { ok: true };
  }
  const room = /^\/(?:blanc\/)?([1-9]\d{0,18})\/?$/.exec(url.pathname);
  if (message?.type !== 'room' || url.origin !== 'https://live.bilibili.com' || !room || room[1] !== message.body?.roomId)
    return { ok: false, status: 403 };
  const { pairing } = await chrome.storage.local.get('pairing');
  // Only our isolated top-level room script can attest to the canonical player frame.
  const canonical = !url.pathname.startsWith('/blanc/') && roomNumber.test(message.canonicalRoomId)
    ? message.canonicalRoomId : null;
  if (!pairing || ![room[1], canonical].includes(pairing.roomId) || !localOrigin(new URL(pairing.origin)))
    return { ok: true, active: false, lease: null, ack: 0 };
  const response = await fetch(new URL('/api/v1/browser/events', pairing.origin), {
    method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + pairing.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...message.body, roomId: pairing.roomId }),
  });
  return response.ok ? response.json() : { ok: false, status: response.status };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  handle(message, sender).then(reply, () => reply({ ok: false, status: 0 }));
  return true;
});
