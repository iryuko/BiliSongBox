import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createSongBox} from '../src/app.js';
import {WebSocket} from 'ws';

const original = {id:2726109987,name:'vice',artists:[{id:33,name:'Proof Nation'}],duration:88846,fee:1};
const cover = {id:22,name:'vice',artists:[{id:34,name:'翻唱者'}],duration:89000,fee:8};
const ever = {id:489970554,name:'Ever be my love',ar:[{name:'山田タマル',id:18248}],dt:181946,fee:8};
const url = 'http://m701.music.126.net/track?ephemeral=private';
const audio = {id:original.id,code:200,time:88846,url,fee:1,freeTrialInfo:null};
const waitFor=async fn=>{
  for(let i=0;i<150;i++){if(await fn())return;await delay(20);}
  assert.fail('没有出现预期状态');
};
async function fixture(t,entry=audio,emptySearch=false) {
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-web-'));
  const calls=[],native=[];
  const app=await createSongBox({dataDir:dir,env:{BILISONGBOX_NCM_CLI:'auto'},intervalMs:30,
    runFile:async(...args)=>{native.push(args);throw new Error('网页模式调用了外部命令');},
    fetchImpl:async(raw,init)=>{
      const u=new URL(raw),p=u.searchParams;
      calls.push({url:u,init});
      if(u.origin==='https://m701.music.126.net')return new Response('tone',{status:206,headers:{'Content-Type':'audio/mpeg'}});
      assert.equal(u.origin,'https://music.163.com');
      if(u.pathname==='/api/search/get/web'){
        if(p.get('type')==='100') return Response.json({code:200,result:{artists:ever.ar}});
        const songs=emptySearch?[]:p.get('s').toLowerCase().includes('ever') ?
          [{id:1,name:'ever be my love（粤语）（翻自 山田タマル）',artists:[{name:'别人'}]}]:
          [cover,original,{...original,id:7,name:'vice (slowed)'}];
        return Response.json({code:200,result:{songs}});
      }
      if(u.pathname==='/api/song/detail')
        return Response.json({code:200,songs:[{...cover,originCoverType:2},{...original,originCoverType:1}]});
      if(u.pathname==='/api/artist/top/song' && p.get('id')==='18248') return Response.json({code:200,songs:[ever]});
      if(u.pathname==='/api/song/enhance/player/url') return Response.json({code:200,data:[entry]});
      throw new Error('unknown host or route');
    }});
  const origin='http://127.0.0.1:'+await app.listen(0);
  t.after(async()=>{await app.close();await rm(dir,{force:true,recursive:true});});
  const cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
  async function request(route,body){
    const res=await fetch(origin+'/api/v1/'+route,{method:body?'POST':'GET',
      headers:{cookie,'content-type':'application/json','x-songbox-request':'1'},body:body&&JSON.stringify(body)});
    const result=await res.json();assert.ok(res.ok,result.error);return result;
  }
  const enabled=await request('connections/netease',{useWeb:true,useAsDefault:true});
  assert.equal(enabled.connections.netease.useWeb,true);
  const q=app.engine;
  const order=query=>q.accept({roomId:'1',text:'点歌 '+query,id:query}).seq;
  return {app,origin,cookie,q,order,calls,native,request};
}

