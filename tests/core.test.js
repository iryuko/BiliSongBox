import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const api = async () => {
  const core = await import('../src/core/queue.js').catch((err) => {
    if (err.code === 'ERR_MODULE_NOT_FOUND' && err.message.includes('/src/core/queue.js')) return {};
    throw err;
  });
  assert.equal(typeof core.QueueEngine, 'function', '需要真实的持久化队列');
  return core;
};
const event = (id, text = '点歌 ' + id) => ({
  id,
  text,
  roomId: 'r',
  userId: 'user-' + id,
  username: '观众',
});
const track = (id, title = id, artist = '歌手', version = '') => ({ id, title, artist, version });
const turn = () => new Promise((resolve) => setImmediate(resolve));
function fixture() {
  const pending = new Map();
  const plays = [];
  let snap = { state: 'idle', trackId: null };
  const provider = {
    id: 'local',
    label: '测试播放器',
    searchInBackground: true,
    probe: async () => ({ available: true }),
    search: (query) => new Promise((resolve) => pending.set(query, resolve)),
    play: async (song, { attemptId }) => {
      plays.push(song.id);
      snap = { trackId: song.id, attemptId, state: 'playing', positionMs: 0 };
    },
    snapshot: async () => snap,
    stop: async () => {
      snap = { state: 'idle', trackId: null };
    },
  };
  return {
    provider,
    plays,
    found(query, hits = [track(query)]) {
      pending.get(query)(hits);
    },
    advance(p) {
      snap = { ...snap, positionMs: p };
    },
    end() {
      snap = { ...snap, state: 'ended' };
    },
  };
}
async function opened(t, fixture, options = {}) {
  const { QueueEngine } = await api();
  const engine = new QueueEngine({ providers: [fixture.provider], dbPath: ':memory:', ...options });
  t.after(() => engine.close());
  return engine;
}
async function settle(engine) {
  await turn();
  await engine.tick();
  await turn();
}

