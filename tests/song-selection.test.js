import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueEngine, matchTracks } from '../src/core/queue.js';
import { createDesktopProviders } from '../src/music/desktop.js';

function record(originalId,name,artist,originCoverType,visible=true) {
  return {originalId,name,artists:[{name:artist,id:'artist-'+artist}],album:{name},duration:181946,
    visible,playFlag:visible,originCoverType};
}
function queue(t, search, artistSongs=[], dispatch=true) {
  const calls=[];
  const providers=createDesktopProviders({platform:'win32',env:{BILISONGBOX_NCM_CLI:'auto',BILISONGBOX_NETEASE_HANDOFF:dispatch?'1':'0'},
    runFile:async(_,args)=>{
      const [,group,command,...flags]=args;
      calls.push([group,command]);
      const data=group==='artist' && command==='songs' && flags.includes('--artistId=artist-山田タマル')
        ? artistSongs : {records:search(flags.find(v=>v.startsWith('--keyword='))?.split('=')[1])};
      return {stdout:JSON.stringify({code:200,data})};
    }});
  const engine=new QueueEngine({providers,dbPath:':memory:'});
  engine.pause();
  t.after(async()=>{await engine.close();providers.forEach(p=>p.close());});
  async function request(query) {
    const {seq}=engine.accept({id:query,text:'点歌 '+query,roomId:'1'});
    for(let i=0;i<6;i++){
      await engine.tick();
      await Promise.all([...engine.searches.values()].map(j=>j.promise));
      if(engine.row(seq).status!=='received')break;
    }
    return engine.row(seq);
  }
  return {request,calls,provider:providers[0]};
}
test('按原唱信息和平台顺序优先派发桌面版原曲，不能因 CLI 的可见性改选同名二创',async t=>{
  const {request}=queue(t,()=>[record(9,'又三郎','其他',0),record(2,'又三郎','翻唱',2),
    record(1850977722,'又三郎','ヨルシカ',1,false),record(1855953084,'又三郎','ヨルシカ',1,false)]);
  const row=await request('又三郎');
  assert.equal(row.track?.id,'1850977722');
  assert.equal(row.status,'ready');
  assert.equal(row.track.clientOnly,true);
  assert.equal((await request('又三郎 翻唱')).track.id,'2');
  assert.equal((await request('又三郎 未指定的歌手')).track,null);
});
test('歌名或歌名加作者都可从 CLI 艺人作品中精确补回，不能把翻自说明当成原曲',async t=>{
  const cover=record(1,'ever be my love（粤语）（翻自 山田タマル）','李星河',2,false);
  const {request,provider}=queue(t,q=>q.includes('山田')?[cover,record(2,'My Love','山田タマル',0,false)]:[cover],
    [record(489970554,'Ever be my love','山田タマル',1,false)]);
  for(const q of ['Ever be my love 山田タマル','Ever be my love']){
    const row=await request(q);
    assert.equal(row.track?.id,'489970554');
    assert.equal(row.artist,'山田タマル');
    assert.ok(!JSON.stringify(row).includes('artist-'));
  }
  const result=await provider.testConnection('Ever be my love 山田タマル');
  assert.equal(result.catalog.matched,1);
  assert.match(result.catalog.detail,/山田タマル/);
});
test('保留第 21 条以后的结果，拒绝未经指名的明确翻唱，指定歌手则保留',async t=>{
  const {request}=queue(t,()=>[...Array.from({length:25},(_,i)=>record(100+i,'前缀'+i,'某人',0)),
    record(150,'长夜','歌手',1),record(151,'清风','乐队',2)]);
  assert.equal((await request('长夜')).track?.id,'150');
  assert.notEqual((await request('清风')).status,'ready');
  assert.equal((await request('清风 乐队')).track?.id,'151');
});
test('标点、歌手顺序与版本词可以规范化，但不接受不相关的单词或歌手',()=>{
  const samples=[{title:'Ever be my love!',artist:'山田タマル',id:'1'},
    {title:'Ever be my love (Live)',artist:'山田タマル',id:'2'}];
  assert.equal(matchTracks('山田タマル Ever be my love',samples)[0]?.id,'1');
  assert.equal(matchTracks('Ever be my love live 山田タマル',samples)[0]?.id,'2');
  assert.deepEqual(matchTracks('Ever be my LOVE 别人',samples),[]);
  assert.deepEqual(matchTracks('Be my love',samples),[]);
});
test('优先完整原版，已登记的其他歌手和慢速版不覆盖原唱，歌手要有分隔符',()=>{
  const rows=[{provider:'netease',id:'1',title:'vice',artist:'其他歌手',registered:true},
    {provider:'netease',id:'2',title:'vice (slowed)',artist:'Proof Nation',originCoverType:1},
    {provider:'netease',id:'3',title:'vice',artist:'Proof Nation',originCoverType:1}];
  assert.deepEqual(matchTracks('vice',rows).map(t=>t.id),['3','1']);
  assert.deepEqual(matchTracks('vice slowed Proof Nation',rows).map(t=>t.id),['2']);
  assert.deepEqual(matchTracks('viceproofnation',rows),[]);
});