test('网页模式单独查歌，补查歌手热门作品，原唱按弹幕顺序排队，取流只在队首进行',async t=>{
  const {q,order,calls,native,request,origin,cookie}=await fixture(t);
  const ids=['vice','Ever be my love 山田タマル','Ever be my love','vice Proof Nation'].map(order);
  await waitFor(()=>ids.every(s=>q.row(s).status==='ready'));
  assert.deepEqual(ids.map(s=>q.row(s).track.id),['2726109987','489970554','489970554','2726109987']);
  assert.equal(calls.some(c=>c.url.pathname.includes('player/url')),false);
  const {lease}=await request('local/claim',{clientId:'local'});
  await waitFor(()=>!!q.providers.get('local').job);
  const {job}=await request('local/poll',{lease});
  assert.equal(job.trackId,'2726109987');
  assert.equal(job.durationMs,88846);
  assert.match(job.url,/^\/media\/stream\//);
  assert.equal(await(await fetch(origin+job.url,{headers:{cookie}})).text(),'tone');
  assert.equal(calls.find(c=>c.url.pathname.includes('player/url')).url.searchParams.get('ids'),'[2726109987]');
  assert.ok(calls.every(c=>!new Headers(c.init.headers).has('cookie') && !new Headers(c.init.headers).has('authorization')));
  assert.equal(JSON.stringify([job,await request('state')]).includes('ephemeral'),false);
  assert.deepEqual(native,[]);
});
test('单曲搜索为空时按歌手补查，对另一位歌手的请求不串单',async t=>{
  const {request,calls}=await fixture(t,audio,true);
  const find=async query=>(await request('connections/netease/test',{query})).catalog.best;
  assert.equal((await find('Ever be my love 山田タマル'))?.id,'489970554');
  assert.equal(await find('Ever be my love 其他歌手'),undefined);
  assert.equal(calls.filter(c=>c.url.pathname==='/api/artist/top/song').length,1);
});
for(const [label,patch,reason] of [
  ['无播放权限',{code:-110,url:null},/会员.*-110/],
  ['试听',{freeTrialInfo:{start:0,end:30}},/试听/],
  ['时长不足',{time:30000},/时长|试听/],
  ['错误歌曲',{id:19},/不一致|不匹配/],
  ['外站',{url:'https://127.0.0.1/proxy'},/音频|地址/]
])test('网页接口拒绝'+label+'的音频，测试结果保留所选歌手，未向外站发请求',async t=>{
  const {request,calls,native}=await fixture(t,{...audio,...patch});
  const {catalog}=await request('connections/netease/test',{query:'vice'});
  assert.equal(catalog.source,'netease-web');
  assert.equal(catalog.authorized,null);
  assert.match(catalog.detail,/Proof Nation/);
  assert.match(catalog.detail,reason);
  assert.equal(calls.some(c=>c.url.hostname!=='music.163.com'),false);
  assert.equal(calls.some(c=>c.url.pathname.includes('/outer/')),false);
  assert.deepEqual(native,[]);
});
test('已授权的浏览器只收到曲目 ID 和一次性请求号，错单回报无效，切回原模式即停止使用网页',async t=>{
  const {origin,cookie,request,calls}=await fixture(t,{...audio,code:-110,url:null});
  const endpoint=origin.replace('http:','ws:')+'/api/v1/netease/browser';
  const denied=new WebSocket(endpoint,{origin});
  await new Promise((resolve,reject)=>{denied.once('error',resolve);denied.once('open',()=>reject(Error('未授权也接通')));});
  const ws=new WebSocket(endpoint,{headers:{cookie},origin});
  t.after(()=>ws.terminate());
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  const messages=[];
  ws.on('message',raw=>{
    const msg=JSON.parse(raw);
    messages.push(msg);
    ws.send(JSON.stringify({requestId:'not-this-attempt',entry:null}));
    ws.send(JSON.stringify({requestId:msg.requestId,entry:audio}));
  });
  const res=await request('connections/netease/test',{query:'vice'});
  assert.match(res.catalog.detail,/浏览器.*音频可访问/);
  assert.equal(messages.length,1);
  assert.deepEqual(Object.keys(messages[0]).sort(),['id','requestId']);
  assert.equal(messages[0].id,'2726109987');
  assert.equal(calls.some(c=>c.url.pathname.includes('player/url')),false);
  assert.equal(JSON.stringify([res,await request('state')]).includes('ephemeral'),false);
  await request('connections/netease',{useWeb:false});
  await waitFor(()=>ws.readyState===WebSocket.CLOSED);
  assert.equal((await request('state')).connections.netease.useWeb,false);
});