test('收到先排号，C 先搜完也不会越过 B 或打断 A，重复弹幕不重播', async (t) => {
  const f = fixture(),
    q = await opened(t, f);
  const a = q.accept(event('A'));
  await settle(q);
  f.found('A');
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A']);
  f.advance(350);
  await settle(q);
  assert.equal(q.row(a.seq).status, 'playing');
  const b = q.accept(event('B')),
    c = q.accept(event('C'));
  assert.ok(a.seq < b.seq && b.seq < c.seq);
  assert.equal(q.accept(event('B')).seq, b.seq);
  await settle(q);
  f.found('C');
  await settle(q);
  assert.equal(q.row(c.seq).status, 'ready');
  assert.deepEqual(f.plays, ['A']);
  f.end();
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A']);
  f.found('B');
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A', 'B']);
  f.advance(1000);
  await settle(q);
  f.end();
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A', 'B', 'C']);
});
test('待选保留原位，取消之后迟到的搜索不得复活', async (t) => {
  const f = fixture(),
    q = await opened(t, f);
  const first = q.accept(event('a', '点歌 晴天 周杰伦'));
  const late = q.accept(event('b'));
  await settle(q);
  q.cancel(late.seq);
  f.found('b');
  f.found('晴天 周杰伦', [track('studio', '晴天', '周杰伦'), track('live', '晴天', '周杰伦', 'Live')]);
  await settle(q);
  assert.equal(q.row(late.seq).status, 'cancelled');
  assert.equal(q.row(first.seq).status, 'choice');
  assert.deepEqual(f.plays, []);
  assert.throws(() => q.choose(first.seq, 'other'));
  q.choose(first.seq, 'live');
  await settle(q);
  assert.deepEqual(f.plays, ['live']);
  assert.equal(q.row(first.seq).seq, first.seq);
});
test('可选歌手和带空格歌名使用候选元数据核对', async () => {
  const { parseCommand, matchTracks } = await api();
  assert.deepEqual(parseCommand(' 点歌 qq Hotel California Eagles ', 'netease'), {
    provider: 'qqmusic',
    query: 'Hotel California Eagles',
  });
  assert.deepEqual(parseCommand('点歌晴天', 'local'), { provider: 'local', query: '晴天' });
  assert.equal(parseCommand('点歌', 'local'), null);
  assert.equal(parseCommand('你好', 'local'), null);
  const hits = [track('1', 'Hotel California', 'Eagles'), track('2', 'Hotel California', '别的歌手')];
  assert.deepEqual(
    matchTracks('Hotel California', hits).map((x) => x.id),
    ['1', '2'],
  );
  assert.deepEqual(
    matchTracks('Hotel California Eagles', hits).map((x) => x.id),
    ['1'],
  );
  assert.deepEqual(matchTracks('Hotel California - 未知歌手', hits), []);
});
test('同一事件与断点一起保存，重启能继续检索且不重发结果不明的播放命令', async (t) => {
  const { QueueEngine } = await api(),
    f = fixture();
  const dir = mkdtempSync(path.join(tmpdir(), 'songbox-'));
  let restored;
  t.after(async () => {
    await restored?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const options = { providers: [f.provider], dbPath: path.join(dir, 'queue.sqlite') };
  const old = new QueueEngine(options);
  const a = old.accept(event('A'), { key: 'file', offset: 40 });
  old.accept(event('B'), { key: 'file', offset: 80 });
  await settle(old);
  f.found('A');
  await settle(old);
  assert.deepEqual(f.plays, ['A']);
  await old.close();
  const q = (restored = new QueueEngine(options));
  assert.equal(q.checkpoint('file').offset, 80);
  assert.equal(q.accept(event('A')).seq, a.seq);
  await settle(q);
  f.advance(450);
  await settle(q);
  assert.deepEqual(f.plays, ['A']);
  assert.ok(q.rows().some((row) => row.query === 'B'));
});
test('只允许到队首检索的连接器不会提前调用', async (t) => {
  const f = fixture();
  f.provider.searchInBackground = false;
  const q = await opened(t, f);
  q.accept(event('A'));
  q.accept(event('B'));
  await settle(q);
  assert.throws(() => f.found('B'));
  f.found('A');
  await settle(q);
  await settle(q);
  assert.throws(() => f.found('B'));
  f.advance(300);
  await settle(q);
  f.end();
  await settle(q);
  await settle(q);
  f.found('B');
  await settle(q);
  assert.deepEqual(f.plays, ['A', 'B']);
});
test('播放器只应答命令或停在旧曲时，不宣布目标曲在播', async (t) => {
  const f = fixture();
  f.provider.snapshot = async () => ({ state: 'playing', trackId: 'other', positionMs: 1500 });
  const q = await opened(t, f);
  const a = q.accept(event('A'));
  await settle(q);
  f.found('A');
  await settle(q);
  await settle(q);
  assert.equal(q.row(a.seq).status, 'starting');
  assert.deepEqual(f.plays, ['A']);
});

test('目标曲的进度要实际前进，冻结的非零时间不能把命令标为正在播放', async (t) => {
  const f = fixture();
  let at = 800;
  f.provider.snapshot = async () =>
    f.plays.length ? { state: 'playing', trackId: 'A', positionMs: at } : { state: 'idle' };
  const q = await opened(t, f);
  const a = q.accept(event('A'));
  await settle(q);
  f.found('A');
  await settle(q);
  await settle(q);
  await settle(q);
  assert.equal(q.row(a.seq).status, 'starting');
  at = 950;
  await settle(q);
  assert.equal(q.row(a.seq).status, 'playing');
});
test('权限或平台中断保住队首，同一消息重放不能因一次写库失败而漏单', async (t) => {
  const f = fixture();
  let unavailable = true;
  f.provider.search = async (keyword) => {
    if (unavailable && keyword === 'A')
      throw Object.assign(new Error('需要登录'), { code: 'LOGIN_REQUIRED' });
    return [track(keyword)];
  };
  const q = await opened(t, f);
  q.store.db.exec(
    "CREATE TRIGGER full_disk BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT,'disk full'); END;",
  );
  assert.throws(() => q.accept(event('A'), { key: 'source', offset: 12 }), /disk full/);
  assert.equal(q.checkpoint('source'), null);
  q.store.db.exec('DROP TRIGGER full_disk');
  const a = q.accept(event('A'), { key: 'source', offset: 12 });
  q.accept(event('B'));
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, []);
  assert.equal(q.row(a.seq).status, 'received');
  unavailable = false;
  q.resume();
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A']);
});
test('来源中的未启用平台请求可对账并推进断点，不堵住下一条弹幕', async (t) => {
  const q = await opened(t, fixture());
  const item = event('m', '点歌 qq 未启用平台');
  assert.equal(q.accept(item, { key: 'f', offset: 31 }).ignored, true);
  assert.equal(q.checkpoint('f').offset, 31);
  assert.equal(q.accept(item).duplicate, true);
  assert.ok(q.accept(event('next'), { key: 'f', offset: 62 }).seq);
});

test('当前尝试从派发、结果不明到实播始终固定，结束后按主播设置的顺序各播一次', async (t) => {
  const f = fixture();
  const play = f.provider.play;
  let loseReply;
  f.provider.play = async (song, command) => {
    await play(song, command);
    if (song.id === 'A') await new Promise((_, reject) => { loseReply = reject; });
  };
  const q = await opened(t, f);
  const [a, b, c] = ['A', 'B', 'C'].map((id) => q.accept(event(id)).seq);
  await settle(q);
  f.found('A');
  f.found('B');
  await turn();
  const dispatching = q.tick();
  await turn();
  f.found('C');
  const attempt = q.row(a).attemptId;
  assert.ok(attempt);
  assert.equal(q.row(a).status, 'starting');
  const toNext = { direction: 'top', expectedNeighborSeq: b, requestId: 'c-next' };
  q.move(c, toNext);
  assert.throws(() => q.move(a, { direction: 'down', expectedNeighborSeq: c, requestId: 'current' }), { status: 409 });
  loseReply(new Error('播放命令应答超时'));
  await dispatching;
  assert.equal(q.paused, true);
  assert.equal(q.store.head().attemptId, attempt);
  assert.deepEqual(f.plays, ['A']);
  q.move(c, toNext);
  q.resume();
  await settle(q);
  f.advance(500);
  await settle(q);
  assert.equal(q.row(a).status, 'playing');
  assert.deepEqual(q.rows().map((row) => row.seq), [a, c, b]);
  assert.throws(() => q.move(c, { direction: 'up', expectedNeighborSeq: a, requestId: 'cross-playing' }), { status: 409 });
  assert.equal(q.store.head().attemptId, attempt);
  f.end();
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A', 'C']);
  await settle(q);
  f.advance(500);
  await settle(q);
  f.end();
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['A', 'C', 'B']);
});

