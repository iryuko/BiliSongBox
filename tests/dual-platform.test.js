import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createSongBox} from '../src/app.js';
import {qqReply} from './qq-play-fixture.js';

const band='ヨルシカ';
const haru={id:2114614108,name:'晴る',artists:[{id:12390232,name:band}],originCoverType:1};
const qqHaru={songMid:'abcdef12345678',songName:'晴る',singerName:band};
const wrong={...haru,id:1387098936,name:'雨晴るる'};
const testEnv={BILISONGBOX_NETEASE_WEB:'1',BILISONGBOX_QQ_API_KEY:'test-qq-key'};

async function setup(t,{net=()=>[],qq=()=>[],audio=false,local,env=testEnv,playQQ,cdn,slowNet}={}) {
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-order-'));
  if (local) await copyFile(new URL('../media/星轨 - SongBox.wav',import.meta.url),path.join(dir,local+'.wav'));
  const calls=[],records=new Map();
  const fetchImpl=async(value,opts)=>{
    const u=new URL(value);
    if (u.hostname==='a.y.qq.com') {
      const {keyword,page}=JSON.parse(opts.body).params;
      calls.push(['qq',keyword]);
      return Response.json({songs:qq(keyword,page),hasMore:false});
    }
    assert.equal(opts.headers.Authorization,undefined);
    if (u.hostname==='u.y.qq.com') {
      const data=JSON.parse(u.searchParams.get('data'));
      calls.push(['qq-play',data.play.param.songmid[0]]);
      return Response.json(playQQ ? await playQQ(data,opts) : {code:0,play:{code:0,data:{midurlinfo:[]}}});
    }
    if (u.hostname==='aqqmusic.tc.qq.com') {
      calls.push(['cdn',u.protocol,opts.headers.range]);
      if (cdn) return cdn(u,opts);
      return new Response('tone',{status:206,headers:{'Content-Type':'audio/mp4'}});
    }
    if (u.pathname==='/api/search/get/web') {
      if (u.searchParams.get('type')==='100') return Response.json({code:200,result:{artists:[]}});
      const s=u.searchParams.get('s');
      calls.push(['wy',s]);
      const songs=net(s);
      for(const song of songs) records.set(song.id,song);
      return Response.json({code:200,result:{songs:songs.map(({originCoverType,...song})=>song),songCount:songs.length}});
    }
    if (u.pathname==='/api/song/detail') {
      const ids=JSON.parse(u.searchParams.get('ids'));
      return Response.json({code:200,songs:ids.map(id=>records.get(id)).filter(Boolean)});
    }
    if (u.pathname==='/api/song/enhance/player/url') {
      const [id]=JSON.parse(u.searchParams.get('ids'));
      calls.push(['audio',id]);
      if (slowNet) await new Promise((_,reject)=>{
        opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true});
      });
      const entry=audio?{id,code:200,url:'https://m701.music.126.net/clip.wav'}:{id,code:-110,fee:1};
      return Response.json({code:200,data:[entry]});
    }
    if (u.hostname==='m701.music.126.net') return new Response('tone',{status:206,headers:{'Content-Type':'audio/wav'}});
    throw Error('unexpected endpoint');
  };
  const service=await createSongBox({dataDir:dir,env:{...env},musicDir:dir,fetchImpl});
  const q=service.engine;
  q.pause();
  t.after(async()=>{await service.close();await rm(dir,{force:true,recursive:true});});
  let count=0;
  const order=async query=>{
    const {seq}=q.accept({id:String(++count),roomId:'1',text:'点歌 '+query});
    for(let i=0;i<8;i++){
      await q.tick();
      await Promise.all([...q.searches.values()].map(job=>job.promise));
      if(q.row(seq).status!=='received')break;
    }
    return q.row(seq);
  };
  const play=async seq=>{
    const player=q.providers.get('local');
    player.claim('test');
    q.resume();
    await q.tick();
    return {row:q.row(seq),job:player.job};
  };
  return {q,order,play,calls,service};
}