test('清水河优先补成平台前排一致的探清水河，指定歌手时精确匹配原请求',async t=>{
  const titles=[record(11,'探清水河','张云雷',1),record(12,'探清水河','曹云金',1),
    record(13,'探清水河','晓月老板',1),record(14,'探清水河 (Live)','其他歌手',1),
    record(15,'探清水河','翻唱',2),record(16,'清水河','杨恒',0)];
  const {request}=queue(t,()=>titles);
  const row=await request('清水河');
  assert.equal(row.track?.id,'11');
  assert.equal(row.track.corrected,true);
  assert.equal(row.query,'清水河');
  assert.equal(row.status,'ready');
  assert.equal((await request('清水河 曹云金')).track?.id,'12');
  assert.equal((await request('清水河 - 杨恒')).track?.id,'16');
  assert.equal((await request('清水河 错误歌手')).track,null);
});

test('补字、漏字和单个错字只在标题核对，歌手、版本、短词及专辑不得模糊匹配',()=>{
  const track={id:'a',title:'探清水河',artist:'张云雷',provider:'netease',originCoverType:1};
  const first=(query,rows=[track])=>matchTracks(query,rows)[0]?.id;
  for (const q of ['清水河','探清河','探青水河','探清河水','清水河 张云雷','张云雷 清水河','清水河 - 张云雷'])
    assert.equal(first(q),'a',q);
  for (const q of ['水河','探','探清水河 李','清水河 李','清水河 - 张云','清水河 张云蕾','清水河 Live'])
    assert.equal(first(q),undefined,q);
  const rejects=[{...track,originCoverType:2},{...track,album:'音乐会 Live'},{...track,title:'清水河 (DJ版)'},
    {...track,title:'无关',album:'清水河'},{...track,title:'清水河畔的故事'}];
  for(const row of rejects) assert.equal(first('清水河',[row]),undefined);
  assert.equal(first('清水河',[track,{...track,id:'exact',title:'清水河',originCoverType:0}]),'exact');
  assert.equal(first('清水河',[{...track,id:'similar',title:'清水湖畔'},track]),'a');
  const english={id:'en',title:'Hotel California',artist:'Eagles'};
  assert.equal(first('Hotel Californa Eagles',[english]),'en');
  assert.equal(first('Hotel California Eagle',[english]),undefined);
  assert.equal(first('vice',[{id:'v',title:'Voice'}]),undefined);
});

test('跨音源查歌时次选平台的完整歌名优先于首选平台的低置信补全，找不到更好的则沿用补全',async t=>{
  const providers=[
    {id:'netease',searchInBackground:true,async search(){return [{id:'first',title:'探清水河',artist:'张云雷'}];}},
    {id:'qqmusic',searchInBackground:true,async search(){return [{id:'second',title:'清水河',artist:'歌手'}];}},
    {id:'local',searchInBackground:true,async search(){return [];}},
  ];
  const q=new QueueEngine({dbPath:':memory:',providers,builtin:true});
  t.after(()=>q.close());
  q.pause();
  const ask=text=>q.accept({id:text,text:'点歌 '+text,roomId:'1'}).seq;
  const exact=ask('清水河'),corrected=ask('清水河 张云雷'),manual=ask('wy 清水河');
  for(let i=0;i<6;i++){
    await q.tick();
    await Promise.all([...q.searches.values()].map(j=>j.promise));
  }
  assert.deepEqual([exact,corrected,manual].map(seq=>q.row(seq).track?.id),['second','first','first']);
  assert.deepEqual([exact,corrected,manual].map(seq=>q.row(seq).provider),['qqmusic','netease','netease']);
});
