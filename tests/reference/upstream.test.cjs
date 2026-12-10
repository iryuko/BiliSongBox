const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const root = process.env.SONGBOX_REFERENCE_DIR || path.resolve(__dirname, '../../../songbox-reference');
const referenceRequire = createRequire(path.join(root, 'reference.cjs'));

function checkedFile(name, expectedHash) {
  const file = path.join(root, name);
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const hash = createHash('sha256').update(source).digest('hex');
  assert.equal(hash, expectedHash, '参考文件与计划指定的提交不一致 ' + name);
  return file;
}

async function until(condition, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    assert.ok(performance.now() < deadline, '等待本地模拟平台响应超时');
    await delay(25);
  }
}

test('NekoFM 在本机 HTTP 和 WebSocket 上分别发送心跳', { timeout: 75_000 }, async (t) => {
  const core = 'nekofm/src/core/bilibili/';
  const codec = checkedFile(core + 'mini-ws.js', '7d6dc878cf155931f3267229b6eb3dbbc68f26e48aaf5a17d0109eaa2ba68830');
  const source = checkedFile(core + 'open-live.js', '8fa4bbe4e7469019cfff6d76fab293b716e320878509d8c61566e0e14b91de31');
  const { encode } = require(codec);
  const { OpenLiveClient } = require(source);
  const { WebSocketServer } = referenceRequire('ws');
  const gameId = 'fixture-game';
  const authBody = JSON.stringify({ roomid: 101, token: 'fixture-token' });
  const posts = [];
  const sentFrames = [];
  const beatTimes = [];
  const httpBeats = () => posts.filter((request) => request.route === '/v2/app/heartbeat');
  let peer;
  let origin;

  const server = createServer(async (req, res) => {
    const route = new URL(req.url, origin).pathname;
    let reply;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      posts.push({ route, body, at: performance.now() });
      if (route === '/v2/app/start') {
        reply = { code: 0, data: {
          game_info: { game_id: gameId }, anchor_info: { room_id: 101 },
          websocket_info: { auth_body: authBody, wss_link: [origin.replace('http:', 'ws:') + '/sub'] },
        } };
      } else if (route === '/v2/app/heartbeat' || route === '/v2/app/end') {
        reply = { code: 0 };
      }
    } else if (route === '/room/v1/Room/room_init') {
      reply = { code: 0, data: { live_status: 1 } };
    }
    res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply || { code: -1 }));
  });
  const sockets = new WebSocketServer({ server, path: '/sub' });
  sockets.on('connection', (socket) => {
    peer = socket;
    socket.on('message', (frame) => {
      const op = frame.readUInt32BE(8);
      sentFrames.push({ op, body: frame.subarray(frame.readUInt16BE(4)) });
      if (op === 2) {
        beatTimes.push(performance.now());
        // 第一包在测试确认鉴权状态后回复，第二包故意不回，第三包恢复。
        if (beatTimes.length === 3) socket.send(encode(3, Buffer.alloc(4), 0));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const target = new URL(url);
    return nativeFetch(origin + target.pathname + target.search, options);
  });
  const client = new OpenLiveClient({
    accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret', appId: 123,
    roomOwnerAuthCode: 'fixture-code',
  });
  t.after(async () => {
    if (!client.closedByUser) await client.stop();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise((resolve) => sockets.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  await client.connect();
  await until(() => beatTimes.length === 1, 4_000);
  assert.deepEqual(sentFrames.map((frame) => frame.op), [7, 2]);
  assert.equal(sentFrames[0].body.toString(), authBody);
  assert.equal(client.stats.opCounts[8] || 0, 0);
  peer.send(encode(8, { code: 0 }, 0));
  peer.send(encode(3, Buffer.alloc(4), 0));
  await until(() => httpBeats().length === 1 && beatTimes.length === 2, 30_000);
  assert.equal(client.stats.opCounts[8], 1);
  assert.equal(client.stats.opCounts[3], 1);
  await until(() => httpBeats().length === 2 && client.stats.opCounts[3] === 2, 30_000);
  assert.equal(beatTimes.length, 3);
  assert.ok(sentFrames.filter((frame) => frame.op === 2).every((frame) => frame.body.length === 0));
  assert.deepEqual(httpBeats().map((request) => request.body), [{ game_id: gameId }, { game_id: gameId }]);
  assert.equal(client.stats.danmaku, 0);
  const intervals = [
    beatTimes[1] - beatTimes[0], beatTimes[2] - beatTimes[1],
    httpBeats()[1].at - httpBeats()[0].at,
  ];
  for (const ms of intervals) assert.ok(ms >= 18_000 && ms <= 25_000, '心跳间隔 ' + ms);
  const message = once(client, 'danmaku');
  peer.send(encode(5, { cmd: 'LIVE_OPEN_PLATFORM_DM', data: { msg: '点歌 晴天 周杰伦' } }, 0));
  assert.equal((await message)[0].text, '点歌 晴天 周杰伦');
  await client.stop();
  assert.deepEqual(posts.map((request) => request.route), [
    '/v2/app/start', '/v2/app/heartbeat', '/v2/app/heartbeat', '/v2/app/end',
  ]);
  assert.deepEqual(posts.at(-1).body, { app_id: 123, game_id: gameId });
  assert.equal(client._hbTimer, null);
  assert.equal(client._gameTimer, null);
  t.diagnostic('长连接的两个间隔、项目心跳的一个间隔（毫秒） ' + intervals.map(Math.round).join(' / '));
});

test('xiaoan 的原弹幕处理函数在并发查歌时按返回次序调用入队', async () => {
  const name = 'bilibili-ordersong-plugin/src/public/components/danmu-configer.js';
  const file = checkedFile(name, '6934e9a22849a4f4696407090a87080f276a7629c9a3cfe87cf2c8010b478132');
  const source = readFileSync(file, 'utf8');
  const searches = new Map();
  const accepted = [];
  const player = {
    orderList: [{ uid: 1, song: { sid: 'A' } }],
    addOrder(order) { accepted.push(order.song.sid); this.orderList.push(order); },
  };
  // 保留原类、构造函数和指令处理逻辑，只给页面和音乐依赖提供测试对象。
  const definition = source.slice(source.indexOf('class DanmuConfiger'), source.indexOf('export default'));
  const handler = runInNewContext(definition + '\nnew DanmuConfiger()', {
    document: { getElementById: () => ({}) }, console: { log() {} }, musicPlayer: player,
    musicServer: { platformList: [], getServer: () => ({
      getSongInfo: (key) => new Promise((resolve) => searches.set(key, resolve)),
    }) },
  });
  const b = handler.identifyDanmuCommand({ danmu: '点歌 B', uid: 2 });
  const c = handler.identifyDanmuCommand({ danmu: '点歌 C', uid: 3 });
  assert.deepEqual([...searches.keys()], ['B', 'C']);
  searches.get('C')({ sid: 'C' });
  await c;
  searches.get('B')({ sid: 'B' });
  await b;
  assert.deepEqual(accepted, ['C', 'B']);
});

test('SQLite 排队设计样例让先收到但晚查好的 B 排在 C 前面', () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE requests(seq INTEGER PRIMARY KEY, name TEXT, state TEXT)');
    const accept = db.prepare('INSERT INTO requests(name, state) VALUES (?, ?)');
    const update = db.prepare('UPDATE requests SET state = ? WHERE name = ?');
    const head = db.prepare("SELECT name, state FROM requests WHERE state <> 'done' ORDER BY seq LIMIT 1");
    for (const name of ['A', 'B', 'C']) accept.run(name, name === 'A' ? 'playing' : 'resolving');
    update.run('ready', 'C');
    assert.equal(head.get().name, 'A');
    update.run('done', 'A');
    assert.deepEqual({ ...head.get() }, { name: 'B', state: 'resolving' });
    update.run('ready', 'B');
    assert.deepEqual({ ...head.get() }, { name: 'B', state: 'ready' });
    update.run('done', 'B');
    assert.deepEqual({ ...head.get() }, { name: 'C', state: 'ready' });
  } finally {
    db.close();
  }
});
