import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {lookupQQ,desktopQQ} from '../src/music/qq-play.js';
import {qqReply} from './qq-play-fixture.js';

const mid='abcdef12345678';
test('QQ 只向固定接口核对一首歌曲，不给访客请求附带登录态，桌面会话只返回当前曲目的必要字段',async()=>{
  const calls=[];
  const fetchImpl=async(url,init)=>{
    const u=new URL(url),data=JSON.parse(u.searchParams.get('data'));
    calls.push([u.origin+u.pathname,init.credentials,init.redirect,data.play.param.songmid,
      data.info.param.song_mid,new Headers(init.headers).has('Authorization')]);
    return Response.json({...qqReply(),account:'private'});
  };
  const signal=AbortSignal.timeout(5000);
  for(const invalid of ['x',mid+'?id=x',[mid],12345678901234])assert.equal(await lookupQQ(invalid,fetchImpl,signal),null);
  assert.equal(calls.length,0);
  for (const session of [false,true]) {
    const entry=await lookupQQ(mid,fetchImpl,signal,session);
    assert.deepEqual(entry,{id:mid,durationMs:193000,url:'https://aqqmusic.tc.qq.com/C400003xkpNz1Voy77.m4a?vkey=only-in-memory'});
    assert.deepEqual(calls.at(-1),['https://u.y.qq.com/cgi-bin/musicu.fcg',session?'include':'omit','error',[mid],mid,false]);
  }
});

test('桌面在切歌、并发测试、关闭连接时隔离每一次 QQ 音频回报并释放监听',async()=>{
  const pipe=new EventEmitter(),asks=[];
  pipe.connected=true;
  pipe.send=message=>asks.push(message);
  const a=new AbortController(),b=new AbortController();
  const first=desktopQQ(pipe,mid,a.signal),second=desktopQQ(pipe,mid,b.signal);
  assert.notEqual(asks[0].requestId,asks[1].requestId);
  a.abort();
  await assert.rejects(first,{name:'AbortError'});
  pipe.emit('message',{...asks[0],type:'qq-audio',entry:'late'});
  pipe.emit('message',{...asks[1],type:'qq-audio',entry:'right'});
  assert.equal(await second,'right');
  const next=desktopQQ(pipe,mid,b.signal);
  pipe.emit('disconnect');
  assert.equal(await next,null);
  assert.equal(pipe.listenerCount('message'),0);
  assert.equal(pipe.listenerCount('disconnect'),0);
});
