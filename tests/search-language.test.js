import test from 'node:test';
import assert from 'node:assert/strict';
import { matchTracks, QueueEngine } from '../src/core/queue.js';
import { webTracks } from '../src/music/desktop-catalog.js';
import { createDesktopProviders } from '../src/music/desktop.js';

const yoasobi={id:33927412,name:'YOASOBI'};
const original={id:536622304,name:'Lemon',artists:[{id:159300,name:'米津玄師'}],originCoverType:1};
const night={id:1409311773,name:'夜に駆ける',artists:[yoasobi],transNames:['向夜晚奔去'],originCoverType:1};
const band={id:12390232,name:'ヨルシカ'};
const song={id:1850977722,name:'又三郎',artists:[band],originCoverType:1};
const pick=(query,songs)=>matchTracks(query,webTracks(songs,{env:{},builtin:true}))[0]?.id;

const sirius={id:436147541,name:'シリウス',artists:[{id:16151,name:'藍井エイル'}],originCoverType:1};
const gomen={id:27902540,name:'ごめんね、いいコじゃいられない。',artists:[{id:17825,name:'沢井美空'}]};

test('日文曲名保留浊音和署名，中文姓氏写法仍须匹配完整歌手',()=>{
  const rows=webTracks([gomen],{env:{}});
  assert.equal(pick('ごめんね、いいコじゃいられない。',[gomen]),'27902540');
  assert.equal(pick('ごめんねいいコじゃいられない 沢井美空',[gomen]),'27902540');
  const chosen=matchTracks('ごめんね、いいコじゃいられない。 泽井美空',rows)[0];
  assert.equal(chosen?.id,'27902540');
  assert.equal(chosen.title,gomen.name);
  assert.equal(chosen.artist,'沢井美空');
  assert.equal(pick('澤井美空 - ごめんね,いいコじゃいられない.',[gomen]),'27902540');
  assert.equal(pick(gomen.name+' 泽井美咲',[gomen]),undefined);
  assert.equal(pick(gomen.name+' 泽井',[gomen]),undefined);
  assert.equal(pick('夜に駆ける 滨边美波',[{...night,artists:[{name:'浜辺美波'}]}]),'1409311773');
  assert.equal(pick('又三郎 广濑樱',[{...song,artists:[{name:'広瀬桜'}]}]),'1850977722');
  assert.equal(pick('又三郎 よるじか',[song]),undefined);
  assert.equal(pick('シリウス 藍井エイル',[{...sirius,id:3421418210,artists:[{name:'八木海莉'}]},sirius]),'436147541');
});

test('简繁、假名和重音只用于搜索，保留原始署名，不能用伴奏或近似歌手冒充',()=>{
  const karaoke={id:1444387266,name:'Lemon（伴奏）',artists:[{id:0,name:'米津玄师'}],originCoverType:2};
  const rows=webTracks([original,karaoke],{env:{}});
  const chosen=matchTracks('Lemon 米津玄师',rows)[0];
  assert.equal(chosen?.id,'536622304');
  assert.equal(chosen.artist,'米津玄師');
  assert.equal(pick('Lemon 米津玄师',[karaoke]),undefined);
  assert.equal(pick('Lemon 伴奏 米津玄师',[karaoke]),'1444387266');
  assert.equal(pick('又三郎 よるしか',[song]),'1850977722');
  assert.equal(pick('又三郎 よるじか',[song]),undefined);
  const film={id:2308549,name:'My Heart Will Go On',artists:[{id:50893,name:'Céline Dion'}]};
  assert.equal(pick('My Heart Will Go On Celine Dion',[film]),'2308549');
  assert.equal(pick('My Heart Will Go On Celine Don',[film]),undefined);
  assert.equal(pick('Celine Dion - My Heart Will Go On',[film]),'2308549');
  assert.equal(pick('Hotel California Eagle',[{id:5,name:'Hotel California',artists:[{name:'Eagles'}]}]),undefined);
});

