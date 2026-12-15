import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QueueEngine } from '../src/core/queue.js';
import { SourceManager } from '../src/sources.js';
import { LogTailSource } from '../src/sources/logtail.js';

const credentials = { BILI_APP_ID: '1', BILI_ACCESS_KEY_ID: 'test-key',
  BILI_ACCESS_KEY_SECRET: 'test-secret', BILI_IDENTITY_CODE: 'test-identity' };
const roomId = '101';
function record(id, username, changes = {}) {
  return { roomId, id, username, userId: username, text: '点歌 星轨', timestamp: Date.now(), ...changes };
}
const line = (...rows) => rows.map(row => JSON.stringify(row) + '\n').join('');
async function until(check) {
  const deadline = Date.now() + 2500;
  while (!check()) { assert.ok(Date.now() < deadline, '未等到预期来源或队列状态'); await delay(5); }
}
async function setup(t, env = {}, makeOfficial) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-inputs-'));
  const logPath = path.join(dir, 'chat.jsonl');
  await writeFile(logPath, '');
  const engine = new QueueEngine({ dbPath: ':memory:', providers: [{ id: 'local' }] });
  const official = [];
  const manager = new SourceManager({ engine, env, makeAdapter(mode, options) {
    if (mode === 'logtail') return new LogTailSource({ ...options, pollMs: 12 });
    official.push(options);
    return makeOfficial ? makeOfficial(options) : {
      start() { options.onStatus({ status: 'connected', authenticatedAt: Date.now() }); }, stop() {},
    };
  } });
  t.after(async () => { await manager.close(); await engine.close(); await rm(dir, { recursive: true, force: true }); });
  return { manager, logPath, dir, engine, official, names: () => engine.rows().map(s => s.requestedBy) };
}

test('配置齐全的两路立即接单，共用平台消息 ID；不带公共标识的日志在官方断线后自动接管', async t => {
  const { manager, logPath, engine, official, names } = await setup(t, { ...credentials });
  await writeFile(logPath, line(record('history', '以前')));
  await manager.restore({ roomId, logPath, sourceMode: 'manual' });
  assert.equal(official.length, 1, '旧选择不应阻止已配置的官方来源连接');
  assert.equal(manager.view().channels.logtail.status, 'connected');
  assert.equal(manager.view().channels.logtail.lastEventAt, null);
  assert.deepEqual(manager.view().coverage, { mode: 'openlive', roomId });
  assert.equal(manager.coverage('102'), null);
  const live = official[0];
  live.onEvent(record('shared', '甲'));
  const fromLog = { cmd: 'LIVE_OPEN_PLATFORM_DM', data: { room_id: 101, msg_id: 'shared',
    open_id: '甲', uname: '甲', msg: '点歌 星轨', dm_type: 0, timestamp: Math.floor(Date.now() / 1000) } };
  await appendFile(logPath, line(fromLog, record(undefined, '无公共编号'), record('local-export', '本地编号', { idKind: 'local' }),
    record('wrong-room', '别的房', { roomId: '202' }), record('log-only', '乙')));
  await until(() => names().includes('乙'));
  assert.deepEqual(names(), ['甲', '乙']);
  assert.equal(manager.view().channels.logtail.mirroredEvents, 2);
  const probe = manager.probe('logtail');
  await appendFile(logPath, line(record('early', '丙'), record('probe', '探针', { text: probe.phrase })));
  await until(() => manager.view().channels.logtail.probe?.status === 'verified');
  assert.deepEqual(names(), ['甲', '乙', '丙']);
  live.onStatus({ status: 'reconnecting' });
  assert.equal(manager.coverage(roomId), 'logtail');
  await appendFile(logPath, line(record(undefined, '丁'), record(undefined, '戊')));
  await until(() => names().includes('戊'));
  engine.accept(record('manual', '主播'), null, { manual: true });
  assert.deepEqual(names(), ['甲', '乙', '丙', '丁', '戊', '主播']);
  assert.doesNotMatch(JSON.stringify(manager.view()), /test-secret|test-identity|test-key/);
});

