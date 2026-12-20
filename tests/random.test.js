import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {RandomSongs} from '../src/music/random.js';
import {createSongBox} from '../src/app.js';

function song(id,name,extra={}) {
  return {id,name,artists:[{id:8,name:'乐队'+id}],album:{id:id+1000,name:'首张专辑',company:'唱片社',publishTime:1600000000000},duration:210000,
    originCoverType:1,status:0,fee:8,...extra};
}
const safe=[song(11,'甲曲'),song(12,'乙曲'),song(13,'丙曲'),song(14,'丁曲')];
const blocked=[song(21,'翻版',{originCoverType:2}),song(22,'DJ',{originCoverType:3}),
  song(23,'未知',{originCoverType:0}),song(24,'未标注',{originCoverType:undefined}),
  song(25,'甲曲 (Live)'),song(26,'甲曲 DJ版'),song(27,'甲曲 (伴奏)'),song(28,'片段',{duration:21000}),
  song(29,'已下架',{status:-1}),song(30,'甲曲 (加速版)'),song(31,'假名',{artists:[{name:'无人',id:0}]}),
  song(32,'片头',{duration:730000}),song(33,'有替代推荐',{noCopyrightRcmd:{type:1}})];

async function fixture(t,tracks=safe,{trials=1,discovery,search}={}) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'random-requests-'));
  const calls=[],lookups=[];
  let app,origin,cookie;
  async function start(){
    app=await createSongBox({dataDir,intervalMs:25,env:{BILI_ROOM_ID:'101',BILISONGBOX_NETEASE_WEB:'1'},
      fetchImpl:async (url,options)=>{
        const u=new URL(url);
        if(u.hostname==='m701.music.126.net') return new Response('tone',{status:206,headers:{'content-type':'audio/mpeg'}});
        if (u.hostname==='163cn.tv') {
          calls.push([u.href,options.credentials,options.redirect]);
          if (u.pathname==='/expired') return new Response('',{status:404});
          return Response.redirect(u.pathname==='/valid'
            ? 'https://y.music.163.com/m/playlist?app_version=9&id=888&userid=91'
            : 'https://invalid.example/playlist?id=123');
        }
        assert.equal(u.origin,'https://music.163.com');
        if (discovery && ['/api/playlist/highquality/list','/api/playlist/detail','/api/discovery/simiSong'].includes(u.pathname)) {
          calls.push({url:u,options});
          return Response.json({code:200,...await discovery(u.pathname,Number(u.searchParams.get('id')),u)});
        }
        if (u.pathname==='/api/playlist/highquality/list') return Response.json({code:200,playlists:[]});
        if(u.pathname==='/api/playlist/detail'){
          const id=Number(u.searchParams.get('id'));
          calls.push(id);
          assert.equal(options.credentials,'omit');
          assert.equal(options.redirect,'error');
          await wait(20);
          return Response.json({code:200,result:{id,name:id===3778678?'热歌榜':'主播的歌单',privacy:id===444?10:0,
            tracks:id===555?blocked:tracks}});
        }
        if(u.pathname==='/api/song/enhance/player/url'){
          const id=JSON.parse(u.searchParams.get('ids'))[0];
          lookups.push(id);
          return Response.json({code:200,data:[{id,code:200,time:210000,url:'https://m701.music.126.net/test',
            freeTrialInfo:lookups.length<=trials?{start:1,end:30}:null}]});
        }
        if (u.pathname==='/api/search/get/web') return Response.json({code:200,result:{
          songs:search ? await search() : [song(77,'随机'),song(78,'随机漫步')]}});
        if (u.pathname==='/api/song/detail') return Response.json({code:200,songs:[]});
        throw Error('意外请求 '+u.pathname);
      }});
    app.engine.pause();
    origin='http://127.0.0.1:'+await app.listen(0);
    cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
  }
  await start();
  t.after(async()=>{await app.close();await rm(dataDir,{force:true,recursive:true});});
  async function request(route,body,authorized=true) {
    const res=await fetch(origin+'/api/v1/'+route,{method:body?'POST':'GET',headers:{cookie:authorized?cookie:'',
      'content-type':'application/json','x-songbox-request':'1'},body:body&&JSON.stringify(body)});
    return {status:res.status,body:await res.json()};
  }
  const order=(id,text='点歌 随机',official=false)=>app.engine.accept({roomId:'101',id,userId:'viewer-'+id,
    username:'听众'+id,text,timestamp:Date.now()},null,{official});
  return {get q(){return app.engine;},calls,lookups,request,order,async restart(){await app.close();await start();}};
}
async function until(predicate){
  for(let n=0;n<120;n++){if(predicate())return;await wait(30);}
  assert.fail('未到达预期播放状态');
}

