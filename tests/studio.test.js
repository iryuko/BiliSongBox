import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createSongBox } from '../src/app.js';

const wav = await readFile(new URL('../media/星轨 - SongBox.wav',import.meta.url));
const file = '春日 - 小雨.wav';
async function studio(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(),'songbox-studio-'));
  let service, origin, cookie;
  async function start() {
    service = await createSongBox({dataDir,profile:'test',env:{BILI_ROOM_ID:'101'}});
    origin = 'http://127.0.0.1:' + await service.listen(0);
    cookie = (await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
  }
  t.after(async () => {await service?.close(); await rm(dataDir,{recursive:true,force:true});});
  await start();
  const get = async (route) => (await fetch(origin+'/api/v1/'+route,{headers:{cookie}})).json();
  const post = (route,data,headers={}) => fetch(origin+'/api/v1/'+route,{
    method:'POST', headers:{cookie,'Content-Type':'application/json','X-Songbox-Request':'1',...headers},
    body:Buffer.isBuffer(data) ? data : JSON.stringify(data),
  });
  const upload = (name=file,bytes=wav,headers={}) => post('library/import',bytes,{
    'Content-Type':'application/octet-stream','X-Songbox-Name':encodeURIComponent(name),...headers,
  });
  return {dataDir, get, post, upload, engine:service.engine,
    media:id=>fetch(origin+'/media/'+id,{headers:{cookie}}), async restart(){await service.close();await start();}};
}

test('每人上限只接受 1 至 200 的整数，重启保留，旧版请求不重置上限',async t=>{
  const {get,post,restart}=await studio(t);
  const rules={giftMode:'free',giftPrice:300};
  assert.equal((await get('state')).gifts.perUserLimit,3);
  assert.equal((await post('gifts',{...rules,perUserLimit:5},{cookie:''})).status,403);
  for(const perUserLimit of [1,200,5]) {
    const res=await post('gifts',{...rules,perUserLimit});
    assert.equal(res.status,200);
    assert.equal((await res.json()).gifts.perUserLimit,perUserLimit);
  }
  for(const perUserLimit of [0,-1,1.5,'4',null,201]) {
    assert.equal((await post('gifts',{...rules,giftPrice:600,perUserLimit})).status,400);
  }
  assert.equal((await get('state')).gifts.price,300);
  await post('gifts',rules);
  await post('settings',{roomId:'102'});
  await restart();
  assert.equal((await get('state')).gifts.perUserLimit,5);
  assert.doesNotMatch(JSON.stringify(await get('display')),/perUserLimit/);
});

test('gift rules require the private console, default to free, and never show the ledger on stream',async t=>{
  const {get,post,engine}=await studio(t);
  const rules={giftMode:'lifetime',giftPrice:300};
  assert.equal((await get('state')).gifts.mode,'free');
  assert.equal((await get('display')).giftRule,undefined);
  assert.equal((await post('gifts',rules,{cookie:''})).status,403);
  assert.equal((await post('gifts',{...rules,giftPrice:0})).status,400);
  assert.equal((await post('gifts',rules)).status,200);
  assert.deepEqual((await get('display')).giftRule,{mode:'lifetime',price:300,available:false,giftReceived:false});
  engine.receiveOfficial({type:'verified',roomId:'101',anchorId:'anchor'});
  engine.receiveOfficial({type:'gift',roomId:'101',data:{room_id:101,anchor_info:{open_id:'anchor'},
    open_id:'opaque-paid-id',uname:'私密礼物昵称',msg_id:'msg',paid:true,gift_num:3,price:100,r_price:100,
    timestamp:Math.floor(Date.now()/1000)}});
  assert.equal((await get('state')).gifts.accounts[0].credited,300);
  assert.doesNotMatch(JSON.stringify(await get('display')), /私密礼物昵称|opaque-paid-id|transactions|accounts/);
  assert.equal((await post('gifts/end',{})).status,404);
  assert.equal((await get('state')).gifts.unlockedCount,1);
});

test('local import validates real audio, requires same-origin POST, and rejects paths',async t=>{
  const {upload,post,dataDir,get} = await studio(t);
  for (const headers of [{cookie:''},{origin:'https://example.org'},{'X-Songbox-Request':'0'}])
    assert.equal((await upload(file,wav,headers)).status,403);
  assert.equal((await post('settings',wav,{'Content-Type':'application/octet-stream'})).status,403);
  for (const name of ['../evil.wav','C:\\evil.wav','a.html','x\n.wav']) assert.equal((await upload(name)).status,400);
  assert.equal((await upload(file,Buffer.from('fake audio'))).status,400);
  assert.equal((await upload('伪装.mp3',wav)).status,400);
  assert.equal((await get('state')).music.localTracks.some(x=>x.imported),false);
  assert.deepEqual(await readdir(path.join(dataDir,'test','library')),[]);
});

test('batch uploads persist metadata, de-duplicate by content, and only remove imported copies',async t=>{
  const {get,post,upload,media,restart,engine} = await studio(t);
  const first = await upload();
  assert.equal(first.status,201);
  const {track} = await first.json();
  assert.equal(track.title,'春日');
  assert.equal(track.artist,'小雨');
  assert.ok(track.durationMs>1000);
  assert.equal(track.imported,true);
  assert.ok((await (await upload('重复.wav')).json()).duplicate);
  assert.equal((await engine.providers.get('local').search('小雨'))[0].id,track.id);
  await restart();
  const tracks = (await get('state')).music.localTracks;
  assert.deepEqual(tracks.filter(x=>x.imported),[track]);
  assert.deepEqual(Buffer.from(await (await media(track.id)).arrayBuffer()),wav);
  assert.equal((await post('library/remove',{id:tracks.find(x=>!x.imported).id})).status,404);
  assert.equal((await post('library/remove',{id:track.id})).status,200);
  assert.equal((await media(track.id)).status,404);
  assert.equal((await upload()).status,201);
});

