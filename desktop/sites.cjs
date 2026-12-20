'use strict';

const {BrowserWindow, clipboard, safeStorage, session} = require('electron');
const fs = require('node:fs');
const {pathToFileURL} = require('node:url');
const path = require('node:path');
const {trustedConsole, trustedFrame, secureURL, validPair, createMusic, relayRoom, permissionFiles} = require('./bridge.cjs');

const qqURL = 'https://y.qq.com/n/ryqq_v2/qqmusic_skills';
function siteSession(name) {
  const site = session.fromPartition('persist:songbox-' + name);
  const allowCopy = (wc, permission, _, details) => name==='qqmusic' && permission==='clipboard-sanitized-write' &&
    !!wc && details?.isMainFrame===true && details.requestingUrl?.split(/[?#]/)[0]===qqURL &&
    wc.getURL().split(/[?#]/)[0]===qqURL;
  site.setPermissionCheckHandler(allowCopy);
  site.setPermissionRequestHandler((wc, permission, callback, details) => callback(allowCopy(wc, permission, null, details)));
  site.on('will-download', event => event.preventDefault());
  site.webRequest.onBeforeRequest(({url}, callback) => {
    const target = new URL(url);
    callback({cancel:!['https:', 'wss:', 'data:', 'blob:', 'about:'].includes(target.protocol) ||
      ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)});
  });
  return site;
}

function connectSites({config, origin, checks, wc, icon, preferences, secureWindow, show}) {
  const musicSite = siteSession('netease');
  const roomSite = siteSession('bilibili');
  const qqSite = siteSession('qqmusic');
  checks?.offlineSites(musicSite, roomSite, qqSite);
  for (const filePath of [path.join(__dirname, 'room-preload.cjs'),
    path.join(config.root, 'browser-extension', 'room.js')]) {
    roomSite.registerPreloadScript({type:'frame', filePath, matches:['https://live.bilibili.com/*']});
  }
  const sites = {login:null, room:null, qq:null};
  sites.qqSong = async id => {
    const {lookupQQ}=await import(pathToFileURL(path.join(config.root,'src/music/qq-play.js')).href);
    return lookupQQ(id,(url,init)=>qqSite.fetch(url,init),AbortSignal.timeout(4000),true);
  };
  function note(type, text) {
    if (!wc.isDestroyed()) wc.send('desktop:' + type + '-note', text);
  }
  function remoteWindow(key, partition, title, hosts, background=false) {
    const win = sites[key] = new BrowserWindow({
      width:1240, height:830, show:false, title, icon, autoHideMenuBar:true,
      webPreferences:preferences(partition),
    });
    win.webContents.setAudioMuted(true);
    win.on('page-title-updated', event => event.preventDefault());
    secureWindow(win, url => hosts.includes(secureURL(url)?.hostname));
    win.on('closed', () => { if (sites[key] === win) sites[key] = null; });
    if (!checks && !background) show(win);
    return win;
  }

  wc.ipc.handle('desktop:qq', (event, action) => {
    if (!trustedConsole(event, wc, origin)) return false;
    if (action==='paste') {
      // Only an explicit click in the console asks for a key. Never pass
      // unrelated clipboard contents to the renderer or the network.
      const key = (checks ? checks.readClipboard() : clipboard.readText()).trim();
      return /^qmk-[a-z0-9._~+/=-]{1,2044}$/i.test(key) ? key : '';
    }
    if (action!=='open') return false;
    if (sites.qq) {
      show(sites.qq);
      return true;
    }
    const win = remoteWindow('qq', qqSite, 'QQ 音乐 · 复制第 2 步的 API Key 后关闭此窗口',
      ['y.qq.com','xui.ptlogin2.qq.com','graph.qq.com','open.weixin.qq.com']);
    win.once('closed', () => { if (!wc.isDestroyed()) wc.send('desktop:qq-closed'); });
    void win.loadURL(qqURL).catch(() => {
      if (!win.isDestroyed()) note('qq', '无法打开 QQ 音乐，请点「用浏览器打开」重试。');
    });
    return true;
  });

  // The marker grants permission to use this site's own Chromium partition.
  // It does not contain cookies, profile details or authentication tokens.
  const {consentFile, pairFile} = permissionFiles(config, origin);
  const music = createMusic((url, init) => musicSite.fetch(url, init));
  if (fs.existsSync(consentFile)) music.enable();
  function openLogin() {
    if (sites.login) return show(sites.login);
    const login = remoteWindow('login', musicSite, '网易云音乐 · music.163.com',
      ['music.163.com', 'reg.163.com']);
    login.once('closed',()=>{if (!wc.isDestroyed() && music.enabled) wc.send('desktop:login-closed');});
    void login.loadURL('https://music.163.com/').catch(() => {
      if (!login.isDestroyed()) note('music', '无法打开网易云音乐，请检查网络并重新打开登录窗口。');
    });
  }
  wc.ipc.handle('desktop:music', (event, action, id) => {
    if (!trustedConsole(event, wc, origin)) return false;
    switch (action) {
      case 'open': openLogin(); return true;
      case 'enabled': return music.enabled;
      case 'link':
        try { fs.writeFileSync(consentFile, '1\n', {mode:0o600}); } catch { return false; }
        music.enable();
        openLogin();
        return true;
      case 'unlink':
        if (!music.enabled) return false;
        music.disable();
        sites.login?.destroy();
        fs.rmSync(consentFile, {force:true});
        return true;
      case 'check': return music.check();
      case 'song': return music.song(id);
      default: return false;
    }
  });

  // Keep the room bearer in memory. Save only an OS-encrypted copy so a
  // trusted click can reopen the same room after a desktop restart.
  let pair;
  function forget() {
    pair = undefined;
    sites.room?.destroy();
    fs.rmSync(pairFile, {force:true});
  }
  async function remember(value) {
    if (checks) return;
    try {
      const data = await safeStorage.encryptStringAsync(JSON.stringify(value));
      if (pair === value) fs.writeFileSync(pairFile, data, {mode:0o600});
    } catch {
      if (pair === value) note('room', '本次已连接，重启后需要重新配对。');
    }
  }
  async function restore(roomId) {
    if (checks || !fs.existsSync(pairFile)) return;
    try {
      const data = await safeStorage.decryptStringAsync(fs.readFileSync(pairFile));
      const saved = JSON.parse(data.result);
      if (!pair && validPair(saved) && saved.roomId === roomId) pair = saved;
    } catch { /* A removed key or a migrated pairing requires a fresh click to pair. */ }
  }
  function openRoom(background) {
    if (sites.room) return show(sites.room);
    const room = remoteWindow('room', roomSite, 'B 站直播间 · 已静音 · 关闭窗口后继续接收',
      ['live.bilibili.com', 'passport.bilibili.com'], background);
    room.on('close', event => { event.preventDefault(); room.hide(); });
    const page = room.webContents;
    page.ipc.handle('desktop:events', async (event, message) => {
      if (sites.room !== room || !trustedFrame(event, page)) return {ok:false, status:403};
      const result = await relayRoom(origin, pair, event.senderFrame.url, message);
      if (sites.room === room && result.status === 403)
        note('room', '当前房间或配对已改变。请核对房号后重新连接。');
      return result;
    });
    page.on('render-process-gone', () => {
      room.destroy();
      note('room', '直播间网页已停止，请重新打开直播间。');
    });
    note('room', '内置直播间已静音，关闭直播间窗口后仍会接收弹幕。');
    void room.loadURL('https://live.bilibili.com/' + pair.roomId).catch(() => {
      if (!room.isDestroyed()) note('room', '直播间未能加载，请检查网络后重新连接。');
    });
  }
  wc.ipc.handle('desktop:room', async (event, action, value) => {
    if (!trustedConsole(event, wc, origin)) return false;
    if (action === 'forget') { forget(); return true; }
    if (['pair','pair-background'].includes(action) && validPair(value)) {
      forget();
      pair = {roomId:value.roomId, token:value.token};
      void remember(pair);
    } else if (action === 'open') {
      if (!pair) await restore(value);
      if (!pair || pair.roomId !== value) return false;
    } else return false;
    openRoom(action==='pair-background');
    return true;
  });
  return sites;
}

module.exports = {connectSites};