test('网易云分享短链预览、直接保存和重启只保留数字 ID，拒绝外站和失效链接',async t=>{
  const f=await fixture(t);
  const rule={source:'playlist',recent:5,playlistId:'分享歌单：车（慢） https://163cn.tv/valid (来自@网易云音乐)'};
  const preview=await f.request('random/preview',rule);
  assert.equal(preview.body.playlistId,'888');
  assert.deepEqual(f.calls,[['https://163cn.tv/valid','omit','manual'],888]);
  assert.equal((await f.request('random',{...rule,playlistId:'http://163cn.tv/valid'})).status,200);
  for (const playlistId of ['https://163cn.tv/foreign','https://163cn.tv/expired','https://163cn.tv.example/valid'])
    assert.equal((await f.request('random',{...rule,playlistId})).status,400);
  assert.equal(f.calls.length,5);
  for (const playlistId of ['“https://163cn.tv/valid”','分享歌单：车（慢） https://163cn.tv/valid（来自@网易云音乐）'])
    assert.equal((await f.request('random/preview',{...rule,playlistId})).body.playlistId,'888');
  await f.restart();
  assert.equal((await f.request('state')).body.random.playlistId,'888');
});

test('随机预览只用网易云原曲，过滤翻唱、片段、下架、变速和未标注版本，去重后不入队',async t=>{
  const f=await fixture(t,[...blocked,...safe,song(35,'甲 曲')]);
  const opt={source:'hot',recent:10};
  const result=await f.request('random/preview',opt);
  assert.equal(result.status,200);
  assert.equal(result.body.eligible,4);
  assert.equal(result.body.name,'热歌榜');
  assert.deepEqual(result.body.samples.map(t=>t.title),['甲曲','乙曲','丙曲','丁曲']);
  assert.equal(f.q.rows().length,0);
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.calls,[3778678]);
});

test('随机歌单只接受受支持的公开链接或数字 ID，校验失败不覆盖原规则，设置持久化',async t=>{
  const f=await fixture(t);
  const input={source:'playlist',playlistId:'https://music.163.com/#/playlist?id=888&userId=90',recent:5};
  assert.equal((await f.request('random',input,false)).status,403);
  for(const playlistId of ['https://invalid.example/playlist?id=123','https://music.163.com/song?id=123','../88','0','1&key=1'])
    assert.equal((await f.request('random',{...input,playlistId})).status,400);
  assert.equal((await f.request('random',{...input,recent:-1})).status,400);
  assert.equal(f.calls.length,0);
  assert.equal((await f.request('random',input)).status,200);
  for(const playlistId of ['444','555']) assert.equal((await f.request('random',{...input,playlistId})).status,422);
  await f.restart();
  const cfg=(await f.request('state')).body.random;
  assert.equal(cfg.source,'playlist');
  assert.equal(cfg.playlistId,'888');
  assert.equal(cfg.recent,5);
  f.order('1');
  await until(()=>f.q.rows()[0]?.status==='ready');
  assert.equal(f.calls.at(-1),888);
  assert.equal((await f.request('random',{source:'off',recent:10})).status,200);
  assert.ok(f.order('off').ignored);
  assert.equal(f.q.rows().length,1);
});

test('同一 ID 的随机和指定点歌共用可调额度，手动加歌不受该额度限制',async t=>{
  const f=await fixture(t);
  f.q.setSettings({perUserLimit:1});
  const request=(id,text)=>f.q.accept({id,roomId:'101',userId:'viewer',text});
  assert.ok(request('one','点歌 随机').seq);
  assert.ok(request('two','点歌 晴天').ignored);
  f.q.setSettings({perUserLimit:2});
  assert.ok(request('three','点歌 晴天').seq);
  assert.ok(request('four','点歌 随机').ignored);
  assert.ok(f.q.accept({id:'manual',roomId:'101',userId:'viewer',text:'点歌 随机'},null,{manual:true}).seq);
});

