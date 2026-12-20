'use strict';

const {createHash} = require('node:crypto');
const path = require('node:path');

const official = new Set(['music.163.com','developer.music.163.com','y.qq.com',
  'play-live.bilibili.com','open-live.bilibili.com']);
const roomNumber = /^[1-9]\d{0,18}$/;

function secureURL(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' && !url.port && !url.username && !url.password ? url : null;
}

function officialLink(value) {
  return official.has(secureURL(value)?.hostname);
}

function trustedFrame(event, contents) {
  return event.sender === contents && !!event.senderFrame && event.senderFrame === contents.mainFrame;
}

function consoleURL(value, origin) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.origin === origin && url.pathname === '/console' && !url.username && !url.password;
}

function trustedConsole(event, contents, origin) {
  return trustedFrame(event, contents) && consoleURL(event.senderFrame.url, origin);
}

function validPair(pair) {
  return typeof pair?.roomId === 'string' && roomNumber.test(pair.roomId) &&
    typeof pair.token === 'string' && /^[\w-]{43}$/.test(pair.token);
}

function permissionFiles({home, env}, origin) {
  const scope = JSON.stringify([origin, path.resolve(env.BILISONGBOX_DATA_DIR), env.BILISONGBOX_PROFILE || 'live']);
  const key = createHash('sha256').update(scope).digest('hex');
  return {
    consentFile:path.join(home, 'netease-linked-' + key),
    pairFile:path.join(home, 'browser-room-' + key + '.bin'),
  };
}

// The bearer stays in the main process. The room's isolated preload only
// receives the short lease issued by BrowserRoom, never the console session.
async function relayRoom(origin, pair, url, message) {
  const page = secureURL(url);
  const room = page?.hostname === 'live.bilibili.com' &&
    /^\/(blanc\/)?([1-9]\d{0,18})\/?$/.exec(page.pathname);
  if (!validPair(pair) || !room || message?.type !== 'room' || message.body?.roomId !== room[2] ||
      (room[2] !== pair.roomId && (room[1] || message.canonicalRoomId !== pair.roomId)))
    return {ok:false, status:403};
  try {
    const res = await fetch(origin + '/api/v1/browser/events', {
      method:'POST', credentials:'omit', redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{Authorization:'Bearer ' + pair.token, 'Content-Type':'application/json'},
      body:JSON.stringify({...message.body, roomId:pair.roomId}),
    });
    return res.ok ? await res.json() : {ok:false, status:res.status};
  } catch { return {ok:false, status:0}; }
}

function trackURL(value) {
  if (typeof value !== 'string' || value.length > 6144) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !/^[a-z0-9-]+\.music\.126\.net$/i.test(url.hostname)) return null;
  url.protocol = 'https:';
  return url.href;
}

// Only session.fetch sends site credentials. No cookie or profile APIs are
// exposed to the service, the local console or the site's own renderer.
function createMusic(fetchWithSession) {
  let consent;
  async function get(route) {
    if (!consent) return null;
    const signal = AbortSignal.any([consent.signal, AbortSignal.timeout(4500)]);
    try {
      const res = await fetchWithSession('https://music.163.com/api/' + route, {
        credentials:'include', cache:'no-store', redirect:'error', signal,
      });
      if (!res.ok) return null;
      const body = await res.json();
      return !signal.aborted && body?.code === 200 ? body : null;
    } catch { return null; }
  }
  return {
    get enabled() { return !!consent; },
    enable() { consent ??= new AbortController(); },
    disable() { consent?.abort(); consent = undefined; },
    async check() {
      const body = await get('nuser/account/get');
      return body && Object.hasOwn(body, 'account') ? !!body.account?.id : null;
    },
    async song(id) {
      if (typeof id !== 'string' || !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
      const query = new URLSearchParams({ids:JSON.stringify([Number(id)]), br:320000});
      const body = await get('song/enhance/player/url?' + query);
      const item = body?.data?.[0];
      if (!item || (item.id !== Number(id) && item.id !== id) || !Number.isInteger(item.code)) return null;
      const time = typeof item.time === 'string' ? Number(item.time) : item.time;
      return {id:Number(id), code:item.code, fee:Number.isInteger(item.fee) ? item.fee : null,
        time:Number.isSafeInteger(time) ? time : null, freeTrialInfo:!!item.freeTrialInfo,
        url:item.code === 200 && !item.freeTrialInfo ? trackURL(item.url) : null};
    },
  };
}

module.exports = {officialLink, secureURL, trustedFrame, consoleURL, trustedConsole, validPair, permissionFiles,
  relayRoom, createMusic};
