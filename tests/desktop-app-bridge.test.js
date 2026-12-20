import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import bridge from '../desktop/bridge.cjs';

test('只有指定控制台主框架可操作桌面登录，外部跳转限于官方网页', () => {
  const origin = 'http://127.0.0.1:17321';
  const frame = {url:origin + '/console#music'};
  const contents = {mainFrame:frame};
  const request = {sender:contents, senderFrame:frame};
  assert.ok(bridge.trustedConsole(request, contents, origin));
  assert.equal(bridge.trustedConsole({...request, sender:{}}, contents, origin), false);
  assert.equal(bridge.trustedConsole({...request, senderFrame:{...frame}}, contents, origin), false);
  for (const url of ['', origin + '/overlay', origin + '/console/extra', 'http://localhost:17321/console',
    'http://127.0.0.1:17322/console', 'https://music.163.com/', 'about:blank']) {
    frame.url = url;
    assert.equal(bridge.trustedConsole(request, contents, origin), false);
  }
  for (const url of ['https://open-live.bilibili.com/open-manage', 'https://y.qq.com/song',
    'https://developer.music.163.com/', 'https://music.163.com/#/search']) assert.ok(bridge.officialLink(url));
  for (const url of ['file:///private', 'http://music.163.com', 'https://music.163.com:444/song',
    'https://music.163.com.evil.example/', 'https://me@music.163.com/', 'javascript:void(0)', 'bad'])
    assert.equal(bridge.officialLink(url), false);
});

test('同一桌面目录切换服务端口、数据库或工作区时不复用旧授权', () => {
  const env = {BILISONGBOX_DATA_DIR:'/test-dir'};
  const files = (origin, overrides) => bridge.permissionFiles({home:'/test-dir', env:{...env, ...overrides}}, origin);
  const origin = 'http://127.0.0.1:17321';
  const current = files(origin);
  assert.deepEqual(files(origin, {BILISONGBOX_PROFILE:'live'}), current);
  for (const next of [files('http://127.0.0.1:17322'), files(origin, {BILISONGBOX_DATA_DIR:'/other'}),
    files(origin, {BILISONGBOX_PROFILE:'test'})]) {
    assert.notEqual(next.consentFile, current.consentFile);
    assert.notEqual(next.pairFile, current.pairFile);
  }
});

test('用户连接后才查询网易云固定接口，只返回登录标志和当前单曲必要字段', async () => {
  const calls = [];
  const item = {id:501, code:200, fee:1, time:123400, url:'https://m7.music.126.net/song', profile:'private'};
  const music = bridge.createMusic(async (url, init) => {
    const request = new Request(url, init);
    calls.push([request.url, request.method, request.credentials, request.redirect]);
    return Response.json({code:200, profile:'private', account:{id:24}, data:[item]});
  });
  assert.equal(await music.song('501'), null);
  assert.equal(await music.check(), null);
  music.enable();
  for (const id of [501, '0', '0501', '501&br=1', '-1', '9007199254740992', ['501']])
    assert.equal(await music.song(id), null);
  assert.equal(calls.length, 0);
  assert.equal(await music.check(), true);
  assert.deepEqual(await music.song('501'), {
    id:501, code:200, fee:1, time:123400, freeTrialInfo:false, url:'https://m7.music.126.net/song',
  });
  assert.deepEqual(calls, [
    ['https://music.163.com/api/nuser/account/get', 'GET', 'include', 'error'],
    ['https://music.163.com/api/song/enhance/player/url?ids=%5B501%5D&br=320000', 'GET', 'include', 'error'],
  ]);
  assert.equal(await music.song('502'), null);
  item.id = [501];
  assert.equal(await music.song('501'), null);
  item.id = 501;
  item.time = '30000';
  assert.equal((await music.song('501')).time, 30000);
  item.freeTrialInfo = {end:30};
  assert.equal((await music.song('501')).url, null);
  item.freeTrialInfo = null;
  item.url = 'https://example.org/track';
  assert.equal((await music.song('501')).url, null);
  music.disable();
  assert.equal(await music.song('501'), null);
  assert.equal(calls.length, 7);
});

test('断开再连接不会让旧会话在途中取得的音频地址流入新连接', async () => {
  const pending = Promise.withResolvers();
  const music = bridge.createMusic(() => pending.promise);
  music.enable();
  const song = music.song('501');
  music.disable();
  music.enable();
  pending.resolve(Response.json({code:200,data:[{id:501, code:200, url:'https://m7.music.126.net/song'}]}));
  assert.equal(await song, null);
});

test('静音直播间只向已配对本机服务转发当前房间的新点歌和可信内嵌主播放器消息', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'songbox-desktop-room-'));
  const {createSongBox} = await import('../src/app.js');
  const service = await createSongBox({profile:'test', env:{BILI_ROOM_ID:'1001'}, dataDir:dir});
  t.after(async () => { await service.close(); await rm(dir, {recursive:true, force:true}); });
  service.engine.pause();
  const origin = 'http://127.0.0.1:' + await service.listen(0);
  const cookie = (await fetch(origin + '/console')).headers.get('set-cookie').split(';')[0];
  const pair = await (await fetch(origin + '/api/v1/browser/pair', {method:'POST', body:'{}',
    headers:{cookie, 'X-Songbox-Request':'1', 'Content-Type':'application/json'}})).json();
  const body = {roomId:'1001', sessionId:'first', panelReady:true, lease:null};
  const live = 'https://live.bilibili.com/';
  const send = (url, extra) => bridge.relayRoom(origin, pair, url, {type:'room', body, ...extra});
  for (const url of [live + '1002', 'https://example.org/1001', live + '1001/other', 'http://live.bilibili.com/1001'])
    assert.equal((await send(url)).ok, false);
  body.roomId = '234';
  assert.equal((await send(live + '234')).ok, false);
  assert.equal((await send(live + 'blanc/234', {canonicalRoomId:'1001'})).ok, false);
  const start = await send(live + '234', {canonicalRoomId:'1001'});
  assert.ok(start.active);
  body.lease = start.lease;
  body.batchNo = 1;
  body.events = [{id:'new', text:'点歌 本地 星轨 SongBox', username:'小星'}];
  const result = await send(live + '234', {canonicalRoomId:'1001'});
  assert.equal(result.ack, 1);
  assert.equal(service.engine.rows()[0].requestedBy, '小星');
  assert.equal((await send(live + '234', {canonicalRoomId:'1001'})).ack, 1);
  assert.equal(service.engine.rows().length, 1);
});