test('派发前等待播放器探测时队首改变，迟到的探测不能让旧队首开播', async (t) => {
  const f = fixture();
  const available = f.provider.probe;
  let finishProbe;
  f.provider.probe = () => new Promise((resolve) => { finishProbe = resolve; });
  const q = await opened(t, f);
  const a = q.accept(event('A')).seq, b = q.accept(event('B')).seq;
  await settle(q);
  f.found('A');
  f.found('B');
  await turn();
  const dispatching = q.tick();
  await turn();
  q.move(b, { direction: 'up', expectedNeighborSeq: a, requestId: 'while-probing' });
  finishProbe({ available: true });
  await dispatching;
  assert.deepEqual(f.plays, []);
  f.provider.probe = available;
  await settle(q);
  assert.deepEqual(f.plays, ['B']);
  assert.equal(q.row(a).status, 'ready');
});

test('只能队首检索的项被下移时终止旧任务，迟到结果不能覆盖重新检索', async (t) => {
  const f = fixture();
  f.provider.searchInBackground = false;
  const searches = [];
  f.provider.search = (query, { signal }) => new Promise((resolve) => {
    searches.push({ query, signal, resolve });
  });
  const q = await opened(t, f);
  const a = q.accept(event('A')).seq, b = q.accept(event('B')).seq;
  await settle(q);
  q.move(a, { direction: 'down', expectedNeighborSeq: b, requestId: 'while-searching' });
  await settle(q);
  assert.deepEqual(searches.map((job) => job.query), ['A', 'B']);
  assert.equal(searches[0].signal.aborted, true);
  assert.equal(q.row(a).status, 'received');
  searches[0].resolve([track('wrong', 'A')]);
  searches[1].resolve([track('B')]);
  await settle(q);
  assert.equal(q.row(a).track, null);
  await settle(q);
  f.advance(400);
  await settle(q);
  f.end();
  await settle(q);
  await settle(q);
  assert.deepEqual(searches.map((job) => job.query), ['A', 'B', 'A']);
  searches[2].resolve([track('correct', 'A')]);
  await settle(q);
  assert.deepEqual(f.plays, ['B', 'correct']);
});

