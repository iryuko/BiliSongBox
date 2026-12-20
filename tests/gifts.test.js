import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QueueEngine } from '../src/core/queue.js';
import { SourceManager } from '../src/sources.js';
import { BrowserRoom } from '../src/browser-room.js';
import { Connections, inputSettings } from '../src/connections.js';
import { createDesktopProviders } from '../src/music/desktop.js';

const roomId = '101';
const env = { BILI_APP_ID: '1', BILI_IDENTITY_CODE: 'sample-code',
  BILI_ACCESS_KEY_ID: 'sample-key', BILI_ACCESS_KEY_SECRET: 'sample-secret' };
const anchorId = 'opaque-anchor-id';
const userId = 'opaque-viewer-id';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'songbox-gift-'));
  let now = 1_800_000_000_000;
  let snapshot;
  const provider = {
    id: 'local',
    async search(query) { return query === '无此歌' ? [] : [{ title: query, id: 'song' }]; },
    async probe() { return { available: true }; },
    async snapshot() { return snapshot; },
    async play(track, { attemptId }) { snapshot = { trackId: track.id, attemptId, state: 'starting' }; },
    async stop() { snapshot = { state: 'idle' }; },
  };
  let engine;
  function open() {
    engine = new QueueEngine({ dbPath: path.join(dir, 'queue.sqlite'), now: () => now, providers: [provider] });
    return engine;
  }
  const q = open();
  q.setSettings({ roomId });
  t.after(async () => { await engine.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    q, now: () => now, advance(ms) { now += ms; },
    playing(positionMs) { snapshot = { ...snapshot, state: 'playing', positionMs }; },
    async restart() { await engine.close(); return open(); },
    dm(id = 'dm', changes = {}) {
      return { id, roomId, userId, username: '听众', text: '点歌 晴天', timestamp: now, ...changes };
    },
    gift(id = 'gift', changes = {}) {
      return { type: 'gift', roomId, data: {
        room_id: 101, msg_id: id, open_id: userId, uname: '听众', gift_name: '普通礼物',
        paid: true, price: 100, r_price: 100, gift_num: 3, timestamp: Math.floor(now / 1000),
        anchor_info: { open_id: anchorId }, ...changes,
      } };
    },
  };
}
const verify = q => q.receiveOfficial({ type: 'verified', roomId, anchorId });
const end = q => q.receiveOfficial({type:'end',roomId,data:{room_id:101,open_id:anchorId,timestamp:q.now()/1000}});
const send = (q, event) => q.accept(event, null, { official: true });
const account = q => q.gifts.view().accounts[0];
const transactions = q => q.gifts.view().transactions.map(row => row.type);

async function walk(q, seq, status) {
  for (let i = 0; i < 10; i++) {
    await q.tick();
    await new Promise(resolve => setImmediate(resolve));
    if (q.row(seq)?.status === status) return;
  }
  assert.fail('未进入预期状态 ' + status + '，实际为 ' + q.row(seq)?.status);
}

test('默认免费，错误门槛或模式不能覆盖原设置，主播手动点歌不受送礼限制', t => {
  const { q, dm } = fixture(t);
  assert.ok(q.accept(dm()).seq);
  assert.equal(q.settings.giftMode, 'free');
  assert.equal(q.settings.giftPrice, 300);
  for (const giftPrice of [0, -5, 1.2, '300', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => q.setSettings({ giftMode: 'lifetime', giftPrice }), { status: 400 });
    assert.equal(q.settings.giftMode, 'free');
  }
  for (const giftMode of ['unknown','perSong','perLive']) assert.throws(() => q.setSettings({giftMode}), {status:400});
  q.setSettings({ giftMode: 'lifetime' });
  assert.ok(q.accept(dm('manual'), null, { manual: true }).seq);
  assert.equal(q.accept(dm('viewer')).ignored, true);
  assert.equal(q.gifts.view().accounts.length, 0);
});

