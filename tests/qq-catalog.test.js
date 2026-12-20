import assert from 'node:assert/strict';
import test from 'node:test';
import {checkCatalog,searchCatalog} from '../src/music/desktop-catalog.js';

function song(n,songName,singerName) {
  const songMid='QQ'+String(n).padStart(12,'0');
  return {songMid,songName,singerName,songH5Url:'https://i2.y.qq.com/a/song/'+songMid};
}
const haru=song(1,'晴る','ヨルシカ');
const other=song(2,'晴天','周杰伦');
const single=song(3,'Hello','Adele');
const upload=song(4,'Hello Adele','Other Band');

function catalog(reply) {
  const calls=[];
  const options={builtin:true,env:{BILISONGBOX_QQ_API_KEY:'test-qq-key'},fetchImpl:async(url,init)=>{
    assert.equal(String(url),'https://a.y.qq.com/discover/search');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,'Bearer test-qq-key');
    const {keyword,page,type}=JSON.parse(init.body).params;
    assert.equal(type,'0');
    calls.push([keyword,page]);
    return Response.json({traceId:'fixture',ts:1,hasMore:false,albums:null,playlists:null,
      mvs:null,radios:null,singers:null,...reply(keyword,page)});
  }};
  return {calls,check:query=>checkCatalog('qqmusic',query,[],options),
    search:(query,signal)=>searchCatalog('qqmusic',query,[],options,signal)};
}

test('QQ 保留第 26 首以后的正确单曲，已有准确结果就停止',async()=>{
  const before=Array.from({length:30},(_,i)=>song(100+i,'晴る (Live)','别的歌手'));
  const {check,calls}=catalog(()=>({songs:[...before,haru],hasMore:true}));
  const result=await check('晴る');
  assert.equal(result.best?.id,haru.songMid);
  assert.deepEqual(calls,[['晴る',0]]);
});

test('QQ 搜索无歌手的日文单曲时至多翻一页，按 MID 去重并校验详情链接',async()=>{
  const forged={...haru,songH5Url:'https://outside.invalid/song/'+haru.songMid};
  const mismatch={...haru,songH5Url:other.songH5Url};
  const {search,calls}=catalog((_,page)=>({songs:page?[other,haru]:[forged,mismatch,other],hasMore:true}));
  const result=await search('晴る');
  assert.deepEqual(result.map(t=>t.id),[other.songMid,haru.songMid]);
  assert.equal(result[1].url,'https://y.qq.com/n/ryqq_v2/songDetail/'+haru.songMid);
  assert.ok(!JSON.stringify(result).includes('test-qq-key'));
  assert.deepEqual(calls,[['晴る',0],['晴る',1]]);
});

test('QQ 整句命中别人的上传时补查歌名，书名号锁定整句，横线指定歌手',async()=>{
  const {check,calls}=catalog(term=>({songs:term==='Hello'?[single]:[upload]}));
  assert.equal((await check('Hello Adele')).best?.id,single.songMid);
  assert.equal((await check('《Hello Adele》')).best?.id,upload.songMid);
  assert.equal((await check('Hello - Adele')).best?.id,single.songMid);
  assert.deepEqual(calls,[['Hello Adele',0],['Hello',0],['Hello Adele',0],['Hello Adele',0],['Hello',0]]);
});

test('QQ 两页整句都未命中时只补查一次歌名，保留原始歌手限制',async()=>{
  const lookup=term=>({songs:term==='晴る'?[haru]:[other],hasMore:true});
  const {check,calls}=catalog(lookup);
  assert.equal((await check('晴る ヨルシカ')).best?.id,haru.songMid);
  assert.deepEqual(calls,[['晴る ヨルシカ',0],['晴る ヨルシカ',1],['晴る',0]]);
  const wrong=catalog(lookup);
  assert.equal((await wrong.check('晴る - 别人')).matched,0);
  assert.equal(wrong.calls.length,3);
});

test('QQ 整句无结果时补查多词歌名，仍可在补查中翻一页',async()=>{
  const target=song(5,'Love Story','Taylor Swift');
  const {check,calls}=catalog((term,page)=>term==='Love Story'
    ? {songs:page?[target]:[other],hasMore:true} : {songs:[]});
  assert.equal((await check('《Love Story》 Taylor Swift')).best?.id,target.songMid);
  assert.deepEqual(calls,[['Love Story Taylor Swift',0],['Love Story',0],['Love Story',1]]);
});

test('QQ 首批只有现场版或近似歌手时仍继续查找原曲',async()=>{
  for (const alternate of [song(6,'Hello (Live)','Adele'),song(7,'Hello','Adell')]) {
    const {check}=catalog(term=>({songs:term==='Hello'?[single]:[alternate]}));
    assert.equal((await check('Hello Adele')).best?.id,single.songMid);
  }
});

test('QQ 补查遭遇限流立即停止，不把服务错误报成查无此歌',async()=>{
  const {search,calls}=catalog((_,page)=>page?{ret:0,sub_ret:429,msg:'请求频繁'}:{songs:[other],hasMore:true});
  await assert.rejects(search('晴る ヨルシカ'),{code:'RATE_LIMIT'});
  assert.deepEqual(calls,[['晴る ヨルシカ',0],['晴る ヨルシカ',1]]);
});

test('QQ 不把网易云 ID 当成授权测试，纯数字歌名仍然可查',async()=>{
  const {check,calls}=catalog(()=>({songs:[song(8,'1984','乐队')]}));
  const result=await check('ID:1984');
  assert.equal(result.authorized,null);
  assert.equal(result.searchVerified,false);
  assert.match(result.detail,/网易云/);
  assert.equal((await check('1984')).best?.title,'1984');
  assert.deepEqual(calls,[['1984',0]]);
});

test('QQ 无整句结果时可按不同文字的分界补查多词歌名',async()=>{
  const original=song(9,'Pale Blue','米津玄師');
  const {check,calls}=catalog(term=>({songs:term==='Pale Blue'?[original]:[]}));
  assert.equal((await check('Pale Blue 米津玄师')).best?.id,original.songMid);
  assert.deepEqual(calls,[['Pale Blue 米津玄师',0],['Pale Blue',0]]);
});

test('QQ 请求中止后不发出后续查询',async()=>{
  const controller=new AbortController();
  const {search,calls}=catalog(()=>{
    controller.abort();
    return {songs:[other],hasMore:true};
  });
  await assert.rejects(search('晴る ヨルシカ',controller.signal),{name:'AbortError'});
  assert.deepEqual(calls,[['晴る ヨルシカ',0]]);
});

test('QQ 可选补查临时失败时保留先前的完整歌名，授权错误仍要报告',async()=>{
  const original=song(10,'Love Story','Taylor Swift');
  const attempt=ret=>catalog(term=>term==='Love Story'?{songs:[original]}:{ret,msg:'unavailable'});
  assert.equal((await attempt(-1).check('Love Story')).best?.id,original.songMid);
  assert.equal((await attempt(401).check('Love Story')).status,'login_required');
  assert.equal((await attempt(429).check('Love Story')).status,'rate_limited');
});
