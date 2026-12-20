import {element,providerLabel} from './view.js';
import {badge,diagnostics,renderSource,sourceNames} from './source-panel.js';

const id = name => document.getElementById(name);
const desktopApp = document.documentElement.dataset.songboxDesktop === '1';
function desktopLabels() {
  sourceNames.browser = '内置直播间';
  id('room-heading').textContent='内置直播间';
  id('room-instructions').textContent='填好房号后点「连接内置直播间」。直播间窗口自动静音，可收起到后台。下次启动可在点歌台顶部点「连接直播间」恢复接收。';
  id('extension-install').hidden=true;
  id('pair-browser').textContent='连接内置直播间';
  id('open-room').textContent='打开直播间';
  id('unpair-browser').textContent='解除连接';
  id('netease-web-intro').textContent='点「连接网易云」，在应用内打开的网易云官网登录，再检查登录并测试单曲。';
  id('netease-web').querySelector('a').textContent='打开网易云官网';
  id('netease-web-link').textContent='连接网易云';
  id('qq-instructions').textContent='点「连接 QQ 音乐」登录，复制「快速配置」第 2 步的 API Key。关闭窗口后点「粘贴并连接」。无需安装第 1 步的工具。';
  id('qq-play-note').textContent='Key 用于查歌。点歌台会自动请求 QQ 音乐全曲，取得音频后直接播放。需要账号权限时，请在「连接 QQ 音乐」的窗口里登录。';
  id('netease-web-unlink').textContent='断开连接';
  id('netease-web-privacy').textContent='登录仅保存在本机。断开连接会停止使用登录授权，退出账号请在网易云官网操作。';
}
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
function activeCatalog(s,key) {
  const p=s.music.providers.find(item=>item.id===key);
  if (key==='netease' && s.connections.netease.useWeb) return true;
  if (key==='qqmusic' && s.connections.qqmusic.hasApiKey) return true;
  return !!p?.catalogSource && p.catalogSource!=='local';
}
function firstCatalog(s) {
  // 'local' is the automatic order. Keep any saved platform preference,
  // including when its catalogue is temporarily unavailable.
  return !s.music.orderSaved && s.settings.defaultProvider==='local' && !activeCatalog(s,'netease') && !activeCatalog(s,'qqmusic');
}
function installReply(pair,quick) {
  const nonce=crypto.randomUUID();
  return new Promise((resolve,reject)=>{
    const done=() => {window.removeEventListener('message',reply);clearTimeout(timer);};
    function reply(e) {
      if(e.source!==window||e.origin!==location.origin||e.data?.type!=='songbox:paired'||e.data?.nonce!==nonce) return;
      done();
      if (quick && !desktopApp && e.data.ok && !e.data.opened) {
        id('guide-manual').open=true;
        return reject(new Error('已配对。请点「打开直播间」，并确认该网页已静音。'));
      }
      if(e.data.ok===true) resolve(); else reject(new Error(desktopApp?'内置直播间连接失败，请重新连接。':'扩展未能保存配对。刷新此页并重试。'));
    }
    const timer=setTimeout(()=>{done();reject(new Error(desktopApp?'内置直播间连接超时，请重试。':'本机服务未收到扩展的配对回执。确认扩展已启用，然后刷新本页。'));},4500);
    window.addEventListener('message',reply);
    window.postMessage({type:'songbox:pair',quick,nonce,token:pair.token,roomId:pair.roomId},location.origin);
  });
}

