import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {createSongBox} from '../src/app.js';

async function setup(t) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'bsb-audio-'));
  let app;
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});});
  async function start(){
    app=await createSongBox({profile:'test',env:{},dataDir});
    const origin='http://127.0.0.1:'+await app.listen(0);
    const cookie=(await fetch(origin+'/console')).headers.get('set-cookie').split(';')[0];
    const headers={cookie,origin,'content-type':'application/json','x-songbox-request':'1'};
    const post=(route,body={})=>fetch(origin+'/api/v1/'+route,{method:'POST',headers,body:JSON.stringify(body)});
    async function connect(role,key) {
      const socket=new WebSocket(origin.replace('http','ws')+'/api/v1/broadcast/'+role,
        {origin,headers:role==='send'?{cookie}:{}});
      await once(socket,'open');
      socket.send(key);
      return socket;
    }
    return {app,origin,headers,post,connect};
  }
  return start;
}

test('专用音频链接限点歌台生成，重启后可复用，来源页不获得控制权限',async t=>{
  const start=await setup(t);
  const {app,origin,post}=await start();
  const page=await fetch(origin+'/audio');
  assert.equal(page.status,200);
  assert.ok(!page.headers.get('set-cookie'));
  assert.equal((await fetch(origin+'/api/v1/broadcast/link',{method:'POST'})).status,403);
  const {key}=await (await post('broadcast/link')).json();
  assert.match(key,/^[a-zA-Z0-9_-]{43}$/);
  assert.ok(!(await (await fetch(origin+'/api/v1/display')).text()).includes(key));
  await app.close();
  const next=await start();
  assert.equal((await (await next.post('broadcast/link')).json()).key,key);
});

test('专用源只接受当前播放页，拒绝错误凭证和重复接收，断开后允许重新连接', {timeout:9000},async t=>{
  const {post,connect}=await (await setup(t))();
  const link=await post('broadcast/link');
  assert.equal(link.status,200);
  const {key}=await link.json();
  const {lease}=await (await post('local/claim',{clientId:'one'})).json();
  const bad=await connect('listen','x'.repeat(43));
  assert.equal((await once(bad,'close'))[0],1008);
  const wrong=await connect('send',key);
  assert.equal((await once(wrong,'close'))[0],1008);
  const tx=await connect('send',lease);
  assert.equal(String((await once(tx,'message'))[0]),'waiting');
  const rx=await connect('listen',key);
  rx.send('ready');
  assert.equal(String((await once(tx,'message'))[0]),'ready');
  const second=await connect('listen',key);
  assert.equal((await once(second,'close'))[0],1013);
  const block=Buffer.alloc(16384,12);
  tx.send(block);
  assert.deepEqual((await once(rx,'message'))[0],block);
  rx.send('signal');
  assert.equal(String((await once(tx,'message'))[0]),'signal');
  rx.close();
  assert.equal(String((await once(tx,'message'))[0]),'waiting');
  const next=await connect('listen',key);
  next.send('ready');
  assert.equal(String((await once(tx,'message'))[0]),'ready');
  tx.send(Buffer.alloc(13));
  assert.equal((await once(tx,'close'))[0],1008);
});
