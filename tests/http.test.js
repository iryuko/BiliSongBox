import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { get as httpGet } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function harness(t) {
  const mod = await import('../src/app.js').catch((err) => {
    if (err.code === 'ERR_MODULE_NOT_FOUND' && err.message.includes('/src/app.js')) return {};
    throw err;
  });
  assert.equal(typeof mod.createSongBox, 'function', '需要可启动的本机 HTTP 服务');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'songbox-http-'));
  const options = { dataDir, profile: 'test', desktopProviders: [], intervalMs: 20 };
  const app = await mod.createSongBox(options);
  let port;
  try {
    port = await app.listen(0);
  } catch (err) {
    await app.close();
    throw err;
  }
  t.after(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + port;
  const html = await fetch(origin + '/console');
  const cookie = html.headers.get('set-cookie')?.split(';')[0];
  const request = (method, url, body, headers = {}) =>
    fetch(origin + url, {
      method,
      headers: { cookie, 'X-Songbox-Request': '1', 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { request, origin, app, html, cookie, options, mod };
}
async function until(fn) {
  for (let i = 0; i < 150; i++) {
    const x = await fn();
    if (x) return x;
    await delay(20);
  }
  throw new Error('预期的 HTTP 状态未出现');
}
test('正常 HTTP 入口收弹幕、派给唯一音频页、收到进度和结束后显示历史', async (t) => {
  const h = await harness(t);
  assert.equal(h.html.status, 200);
  assert.match(await h.html.text(), /点歌/);
  const post = async (url, body) => {
    const r = await h.request('POST', '/api/v1/' + url, body);
    assert.equal(r.ok, true, await r.clone().text());
    return r.json();
  };
  const { lease } = await post('local/claim', { clientId: 'tab-A' });
  const dm = {
    cmd: 'LIVE_OPEN_PLATFORM_DM',
    data: {
      room_id: 888,
      msg_id: 'dm-1',
      msg: '点歌 星轨 SongBox',
      open_id: 'u',
      uname: '观众',
      dm_type: 0,
    },
  };
  const accepted = await post('dev/replay', dm);
  assert.equal((await post('dev/replay', dm)).seq, accepted.seq);
  const job = await until(async () => (await post('local/poll', { lease })).job);
  const audio = await h.request('GET', job.url, undefined, { Range: 'bytes=0-11' });
  assert.equal(audio.status, 206);
  assert.equal(
    Buffer.from(await audio.arrayBuffer())
      .subarray(0, 4)
      .toString(),
    'RIFF',
  );
  await post('local/report', {
    lease,
    attemptId: job.attemptId,
    trackId: job.trackId,
    state: 'playing',
    positionMs: 110,
    durationMs: 4640,
  });
  await until(
    async () => (await (await h.request('GET', '/api/v1/state')).json()).playing?.positionMs === 110,
  );
  await post('local/report', {
    lease,
    attemptId: job.attemptId,
    trackId: job.trackId,
    state: 'playing',
    positionMs: 320,
    durationMs: 4640,
  });
  await until(
    async () => (await (await h.request('GET', '/api/v1/state')).json()).playing?.status === 'playing',
  );
  const publicView = await (await fetch(h.origin + '/api/v1/display')).json();
  assert.equal(publicView.playing.title, '星轨');
  assert.equal(publicView.playing.attemptId, undefined);
  await post('local/report', {
    lease,
    attemptId: job.attemptId,
    trackId: job.trackId,
    state: 'ended',
    positionMs: 4640,
    durationMs: 4640,
  });
  const state = await until(async () => {
    const s = await (await h.request('GET', '/api/v1/state')).json();
    return s.recent.length ? s : null;
  });
  assert.equal(state.recent[0].status, 'done');
  assert.equal(state.queue.length, 0);
  const trace = await (await h.request('GET', '/api/v1/debug/traces/' + state.recent[0].requestId)).json();
  assert.ok(trace.steps.some((s) => s.status === 'playing'));
});
test('只读展示无需控制凭据，跨站写入、冒名 Host、重复服务均被拒绝', async (t) => {
  const h = await harness(t);
  assert.equal((await fetch(h.origin + '/api/v1/state')).status, 403);
  assert.equal(
    (
      await h.request(
        'POST',
        '/api/v1/queue',
        { query: '星轨', requestId: '1' },
        { Origin: 'https://example.invalid' },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await h.request(
        'POST',
        '/api/v1/queue',
        { query: '星轨', requestId: '1' },
        { 'X-Songbox-Request': '' },
      )
    ).status,
    403,
  );
  assert.equal((await fetch(h.origin + '/api/v1/display')).status, 200);
  const alternateHost = await new Promise((resolve, reject) => {
    httpGet(h.origin + '/api/v1/state', { headers: { host: 'outside.invalid', cookie: h.cookie } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on('error', reject);
  });
  assert.equal(alternateHost, 403);
  await assert.rejects(() => h.mod.createSongBox(h.options), /目录|使用|实例/);
});
test('保存后即收同房日志，诊断短语并非前置条件，换路径后旧回调失效', async (t) => {
  const {SourceManager}=await import('../src/sources.js');
  const sent=[], adapters=[], cursors=new Map();
  const engine={accept:e=>sent.push(e.id),saveCheckpoint:c=>cursors.set(c.key,c),checkpoint:k=>cursors.get(k)};
  const manager=new SourceManager({engine,env:{},makeAdapter:async(mode,opts)=>{
    adapters.push(opts);
    return {start:async()=>opts.onStatus({status:'connected'}),stop:async()=>{}};
  }});
  t.after(()=>manager.close());
  const settings={roomId:'888',logPath:'/fixture/a'};
  await manager.configure(settings);
  const old=adapters[0];
  old.onEvent({roomId:'999',id:'wrong',text:'点歌 A'},{key:'a',offset:2});
  old.onEvent({roomId:'888',id:'before-probe',text:'点歌 A'});
  const probe=manager.probe('logtail');
  old.onEvent({roomId:'888',id:'p',text:probe.phrase},{key:'a',offset:8});
  assert.deepEqual(sent,['before-probe']);
  assert.equal(cursors.get('a').offset,8);
  assert.equal(manager.view().channels.logtail.probe.status,'verified');
  await manager.configure({...settings,logPath:'/fixture/b'});
  old.onEvent({roomId:'888',id:'late',text:'点歌 B'});
  adapters[1].onEvent({roomId:'888',id:'new',text:'点歌 C'});
  assert.deepEqual(sent,['before-probe','new']);
});
