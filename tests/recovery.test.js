import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QueueEngine } from '../src/core/queue.js';
import { createDesktopProviders } from '../src/music/desktop.js';
import { createSongBox } from '../src/app.js';
import { setTimeout as delay } from 'node:timers/promises';

const first = { url: 'https://music.163.com/song?id=10101', title: '测试甲', artist: '版本甲' };
const next = { url: 'https://music.163.com/song?id=10102', title: '测试乙', artist: '版本乙' };
async function walk(q, check) {
  for (let i = 0; i < 12; i++) {
    await q.tick();
    await new Promise((resolve) => setImmediate(resolve));
    if (check()) return;
  }
  assert.fail(
    '未到达预期队列状态，' +
      JSON.stringify(q.rows().map(({ seq, status, reason }) => ({ seq, status, reason }))),
  );
}
function setup(t) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'songbox-recovery-'));
  let runtime;
  async function close() {
    if (!runtime) return;
    await runtime.q.close();
    runtime.providers.forEach((p) => p.close());
    runtime = null;
  }
  function open() {
    const providers = createDesktopProviders({ dataDir, env: {}, platform: 'linux' });
    const q = new QueueEngine({ dbPath: path.join(dataDir, 'queue.sqlite'), providers });
    q.setSettings({ defaultProvider: 'netease' });
    runtime = { q, providers, p: providers.find((p) => p.id === 'netease') };
    return runtime;
  }
  t.after(async () => {
    await close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { open, close };
}
function accept(q, id, song) {
  return q.accept({ roomId: '101', id, text: '点歌 ' + song.title, userId: id, username: '测试' }).seq;
}

test('重启后撤回过时的正在播放标记，等同一尝试重新确认', async (t) => {
  const disk = setup(t);
  let { p, q } = disk.open();
  const song = await p.addTrack(first),
    seq = accept(q, 'a', song);
  await walk(q, () => !!p.pending());
  const attemptId = p.pending().attemptId;
  p.report({ attemptId, trackId: song.id, state: 'playing' });
  await walk(q, () => q.row(seq).status === 'playing');
  await disk.close();
  ({ p, q } = disk.open());
  assert.equal(q.row(seq).status, 'starting');
  await q.tick();
  assert.equal(q.row(seq).status, 'starting');
  assert.equal(q.row(seq).attemptId, attemptId);
  p.report({ attemptId, trackId: song.id, state: 'ended' });
  await walk(q, () => q.row(seq).status === 'done');
});

test('停声切歌后重启，旧客户端交接不能堵住同平台下一首', async (t) => {
  const disk = setup(t);
  let { p, q } = disk.open();
  const a = await p.addTrack(first),
    b = await p.addTrack(next);
  const firstSeq = accept(q, 'first', a);
  await walk(q, () => !!p.pending());
  const { attemptId } = p.pending();
  p.report({ attemptId, trackId: a.id, state: 'paused' });
  await q.skip(attemptId);
  assert.equal(q.row(firstSeq).status, 'skipped');
  await disk.close();
  ({ p, q } = disk.open());
  const secondSeq = accept(q, 'second', b);
  await walk(q, () => p.pending()?.trackId === b.id);
  assert.equal(p.pending().attemptId, q.row(secondSeq).attemptId);
});

test('崩溃在队列提交与客户端派发之间，只重试已证实未发出的尝试', async (t) => {
  const disk = setup(t);
  let { p, q } = disk.open();
  const song = await p.addTrack(first),
    seq = accept(q, 'a', song);
  q.store.update(seq, {
    status: 'starting',
    track: song,
    attemptId: 'before-handoff',
    attemptAt: Date.now(),
    lastAdvanceAt: Date.now(),
  });
  await disk.close();
  ({ p, q } = disk.open());
  await walk(q, () => !!p.pending());
  assert.equal(p.pending().trackId, song.id);
  assert.notEqual(p.pending().attemptId, 'before-handoff');
  await assert.rejects(() => p.play(song, { attemptId: 'before-handoff' }));
});

test('正式 HTTP 入口先登记网易云与 QQ 曲目，按序人工回报且不会控制真实客户端', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'songbox-platforms-'));
  const app = await createSongBox({ profile: 'live', env: {BILISONGBOX_PLAYER:'desktop'}, dataDir: dir, intervalMs: 20 });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + (await app.listen(0));
  const cookie = (await fetch(url + '/console')).headers.get('set-cookie').split(';')[0];
  async function call(route, body) {
    const r = await fetch(url + '/api/v1/' + route, {
      headers: { cookie, 'Content-Type': 'application/json', 'X-Songbox-Request': '1' },
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(r.ok, await r.clone().text());
    return r.json();
  }
  async function waitFor(predicate) {
    for (let i = 0; i < 100; i++) {
      const s = await call('state');
      if (predicate(s)) return s;
      await delay(20);
    }
    assert.fail('等待平台回报超时');
  }
  await call('music/netease/catalog', first);
  const a = await call('queue', { requestId: 'test-1', query: '测试甲 版本甲', provider: 'netease' });
  const b = await call('queue', { requestId: 'test-2', query: '测试乙 版本乙', provider: 'qqmusic' });
  const qa = await waitFor(
    (s) =>
      s.desktopTarget?.provider === 'netease' &&
      s.queue.some((r) => r.seq === b.seq && r.status === 'choice'),
  );
  const claimed = qa.desktopTarget;
  assert.equal(qa.playing.status, 'starting');
  await call('music/qqmusic/catalog', {
    ...next,
    url: 'https://y.qq.com/n/ryqq/songDetail/0039ABCDEF1234',
  });
  await call('queue/' + b.seq + '/retry', {});
  await waitFor((s) => s.queue.some((r) => r.seq === b.seq && r.status === 'ready'));
  await call('music/netease/report', { ...claimed, state: 'playing' });
  await waitFor((s) => s.playing.seq === a.seq && s.playing.status === 'playing');
  await call('music/netease/report', { ...claimed, state: 'ended' });
  const qb = await waitFor((s) => s.desktopTarget?.provider === 'qqmusic');
  assert.equal(qb.playing.seq, b.seq);
  assert.equal(qb.desktopTarget.trackId, '0039ABCDEF1234');
  await call('music/qqmusic/report', { ...qb.desktopTarget, state: 'ended' });
  const end = await waitFor((s) => s.recent.length === 2);
  assert.deepEqual(
    end.recent.map((r) => r.status),
    ['done', 'done'],
  );
});