export class ConnectionPanel {
  constructor(api,action,stateOf) {
    if (desktopApp) desktopLabels();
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
    this.connectOfficial=async()=>{
      const {authOrigin,hasIdentityCode}=stateOf().connections.openlive;
      const identityCode=id('identity-code').value.trim();
      const data={roomId:room(),identityCode};
      if (!data.roomId) {id('room-id').focus(); throw new Error('请先填写直播间长房号');}
      if (authOrigin) {
        if (!identityCode && !hasIdentityCode) throw new Error('请先领取并填写主播身份码');
        if (identityCode && !id('allow-grant').checked) throw new Error('请核对授权服务地址，确认后再连接');
        data.authOrigin=authOrigin;
      } else {
        for (const [key,entry] of [['appId','app-id'],['accessKeyId','access-id'],['accessKeySecret','access-secret']])
          if (id(entry).value.trim()) data[key]=id(entry).value.trim();
      }
      const res=await api('/connections/bilibili',data,14000);
      cleanForm(id('room-form'));
      cleanForm(id('official-form'));
      id('allow-grant').checked=false;
      if (['error','stopped'].includes(res.source.channels.openlive.status))
        await api('/source/reconnect',{mode:'openlive'},14000);
      return res;
    };
    onForm('official-form',this.connectOfficial,()=> '已提交官方连接，请查看礼物通道状态');
    id('identity-code').addEventListener('input',()=>{
      id('allow-grant').checked=false;
      if(stateOf()?.connections.openlive.authOrigin) id('grant-notice').hidden=false;
    });
    id('forget-official').onclick=e=>action(e.currentTarget,async()=>{
      await api('/connections/bilibili',{clearCredentials:true},14000);
      cleanForm(id('official-form'));
      id('allow-grant').checked=false;
    },'已清除本机的主播授权，点歌规则保持不变');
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
        const body={};
        if(!stateOf()?.music.builtin) body.dispatchEnabled=id(key+'-dispatch').checked;
        if (key==='netease') body.useCatalog=id('netease-catalog').checked;
        body.useAsDefault=body.useCatalog!==false && firstCatalog(stateOf());
        const status=key==='qqmusic' ? id('qq-verify-status') : null;
        try {
          if (status) {
            const apiKey=id('qq-key').value.trim();
            status.hidden=false;
            if (apiKey) body.apiKey=apiKey;
            else if (!stateOf().connections.qqmusic.hasApiKey && stateOf().music.builtin) {
              throw new Error('请先复制腾讯页面第 2 步的 API Key。');
            }
            if (apiKey || stateOf().music.builtin) {
              body.verifyKey=true;
              status.textContent='正在向腾讯验证查歌权限…';
            } else status.hidden=true;
            id('qq-paste').disabled=true;
          }
          const result=await api('/connections/'+key,body,14000);
          if (status) status.hidden=true;
          id('test-provider').value=key;
          return result;
        } catch(error) {
          if (status) status.textContent=error.message;
          throw error;
        } finally {
          if (status) id('qq-paste').disabled=false;
        }
      },'已保存'+providerLabel[key]+'连接，可测试查歌');
    }
    for (const mode of ['web','cli']) {
      const web=mode==='web';
      id('netease-mode-'+mode).onclick=e=>action(e.currentTarget,async()=>{
        await api('/connections/netease',{useWeb:web,useAsDefault:web && firstCatalog(stateOf())},14000);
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
    this.connectRoom=async(single=false)=>{
      if(!room()) {id('room-id').focus();throw new Error('请先填入你在浏览器打开的直播间网址或房号');}
      const result=await api('/settings',{roomId:room()});
      cleanForm(id('room-form'));
      if (single) {
        if (['error','stopped'].includes(result.source.channels.openlive.status))
          await api('/source/reconnect',{mode:'openlive'},14000);
        // Room changes and reconnects invalidate previous browser and gift verification.
        const s=await api('/state');
        if (result.settings.roomId!==s.settings.roomId) throw new Error('直播间房号已更改，请核对后重新连接。');
        const {openlive,logtail}=s.source.channels;
        if (s.gifts?.mode==='lifetime') {
          if (openlive.status==='connected' && !s.gifts.verified)
            throw new Error('官方弹幕已连接，但尚未核验主播身份。请在第 3 步检查官方连接或改回免费点歌。');
          if (['unconfigured','error','stopped'].includes(openlive.status))
            throw new Error('付费点歌需要官方连接，请在第 3 步连接或改回免费。');
          return;
        }
        const source=logtail.status==='error'?await api('/source/reconnect',{mode:'logtail'},14000):s.source;
        // An open file alone does not confirm that this room is receiving new messages.
        if (source.channels.openlive.status==='connected' || source.coverage?.mode==='logtail' || s.browser.panelReady) return;
        if (source.channels.openlive.status==='connecting' && !s.browser.paired) return;
      }
      if(document.documentElement.dataset.songboxReceiver!=='1') {
        id('extension-install').open=true;
        throw new Error('当前浏览器尚未加载弹幕扩展。按首次安装步骤操作，然后刷新本页。');
      }
      await installReply(await api('/browser/pair',{}),single);
    };
    id('pair-browser').onclick=e=>action(e.currentTarget,()=>this.connectRoom(),desktopApp?'已配对，正在打开静音直播间。':'浏览器已配对。打开该房间，保持右侧弹幕列表可见。');
    id('unpair-browser').onclick=e=>action(e.currentTarget,()=>api('/browser/unpair',{}),'已解除浏览器配对');
    this.diagnose=(button,name,mode)=>action(button,()=>api('/source/'+name,{mode},14000),
      name==='probes'?'可发送显示的短语检查接收，点歌照常进入队列':'已重新连接该来源');
  }

  render(s) {
    const cfg=s.connections;
    const browser = {...s.browser};
    if (desktopApp && !browser.lastOrder) {
      browser.detail = ({unpaired:'先填写房号，再连接内置直播间。',
        'waiting-page':'点「打开直播间」恢复监听。', disconnected:'内置直播间连接已断开，请重新打开。'})[browser.status] || browser.detail;
    }
    const channels={browser,...s.source.channels};
    const waitingLog=channels.logtail.status==='connected' && !s.source.coverage;
    if (channels.logtail.status==='connected' && s.source.coverage?.mode!=='logtail')
      channels.logtail={...channels.logtail,status:waitingLog?'waiting-log':'standby'};
    field('room-id',s.settings.roomId);
    field('log-path',s.settings.logPath);
    field('app-id',cfg.openlive.appId);
    field('default-provider',s.settings.defaultProvider);
    writeResult(id('save-qqmusic'),s.music.builtin?'验证并保存':'保存 QQ 音乐连接');
    for (const [name,has] of [['identity-code',cfg.openlive.hasIdentityCode],['access-id',cfg.openlive.hasAccessKeyId],
          ['access-secret',cfg.openlive.hasAccessKeySecret]]) {
      id(name).placeholder=has?'已配置，留空保留原值':'尚未填写';
    }
    const {authOrigin,hasIdentityCode}=cfg.openlive;
    id('qq-key').placeholder=cfg.qqmusic.hasApiKey
      ? (s.music.builtin?'留空验证已保存的 Key':'已配置，留空保留原值') : '粘贴第 2 步的 API Key';
    const managed=!!authOrigin;
    if (this.origin!==authOrigin) {
      id('allow-grant').checked=false;
      this.origin=authOrigin;
    }
    id('developer-fields').hidden=managed;
    id('project-link').hidden=managed;
    id('forget-official').hidden=!managed || !hasIdentityCode;
    id('grant-notice').hidden=!managed || (hasIdentityCode && !id('identity-code').value.trim());
    writeResult(id('grant-text'),'同意将房号和身份码交给 '+authOrigin+' 请求 B 站授权。身份码会保存在这台电脑上，供下次连接。');
    writeResult(id('official-title'),managed?'连接官方弹幕与礼物':location.hash==='#connect'?'开发者自有项目 · 手动连接':'B 站开放平台直连 · 免直播间网页');
    writeResult(id('official-intro'),managed?'使用自己的直播间长号，点击「领取身份码」，复制右下角的身份码。已保存的房号和身份码下次可直接使用。':
      '请用房间长号。主播领取身份码，开发者在项目中开通「普通弹幕」和「礼物」权限。仅连接直播间网页无法核验礼物。');
    const direct=channels.openlive;
    const connectedNow=direct?.status==='connected' && direct.authenticatedAt;
    const note=connectedNow ? (direct.lastEventAt>=direct.authenticatedAt
      ? '官方直连已收到本房间弹幕，可关闭直播间网页。请保留播放音乐的点歌台。'
      : '官方直连已连接。展开下方直连设置，点「测试接收」确认弹幕。')
      : direct?.status==='reconnecting' || direct?.status==='degraded'
        ? '官方直连正在重连或接收异常。使用网页备用时请确认直播间已静音。'
        : s.source?.coverage?.mode==='logtail' ? '正在通过日志接收弹幕。请保持弹幕记录工具运行。'
        : '已有开放平台项目可用官方直连。使用网页收弹幕时，请仅静音直播间，保留点歌台声音。';
    writeResult(id('room-input-note'),s.gifts && s.gifts.mode !== 'free'
      ? (s.gifts.verified && connectedNow ? '送礼点歌仅接收已核验的官方弹幕。' :
        '送礼点歌已开启，当前无法接收观众点歌。请连接官方直连，或改回免费点歌。')
      : desktopApp && !connectedNow && direct?.status==='unconfigured'
      ? '使用内置直播间即可免费接收点歌，无需浏览器扩展。' : note);
    badge(id('browser-status'),s.browser);
    badge(id('log-status'),channels.logtail);
    badge(id('official-status'),channels.openlive);
    writeResult(id('browser-detail'),browser.detail || '等待浏览器配对');
    id('unpair-browser').hidden=!s.browser.paired;
    const href=id('open-room');
    if(s.settings.roomId) {href.href='https://live.bilibili.com/'+encodeURIComponent(s.settings.roomId);href.removeAttribute('aria-disabled');}
    else {href.removeAttribute('href');href.setAttribute('aria-disabled','true');}
    const active=Object.entries(channels).filter(([key,c])=>key==='logtail'
      ? s.source.coverage?.mode==='logtail' : ['connected','listening','receiving'].includes(c?.status)).map(([key])=>sourceNames[key]);
    const waiting=waitingLog?'日志等待新弹幕':'等待弹幕接入';
    writeResult(id('live-summary'),active.length?['房间 '+s.settings.roomId,...active].join(' · '):s.settings.roomId?'房间 '+s.settings.roomId+' · '+waiting:'等待接入弹幕');
    const order=s.music.searchOrder.filter(key=>key==='local' || activeCatalog(s,key) ||
      s.music.providers.some(p=>p.id===key && p.catalogCount>0));
    const labels=order.map(key=>providerLabel[key] || key);
    writeResult(id('music-summary'),labels.length>1 ? labels.slice(0,-1).join(' → ') : '本地曲库');
    writeResult(id('search-order-note'),'当前顺序　'+labels.join(' → '));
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
    writeResult(id('netease-web-status'),desktopApp ? (connected?'已连接，可检查登录并测试单曲。':'访客模式 · 可直接查歌，登录后可测试账号权限。') :
      connected?'扩展已连接。可以检查网页登录，再测试单曲。':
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
      b.className='tag '+(order.includes(key)?'good':'');
      b.textContent=!order.includes(key)?'未配置':order[0]===key?'优先查找':'未命中时补查';
      if(key==='netease'){
        field('netease-app-id',p.credentialAppId || '');
        writeResult(id('netease-key-state'),p.credentialsPending?'已保存新凭据，完成网易云目录授权后请测试查歌。'
          :p.profileCredentialsConfigured?'本机凭据已通过目录验证。':'');
      }
      const catalog=key==='netease' && !web && cfg.netease.useCatalog && p.cliDetected===false ? '未检测到官方目录工具'
        : key==='qqmusic' && settings.hasApiKey ? '查询 Key 已保存'+(p.keyVerified?'，查歌已验证':p.test?.catalog?.authorized===false?'，需要重新授权':'')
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
