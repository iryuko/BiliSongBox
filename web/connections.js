import {element,providerLabel} from './view.js';
import {badge,diagnostics,renderSource,sourceNames} from './source-panel.js';

const id = name => document.getElementById(name);
const field = (name,value) => {
  const input=id(name);
  if (input.matches(':focus') || input.dataset.edited) return;
  if (input.type==='checkbox') input.checked=Boolean(value);
  else if (input.value!==String(value??'')) input.value=value??'';
};
function cleanForm(form) {
  for (const input of form.elements) {
    if (input.type==='password'||input.id==='netease-private-key') input.value='';
    delete input.dataset.edited;
  }
}
const catalogLabel={'qq-api':'腾讯音乐官方目录','netease-cli':'网易云官方目录','netease-web':'网易云网页','web-index':'公开歌曲页索引',local:'已登记曲目'};
function writeResult(node,text) {if(node.textContent!==text) node.textContent=text;}
function installReply(pair) {
  const nonce=crypto.randomUUID();
  return new Promise((resolve,reject)=>{
    const done=() => {window.removeEventListener('message',reply);clearTimeout(timer);};
    function reply(e) {
      if(e.source!==window||e.origin!==location.origin||e.data?.type!=='songbox:paired'||e.data?.nonce!==nonce) return;
      done();
      if(e.data.ok===true) resolve(); else reject(new Error('扩展未能保存配对。刷新此页并重试。'));
    }
    const timer=setTimeout(()=>{done();reject(new Error('本机服务未收到扩展的配对回执。确认扩展已启用，然后刷新本页。'));},4500);
    window.addEventListener('message',reply);
    window.postMessage({type:'songbox:pair',nonce,token:pair.token,roomId:pair.roomId},location.origin);
  });
}