test('接受网易云搜索、详情和艺人作品的译名，排除影视说明、翻自、版本和错误歌手',()=>{
  const idol={id:2034742057,name:'アイドル',artists:[yoasobi],transNames:['偶像'],alias:['TV动画《我推的孩子》片头曲']};
  assert.equal(pick('偶像 YOASOBI',[idol]),'2034742057');
  assert.equal(pick('向夜晚奔去',[night]),'1409311773');
  assert.equal(pick('向夜晚奔去 YOASOBI',[{...night,transNames:[],transName:'向夜晚奔去;'}]),'1409311773');
  assert.equal(pick('YOASOBI 向夜晚奔去',[{id:night.id,name:night.name,ar:[yoasobi],tns:['向夜晚奔去']}]),'1409311773');
  assert.equal(pick('向夜晚奔去 其他人',[night]),undefined);
  assert.equal(pick('TV动画《我推的孩子》片头曲',[idol]),undefined);
  assert.equal(pick('翻自 YOASOBI',[{...night,alias:['翻自 YOASOBI']}]),undefined);
  assert.equal(pick('偶像',[{...idol,name:'アイドル (Live)'}]),undefined);
  assert.equal(pick('偶像',[{...idol,name:'アイドル - From THE FIRST TAKE'}]),undefined);
  assert.equal(pick('偶像',[{...idol,originCoverType:2}]),undefined);
  assert.equal(pick('偶像',[idol,{...idol,name:'偶像',id:12}]),'12');
  assert.equal(pick('老人与海 ヨルシカ',[{...song,name:'老人と海',alia:['老人与海']}]),'1850977722');
});

test('合作曲和双语标题可按主标题点播，保留明确要求的版本和演唱者',()=>{
  const feat={id:1,name:'See You Again (feat. Charlie Puth)',artists:[{name:'Wiz Khalifa'},{name:'Charlie Puth'}]};
  const bilingual={id:2,name:'Where Life Blooms（花与生命之咏）',artists:[{name:'鸣潮先约电台'}]};
  const hyphen={id:3,name:'春が灯り - When Spring Glows',artists:original.artists};
  const tokyo={id:4,name:'unravel',artists:[{id:99,name:'TK from 凛として時雨'}]};
  assert.equal(pick('See You Again Wiz Khalifa',[feat]),'1');
  assert.equal(pick('See You Again Charlie Puth',[feat]),'1');
  assert.equal(pick('See You Again Adele',[feat]),undefined);
  assert.equal(pick('Where Life Blooms',[bilingual]),'2');
  assert.equal(pick('花与生命之咏 鸣潮先约电台',[bilingual]),'2');
  assert.equal(pick('When Spring Glows 米津玄师',[hyphen]),'3');
  assert.equal(pick('春が灯り',[hyphen]),'3');
  assert.equal(pick('unravel TK',[tokyo]),'4');
  assert.equal(pick('unravel T',[tokyo]),undefined);
  assert.equal(pick('unravel TK',[{...tokyo,name:'unravel (acoustic version)'}]),undefined);
  assert.equal(pick('unravel acoustic version TK',[{...tokyo,name:'unravel (acoustic version)'}]),'4');
  const bts={id:51,name:'Dynamite',artists:[{id:783124,name:'BTS (防弹少年团)'}]};
  const imposter={id:55,name:'Dynamite BTS',artists:[{id:10,name:'De Governor'}],originCoverType:1};
  assert.equal(pick('Dynamite BTS',[imposter,bts]),'51');
  assert.equal(pick('Dynamite 防弹少年团',[bts]),'51');
  assert.equal(pick('Dynamite BTS',[{...bts,name:'Dynamite (Live)'},imposter]),undefined);
});

