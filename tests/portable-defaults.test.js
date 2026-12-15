import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createSongBox} from '../src/app.js';

test('便携包首次启动默认网页版，保留已选 CLI、已保存目录和独立工作区设置',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'BiliSongBox 下载 测试 '));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  async function check(subdir,env={},save) {
    const app=await createSongBox({dataDir:path.join(dir,subdir),env,preferWeb:true});
    try {
      const origin='http://127.0.0.1:'+await app.listen(0);
      const cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
      const headers={cookie,origin,'content-type':'application/json','x-songbox-request':'1'};
      if (save) assert.ok((await fetch(origin+'/api/v1/connections/netease',
        {method:'POST',headers,body:JSON.stringify(save)})).ok);
      const state=await (await fetch(origin+'/api/v1/state',{headers})).json();
      return [state.connections.netease.useWeb,state.music.providers.find(p=>p.id==='netease').catalogSource];
    } finally { await app.close(); }
  }
  assert.deepEqual(await check('new'),[true,'netease-web']);
  await check('new',{},{useWeb:false,useCatalog:true});
  assert.deepEqual(await check('new'),[false,'netease-cli']);
  assert.deepEqual(await check('custom',{BILISONGBOX_NCM_CLI:'auto'}),[false,'netease-cli']);
  await check('legacy',{BILISONGBOX_NETEASE_WEB:'0'},{useCatalog:true});
  assert.deepEqual(await check('legacy'),[false,'netease-cli']);
  assert.deepEqual(await check('local',{BILISONGBOX_NCM_CLI:''}),[false,'local']);
});

test('下载新版后旧版仍占用端口，启动器明确提醒关闭旧版',async t=>{
  const {createServer}=await import('node:http');
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-launch-'));
  const old=createServer((_req,res)=>res.end(JSON.stringify({application:'BiliSongBox',alive:true,version:'0.1.0'})));
  t.after(async()=>{old.close();await rm(dir,{recursive:true,force:true});});
  old.listen(0,'127.0.0.1');
  await once(old,'listening');
  // Protect the user's browser even if the launcher regresses.
  const guard='import cp from "node:child_process";import {syncBuiltinESMExports} from "node:module";'+
    'cp.spawn=()=>{throw Error("unexpected browser launch")};syncBuiltinESMExports();';
  const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(guard),'src/server.js','--open'],{
    env:{...process.env,BILISONGBOX_DATA_DIR:dir,BILISONGBOX_PORT:String(old.address().port),BILISONGBOX_PROFILE:'test'}});
  let error='';
  child.stderr.on('data',chunk=>{error+=chunk;});
  assert.equal((await once(child,'close'))[0],1);
  assert.match(error,/关闭旧版/);
  assert.doesNotMatch(error,/unexpected browser launch/);
});
