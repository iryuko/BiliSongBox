import test from 'node:test';
import assert from 'node:assert/strict';
import {QueueEngine,matchTracks} from '../src/core/queue.js';
import {createDesktopProviders} from '../src/music/desktop.js';
import {webTracks} from '../src/music/desktop-catalog.js';

const song=(id,name,artist,other={})=>({id,name,artists:[{id:id+100,name:artist}],originCoverType:1,...other});
const single=song(11,'Hello','Adele');
const compound=song(12,'Hello Adele','Other Band');
const match=(query,...songs)=>matchTracks(query,webTracks(songs,{env:{}})).map(t=>t.id);

test('歌名与真实署名优先，书名号和双引号锁定整段英文，横线明确歌手',()=>{
  const pair=[compound,single];
  assert.equal(match('Hello Adele',...pair)[0],'11');
  for(const title of ['《Hello Adele》','“Hello Adele”','"Hello Adele"'])
    assert.deepEqual(match(title,...pair),['12'],title);
  assert.deepEqual(match('Hello - Adele',...pair),['11']);
  assert.deepEqual(match('《Hello》 Adele',...pair),['11']);
  assert.deepEqual(match('Hello - Adele',compound),[]);
  assert.deepEqual(match('《Hello Adele》 Other Band',...pair),['12']);
  assert.equal(match('Hello Adele',song(13,'Adele','Hello'),single)[0],'11');
  assert.equal(match('Hotel California',song(14,'Hotel California','Eagles'))[0],'14');
});

test('能按主标题找到带影视说明、合作署名的新歌，说明、翻唱和改版不能充当原曲',()=>{
  const ash=song(21,'Ash 灰烬（《白银之城》灰姑娘印象曲）','黄龄',{album:{publishTime:Date.now()}});
  for (const q of ['Ash 黄龄','灰烬 黄龄','Ash 灰烬 黄龄','Ash 灰烬'])
    assert.deepEqual(match(q,ash),['21'],q);
  assert.deepEqual(match('灰姑娘印象曲 黄龄',ash),[]);
  assert.deepEqual(match('Ash 其他人',ash),[]);
  assert.deepEqual(match('Go Easy Dua Lipa',song(22,'Go Easy (from GTAVI: The Album)','Dua Lipa')),['22']);
  for (const suffix of [' (Live)',' (Cover)',' (from THE FIRST TAKE)','（翻自 王菲）','（伴奏）',' (Remix)'])
    assert.deepEqual(match('Go Easy Dua Lipa',song(23,'Go Easy'+suffix,'Dua Lipa')),[],suffix);
  assert.deepEqual(match('我要飞 林一',song(24,'我要飞（动画《云》主题曲）','林一')),['24']);
  assert.deepEqual(match('我要飞 林一',song(25,'我要飞（未知版本）','林一')),[]);
});

test('歌手确切时允许短标题的一处错漏，不能拿没有署名的相近整句冒充',()=>{
  assert.equal(match('Helo Adele',compound,single)[0],'11');
  assert.equal(match('Lemno 米津玄师',song(31,'Lemon','米津玄師'))[0],'31');
  assert.deepEqual(match('起凤了 买辣椒也用券',song(32,'起风了','买辣椒也用券')),['32']);
  assert.deepEqual(match('起凤了',song(32,'起风了','买辣椒也用券')),[]);
  assert.deepEqual(match('Helo 其他歌手',single),[]);
  assert.deepEqual(match('Helo Adele',{...single,originCoverType:2}),[]);
  assert.deepEqual(match('Helo Adele',song(33,'Hello (Live)','Adele')),[]);
});

// Exercise provider, admission, queue state and operator verification together.
function setup(t,lookup,other=[],detail=s=>s) {
  const calls=[];
  const [provider,qq]=createDesktopProviders({builtin:true,env:{BILISONGBOX_NETEASE_WEB:'1'},fetchImpl:async(url,opts)=>{
    assert.equal(url.origin,'https://music.163.com');
    assert.equal(opts.credentials,'omit');
    const p=url.searchParams;
    calls.push([url.pathname,p.get('s'),p.get('type'),Number(p.get('offset'))]);
    if (url.pathname==='/api/search/get/web') {
      if (p.get('type')==='100') return Response.json({code:200,result:{artists:[]}});
      const result=lookup(p.get('s'),Number(p.get('offset')),Number(p.get('limit')));
      if (result.code) return Response.json(result);
      for(const s of result.songs||[]) byId.set(s.id,s);
      return Response.json({code:200,result});
    }
    if(url.pathname==='/api/song/detail') return Response.json({code:200,songs:
      JSON.parse(p.get('ids')).map(id=>byId.get(id)).filter(Boolean).map(detail)});
    throw Error('unexpected request');
  }});
  const byId=new Map();
  const q=new QueueEngine({dbPath:':memory:',providers:[provider,...other],builtin:true});
  q.pause();
  t.after(async()=>{await q.close();provider.close();qq.close();});
  async function order(query) {
    const {seq}=q.accept({roomId:'1',id:query,text:'点歌 '+query});
    for(let i=0;i<6;i++){
      await q.tick();
      await Promise.all([...q.searches.values()].map(job=>job.promise));
      if (q.row(seq).status!=='received') break;
    }
    return q.row(seq);
  }
  return {q,order,provider,calls};
}