test('并发随机点歌共享曲目池，队列与刚播完的曲目不重抽，不把随机当作歌名',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('random',{source:'hot',recent:10})).status,200);
  const first=f.order('a');
  assert.equal(f.order('a').seq,first.seq);
  const second=f.order('b');
  await until(()=>f.q.rows().length===2 && f.q.rows().every(row=>row.status==='ready'));
  const rows=f.q.rows();
  assert.equal(new Set(rows.map(r=>r.track.id)).size,2);
  assert.ok(rows.every(r=>safe.some(s=>s.name===r.title)));
  assert.deepEqual(f.calls,[3778678]);
  assert.equal(f.lookups.length,0);
  assert.equal(f.q.row(second.seq).requestedBy,'听众b');
  f.q.setRow(first.seq,{status:'done'});
  f.order('c');f.order('d');
  await until(()=>f.q.rows().every(r=>r.status==='ready'));
  assert.equal(new Set([rows[0],...f.q.rows()].map(r=>r.title)).size,4);
  const normal=f.order('normal','点歌 随机漫步');
  await until(()=>f.q.row(normal.seq)?.status==='ready');
  assert.equal(f.q.row(normal.seq).title,'随机漫步');
});

test('前一条歌名加歌手还在检索时，先返回的随机歌单也不能抽中同曲',async t=>{
  const hello=song(11,'Hello',{artists:[{id:99,name:'Adele'}]});
  const pending=Promise.withResolvers();
  const f=await fixture(t,[hello],{search:()=>pending.promise});
  assert.equal((await f.request('random',{source:'playlist',playlistId:'123',recent:0})).status,200);
  const first=f.order('first','点歌 Hello Adele');
  const second=f.order('second');
  try {
    await until(()=>['ready','failed'].includes(f.q.row(second.seq)?.status));
    assert.equal(f.q.row(first.seq).status,'resolving');
    assert.equal(f.q.row(second.seq).status,'failed');
    assert.match(f.q.row(second.seq).reason,/已在队列/);
  } finally {
    pending.resolve([hello]);
  }
  await until(()=>f.q.row(first.seq).status==='ready');
  assert.equal(f.q.row(first.seq).track.id,'11');
});

test('待查歌只按完整歌名或歌名与歌手组合避重，尊重书名号和指定 ID',()=>{
  const songs=new RandomSongs({});
  const tracks=[
    {id:'11',provider:'netease',title:'Hello',artist:'Adele'},
    {id:'12',provider:'netease',title:'Hello Again',artist:'Adele'},
    {id:'13',provider:'netease',title:'Hello',artist:'Lionel Richie'},
    {id:'14',provider:'netease',title:'Hello Adele',artist:'其他歌手'},
  ];
  const available=(query,provider='netease')=>songs.available(tracks,[{query,provider}],[],[]).map(t=>t.id);
  assert.deepEqual(available('Hello - Adele'),['12','13','14']);
  assert.deepEqual(available('《Hello》 ADELE'),['12','13','14']);
  assert.deepEqual(available('Hello Lionel Richie'),['11','12','14']);
  assert.deepEqual(available('《Hello Adele》'),['11','12','13']);
  assert.deepEqual(available('id:11'),['12','13','14']);
  assert.deepEqual(available('id:11','qqmusic'),['11','12','13','14']);
});

test('付费模式先核验再抽歌，回执到达时自动重试，主播免费，展示页不公开歌单配置',async t=>{
  const f=await fixture(t);
  f.q.setSettings({giftMode:'lifetime'});
  assert.ok(f.order('forged').ignored);
  f.q.receiveOfficial({type:'verified',roomId:'101',anchorId:'owner'});
  assert.ok(f.order('paid','点歌 随机',true).waiting);
  assert.equal(f.calls.length,0);
  f.q.receiveOfficial({type:'gift',roomId:'101',data:{room_id:101,open_id:'viewer-paid',msg_id:'valid',
    paid:true,price:100,r_price:100,gift_num:3,uname:'听众paid',anchor_info:{open_id:'owner'},timestamp:Math.floor(Date.now()/1000)}});
  const host=await f.request('queue',{requestId:'host-1',query:'随机',literal:true});
  assert.equal(host.status,201);
  await until(()=>f.q.rows().length===2 && f.q.rows().every(row=>row.status==='ready'));
  const view=(await f.request('display')).body;
  assert.deepEqual(view.queue.map(r=>r.requestedBy),['听众paid','主播']);
  assert.ok(view.queue.every(r=>safe.some(s=>s.name===r.title)));
  assert.doesNotMatch(JSON.stringify(view),/playlistId|viewer-paid|credited/);
});

