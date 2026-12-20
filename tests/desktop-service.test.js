import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('desktop service announces the actual port and exits on IPC disconnect, including failure',async t=>{
  const home=await mkdtemp(path.join(tmpdir(),'songbox desktop '));
  const clients=[];
  t.after(async()=>{
    for (const c of clients) if(c.exitCode===null && !c.killed)c.kill();
    await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  });
  const start=async port=>{
    const c=fork(new URL('../src/server.js',import.meta.url),[],{
      silent:true,env:{...process.env,BILISONGBOX_DATA_DIR:home,BILISONGBOX_PORT:String(port),BILISONGBOX_DESKTOP_SMOKE:'1'},
    });
    clients.push(c);
    const exit=once(c,'exit');
    const [reply]=await once(c,'message',{signal:AbortSignal.timeout(6500)});
    return {c,reply,exit};
  };
  const first=await start(0);
  assert.equal(first.reply.type,'ready');
  assert.ok(first.reply.port>0);
  const res=await fetch('http://127.0.0.1:'+first.reply.port+'/api/v1/health');
  assert.equal((await res.json()).version,'0.2.2');
  const second=await start(0);
  assert.equal(second.reply.type,'error');
  assert.equal((await second.exit)[0],1);
  first.c.disconnect();
  assert.equal((await first.exit)[0],0);
  const third=await start(first.reply.port);
  assert.equal(third.reply.type,'ready');
  third.c.disconnect();
  assert.equal((await third.exit)[0],0);
});
