import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync, gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { OpenLiveSource } from '../src/sources/openlive.js';
import { LogTailSource } from '../src/sources/logtail.js';
import { signedHeaders } from '../src/sources/openlive-http.js';

async function until(check, description, timeoutMs = 4_000, intervalMs = 5) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    assert.ok(performance.now() < deadline, description);
    await delay(intervalMs);
  }
}

function packet(op, body = Buffer.alloc(0), version = 0) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const head = Buffer.alloc(16);
  head.writeUInt32BE(data.length + 16);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(version, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, data]);
}

function dm(id, changes = {}) {
  return { cmd: 'LIVE_OPEN_PLATFORM_DM', data: {
    room_id: 101, msg_id: id, uid: 0, open_id: 'fixture-user',
    uname: '观众甲', msg: '点歌 晴天', dm_type: 0, timestamp: 1_700_000_000, ...changes,
  } };
}

const room = '101';
const auth = '{"roomid":101,  "token":"private-auth-fixture"}';
const publicLinks = [
  'wss://broadcastlv.chat.bilibili.com/cluster-a',
  'wss://broadcastlv.chat.bilibili.com/cluster-b',
];

async function platform(t, setup = {}) {
  const requests = [], sockets = [], paths = [], sent = [], sources = [];
  const ws = new WebSocketServer({ noServer: true });
  const fixture = { requests, sockets, paths, sent, sources, ...setup };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = req.url.split('/').at(-1);
    const request = { method, body, headers: req.headers, at: Date.now() };
    requests.push(request);
    let reply = await fixture.onRequest?.(request);
    if (reply === undefined && method === 'start') {
      const number = requests.filter(r => r.method === 'start').length;
      reply = { code: 0, data: {
        game_info: { game_id: 'fixture-game-' + number },
        anchor_info: { room_id: fixture.roomNumber ?? 101, uname: '主播' },
        websocket_info: { auth_body: auth, wss_link: fixture.links ?? publicLinks },
      } };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply ?? { code: 0, data: {} }));
  });
  server.on('upgrade', (req, socket, head) => {
    paths.push(req.url);
    ws.handleUpgrade(req, socket, head, peer => {
      sockets.push(peer);
      peer.on('message', data => {
        const record = { op: data.readUInt32BE(8), data: data.subarray(16), peer, at: Date.now() };
        sent.push(record);
        fixture.onPacket?.(record);
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  fixture.create = (options = {}, timings = {}) => {
    const states = [], events = [];
    const source = new OpenLiveSource({
      roomId: room, appId: '9007199254740993', identityCode: 'fixture-code',
      accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret',
      onStatus: state => states.push(state), onEvent: event => events.push(event), ...options,
    }, {
      fetch(url, init) {
        assert.equal(new URL(url).origin, 'https://live-open.biliapi.com');
        return fetch(origin + new URL(url).pathname, init);
      },
      createWebSocket(url) {
        assert.ok(publicLinks.includes(url));
        return new WebSocket(origin.replace('http:', 'ws:') + new URL(url).pathname);
      },
      ...(timings === null ? {} : {
        wsHeartbeatMs: 45, projectHeartbeatMs: 45, ackTimeoutMs: 500,
        authTimeoutMs: 500, httpTimeoutMs: 500, retryBaseMs: 15, retryMaxMs: 50,
        ...timings,
      }),
    });
    sources.push(source);
    return { source, states, events };
  };
  t.after(async () => {
    await Promise.all(sources.map(source => source.stop()));
    for (const peer of sockets) peer.terminate();
    ws.close();
    await new Promise(resolve => server.close(resolve));
  });
  return fixture;
}

test('直播开放平台签名固定向量，保留 UTF-8 请求体和十进制 int64', () => {
  const headers = signedHeaders('{"code":"fixture-code","app_id":9007199254740993}',
    'fixture-key', 'fixture-secret', 1_700_000_000, 'abcd1234');
  assert.equal(headers['x-bili-content-md5'], '5d6bdd2c7f39eb317426d742be09b57f');
  assert.equal(headers.authorization, '83476230078ad7afcfeafffde6674011c325702102731e1255b944265aad5fe7');
});

test('官方输入等成功鉴权，应答前不收单，过滤房间及类型并保留消息身份', async t => {
  const p = await platform(t);
  const { source, states, events } = p.create();
  await source.start();
  await until(() => p.sent.some(x => x.op === 7), '未发鉴权包');
  assert.match(p.requests[0].body, /"app_id":9007199254740993\b/);
  assert.equal(JSON.parse(p.requests[0].body).code, 'fixture-code');
  assert.equal(p.sent[0].data.toString(), auth);
  assert.equal(states.at(-1).authenticatedAt, null);
  const peer = p.sockets[0];
  peer.send(packet(5, dm('too-soon')));
  peer.send(packet(8, { code: 0 }));
  await until(() => p.sent.some(x => x.op === 2), '鉴权确认后未发送心跳');
  assert.equal(states.at(-1).lastWsAckAt, null);
  const burst = Buffer.concat([
    packet(5, dm('other', { room_id: 100 })), packet(5, dm('emote', { dm_type: 1 })),
    packet(5, { cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT', data: dm('sc').data }),
    packet(5, dm('')), packet(5, dm('a')), packet(5, dm('a')), packet(5, dm('b')),
  ]);
  peer.send(Buffer.concat([packet(3, Buffer.alloc(4)), packet(5, deflateSync(burst), 2),
    packet(5, gzipSync(packet(5, dm('c'))), 2)]));
  await until(() => events.length >= 4, '未解出同帧和压缩包内的普通弹幕');
  assert.deepEqual(events.map(x => x.id), ['a', 'a', 'b', 'c']);
  assert.deepEqual(events[0], {
    id: 'a', roomId: '101', userId: 'fixture-user', username: '观众甲',
    text: '点歌 晴天', timestamp: 1_700_000_000_000,
  });
  assert.ok(states.at(-1).lastWsAckAt);
  assert.ok(states.at(-1).invalidEvents >= 1);
  await source.stop();
  assert.match(p.requests.at(-1).body, /"app_id":9007199254740993\b/);
  assert.equal(JSON.parse(p.requests.at(-1).body).game_id, 'fixture-game-1');
  assert.equal(p.requests.at(-1).method, 'end');
  assert.doesNotMatch(JSON.stringify(states), /fixture-secret|fixture-code|fixture-key|private-auth-fixture|fixture-user|观众甲|点歌 晴天/);
});

test('两条心跳互不代答，长连超时切第二地址并复用场次，停止后不再发包', async t => {
  const p = await platform(t, { onPacket({ op, peer }) {
    if (op === 7) peer.send(packet(8, { code: 0 }));
  } });
  const { source, states } = p.create({}, { ackTimeoutMs: 180 });
  await source.start();
  await until(() => p.paths.length >= 2 && p.sent.filter(x => x.op === 7).length >= 2, '长连无回复时未切换集群');
  assert.deepEqual(p.paths.slice(0, 2), ['/cluster-a', '/cluster-b']);
  assert.equal(p.requests.filter(r => r.method === 'start').length, 1);
  const beats = p.requests.filter(r => r.method === 'heartbeat');
  assert.ok(beats.length >= 2);
  assert.ok(beats.every(r => r.body === '{"game_id":"fixture-game-1"}'));
  assert.ok(states.some(s => s.lastProjectAckAt));
  assert.ok(states.every(s => s.lastWsAckAt === null));
  const second = p.sockets[1];
  await until(() => p.sent.some(x => x.peer === second && x.op === 2), '第二条长连未鉴权或未发心跳');
  second.send(packet(3, Buffer.alloc(4)));
  await until(() => states.at(-1).lastWsAckAt, '未识别长连回复');
  await source.stop();
  const count = [p.requests.length, p.sent.length, p.paths.length];
  await delay(110);
  assert.deepEqual([p.requests.length, p.sent.length, p.paths.length], count);
  assert.equal(states.at(-1).status, 'stopped');
});

test('项目心跳以业务码为准，7003 开新场并隔离旧连接', async t => {
  const p = await platform(t, {
    onRequest(req) {
      if (req.method === 'heartbeat' && JSON.parse(req.body).game_id === 'fixture-game-1') {
        return { code: 7003, message: 'private-auth-fixture' };
      }
    },
    onPacket({ op, peer }) {
      if (op === 7) peer.send(packet(8, { code: 0 }));
      if (op === 2) peer.send(packet(3, Buffer.alloc(4)));
    },
  });
  const { source, states } = p.create();
  await source.start();
  await until(() => p.requests.some(req => req.method === 'heartbeat' && req.body.includes('fixture-game-2')), '心跳已过期但未重开项目');
  await until(() => states.at(-1).lastProjectAckAt, '新场次缺项目心跳应答');
  assert.equal(p.requests.filter(r => r.method === 'start').length, 2);
  const firstError = states.find(s => s.platformCode === 7003);
  assert.ok(firstError);
  assert.equal(firstError.lastProjectAckAt, null);
  assert.doesNotMatch(JSON.stringify(states), /private-auth-fixture/);
});

test('房间不符或只给出非授权 WSS 地址时关闭刚开的场次', async t => {
  for (const params of [{ roomNumber: 202 }, { links: ['ws://broadcastlv.chat.bilibili.com/sub', 'wss://not-bilibili.invalid/sub'] }]) {
    const p = await platform(t, params);
    const { source, states } = p.create();
    await source.start();
    await until(() => states.at(-1)?.status === 'error', '需要主播处理的绑定错误未呈现');
    if (params.roomNumber) assert.match(states.at(-1).detail, /长房号.*202/);
    assert.deepEqual(p.requests.map(r => r.method), ['start', 'end']);
    assert.equal(p.paths.length, 0);
  }
});

test('停止等待已发出的开启请求，清理迟到的场次且不建立长连', async t => {
  const hold = Promise.withResolvers();
  const p = await platform(t, { async onRequest(req) {
    if (req.method === 'start') await hold.promise;
  } });
  const { source } = p.create();
  const starting = source.start();
  await until(() => p.requests.length, '未收到项目开启请求');
  const stopping = source.stop();
  hold.resolve();
  await Promise.all([starting, stopping]);
  assert.deepEqual(p.requests.map(r => r.method), ['start', 'end']);
  assert.equal(p.paths.length, 0);
});

test('项目心跳 HTTP 超时重试，不伪报项目成功，长连仍回复', async t => {
  const hold = Promise.withResolvers();
  let attempts = 0;
  const p = await platform(t, {
    async onRequest(req) {
      if (req.method === 'heartbeat' && ++attempts === 1) await hold.promise;
      if (req.method === 'heartbeat') return { code: 5000 };
    },
    onPacket({ op, peer }) {
      if (op === 7) peer.send(packet(8, { code: 0 }));
      if (op === 2) peer.send(packet(3, Buffer.alloc(4)));
    },
  });
  const { source, states } = p.create({}, { httpTimeoutMs: 80, ackTimeoutMs: 170 });
  try {
    await source.start();
    await until(() => attempts >= 2 && states.at(-1).status === 'degraded', '未重试超时请求或未报告心跳过期');
    assert.equal(states.at(-1).lastProjectAckAt, null);
    assert.ok(states.at(-1).lastWsAckAt);
  } finally {
    hold.resolve();
  }
});

function line(id, changes = {}) {
  return JSON.stringify({ id, roomId: '101', userId: '', username: '测试观众',
    text: '点歌 田野', timestamp: Date.now(), ...changes }) + '\n';
}

async function logs(t, initial = '') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-tail-'));
  const file = path.join(dir, 'chat.jsonl');
  await writeFile(file, initial);
  const saved = new Map(), sources = [], events = [];
  t.after(async () => {
    await Promise.all(sources.map(source => source.stop()));
    await rm(dir, { recursive: true, force: true });
  });
  const create = (overrides = {}) => {
    const states = [];
    const source = new LogTailSource({
      path: file, roomId: room, parserProfile: 'jsonl', showId: 'show-one', pollMs: 15,
      onStatus: state => states.push(state),
      getCheckpoint: key => saved.get(key), saveCheckpoint: cp => saved.set(cp.key, structuredClone(cp)),
      onEvent(event, cp) { events.push(event); saved.set(cp.key, structuredClone(cp)); },
      ...overrides,
    });
    sources.push(source);
    return { source, states };
  };
  return { dir, file, saved, events, create };
}

test('首次从末尾接入，首条残行、半个汉字、坏行和其他房间不出单', async t => {
  const l = await logs(t, line('history') + 'incomplete');
  const { source, states } = l.create();
  await source.start();
  const rest = Buffer.from('\r\n' + line('wrong-room', { roomId: '202' }) + '不是 JSON\n' + line('ok'));
  const split = rest.lastIndexOf(Buffer.from('田')) + 1;
  await appendFile(l.file, rest.subarray(0, split));
  await until(() => states.at(-1).parseErrors >= 1, '未识别无效 JSONL');
  assert.equal(l.events.length, 0);
  await appendFile(l.file, rest.subarray(split));
  await until(() => l.events.length === 1, '补完换行后仍未收单');
  assert.equal(l.events[0].id, 'ok');
  assert.equal(l.events[0].text, '点歌 田野');
  assert.equal(l.events[0].userId, '');
  assert.doesNotMatch(JSON.stringify(states), /chat\.jsonl|测试观众|点歌 田野/);
});

test('写队列失败时保留原断点，同一场重启从最近成功边界继续', async t => {
  const l = await logs(t);
  let attempts = 0;
  const first = l.create({ onEvent() { attempts++; throw new Error('private-storage-diagnostic'); } });
  await first.source.start();
  await appendFile(l.file, line('keep'));
  await until(() => attempts > 0 && first.states.at(-1).status === 'degraded', '未记录事务失败');
  await first.source.stop();
  assert.equal([...l.saved.values()][0].offset, 0);
  const second = l.create();
  await second.source.start();
  await until(() => l.events.some(x => x.id === 'keep'), '重启跳过未提交的点歌');
  await second.source.stop();
  await appendFile(l.file, line('stale', { timestamp: Date.now() - 180_000 })
    + line('skip', { text: '切歌' }) + line('fresh') + line('next', { text: '点歌 新歌' }).slice(0, -1));
  const third = l.create();
  await third.source.start();
  await until(() => l.events.some(x => x.id === 'fresh'), '重启后的新点歌未入队');
  assert.deepEqual(l.events.map(x => x.id), ['keep', 'fresh']);
  await appendFile(l.file, '\n');
  await until(() => l.events.some(x => x.id === 'next'), '未收齐上次停止时的半行');
  assert.doesNotMatch(JSON.stringify(first.states), /private-storage-diagnostic/);
});

test('实时轮转时先排空旧句柄，新文件从头读取，同 inode 截断长回后校验内容边界', async t => {
  const l = await logs(t);
  let gapAtFirstReplacement;
  const { source, states } = l.create({ onEvent(e, cp) {
    if (e.id === 'replacement-with-a-longer-id') gapAtFirstReplacement = states.at(-1)?.lastGapAt;
    l.events.push(e);
    l.saved.set(cp.key, structuredClone(cp));
  } });
  await source.start();
  await appendFile(l.file, line('old'));
  await rename(l.file, l.file + '.1');
  await writeFile(l.file, line('new'));
  await until(() => l.events.length >= 2, '文件轮转丢失旧句柄末尾或新文件开头');
  await writeFile(l.file, line('replacement-with-a-longer-id') + line('after'));
  await until(() => l.events.some(x => x.id === 'after'), '同一文件截断重写被误认为追加');
  assert.deepEqual(l.events.map(x => x.id), ['old', 'new', 'replacement-with-a-longer-id', 'after']);
  assert.ok(gapAtFirstReplacement, '新代次的第一条消息送入队列前应先报告截断缺口');
});

test('日志无平台 ID 的两条相同记录有不同定位，官方 JSONL 与 WSS 共用消息身份', async t => {
  const l = await logs(t);
  const { source } = l.create();
  await source.start();
  const anonymous = line(undefined);
  await appendFile(l.file, anonymous + anonymous + JSON.stringify(dm('official')) + '\n');
  await until(() => l.events.length >= 3, '缺 ID 的本地记录或官方消息未解析');
  assert.notEqual(l.events[0].id, l.events[1].id);
  assert.ok(l.events[0].id);
  assert.equal(l.events[2].id, 'official');
  assert.equal(l.events[2].timestamp, 1_700_000_000_000);
});

test('所有集群明确拒绝鉴权后重新取得场次，拒绝期间不接收消息', async t => {
  let rejected = 0;
  const p = await platform(t, { onPacket({ op, peer }) {
    if (op !== 7) return;
    if (rejected++ < 2) {
      peer.send(packet(8, { code: -101 }));
      peer.send(packet(5, dm('unauthorized')));
    } else {
      peer.send(packet(8, { code: 0 }));
      peer.send(packet(5, dm('new-project')));
    }
  } });
  const { source, events } = p.create();
  await source.start();
  await until(() => events.length, '所有旧地址拒绝鉴权后没有恢复收单');
  assert.deepEqual(p.paths.slice(0, 2), ['/cluster-a', '/cluster-b']);
  assert.deepEqual(p.requests.filter(r => r.method !== 'heartbeat').map(r => r.method), ['start', 'end', 'start']);
  assert.deepEqual(events.map(e => e.id), ['new-project']);
});

test('恢复补收与实时点歌使用同一条指令语法', async t => {
  const l = await logs(t);
  const first = l.create();
  await first.source.start();
  await first.source.stop();
  await appendFile(l.file, line('compact', { text: '点歌晴天' }));
  const second = l.create();
  await second.source.start();
  await until(() => second.states.at(-1)?.committedOffset > 0, '未处理停机期间的记录');
  assert.deepEqual(l.events.map(e => e.id), ['compact']);
});

test('平台房间号超出 JavaScript 安全整数范围时仍精确匹配，同场下播后停止', async t => {
  const big = JSON.rawJSON('9007199254740993');
  const p = await platform(t, { roomNumber: big, onPacket({ op, peer }) {
    if (op === 7) peer.send(packet(8, { code: 0 }));
  } });
  const { source, events, states } = p.create({ roomId: '9007199254740993' });
  await source.start();
  await until(() => states.at(-1).status === 'connected', '长整型房号未能绑定');
  const peer = p.sockets[0];
  peer.send(packet(5, dm('wrong', { room_id: JSON.rawJSON('9007199254740992') })));
  peer.send(packet(5, dm('right', { room_id: big })));
  peer.send(packet(5, { cmd: 'LIVE_OPEN_PLATFORM_LIVE_END', data: { room_id: big } }));
  await until(() => states.at(-1).status === 'stopped' && p.requests.at(-1)?.method === 'end', '下播消息未停止项目或结束场次');
  assert.deepEqual(events.map(e => [e.roomId, e.id]), [['9007199254740993', 'right']]);
  assert.equal(p.requests.at(-1).method, 'end');
});

test('压缩包展开超限时换集群，继续处理完整的协议包', async t => {
  const p = await platform(t, { onPacket({ op, peer }) {
    if (op === 7) peer.send(packet(8, { code: 0 }));
  } });
  const { source, events } = p.create();
  await source.start();
  await until(() => p.sent.some(r => r.op === 2), '初始连接未完成鉴权');
  p.sockets[0].send(packet(5, deflateSync(Buffer.alloc(4 * 1024 * 1024 + 1)), 2));
  await until(() => p.sent.filter(r => r.op === 7).length >= 2, '超限协议包未关闭当前连接');
  const peer = p.sockets[1];
  await until(() => p.sent.some(r => r.peer === peer && r.op === 2), '备用集群未通过鉴权');
  peer.send(packet(5, dm('normal')));
  await until(() => events.length, '备用集群未继续处理消息');
  assert.deepEqual(events.map(e => e.id), ['normal']);
});

test('停机时文件已换且无法核对旧断点，从当前末尾继续并报告缺口', async t => {
  const l = await logs(t);
  const first = l.create();
  await first.source.start();
  await appendFile(l.file, line('committed'));
  await until(() => l.events.length, '未写入旧文件的断点');
  await first.source.stop();
  await rename(l.file, l.file + '.1');
  await writeFile(l.file, line('ambiguous'));
  const second = l.create();
  await second.source.start();
  assert.ok(second.states.at(-1).lastGapAt);
  await appendFile(l.file, line('arrived'));
  await until(() => l.events.length > 1, '未读取新追加的记录');
  assert.deepEqual(l.events.map(e => e.id), ['committed', 'arrived']);
});

// Enable the wall-clock contract check with BILISONGBOX_REAL_HEARTBEAT=1.
if (process.env.BILISONGBOX_REAL_HEARTBEAT === '1') {
  test('生产默认计时在约 40 秒空房间内出现两次项目心跳和三次长连心跳', { timeout: 65_000 }, async t => {
    let wsBeats = 0;
    const p = await platform(t, { onPacket({ op, peer }) {
      if (op === 7) peer.send(packet(8, { code: 0 }));
      if (op === 2 && ++wsBeats !== 2) peer.send(packet(3, Buffer.alloc(4)));
    } });
    const { source, states, events } = p.create({}, null);
    await source.start();
    const replies = () => new Set(states.map(s => s.lastWsAckAt).filter(Boolean)).size;
    const projects = () => p.requests.filter(r => r.method === 'heartbeat');
    await until(() => projects().length >= 2 && wsBeats >= 3 && replies() >= 2, '生产默认心跳未按时到达', 53_000, 50);
    await source.stop();
    const ws = p.sent.filter(r => r.op === 2);
    assert.equal(events.length, 0);
    assert.equal(replies(), 2);
    assert.equal(ws.length, 3);
    assert.equal(projects().length, 2);
    const intervals = [ws[1].at - ws[0].at, ws[2].at - ws[1].at, projects()[1].at - projects()[0].at];
    for (const ms of intervals) assert.ok(ms >= 18_000 && ms <= 25_000, '实际间隔 ' + ms);
    assert.deepEqual(projects().map(r => JSON.parse(r.body).game_id), ['fixture-game-1', 'fixture-game-1']);
    t.diagnostic('长连两次间隔和项目心跳间隔（毫秒） ' + intervals.join(' / '));
  });
}

test('同名日志截断后长回原大小，字段尾部碰巧一致仍能识别文件前缀被替换', async t => {
  const l = await logs(t);
  const { source } = l.create();
  await source.start();
  const repeated = { text: '点歌 ' + '春'.repeat(90), timestamp: 1_700_000_000_000 };
  await appendFile(l.file, line('first', repeated));
  await until(() => l.events.length === 1, '旧记录未处理');
  await writeFile(l.file, line('other', repeated) + line('later'));
  await until(() => l.events.some(e => e.id === 'later'), '重写后的文件未处理');
  assert.deepEqual(l.events.map(e => e.id), ['first', 'other', 'later']);
});

test('实际 HTTP 设置立即开始接单，SQLite 断点让日志点歌跨服务重启保持幂等', async t => {
  const { createSongBox } = await import('../src/app.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-source-api-'));
  const file = path.join(dir, 'chat.jsonl');
  await writeFile(file, '');
  const options = { dataDir: dir, profile: 'test', desktopProviders: [], intervalMs: 30 };
  let app, origin, cookie;
  async function boot() {
    app = await createSongBox(options);
    origin = 'http://127.0.0.1:' + await app.listen(0);
    const consolePage = await fetch(origin + '/console');
    cookie = consolePage.headers.get('set-cookie').split(';')[0];
    await consolePage.text();
  }
  const request = async (route, body) => {
    const response = await fetch(origin + '/api/v1/' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie, 'X-Songbox-Request': '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(response.ok, route + ' HTTP ' + response.status);
    return response.json();
  };
  async function awaitState(check) {
    const deadline = Date.now() + 4000;
    do {
      const state = await request('state');
      if (check(state)) return state;
      await delay(15);
    } while (Date.now() < deadline);
    assert.fail('未等到日志或队列状态');
  }
  t.after(async () => { await app?.close(); await rm(dir, { recursive: true, force: true }); });
  await boot();
  await appendFile(file, line('history', { text: '点歌 星轨' })
    + line('straddles', { text: '点歌 星轨', username: '跨越接入边界' }).slice(0, -1));
  await request('settings', { roomId: room, logPath: file });
  await awaitState(s => s.source.channels?.logtail.status === 'connected');
  const song = line('repeat', { text: '点歌 星轨', username: '接入后' });
  await appendFile(file, '\n' + song);
  const initial = await awaitState(s => s.queue.some(row => row.requestedBy === '接入后'));
  assert.deepEqual(initial.queue.map(row => row.requestedBy), ['接入后']);
  const seq = initial.queue.find(row => row.query === '星轨').seq;
  await app.close();
  await appendFile(file, song + line('another', { text: '点歌 星轨' }));
  await boot();
  const restarted = await awaitState(s => s.queue.length >= 2);
  assert.deepEqual(restarted.queue.map(row => row.seq), [seq, seq + 1]);
});

test('启用在读循环内对当前文件取 EOF 断点，轮转及跨界半行不能进入活动队列', async t => {
  const l = await logs(t);
  let active = false, boundary;
  const activeIds = [];
  const { source } = l.create({ pollMs: 30_000, onEvent(event, cp) {
    if (active) activeIds.push(event.id);
    l.saved.set(cp.key, structuredClone(cp));
  } });
  await source.start();
  assert.equal(typeof source.activateAtEnd, 'function', '日志来源需要能提交启用边界');
  // The entire file replacement and switch request happen before a watcher can get a turn.
  appendFileSync(l.file, line('old-handle'));
  renameSync(l.file, l.file + '.old');
  const candidate = line('waiting') + line('crosses').slice(0, -1);
  writeFileSync(l.file, candidate);
  const bytesAtCutover = Buffer.byteLength(candidate);
  await source.activateAtEnd(() => {
    boundary = structuredClone([...l.saved.values()][0]);
    active = true;
    appendFileSync(l.file, '\n' + line('live'));
  });
  await until(() => activeIds.includes('live'), '启用后的消息未传给新的接收者');
  assert.equal(boundary.offset, bytesAtCutover);
  assert.equal(boundary.discardUntilNewline, true);
  assert.deepEqual(activeIds, ['live']);
});

test('启用的 EOF 断点在程序重启后仍丢弃跨界半行，补收随后完整点歌', async t => {
  const l = await logs(t);
  const first = l.create();
  await first.source.start();
  assert.equal(typeof first.source.activateAtEnd, 'function', '需要可持久化的启用边界');
  appendFileSync(l.file, line('partial').slice(0, -1));
  await first.source.activateAtEnd(() => {});
  await first.source.stop();
  await appendFile(l.file, '\n' + line('post-cutover'));
  const resumed = l.create();
  await resumed.source.start();
  await until(() => l.events.some(e => e.id === 'post-cutover'), '重启后的完整记录未补收');
  assert.deepEqual(l.events.map(e => e.id), ['post-cutover']);
});

test('启用时路径消失、断点写入失败或来源停止都不会调用切换函数', async t => {
  const l = await logs(t);
  let deny = false, commits = 0;
  const { source } = l.create({ saveCheckpoint(cp) {
    if (deny) throw new Error('storage');
    l.saved.set(cp.key, structuredClone(cp));
  } });
  await source.start();
  assert.equal(typeof source.activateAtEnd, 'function', '需要可取消的启用边界');
  const promote = () => { commits++; };
  renameSync(l.file, l.file + '.old');
  await assert.rejects(source.activateAtEnd(promote));
  renameSync(l.file + '.old', l.file);
  deny = true;
  await assert.rejects(source.activateAtEnd(promote));
  deny = false;
  await assert.rejects(source.activateAtEnd(() => { throw new Error('模拟数据库回滚'); }));
  const pending = source.activateAtEnd(promote);
  const stop = source.stop();
  await assert.rejects(pending);
  await stop;
  await assert.rejects(source.activateAtEnd(promote));
  assert.equal(commits, 0);
});

test('识别已记录的格式与收到新增弹幕分别显示；网页 DANMU_MSG 只解析本房的普通文字', async t => {
  // The web event layout is published in xfgryujk/blivedm and bilive_client's DANMU_MSG fixture.
  const info = [[0, 1, 25, 16777215, 1_700_000_000_123, 0, 0, '00', 0, 0, 0, null, 0],
    '点歌 田野', [123, '网页观众', 0, 0, 0, 10000, 1, ''], [1, '粉丝', '主播', 333]];
  const web = { cmd: 'DANMU_MSG', _roomid: 101, info };
  const jsonl = (...rows) => rows.map(row => JSON.stringify(row) + '\n').join('');
  const l = await logs(t, jsonl(web));
  const { source, states } = l.create();
  await source.start();
  assert.equal(l.events.length, 0);
  assert.equal(states.at(-1).detectedFormat, 'danmu-msg');
  assert.equal(states.at(-1).lastEventAt, null);
  const noRoom = { cmd: 'DANMU_MSG', info };
  const emote = structuredClone(web);
  emote.info[0][12] = 1;
  const gift = structuredClone(web);
  gift.info[0][9] = 1;
  await appendFile(l.file, jsonl(noRoom, { ...web, _roomid: 202 }, { ...web, room_id: 202 },
    { ...web, cmd: 'SUPER_CHAT_MESSAGE' }, emote, gift, web, web));
  await until(() => l.events.length === 2 && states.at(-1).lastEventAt, '未收到并报告两条带房间标记的网页弹幕');
  assert.deepEqual(l.events.map(e => [e.roomId, e.username, e.text, e.timestamp, e.idKind]),
    Array(2).fill(['101', '网页观众', '点歌 田野', 1_700_000_000_123, 'local']));
  assert.notEqual(l.events[0].id, l.events[1].id);
  assert.ok(states.at(-1).lastEventAt);
});

test('弹幕姬 DanmuLog 按发布的文件名和普通弹幕行读取，过滤留言、诊断和其他房间', async t => {
  // kawayifork/DanmuLog, DanmuLog/Plugin.cs, Class1_ReceivedDanmaku and Output.
  const l = await logs(t);
  const name = path.join(l.dir, 'Log-101-20261204.txt');
  const other = path.join(l.dir, 'Log-202-20261204.txt');
  const identity = '【弹幕】20:25:31.345 : 小蓝 说：点歌 雨后';
  await Promise.all([writeFile(name, ''), writeFile(other, '')]);
  const good = l.create({ path: name });
  const wrong = l.create({ path: other });
  await Promise.all([good.source.start(), wrong.source.start()]);
  await appendFile(other, identity + '\n');
  const body = '【留言】20:25:30.345 : 小红 说：点歌 付费留言\n'
    + 'DEBUG replayed event ' + identity + '\nDEBUG 点歌 星轨\n' + identity + '\r\n';
  await appendFile(name, body);
  await until(() => good.states.at(-1).committedOffset === Buffer.byteLength(body), '未跟读完整文本文件');
  await until(() => wrong.states.at(-1).committedOffset > 0, '未跟读其他房间文件');
  assert.deepEqual(l.events.map(e => [e.roomId, e.username, e.text, e.idKind]), [['101', '小蓝', '点歌 雨后', 'local']]);
  assert.equal(good.states.at(-1).detectedFormat, 'danmulog');
  assert.equal(wrong.states.at(-1).lastEventAt, null);
});

test('首次接入时被替换的文件不算开始跟读，替换文件在当时已有的记录不入队', async t => {
  const l = await logs(t, line('prehistory'));
  let swap = true;
  const { source, states } = l.create({ getCheckpoint(key) {
    if (swap) { swap = false; renameSync(l.file, l.file + '.old'); writeFileSync(l.file, line('already-in-replacement')); }
    return l.saved.get(key);
  } });
  await source.start();
  await until(() => states.at(-1)?.status === 'connected', '初次打开遭遇替换后没有接到新文件');
  await appendFile(l.file, line('live'));
  await until(() => l.events.some(e => e.id === 'live'), '没有接到新文件的后续行');
  assert.deepEqual(l.events.map(e => e.id), ['live']);
});

test('DanmuLog 字幕文件区分普通弹幕与付费留言，同名的统一 JSONL 仍能按记录房号读取', async t => {
  const l = await logs(t);
  const date = 'Data-101-20261204.txt', data = { TimeStamp: '13:06:02.012', Uname: '主播', Comment: '点歌 一首', Type: '弹幕', SCTime: 0 };
  const file = path.join(l.dir, date);
  await writeFile(file, '');
  const { source, states } = l.create({ path: file });
  await source.start();
  const bytes = JSON.stringify({ ...data, Type: '留言', SCTime: 5 }) + '\n' + JSON.stringify(data) + '\n'
    + JSON.stringify({ roomId: room, level: 'error', text: '点歌 诊断文字' }) + '\n' + line('structured');
  await appendFile(file, bytes);
  await until(() => states.at(-1).committedOffset === Buffer.byteLength(bytes), '未完整处理追加记录');
  assert.deepEqual(l.events.map(e => [e.text, e.idKind]), [['点歌 一首', 'local'], ['点歌 田野', 'platform']]);
});

test('真实长连接与日志对同一平台弹幕只排一单，已断开的官方场次等待结束确认时由日志接单', async t => {
  const { SourceManager } = await import('../src/sources.js');
  const { QueueEngine } = await import('../src/core/queue.js');
  const releaseEnd = Promise.withResolvers();
  const p = await platform(t, {
    onPacket({ op, peer }) {
      if (op === 7) peer.send(packet(8, { code: 0 }));
      if (op === 2) peer.send(packet(3, Buffer.alloc(4)));
    },
    async onRequest(request) { if (request.method === 'end') await releaseEnd.promise; },
  });
  const l = await logs(t);
  const engine = new QueueEngine({ dbPath: ':memory:', providers: [{ id: 'local' }] });
  const manager = new SourceManager({ engine, env: { BILI_APP_ID: '1', BILI_IDENTITY_CODE: 'test',
    BILI_ACCESS_KEY_ID: 'key', BILI_ACCESS_KEY_SECRET: 'secret' }, makeAdapter(mode, opts) {
    return mode === 'openlive' ? p.create(opts).source : new LogTailSource({ ...opts, pollMs: 12 });
  } });
  t.after(async () => { await manager.close(); await engine.close(); });
  try {
    await manager.restore({ roomId: room, logPath: l.file });
    await until(() => manager.coverage(room) === 'openlive', '官方弹幕长连接未通过鉴权');
    const official = dm('shared', { msg: '点歌 长连接' });
    p.sockets[0].send(packet(5, official));
    await until(() => engine.rows().length === 1, '官方普通弹幕没有到达队列');
    await appendFile(l.file, JSON.stringify(official) + '\n' + line(undefined));
    await until(() => manager.view().channels.logtail.mirroredEvents === 1, '日志未在旁监听');
    assert.deepEqual(engine.rows().map(row => row.query), ['长连接']);
    p.sockets[0].send(packet(5, { cmd: 'LIVE_OPEN_PLATFORM_LIVE_END', data: { room_id: 101 } }));
    await until(() => p.requests.some(r => r.method === 'end'), '未清理已结束的官方场次');
    assert.equal(manager.coverage(room), 'logtail');
    await appendFile(l.file, line(undefined, { text: '点歌 接替' }));
    await until(() => engine.rows().length === 2, '日志未接收官方停止后的点歌');
    assert.deepEqual(engine.rows().map(row => row.query), ['长连接', '接替']);
  } finally { releaseEnd.resolve(); }
});