function fixture(t,songs,artists=[],top=[],error,details=songs,briefDesc){
  const calls=[];
  const providers=createDesktopProviders({env:{BILISONGBOX_NETEASE_WEB:'1'},builtin:true,fetchImpl:async (url,opts)=>{
    const {pathname,searchParams:p}=url;
    assert.equal(opts.credentials,'omit');
    calls.push([pathname,p.get('s'),p.get('type'),p.get('id')]);
    if(error?.(calls.length))return Response.json({code:406,msg:'操作频繁，请稍候再试'});
    if(pathname==='/api/search/get/web'){
      if(p.get('type')==='100')return Response.json({code:200,result:{artists}});
      return Response.json({code:200,result:{songs:songs.map(({originCoverType,...r})=>r)}});
    }
    if(pathname==='/api/song/detail')return Response.json({code:200,songs:details.filter(s=>JSON.parse(p.get('ids')).includes(s.id))});
    if(pathname==='/api/artist/introduction' && p.get('id')==='159300')return Response.json({code:200,briefDesc});
    if(pathname==='/api/artist/top/song')return Response.json({code:200,songs:top});
    throw Error('unexpected URL');
  }});
  const q=new QueueEngine({dbPath:':memory:',providers,builtin:true});q.pause();
  t.after(async()=>{await q.close();providers.forEach(p=>p.close());});
  const request=async query=>{
    const {seq}=q.accept({id:query,roomId:'101',text:'点歌 '+query});
    for(let n=0;n<5;n++){
      await q.tick();
      await Promise.all([...q.searches.values()].map(s=>s.promise));
      if(q.row(seq).status!=='received')break;
    }
    return q.row(seq);
  };
  return {calls,request,provider:providers[0]};
}

test('弹幕点歌和连接测试在请求平台前统一半角片假名、浊音和全角空格',async t=>{
  const {request,calls,provider}=fixture(t,[sirius,gomen]);
  const row=await request('ｼﾘｳｽ');
  assert.equal(calls[0][1],'シリウス');
  assert.equal(row.track?.id,'436147541');
  assert.equal(row.track.title,'シリウス');
  const check=await provider.testConnection('こ\u3099めんね､いいｺじゃいられない｡　沢井美空');
  assert.equal(calls.filter(c=>c[2]==='1').at(-1)[1],gomen.name+' 沢井美空');
  assert.equal(check.catalog.best?.id,'27902540');
  assert.equal(check.catalog.best.title,gomen.name);
  await request('シリウス');
  assert.equal(calls.filter(c=>c[2]==='1').length,2);
  await provider.testConnection('ｶﾞｰﾙ LiSA');
  assert.equal(calls.filter(c=>c[2]==='1').at(-1)[1],'ガール LiSA');
});

test('歌手罗马字按艺人 ID 关联，优先于名字恰好等于别名的另一位歌手',async t=>{
  const artist={...band,alias:['Yorushika'],transNames:['夜鹿']};
  const {request,calls,provider}=fixture(t,[song],[artist,{id:121842697,name:'yorushika'}]);
  const row=await request('又三郎 Yorushika');
  assert.equal(row.track?.id,'1850977722');
  assert.equal(row.artist,'ヨルシカ');
  assert.equal(row.query,'又三郎 Yorushika');
  assert.equal(row.status,'ready');
  assert.equal(row.track.originCoverType,1);
  assert.equal(calls.filter(c=>c[0]==='/api/artist/top/song').length,0);
  assert.equal((await provider.testConnection('夜鹿 又三郎')).catalog.best?.id,'1850977722');
  assert.equal((await request('又三郎 其他人')).track,null);
});

test('只给同一艺人 ID 补充别名，艺人作品也须核对标题和演唱者',async t=>{
  const artist={...band,alias:['Yorushika']};
  const wrong={...song,id:44,artists:[{...band,id:77}]};
  const {request}=fixture(t,[wrong],[artist],[wrong,{id:32,name:'无关作品',ar:[band]}]);
  assert.equal((await request('又三郎 Yorushika')).track,null);
});

