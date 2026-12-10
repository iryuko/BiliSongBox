import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { QueueEngine } from '../src/core/queue.js';

const providers = [{ id: 'local', searchInBackground: true }];
const event = (id) => ({ id, text: '点歌 ' + id, roomId: 'room', userId: id, username: '观众' });
const order = (q) => q.rows().map((row) => row.seq);
const move = (direction, expectedNeighborSeq, requestId) => ({ direction, expectedNeighborSeq, requestId });

function disk(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'songbox-order-'));
  const dbPath = path.join(dir, 'queue.sqlite');
  let q;
  t.after(async () => {
    await q?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dbPath,
    open() {
      q = new QueueEngine({ dbPath, providers });
      return q;
    },
  };
}

function memory(t) {
  const q = new QueueEngine({ dbPath: ':memory:', providers });
  t.after(() => q.close());
  return q;
}

test('主播和弹幕按收单顺序追加，三个调序操作使用原单号，重启可恢复', async (t) => {
  const db = disk(t);
  let q = db.open();
  const cursor = { key: 'log', offset: 64 };
  const a = q.accept(event('A'), cursor).seq;
  const b = q.accept(event('B'), null, { manual: true }).seq;
  const c = q.accept(event('C')).seq;
  const d = q.accept(event('D')).seq;
  assert.deepEqual(order(q), [a, b, c, d]);
  const ids = [a, b, c, d].map((seq) => q.row(seq).requestId);
  const first = move('top', a, 'promote-c');
  assert.deepEqual(q.move(c, first), { seq: c, direction: 'top' });
  assert.deepEqual(order(q), [c, a, b, d]);
  q.move(c, move('down', a, 'lower-c'));
  assert.deepEqual(order(q), [a, c, b, d]);
  q.move(d, move('up', b, 'raise-d'));
  assert.deepEqual(order(q), [a, c, d, b]);
  const host = q.accept(event('主播加歌'), null, { manual: true }).seq;
  const viewer = q.accept(event('观众加歌')).seq;
  const final = [a, c, d, b, host, viewer];
  assert.deepEqual(order(q), final);
  q.pause();
  await q.close();

  q = db.open();
  assert.equal(q.paused, true);
  assert.deepEqual(order(q), final);
  assert.equal(q.store.head().seq, a);
  assert.deepEqual([a, b, c, d].map((seq) => q.row(seq).requestId), ids);
  assert.equal(q.accept(event('A')).duplicate, true);
  assert.equal(q.accept(event('B'), null, { manual: true }).seq, b);
  assert.deepEqual(q.checkpoint('log'), cursor);
  // C could move up again. Replaying the original action still returns its receipt.
  assert.deepEqual(q.move(c, first), { seq: c, direction: 'top' });
  assert.deepEqual(order(q), final);
  assert.throws(() => q.move(d, move('top', a, 'promote-c')), { status: 409 });
});

test('控制台按看到的邻居移动，过期视图、无效参数和已退单的目标不能改变队列', (t) => {
  const q = memory(t);
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((id) => q.accept(event(id)).seq);
  q.move(d, move('up', c, 'another-console'));
  assert.throws(() => q.move(b, move('down', c, 'old-view')), { status: 409 });
  assert.throws(() => q.move(a, move('up', b, 'first-up')), { status: 409 });
  assert.throws(() => q.move(c, move('down', c, 'last-down')), { status: 409 });
  assert.throws(() => q.move(a, move('top', a, 'first-top')), { status: 409 });
  assert.throws(() => q.move(b, move('up', a)), { status: 400 });
  assert.throws(() => q.move(b, move('top', -1, 'bad-neighbor')), { status: 400 });
  assert.throws(() => q.move(b, move('sideways', a, 'bad-direction')), { status: 400 });
  assert.throws(() => q.move(0, move('up', a, 'bad-seq')), { status: 400 });
  assert.deepEqual(order(q), [a, b, d, c]);
  const e = q.accept(event('E')).seq;
  q.move(b, move('down', d, 'still-neighbors'));
  assert.deepEqual(order(q), [a, d, b, c, e]);
  q.cancel(d);
  assert.throws(() => q.move(d, move('top', a, 'late-move')), { status: 409 });
  assert.deepEqual(order(q), [a, b, c, e]);
});

