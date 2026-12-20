(() => {
  if (window !== window.top || location.pathname !== '/console') return;
  document.documentElement.dataset.songboxReceiver = '1';
  let quickUntil=0;
  const home=document.getElementById('home-connect');
  home?.addEventListener('click',event=>{
    if (event.isTrusted && !event.defaultPrevented && !home.hidden && !home.disabled && home.dataset.listening!=='yes')
      quickUntil=Date.now()+10000;
  },true);
  document.getElementById('connect-all')?.addEventListener('click',event=>{
    if (event.isTrusted && !event.defaultPrevented && !document.getElementById('connect-pane').hidden)
      quickUntil=Date.now()+10000;
  });
  window.addEventListener('message', async (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'songbox:pair') return;
    const { token, roomId, nonce } = event.data;
    if (typeof nonce !== 'string' || !nonce || nonce.length > 128) return;
    let ok = false, opened;
    const quick=event.data.quick===true && Date.now()<quickUntil;
    quickUntil=0;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'pair', token, roomId });
      ok = result?.ok === true;
      if (ok && quick) {
        opened=false;
        opened=!!(await chrome.runtime.sendMessage({type:'room-open',roomId}))?.ok;
      }
    } catch { /* The extension may have been reloaded while this tab was open. */ }
    window.postMessage({ type: 'songbox:paired', nonce, ok, opened }, location.origin);
  });

  // Keep this check available on existing portable consoles. Only a fixed
  // status code crosses into the UI, never a token or another tab's URL.
  const open = document.getElementById('open-room');
  const detail = document.getElementById('browser-detail');
  if (!open || !detail || document.getElementById('songbox-check')) return;
  // Keep this control in the extension so existing portable installations
  // can receive the echo fix without interrupting the running player.
  const paired = document.getElementById('unpair-browser');
  const roomId = () => /^\/([1-9]\d{0,18})\/?$/.exec(open.pathname)?.[1];
  const quiet=document.createElement('input');
  quiet.type='checkbox';
  quiet.id='songbox-quiet';
  quiet.checked=true;
  const label=document.createElement('label');
  label.className='check-field';
  label.append(quiet,'自动静音本房间网页，防止直播回声');
  const status=document.createElement('p');
  status.id='songbox-quiet-state';
  status.className='field-note connection-result';
  status.setAttribute('role','status');
  const controls=document.createElement('div');
  controls.append(label,status);
  controls.hidden=true;
  detail.after(controls);
  const normalTitle=open.textContent;
  let audioRevision=0;
  async function audioState(enabled) {
    const revision=++audioRevision;
    const room=roomId();
    if (!room || !paired || paired.hidden) {
      controls.hidden=true;
      open.textContent=normalTitle;
      return;
    }
    let result;
    try { result=await chrome.runtime.sendMessage({type:'room-audio',roomId:room,enabled}); } catch {}
    if (revision!==audioRevision) return;
    controls.hidden=!result?.ok;
    if (!result?.ok) {open.textContent=normalTitle;return;}
    quiet.checked=result.enabled;
    open.textContent=result.enabled?'打开静音直播间 ↗':normalTitle;
    const message=!result.enabled?'保护已关闭。直播中请手动静音自己直播间的播放器。':
      result.muted===true?'直播间网页已静音，点歌台音量不变。':
      result.muted===false?'静音失败，请手动静音直播间播放器。':'等待直播间确认静音，开播前请核对网页声音。';
    if(status.textContent!==message) status.textContent=message;
    status.className=result.enabled && result.muted!==false?'field-note connection-result':'notice warning connection-result';
  }
  quiet.addEventListener('change',event=>{
    if (event.isTrusted) void audioState(quiet.checked);
  });
  open.addEventListener('click',async event=>{
    const room=roomId();
    if (!event.isTrusted || !room || !paired || paired.hidden || !quiet.checked ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    try {
      const result=await chrome.runtime.sendMessage({type:'room-open',roomId:room});
      if (result?.ok) {void audioState();return;}
    } catch {}
    controls.hidden=false;
    status.textContent='静音打开失败。请重新配对并刷新点歌台，或手动打开直播间并将播放器静音。';
  });
  if (paired) new MutationObserver(()=>void audioState()).observe(paired,{attributes:true,attributeFilter:['hidden']});
  void audioState();
  setInterval(()=>{if (!document.hidden && open.getClientRects().length) void audioState();},2500);
  const hints = {
    pair: '这份扩展没有与当前点歌台和房间配对。请点「配对当前浏览器」。',
    permission: '请在直播间的扩展菜单中允许 BiliSongBox 访问 live.bilibili.com，再刷新直播间。',
    different: '仅收到其他房间的信号。请核对保存的房号，点「打开直播间」。',
    waiting: '尚未收到目标网页的信号。请在当前浏览器打开直播间，允许扩展访问 live.bilibili.com，再按 Ctrl+F5 刷新直播间。',
    expired: '本机拒绝了连接，配对可能已失效。仅保留一份扩展，再点「配对当前浏览器」。',
    network: '直播间扩展已运行，但连不上本机服务。请确认启动窗口还在，用打开点歌台的地址重新配对。',
    rejected: '本机服务未接受直播间请求。请确认点歌台与扩展版本，重新配对。',
    retry: '网页正在重新连接。请只保留一个目标直播间标签页。',
    loading: '已收到直播间信号，页面仍在加载。请检查直播间页面能否正常打开。',
    panel: '网页已连接，尚未找到弹幕列表。请展开直播间右侧聊天区，等候页面加载。',
    standby: '网页已连接，当前由日志或开放平台接收点歌。',
    connected: '网页弹幕已接通。请发送一条新的点歌弹幕验证入队。',
    reload: '扩展暂时没有响应。请重新加载扩展，再刷新点歌台和直播间。',
  };
  const check = document.createElement('button');
  check.id = 'songbox-check';
  check.type = 'button';
  check.textContent = '检查网页连接';
  check.className = 'button small outline';
  open.after(check);
  const note = document.createElement('p');
  note.id = 'songbox-diagnostic';
  note.setAttribute('role', 'status');
  note.hidden = true;
  detail.after(note);
  const version = chrome.runtime.getManifest().version;
  let timer, busy = false;
  async function inspect() {
    if (busy || document.hidden || !check.getClientRects().length) return;
    busy = true;
    const roomId = /^\/([1-9]\d{0,18})\/?$/.exec(open.pathname)?.[1];
    let code;
    try {
      if (roomId) code = (await chrome.runtime.sendMessage({type:'diagnose', roomId}))?.code;
    } catch { /* The extension was reloaded in another tab. */ }
    finally { busy = false; }
    const message = roomId ? hints[code] || hints.reload : '请先填写并保存直播间房号。';
    const text = '扩展 ' + version + ' · ' + message;
    if (note.textContent !== text) note.textContent = text;
    note.className = ['connected','standby'].includes(code) ? 'field-note connection-result' : 'notice warning connection-result';
    note.hidden = false;
  }
  check.addEventListener('click', () => {
    void inspect();
    timer ??= setInterval(inspect, 2000);
  });
})();
