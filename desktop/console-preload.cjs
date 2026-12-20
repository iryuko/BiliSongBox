'use strict';

const {ipcRenderer} = require('electron');

// Runs in the console's isolated world. There is intentionally no JS API on
// window: neither page code nor an embedded site can issue arbitrary IPC.
if (process.isMainFrame && location.protocol === 'http:' && location.hostname === '127.0.0.1' &&
    location.pathname === '/console') {
  function mark() {
    if (!document.documentElement) return false;
    Object.assign(document.documentElement.dataset, {
      songboxDesktop:'1', songboxReceiver:'1', neteaseExtension:'1',
    });
    return true;
  }
  if (!mark()) {
    const observer = new MutationObserver(() => { if (mark()) observer.disconnect(); });
    observer.observe(document, {childList:true});
  }
  window.addEventListener('DOMContentLoaded', () => {
    wireMusic();
    wireQQ();
    wireRoom();
  }, {once:true});
}

const id = name => document.getElementById(name);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
function write(node, text) {
  node.textContent = text;
  node.hidden = !text;
}

function wireMusic() {
  const panel = id('netease-web');
  const check = id('netease-check-login');
  const account = id('netease-account-state');
  const notice = text => write(id('netease-extension-note'), text);
  const send = (action, song) => ipcRenderer.invoke('desktop:music', action, song);
  ipcRenderer.on('desktop:music-note', (_, text) => notice(text));
  let socket, checking = false, retry;

  function disconnect() {
    clearTimeout(retry);
    socket?.close();
    socket = null;
    write(account, '');
  }
  async function connect() {
    if (panel.hidden) return disconnect();
    if (checking || socket) return;
    checking = true;
    try {
      if (!await send('enabled') || panel.hidden) return;
      const ws = socket = new WebSocket('ws://' + location.host + '/api/v1/netease/browser');
      ws.onopen = () => notice('');
      ws.onclose = () => {
        if (socket !== ws) return;
        disconnect();
        if (!panel.hidden) retry = setTimeout(connect, 3000);
      };
      ws.onmessage = async event => {
        let job;
        try { job = JSON.parse(event.data); } catch { return; }
        if (!uuid(job?.requestId) || typeof job.id !== 'string') return;
        const entry = await send('song', job.id).catch(() => null);
        if (socket === ws && ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({requestId:job.requestId, entry}));
      };
    } catch { notice('无法连接内置网易云窗口，请重新打开点歌台。'); }
    finally { checking = false; }
  }
  function onClick(element, run) {
    element.addEventListener('click', event => {
      event.preventDefault();
      if (!event.isTrusted || panel.hidden) return;
      void run().catch(() => notice('无法操作内置网易云窗口，请稍后重试。'));
    });
  }
  onClick(panel.querySelector('a[href="https://music.163.com/"]'), () => send('open'));
  async function authorize() {
    if (await send('link')) await connect();
    else notice('无法保存连接，请检查应用数据目录的写入权限。');
  }
  onClick(id('netease-web-link'),authorize);
  id('connect-all').addEventListener('click',event=>{
    const choice=id('all-music');
    if (!event.isTrusted || event.defaultPrevented || panel.hidden || id('connect-pane').hidden ||
        !id('room-id').value.trim()) return;
    if (socket?.readyState===WebSocket.OPEN) return void checkAccount();
    if (choice.parentElement.hidden || !choice.checked) return;
    void authorize().catch(()=>notice('请在第 2 步单独连接网易云。'));
  });
  onClick(id('netease-web-unlink'), async () => {
    if (!await send('unlink')) return notice('如使用浏览器扩展，请在原浏览器中断开连接。');
    disconnect();
    notice('');
  });
  async function checkAccount() {
    if (check.disabled) return;
    const current = socket;
    if (current?.readyState !== WebSocket.OPEN) return notice('请在已连接的浏览器中检查登录。');
    check.disabled = true;
    write(account, '正在检查网易云网页登录状态…');
    const loggedIn = await send('check').catch(() => null);
    check.disabled = false;
    if (current !== socket) return;
    write(account, loggedIn === true ? '网易云网页已登录。单曲能否完整播放，请以音源测试为准。'
      : loggedIn === false ? '未检测到登录。请在内置网易云窗口登录，再点检查。'
        : '暂时无法核对登录状态，请稍后再试。');
  }
  onClick(check,checkAccount);
  ipcRenderer.on('desktop:login-closed',()=>{
    if (socket?.readyState===WebSocket.OPEN && !panel.hidden) void checkAccount();
  });
  new MutationObserver(connect).observe(panel, {attributes:true, attributeFilter:['hidden']});
  void connect();
}

