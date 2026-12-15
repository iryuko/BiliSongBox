importScripts('room-audio.js');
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

const musicAccess = {origins:['https://music.163.com/*']};

async function netease(message,origin) {
  if (message.type === 'netease-link') {
    // Request optional site access only from a trusted click, without first
    // awaiting storage (which may lose the browser's user activation).
    if (!await chrome.permissions.request(musicAccess)) return {ok:false};
    await protectedStorage;
    await chrome.storage.local.set({musicOrigin:origin});
    return {ok:true};
  }
  await protectedStorage;
  const {musicOrigin}=await chrome.storage.local.get('musicOrigin');
  if (musicOrigin!==origin) return {ok:false};
  if (message.type==='netease-unlink') {
    await chrome.storage.local.remove('musicOrigin');
    await chrome.permissions.remove(musicAccess).catch(()=>{});
    return {ok:true};
  }
  if (!await chrome.permissions.contains(musicAccess)) return {ok:false};
  if (message.type==='netease-status') return {ok:true};
  const requestOptions={credentials:'include',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(4500)};
  if (message.type==='netease-check') {
    const res=await fetch('https://music.163.com/api/nuser/account/get',requestOptions);
    if (!res.ok) return {ok:false};
    const reply=await res.json();
    if (reply?.code!==200 || !Object.hasOwn(reply,'account')) return {ok:false};
    // Deliberately keep the account response out of extension storage, the page
    // and the local service. The operator only needs a yes or no answer.
    return {ok:true,loggedIn:!!reply.account?.id};
  }
  if (message.type!=='netease-song' || typeof message.id!=='string' || !/^[1-9]\d{0,15}$/.test(message.id) ||
      !Number.isSafeInteger(Number(message.id))) return {ok:false};

  // Keep playback on a fixed endpoint. Never read or
  // forward cookies, request headers, account data or arbitrary response fields.
  const url=new URL('https://music.163.com/api/song/enhance/player/url');
  url.search=new URLSearchParams({ids:JSON.stringify([Number(message.id)]),br:320000});
  const res=await fetch(url,requestOptions);
  if (!res.ok) return {ok:false};
  const body=await res.json();
  const item=body?.data?.[0];
  if (body?.code!==200 || !item || (await chrome.storage.local.get('musicOrigin')).musicOrigin!==origin) return {ok:false};
  const {id,code,fee,time,freeTrialInfo}=item;
  return {ok:true,entry:{id,code,fee,time,freeTrialInfo:!!freeTrialInfo,url:freeTrialInfo?null:item.url}};
}

async function handle(message, sender) {
  if (!sender.tab || sender.frameId !== 0 || sender.id !== chrome.runtime.id) return { ok: false, status: 403 };
  const url = new URL(sender.url);
  if (localOrigin(url) && url.pathname==='/console' && message?.type?.startsWith('netease-'))
    return netease(message,url.origin);
  await protectedStorage;
  if (message?.type === 'room-audio' || message?.type === 'room-open') {
    if (!localOrigin(url) || url.pathname !== '/console' || !roomNumber.test(message.roomId))
      return { ok: false, status: 403 };
    return roomAudio.command(message,url.origin);
  }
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
    if (result.ok && !message.body.release && start===generation)
      await roomAudio.protect(sender,room[1],pairing).catch(()=>{});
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