test('命中的相同查询短时复用目录，频繁操作有独立提示，失败不写缓存',async t=>{
  const {provider,calls}=fixture(t,[night],[],[],n=>n===1);
  const first=await provider.testConnection('夜に駆ける');
  assert.equal(first.catalog.status,'rate_limited');
  assert.match(first.catalog.detail,/频繁|限流/);
  assert.equal((await provider.testConnection('夜に駆ける')).catalog.best?.id,'1409311773');
  assert.equal((await provider.testConnection('夜に駆ける')).catalog.best?.id,'1409311773');
  assert.equal(calls.filter(c=>c[2]==='1').length,2);
});

test('弹幕里有完整带横线的歌名和歌手时，不能把副标题当歌手',()=>{
  const input={id:49,name:'螺旋 - RASEN',artists:[{name:'9Lana'}]};
  assert.equal(pick('螺旋 - RASEN 9Lana',[input]),'49');
  assert.equal(pick('螺旋 - RASEN 其他人',[input]),undefined);
  assert.equal(pick('螺旋 - RASEN - 9Lana',[input]),'49');
});

test('搜到冒名翻唱时按照详情里的原曲 ID 找回整首，仍能点名翻唱者',async t=>{
  const artist={id:53457899,name:'NewJeans'};
  const canonical={id:2008017517,name:'Ditto',artists:[artist],originCoverType:1};
  const upload={id:2758025627,name:'Ditto',artists:[{name:'NewJeans',id:0},{name:'DanielleMarsh',id:50445847}],
    originCoverType:2,originSongSimpleData:{songId:2008017517,name:'Ditto',artists:[artist]}};
  const {request,provider}=fixture(t,[upload],[],[],null,[upload,canonical]);
  assert.equal((await request('Ditto NewJeans')).track?.id,'2008017517');
  assert.equal((await request('Ditto DanielleMarsh')).track?.id,'2758025627');
  assert.equal((await provider.testConnection('Ditto')).catalog.best?.id,'2008017517');
});
test('未核对的原曲指针和 ID 为零的冒名署名不能替代指定原唱',async t=>{
  const artist={name:'NewJeans',id:53457899};
  const upload={id:11,name:'Ditto',artists:[{name:'NewJeans',id:0}],originCoverType:2,
    originSongSimpleData:{songId:12,name:'Ditto',artists:[artist]}};
  const wrong={id:12,name:'Ditto',artists:[{name:'NewJeans',id:999}],originCoverType:1};
  const {request}=fixture(t,[upload],[],[],null,[upload,wrong]);
  assert.equal((await request('Ditto NewJeans')).track,null);
});

test('艺人资料开头明确标有罗马字本名才允许换姓名顺序，不能从正文猜测歌手',async t=>{
  const bio='米津玄师（よねづ けんし，Yonezu Kenshi），曾与 Another Singer 同台';
  const {request,calls}=fixture(t,[original],original.artists,[],null,[original],bio);
  const row=await request('Lemon Kenshi Yonezu');
  assert.equal(row.track?.id,'536622304');
  assert.equal(row.artist,'米津玄師');
  assert.equal((await request('Lemon Another Singer')).track,null);
  assert.equal((await request('Lemon Kenshi Yonez')).track,null);
  assert.ok(!JSON.stringify(row).includes('Another Singer'));
  assert.ok(calls.some(c=>c[0]==='/api/artist/introduction' && c[3]==='159300'));
});
test('罗马字歌手补查只核对候选中已经署名的艺人',async t=>{
  const {request,calls}=fixture(t,[{...original,artists:[{name:'其他人',id:99}]}],original.artists,[],null,[original],'米津玄師（Yonezu Kenshi）');
  assert.equal((await request('Lemon Kenshi Yonezu')).track,null);
  assert.ok(!calls.some(c=>c[0]==='/api/artist/introduction'));
});
