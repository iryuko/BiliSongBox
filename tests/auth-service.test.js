import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {OpenLiveSource} from '../src/sources/openlive.js';
import {outbound} from '../src/sources/openlive-protocol.js';

const credentials={BILI_APP_ID:'9007199254740993',BILI_ACCESS_KEY_ID:'developer-id',BILI_ACCESS_KEY_SECRET:'developer-secret'};
const identity={roomId:'101',identityCode:'host-private'};
const payload={game_info:{game_id:'game-1'},anchor_info:{room_id:101,open_id:'anchor-1',uname:'omitted-user'},
  websocket_info:{auth_body:'official-auth-packet',wss_link:['wss://broadcast.bilibili.com/sub','wss://invalid.example.org/sub']}};
async function service(t,options={}) {
  const {createAuthService}=await import('../services/openlive.mjs');
  const calls=[];
  const host=createAuthService(credentials,{fetch:async(url,init)=>{
    calls.push({url,body:init.body,key:init.headers['x-bili-accesskeyid']});
    return Response.json({code:0,data:url.endsWith('/start')?payload:{}});
  },...options});
  const origin='http://127.0.0.1:'+await host.listen(0);
  t.after(()=>host.close());
  const request=(action,body,headers={})=>fetch(origin+'/v1/'+action,{
    method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
  });
  return {origin,calls,request,host};
}

test('仅凭主播身份码和授权站点即可启动，身份码只交给指定服务',async t=>{
  let sent;
  const input=new OpenLiveSource({...identity,authOrigin:'https://auth.example.org',onEvent(){}},{
    fetch:async(url,init)=>{sent={url,init};return Response.json({code:7007});},
  });
  t.after(()=>input.stop());
  await input.start();
  assert.equal(sent.url,'https://auth.example.org/v1/start');
  assert.deepEqual(JSON.parse(sent.init.body),identity);
  assert.equal(sent.init.redirect,'error');
  assert.throws(()=>new OpenLiveSource({...identity,authOrigin:'http://remote.example.org',onEvent(){}}));
});

test('经真实本地授权服务完成鉴权、礼物、项目心跳和结束，开发者凭据不传入点歌机',async t=>{
  const {origin,calls,host}=await service(t);
  const events=[],packets=[],statuses=[],requests=[];
  const ready=Promise.withResolvers();
  const input=new OpenLiveSource({...identity,authOrigin:origin,onEvent(){},onOfficial:e=>events.push(e),onStatus:x=>statuses.push(x)},{
    async fetch(url,init){ requests.push(init.body); return fetch(url,init); },
    projectHeartbeatMs:25,
    createWebSocket(url){
      const socket={readyState:1,send:message=>packets.push(message),close(){this.readyState=3;}};
      ready.resolve({socket,url});
      return socket;
    },
  });
  try {
    await input.start();
    const {socket,url}=await ready.promise;
    assert.equal(url,'wss://broadcast.bilibili.com/sub');
    socket.onopen();
    assert.equal(packets[0].subarray(16).toString(),'official-auth-packet');
    const frame=(op,data)=>socket.onmessage({data:outbound(op,JSON.stringify(data))});
    frame(8,{code:0});
    frame(5,{cmd:'LIVE_OPEN_PLATFORM_SEND_GIFT',data:{room_id:101,open_id:'viewer-1',msg_id:'gift-1',paid:true}});
    assert.equal(events[0].anchorId,'anchor-1');
    assert.equal(events[1].type,'gift');
    for(let i=0;i<60 && !statuses.some(s=>s.lastProjectAckAt);i++) await delay(10);
    assert.ok(statuses.some(s=>s.lastProjectAckAt));
    frame(5,{cmd:'LIVE_OPEN_PLATFORM_INTERACTION_END',data:{game_id:'game-1'}});
    for(let i=0;i<60 && statuses.at(-1).status!=='stopped';i++) await delay(10);
    assert.equal(statuses.at(-1).status,'stopped');
  } finally {await input.stop();await host.close();}
  assert.equal(calls[0].body,'{"code":"host-private","app_id":9007199254740993}');
  assert.equal(calls[0].key,'developer-id');
  assert.equal(calls[1].body,'{"game_id":"game-1"}');
  assert.equal(calls.at(-1).body,'{"app_id":9007199254740993,"game_id":"game-1"}');
  assert.doesNotMatch(JSON.stringify(statuses),/game-1|host-private|anchor-1|official-auth|developer-/);
  assert.doesNotMatch(requests.slice(1).join(),/game-1|host-private|developer-/);
});

test('拒绝任意签名、跨站提交、伪造场次和失效票据。错房后归还场次',async t=>{
  const {request,calls}=await service(t);
  assert.equal((await request('start',{...identity,app_id:13})).status,400);
  assert.equal((await request('start',identity,{origin:'https://other.example.org'})).status,403);
  assert.equal((await request('end',{game_id:'game-1'})).status,400);
  assert.equal((await request('sign',{})).status,404);
  assert.equal(calls.length,0);
  const wrong=await request('start',{...identity,roomId:'102'});
  assert.equal(wrong.status,409);
  assert.doesNotMatch(await wrong.text(),/game-1|official-auth|developer-/);
  assert.match(calls.at(-1).url,/\/end$/);
  const res=await request('start',identity);
  assert.equal(res.headers.get('cache-control'),'no-store');
  const granted=await res.json();
  assert.doesNotMatch(JSON.stringify(granted),/host-private|developer-|omitted-user|invalid\.example/);
  const ticket=granted.data.ticket;
  assert.match(ticket,/^[\w-]{43}$/);
  assert.equal((await request('heartbeat',{ticket:'X'.repeat(43)})).status,410);
  assert.equal((await request('end',{ticket})).status,200);
  assert.equal((await request('heartbeat',{ticket})).status,410);
  assert.equal(calls.length,4);
});

test('授权客户端掉线后自动关闭场次，服务正常退出也会释放剩余场次',async t=>{
  const {request,calls,host}=await service(t,{leaseMs:45});
  await request('start',identity);
  for(let i=0;i<60 && calls.length<2;i++) await delay(10);
  assert.match(calls[1].url,/\/end$/);
  await request('start',identity);
  await host.close();
  assert.match(calls[3].url,/\/end$/);
});