test('每人同时点歌上限按 ID 计入正在播放的歌，改小不删歌，播完或取消释放名额', t => {
  const {q,dm}=fixture(t);
  assert.equal(q.settings.perUserLimit,3);
  q.setSettings({perUserLimit:4});
  for(let i=1;i<=4;i++) assert.ok(q.accept(dm(String(i))).seq);
  q.setRow(1,{status:'playing'});
  assert.match(q.accept(dm('full',{username:'改名'})).reason,/四首|4 首/);
  assert.ok(q.accept(dm('other',{userId:'other'})).seq);
  assert.ok(q.accept(dm('host',{userId:'host'}),null,{manual:true}).seq);
  q.setSettings({perUserLimit:5});
  assert.ok(q.accept(dm('fifth')).seq);
  q.setSettings({perUserLimit:4});
  assert.equal(q.rows().length,7);
  q.cancel(2);
  assert.equal(q.accept(dm('still-full')).ignored,true);
  q.setRow(1,{status:'done'});
  assert.ok(q.accept(dm('refill')).seq);
  assert.equal(q.accept(dm('blocked')).ignored,true);
});

test('可调上限同步作用于五秒礼物等待和解锁入队，额度变化不清空在等的单', t => {
  const {q,dm,gift,advance}=fixture(t);
  q.setSettings({giftMode:'lifetime',perUserLimit:4});
  verify(q);
  const order=i=>send(q,dm(String(i),{text:'点歌 歌曲'+i}));
  for(let i=1;i<=4;i++) assert.ok(order(i).waiting);
  assert.match(order(5).reason,/等待礼物的请求已满/);
  q.setSettings({perUserLimit:5});
  assert.ok(order(6).waiting);
  assert.equal(q.gifts.view().waiting,5);
  advance(4999);
  q.receiveOfficial(gift());
  assert.deepEqual(q.rows().map(r=>r.query),['歌曲1','歌曲2','歌曲3','歌曲4','歌曲6']);
  assert.equal(q.gifts.view().waiting,0);
  assert.match(order(7).reason,/五首|5 首/);
  assert.equal(q.gifts.view().accounts[0].credited,300);
});

test('礼物等待中调低上限按新值顺序入队，超额单不留在等待区',t=>{
  const {q,dm,gift}=fixture(t);
  q.setSettings({giftMode:'lifetime',perUserLimit:5});
  verify(q);
  for(let i=0;i<5;i++) assert.ok(send(q,dm('order-'+i,{text:'点歌 歌曲'+i})).waiting);
  q.setSettings({perUserLimit:1});
  q.receiveOfficial(gift());
  assert.deepEqual(q.rows().map(r=>r.query),['歌曲0']);
  assert.equal(q.gifts.view().waiting,0);
});

test('网页和日志伪造主播、用户及平台消息编号不生效，也不阻塞同编号的官方消息', async t => {
  const { q, dm, gift } = fixture(t);
  q.setSettings({ giftMode: 'lifetime', logPath: path.join(os.tmpdir(), 'sample') });
  const adapters = {};
  const manager = new SourceManager({ engine: q, env, makeAdapter(mode, opts) {
    adapters[mode] = opts;
    return { start() { opts.onStatus({ status: 'connected' }); }, stop() {} };
  } });
  t.after(() => manager.close());
  await manager.restore(q.settings);
  const official = adapters.openlive;
  official.onOfficial({ type: 'verified', roomId, anchorId });
  official.onOfficial(gift());
  const browser = new BrowserRoom({ engine: q });
  const auth = 'Bearer ' + browser.pair().token;
  const batch = { roomId, sessionId: 'sample-tab', panelReady: true };
  const { lease } = browser.receive(auth, batch);
  const forged = dm('fake', { userId: anchorId, official: true, manual: true, platformMessageId: 'anchor' });
  browser.receive(auth, { ...batch, lease, batchNo: 1, events: [forged] });
  adapters.logtail.onEvent({ ...dm('viewer'), idKind: 'platform', official: true }, { key: 'log', offset: 42 });
  assert.equal(q.checkpoint('log').offset, 42);
  assert.equal(q.rows().length, 0);
  assert.equal(account(q).credited, 300);
  official.onEvent(dm('anchor', { userId: anchorId }));
  official.onEvent(dm('viewer'));
  assert.equal(q.rows().length, 2);
  assert.equal(account(q).unlocked, true);
  await manager.reconnect(q.settings, 'openlive');
  assert.equal(q.gifts.publicView().verified, false);
  official.onOfficial(gift('old'));
  official.onEvent(dm('expired', { userId: anchorId }));
  assert.equal(account(q).credited, 300);
  assert.equal(q.rows().length, 2);
});