export class ConnectionPanel {
  constructor(api,action,stateOf) {
    this.api=api;
    this.stateOf=stateOf;
    this.lastSource='';
    const onForm=(formId,task,done) => {
      const form=id(formId);
      form.addEventListener('input',e=>{e.target.dataset.edited='1';});
      form.addEventListener('submit',e=>{
        e.preventDefault();
        action(e.submitter,async()=>{const res=await task(); cleanForm(form); return res;},done);
      });
    };
    const room=()=>id('room-id').value.trim();
    onForm('room-form',()=>api('/settings',{roomId:room()}),'已保存直播间');
    onForm('log-form',async()=>{
      const reply=await api('/settings',{roomId:room(),logPath:id('log-path').value.trim()});
      cleanForm(id('room-form')); return reply;
    },res=>res.settings.logPath?'已保存日志，开始监听新弹幕':'已停止监听该文件');
    onForm('official-form',async()=>{
      const data={roomId:room()};
      for (const [key,entry] of [['identityCode','identity-code'],['appId','app-id'],['accessKeyId','access-id'],['accessKeySecret','access-secret']])
        if (id(entry).value.trim()) data[key]=id(entry).value.trim();
      const res=await api('/connections/bilibili',data,14000);
      cleanForm(id('room-form')); return res;
    },res=>res.source.channels.openlive.detail || '已保存开放平台设置');
    onForm('default-form',()=>api('/settings',{defaultProvider:id('default-provider').value}),'已保存查歌顺序');
    const loginError=id('netease-login-error');
    const authLink=id('netease-authorize-link');
    const qr=id('netease-qr');
    const qrImage=id('netease-qr-image');
    let challengeGeneration=0;
    let savingCredentials=false;
    function showCredentialError(message) {
      id('netease-key-details').open=true;
      loginError.textContent=message;
      loginError.hidden=false;
    }
    function checkSavedCredentials() {
      if (!savingCredentials && !id('netease-private-key').value.trim() &&
          id('netease-app-id').value.trim() === (stateOf().music.providers.find(p=>p.id==='netease')?.credentialAppId || '')) return;
      const message=savingCredentials?'正在保存网易云凭据，请等保存完成。':'请先点「保存网易云凭据」，等提示已保存后再授权和查歌。';
      showCredentialError(message);
      throw new Error(message);
    }
    function clearChallenge() {
      challengeGeneration++;
      authLink.hidden=true;
      authLink.removeAttribute('href');
      qr.hidden=true;
      qrImage.removeAttribute('src');
    }
    onForm('netease-key-form',async()=>{
      savingCredentials=true;
      loginError.hidden=true;
      clearChallenge();
      const save=id('save-netease-key');
      save.textContent='正在保存网易云凭据…';
      try {
        const result=await api('/connections/netease/credentials',{
          appId:id('netease-app-id').value.trim(),privateKey:id('netease-private-key').value.trim(),
        },19000);
        loginError.hidden=true;
        return result;
      } catch(err) {
        const message=err.name==='TimeoutError'?'保存网易云凭据超时。请刷新页面确认是否已保存。':err.message;
        showCredentialError(message);
        throw new Error(message);
      } finally {
        save.textContent='保存网易云凭据';
        savingCredentials=false;
      }
    },result=>result.detail);
    for (const key of ['netease','qqmusic']) {
      onForm(key+'-form',async()=>{
        const body={useAsDefault:true};
        if(!stateOf()?.music.builtin) body.dispatchEnabled=id(key+'-dispatch').checked;
        if (key==='netease') body.useCatalog=id('netease-catalog').checked;
        if (key==='qqmusic'&&id('qq-key').value.trim()) body.apiKey=id('qq-key').value.trim();
        const result=await api('/connections/'+key,body,14000);
        id('test-provider').value=key;
        return result;
      },'已保存，观众点歌默认使用'+providerLabel[key]);
    }
    for (const mode of ['web','cli']) {
      const web=mode==='web';
      id('netease-mode-'+mode).onclick=e=>action(e.currentTarget,async()=>{
        await api('/connections/netease',{useWeb:web,useAsDefault:true},14000);
        clearChallenge();
        id('test-provider').value='netease';
      },web?'已切换到网易云网页版，可直接测试查歌':'已切回原有目录设置');
    }
    onForm('test-music-form',async()=>{
      const key=id('test-provider').value;
      if (key==='netease' && !stateOf().connections.netease.useWeb) checkSavedCredentials();
      const result=await api('/connections/'+key+'/test',{query:id('test-query').value.trim()},16000);
      if (key==='netease' && result.catalog?.authorized===true) clearChallenge();
      return result;
    },res=>res.catalog.detail);
    id('netease-login').addEventListener('click', e=>action(e.currentTarget,async()=>{
      checkSavedCredentials();
      clearChallenge();
      const generation=challengeGeneration;
      loginError.hidden=true;
      let res;
      try {
        res=await api('/connections/netease/login',{},18500);
      } catch (err) {
        if (generation===challengeGeneration && err.status===422) showCredentialError(err.message);
        throw err;
      }
      if (generation!==challengeGeneration) return {detail:'授权设置已改变，请重新获取二维码'};
      if(res.status==='authorization_required'&&res.url) {
        const url=new URL(res.url);
        if (url.protocol!=='https:' || url.username || url.password) throw new Error('授权入口无效');
        authLink.href=url.href; authLink.hidden=false;
        if (typeof res.qrDataUrl==='string' && res.qrDataUrl.startsWith('data:image/png;base64,')) {
          qrImage.src=res.qrDataUrl;
          qr.hidden=false;
        }
      }
      return res;
    },res=>res.detail || '请按网易云授权提示操作'));
    id('pick-log').onclick=e=>action(e.currentTarget,async()=>{
      const res=await api('/source/log-file',{},125000);
      if (res.path) {id('log-path').value=res.path; id('log-path').dataset.edited='1';}
      return res;
    },res=>res.path?'已选文件，点击保存日志设置开始监听':'');
    id('copy-extension-path').onclick=e=>action(e.currentTarget,async()=>{
      const path=stateOf().extensionDirectory;
      try {await navigator.clipboard.writeText(path); return '已复制扩展文件夹路径';}
      catch {id('folder-path').hidden=false;id('folder-path').textContent=path;return '可以复制下方显示的文件夹路径';}
    },msg=>msg);
    id('pair-browser').onclick=e=>action(e.currentTarget,async()=>{
      if(!room()) {id('room-id').focus();throw new Error('请先填入你在浏览器打开的直播间网址或房号');}
      await api('/settings',{roomId:room()});
      cleanForm(id('room-form'));
      if(document.documentElement.dataset.songboxReceiver!=='1') {
        id('extension-install').open=true;
        throw new Error('当前浏览器尚未加载弹幕扩展。按首次安装步骤操作，然后刷新本页。');
      }
      await installReply(await api('/browser/pair',{}));
    },'浏览器已配对。打开该房间，保持右侧弹幕列表可见。');
    id('unpair-browser').onclick=e=>action(e.currentTarget,()=>api('/browser/unpair',{}),'已解除浏览器配对');
    this.diagnose=(button,name,mode)=>action(button,()=>api('/source/'+name,{mode},14000),
      name==='probes'?'可发送显示的短语检查接收，点歌照常进入队列':'已重新连接该来源');
  }

