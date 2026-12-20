import {roomNumber} from './room-id.js';
const id=name=>document.getElementById(name);
const desktop=document.documentElement.dataset.songboxDesktop==='1';
const text=(name,value)=>{if(id(name).textContent!==value) id(name).textContent=value;};

function step(key,label,ready=false) {
  const name='guide-'+key+'-state';
  text(name,label);
  id(name).parentElement.classList.toggle('ready',ready);
}

export function createGuide({connections,output,action,stateOf}) {
  const pane=id('connect-pane'), all=id('connect-all'), music=id('all-music'), audio=id('all-audio');
  const room=id('room-id'), report=id('guide-report'), official=id('official-details');
  // Move the actual controls. Hidden copies would lose edits, native permissions
  // and the player lease when switching to an individual settings page.
  const fields=[];
  for (const slot of pane.querySelectorAll('[data-guide-slot]')) {
    for (const key of slot.dataset.guideSlot.split(' ')) {
      const node=id(key), home=document.createComment(key);
      node.before(home);
      fields.push({node,slot,home});
    }
  }
  for (const jump of pane.querySelectorAll('[data-jump]')) jump.onclick=()=>{
    const section=id('guide-'+jump.dataset.jump);
    section.focus({preventScroll:true});
    section.scrollIntoView({block:'start'});
  };
  if (desktop) {
    text('guide-pair-help','点「一键连接」。内置直播间会在后台静音接收弹幕，无需另装扩展。');
    text('guide-account-help','首次连接时，在网易云官网窗口登录。关闭登录窗后会自动检查登录状态。');
  }
  const musicHelp=id('guide-account-help').textContent;
  let showAdvanced=false, audioChoice=false;
  audio.onchange=()=>{audioChoice=true;};
  function route(active) {
    if (active===!pane.hidden) return;
    if (active) {
      showAdvanced=official.open;
      official.open=stateOf()?.gifts?.mode==='lifetime';
      for (const {node,slot} of fields) slot.append(node);
    } else {
      for (const {node,home} of fields) home.after(node);
      official.open=showAdvanced;
    }
    text('save-room',active?'只保存房号':'保存房间');
    pane.hidden=!active;
    room.required=active;
  }

  function message(value,warning=false) {
    report.hidden=!value;
    report.textContent=value;
    report.classList.toggle('problem',warning);
  }
  room.addEventListener('input',()=>{message('');id('allow-grant').checked=false;});
  const wantsGrant=()=>stateOf().connections.openlive.authOrigin && id('identity-code').value.trim();
  // Validate before the isolated desktop / extension listeners can request either permission.
  pane.addEventListener('click',event=>{
    if (!all.contains(event.target)) return;
    if (!event.isTrusted || pane.hidden || all.disabled) return event.stopImmediatePropagation();
    if (!roomNumber(room.value)) {
      event.stopImmediatePropagation();
      room.focus();
      return message('请先填入 live.bilibili.com 直播间网址或数字房号。',true);
    }
    if (wantsGrant() && !id('allow-grant').checked) {
      event.stopImmediatePropagation();
      official.open=true;
      id('allow-grant').focus();
      message('请先在第 3 步确认授权服务地址。',true);
    }
  },true);
  all.addEventListener('click',event=>{
    if (!event.isTrusted || pane.hidden || all.disabled) return;
    const share=wantsGrant();
    action(all,async()=>{
      message('正在连接，请留意各项状态…');
      // The audio element must unlock on the user gesture. Music authorization
      // uses the original trusted click in the isolated preload / extension.
      const sound=audio.checked && !audio.disabled && !audio.parentElement.hidden;
      const tasks=[share ? connections.connectOfficial() : connections.connectRoom(true)];
      if (sound) tasks.push(output.enable());
      const results=await Promise.allSettled(tasks);
      const problems=results.filter(x=>x.status==='rejected').map(x=>
        x.reason?.name==='TimeoutError'?'请求超时，请检查对应步骤后重试。':x.reason?.message || '连接未完成，请重试');
      if (problems.length) {
        if (id('extension-install').open && !desktop) id('guide-manual').open=true;
        message(problems.join(' '),true);
      } else {
        message('已保存房间。'+(!music.parentElement.hidden && music.checked
          ? '请在网易云官网完成首次登录，再到第 2 步检查。':'请核对上方状态，最后在第 4 步试音。'));
      }
    });
  });

  const home=id('home-connect');
  home.addEventListener('click',event=>{
    if (!event.isTrusted || home.hidden || home.disabled) return;
    const saved=stateOf().settings.roomId;
    if (!saved || roomNumber(room.value)!==String(saved) || home.dataset.listening==='yes') {
      location.hash='connect';
      return;
    }
    action(home,async()=>{
      try { await connections.connectRoom(true); }
      catch (error) {
        location.hash='connect';
        if (!desktop && id('extension-install').open) id('guide-manual').open=true;
        message(error.message,true);
        throw error;
      }
    },'已发起连接，请等待直播间接入');
  });

  function renderAudio(other) {
    const s=stateOf();
    if (!s) return;
    audio.parentElement.hidden=!s.music.builtin || output.enabled || other;
    audio.disabled=output.activating || other;
    if (!audioChoice) audio.checked=s.queue.length===0;
    text('guide-scope',s.queue.length && !output.enabled && s.music.builtin
      ? '启用播放后将按队列顺序派歌':'不改变点歌规则，也不自动试音');
    step('audio',other?'其他页面输出':output.enabled?id('broadcast-state').textContent:
      output.activating?'启用中':s.music.builtin?'待启用':'客户端输出',output.enabled || other);
  }

  function render(s,online) {
    all.disabled=!online || !!all.dataset.busy || !!home.dataset.busy;
    const {openlive,logtail}=s.source.channels;
    const connected=openlive.status==='connected' && !!openlive.authenticatedAt;
    const paid=s.gifts?.mode==='lifetime';
    const verified=connected && s.gifts?.verified;
    const managed=!!s.connections.openlive.authOrigin;
    const log=s.source.coverage?.mode==='logtail';
    const waitingLog=!log && logtail.status==='connected' && logtail.filePresent!==false;
    const listening=paid?verified:(connected || log || s.browser.panelReady);
    home.disabled=!online || !!home.dataset.busy || !!all.dataset.busy;
    home.dataset.listening=listening?'yes':'no';
    home.title=s.settings.roomId?'房间 '+s.settings.roomId+' · '+(listening?'查看连接状态':'连接已保存的房间'):'填写直播间房号';
    text('home-live-label',listening?'直播间已连接':home.dataset.busy?'正在连接…':'连接直播间');
    const officialIssue=['error','degraded','reconnecting','stopped'].includes(openlive.status);
    step('live',listening?(connected?'官方监听中':log?'日志监听中':'正在监听'):
      paid?'需官方连接':!s.settings.roomId?'待填房号':s.browser.paired?'等候弹幕列表':waitingLog?'日志待确认':'尚未监听',listening);
    text('guide-reception',listening?'房间 '+s.settings.roomId+' · '+(connected?'已接通官方弹幕':log?'正在读取弹幕日志':'已识别弹幕列表'):
      paid?'付费模式只接收已核验的官方弹幕，请检查第 3 步。':officialIssue?openlive.detail:
      s.browser.paired?id('browser-detail').textContent:waitingLog?'正在跟读日志，等待本房间的新弹幕。也可点「一键连接」启用直播间接收。':'免费点歌无需开发者密钥。');
    const available=!!document.documentElement.dataset.neteaseExtension;
    const web=s.connections.netease.useWeb;
    const linked=s.music.neteaseBrowser;
    music.parentElement.hidden=!available || !web || !s.music.builtin || linked;
    const provider=s.settings.defaultProvider==='qqmusic'?'qqmusic':'netease';
    const catalog=s.music.providers.find(p=>p.id===provider)?.test?.catalog;
    const checked=catalog?.playable;
    const login=id('netease-account-state').textContent;
    step('music',checked===true?'音源可用':checked===false?'未检出音频':provider==='qqmusic'?
      (s.connections.qqmusic.hasApiKey?'QQ 待查歌':'QQ 待配置'):!web?'目录待查歌':
      !linked?'访客模式':login.includes('已登录')?'已登录':login.includes('未检测')?'待登录':'已连接 · 待查歌',
      checked===true);
    step('gifts',!paid?'免费点歌':!verified?'付费未接通':s.gifts.giftReceived?'已收到礼物':'等待礼物',!paid || verified);
    text('guide-gift-info',officialIssue?openlive.detail:verified?'已核验主播身份。可保持免费，或保存送礼门槛。':
      managed?'只需主播身份码，展开下方连接并确认授权。':
      openlive.status==='unconfigured'?'此版本暂未接入统一授权服务。普通主播可跳过，使用免费点歌。':openlive.detail);
    text('guide-account-help',!web?'使用官方目录时需保存网易云凭据、完成扫码授权。也可选「使用网页版」简化登录。':musicHelp);
    if (desktop) text('guide-music-check','输入一首常听的歌，点「测试查歌与音源」。若未登录，可重新打开网易云官网。');
  }
  return {route,render,renderAudio};
}
