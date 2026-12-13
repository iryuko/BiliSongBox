import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { QueueEngine } from '../src/core/queue.js';
import { BrowserRoom } from '../src/browser-room.js';
import { createSongBox } from '../src/app.js';

function setup(t) {
  const engine = new QueueEngine({ dbPath: ':memory:', providers: [{ id: 'local' }] });
  t.after(() => engine.close());
  engine.setSettings({ roomId: '1001' });
  let clock = 1000, coveredBy = null;
  const options = { engine, now: () => clock, leaseMs: 100, coverage: () => coveredBy };
  const input = new BrowserRoom(options);
  const { token } = input.pair();
  const send = (body, auth = 'Bearer ' + token) => input.receive(auth, {
    sessionId: 'page-A', roomId: '1001', panelReady: true, ...body,
  });
  return { engine, input, send, options, token, advance: (ms) => { clock += ms; },
    coverage: (source) => { coveredBy = source; } };
}
const song = (id) => ({ id, text: '点歌 ' + id, username: '主播的观众' });

test('网页接收反馈给出排号或拒绝原因，重发、心跳与标签交接不冒充成功', t => {
  const {input, send, advance, engine} = setup(t);
  const {lease} = send({});
  const post = (batchNo, ...ids) => send({lease,batchNo,events:ids.map(id=>({...song(id),userId:'viewer'}))});
  post(1,'甲','乙','丙');
  assert.match(input.view().detail,/丙.*#3/);
  advance(5);
  post(2,'丁');
  const rejected=input.view();
  assert.equal(rejected.status,'listening');
  assert.match(rejected.detail,/丁.*未入队.*三首/);
  assert.equal(rejected.lastAcceptedAt,1000);
  assert.equal(rejected.lastEventAt,1005);
  advance(5);
  post(2,'丁');
  send({lease});
  assert.equal(input.view().detail,rejected.detail);
  post(3,'甲');
  assert.match(input.view().detail,/重复.*#1/);
  assert.equal(engine.rows().length,3);
  assert.equal(engine.recent().length,0);
  send({lease,release:true});
  send({sessionId:'new'});
  assert.doesNotMatch(input.view().detail,/甲|丙|丁/);
});

test('只在本机配对时返回随机密钥，房号和撤销立即生效，重启保持配对', (t) => {
  const { engine, input, send, options, token } = setup(t);
  assert.match(token, /^[a-zA-Z0-9_-]{40,}$/);
  assert.equal(input.view().status, 'waiting-page');
  assert.equal(JSON.stringify(input.view()).includes(token), false);
  const settings = engine.store.db.prepare('SELECT value FROM settings').all();
  assert.equal(JSON.stringify(settings).includes(token), false);
  assert.throws(() => send({}, ''), { status: 403 });
  assert.throws(() => send({}, 'Bearer wrong'), { status: 403 });
  assert.throws(() => send({ roomId: '1002' }), { status: 409 });
  const reopened = new BrowserRoom(options);
  const page = reopened.receive('Bearer ' + token, { roomId: '1001', sessionId: 'new-page', panelReady: false });
  assert.equal(page.active, true);
  assert.equal(reopened.view().status, 'page-connected');
  engine.setSettings({ roomId: '1002' });
  assert.throws(() => send({}), { status: 403 });
  assert.equal(input.view().paired, false);
  const next = input.pair();
  assert.equal(next.roomId, '1002');
  assert.notEqual(next.token, token);
  input.unpair();
  assert.equal(input.view().status, 'unpaired');
  assert.throws(() => send({ roomId: '1002' }, 'Bearer ' + next.token), { status: 403 });
});

test('单页租约、逐批应答和点歌单号保护顺序，后台标签只参与接替', (t) => {
  const { input, engine, send, advance } = setup(t);
  const { lease } = send({});
  assert.equal(input.view().status, 'listening');
  assert.equal(input.view().lastEventAt, null);
  assert.equal(send({ sessionId: 'page-B' }).active, false);
  const batch = { lease, batchNo: 1, events: [song('A'), song('B')] };
  assert.throws(() => send({ ...batch, sessionId: 'page-B' }), { status: 409 });
  assert.throws(() => send({ ...batch, batchNo: 2 }), { status: 409 });
  assert.throws(() => send({ ...batch, events: [song('A'), { id: 'bad', text: '聊天' }] }), { status: 400 });
  assert.deepEqual(engine.rows(), []);
  assert.equal(send(batch).ack, 1);
  assert.equal(send(batch).ack, 1);
  assert.throws(() => send({ ...batch, events: [song('换了内容')] }), { status: 409 });
  assert.equal(input.view().status, 'receiving');
  assert.equal(input.view().lastAcceptedAt, 1000);
  assert.deepEqual(engine.rows().map((row) => row.query), ['A', 'B']);
  advance(101);
  assert.equal(input.view().status, 'disconnected');
  const successor = send({ sessionId: 'page-B' });
  assert.equal(successor.active, true);
  assert.notEqual(successor.lease, lease);
  assert.throws(() => send({ ...batch, batchNo: 2, events: [song('旧标签新单')] }), { status: 409 });
  send({ sessionId: 'page-B', lease: successor.lease, batchNo: 1, events: [song('B'), song('C')] });
  assert.deepEqual(engine.rows().map((row) => row.query), ['A', 'B', 'C']);
});

test('仅识别到页面的标签让位给已识别弹幕列表的标签', (t) => {
  const { input, send } = setup(t);
  const page = send({ panelReady: false });
  assert.equal(input.view().panelReady, false);
  const ready = send({ sessionId: 'page-B' });
  assert.equal(ready.active, true);
  assert.notEqual(ready.lease, page.lease);
  assert.equal(input.view().panelReady, true);
});

test('同房官方/日志收单时网页只监听，主来源切换时丢弃旧批次，只交接新弹幕', (t) => {
  const { input, engine, send, coverage, advance } = setup(t);
  coverage('openlive');
  const primary = send({});
  assert.equal(primary.coveredBy, 'openlive');
  assert.equal(input.view().status, 'standby');
  send({ lease: primary.lease, batchNo: 1, events: [song('官方中')] });
  assert.equal(input.view().lastEventAt, 1000);
  assert.equal(input.view().lastAcceptedAt, null);
  coverage(null);
  assert.throws(() => send({ lease: primary.lease, batchNo: 2, events: [song('交接前')] }), { status: 409 });
  const fallback = send({});
  advance(1);
  send({ lease: fallback.lease, batchNo: 1, events: [song('网页接单')] });
  coverage('logtail');
  assert.throws(() => send({ lease: fallback.lease, batchNo: 2, events: [song('已恢复')] }), { status: 409 });
  assert.equal(input.view().status, 'standby');
  assert.deepEqual(engine.rows().map((row) => row.query), ['网页接单']);
});

test('可信的平台消息 ID 与同房官方/日志共用去重键，空标识和相同正文各自保留', (t) => {
  const { engine, send } = setup(t);
  const { lease } = send({});
  const sameSong = { text: '点歌 星轨', username: '同一个观众' };
  const official = (id) => engine.accept({ id, roomId: '1001', ...sameSong });
  const web = (id, platformMessageId) => ({ id, platformMessageId, ...sameSong });
  send({ lease, batchNo: 1, events: [web('render-1', 'test-01')] });
  assert.equal(official('test-01').duplicate, true);
  const second = official('test-02');
  assert.ok(second.seq);
  send({ lease, batchNo: 2, events: [web('render-2', 'test-02'), web('render-3', 'test-03')] });
  assert.deepEqual(engine.rows().map((row) => JSON.parse(row.eventKey)[2]), ['test-01', 'test-02', 'test-03']);
  send({ lease, batchNo: 3, events: [
    web('fallback-1', '0'), web('fallback-2', 'undefined'), web('fallback-3', null), web('fallback-4', '0000'),
  ] });
  assert.deepEqual(engine.rows().slice(3).map((row) => JSON.parse(row.eventKey)[2]),
    ['browser:fallback-1', 'browser:fallback-2', 'browser:fallback-3', 'browser:fallback-4']);
});

test('网页 HTTP 与实际追加的 JSONL 先后收到同房 msg_id，每个真实 ID 各留一单', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'songbox-browser-log-'));
  const file = path.join(dataDir, 'room.jsonl');
  await writeFile(file, '');
  const app = await createSongBox({ profile: 'test', dataDir });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  app.engine.pause();
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  const cookie = (await fetch(origin + '/console')).headers.get('set-cookie').split(';')[0];
  const api = async (route, body, credentials = { cookie, 'X-Songbox-Request': '1' }) => {
    const r = await fetch(origin + '/api/v1/' + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...credentials }, body: JSON.stringify(body) });
    assert.equal(r.ok, true, await r.clone().text());
    return r.json();
  };
  await api('settings', { roomId: '1001', logPath: file });
  const { token } = await api('browser/pair', {});
  const events = (body) => api('browser/events', { roomId: '1001', sessionId: 'tab', panelReady: true, ...body },
    { Authorization: 'Bearer ' + token });
  const row = (id, platformMessageId) => ({ id, platformMessageId, text: '点歌 星轨', username: '同一人' });
  const first = await events({});
  await events({ lease: first.lease, batchNo: 1, events: [row('dom-1', 'test-01')] });
  const line = (id) => JSON.stringify({ cmd: 'LIVE_OPEN_PLATFORM_DM', data: { msg_id: id, room_id: 1001,
    timestamp: Math.floor(Date.now() / 1000), dm_type: 0, open_id: 'viewer', uname: '同一人', msg: '点歌 星轨' } }) + '\n';
  await appendFile(file, line('test-01') + line('test-02'));
  let state;
  // The queue commit precedes the log reader's asynchronous file identity
  // check. Wait for actual takeover before asking the browser to resume.
  for (let i = 0; i < 150; i++) {
    state = await api('state');
    if (state.browser.coveredBy === 'logtail' &&
        state.queue.some((r) => JSON.parse(r.eventKey)[2] === 'test-02')) break;
    await delay(25);
  }
  assert.equal(state.browser.status, 'standby');
  assert.equal(state.browser.coveredBy, 'logtail');
  assert.deepEqual(state.queue.map((r) => JSON.parse(r.eventKey)[2]), ['test-01', 'test-02']);
  await api('settings', { logPath: '' });
  const resumed = await events({});
  assert.equal(resumed.coveredBy, null);
  assert.notEqual(resumed.lease, first.lease);
  assert.equal(resumed.ack, 0);
  await events({ lease: resumed.lease, batchNo: 1, events: [
    row('dom-2', 'test-02'), row('dom-3', 'test-03'), row('dom-4', '0'), row('dom-5', null),
  ] });
  state = await api('state');
  assert.deepEqual(state.queue.map((r) => JSON.parse(r.eventKey)[2]),
    ['test-01', 'test-02', 'test-03', 'browser:dom-4', 'browser:dom-5']);
});