  render(s) {
    const cfg=s.connections;
    const channels={browser:s.browser,...s.source.channels};
    field('room-id',s.settings.roomId);
    field('log-path',s.settings.logPath);
    field('app-id',cfg.openlive.appId);
    field('default-provider',s.settings.defaultProvider);
    for (const [name,has] of [['identity-code',cfg.openlive.hasIdentityCode],['access-id',cfg.openlive.hasAccessKeyId],
          ['access-secret',cfg.openlive.hasAccessKeySecret],['qq-key',cfg.qqmusic.hasApiKey]]) {
      id(name).placeholder=has?'已配置，留空保留原值':'尚未填写';
    }
    const direct=channels.openlive;
    const connectedNow=direct?.status==='connected' && direct.authenticatedAt;
    const note=connectedNow ? (direct.lastEventAt>=direct.authenticatedAt
      ? '官方直连已收到本房间弹幕，可关闭直播间网页。请保留播放音乐的点歌台。'
      : '官方直连已连接。展开下方直连设置，点「测试接收」确认弹幕。')
      : direct?.status==='reconnecting' || direct?.status==='degraded'
        ? '官方直连正在重连或接收异常。使用网页备用时请确认直播间已静音。'
        : s.source?.coverage?.mode==='logtail' ? '正在通过日志接收弹幕。请保持弹幕记录工具运行。'
        : '已有开放平台项目可用官方直连。使用网页收弹幕时，请仅静音直播间，保留点歌台声音。';
    writeResult(id('room-input-note'),note);
    badge(id('browser-status'),s.browser);
    badge(id('log-status'),channels.logtail);
    badge(id('official-status'),channels.openlive);
    writeResult(id('browser-detail'),s.browser.detail || '等待浏览器配对');
    id('unpair-browser').hidden=!s.browser.paired;
    const href=id('open-room');
    if(s.settings.roomId) {href.href='https://live.bilibili.com/'+encodeURIComponent(s.settings.roomId);href.removeAttribute('aria-disabled');}
    else {href.removeAttribute('href');href.setAttribute('aria-disabled','true');}
    const active=Object.entries(channels).filter(([,c])=>['connected','listening','receiving'].includes(c?.status)).map(([key])=>sourceNames[key]);
    writeResult(id('live-summary'),active.length?['房间 '+s.settings.roomId,...active].join(' · '):s.settings.roomId?'房间 '+s.settings.roomId+' · 等待弹幕接入':'等待接入弹幕');
    writeResult(id('music-summary'),s.settings.defaultProvider === 'local' ? '平台优先，本地补充' : '优先查找'+providerLabel[s.settings.defaultProvider]);
    const snapshot=JSON.stringify(channels);
    if (this.lastSource!==snapshot) {
      renderSource(id('source-brief'),channels);
      diagnostics(id('log-diagnostics'),channels.logtail,'logtail',this.diagnose);
      diagnostics(id('official-diagnostics'),channels.openlive,'openlive',this.diagnose);
      this.lastSource=snapshot;
    }
    const builtin=s.music.builtin;
    id('test-song').textContent=builtin?'测试查歌与音源':'测试查歌与客户端';
    id('test-output').hidden=!!builtin;
    id('builtin-hint').hidden=!builtin;
    writeResult(id('overlay-sound'),builtin?'歌单不出声，音乐输出请在点歌台设置。':'音乐请采集音乐客户端。');
    writeResult(id('broadcast-guide'),cfg.platform==='win32'
      ? 'Windows · 使用专用源时，请让直播软件单独控制该源的声音。若无信号，关闭专用源，检查 Windows 音量合成器中 Edge 或 Chrome 的输出设备，再用直播软件采集同一设备。'
      : 'Mac · 若专用源没有声音，请关闭专用源，检查直播软件的「录屏与系统录音」权限并重新打开直播软件。');
    if(!builtin){
      writeResult(id('netease-play-note'),'请在网易云客户端登录自己的账号。');
      writeResult(id('qq-play-note'),'请在 QQ 音乐客户端登录自己的账号。');
    }
    const web=!!cfg.netease.useWeb;
    const extension=!!document.documentElement.dataset.neteaseExtension;
    const connected=!!s.music.neteaseBrowser;
    id('netease-modes').hidden=!builtin;
    id('netease-mode-web').hidden=web;
    id('netease-mode-cli').hidden=!web;
    id('netease-cli').hidden=web;
    if (id('netease-web').hidden===web) id('netease-web').hidden=!web;
    id('netease-web-link').hidden=connected || !extension;
    id('netease-web-unlink').hidden=!connected || !extension;
    id('netease-check-login').hidden=!connected || !extension;
    writeResult(id('netease-web-status'),connected?'扩展已连接。可以检查网页登录，再测试单曲。':
      extension?'访客模式 · 尚未使用浏览器登录状态。':'访客模式 · 如需连接账号，请在 Chrome 或 Edge 加载本版 browser-extension 文件夹，再刷新点歌台。');
    field('netease-catalog',cfg.netease.useCatalog);
    for(const key of ['netease','qqmusic']){
      const card=document.querySelector('[data-music="'+key+'"]');
      const p=s.music.providers.find(p=>p.id===key);
      card.hidden=!p;
      if(!p) continue;
      const settings=cfg[key];
      field(key+'-dispatch',settings.dispatchEnabled || (settings.canDispatch && !settings.dispatchConfigured));
      id(key+'-dispatch').disabled=!!builtin || !settings.canDispatch;
      id(key+'-dispatch').closest('label').hidden=!!builtin;
      const b=id(key+'-badge');
      b.className='tag '+(s.settings.defaultProvider===key?'good':'');
      b.textContent=s.settings.defaultProvider===key?'当前默认音源':'可选择';
      if(key==='netease'){
        field('netease-app-id',p.credentialAppId || '');
        writeResult(id('netease-key-state'),p.credentialsPending?'已保存新凭据，完成网易云目录授权后请测试查歌。'
          :p.profileCredentialsConfigured?'本机凭据已通过目录验证。':'');
      }
      const catalog=key==='netease' && !web && cfg.netease.useCatalog && p.cliDetected===false ? '未检测到官方目录工具'
        : p.catalogSource==='local'&&key==='qqmusic' ? '尚未配置查询 Key'
        : p.test?.catalog?.authorized===true ? '目录授权已通过'
        : p.test?.catalog?.authorized===false ? '需要重新授权' : catalogLabel[p.catalogSource] || '等待检测';
      const native=p.nativeDispatch?'已检测到客户端点播入口':!settings.canDispatch?'当前系统需在客户端手动播放'
        :p.clientDetected?'已检测到客户端'+(settings.dispatchEnabled?'，点播入口待确认':'，自动点播尚未启用')
        :settings.dispatchEnabled?'已启用自动点播，等待检测客户端':'自动点播尚未启用';
      writeResult(id(key+'-connection'),builtin ? '曲目检索 · '+catalog+'。播放方式 · 点歌台内置播放器。' : '曲目检索 · '+catalog+'。客户端 · '+native+'。'+(p.playbackConfirmed?'已核对本次实际播放。':p.nativeObservation?'已发现系统媒体会话。':''));
    }
    const test=s.music.providers.find(p=>p.id===id('test-provider').value)?.test;
    writeResult(id('music-test-result'),test ? '「'+test.query+'」 '+(test.catalog.detail || '')+
      (test.desktop?.detail?'。'+test.desktop.detail:'')+'。本次检测不会播放歌曲。请到点歌台查看队首状态。'
      : '检测使用已保存的连接，不会播放歌曲。');
  }
}