test('待选只计队首时间，下移时终止原倒计时，再次轮到后获得完整选择期', async (t) => {
  const f = fixture();
  let now = 1000;
  f.provider.search = async (query) => [track(query + '1', query), track(query + '2', query)];
  const q = await opened(t, f, { now: () => now, choiceMs: 100 });
  const [a, b, c] = ['A', 'B', 'C'].map((id) => q.accept(event(id)).seq);
  await settle(q);
  await settle(q);
  assert.equal(q.row(a).choiceSince, now);
  now += 90;
  q.move(b, { direction: 'top', expectedNeighborSeq: a, requestId: 'b-first' });
  await settle(q);
  assert.equal(q.row(b).choiceSince, now);
  assert.equal(q.row(a).choiceSince, null);
  now += 90;
  q.move(a, { direction: 'up', expectedNeighborSeq: b, requestId: 'a-first-again' });
  await settle(q);
  assert.equal(q.row(a).status, 'choice');
  assert.equal(q.row(a).choiceSince, now);
  assert.equal(q.row(b).choiceSince, null);
  now += 99;
  q.move(c, { direction: 'up', expectedNeighborSeq: b, requestId: 'behind-a' });
  await settle(q);
  assert.equal(q.row(a).status, 'choice');
  now += 1;
  await settle(q);
  assert.equal(q.row(a).status, 'skipped');
  assert.equal(q.store.head().seq, c);
});

test('检索退避跟随原点歌，提前的另一首可播，重回队首仍遵守原重试时间', async (t) => {
  const f = fixture();
  let now = 1000;
  const searches = [];
  f.provider.search = async (query) => {
    searches.push(query);
    if (query === 'A' && searches.length === 1) throw new Error('临时检索失败');
    return [track(query)];
  };
  const q = await opened(t, f, { now: () => now });
  const a = q.accept(event('A')).seq, b = q.accept(event('B')).seq;
  await settle(q);
  const retryAt = q.row(a).retryAt;
  assert.ok(retryAt > now);
  q.move(b, { direction: 'top', expectedNeighborSeq: a, requestId: 'before-backoff' });
  await settle(q);
  assert.deepEqual(f.plays, ['B']);
  await settle(q);
  f.advance(450);
  await settle(q);
  f.end();
  await settle(q);
  now = retryAt - 1;
  await settle(q);
  assert.deepEqual(searches, ['A', 'B']);
  assert.equal(q.row(a).retryAt, retryAt);
  assert.equal(q.row(a).searchTries, 1);
  now = retryAt;
  await settle(q);
  await settle(q);
  assert.deepEqual(f.plays, ['B', 'A']);
});

test('普通点歌先查首选平台、其他平台、最后本地，命中后保留原单和播放来源', async t => {
  const calls = [];
  const catalogs = {
    netease: {同名:[track('n','同名')], 版本:[track('n1','版本'),track('n2','版本')], 指定:[track('wrong','指定','别人')]},
    qqmusic: {同名:[track('q','同名')], 跨平台:[track('q2','跨平台')]},
    local: {同名:[track('l','同名')], 版本:[track('l2','版本')], 指定:[track('l3','指定','甲')]},
  };
  const providers = Object.entries(catalogs).map(([id, songs]) => ({
    id, searchInBackground:true,
    async search(query) { calls.push([query,id]); return songs[query.split(' ')[0]] || []; },
  }));
  const q = await opened(t, {}, {providers});
  q.pause();
  const queries = ['同名','跨平台','指定 甲','版本'];
  const orders = queries.map(query => q.accept(event(query)).seq);
  for (let i=0; i<12; i++) await settle(q);
  assert.deepEqual(orders.map(seq => [q.row(seq).provider,q.row(seq).track?.id,q.row(seq).status]), [
    ['netease','n','ready'],['qqmusic','q2','ready'],['local','l3','ready'],['netease',undefined,'choice'],
  ]);
  assert.deepEqual(q.rows().map(row => row.seq),orders);
  for (const [i,expected] of [['同名',['netease']],['跨平台',['netease','qqmusic']],['指定 甲',['netease','qqmusic','local']],['版本',['netease']]])
    assert.deepEqual(calls.filter(([query])=>query===i).map(([,id])=>id),expected);
  q.choose(orders[3],'n2');
  assert.equal(q.row(orders[3]).track.id,'n2');
  q.setSettings({defaultProvider:'qqmusic'});
  const host=q.accept(event('host'),null,{manual:true,literalQuery:'同名'}).seq;
  const pinned=q.accept(event('兼容','点歌 本地 同名')).seq;
  for(let i=0;i<3;i++) await settle(q);
  assert.equal(q.row(host).track.id,'q');
  assert.equal(q.row(pinned).track.id,'l');
});