test('调序写入中断时撤回所有位置变更，同一个动作可重试', (t) => {
  const q = memory(t);
  const [a, b, c] = ['A', 'B', 'C'].map((id) => q.accept(event(id)).seq);
  const request = move('top', a, 'full-disk');
  q.store.db.exec(`CREATE TRIGGER full_disk BEFORE UPDATE ON requests
    WHEN OLD.seq = ${b} BEGIN SELECT RAISE(ABORT,'disk full'); END`);
  assert.throws(() => q.move(c, request), /disk full/);
  assert.deepEqual(order(q), [a, b, c]);
  q.store.db.exec('DROP TRIGGER full_disk');
  q.move(c, request);
  assert.deepEqual(order(q), [c, a, b]);
});

test('旧 SQLite 原位迁移保留在播尝试、来源断点和历史，仍可置顶下一首', async (t) => {
  const db = disk(t);
  const legacy = new DatabaseSync(db.dbPath);
  legacy.exec(`
    CREATE TABLE requests (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, requestId TEXT UNIQUE NOT NULL, eventKey TEXT UNIQUE NOT NULL,
      query TEXT NOT NULL, provider TEXT NOT NULL, requestedBy TEXT NOT NULL, userId TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'received', reason TEXT NOT NULL DEFAULT '',
      track TEXT, candidates TEXT NOT NULL DEFAULT '[]', attemptId TEXT, attemptAt INTEGER, lastAdvanceAt INTEGER,
      positionMs INTEGER NOT NULL DEFAULT -1, choiceSince INTEGER, retryAt INTEGER NOT NULL DEFAULT 0,
      searchTries INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE checkpoints (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE seen (key TEXT PRIMARY KEY, seq INTEGER, reason TEXT, createdAt INTEGER NOT NULL);
    CREATE TABLE commands (id TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE TABLE trace (id INTEGER PRIMARY KEY, requestId TEXT NOT NULL, at INTEGER NOT NULL, status TEXT, reason TEXT);
    INSERT INTO settings VALUES ('settings','{"roomId":"room","sourceMode":"logtail","logPath":"old.jsonl"}');
    INSERT INTO checkpoints VALUES ('stream','{"key":"stream","offset":128}');
    INSERT INTO commands VALUES ('prior-command','{"ok":true}');
    INSERT INTO trace VALUES (1, 'request-2', 50, 'done', '旧播放记录');
  `);
  for (const [seq, status] of [[2, 'done'], [7, 'playing'], [13, 'resolving'], [18, 'choice']]) {
    const key = JSON.stringify(['bilibili', 'room', String(seq)]);
    legacy.prepare(`INSERT INTO requests
      (seq, requestId, eventKey, query, provider, requestedBy, userId, status, track, attemptId, createdAt)
      VALUES (?, ?, ?, ?, 'local', '观众', ?, ?, ?, ?, 50)`)
      .run(seq, 'request-' + seq, key, String(seq), String(seq), status,
        seq === 7 ? '{"id":"7","title":"七"}' : null, seq === 7 ? 'live-attempt' : null);
    legacy.prepare('INSERT INTO seen VALUES (?,?,?,50)').run(key, seq, '');
  }
  legacy.close();

  let q = db.open();
  assert.deepEqual(order(q), [7, 13, 18]);
  assert.equal(q.row(7).status, 'starting');
  assert.equal(q.row(7).attemptId, 'live-attempt');
  assert.equal(q.row(13).status, 'received');
  assert.equal(q.row(18).status, 'choice');
  assert.equal(q.recent()[0].seq, 2);
  assert.equal(q.settings.logPath, 'old.jsonl');
  assert.equal(q.settings.sourceMode, 'logtail');
  assert.deepEqual(q.checkpoint('stream'), { key: 'stream', offset: 128 });
  assert.equal(q.accept(event('13')).seq, 13);
  assert.equal(q.store.db.prepare("SELECT result FROM commands WHERE id='prior-command'").get().result, '{"ok":true}');
  assert.equal(q.store.db.prepare('SELECT reason FROM trace WHERE id=1').get().reason, '旧播放记录');
  assert.throws(() => q.move(7, move('down', 13, 'move-current')), { status: 409 });
  assert.throws(() => q.move(13, move('up', 7, 'cross-current')), { status: 409 });
  q.move(18, move('top', 13, 'next-after-recovery'));
  const added = q.accept(event('新单')).seq;
  assert.ok(added > 18);
  assert.deepEqual(order(q), [7, 18, 13, added]);
  await q.close();
  q = db.open();
  assert.deepEqual(order(q), [7, 18, 13, added]);
  assert.equal(q.store.head().attemptId, 'live-attempt');
});
