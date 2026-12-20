import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createSongBox} from '../src/app.js';

async function setup(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-qq-key-'));
  const calls=[];
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const fetchImpl=async(url,opts)=>{
    assert.equal(String(url),'https://a.y.qq.com/discover/search');
    const key=opts.headers.Authorization.slice(7);
    calls.push(key);
    if(key==='qmk-delayed') { entered.resolve();await release.promise; }
    if(key==='qmk-bad') return new Response('',{status:401});
    if(key==='qmk-limited')return Response.json({ret:429});
    return Response.json({songs:[],hasMore:false});
  };
  let service,origin,cookie;
  async function boot() {
    service=await createSongBox({dataDir:dir,env:{},preferWeb:true,fetchImpl});
    origin='http://127.0.0.1:'+await service.listen(0);
    cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
  }
  await boot();
  t.after(async()=>{release.resolve();await service.close();await rm(dir,{recursive:true,force:true});});
  const req=(route,body)=>fetch(origin+'/api/v1/'+route,{method:body?'POST':'GET',headers:{
    cookie,'Content-Type':'application/json','X-Songbox-Request':'1'},body:body?JSON.stringify(body):undefined});
  const link=apiKey=>req('connections/qqmusic',{apiKey,verifyKey:true});
  return {req,link,calls,entered,release,restart:async()=>{await service.close();await boot();}};
}

test('QQ 先验证再保存，授权错误或限流保留原连接，重启不回显密钥',async t=>{
  const {req,link,calls,restart}=await setup(t);
  const saved=await link('qmk-working');
  assert.equal(saved.status,200);
  assert.deepEqual(calls,['qmk-working']);
  assert.ok(!(await saved.text()).includes('qmk-'));
  for(const key of ['qmk-bad','qmk-limited']){
    const result=await link(key);
    assert.ok(!result.ok);
    assert.ok(!(await result.text()).includes('qmk-'));
  }
  await restart();
  const data=await (await req('state')).text();
  assert.ok(!data.includes('qmk-'));
  assert.equal(JSON.parse(data).connections.qqmusic.hasApiKey,true);
  assert.equal((await req('connections/qqmusic/test',{query:'晴る'})).status,200);
  assert.equal(calls.at(-1),'qmk-working');
  assert.ok(!(await (await req('display')).text()).includes('qmk-'));
});

test('迟到的验证不能覆盖另一窗口刚保存的新 Key', {timeout:8000},async t=>{
  const {req,link,calls,entered,release}=await setup(t);
  const pending=link('qmk-delayed');
  await Promise.race([entered.promise,pending.then(()=>assert.fail('没有等腾讯返回就保存'))]);
  try {assert.equal((await link('qmk-newer')).status,200);}finally{release.resolve();}
  assert.equal((await pending).status,409);
  assert.equal((await req('connections/qqmusic/test',{query:'晴る'})).status,200);
  assert.equal(calls.at(-1),'qmk-newer');
});

test('重启后能复核已保存的 Key，不需要把密钥传回网页',async t=>{
  const {req,link,calls,restart}=await setup(t);
  const recheck=()=>req('connections/qqmusic',{verifyKey:true});
  assert.equal((await recheck()).status,400);
  assert.ok((await link('qmk-stored')).ok);
  await restart();
  const status=async()=> (await (await req('state')).json()).music.providers.find(p=>p.id==='qqmusic').keyVerified;
  assert.equal(await status(),false);
  const result=await recheck();
  assert.ok(result.ok);
  assert.ok(!(await result.text()).includes('qmk-'));
  assert.deepEqual(calls,['qmk-stored','qmk-stored']);
  assert.equal(await status(),true);
});

test('误贴安装命令或空白内容不能提交腾讯也不能覆盖旧配置',async t=>{
  const {link,calls}=await setup(t);
  for(const input of ['npx skills add tencentmusic/qqmusic-skills -g','   ','https://example.test','qq\nnew']){
    const r=await link(input);
    assert.equal(r.status,400);
    assert.match(await r.text(),/Key/);
  }
  assert.deepEqual(calls,[]);
});

test('QQ 首次验证返回前手动保存查歌顺序，新连接可用但不能覆盖顺序，重启仍保留',async t=>{
  for (const defaultProvider of ['local','netease']) {
    const {req,entered,release,restart}=await setup(t);
    const pending=req('connections/qqmusic',{apiKey:'qmk-delayed',verifyKey:true,useAsDefault:true});
    await entered.promise;
    const saved=await req('settings',{defaultProvider});
    assert.ok(saved.ok);
    release.resolve();
    assert.ok((await pending).ok);
    await restart();
    const state=await (await req('state')).json();
    assert.equal(state.settings.defaultProvider,defaultProvider);
    assert.equal(state.music.orderSaved,true);
    assert.equal(state.connections.qqmusic.hasApiKey,true);
  }
});