test('晴る 不写歌手能直接排原曲，网易云命中后不发 QQ 请求，取流只在队首',async t=>{
  const {order,calls,play}=await setup(t,{net:()=>[wrong,haru],qq:()=>[qqHaru],audio:true});
  const row=await order('晴る');
  assert.equal(row.artist,band);
  assert.deepEqual(calls,[['wy','晴る']]);
  const {job}=await play(row.seq);
  assert.equal(job?.trackId,'2114614108');
  assert.deepEqual(calls,[['wy','晴る'],['audio',2114614108]]);
});

test('日文引号和复制的零宽空格不妨碍短歌名，保留原弹幕，不接受相似长标题',async t=>{
  const {order}=await setup(t,{net:s=>s==='晴る'?[wrong,haru]:[wrong]});
  for(const query of ['晴る\u200b','「晴る」','『晴る』','「晴る」 ヨルシカ','晴\u2060る']) {
    const row=await order(query);
    assert.equal(row.track?.id,'2114614108',query);
    assert.equal(row.query,query);
  }
  assert.equal((await order('晴れ')).track,null);
});

test('日语歌仅返回同名翻唱时，核对详情后可用完整标题补查，不会改播翻唱',async t=>{
  const cover={...haru,artists:[{id:21,name:'其他歌手'}],id:52,originCoverType:2};
  const {order,calls}=await setup(t,{net:s=>s==='晴る'?[cover,wrong]:s==='「晴る」'?[haru]:[]});
  const row=await order('晴る');
  assert.equal(row.track?.id,'2114614108');
  assert.equal(row.provider,'netease');
  assert.equal(calls.length,2);
});

test('双平台普通点歌按网易云、QQ 顺序，指定 QQ 时独立查找，保持排号',async t=>{
  const {order,calls}=await setup(t,{net:()=>[wrong],qq:()=>[qqHaru]});
  const a=await order('晴る'),b=await order('qq 晴る');
  assert.equal(a.seq,1);
  assert.equal(b.seq,2);
  assert.deepEqual([a.provider,b.provider],['qqmusic','qqmusic']);
  assert.equal(a.track.id,qqHaru.songMid);
  assert.deepEqual(calls.map(c=>c[0]),['wy','wy','qq','qq']);
});

test('QQ 只有 Live 不能冒充原版，指定版本仍可点',async t=>{
  const {q,order}=await setup(t,{qq:()=>[{...qqHaru,songName:'晴る (Live)'}]});
  assert.equal((await order('QQ 晴る ヨルシカ')).track,null);
  assert.equal((await order('QQ 晴る (Live) ヨルシカ')).track?.id,qqHaru.songMid);
  const result=await q.providers.get('qqmusic').testConnection('晴る ヨルシカ');
  assert.equal(result.catalog.best,undefined);
});

test('网易云没音频时可核对 QQ 同歌手的官方页，不混淆搜索和播放状态',async t=>{
  const {order,calls,play}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru]});
  const first=await order('晴る');
  const {row,job}=await play(first.seq);
  assert.equal(row.status,'failed');
  assert.equal(row.track.id,'2114614108');
  assert.equal(row.track.qqUrl,'https://y.qq.com/n/ryqq_v2/songDetail/abcdef12345678');
  assert.match(row.reason,/会员.*QQ/);
  assert.equal(job,undefined);
  assert.ok(calls.some(([id])=>id==='qq'));
});
test('用户指定网易云时不补查 QQ，自动补查也不链接同名的其他歌手',async t=>{
  for(const query of ['网易云 晴る','晴る']) {
    const {order,calls,play}=await setup(t,{net:()=>[haru],qq:()=>[{...qqHaru,singerName:'另一位'}]});
    const {row}=await play((await order(query)).seq);
    assert.equal(row.status,'failed');
    assert.equal(row.track.qqUrl,undefined);
    assert.equal(calls.some(([id])=>id==='qq'),query==='晴る');
  }
});

test('QQ 命中后可按简繁一致的完整歌手名使用本地同曲，禁止仅按歌名换歌手',async t=>{
  const qq=()=>[{...qqHaru,songName:'Lemon',singerName:'米津玄师'}];
  const {order,play}=await setup(t,{qq,local:'Lemon - 米津玄師'});
  const {job}=await play((await order('Lemon')).seq);
  assert.equal(job?.trackId,qqHaru.songMid);
  assert.equal(job.source,'本地同曲');
  const no=await setup(t,{qq,local:'Lemon - 另外一位'});
  assert.equal((await no.play((await no.order('Lemon')).seq)).row.status,'failed');
});

