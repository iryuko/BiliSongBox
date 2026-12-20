import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { generateKeyPairSync } from 'node:crypto';
import { createSongBox } from '../src/app.js';

async function fixture(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-connections-'));
  const captures = [];
  let app, origin, cookie;
  async function boot() {
    app = await createSongBox({
      dataDir: dir, env: {}, profile: 'live', ...options,
      makeAdapter: async (mode, opts) => {
        captures.push({mode, opts});
        return {start:async () => opts.onStatus({status:'connected'}), stop:async () => {}};
      },
    });
    origin = 'http://127.0.0.1:' + await app.listen(0);
    const page = await fetch(origin + '/console');
    cookie = page.headers.get('set-cookie').split(';')[0];
    await page.text();
  }
  await boot();
  t.after(async () => { await app.close(); await rm(dir, {recursive:true,force:true}); });
  const req = (route, body) => fetch(origin + '/api/v1/' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers:{cookie, 'Content-Type':'application/json','X-Songbox-Request':'1'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {req, captures, origin, restart: async () => { await app.close(); await boot(); }};
}

test('主播可按歌名添加以点歌开头的歌曲，旧接口仍能接收完整指令', async t => {
  const { req } = await fixture(t, {intervalMs:20, env:{BILISONGBOX_NCM_CLI:''}});
  await req('player/commands', { action:'pause', requestId:'pause-for-titles' });
  for (const [platform,url,title] of [
    ['netease','https://music.163.com/song?id=1001','点歌的人'],
    ['netease','https://music.163.com/song?id=1002','点歌 星光'],
    ['qqmusic','https://y.qq.com/n/ryqq_v2/songDetail/abcdef12345678','QQ Music'],
  ]) {
    const saved = await req('music/'+platform+'/catalog', {url,title,artist:'测试歌手'});
    assert.equal(saved.status,200, await saved.text());
  }
  const requests = [
    { query:'点歌的人 测试歌手' },
    { query:'点歌 星光', literal:true },
    { query:'QQ Music', literal:true },
    { query:'点歌 星轨' },
  ];
  for (const [i, body] of requests.entries()) {
    assert.equal((await req('queue', {...body, requestId:'title-'+i})).status,201);
  }
  let queue;
  for (let i=0; i<100; i++) {
    ({queue} = await (await req('state')).json());
    if (queue.length === 4 && queue.every(row => row.status === 'ready')) break;
    await new Promise(resolve => setTimeout(resolve,20));
  }
  assert.deepEqual(queue.map(r=>[r.query,r.provider,r.status]),[
    ['点歌的人 测试歌手','netease','ready'],['点歌 星光','netease','ready'],['QQ Music','qqmusic','ready'],['星轨','local','ready'],
  ]);
  for (const row of queue) {
    const preview = await (await req('music/search?q='+encodeURIComponent(row.query))).json();
    assert.equal(preview.provider, row.provider);
    assert.equal(preview.tracks[0].id, row.track.id);
  }
});

test('根地址导向扩展识别的控制台入口',async t=>{
  const {origin}=await fixture(t);
  const root=await fetch(origin+'/',{redirect:'manual'});
  assert.ok([302,307,308].includes(root.status));
  assert.equal(root.headers.get('location'),'/console');
});

test('独立测试工作区启动不会用正式环境的身份码重复开启同一官方场次', async t=>{
  const sample={BILI_ROOM_ID:'42',BILI_APP_ID:'11',BILI_ACCESS_KEY_ID:'test-id',BILI_ACCESS_KEY_SECRET:'test-secret',BILI_IDENTITY_CODE:'test-anchor'};
  const previous=Object.fromEntries(Object.keys(sample).map(key=>[key,process.env[key]]));
  Object.assign(process.env,sample);
  try {
    const {req,captures}=await fixture(t,{profile:'test',env:undefined});
    assert.equal(captures.length,0);
    const state=await (await req('state')).json();
    assert.equal(state.source.channels.openlive.status,'unconfigured');
    assert.equal(state.connections.openlive.hasIdentityCode,false);
  } finally {
    for (const [key,value] of Object.entries(previous)) {
      if (value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
});

test('控制台可在独立目录配置网易云随包工具，私钥不进入响应、状态或叠加页',async t=>{
  const {req,restart}=await fixture(t);
  const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}).toString();
  const marker=privateKey.split('\n')[1];
  const save=await req('connections/netease/credentials',{appId:'songbox-local-test',privateKey});
  assert.equal(save.status,200);
  const response=await save.text();
  assert.equal(JSON.parse(response).configured,true);
  assert.ok(!response.includes(marker));
  const bad=await req('connections/netease/credentials',{appId:'other',privateKey:'invalid'});
  assert.equal(bad.status,400);
  await restart();
  const stateText=await (await req('state')).text();
  assert.ok(!stateText.includes(marker));
  const p=JSON.parse(stateText).music.providers.find(p=>p.id==='netease');
  assert.equal(p.credentialAppId,'songbox-local-test');
  assert.equal(p.credentialsPending,true);
  assert.equal(p.test,null);
  assert.ok(!(await (await req('display')).text()).includes(marker));
});

test('保存音乐连接后旧查询结果不能替新凭据确认授权',async t=>{
  const entered=Promise.withResolvers(), finish=Promise.withResolvers();
  const fake={id:'qqmusic',label:'QQ 音乐',probe:async()=>({available:true}),
    async testConnection(query){entered.resolve();await finish.promise;return {query,catalog:{authorized:true}};}};
  const {req}=await fixture(t,{desktopProviders:[fake]});
  await req('connections/qqmusic',{apiKey:'test-old'});
  const pending=req('connections/qqmusic/test',{query:'测试'});
  await entered.promise;
  try { assert.equal((await req('connections/qqmusic',{apiKey:'test-new'})).status,200); }
  finally {finish.resolve();}
  assert.equal((await pending).status,409);
  const {music}=await (await req('state')).json();
  assert.equal(music.providers.find(p=>p.id==='qqmusic').test,null);
});

test('官方接入需要真实项目凭据，房号单独不能开启；通过设置保存后立即监听，重启可恢复且不回显密钥', async t => {
  const {req, captures, restart} = await fixture(t);
  assert.equal((await req('settings',{roomId:'1177'})).status,200);
  assert.equal(captures.length,0);
  const credentials = {appId:'10009',accessKeyId:'fake-developer-id',accessKeySecret:'secret-for-test',identityCode:'private-anchor-code'};
  const save = await req('connections/openlive',credentials);
  assert.equal(save.status,200);
  assert.equal(captures[0].mode,'openlive');
  assert.equal(captures[0].opts.identityCode, credentials.identityCode);
  for (const body of [await save.text(),await (await req('state')).text(),await (await req('display')).text()]) {
    for (const field of ['accessKeyId','accessKeySecret','identityCode']) assert.ok(!body.includes(credentials[field]));
  }
  // Editing one field keeps already configured secrets.
  assert.equal((await req('connections/openlive',{appId:'10010'})).status,200);
  await restart();
  assert.equal(captures.at(-1).opts.appId, '10010');
  assert.equal(captures.at(-1).opts.accessKeySecret, credentials.accessKeySecret);
  assert.equal((await (await req('state')).json()).connections.openlive.hasIdentityCode,true);
});

test('音乐连接可热更新和设为弹幕默认平台，检测分辨本地曲库和在线查歌；网页不能提交可执行路径', async t => {
  const {req,restart} = await fixture(t);
  const probe=await req('connections/qqmusic/test',{query:'晴天 周杰伦'});
  assert.equal(probe.status,200);
  assert.equal((await probe.json()).catalog.status,'not_configured');
  const save=await req('connections/qqmusic',{apiKey:'only-in-the-private-store',useAsDefault:true,dispatchEnabled:false});
  assert.equal(save.status,200);
  assert.ok(!(await save.text()).includes('only-in-the-private-store'));
  const bad=await req('connections/netease',{cliPath:'/tmp/any-program.js'});
  assert.equal(bad.status,400);
  await restart();
  const state=await (await req('state')).json();
  assert.equal(state.settings.defaultProvider,'qqmusic');
  assert.equal(state.connections.qqmusic.hasApiKey,true);
  assert.equal(state.music.providers.find(p=>p.id==='qqmusic').catalogSource,'qq-api');
  assert.equal(state.playing,null);
  assert.equal(state.queue.length,0);
});

test('HTTP 调整队列同步到展示页，重试同一次上移动作不会多移动',async t=>{
  const {req}=await fixture(t);
  await req('player/commands',{action:'pause',requestId:'pause-test'});
  const seqs=[];
  for (const [i,query] of ['星轨','雨后','星轨'].entries()){
    const r=await req('queue',{query,requestId:'manual-'+i});
    seqs.push((await r.json()).seq);
  }
  const move={direction:'up',expectedNeighborSeq:seqs[1],requestId:'move-once'};
  const path='queue/'+seqs[2]+'/move';
  assert.equal((await req(path,move)).status,200);
  assert.equal((await req(path,move)).status,200);
  const order=[seqs[0],seqs[2],seqs[1]];
  assert.deepEqual((await (await req('state')).json()).queue.map(r=>r.seq),order);
  assert.deepEqual((await (await req('display')).json()).queue.map(r=>r.seq),order);
});


test('授权地址必须预设，主播只授权当前房间，重启可续用，切换地址后不能带走旧身份码', async t=>{
  const env={BILISONGBOX_AUTH_ORIGIN:'https://auth.example.org', BILI_IDENTITY_CODE:'private-existing-code'};
  const {req,captures,restart}=await fixture(t,{env});
  const read=async()=> (await (await req('state')).json()).connections.openlive;
  const grant={roomId:'1177',authOrigin:env.BILISONGBOX_AUTH_ORIGIN,identityCode:'new-host-code'};
  await req('settings',{roomId:'1177'});
  assert.equal((await read()).authOrigin,'https://auth.example.org');
  assert.equal((await read()).hasIdentityCode,false);
  assert.equal((await req('connections/bilibili',{...grant,authOrigin:'https://other.example.org'})).status,400);
  assert.equal((await req('connections/bilibili',{...grant,identityCode:''})).status,400);
  assert.equal(captures.length,0);
  const response=await req('connections/bilibili',grant);
  assert.equal(response.status,200);
  assert.doesNotMatch(await response.text(),/new-host-code|private-existing-code/);
  assert.equal(captures[0].opts.authOrigin,'https://auth.example.org');
  assert.equal(captures[0].opts.identityCode,'new-host-code');
  assert.equal(captures[0].opts.accessKeySecret,undefined);
  await restart();
  assert.equal(captures.length,2);
  assert.equal((await read()).hasIdentityCode,true);
  await req('settings',{roomId:'1178'});
  assert.equal((await read()).hasIdentityCode,false);
  assert.equal(captures.length,2);
  env.BILISONGBOX_AUTH_ORIGIN='https://new.example.org';
  await restart();
  await req('settings',{roomId:'1177'});
  assert.equal((await read()).hasIdentityCode,false);
  assert.equal(captures.length,2);
  await req('connections/bilibili',{...grant,authOrigin:env.BILISONGBOX_AUTH_ORIGIN});
  assert.equal(captures.length,3);
  await req('connections/bilibili',{clearCredentials:true});
  await restart();
  assert.equal(captures.length,3);
  assert.equal((await read()).hasIdentityCode,false);
});

test('不允许把身份码发到非加密的远程授权地址，普通连接仍能保存',async t=>{
  const {req,captures}=await fixture(t,{env:{BILISONGBOX_AUTH_ORIGIN:'http://auth.example.org'}});
  assert.equal((await req('settings',{roomId:'123'})).status,200);
  const state=await (await req('state')).json();
  assert.equal(state.connections.openlive.authOrigin,'');
  assert.equal((await req('connections/bilibili',{identityCode:'dont-send',authOrigin:'http://auth.example.org'})).status,400);
  assert.equal(captures.length,0);
});