test('WAV INFO tags written as UTF-8 retain Chinese titles and artist names',async t=>{
  const {upload} = await studio(t);
  function chunk(tag, bytes) {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    return Buffer.concat([Buffer.from(tag),size,bytes,Buffer.alloc(bytes.length%2)]);
  }
  const tags = chunk('LIST',Buffer.concat([Buffer.from('INFO'),
    chunk('INAM',Buffer.from('春风\0')),chunk('IART',Buffer.from('小雨\0'))]));
  const tagged=Buffer.concat([wav,tags]);
  tagged.writeUInt32LE(tagged.length-8,4);
  const {track}=await (await upload('test.wav',tagged)).json();
  assert.equal(track.title,'春风');
  assert.equal(track.artist,'小雨');
});

test('concurrent imports keep one copy and refresh preserves a queued file until cancellation',async t=>{
  const {engine,post,upload,get}=await studio(t);
  const replies=await Promise.all([upload(),upload()]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,201]);
  const {track}=await replies[0].json();
  assert.equal((await post('library/refresh',{})).status,200);
  assert.deepEqual((await get('state')).music.localTracks.filter(x=>x.imported),[track]);
  engine.pause();
  const {seq}=await (await post('queue',{requestId:'local',query:'春日 小雨',provider:'local'})).json();
  for(let tick=0;tick<40 && !engine.row(seq)?.track;tick++) {
    await engine.tick();
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(engine.row(seq)?.track?.id,track.id);
  assert.equal((await post('library/remove',{id:track.id})).status,409);
  assert.equal((await post('queue/'+seq+'/cancel',{})).status,200);
  assert.equal((await post('library/remove',{id:track.id})).status,200);
});

test('本机可翻页搜索同名观众、区分累计门槛和免费资格，展示页不能获得明细',async t=>{
  const f=await studio(t);
  const {get,post,engine:q}=f;
  await post('gifts',{giftMode:'lifetime',giftPrice:300});
  q.receiveOfficial({type:'verified',roomId:'101',anchorId:'host-opaque'});
  for (let i=0;i<24;i++) {
    q.receiveOfficial({type:'gift',roomId:'101',data:{room_id:101,anchor_info:{open_id:'host-opaque'},
      open_id:'sensitive-id-'+i,uname:i<2?'听众_A':'其他'+i,msg_id:'msg-'+i,paid:true,
      gift_num:i===0?1:3,price:100,r_price:100,timestamp:Math.floor(Date.now()/1000)}});
  }
  const first=await get('gifts/accounts');
  assert.equal(first.total,24);
  assert.equal(first.accounts.length,20);
  assert.equal((await get('gifts/accounts?page=2')).accounts.length,4);
  const search=()=>get('gifts/accounts?q='+encodeURIComponent('听众_a'));
  const found=await search();
  assert.equal(found.total,2);
  assert.equal(new Set(found.accounts.map(a=>a.tag)).size,2);
  const partial=found.accounts.find(row=>!row.unlocked);
  assert.equal(partial.credited,100);
  assert.equal(partial.remaining,200);
  assert.equal(partial.allowed,false);
  assert.equal(found.accounts.find(row=>row.unlocked).allowed,true);
  assert.doesNotMatch(JSON.stringify(found),/sensitive-id|host-opaque/);
  assert.equal((await get('gifts/accounts?filter=unlocked')).total,23);
  assert.equal((await get('gifts/accounts?q=%25')).total,0);
  const event={id:'order',roomId:'101',username:'新观众',userId:'another',text:'点歌 星轨',timestamp:Date.now()};
  q.accept(event,null,{official:true});
  assert.equal((await get('gifts/accounts?filter=locked')).total,2);
  assert.equal((await get('gifts/accounts?q=新观众')).accounts[0].credited,0);
  await post('gifts',{giftMode:'free',giftPrice:300});
  assert.ok((await search()).accounts.every(row=>row.allowed));
  assert.doesNotMatch(JSON.stringify(await get('display')),/听众_A|sensitive-id|新观众|credited/);
  await f.restart();
  assert.deepEqual((await search()).accounts.map(a=>a.tag),found.accounts.map(a=>a.tag));
  await post('settings',{roomId:'202'});
  assert.equal((await search()).total,0);
});

test('歌单不透明度仅允许点歌台保存 0 至 100 的整数，展示端只读，重启后保留',async t=>{
  const {get,post,restart}=await studio(t);
  const save=(opacity,headers)=>post('overlay/opacity',{opacity},headers);
  assert.equal((await save(50,{cookie:''})).status,403);
  assert.equal((await save(25,{'X-Songbox-Request':''})).status,403);
  assert.equal((await save(35)).status,200);
  for(const invalid of [-1,101,'70',null,5.5,false,{},undefined]) {
    assert.equal((await save(invalid)).status,400);
    assert.equal((await get('display')).overlayOpacity,35);
  }
  for(const opacity of [0,100,62]){
    assert.equal((await save(opacity)).status,200);
    await restart();
    assert.equal((await get('state')).overlayOpacity,opacity);
    assert.equal((await get('display')).overlayOpacity,opacity);
    assert.equal((await get('state')).settings.roomId,'101');
  }
});