test('未指定歌手时，超过 25 首同名翻唱也要核对详情才能选歌',async t=>{
  const covers=Array.from({length:26},(_,index)=>({...haru,id:100+index,
    artists:[{id:index+1,name:'其他歌手'+index}],originCoverType:2}));
  const {order}=await setup(t,{net:s=>s==='晴る'?covers:[haru]});
  assert.equal((await order('晴る')).track?.id,'2114614108');
});

test('本地同曲不能把多人署名合并成同拼写的个人，也不合并标题里的词',async t=>{
  for (const [name,singer,file] of [['晴る','A,B','晴る - AB'],['A B','歌手','AB - 歌手']]) {
    const {order,play}=await setup(t,{qq:()=>[{...qqHaru,songName:name,singerName:singer}],local:file});
    const {row,job}=await play((await order('QQ '+name)).seq);
    assert.equal(row.status,'failed',file);
    assert.equal(job,undefined);
  }
});

test('网易云拒绝后直接用 QQ 完整音频，保持队首、同源媒体、有效进度与播完回报',async t=>{
  const {order,play,q,calls,service}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],playQQ:()=>qqReply()});
  const first=await order('晴る');
  assert.deepEqual(calls,[['wy','晴る']]);
  const {row,job}=await play(first.seq);
  assert.equal(row.status,'starting',row.reason);
  assert.equal(job.trackId,'2114614108');
  assert.equal(job.source,'QQ 音乐');
  assert.equal(job.durationMs,193000);
  assert.equal(row.track.audioProvider,'qqmusic');
  assert.equal(job.url,'/media/stream/'+row.attemptId);
  assert.deepEqual(calls.slice(-2),[['qq-play',qqHaru.songMid],['cdn','https:','bytes=0-3']]);
  const origin='http://127.0.0.1:'+await service.listen(0);
  const cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
  const get=(path,headers={})=>fetch(origin+path,{headers:{cookie,...headers}});
  const display=await (await get('/api/v1/display')).json();
  assert.equal(display.playing.provider,'qqmusic');
  assert.doesNotMatch(JSON.stringify([await (await get('/api/v1/state')).json(),display,job,row]),/only-in-memory|test-qq-key|aqqmusic/);
  assert.equal((await fetch(origin+job.url)).status,403);
  const response=await get(job.url,{range:'bytes=10-13'});
  assert.equal(await response.text(),'tone');
  assert.deepEqual(calls.at(-1),['cdn','https:','bytes=10-13']);
  const local=q.providers.get('local');
  const report=async(state,positionMs)=>{
    local.report({lease:local.owner.lease,trackId:job.trackId,attemptId:row.attemptId,state,positionMs});
    await q.tick();
  };
  await report('playing',500);
  await report('playing',850);
  assert.equal(q.row(first.seq).status,'playing');
  await report('ended',193000);
  assert.equal(q.row(first.seq).status,'done');
  assert.equal((await get(job.url)).status,404);
});

test('直接点 QQ 优先尝试 QQ 音频，测试音源也查 QQ 且不派歌',async t=>{
  const {q,order,play,calls}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],audio:true,playQQ:()=>qqReply()});
  const result=await q.providers.get('qqmusic').testConnection('晴る');
  assert.equal(result.catalog.playable,true);
  assert.match(result.catalog.detail,/QQ 音乐.*音频可访问/);
  assert.equal(q.providers.get('local').job,undefined);
  const {job}=await play((await order('QQ 晴る')).seq);
  assert.equal(job.source,'QQ 音乐');
  assert.equal(job.trackId,qqHaru.songMid);
  assert.equal(calls.some(([id])=>id==='wy'),false);
});

