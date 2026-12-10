import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

async function webModule(name) {
  try {
    return await import(new URL('../web/' + name + '.js', import.meta.url));
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    assert.fail('浏览器模块尚未提供 ' + name);
  }
}

test('控制台的写操作携带本机会话标记，读取展示状态使用 GET，HTTP 冲突保留原因', async (t) => {
  const { createApi } = await webModule('api');
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push([req.method, req.url, req.headers['x-songbox-request'], Buffer.concat(chunks).toString()]);
    res.writeHead(req.url.endsWith('/busy') ? 409 : 200, { 'Content-Type': 'application/json' });
    res.end(req.url.endsWith('/busy') ? '{"error":"播放编号已变更"}' : '{"accepted":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const api = createApi('http://127.0.0.1:' + server.address().port + '/api/v1');
  await api('/display');
  await api('/queue', { query: '晚风', requestId: 'one' });
  assert.deepEqual(requests, [
    ['GET', '/api/v1/display', undefined, ''],
    ['POST', '/api/v1/queue', '1', '{"query":"晚风","requestId":"one"}'],
  ]);
  await assert.rejects(api('/busy', {}), { status: 409, message: '播放编号已变更' });
});

test('提交结果未知时重试使用同一请求号，明确成功后可以再点一次同一首歌', async () => {
  const { idempotentPost } = await webModule('api');
  const ids = [];
  const send = idempotentPost(async (_path, body) => {
    ids.push(body.requestId);
    if (ids.length === 1) throw new TypeError('连接断开');
    return { seq: ids.length };
  });
  const query = { query: '晚风', provider: 'local' };
  await assert.rejects(send('/queue', query));
  await send('/queue', query);
  await send('/queue', query);
  assert.ok(ids[0]);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

// The audio element and lease service are the two external boundaries of the browser player.
class TestAudio extends EventTarget {
  src = '';
  playedUrls = [];
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 8;
  readyState = 4;
  error = null;
  async play() {
    this.playedUrls.push(this.src);
    this.paused = false;
    this.ended = false;
    this.currentTime = 0;
    this.dispatchEvent(new Event('playing'));
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  finish() {
    this.currentTime = this.duration;
    this.ended = true;
    this.paused = true;
    this.dispatchEvent(new Event('ended'));
  }
}

const target = { attemptId: 'try-A', trackId: 'local:A', url: '/media/A.wav', action: 'play' };
async function setupOutput() {
  const { LocalOutput } = await webModule('player');
  const audio = new TestAudio();
  const endpoint = { now: 1000, job: target, pollError: null, failEnded: false, calls: [], accepted: [] };
  const api = async (path, body) => {
    endpoint.calls.push({ path, body });
    if (path === '/local/claim') return { lease: 'page-lease' };
    assert.equal(body.lease, 'page-lease');
    if (path === '/local/poll') {
      if (endpoint.pollError) throw endpoint.pollError;
      return { job: endpoint.job };
    }
    assert.equal(path, '/local/report');
    if (body.state === 'ended' && endpoint.failEnded) throw new TypeError('服务暂时不可达');
    endpoint.accepted.push(body);
    return { ok: true };
  };
  const output = new LocalOutput(audio, api, { now: () => endpoint.now });
  return { audio, endpoint, output };
}

test('页面初次打开不领取播放权，启用时在用户手势内解锁同一个音频元素', async () => {
  const { audio, endpoint, output } = await setupOutput();
  await output.poll();
  assert.deepEqual(endpoint.calls, []);
  assert.deepEqual(audio.playedUrls, []);
  const activation = output.enable();
  assert.deepEqual(audio.playedUrls, ['/assets/unlock.wav']);
  await activation;
  assert.ok(endpoint.calls.find(({ path, body }) => path === '/local/claim' && body.clientId));
  await output.poll();
  assert.equal(audio.playedUrls.at(-1), '/media/A.wav');
});

test('同一派发只启动一次，结束回报重试期间不会重播，也不会自行派下一首', async () => {
  const { audio, endpoint, output } = await setupOutput();
  await output.enable();
  await output.poll();
  audio.currentTime = 1.25;
  await output.poll();
  const start = endpoint.accepted.find((event) => event.state === 'playing');
  assert.deepEqual([start.attemptId, start.trackId, start.positionMs, start.durationMs], ['try-A', 'local:A', 1250, 8000]);
  endpoint.failEnded = true;
  audio.finish();
  await output.poll();
  endpoint.failEnded = false;
  await output.poll();
  await output.poll();
  assert.equal(endpoint.accepted.filter((event) => event.state === 'ended').length, 1);
  assert.deepEqual(audio.playedUrls, ['/assets/unlock.wav', '/media/A.wav']);
  endpoint.job = { ...target, attemptId: 'try-B' };
  await output.poll();
  assert.deepEqual(audio.playedUrls, ['/assets/unlock.wav', '/media/A.wav', '/media/A.wav']);
});

test('收到 stop 先停声再回报，后到的同一次 play 不会重新出声', async () => {
  const { audio, endpoint, output } = await setupOutput();
  await output.enable();
  await output.poll();
  endpoint.job = { ...target, action: 'stop' };
  await output.poll();
  assert.equal(audio.paused, true);
  assert.ok(endpoint.accepted.some((event) => event.attemptId === 'try-A' && event.state === 'paused'));
  endpoint.job = target;
  await output.poll();
  assert.equal(audio.paused, true);
  assert.equal(audio.playedUrls.length, 2);
});

test('租约冲突立即停声；连续四秒没有成功轮询也在服务端八秒租约过期前停声', async () => {
  for (const conflict of [true, false]) {
    const { audio, endpoint, output } = await setupOutput();
    await output.enable();
    await output.poll();
    endpoint.pollError = conflict ? Object.assign(new Error('租约已失效'), { status: 409 }) : new TypeError('离线');
    await output.poll();
    assert.equal(audio.paused, conflict);
    if (!conflict) {
      endpoint.now += 4001;
      output.checkConnection();
    }
    assert.equal(audio.paused, true);
    assert.equal(output.enabled, false);
  }
});

test('待播视图按服务端顺序展示，当前播放另列，相同歌名的其他排号仍保留', async () => {
  const { waitingRows } = await webModule('view');
  const queue = [
    {seq:1,title:'雨后',status:'playing'},
    {seq:2,title:'雨后',status:'choice'},
    {seq:3,title:'星轨',status:'ready'},
  ];
  assert.deepEqual(waitingRows({playing:queue[0],queue}).map(row => row.seq), [2,3]);
  assert.deepEqual(waitingRows({playing:null,queue}).map(row => row.seq), [1,2,3]);
});

test('打开平台页面时使用已选平台的官方 HTTPS 地址', async () => {
  const { officialHref } = await webModule('view');
  assert.equal(officialHref('netease','https://music.163.com/song?id=2'), 'https://music.163.com/song?id=2');
  assert.equal(officialHref('qqmusic','https://y.qq.com/n/ryqq_v2/search?w=A'), 'https://y.qq.com/n/ryqq_v2/search?w=A');
  for (const bad of ['https://music.163.com.example.org/test','javascript:alert(1)','https://y.qq.com/','https://id@music.163.com/']) {
    assert.equal(officialHref('netease',bad), null);
  }
});

test('客户端失去回读时要求重新核对，单据此前的播放状态不能当作主播确认', async () => {
  const { playbackLabel } = await webModule('view');
  assert.equal(typeof playbackLabel, 'function', '需要按本次客户端回报显示播放状态');
  const row = { status:'playing', attemptId:'attempt-4' };
  const target = { attemptId:'attempt-4', state:'awaiting_operator', manual:true };
  assert.equal(playbackLabel(row, target), '等待主播核对');
  assert.equal(playbackLabel(row, { ...target, state:'playing' }), '播放中 · 主播已确认');
  assert.equal(playbackLabel(row, { ...target, state:'paused', manual:false }), '客户端已暂停');
  assert.equal(playbackLabel(row, { ...target, attemptId:'old' }), '正在播放');
});

test('核对遗留播放仅接受停声或结束，自动回读正常时不暴露人工播放确认', async () => {
  const { allowedDesktopReports } = await webModule('view');
  assert.equal(typeof allowedDesktopReports, 'function', '需要按播放尝试限制人工状态操作');
  assert.deepEqual(allowedDesktopReports({manual:true, orphan:true, state:'awaiting_operator'}), ['paused','ended']);
  assert.deepEqual(allowedDesktopReports({manual:false, state:'playing'}), []);
  assert.deepEqual(allowedDesktopReports({manual:true, state:'awaiting_operator'}), ['playing','paused','ended','unplayable']);
});
