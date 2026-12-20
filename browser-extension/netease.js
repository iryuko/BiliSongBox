(() => {
  if (window !== window.top || location.pathname !== '/console') return;
  const panel=document.getElementById('netease-web');
  const link=document.getElementById('netease-web-link');
  const unlink=document.getElementById('netease-web-unlink');
  const check=document.getElementById('netease-check-login');
  const account=document.getElementById('netease-account-state');
  const note=document.getElementById('netease-extension-note');
  if (!panel || !link || !unlink || !check || !account || !note) return;
  let socket,timer,checking=false;
  const send=(type,id)=>chrome.runtime.sendMessage({type:'netease-'+type,id});
  const status=text=>{note.textContent=text;note.hidden=!text;};
  document.documentElement.dataset.neteaseExtension='1';

  function disconnect() {
    account.hidden=true;
    clearTimeout(timer);
    socket?.close();
    socket=null;
  }

  async function connect() {
    if (panel.hidden) return disconnect();
    if (checking || socket) return;
    checking=true;
    try {
      const result=await send('status');
      if (!result?.ok || panel.hidden) return;
      const ws=socket=new WebSocket('ws://'+location.host+'/api/v1/netease/browser');
      ws.onopen=()=>status('');
      ws.onclose=()=>{
        if (socket!==ws) return;
        account.hidden=true;
        socket=null;
        if (!panel.hidden) timer=setTimeout(connect,3000);
      };
      ws.onmessage=async event=>{
        let msg;
        try { msg=JSON.parse(event.data); } catch { return; }
        if (typeof msg?.requestId!=='string' || msg.requestId.length!==36 || typeof msg.id!=='string') return;
        let result;
        try { result=await send('song',msg.id); } catch {}
        if (socket===ws && ws.readyState===WebSocket.OPEN) {
          ws.send(JSON.stringify({requestId:msg.requestId,entry:result?.entry || null}));
          if (!result?.ok) ws.close();
        }
      };
    } catch { status('扩展已更新，请刷新点歌台再试。'); }
    finally { checking=false; }
  }

  const authorize=async event=>{
    if (!event.isTrusted || panel.hidden) return;
    try {
      if (!(await send('link'))?.ok) return status('没有获得网易云网站权限，仍以访客身份请求。请允许扩展访问 music.163.com。');
      await connect();
    } catch { status('请在扩展管理页重新加载 BiliSongBox，再刷新点歌台。'); }
  };
  link.onclick=authorize;
  document.getElementById('connect-all')?.addEventListener('click',event=>{
    const option=document.getElementById('all-music');
    if (!event.isTrusted || event.defaultPrevented || !option?.checked || option.parentElement.hidden ||
        document.getElementById('connect-pane').hidden || !document.getElementById('room-id').value.trim()) return;
    void authorize(event);
  });
  check.onclick=async event=>{
    if (!event.isTrusted || panel.hidden || socket?.readyState!==WebSocket.OPEN) return;
    const current=socket;
    check.disabled=true;
    account.hidden=false;
    account.textContent='正在检查网易云网页登录状态…';
    let result;
    try { result=await send('check'); } catch {}
    check.disabled=false;
    if (socket!==current) return;
    account.textContent=!result?.ok ? '暂时无法核对登录状态，请稍后再试。' :
      result.loggedIn ? '网易云网页已登录。单曲能否完整播放，请以音源测试为准。'
        : '未检测到登录。请在同一浏览器登录网易云网页，再点检查。';
  };
  unlink.onclick=async event=>{
    if (!event.isTrusted) return;
    try {
      if (!(await send('unlink'))?.ok) return status('请从已授权的浏览器断开连接。');
      disconnect();
      status('');
    } catch { status('无法断开，请在扩展管理页移除网易云网站访问权限。'); }
  };
  chrome.storage.onChanged.addListener((changes,area)=>{
    if (area==='local' && changes.musicOrigin) {
      if (changes.musicOrigin.newValue===location.origin) void connect();
      else disconnect();
    }
  });
  new MutationObserver(connect).observe(panel,{attributes:true,attributeFilter:['hidden']});
  void connect();
})();