test('QQ 取不到完整音频时继续用网易云同曲或本地，双平台受限时跳到下一首',async t=>{
  const xx=()=>{const j=qqReply();j.play.data.midurlinfo[0].result=104003;return j;};
  const a=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],audio:true,playQQ:xx});
  const {job}=await a.play((await a.order('QQ 晴る')).seq);
  assert.equal(job.source,'网易云网页访客');
  assert.ok(a.calls.some(([id])=>id==='qq-play'));
  const b=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],playQQ:xx,local:'晴る - ヨルシカ'});
  assert.equal((await b.play((await b.order('晴る')).seq)).job.source,'本地同曲');
  assert.ok(b.calls.some(([id])=>id==='qq-play'));
  const c=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],playQQ:xx});
  const song=await c.order('晴る'), next=await c.order('本地 星轨 SongBox');
  const {row}=await c.play(song.seq);
  assert.match(row.reason,/QQ 音乐.*完整音频/);
  assert.doesNotMatch(row.reason,/可打开/);
  assert.equal(row.status,'failed');
  await c.q.tick();
  assert.equal(c.q.row(next.seq).status,'starting');
});

test('拒绝错误 MID、试听、时长缺失、非音频和跨站重定向，禁止向任意主机发送媒体请求',async t=>{
  for(const change of [
    (p)=>{p.songmid='wrong123456789';},(p,i)=>{i.mid='wrong123456789';},
    (p,i)=>{i.interval=0;}, p=>{p.purl='';p.opi30surl=p.filename;},
    p=>{p.purl='//example.org/xx';},p=>{p.purl='RS02003xkpNz1Voy77.m4a';},
    (p,i,d)=>{d.sip=['https://aqqmusic.tc.qq.com.bad.example/'];},
    (p,i,d)=>{d.sip=['https://m701.music.126.net/'];}
  ]){
    const {order,play,calls}=await setup(t,{qq:()=>[qqHaru],playQQ:()=>{
      const j=qqReply(); change(j.play.data.midurlinfo[0],j.info.data.track_info,j.play.data);return j;}});
    assert.equal((await play((await order('QQ 晴る')).seq)).row.status,'failed');
    assert.ok(calls.some(([id])=>id==='qq-play'));
    assert.ok(!calls.some(([id])=>id==='cdn'));
  }
  for(const cdn of [()=>Response.redirect('https://m701.music.126.net/wrong'),()=>new Response('web')]){
    const {order,play,calls}=await setup(t,{qq:()=>[qqHaru],playQQ:()=>qqReply(),cdn});
    assert.equal((await play((await order('QQ 晴る')).seq)).row.status,'failed');
    assert.equal(calls.filter(([id])=>id==='cdn').length,1);
  }
});

test('QQ 补播正在取流时切歌，迟到结果不能重新派发', {timeout:5000}, async t=>{
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const {order,q,play,calls}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],playQQ:async()=>{
    entered.resolve();await gate.promise;return qqReply();}});
  const seq=(await order('晴る')).seq;
  const playing=play(seq);
  await Promise.race([entered.promise,playing.then(()=>assert.fail('未到 QQ 取流就结束'))]);
  try { await q.skip(q.row(seq).attemptId); } finally {gate.resolve();}
  const {row,job}=await playing;
  assert.equal(row.status,'skipped');
  assert.ok(!job);
  assert.ok(!calls.some(([id])=>id==='cdn'));
});

test('网易云等待超时仍给 QQ 同曲留出取流机会', {timeout:9500}, async t=>{
  const {order,play}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],slowNet:true,playQQ:()=>qqReply()});
  const {row,job}=await play((await order('晴る')).seq);
  assert.equal(job?.source,'QQ 音乐',row.reason);
});

test('QQ 同曲详情比原歌短时不能把试听当作全曲派发', async t=>{
  const {order,play,calls}=await setup(t,{net:()=>[{...haru,duration:193000}],qq:()=>[qqHaru],playQQ:()=>qqReply(qqHaru.songMid,30)});
  const first=await order('晴る');
  assert.equal(first.track.durationMs,193000);
  const {row,job}=await play(first.seq);
  assert.equal(row.status,'failed');
  assert.match(row.reason,/QQ 音乐.*完整音频/);
  assert.ok(!job);
  assert.ok(!calls.some(([id])=>id==='cdn'));
});