test('旧客户端占用时可核对旧尝试停声，再按原排号派发新曲', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'songbox-orphan-'));
  const app = await createSongBox({ profile: 'live', dataDir: dir, env: {BILISONGBOX_PLAYER:'desktop'}, intervalMs: 25 });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + (await app.listen(0));
  const cookie = (await fetch(url + '/console')).headers.get('set-cookie').split(';')[0];
  const p = app.engine.providers.get('netease');
  const a = await p.addTrack(first),
    b = await p.addTrack(next);
  await p.play(a, { attemptId: 'old-playing' });
  app.engine.setSettings({ defaultProvider: 'netease' });
  const seq = accept(app.engine, 'new-song', b);
  await walk(app.engine, () => app.engine.paused);
  const view = await (await fetch(url + '/api/v1/state', { headers: { cookie } })).json();
  assert.equal(view.desktopTarget.orphan, true);
  const report = await fetch(url + '/api/v1/music/netease/report', {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json', 'X-Songbox-Request': '1' },
    body: JSON.stringify({ attemptId: 'old-playing', trackId: a.id, state: 'paused' }),
  });
  assert.equal(report.status, 200);
  app.engine.resume();
  await walk(app.engine, () => p.pending()?.trackId === b.id);
  assert.equal(app.engine.row(seq).attemptId, p.pending().attemptId);
});