test('仅计当前已鉴权房间、匹配主播且金额明确的普通付费礼物，按消息号去重', t => {
  const { q, dm, gift } = fixture(t);
  q.setSettings({ giftMode: 'lifetime' });
  q.receiveOfficial(gift('unverified'));
  assert.equal(send(q, dm('anchor', { userId: anchorId })).ignored, true);
  verify(q);
  for (const [i, changes] of [
    { room_id: 102 }, { room_id: [101] }, { open_id: '' }, { open_id: 7 }, { anchor_info: { open_id: 'wrong' } },
    { paid: false }, { paid: 'true' }, { msg_id: '' }, { r_price: 200 }, { r_price: 0 },
    { price: -100, r_price: -100 }, { gift_num: 0 }, { gift_num: 1.25 }, { gift_num: Number.MAX_SAFE_INTEGER },
    { combo_gift: true }, { combo_info: [] }, { combo_info: { combo_count: 2 } }, { blind_gift: { status: true } },
    { timestamp: 0 }, { timestamp: 1_800_010_000 },
  ].entries()) q.receiveOfficial(gift('invalid' + i, changes));
  assert.equal(q.gifts.view().accounts.length, 0);
  q.receiveOfficial(gift('first', { combo_gift: false, blind_gift: { status: false, blind_gift_id: 0 } }));
  q.receiveOfficial(gift('first'));
  q.receiveOfficial(gift('second', { gift_num: 2 }));
  assert.equal(account(q).credited, 500);
  assert.equal(transactions(q).filter(x => x === 'credit').length, 2);
  assert.equal(send(q, dm('missing', { userId: '', username: '听众' })).ignored, true);
  assert.equal(send(q, dm('other', { userId: 'different-id', username: '听众' })).ignored, true);
  assert.equal(q.rows().length, 0);
  assert.doesNotMatch(JSON.stringify(q.gifts.view()), /opaque-|sample-secret/);
  assert.deepEqual(q.gifts.publicView(), { mode: 'lifetime', price: 300, active: true, verified: true, giftReceived: true });
});

test('公开规则只报告本次鉴权后成功入账的礼物，拒收、回滚、重复推送或重启不能证明当前礼物权限', async t => {
  const f = fixture(t);
  let q = f.q;
  q.setSettings({ giftMode: 'lifetime' });
  verify(q);
  q.receiveOfficial(f.gift('free', { paid: false }));
  assert.equal(q.gifts.publicView().giftReceived, false);
  send(q, f.dm());
  q.store.db.exec(`CREATE TRIGGER abort_wait BEFORE INSERT ON gift_ledger
    WHEN new.type='unlock' BEGIN SELECT RAISE(ABORT, 'queue failed'); END`);
  assert.throws(() => q.receiveOfficial(f.gift()), /queue failed/);
  assert.equal(q.gifts.publicView().giftReceived, false);
  assert.equal(q.gifts.view().waiting, 1);
  assert.equal(q.gifts.view().accounts.length, 0);
  q.store.db.exec('DROP TRIGGER abort_wait');
  q.receiveOfficial(f.gift());
  assert.equal(q.gifts.publicView().giftReceived, true);
  q = await f.restart();
  verify(q);
  q.receiveOfficial(f.gift());
  assert.equal(q.gifts.publicView().giftReceived, false);
  q.receiveOfficial(f.gift('fresh'));
  assert.equal(q.gifts.publicView().giftReceived, true);
  end(q);
  assert.equal(q.gifts.publicView().giftReceived, false);
  f.advance(2000);
  q.receiveOfficial(f.gift('another'));
  assert.equal(q.gifts.publicView().giftReceived, true);
  q.receiveOfficial({ type: 'verified', roomId, anchorId: 'other-host' });
  assert.equal(q.gifts.publicView().giftReceived, false);
  assert.equal(q.gifts.view().accounts.length, 0);
});