test('整句只搜到同名上传时补查单词歌名，按歌手核对，书名号仍可点完整标题',async t=>{
  const {order,provider}=setup(t,term=>({songs:term.toLowerCase()==='hello'?[song(20,'Hello','Wrong'),single]:[compound]}));
  assert.equal((await order('Hello Adele')).track?.id,'11');
  assert.equal((await order('Hello - Adele')).track?.id,'11');
  assert.equal((await order('《Hello Adele》')).track?.id,'12');
  assert.equal((await provider.testConnection('Hello - Adele')).catalog.best?.id,'11');
  assert.equal((await provider.testConnection('《Hello Adele》')).catalog.best?.id,'12');
});

test('歌手打错一个字时保留排号并给主播确认，不能自动换歌手或静默丢单',async t=>{
  const original=song(41,'探清水河','张云雷');
  const {order,q,provider}=setup(t,()=>({songs:[{...original,id:42,originCoverType:2},original,song(43,'探清水河','李四')]}));
  const row=await order('探清水河 张云蕾');
  assert.equal(row.status,'choice');
  assert.deepEqual(row.candidates.map(x=>x.id),['41']);
  assert.equal(row.track,null);
  const {catalog}=await provider.testConnection('探清水河 张云蕾');
  assert.equal(catalog.best,undefined);
  assert.match(catalog.detail,/张云雷/);
  q.choose(row.seq,'41');
  assert.equal(q.row(row.seq).track.id,'41');
  assert.equal(q.row(row.seq).query,'探清水河 张云蕾');
  assert.equal((await order('探清水河 张云')).status,'failed');
  assert.equal((await order('探清水河 王菲')).status,'failed');
});

test('跨源查找先等准确结果，其他平台找不到时再显示原平台的近似歌手候选',async t=>{
  const local={id:'local',searchInBackground:true,async search(q){
    return q==='Hello Adlee'?[{id:'local-id',title:'Hello',artist:'Adlee'}]:[];
  }};
  const {order,q}=setup(t,()=>({songs:[single]}),[local]);
  assert.equal((await order('Hello Adlee')).track?.id,'local-id');
  const row=await order('Hello Adell');
  assert.equal(row.status,'choice');
  assert.equal(row.provider,'netease');
  assert.equal(row.candidates[0].id,'11');
  q.choose(row.seq,'11');
  assert.equal(q.row(row.seq).provider,'netease');
});

test('歌名加多词歌手未收录时只用歌名补查，搜索结果必须仍然符合原请求',async t=>{
  const recent=song(51,'New Horizon','Dawn Parade',{album:{publishTime:Date.now()}});
  const {order}=setup(t,term=>({songs:term.toLowerCase()==='new horizon'?[recent]:[song(52,'Not it','Dawn Parade')]}));
  assert.equal((await order('New Horizon Dawn Parade')).track?.id,'51');
  assert.equal((await order('New Horizon - Someone Else')).track,null);
});

test('首页未命中新歌时检查下一页，不因发行日为空或很新被丢弃',async t=>{
  const pool=[...Array.from({length:50},(_,i)=>song(101+i,'旧歌'+i,'乐队')),song(161,'远岸','新乐队')];
  const {order}=setup(t,(_,offset,limit)=>({songs:pool.slice(offset,offset+limit),songCount:pool.length}));
  assert.equal((await order('远岸')).track?.id,'161');
});

test('搜索限流不得继续补查或错误地显示为曲库没有歌曲',async t=>{
  const {provider,calls}=setup(t,()=>({code:406,msg:'操作频繁，请稍候再试'}));
  assert.equal((await provider.testConnection('New Horizon Dawn Parade')).catalog.status,'rate_limited');
  assert.equal(calls.length,1);
});

