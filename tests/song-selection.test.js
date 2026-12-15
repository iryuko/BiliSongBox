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
