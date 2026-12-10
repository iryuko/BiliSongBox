import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('本地真实音频、单一浏览器租约、匹配尝试的进度及单曲结束', async (t) => {
  const m = await import('../src/music/local.js').catch(() => ({}));
  assert.equal(typeof m.LocalPlayer, 'function', '需要本地音频提供器');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'songbox-local-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, '晴天 - 测试者.wav'), Buffer.from('fixture'));
  const p = new m.LocalPlayer({ musicDir: dir });
  const tracks = await p.search('晴天 测试者');
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].artist, '测试者');
  assert.equal((await p.probe()).available, false);
  const { lease } = p.claim('browser1');
  assert.throws(() => p.claim('browser2'));
  await p.play(tracks[0], { attemptId: 'one' });
  const job = p.poll(lease).job;
  assert.equal(job.trackId, tracks[0].id);
  assert.ok(job.url.startsWith('/media/'));
  assert.throws(() => p.report({ lease, attemptId: 'old', trackId: job.trackId, state: 'ended' }));
  p.report({
    lease,
    attemptId: 'one',
    trackId: job.trackId,
    state: 'playing',
    positionMs: 345,
    durationMs: 5200,
  });
  assert.equal((await p.snapshot()).positionMs, 345);
  p.report({
    lease,
    attemptId: 'one',
    trackId: job.trackId,
    state: 'ended',
    positionMs: 5200,
    durationMs: 5200,
  });
  assert.equal((await p.snapshot()).state, 'ended');
  assert.equal(p.mediaPath('../secret'), null);
});