test('歌手错字和同名整句的模糊命中碰撞时不自动选错，候选剔除翻唱与现场版',async t=>{
  const {order}=setup(t,()=>({songs:[compound,single,song(13,'Hello (Live)','Adler')]}));
  const row=await order('Hello Adlee');
  assert.equal(row.status,'choice');
  assert.deepEqual(row.candidates.map(t=>t.id),['11']);
});

test('连字符指定的歌手不能被整段名称替代，首选精确结果不额外查歌',async t=>{
  const {order,calls}=setup(t,()=>({songs:[compound,single]}));
  assert.equal((await order('Hello - Adele')).track.id,'11');
  assert.equal(calls.filter(c=>c[2]==='1').length,1);
  assert.equal((await order('Hello - Nobody')).status,'failed');
});

test('单字改动能指向两首不同标题时需要主播选择，不按结果顺序盲播',async t=>{
  const {order}=setup(t,()=>({songs:[song(71,'雨后的风','甲乐队'),song(72,'雨后的云','甲乐队')]}));
  const row=await order('雨后的梦 甲乐队');
  assert.equal(row.status,'choice');
  assert.deepEqual(row.candidates.map(t=>t.id),['71','72']);
});

test('补查到的候选仍用详情过滤翻唱，不把标题不同的详情混入原单',async t=>{
  const {order}=setup(t,term=>({songs:term.toLowerCase()==='hello'?[single]:[]}),[],
    track=>({...track,originCoverType:2,artists:[{id:0,name:'Adele'}]}));
  assert.equal((await order('Hello - Adele')).track,null);
});

test('保留真实横线歌名，普通空格中同样完整的正向署名优先于颠倒署名',()=>{
  assert.equal(match('螺旋 - RASEN',song(81,'螺旋 - RASEN','9Lana'))[0],'81');
  assert.equal(match('Hello Adele',song(82,'Adele','Hello'),{...single,originCoverType:0})[0],'11');
});

test('两字中文歌名错一个字只给候选，不能臆测一字歌名或只凭歌手选歌',async t=>{
  const {order}=setup(t,()=>({songs:[song(83,'晴天','周杰伦'),song(84,'七里香','周杰伦')]}));
  const row=await order('晴夭 周杰伦');
  assert.equal(row.status,'choice');
  assert.deepEqual(row.candidates.map(t=>t.title),['晴天']);
  assert.equal((await order('晴 周杰伦')).status,'failed');
  assert.equal((await order('周杰伦')).status,'failed');
});

test('按网易云 ID 查未索引的新歌，核对返回 ID，纯数字歌名照常检索',async t=>{
  const paths=[];
  const [provider,qq]=createDesktopProviders({builtin:true,env:{BILISONGBOX_NETEASE_WEB:'1'},fetchImpl:async url=>{
    paths.push(url.pathname);
    if (url.pathname==='/api/song/detail') return Response.json({code:200,songs:[song(111,'新歌','新乐队')]});
    return Response.json({code:200,result:{songs:[song(112,'111','另一位')]}});
  }});
  const q=new QueueEngine({dbPath:':memory:',providers:[provider],builtin:true});
  q.pause();
  t.after(async()=>{await q.close();provider.close();qq.close();});
  const ask=async text=>{
    const {seq}=q.accept({roomId:'1',id:text,text:'点歌 网易云 '+text});
    await q.tick();
    await Promise.all([...q.searches.values()].map(job=>job.promise));
    return q.row(seq);
  };
  assert.equal((await ask('ID:111')).track?.id,'111');
  assert.equal((await ask('id：113')).track,null);
  assert.deepEqual(paths,['/api/song/detail','/api/song/detail']);
  assert.equal((await ask('111')).track?.id,'112');
  assert.equal((await provider.testConnection('ID:111')).catalog.best?.title,'新歌');
});

test('整段疑似错字也要核对标题，不能把不同歌手的近似上传直接播出',async t=>{
  const {order}=setup(t,term=>({songs:term.toLowerCase()==='hello'?[single]:[compound]}));
  const row=await order('Hello Adlee');
  assert.equal(row.status,'choice');
  assert.equal(row.candidates[0]?.id,'11');
  assert.equal(row.track,null);
});

test('输入全文恰好是另一首歌，但也像写错歌手时同时给出两个解释',async t=>{
  const upload=song(93,'Hello Adlee','Other Band');
  const {order}=setup(t,()=>({songs:[upload,single]}));
  const row=await order('Hello Adlee');
  assert.equal(row.status,'choice');
  assert.deepEqual(row.candidates.map(t=>t.id).sort(),['11','93']);
  assert.equal((await order('《Hello Adlee》')).track?.id,'93');
});

