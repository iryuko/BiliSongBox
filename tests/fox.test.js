import assert from 'node:assert/strict';
import test from 'node:test';
import { createFoxTimeline } from '../web/fox.js';

const row = { seq: 7, status: 'playing' };
const idle = { playing: null, queue: [], recent: [] };
const active = { ...idle, playing: row, queue: [row] };

test('狐狸只短暂接单，连续点歌不延长动作，移除已接的单子立即放下磁带', () => {
  const pose = createFoxTimeline();
  const waiting = { ...idle, queue: [{ seq: 1 }, { seq: 2 }] };
  assert.equal(pose({ state: idle }, 0), 'idle');
  assert.equal(pose({ state: waiting }, 100), 'cue');
  assert.equal(pose({ state: waiting, received: 1 }, 200), 'request');
  assert.equal(pose({ state: waiting, received: 2 }, 1900), 'request');
  assert.equal(pose({ state: waiting }, 2200), 'cue');
  assert.equal(pose({ state: waiting, received: 2 }, 6300), 'request');
  assert.equal(pose({ state: idle }, 6400), 'idle');
});

test('同一首开播抢先放下磁带，按实际播放位置哼唱，暂停时停止', () => {
  const pose = createFoxTimeline();
  const play = { state: active, playing: true, durationMs: 180000 };
  assert.equal(pose({ state: { ...idle, queue: [row] }, received: 7 }, 0), 'request');
  assert.equal(pose(play, 500), 'listen');
  assert.equal(pose({ ...play, positionMs: 15990 }, 3600), 'listen');
  assert.equal(pose({ ...play, positionMs: 16000 }, 3610), 'sing');
  assert.equal(pose({ ...play, positionMs: 19000 }, 6610), 'listen');
  assert.equal(pose({ ...play, positionMs: 58000 }, 45610), 'sing');
  assert.equal(pose({ ...play, playing: false }, 45700), 'cue');
  assert.equal(pose({ ...play, state: null }, 46000), 'idle');
});

test('短曲中段哼唱，人工确认的歌曲不把暂停时长算入听歌时间', () => {
  const pose = createFoxTimeline();
  const clip = { state: active, playing: true, durationMs: 4600 };
  assert.equal(pose({ ...clip, positionMs: 0 }, 0), 'listen');
  assert.equal(pose({ ...clip, positionMs: 2400 }, 2400), 'sing');
  const manual = { state: { ...active, desktopTarget: { manual: true } }, playing: true };
  assert.equal(pose({ ...manual, playing: false }, 3000), 'cue');
  assert.equal(pose(manual, 16000), 'listen');
  assert.equal(pose(manual, 32000), 'sing');
});

test('只在实际听过的最后一首正常播完后短暂比心，重载、切歌、失败和接续播放不触发', () => {
  const done = { ...idle, recent: [{ seq: 10, status: 'cancelled' }, { seq: 7, status: 'done' }] };
  const pose = createFoxTimeline();
  assert.equal(pose({ state: done }, 0), 'idle');
  assert.equal(pose({ state: active, playing: true }, 300), 'listen');
  assert.equal(pose({ state: active, ended: true }, 4000), 'listen');
  assert.equal(pose({ state: done }, 4200), 'thanks');
  assert.equal(pose({ state: done }, 6600), 'idle');
  for (const status of ['cancelled', 'failed', 'skipped']) {
    const check = createFoxTimeline();
    check({ state: active, playing: true }, 0);
    assert.equal(check({ state: { ...idle, recent: [{ seq: 7, status }] } }, 4000), 'idle');
  }
  pose({ state: active, playing: true }, 7000);
  assert.equal(pose({ state: { ...done, queue: [{ seq: 2 }] } }, 10000), 'cue');
  assert.equal(pose({ state: done }, 11000), 'idle');
});