test('随机曲目只有试听时同一排号自动换曲，后续点歌保持原顺序且不提前取流',async t=>{
  const f=await fixture(t);
  const a=f.order('first'),b=f.order('next');
  await until(()=>f.q.rows().length===2 && f.q.rows().every(row=>row.status==='ready'));
  const old=f.q.row(a.seq).track.id,after=f.q.row(b.seq).track.id;
  await f.request('local/claim',{clientId:'test'});
  f.q.resume();
  await until(()=>!!f.q.providers.get('local').job);
  assert.equal(f.q.rows()[0].seq,a.seq);
  assert.equal(f.q.row(b.seq).track.id,after);
  assert.notEqual(f.q.row(a.seq).track.id,old);
  assert.deepEqual(f.lookups,[Number(old),Number(f.q.row(a.seq).track.id)]);
});

test('没有合格原曲时不放宽筛选，不弹人工选歌或暂停后面的正常请求',async t=>{
  const f=await fixture(t,blocked);
  const a=f.order('first');
  f.order('next','点歌 本地 星轨 SongBox');
  await until(()=>f.q.row(a.seq)?.status==='failed');
  assert.match(f.q.row(a.seq).reason,/原曲/);
  assert.equal(f.q.rows()[0].query,'星轨 SongBox');
  assert.equal(f.lookups.length,0);
});


test('访客优先普通曲目，已连接的账号可抽到会员曲目，试听失败后优先普通曲目',()=>{
  const member={id:'10',title:'甲曲'}, normal={id:'20',title:'乙曲'};
  const pool={tracks:[member,normal],memberIds:new Set([member.id])};
  const songs=new RandomSongs({});
  const blocked=[{provider:'netease',track:normal}];
  assert.equal(songs.pick(pool,blocked,[],[]).id,member.id);
  for (let i=0;i<40;i++) assert.equal(songs.pick(pool,[],[],[]).id,normal.id);
  songs.options.neteaseBrowser={peer:true};
  assert.equal(songs.pick(pool,blocked,[],[]).id,member.id);
  for (let i=0;i<40;i++) assert.equal(songs.pick(pool,[],[],['99']).id,normal.id);
});

test('歌单识别会员标记，重新检索保留原排号和随机设置',async t=>{
  const f=await fixture(t,[song(80,'付费曲',{fee:1}),safe[1]]);
  assert.equal((await f.request('random',{source:'hot',recent:10})).status,200);
  const pool=await f.q.providers.get('netease').randomSongs.pool(f.q.randomSettings());
  assert.deepEqual([...pool.memberIds],['80']);
  const {seq}=f.order('review');
  await until(()=>f.q.row(seq)?.status==='ready');
  assert.equal(f.q.row(seq).title,'乙曲');
  f.q.setRow(seq,{status:'received',track:null,retryAt:Date.now()+60000});
  f.q.retry(seq);
  await until(()=>f.q.row(seq)?.status==='ready');
  assert.equal(f.q.row(seq).title,'乙曲');
  assert.equal(f.q.row(seq).searchPlan.random.source,'hot');
});

test('连续试听最多尝试三首，三次均不重复，保留下一位观众的歌曲',async t=>{
  const f=await fixture(t,safe,{trials:3});
  const {seq}=f.order('first');
  const next=f.order('next','点歌 本地 星轨 SongBox');
  await f.request('local/claim',{clientId:'test'});
  f.q.resume();
  await until(()=>f.q.row(seq)?.status==='failed');
  assert.equal(f.lookups.length,3);
  assert.equal(new Set(f.lookups).size,3);
  assert.equal(f.q.rows()[0].seq,next.seq);
  assert.equal(f.q.paused,false);
});