test('只有带多词歌手名的上传时，会按单词歌名找真正的署名',async t=>{
  const {order}=setup(t,term=>({songs:term.toLowerCase()==='hello'?
    [song(91,'Hello','Taylor Swift')]:[song(92,'Hello Taylor Swift','Other')]}));
  assert.equal((await order('Hello Taylor Swift')).track?.id,'91');
  assert.equal((await order('《Hello Taylor Swift》')).track?.id,'92');
});

test('相同错字距离的两首不同歌不会仅因一个有原唱标记而自动选定',async t=>{
  const {order}=setup(t,()=>({songs:[song(71,'雨后的风','甲乐队'),song(72,'雨后的云','甲乐队',{originCoverType:0})]}));
  assert.equal((await order('雨后的梦 甲乐队')).status,'choice');
});

test('点名歌手时不能只因题名一样便误播明确标注的现场专辑',()=>{
  assert.deepEqual(match('Hello Adele',{...single,album:{name:'Hello Live'}}),[]);
  assert.equal(match('Hello Adele',{...single,originCoverType:2})[0],'11');
});

test('跨源的整句模糊结果不会覆盖需要核对的歌手，无论平台先后',async t=>{
  const local={id:'local',searchInBackground:true,async search(){return [{id:'local-id',title:'Hello Adele',artist:'Other Band'}];}};
  const a=setup(t,()=>({songs:[single]}),[local]);
  const row=await a.order('Hello Adlee');
  assert.equal(row.status,'choice');
  assert.equal(row.provider,'netease');
  const qq={...local,id:'qqmusic'};
  const b=setup(t,()=>({songs:[single]}),[qq]);
  b.q.setSettings({defaultProvider:'qqmusic'});
  const other=await b.order('Hello Adlee');
  assert.equal(other.status,'choice');
  assert.equal(other.provider,'netease');
});

test('第一批仅有近似标题或无关记录时，补查精确标题不能漏掉同歌手的新作',async t=>{
  const {order}=setup(t,term=>({songs:term==='岸边的风'?[song(10,'岸边的风','黎云')]:[song(9,'岸边的云','黎云')]}));
  assert.equal((await order('岸边的风 - 黎云')).track?.id,'10');
  assert.equal((await order('《岸边的风》 黎云')).track?.id,'10');
  const other=setup(t,term=>({songs:term==='岸边的风'?[song(10,'岸边的风','黎云')]:[song(20,'无关','无关')]}));
  assert.equal((await other.order('岸边的风 黎云')).track?.id,'10');
});

test('celestial Koshidar 选中指定歌手，漏掉末字母只提示主播，不能改播同名歌',async t=>{
  const recent=song(3674954367,'celestial','Koshidar',{originCoverType:0,album:{name:'Celestial Goodbye',publishTime:1797523200000}});
  const other=song(1984892291,'Celestial','Ed Sheeran');
  const {order,q}=setup(t,term=>({songs:term==='celestial' ? [other] : [other,recent]}));
  for (const query of ['celestial Koshidar','celestial koshidar','celestial - Koshidar','Celestail Koshidar']) {
    const row=await order(query);
    assert.equal(row.track?.id,'3674954367',query);
    assert.equal(row.artist,'Koshidar');
  }
  const row=await order('celestial Koshida');
  assert.equal(row.status,'choice');
  assert.equal(row.track,null);
  assert.deepEqual(row.candidates.map(t=>t.id),['3674954367']);
  q.choose(row.seq,'3674954367');
  assert.equal(q.row(row.seq).artist,'Koshidar');
  assert.equal((await order('celestial Kosh')).status,'failed');
});

test('整句无结果时用一次补查覆盖第 61 位的同名新歌，错一个字母仍要确认',async t=>{
  const pool=Array.from({length:60},(_,i)=>song(100+i,'Celestial','Other '+i));
  pool.push(song(3674954367,'celestial','Koshidar',{originCoverType:0}));
  const {order,calls}=setup(t,(term,offset,limit)=>term==='celestial'
    ? {songs:pool.slice(offset,offset+limit),songCount:pool.length}
    : {songCount:0});
  const row=await order('celestial Koshider');
  assert.equal(row.status,'choice');
  assert.deepEqual(row.candidates.map(t=>t.id),['3674954367']);
  assert.deepEqual(calls.filter(c=>c[2]==='1').map(c=>c[1]),['celestial Koshider','celestial']);
});
