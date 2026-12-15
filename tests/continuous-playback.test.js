import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesktopProviders} from '../src/music/desktop.js';
import {QueueEngine} from '../src/core/queue.js';

async function setup(t,{qq=false, durationMs=120000,album='专辑'}={}) {
  let now=0,media=null;
  const sent=[];
  const appId=qq?'QQMusic.exe':'cloudmusic.exe';
  const providers=createDesktopProviders({platform:'win32',now:()=>now,
    env:{BILISONGBOX_NETEASE_HANDOFF:'1',BILISONGBOX_WINDOWS_MEDIA:'1',BILISONGBOX_QQ_UIA:'1'},
    windowsCall:async(action,args)=>{
      if(action==='read')return media;
      if(action==='capabilities')return {dispatch:true,observation:!!media};
      if(action.endsWith('Play'))sent.push(args.id);
      return {accepted:true};
    }});
  const p=providers[qq?1:0];
  const q=new QueueEngine({providers:[p],now:()=>now,dbPath:':memory:'});
  t.after(async()=>{await q.close();providers.forEach(v=>v.close());});
  const ids=qq?['0039MnYb0qxYhV','00123456789AbC']:['101','102'];
  for(const [i,title] of ['一','二'].entries()) {
    await p.addTrack({title,artist:'甲',album,durationMs:durationMs||undefined,
      url:(qq?'https://y.qq.com/n/ryqq/songDetail/':'https://music.163.com/song?id=')+ids[i]});
    q.accept({id:title,text:'点歌 '+title,roomId:'1'});
  }
  const tick=async(delta=500)=>{now+=delta;await q.tick();await new Promise(r=>setImmediate(r));};
  await tick();await tick();
  assert.deepEqual(sent,[ids[0]]);
  return {q,p,sent,ids,tick,async frame(positionMs,changes={},delta=500){
    media={appId,state:'playing',title:'一',artist:'甲',album:'专辑',durationMs:120000,positionMs,...changes};
    await tick(delta);
  }};
}

test('已成功唤起的桌面歌曲不弹逐曲确认，首次回读慢且专辑为空，曲尾自动跳转时仍派第二首',async t=>{
  const {q,p,frame,sent,ids,tick}=await setup(t);
  assert.equal(p.pending().manual,false);
  for (const position of [4300,4900,5700]) await frame(position,{album:''});
  assert.equal(q.row(1).status,'playing');
  assert.equal(p.pending().positionMs,5700);
  await frame(119700,{album:''});
  await frame(200,{title:'客户端自己的下一首'});
  await tick();
  assert.equal(q.row(1).status,'done');
  assert.deepEqual(sent,ids);
});
test('无 Windows 媒体会话时显示估算，不假报实播，按完整时长接歌且不重发',async t=>{
  const {q,p,tick,sent,ids}=await setup(t);
  await tick(11000);
  assert.equal(p.pending().estimated,true);
  assert.equal(q.row(1).status,'starting');
  assert.equal(q.paused,false);
  await tick(107000);
  assert.equal(sent.length,1);
  await tick(6000);await tick();await tick();
  assert.deepEqual(sent,ids);
  assert.match(q.row(1).reason,/估算/);
});
test('Windows 回读到暂停时停止计时，不在暂停中跳到第二首，也不会自动暂停整个队列',async t=>{
  const {q,p,frame,sent}=await setup(t);
  for(const pos of [100,200,700])await frame(pos);
  await frame(900,{state:'paused'});
  await frame(900,{state:'paused'},155000);
  assert.equal(q.paused,false);
  assert.equal(p.pending().state,'paused');
  assert.equal(sent.length,1);
});
test('QQ 的 MID 及进度已核实，媒体结束后不必再由主播确认全曲，提示时长来自客户端',async t=>{
  const {q,frame,sent,ids,tick}=await setup(t,{qq:true,durationMs:0});
  for(const position of [300,1200,2200,119800])await frame(position,{nativeTrackId:ids[0]});
  await frame(120000,{state:'idle',nativeTrackId:ids[0]});
  await tick();
  assert.deepEqual(sent,ids);
  assert.match(q.row(1).reason,/客户端/);
});
test('有会话但一直播放的是另一首歌，不按目标实播，也不等上一首无限期确认',async t=>{
  const {q,frame,sent,ids,tick}=await setup(t);
  await frame(1100,{title:'未切换'});
  await frame(17200,{title:'未切换'},16000);await tick();
  assert.equal(q.row(1).status,'failed');
  assert.deepEqual(sent,ids);
});

test('媒体会话是网易云完整路径时只匹配同名可执行文件，不能认领其他进程', async t=>{
  const {q,frame}=await setup(t);
  for(const appId of ['C:\\Music\\othercloudmusic.exe','C:\\Music\\cloudmusic.exe']){
    for(const pos of [200,500,800])await frame(pos,{appId});
    assert.equal(q.row(1).status,appId.includes('other')?'starting':'playing');
  }
});
test('没有回读时按切歌可核对停声，不会丢掉人工恢复入口或误派下一首',async t=>{
  const {q,p,tick,sent,ids}=await setup(t);
  await tick(4000);
  const attemptId=p.pending().attemptId;
  await assert.rejects(q.skip(attemptId),/暂停/);
  assert.equal(p.pending().manual,true);
  assert.deepEqual(sent,[ids[0]]);
  p.report({attemptId,trackId:ids[0],state:'paused'});
  await q.skip(attemptId);await tick();
  assert.deepEqual(sent,ids);
});

test('派发期间不闪现逐曲确认，派发失败仍能手动处理',async t=>{
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const providers=createDesktopProviders({platform:'win32',env:{BILISONGBOX_NETEASE_HANDOFF:'1'},windowsCall:async()=>{
    started.resolve();
    return finish.promise;
  }});
  t.after(()=>providers.forEach(p=>p.close()));
  const [p]=providers;
  const track=await p.addTrack({title:'一',artist:'甲',url:'https://music.163.com/song?id=101'});
  const play=p.play(track,{attemptId:'a',autoAdvance:true});
  await started.promise;
  const during=p.pending();
  finish.resolve({accepted:false});
  await play;
  assert.equal(during.manual,false);
  assert.equal(during.state,'starting');
  assert.equal(p.pending().manual,true);
});
test('尚未回传进度就暂停，恢复后不把暂停时间计入估算时长',async t=>{
  const {p,frame,sent}=await setup(t);
  await frame(0,{state:'paused'});
  await frame(0,{state:'paused'},150000);
  await frame(0);
  assert.equal(p.pending()?.state,'starting');
  assert.ok(p.pending().positionMs<2000);
  assert.equal(sent.length,1);
});

test('QQ 在线目录无专辑和时长时，可按客户端提供的时长估算，不要求逐曲确认',async t=>{
  const {p,frame,sent,ids,tick}=await setup(t,{qq:true,durationMs:0,album:''});
  await frame(500,{album:''});
  await frame(15000,{album:''},14500);
  assert.equal(p.pending().manual,false);
  assert.equal(p.pending().estimated,true);
  assert.equal(p.pending().durationMs,120000);
  await frame(119500,{album:''},104500);
  await frame(0,{album:'',title:'自己的下一首'},550);
  await tick();
  assert.deepEqual(sent,ids);
});
test('同名歌暂缺歌手信息不能判为点播失败，也不能视作已证实的播放',async t=>{
  const {q,p,frame,sent}=await setup(t);
  await frame(14500,{artist:''},14500);
  assert.equal(q.row(1).status,'starting');
  assert.equal(p.pending().estimated,true);
  assert.equal(sent.length,1);
});