test('随机歌曲已开始播放时发生错误，不重新抽歌占用下一个排号',async t=>{
  const f=await fixture(t,safe,{trials:0});
  const {seq}=f.order('started');
  const {lease}=(await f.request('local/claim',{clientId:'test'})).body;
  f.q.resume();
  const local=f.q.providers.get('local');
  await until(()=>!!local.job);
  const {attemptId,trackId}=local.job;
  for (const positionMs of [10,500]) {
    await f.request('local/report',{lease,attemptId,trackId,state:'playing',positionMs});
    await until(()=>f.q.row(seq)?.positionMs===positionMs);
  }
  assert.equal(f.q.row(seq).status,'playing');
  await f.request('local/report',{lease,attemptId,trackId,state:'error',positionMs:0});
  await until(()=>f.q.row(seq)?.status==='failed');
  assert.equal(f.lookups.length,1);
  assert.equal(f.q.rows().length,0);
});


const roam={source:'roam',recent:10};
const featured=(id,name,extra={})=>({id,name,highQuality:true,privacy:0,trackCount:80,
  subscribedCount:5000,tags:[name],...extra});
const detail=(id,tracks,extra={})=>({result:{id,name:'精选'+id,privacy:0,highQuality:true,tracks,...extra}});
const singer=(id,name,artist)=>song(id,name,{artists:[{id:artist,name:'歌手'+artist}]});

test('默认漫游自动换来源，只收公开精品与榜单里的合格原曲，预览不消耗排号',async t=>{
  const f=await fixture(t,[],{discovery:(route,id)=>{
    if (route.endsWith('/list')) return {playlists:[featured(45,'摇滚'),featured(46,'华语'),
      featured(47,'日语',{privacy:10}),featured(48,'民谣',{highQuality:false}),
      featured(49,'伴奏合集'),featured('https://example.org','假地址')]};
    if (id===45) return detail(45,[...blocked,singer(11,'出发',1),song(13,'清晨 ',{originCoverType:2}),
      song(14,'别名',{alias:['0.8x 慢放版']}),song(15,'单曲',{album:{id:0,name:'无资料'}}),
      song(16,'批量',{album:{id:477,name:'短视频热播合集',publishTime:1600000000000}}),
      song(17,'挂错',{originSongSimpleData:{songId:999}}),song(18,'十秒循环版'),
      song(19,'同人',{album:{id:568,name:'待发行',publishTime:0}})]);
    if (id===46) return detail(46,[singer(12,'远方',2),singer(11,'出发',1)]);
    return detail(id,[singer(21,'湖畔',3),singer(22,' 远 方',5)],{name:'高分榜',highQuality:false});
  }});
  assert.equal(f.q.randomSettings().source,'roam');
  assert.equal(f.calls.length,0);
  const result=await f.request('random/preview',roam);
  assert.equal(result.status,200);
  assert.deepEqual(result.body.samples.map(r=>r.title).sort(),['出发','湖畔','远方'].sort());
  assert.equal(result.body.eligible,3);
  assert.ok(result.body.samples.every(s=>s.source));
  assert.equal(f.q.rows().length,0);
  const count=f.calls.length;
  const ids=f.calls.map(c=>Number(c.url.searchParams.get('id')));
  assert.ok(ids.includes(45)&&ids.includes(46)&&ids.some(i=>i>1000));
  assert.ok(!ids.some(i=>[47,48,49,3778678].includes(i)));
  assert.ok(f.calls.every(c=>c.url.origin==='https://music.163.com' && c.options.credentials==='omit' && c.options.redirect==='error'));
  f.order('1');f.order('2');f.order('3');
  await until(()=>f.q.rows().length===3 && f.q.rows().every(r=>r.status==='ready'));
  assert.equal(new Set(f.q.rows().map(r=>r.title)).size,3);
  assert.equal(f.calls.length,count);
  assert.deepEqual(f.lookups,[]);
  assert.doesNotMatch(JSON.stringify((await f.request('display')).body),/精选45|roamSource|playlistId/);
});