test('平台限流时仍能从本地接单，无本地版本时保留错误并可在原单重试', async t => {
  let restored=false;
  const online={id:'netease',label:'网易云',searchInBackground:true,addTrack() {},
    async search(query) {
      if(restored) return [track('online',query)];
      throw Object.assign(new Error('目录限流'),{code:'RATE_LIMIT'});
    }};
  const local={id:'local',searchInBackground:true,async search(query) {
    return query==='应急歌曲' ? [track('disk',query)] : [];
  }};
  const q=await opened(t,{}, {providers:[local,online]});
  q.setSettings({defaultProvider:'netease'});
  q.pause();
  const first=q.accept(event('应急歌曲')).seq;
  const second=q.accept(event('尚缺歌曲')).seq;
  for(let i=0;i<6;i++) await settle(q);
  assert.equal(q.row(first).track?.id,'disk');
  assert.equal(q.row(second).status,'choice');
  assert.match(q.row(second).reason,/目录限流/);
  restored=true;
  q.retry(second);
  for(let i=0;i<3;i++) await settle(q);
  assert.equal(q.row(second).track?.id,'online');
});

test('跨音源查找中重启，保留原单顺序，从尚未查完的平台继续', async t => {
  const { QueueEngine } = await api();
  const dir = mkdtempSync(path.join(tmpdir(), 'songbox-search-order-'));
  const calls = [];
  const remote = {
    id:'netease', searchInBackground:true,
    async search(query) { calls.push('netease ' + query); return []; },
  };
  const local = {
    id:'local', searchInBackground:true,
    async search(query) { calls.push('local ' + query); return [track('local-' + query,query)]; },
  };
  const options = {providers:[local,remote], dbPath:path.join(dir,'queue.sqlite')};
  let engine = new QueueEngine(options);
  t.after(async () => { await engine.close(); rmSync(dir,{recursive:true,force:true}); });
  engine.pause();
  const first = engine.accept(event('第一首')).seq;
  const second = engine.accept(event('第二首')).seq;
  engine.move(second,{direction:'top',expectedNeighborSeq:first,requestId:'提到前面'});
  await settle(engine);
  assert.deepEqual(calls,['netease 第二首','netease 第一首']);
  await engine.close();
  engine = new QueueEngine(options);
  assert.equal(engine.accept(event('第一首')).seq,first);
  await settle(engine);
  assert.deepEqual(engine.rows().map(row=>[row.seq,row.status,row.track?.id]),[
    [second,'ready','local-第二首'],[first,'ready','local-第一首'],
  ]);
  assert.deepEqual(calls,['netease 第二首','netease 第一首','local 第二首','local 第一首']);
});

test('曲库选择按文件编号持久化，重复提交与播放中重启均不改选其他录音',async t=>{
  const {QueueEngine}=await api();
  const dir=mkdtempSync(path.join(tmpdir(),'songbox-selection-'));
  const recordings=[track('first','春天'),track('second','春天')];
  const provider={id:'local',listTracks:()=>recordings,live:()=>false};
  const options={providers:[provider],builtin:true,dbPath:path.join(dir,'queue.sqlite')};
  let q=new QueueEngine(options);
  t.after(async()=>{await q.close();rmSync(dir,{recursive:true,force:true});});
  const select={manual:true,provider:'local',literalQuery:'春天 歌手',trackId:'second'};
  const {seq}=q.accept(event('select'),null,select);
  assert.equal(q.row(seq).track.id,'second');
  q.store.update(seq,{status:'playing',attemptId:'playing-before-restart',positionMs:5800});
  await q.close();
  q=new QueueEngine(options);
  assert.equal(q.row(seq).track.id,'second');
  assert.equal(q.row(seq).status,'ready');
  assert.equal(q.row(seq).attemptId,null);
  assert.equal(q.row(seq).positionMs,-1);
  recordings.pop();
  assert.equal(q.accept(event('select'),null,select).seq,seq);
  assert.throws(()=>q.accept(event('other'),null,select),/请重新选择/);
  assert.equal(q.rows().length,1);
});