test('QQ 查歌无结果时说明仍和实际内置播放能力一致',async t=>{
  const {q}=await setup(t);
  const result=await q.providers.get('qqmusic').testConnection('晴る');
  assert.equal(result.catalog.matched,0);
  assert.doesNotMatch(result.desktop.detail,/只有详情页/);
});

test('网易云探测通过但播放前解码失败时，同一排号只换一次 QQ，旧播放凭据失效',async t=>{
  const {q,order,play,calls}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],audio:true,playQQ:()=>qqReply()});
  const first=await order('晴る');
  const {job}=await play(first.seq);
  assert.equal(job.source,'网易云网页访客');
  const player=q.providers.get('local');
  const failed=attemptId=>player.report({lease:player.owner.lease,trackId:job.trackId,attemptId,state:'error',positionMs:0});
  failed(job.attemptId);
  await q.tick();
  await q.tick();
  assert.equal(player.job?.source,'QQ 音乐');
  assert.notEqual(player.job.attemptId,job.attemptId);
  assert.equal(q.row(first.seq).attemptId,player.job.attemptId);
  assert.throws(()=>failed(job.attemptId),/过期/);
  failed(player.job.attemptId);
  await q.tick();
  await q.tick();
  assert.equal(q.row(first.seq).status,'failed');
  assert.equal(calls.filter(c=>c[0]==='audio').length,1);
  assert.equal(calls.filter(c=>c[0]==='qq-play').length,1);
});

test('已经播放过的网易云歌曲中途出错不从 QQ 重播',async t=>{
  const {q,order,play,calls}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],audio:true,playQQ:()=>qqReply()});
  const first=await order('晴る');
  const {job}=await play(first.seq);
  const player=q.providers.get('local');
  player.report({lease:player.owner.lease,trackId:job.trackId,attemptId:job.attemptId,state:'error',positionMs:31000});
  await q.tick();
  await q.tick();
  assert.equal(q.row(first.seq).status,'failed');
  assert.ok(!calls.some(c=>c[0]==='qq'));
});

test('合唱换源忽略署名分隔符旁的空格，保留完整歌手顺序和边界',async t=>{
  const net=()=>[{...haru,artists:[{id:1,name:'甲'},{id:2,name:'乙'}]}];
  for (const singerName of ['甲/乙','甲、乙','甲，乙','甲乙','甲/丙','乙/甲','甲']) {
    const qq=()=>[{...qqHaru,singerName}];
    const {order,play,calls}=await setup(t,{net,qq,playQQ:()=>qqReply()});
    const request=await order('晴る');
    assert.equal(request.artist,'甲 / 乙');
    const {job}=await play(request.seq);
    const allowed=['甲/乙','甲、乙','甲，乙'].includes(singerName);
    assert.equal(calls.some(([op])=>op==='qq-play'),allowed,singerName);
    assert.equal(job?.source,allowed?'QQ 音乐':undefined,singerName);
  }
});

test('主播明确选中的登记项只能播放指定 ID，拿不到音频时不替换为其他平台或同名本地文件',async t=>{
  for (const provider of ['qqmusic','netease']) {
    const id=provider==='qqmusic'?qqHaru.songMid:String(haru.id);
    const url=provider==='qqmusic'?'https://y.qq.com/n/ryqq_v2/songDetail/'+id:'https://music.163.com/song?id='+id;
    const {q,calls,play}=await setup(t,{net:()=>[haru],qq:()=>[qqHaru],local:'晴る - ヨルシカ',
      audio:provider==='qqmusic',playQQ:provider==='netease'?()=>qqReply():undefined});
    await q.providers.get(provider).addTrack({title:'晴る',artist:band,album:'现场版 Live',url});
    const {seq}=q.accept({id:'exact',roomId:'console'},null,
      {manual:true,provider,literalQuery:'晴る ヨルシカ',trackId:id});
    const {row,job}=await play(seq);
    assert.equal(row.status,'failed',provider);
    assert.equal(job,undefined);
    assert.match(row.reason,/指定.*版本/);
    assert.deepEqual(calls,provider==='qqmusic'?[['qq-play',id]]:[['audio',haru.id]]);
  }
});