test('漫游可从完整播完的主动点歌找相似作品，不采用跳过或自动抽取的歌，不发送观众资料',async t=>{
  const f=await fixture(t,[],{discovery:(path,id)=>{
    if (path.endsWith('simiSong')) return {songs:[singer(10,'已播',1),singer(33,'新发现',3),
      song(34,'无发行信息',{album:{name:'空白',id:234,publishTime:1600000000000}})]};
    if (path.endsWith('/list')) return {playlists:[]};
    return detail(id,[singer(11,'已跳过',4),singer(12,'已抽到',2)]);
  }});
  for(const [id,title,status,random] of [[10,'已播','done',false],[11,'已跳过','skipped',false],[12,'已抽到','done',true]]){
    const {seq}=f.order('user'+id,random?'点歌 随机':'点歌 随机漫步');
    f.q.setRow(seq,{status,provider:'netease',positionMs:200,attemptAt:Date.now()+id,
      track:{id:String(id),title,artist:'歌手'+id}});
  }
  await f.restart();
  f.calls.length=0;
  const {seq}=f.order('discovery');
  await until(()=>['ready','failed'].includes(f.q.row(seq)?.status));
  const row=f.q.row(seq);
  assert.equal(row.title,'新发现');
  assert.match(row.track.roamSource,/相似/);
  const similar=f.calls.filter(c=>c.url.pathname.endsWith('simiSong'));
  assert.deepEqual(similar.map(c=>c.url.searchParams.get('songid')),['10']);
  assert.doesNotMatch(decodeURIComponent(similar[0].url.search),/user|viewer|听众|已播|已跳过/);
});

test('漫游不因单路超时退回热榜；筛选后没有原曲时跳过，允许正常点歌',async t=>{
  const f=await fixture(t,[],{discovery:(route,id)=>{
    if (route.endsWith('/list')) throw Error('暂时无法连接');
    return detail(id,blocked);
  }});
  const pre=await f.request('random/preview',roam);
  assert.equal(pre.status,422);
  const {seq}=f.order('empty');
  const next=f.order('later','点歌 随机漫步');
  await until(()=>f.q.row(seq)?.status==='failed' && f.q.row(next.seq)?.status==='ready');
  assert.match(f.q.row(seq).reason,/原曲/);
  assert.equal(f.q.row(next.seq).title,'随机漫步');
  assert.ok(!f.calls.some(c=>c.url.searchParams.get('id')==='3778678'));
});

test('漫游优先未听过的歌并避开近期歌手，放宽避重也不重抽跳过的歌',async t=>{
  const f=await fixture(t,[],{discovery:(route,id)=>{
    if (route.endsWith('/list')) return {playlists:[featured(77,'民谣')]};
    if (id===77) return detail(77,[singer(70,'原来的歌',1),singer(71,'同歌手新歌',1),singer(72,'不同歌手',2),singer(73,'跳过',3)]);
    throw Error('榜单不可用');
  }});
  const rules={...roam,recent:0};
  const provider=f.q.providers.get('netease').randomSongs;
  const preview=await f.request('random/preview',rules);
  assert.equal(preview.status,200);
  const pool=await provider.pool(rules);
  const recent=[{provider:'netease',status:'done',track:{id:'70',artist:'歌手1',title:'原来的歌'}},
    {provider:'netease',status:'skipped',track:{id:'73',artist:'歌手3',title:'跳过'}}];
  for(let i=0;i<12;i++) assert.equal(provider.pick(pool,[],recent,[]).title,'不同歌手');
  assert.equal(provider.pick(pool,[],recent,['72']).title,'同歌手新歌');
  assert.throws(()=>provider.pick(pool,[],recent,['70','71','72']),/可播放/);
});


test('混合漫游跳过戏曲和纯器乐专题，保留歌名本身含 Live 的录音室歌曲',async t=>{
  const f=await fixture(t,[],{discovery:(route,id)=>{
    if (route.endsWith('/list')) return {playlists:[
      featured(51,'英伦摇滚',{tags:['欧美','摇滚']}),
      featured(52,'电影中的钢琴曲',{tags:['欧美','古典','钢琴']}),
      featured(53,'中国戏剧最高奖',{tags:['民族','经典']})]};
    if(id===51) return detail(id,[song(11,'Live Forever'),song(12,'星光 (Live in Osaka)'),song(13,'今日 [live]'),
      song(14,'Studio demo'),song(15,'Melody - Live'), song(16,'生命 (Live版)'),
      song(17,'明日 (TV ver.)'),song(18,'息もできない(TV Mix)'),song(19,'童年 - Short Version'),
      song(20,'流行', {alias:['TVサイズ']})]);
    throw Error('其他来源断开');
  }});
  const result=await f.request('random/preview',roam);
  assert.equal(result.status,200);
  assert.deepEqual(result.body.samples.map(r=>r.title),['Live Forever']);
  assert.ok(!f.calls.some(c=>['52','53'].includes(c.url.searchParams.get('id'))));
});