test('跨下播和重启累积 1+2 个电池，同一身份改名后永久可点，重复消息不重复入账', async t => {
  const f = fixture(t);
  let q = f.q;
  q.setSettings({giftMode:'lifetime'});
  verify(q);
  q.receiveOfficial(f.gift('first',{gift_num:1}));
  assert.equal(account(q).unlocked,false);
  assert.ok(send(q,f.dm('pending')).waiting);
  end(q);
  assert.equal(q.gifts.view().waiting,0);
  f.advance(86400000);
  q = await f.restart();
  assert.equal(account(q).credited,100);
  assert.equal(send(q,f.dm('no-auth')).ignored,true);
  verify(q);
  q.receiveOfficial(f.gift('first',{gift_num:1}));
  q.receiveOfficial(f.gift('second',{gift_num:2,uname:'新名字'}));
  assert.equal(account(q).credited,300);
  assert.equal(account(q).unlocked,true);
  assert.equal(q.gifts.view().unlockedCount,1);
  assert.equal(q.rows().length,0);
  const unlockedAt=account(q).unlockedAt;
  const a=send(q,f.dm('one',{username:'又一次改名'}));
  assert.ok(a.seq);
  assert.equal(send(q,f.dm('one')).seq,a.seq);
  assert.ok(send(q,f.dm('two')).seq);
  assert.ok(send(q,f.dm('other',{username:'新名字',userId:'other'})).waiting);
  end(q);
  f.advance(86400000);
  q = await f.restart();
  verify(q);
  assert.equal(q.gifts.publicView().giftReceived,false);
  assert.ok(send(q,f.dm('three')).seq);
  assert.equal(account(q).unlockedAt,unlockedAt);
  assert.equal(transactions(q).filter(x=>x==='unlock').length,1);
  assert.equal(q.rows().length,3);
});

test('免费期间记录已核验礼物，降低门槛立即生效，切换模式或提高门槛不撤销解锁', async t => {
  const {q,dm,gift} = fixture(t);
  verify(q);
  q.receiveOfficial(gift('free',{gift_num:2}));
  assert.equal(account(q).credited,200);
  assert.equal(account(q).unlocked,false);
  assert.ok(q.accept(dm('any',{userId:'other'})).seq);
  q.setSettings({giftMode:'lifetime'});
  assert.ok(send(q,dm('under')).waiting);
  q.setSettings({giftPrice:200});
  assert.equal(q.gifts.view().waiting,0);
  assert.equal(q.gifts.view().unlockedCount,1);
  assert.ok(send(q,dm('new')).seq);
  q.setSettings({giftMode:'free'});
  q.setSettings({giftMode:'lifetime',giftPrice:800});
  assert.ok(send(q,dm('again')).seq);
  q.receiveOfficial(gift('little',{open_id:'other',gift_num:7}));
  assert.ok(send(q,dm('other',{userId:'other'})).waiting);
  assert.equal(q.gifts.view().unlockedCount,1);
});

test('先到的多条点歌等本人礼物，达标时按顺序一起入队，不复活超时单', async t => {
  const {q,dm,gift,advance} = fixture(t);
  q.setSettings({giftMode:'lifetime'});
  verify(q);
  assert.ok(send(q,dm('past')).waiting);
  advance(6000);
  await q.tick();
  assert.equal(q.gifts.view().waiting,0);
  assert.equal(transactions(q)[0],'reject');
  const early = dm('early');
  assert.ok(send(q,early).waiting);
  assert.ok(send(q,early).duplicate);
  assert.ok(send(q,dm('next',{text:'点歌 后来'})).waiting);
  advance(3000);
  q.receiveOfficial(gift('other',{open_id:'different-id'}));
  assert.equal(q.rows().length,0);
  q.receiveOfficial(gift('delayed'));
  assert.deepEqual(q.rows().map(row=>row.query),['晴天','后来']);
  assert.equal(send(q,early).seq,q.rows()[0].seq);
  assert.equal(q.gifts.view().waiting,0);
  assert.ok(send(q,dm('past')).ignored);
  assert.ok(send(q,dm('fresh')).seq);
});

test('取消、查无此歌、切歌、播放与重启均不扣款，解锁只记一次', async t => {
  const f = fixture(t);
  let q = f.q;
  q.setSettings({giftMode:'lifetime'});
  verify(q);
  q.receiveOfficial(f.gift());
  q.cancel(send(q,f.dm()).seq);
  await walk(q,send(q,f.dm('bad',{text:'点歌 无此歌'})).seq,'failed');
  const third=send(q,f.dm('skip'));
  await walk(q,third.seq,'starting');
  await q.skip(q.row(third.seq).attemptId);
  const {seq}=send(q,f.dm('play'));
  await walk(q,seq,'starting');
  q=await f.restart();
  verify(q);
  f.playing(0);
  await q.tick();
  f.playing(1100);
  await walk(q,seq,'playing');
  q=await f.restart();
  verify(q);
  f.playing(1200);
  await q.tick();
  f.playing(2300);
  await walk(q,seq,'playing');
  await q.skip(q.row(seq).attemptId);
  assert.equal(account(q).credited,300);
  assert.deepEqual(transactions(q),['unlock','credit']);
  assert.ok(send(q,f.dm('more')).seq);
});