function wireQQ() {
  const field = id('qq-key');
  const paste = id('qq-paste');
  const save = id('save-qqmusic');
  const notice = text => write(id('qq-verify-status'), text);
  paste.hidden = id('qq-external').hidden = false;
  id('qq-link').addEventListener('click', async event => {
    event.preventDefault();
    if (!event.isTrusted || !field.checkVisibility()) return;
    notice('');
    if (!await ipcRenderer.invoke('desktop:qq', 'open').catch(() => false))
      notice('无法打开 QQ 音乐，请点「用浏览器打开」重试。');
  });
  ipcRenderer.on('desktop:qq-note', (_, text) => notice(text));
  ipcRenderer.on('desktop:qq-closed', () => {
    if (field.checkVisibility() && !save.disabled) field.focus();
  });
  paste.addEventListener('click', async event => {
    if (!event.isTrusted || save.disabled || !field.checkVisibility()) return;
    const key = await ipcRenderer.invoke('desktop:qq', 'paste').catch(() => '');
    if (save.disabled || !field.checkVisibility()) return;
    if (!key) {
      field.focus();
      return notice('请复制腾讯页面第 2 步的 API Key，或手动粘贴后点「验证并保存」。');
    }
    field.value = key;
    field.form.requestSubmit(save);
  });
}

function wireRoom() {
  const open = id('open-room');
  const pair = id('pair-browser');
  const unpair = id('unpair-browser');
  const note = document.createElement('p');
  note.id = 'desktop-room-note';
  note.hidden = true;
  note.className = 'field-note connection-result';
  note.setAttribute('role', 'status');
  id('browser-detail').after(note);
  const send = (action, payload) => ipcRenderer.invoke('desktop:room', action, payload);
  ipcRenderer.on('desktop:room-note', (_, text) => write(note, text));

  let pairingUntil = 0, background = false;
  for (const button of [pair,id('connect-all'),id('home-connect')]) button.addEventListener('click', event => {
    if (!event.isTrusted) return event.stopImmediatePropagation();
    if (button===id('home-connect') && (button.hidden || button.disabled || button.dataset.listening==='yes')) return;
    if (button===id('connect-all') && id('connect-pane').hidden) return;
    if (button!==pair && !id('room-id').value.trim()) return;
    background = button!==pair;
    pairingUntil = Date.now() + 15000;
    write(note, '');
  }, {capture:true});
  window.addEventListener('message', async event => {
    if (event.origin !== location.origin || event.source !== window ||
        event.data?.type !== 'songbox:pair' || Date.now() > pairingUntil) return;
    const {roomId, token, nonce} = event.data;
    if (!uuid(nonce)) return;
    pairingUntil = 0;
    const ok = await send(background?'pair-background':'pair', {roomId, token}).catch(() => false);
    window.postMessage({type:'songbox:paired', nonce, ok}, location.origin);
  });
  open.addEventListener('click', async event => {
    event.preventDefault();
    if (!event.isTrusted) return;
    const roomId = /^\/([1-9]\d{0,18})\/?$/.exec(open.pathname)?.[1];
    const field = id('room-id');
    if (!field.value.trim()) {
      field.focus();
      return write(note, '请先填写直播间网址或房号。');
    }
    if (field.dataset.edited || !roomId || !await send('open', roomId).catch(() => false)) {
      write(note, '要在桌面端接收这个房间的弹幕，请先点「' + pair.textContent + '」。');
      pair.focus();
    }
  });
  let paired = !unpair.hidden;
  new MutationObserver(() => {
    if (paired && unpair.hidden) {
      write(note, '');
      void send('forget').catch(() => write(note, '本机连接未关闭，请重新启动点歌台。'));
    }
    paired = !unpair.hidden;
  }).observe(unpair, {attributes:true, attributeFilter:['hidden']});
}
