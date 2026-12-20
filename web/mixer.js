const id=name=>document.getElementById(name);
const liveStates=new Set(['ready','signal','silent']);

function slider(name,fallback,update) {
  const field=id(name);
  try {
    const saved=localStorage.getItem(name);
    if (saved!==null && /^([0-9]{1,2}|100)$/.test(saved)) field.value=saved;
    else field.value=fallback;
  } catch { field.value=fallback; }
  field.oninput=()=>{
    try { localStorage.setItem(name,field.value); } catch {}
    update();
  };
  return field;
}

export function createMixer(audio,output,api,notify) {
  const desktopApp = document.documentElement.dataset.songboxDesktop === '1';
  const panel=id('broadcast-panel');
  const enable=id('broadcast-enable');
  const url=id('broadcast-url');
  const state=id('broadcast-state');
  const music=slider('music-volume',100,render);
  const monitor=slider('monitor-volume',0,render);
  let context,speakers,stream,tap,socket,retry;
  let status='waiting';
  let pending=false;
  const active=()=>enable.checked && liveStates.has(status);

  function render(){
    const live=active();
    const level=music.valueAsNumber/100;
    if (speakers) {
      // Both branches hear the same decoder. The audience gain never depends on monitoring.
      const at=context.currentTime;
      speakers.gain.setTargetAtTime(live ? monitor.valueAsNumber/100 : level,at,.006);
      stream.gain.setTargetAtTime(live ? level : 0,at,.006);
    } else audio.volume=level;
    id('music-level').textContent=music.value+'%';
    id('music-label').textContent=live?'直播音量':'音乐音量';
    id('monitor-level').textContent=monitor.value+'%';
    id('monitor-control').hidden=!live;
    state.dataset.live=String(live);
    if (output.enabled) id('audio-note').textContent=live ?
      (desktopApp?'直播专用音频 · 可收起窗口':'直播专用音频 · 请保持点歌台标签页打开') :
      output.active?.started ? (output.active.source || '内置播放器')+(desktopApp?' · 应用内输出':' · 本标签页输出') : output.status;
    state.textContent=!enable.checked ? '本机播放' :
      status==='blocked' ? '自动播放受限 · 请在浏览器源中交互点击' :
      status==='unsupported' ? '浏览器源不支持音频 · 请用本机播放' :
      !live ? '等待专用源 · 仍从本机播放' :
      !level ? '直播已静音' : status==='signal' ? '专用源有信号' : '专用源已连接';
  }
  function change(value){
    if (status===value) return;
    const wasLive=active();
    status=value;
    if (wasLive && !active()) notify('直播音频源已断开，音乐已回到本机。请检查直播软件的音量条。',true);
    render();
  }
  function reset(){
    tap?.port.postMessage('reset');
    if (socket?.readyState===WebSocket.OPEN) socket.send('reset');
  }
  function stop(){
    enable.checked=false;
    clearTimeout(retry);
    reset();
    socket?.close();
    socket=null;
    status='waiting';
    render();
  }
  function connect(){
    if (!enable.checked || !output.enabled) return stop();
    const ws=socket=new WebSocket('ws://'+location.host+'/api/v1/broadcast/send');
    ws.onopen=()=>{if (socket===ws) ws.send(output.lease);};
    ws.onmessage=({data})=>{
      if (socket!==ws) return;
      if (data==='tick') {
        if (Date.now()-output.lastPollAt>1100) void output.poll();
      } else change(data);
    };
    ws.onclose=({code})=>{
      if (socket!==ws) return;
      socket=null;
      if (code===1008 || !output.enabled) return stop();
      change('waiting');
      retry=setTimeout(connect,1500);
    };
  }

  async function prepare(){
    context??=new AudioContext({sampleRate:48000});
    await context.resume();
    if (tap) return;
    await context.audioWorklet.addModule('/assets/audio-worklet.js');
    const node=new AudioWorkletNode(context,'send-music');
    node.port.onmessage=({data})=>{
      if (active() && !audio.paused && socket?.readyState===WebSocket.OPEN && socket.bufferedAmount<65536)
        socket.send(data);
    };
    const source=context.createMediaElementSource(audio);
    speakers=context.createGain();
    stream=context.createGain();
    speakers.gain.value=music.valueAsNumber/100;
    stream.gain.value=0;
    source.connect(speakers).connect(context.destination);
    tap=node;
    source.connect(stream).connect(tap).connect(context.destination);
    audio.volume=1;
    context.onstatechange=()=>{
      if (context.state==='interrupted' || context.state==='suspended')
        notify('音频设备已中断，请点击点歌台恢复声音。',true);
    };
    document.addEventListener('click',()=>{
      if (context.state!=='running') void context.resume().catch(()=>{});
    });
  }
  async function link(){
    const {key}=await api('/broadcast/link',{});
    url.value=location.origin+'/audio#'+key;
    return url.value;
  }
  panel.ontoggle=()=>{
    if (panel.open) void link().catch(e=>notify(e.message,true));
  };
  id('copy-broadcast').onclick=async()=>{
    try {
      await navigator.clipboard.writeText(url.value || await link());
      notify('已复制直播专用音频地址');
    } catch {
      if (url.value) { url.select(); notify('请复制选中的地址'); }
      else notify('请检查点歌台连接',true);
    }
  };
  enable.onchange=async()=>{
    if (!enable.checked) return stop();
    pending=enable.disabled=true;
    try {
      // Start both permission-sensitive calls during the same user gesture.
      await Promise.all([prepare(),output.enable(),link()]);
      if (!output.enabled) throw Error('请先启用播放');
      connect();
    } catch (err) {
      stop();
      notify('未启用专用源，请使用本机播放。'+err.message,true);
    } finally {
      pending=enable.disabled=false;
      render();
    }
  };
  audio.addEventListener('pause',reset);
  window.addEventListener('pagehide',stop);
  render();
  return {active,update({builtin,online,busy,other}){
    id('mixer').hidden=!builtin;
    if (!builtin) return;
    if (enable.checked && !pending && !output.enabled) stop();
    enable.disabled=pending || (!enable.checked && (!online || other || output.activating));
    id('sound-check').disabled=busy || !online || other || output.activating;
    music.disabled=other;
    if(other) state.textContent='其他标签页输出';
    else if(!enable.checked) state.textContent='本机播放';
  }};
}
