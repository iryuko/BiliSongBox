import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueEngine } from '../src/core/queue.js';
import { SourceManager } from '../src/sources.js';
import { OpenLiveSource } from '../src/sources/openlive.js';
import { outbound } from '../src/sources/openlive-protocol.js';

// Keep the platform at the HTTP/WebSocket boundary. Every binary packet goes
// through the production authenticator, event decoder, source manager and DB.
async function platform(t, anchorId = 'host-open-id') {
  const roomId = '123';
  const q = new QueueEngine({ dbPath: ':memory:', providers: [{ id: 'local' }] });
  q.setSettings({ roomId, giftMode: 'lifetime' });
  const created = Promise.withResolvers();
  const manager = new SourceManager({ engine: q,
    env: { BILI_APP_ID: '123', BILI_ACCESS_KEY_ID: 'test-key', BILI_ACCESS_KEY_SECRET: 'test-secret',
      BILI_IDENTITY_CODE: 'test-code' },
    makeAdapter(mode, options) {
      return new OpenLiveSource(options, {
        async fetch(url) {
          const data = url.endsWith('/start') ? {
            game_info: { game_id: 'test-project' },
            anchor_info: { room_id: 123, open_id: anchorId },
            websocket_info: { auth_body: '{}', wss_link: ['wss://broadcast.bilibili.com/sub'] },
          } : {};
          return Response.json({ code: 0, data });
        },
        createWebSocket() {
          const socket = { readyState: 1, send() {}, close() { this.readyState = 3; } };
          created.resolve(socket);
          return socket;
        },
      });
    },
  });
  t.after(async () => { await manager.close(); await q.close(); });
  await manager.restore(q.settings);
  const socket = await created.promise;
  socket.onopen();
  const frame = (op, payload) => socket.onmessage({ data: outbound(op, JSON.stringify(payload)) });
  const message = (cmd, changes) => frame(5, { cmd: 'LIVE_OPEN_PLATFORM_' + cmd, data: {
    room_id: 123, msg_id: 'dm', open_id: 'viewer-open-id', uname: '测试观众',
    timestamp: Math.floor(Date.now() / 1000), ...changes,
  } });
  return {
    q, manager, auth: () => frame(8, { code: 0 }), message,
    dm: (msg_id, changes = {}) => message('DM', { dm_type: 0, msg: '点歌 晴天', msg_id, ...changes }),
    gift: msg_id => message('SEND_GIFT', { msg_id, price: 300, r_price: 300, gift_num: 1,
      paid: true, anchor_info: { open_id: 'host-open-id' } }),
  };
}

test('鉴权前消息无效，长连接绑定开启回复的主播身份，礼物与普通弹幕共享已核验用户', async t => {
  const { q, manager, auth, gift, dm, message } = await platform(t);
  gift('early');
  dm('too-soon', { open_id: 'host-open-id' });
  assert.equal(q.gifts.view().verified, false);
  auth();
  assert.equal(q.gifts.view().verified, true);
  assert.equal(q.gifts.view().accounts.length, 0);
  dm('spoof', { open_id: ' host-open-id ' });
  dm('from-other-room', { room_id: 456, open_id: 'host-open-id' });
  dm('fake', { open_id: 'impostor', uname: '主播', anchor_info: { open_id: 'impostor' } });
  assert.equal(q.rows().length, 0);
  dm('host', { open_id: 'host-open-id' });
  assert.equal(q.rows().length, 1);
  gift('valid');
  gift('valid');
  dm('viewer');
  assert.equal(q.rows().length, 2);
  assert.equal(q.gifts.view().accounts[0].credited, 300);
  assert.equal(q.gifts.view().accounts[0].unlocked, true);
  assert.doesNotMatch(JSON.stringify(manager.view()), /host-open-id|viewer-open-id|测试观众/);
  message('LIVE_END', { room_id: 456 });
  message('LIVE_END', { open_id: 'wrong-host' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(q.gifts.view().active, true);
  assert.equal(manager.coverage('123'), 'openlive');
  message('LIVE_END', { open_id: 'host-open-id' });
  assert.equal(q.gifts.view().active, false);
});

test('官方开启回复没有主播身份时限制模式不信任弹幕，免费模式仍可接单', async t => {
  const { q, auth, gift, dm } = await platform(t, '');
  auth();
  gift('forged');
  dm('forged-host', { open_id: 'host-open-id' });
  assert.equal(q.gifts.view().verified, false);
  assert.equal(q.rows().length, 0);
  q.setSettings({ giftMode: 'free' });
  dm('free');
  assert.equal(q.rows().length, 1);
});

test('官方项目停止推送不代表下播，只有本房间的开播通知开始下一场', async t => {
  const { q, auth, gift, message } = await platform(t);
  auth();
  gift('first');
  assert.equal(q.gifts.view().accounts[0]?.credited, 300);
  message('LIVE_START', { open_id: 'host-open-id', timestamp: Math.floor(Date.now() / 1000) + 2 });
  assert.equal(q.gifts.view().accounts[0].unlocked, true);
  assert.equal(q.gifts.view().active, true);
  message('LIVE_END', { open_id: 'host-open-id', timestamp: Math.floor(Date.now() / 1000) - 10 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(q.gifts.view().verified, true);
  message('INTERACTION_END', { game_id: 'test-project' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(q.gifts.view().active, true);
  assert.equal(q.gifts.view().verified, false);
});