test('新场次拒绝延迟回执，切换房间、主播均隔离，切回原房间保留权限', t => {
  const { q, dm, gift, now, advance } = fixture(t);
  q.setSettings({ giftMode:'lifetime' });
  verify(q);
  const start = () => q.receiveOfficial({type:'start',roomId,data:{
    room_id:101,open_id:anchorId,timestamp:now()/1000,
  }});
  start();
  q.receiveOfficial(gift());
  start();
  const late=gift('late');
  advance(10000);
  start();
  q.receiveOfficial(late);
  assert.equal(account(q).credited,300);
  const connections = new Connections(q,{});
  for (const room of ['102','101']) {
    const body={roomId:room};
    connections.save('openlive',body,inputSettings(q.settings,body));
    assert.equal(q.gifts.view().verified,false);
    advance(2000);
    q.receiveOfficial({type:'verified',roomId:room,anchorId});
    if (room==='102') {
      assert.equal(q.gifts.view().accounts.length,0);
      assert.ok(send(q,dm('other-room',{roomId:room})).waiting);
    }
  }
  assert.ok(send(q,dm('original')).seq);
  q.receiveOfficial({type:'verified',roomId,anchorId:'other-host'});
  advance(2000);
  assert.equal(q.gifts.view().accounts.length,0);
  assert.ok(send(q,dm('other-host')).waiting);
  verify(q);
  advance(2000);
  assert.ok(send(q,dm('restored')).seq);
});