test('批量点歌优先避开队尾最近两首的来源，按主唱去重，即使合唱名单不同',()=>{
  const radio=new RandomSongs({});
  const track=(id,roamSource,artist)=>({id,title:id,artist,roamSource});
  const pool={roam:true,recent:10,memberIds:new Set(),tracks:[
    track('11','来源甲','同一个人 / 乙'),track('12','来源甲','新人'),
    track('13','来源乙','新歌手丙'),track('14','来源丙','新歌手丁')]};
  const active=[track('1','来源甲','同一个人 / 甲'),track('2','来源乙','另一人'),track('3','来源丙','听众')].map(track=>({provider:'netease',track}));
  assert.equal(radio.pick(pool,active,[],[]).id,'12');
});

test('漫游并发请求共享来源，缓存过期后在有其他选择时轮换所有来源',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,1)});
  const calls=[];
  const radio=new RandomSongs({env:{},fetchImpl:async url=>{
    const u=new URL(url);
    if(u.pathname.endsWith('/list')) return Response.json({code:200,playlists:Array.from({length:6},(_,i)=>featured(60+i,'流行'+i))});
    const id=Number(u.searchParams.get('id'));
    calls.push(id);
    return Response.json({code:200,...detail(id,[song(id,'出发'+id)])});
  }});
  const [a,b]=await Promise.all([radio.pool(roam),radio.pool(roam)]);
  assert.equal(calls.length,5);
  assert.equal(a.tracks.length,5);
  assert.deepEqual(a.tracks,b.tracks);
  t.mock.timers.tick(16*60*1000);
  const c=await radio.pool(roam);
  assert.equal(calls.length,10);
  assert.equal(new Set(calls).size,10);
  assert.equal(c.tracks.length,5);
});

test('访客待选新歌不足时提前轮换，连续请求只补一批，仍有歌时不反复取目录',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,9,10)});
  let times=0;
  const radio=new RandomSongs({env:{},fetchImpl:async url=>{
    const u=new URL(url), id=Number(u.searchParams.get('id'));
    if (u.pathname.endsWith('/list')) {
      times++;
      return Response.json({code:200,playlists:[featured(510+times,'华语')]});
    }
    if (id>1000) throw Error('榜单不可用');
    return Response.json({code:200,...detail(id,[singer(id,'新歌'+id,808),song(id+1000,'会员曲',{fee:1})])});
  }});
  const initial=await radio.pool(roam);
  assert.equal(initial.tracks[0].title,'新歌511');
  const recent=[{provider:'netease',track:initial.tracks[0],random:true,status:'done'}];
  t.mock.timers.tick(70000);
  const [a,b]=await Promise.all([radio.pool(roam,recent),radio.pool(roam,recent)]);
  assert.equal(radio.pick(a,[],recent,[]).title,'新歌512');
  assert.deepEqual(a.tracks,b.tracks);
  t.mock.timers.tick(65000);
  await radio.pool(roam,recent);
  assert.equal(times,2);
});

test('只剩会员新歌时，漫游首次尝试新歌，试听失败后仍可回到有权限的版本',()=>{
  const radio=new RandomSongs({});
  const heard={id:'70',title:'上次听过',artist:'熟悉歌手'},fresh={id:'71',title:'新歌',artist:'新人'};
  const pool={tracks:[heard,fresh],roam:true,recent:0,memberIds:new Set(['71'])};
  const history=[{provider:'netease',status:'done',track:heard}];
  assert.equal(radio.pick(pool,[],history,[]).id,'71');
  assert.equal(radio.pick(pool,[],history,['71']).id,'70');
});

test('随机避重和点歌使用同样的横线标题、繁简和假名匹配',()=>{
  const songs=new RandomSongs({});
  for(const [query,title,artist] of [
    ['螺旋 - RASEN','螺旋 - RASEN','9Lana'],
    ['螺旋 - RASEN 9Lana','螺旋 - RASEN','9Lana'],
    ['後來 劉若英','后来','刘若英'],
    ['しるし','シルシ','歌手'],
  ]) {
    const tracks=[{id:'1',provider:'netease',title,artist}];
    assert.deepEqual(songs.available(tracks,[{query,provider:'netease'}],[],[]),[],query);
  }
});