test('缺失的设置只影响对应来源，也不会从旧的验证记录重新启用日志', async t => {
  const { manager, logPath, engine, official, names } = await setup(t, { BILI_APP_ID: '1' });
  engine.store.setSetting('verifiedSource', { sourceMode: 'logtail', roomId, logPath });
  await manager.restore({ sourceMode: 'logtail', roomId, logPath: '' });
  const empty = manager.view().channels;
  assert.equal(empty.logtail.status, 'unconfigured');
  assert.ok(empty.logtail.missing.includes('logPath'));
  assert.deepEqual(new Set(empty.openlive.missing), new Set(['BILI_ACCESS_KEY_SECRET', 'BILI_ACCESS_KEY_ID', 'BILI_IDENTITY_CODE']));
  assert.equal(official.length, 0);
  assert.throws(() => manager.probe('openlive'));
  await manager.configure({ logPath, roomId: '' });
  assert.ok(manager.view().channels.logtail.missing.includes('roomId'));
  await manager.configure({ logPath, roomId });
  assert.equal(manager.coverage(roomId), null, '开着文件且未见弹幕时不应压制网页来源');
  await appendFile(logPath, line(record('one', '甲'), record('other', '乙', { roomId: '202' })));
  // #poll publishes live coverage after rechecking the file binding asynchronously.
  await until(() => names().length === 1 && manager.coverage(roomId) === 'logtail');
  assert.deepEqual(names(), ['甲']);
  assert.equal(manager.coverage(roomId), 'logtail');
});

test('改路径或房间后从新绑定末尾开始，切回先前使用的绑定不补收它停用期间的消息', async t => {
  const { manager, dir, logPath, names } = await setup(t);
  const next = path.join(dir, 'second.jsonl');
  await writeFile(next, line(record('old-new-path', '历史')));
  await manager.restore({ roomId, logPath });
  await appendFile(logPath, line(record('a1', '首条')));
  await until(() => names().length === 1);
  await manager.configure({ roomId, logPath: next });
  await appendFile(logPath, line(record('old-a', '停用时')));
  await appendFile(next, line(record('b', '新路径')));
  await until(() => names().includes('新路径'));
  await manager.configure({ roomId, logPath });
  await manager.configure({ roomId: '202', logPath });
  await appendFile(logPath, line(record('while-other', '别的场'), record('new-room', '新房', { roomId: '202' })));
  await until(() => names().includes('新房'));
  await manager.configure({ roomId, logPath });
  await appendFile(logPath, line(record('last', '最新')));
  await until(() => names().includes('最新'));
  assert.deepEqual(names(), ['首条', '新路径', '新房', '最新']);
});

test('官方重连或启动失败期间日志仍工作，旧官方回调和关闭后回调均失效', async t => {
  const stopping = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  const { manager, logPath, official, names } = await setup(t, { ...credentials }, options => {
    if (++attempts === 2) throw new Error('test-secret');
    return { start() { options.onStatus({ status: 'connected', authenticatedAt: Date.now() }); },
      async stop() { stopping.resolve(); await release.promise; } };
  });
  const settings = { roomId, logPath };
  await manager.restore(settings);
  const old = official[0];
  const replacing = manager.reconnect(settings, 'openlive');
  await stopping.promise;
  try {
    old.onEvent(record('late', '迟到'));
    old.onStatus({ status: 'connected' });
    await appendFile(logPath, line(record(undefined, '日志接管')));
    await until(() => names().includes('日志接管'));
  } finally { release.resolve(); }
  await replacing;
  assert.equal(manager.view().channels.openlive.status, 'error');
  assert.doesNotMatch(manager.view().channels.openlive.detail, /test-secret/);
  await manager.configure(settings, { force: 'openlive' });
  const active = official.at(-1);
  active.onEvent(record('fresh', '恢复了'));
  await manager.close();
  active.onEvent(record('later', '关闭后'));
  assert.deepEqual(names(), ['日志接管', '恢复了']);
});

test('选择暂时缺失的旧路径后重启，曾用过的断点不能把停用期间的记录补进队列', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-input-binding-'));
  const a = path.join(dir, 'a.jsonl'), b = path.join(dir, 'b.jsonl');
  await Promise.all([writeFile(a, ''), writeFile(b, '')]);
  let manager, engine;
  function boot() {
    engine = new QueueEngine({ dbPath: path.join(dir, 'queue.db'), providers: [{ id: 'local' }] });
    manager = new SourceManager({ engine, env: {}, makeAdapter: (_mode, options) => new LogTailSource({ ...options, pollMs: 12 }) });
  }
  t.after(async () => { await manager?.close(); await engine?.close(); await rm(dir, { recursive: true, force: true }); });
  boot();
  await manager.restore({ roomId, logPath: a });
  await manager.configure({ roomId, logPath: b });
  await rename(a, a + '.away');
  await appendFile(a + '.away', line(record('old-a', '旧绑定期间')));
  await manager.configure({ roomId, logPath: a });
  assert.equal(manager.view().channels.logtail.status, 'degraded');
  await manager.close(); await engine.close();
  await rename(a + '.away', a);
  boot();
  await manager.restore({ roomId, logPath: a });
  await appendFile(a, line(record('fresh-a', '恢复后')));
  await until(() => engine.rows().some(row => row.requestedBy === '恢复后'));
  assert.deepEqual(engine.rows().map(row => row.requestedBy), ['恢复后']);
});