test('旧版按首或按场的累计实收迁移一次，保留门槛并移除扣款触发器',async t=>{
  for(const giftMode of ['perSong','perLive']) {
    const f=fixture(t);
    let q=f.q;
    q.store.setSetting('settings',{...q.settings,giftMode,giftPrice:450});
    q.store.setSetting('giftSession',{roomId,anchorId,id:'old',startedAt:f.now()-2000,explicit:true});
    q.store.db.exec("DELETE FROM settings WHERE key='giftAccessMigrated'");
    for (const [type,amount] of [['credit',200],['charge',200],['credit',250]]) {
      q.gifts.record(type,f.dm(),{amount});
    }
    q.store.db.exec("CREATE TRIGGER settle_gift AFTER UPDATE OF status ON requests BEGIN SELECT 1; END");
    q=await f.restart();
    assert.equal(q.settings.giftMode,'lifetime');
    assert.equal(q.settings.giftPrice,450);
    assert.equal(q.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='settle_gift'").get(),undefined);
    verify(q);
    assert.ok(send(q,f.dm('first')).seq);
    q=await f.restart();
    verify(q);
    assert.equal(account(q).credited,450);
    assert.ok(send(q,f.dm('second')).seq);
  }
});

test('开播通知晚于首单到达时以官方开播时间为界，上一场的延迟礼物不能给当前弹幕解锁', t => {
  const { q, dm, gift, now, advance } = fixture(t);
  q.setSettings({ giftMode: 'lifetime' });
  verify(q);
  const before = gift('before');
  advance(1000);
  const started = now() / 1000;
  const during = gift('during');
  advance(1000);
  assert.ok(send(q, dm()).waiting);
  q.receiveOfficial({ type: 'start', roomId, data: { room_id: 101, open_id: anchorId, timestamp: started } });
  q.receiveOfficial(before);
  assert.equal(q.rows().length, 0);
  assert.equal(q.gifts.view().startedAt, started * 1000);
  q.receiveOfficial(during);
  assert.equal(q.rows().length, 1);
  assert.equal(account(q).unlocked, true);
});

test('规则变动清理待核对的弹幕，旧场单据取消不影响新场累计', t => {
  const { q, dm, gift, advance } = fixture(t);
  q.setSettings({ giftMode: 'lifetime' });
  verify(q);
  assert.ok(send(q, dm('waiting')).waiting);
  q.setSettings({ giftPrice: 200 });
  q.receiveOfficial(gift());
  assert.equal(q.rows().length, 0);
  assert.equal(q.gifts.view().waiting, 0);
  assert.ok(send(q, dm('waiting')).duplicate);
  const { seq } = send(q, dm('confirmed'));
  end(q);
  advance(2000);
  q.receiveOfficial(gift('new'));
  q.cancel(seq);
  assert.equal(account(q).credited, 600);
  assert.equal(account(q).unlocked, true);
});

test('已核验主播可在清场当秒点歌，无需开启新场礼物记账', t => {
  const { q, dm, gift } = fixture(t);
  q.setSettings({ giftMode: 'lifetime' });
  verify(q);
  q.receiveOfficial(gift());
  end(q);
  assert.ok(send(q, dm('host', { userId: anchorId })).seq);
  assert.equal(q.gifts.publicView().active, false);
  assert.equal(send(q, dm('viewer')).ignored, true);
});

test('桌面客户端按时长估算结束也不改变点歌权限', async t => {
  const { q, dm, gift, now, advance } = fixture(t);
  const providers = createDesktopProviders({ platform: 'win32', now,
    env: { BILISONGBOX_NETEASE_HANDOFF: '1', BILISONGBOX_WINDOWS_MEDIA: '1' },
    windowsCall: async action => {
      if (action === 'read') return null;
      if (action === 'capabilities') return { dispatch: true, observation: false };
      return { accepted: true };
    },
  });
  t.after(() => providers.forEach(provider => provider.close()));
  const [client] = providers;
  await client.addTrack({ title: '晴天', artist: '测试歌手', durationMs: 120000, url: 'https://music.163.com/song?id=101' });
  q.providers.set(client.id, client);
  q.setSettings({ giftMode: 'lifetime' });
  verify(q);
  q.receiveOfficial(gift());
  const { seq } = send(q, dm());
  await walk(q, seq, 'starting');
  advance(11000);
  await q.tick();
  assert.equal(client.pending().estimated, true);
  assert.equal(account(q).unlocked, true);
  advance(115000);
  await q.tick();
  assert.equal(account(q).unlocked, true);
  assert.equal(account(q).credited, 300);
  assert.deepEqual(transactions(q),['unlock','credit']);
});

test('连击只累计同一批次的增量，乱序、重推、单价变化和异常快照不会提前解锁',async t=>{
  const f=fixture(t);
  let q=f.q;
  q.setSettings({giftMode:'lifetime'});
  verify(q);
  function combo(id,count,changes={}) {
    return f.gift(id,{combo_gift:true,gift_id:42,gift_num:1,
      combo_info:{combo_id:'combo-a',combo_count:count,combo_base_num:1},...changes});
  }
  q.receiveOfficial(combo('1',1));
  q.receiveOfficial(combo('2',2));
  assert.equal(account(q).credited,200);
  q=await f.restart();
  verify(q);
  q.receiveOfficial(combo('repeat',2));
  q.receiveOfficial(combo('late',1));
  q.receiveOfficial(combo('invalid',3,{price:300,r_price:300}));
  q.receiveOfficial(combo('bad',3,{gift_num:10}));
  assert.equal(account(q).unlocked,false);
  assert.equal(account(q).credited,200);
  q.receiveOfficial(combo('3',3,{gift_num:3}));
  assert.equal(account(q).credited,300);
  assert.equal(account(q).unlocked,true);
  assert.ok(send(q,f.dm()).seq);
  q.receiveOfficial(combo('5',5));
  assert.equal(account(q).credited,500);
  assert.equal(transactions(q).filter(x=>x==='unlock').length,1);
});

test('已解锁观众在记录区只列最近 20 位，旧 ID 仍能点歌，改名后显示新名字',t=>{
  const {q,dm,gift,advance}=fixture(t);
  q.setSettings({giftMode:'lifetime'});
  verify(q);
  q.receiveOfficial(gift());
  for(let i=0;i<25;i++) {
    advance(1000);
    q.receiveOfficial(gift('tip-'+i,{open_id:'new-'+i,uname:'同名'}));
  }
  assert.equal(q.gifts.view().accounts.length,20);
  assert.equal(q.gifts.view().unlockedCount,26);
  advance(1);
  assert.ok(send(q,dm('new-name',{username:'新昵称'})).seq);
  assert.equal(account(q).username,'新昵称');
  assert.equal(q.gifts.view().unlockedCount,26);
});
