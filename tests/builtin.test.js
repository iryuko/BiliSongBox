import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createSongBox} from '../src/app.js';

function song(originalId,name,artist,originCoverType=1,visible=true) {
  return {originalId,name,artists:[{name:artist}],originCoverType,visible,playFlag:visible,duration:88846};
}
const songs=[song(1,'vice (slowed)','Proof Nation'),song(2726109987,'vice','Proof Nation',1,false),
  song(2680125976,'vice','Viima',0),song(531295682,'Vice','Creo'),song(421807460,'Vice','Miranda Lambert')];

const blockLookup=new WeakMap();
async function fixture(t,redirect='http://m701.music.126.net/song.mp3?private=avoid',local=false){
  const dir=await mkdtemp(path.join(tmpdir(),'builtin-'));
  if(local){
    await writeFile(path.join(dir,'vice - Proof Nation.mp3'),'same');
    await writeFile(path.join(dir,'vice - Viima.mp3'),'wrong');
  }
  const calls=[];
  const service=await createSongBox({env:{BILISONGBOX_NCM_CLI:'auto',BILISONGBOX_NETEASE_HANDOFF:'1'},dataDir:dir,musicDir:dir,intervalMs:25,
    runFile:async(_,args)=>{
      if(args[1]!=='search') throw new Error('unexpected native action');
      return {stdout:JSON.stringify({code:200,data:{records:songs}})};
    },
    fetchImpl:async(url,init)=>{
      const gate=blockLookup.get(q);
      if (gate) {gate.entered.resolve(); await gate.release.promise;}
      calls.push(String(url));
      if(new URL(url).hostname==='music.163.com')return new Response(null,{status:302,headers:{location:redirect}});
      assert.equal(new URL(url).protocol,'https:');
      const range=new Headers(init.headers).get('range');
      return new Response('tone',{status:206,headers:{'content-type':'audio/mpeg','content-range':range==='bytes=2-5'?'bytes 2-5/100':'bytes 0-3/100','set-cookie':'private=avoid'}});
    }});
  const origin='http://127.0.0.1:'+await service.listen(0);
  t.after(async()=>{await service.close();await rm(dir,{recursive:true,force:true});});
  const cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
  const get=(url,headers={})=>fetch(origin+url,{headers:{cookie,...headers}});
  async function post(route,body) {
    const r=await fetch(origin+'/api/v1/'+route,{method:'POST',headers:{cookie,'Content-Type':'application/json','X-Songbox-Request':'1'},body:JSON.stringify(body)});
    assert.ok(r.ok,await r.clone().text());
    return r.json();
  }
  const q=service.engine;
  q.pause();
  const until=async fn=>{for(let i=0;i<120;i++){if(fn())return;await wait(25);}assert.fail(JSON.stringify(q.rows().map(r=>[r.status,r.reason])));};
  const ask=query=>q.accept({id:query,roomId:'1',text:'点歌 '+query}).seq;
  return {q,get,post,until,ask,origin,calls};
}
test('升级后旧点播开关不唤起客户端，两种点歌都选原版，只有队首可取流',async t=>{
  const {q,get,post,until,ask,origin,calls}=await fixture(t);
  const a=ask('vice'),b=ask('vice Proof Nation'),c=ask('vice Creo');
  await until(()=>q.rows().every(r=>r.status==='ready'));
  assert.deepEqual([a,b,c].map(s=>q.row(s).track.id),['2726109987','2726109987','531295682']);
  assert.equal(calls.length,0);
  const {lease}=await post('local/claim',{clientId:'tab'});q.resume();
  await until(()=>q.row(a).status==='starting');
  const {job}=await post('local/poll',{lease});
  assert.match(job.url,/^\/media\/stream\//);
  const state=await (await get('/api/v1/state')).json();
  assert.equal(state.desktopTarget,null);
  assert.equal(state.music.builtin,true);
  assert.ok(!JSON.stringify([state,job]).includes('private=avoid'));
  assert.equal((await fetch(origin+job.url)).status,403);
  const res=await get(job.url,{range:'bytes=2-5'});
  assert.equal(res.status,206);
  assert.equal(res.headers.get('content-range'),'bytes 2-5/100');
  assert.equal(res.headers.get('set-cookie'),null);
  assert.equal(await res.text(),'tone');
  assert.ok(!calls.some(s=>s.includes('531295682')));
  const event={lease,trackId:job.trackId,attemptId:job.attemptId};
  await post('local/report',{...event,state:'playing',positionMs:550});
  await until(()=>q.row(a).positionMs===550);
  await post('local/report',{...event,state:'playing',positionMs:1000});
  await until(()=>q.row(a).status==='playing');
  await post('local/report',{...event,state:'ended',positionMs:88846});
  await until(()=>q.row(b).status==='starting');
  assert.equal((await get(job.url)).status,404);
});
test('网易云外链返回网页时仅取原唱本地文件，不换成同名其他歌手',async t=>{
  const {q,get,post,until,ask}=await fixture(t,'http://music.163.com/404',true);
  const a=ask('vice');
  const {lease}=await post('local/claim',{clientId:'tab'});q.resume();
  await until(()=>q.row(a).status==='starting');
  const {job}=await post('local/poll',{lease});
  assert.equal(await (await get(job.url)).text(),'same');
});
test('外部重定向受限，未匹配和缺少音源都不弹选曲或挡住后续歌曲',async t=>{
  const {q,post,until,ask,calls}=await fixture(t,'https://localhost:1234/token');
  const a=ask('vice'),b=ask('vice 错误歌手'),c=ask('星轨 SongBox');
  await post('local/claim',{clientId:'tab'});q.resume();
  await until(()=>q.row(c).status==='starting');
  assert.equal(q.row(a).status,'failed');
  assert.match(q.row(a).reason,/音频/);
  assert.equal(q.row(b).status,'failed');
  assert.ok(calls.length===1 && calls[0].startsWith('https://music.163.com/'));
});
test('查歌会检查音频，不弹播放器，不泄漏媒体地址',async t=>{
  const {q,post,calls}=await fixture(t);
  const result=await post('connections/netease/test',{query:'vice'});
  assert.equal(result.catalog.playable,true);
  assert.match(result.catalog.detail,/Proof Nation.*音频可访问/);
  assert.equal(JSON.stringify(result).includes('private=avoid'),false);
  assert.equal(calls.length,2);
  assert.equal(q.providers.get('local').job,undefined);
});
test('查到歌曲但音频地址不可用时不能标成可播',async t=>{
  const {post}=await fixture(t,'https://outside.invalid/song.mp3');
  const result=await post('connections/netease/test',{query:'vice'});
  assert.equal(result.catalog.playable,false);
  assert.ok(result.catalog.best);
});
test('切歌发生在取流期间，迟到的音频不能继续下发',async t=>{
  const {q,post,ask}=await fixture(t);
  const a=ask('vice');
  const local=q.providers.get('local');
  await post('local/claim',{clientId:'tab'});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const orig=local.assign.bind(local);
  const assigned=[];
  local.assign=(...args)=>{assigned.push(args[0]);return orig(...args);};
  blockLookup.set(q,{entered,release});
  q.resume();
  await entered.promise;
  try {await q.skip(q.row(a).attemptId);} finally {release.resolve();}
  await q.tick();
  assert.equal(q.row(a).status,'skipped');
  assert.equal(q.paused,false);
  assert.deepEqual(assigned,[]);
  assert.ok(!local.job);
});
test('点歌页失联后重新启用，继续下一首，不会等待主播核对客户端',async t=>{
  const {q,post,ask,until}=await fixture(t);
  const a=ask('vice'),b=ask('vice Creo');
  const local=q.providers.get('local');
  await post('local/claim',{clientId:'tab'});q.resume();
  await until(()=>local.job && q.row(a).status==='starting');
  local.owner.at-=8100;
  await q.tick();
  await post('local/claim',{clientId:'next'});
  await until(()=>q.row(b).status==='starting');
  assert.equal(q.row(a).status,'failed');
  assert.equal(q.paused,false);
});
