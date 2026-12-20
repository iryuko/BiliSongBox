import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { updateBuffer } from 'music-metadata';
import { createArtwork } from '../src/music/artwork.js';
import { builtinProviders } from '../src/music/builtin.js';
import { searchCatalog, trackFromInput } from '../src/music/desktop-catalog.js';
import { LocalPlayer } from '../src/music/local.js';

const png = await readFile(new URL('../web/icon.png', import.meta.url));
const webp = await readFile(new URL('../web/art/seaside-day.webp', import.meta.url));
const picUrl = 'http://p2.music.126.net/abcd_E-1==/2345.jpg?token=private#omit';
const song = { id: 509098749, name: 'Star Divine', artists: [{ name: '演唱者' }] };
const env = { BILISONGBOX_NETEASE_WEB: '1' };
const respond = (body = png, type = 'image/png') => new Response(body,
  { headers: { 'Content-Type': type, 'Set-Cookie': 'private=avoid' } });

async function fixture(t, options) {
  const art = createArtwork(options);
  const app = express();
  app.get('/api/v1/artwork/:key', art.serve);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { url: () => art.url(options.current()), get: url => fetch(origin + url) };
}

test('目录只保留匹配单曲的网易云封面标识，不接收登记表单、其他域名或签名字段', async () => {
  const search = async (album, detail) => {
    const fetchImpl = async url => url.pathname === '/api/search/get/web'
      ? Response.json({ code: 200, result: { songs: [{ ...song, album }] } })
      : Response.json({ code: 200, songs: detail ? [detail] : [] });
    return (await searchCatalog('netease', song.name, [], {env, fetchImpl}))[0];
  };
  const input = { id: String(song.id), title: song.name, artist: '演唱者', artworkKey: 'p2/supplied.png' };
  assert.equal(trackFromInput('netease', input).artworkKey, undefined);
  const found = await search({ picUrl }, { ...song, id: 22, album: { picUrl: 'https://p3.music.126.net/other.jpg' } });
  assert.equal(found.artworkKey, 'p2/abcd_E-1==/2345.jpg');
  assert.doesNotMatch(JSON.stringify(found), /private|omit|music\.126\.net/);
  const detail = { id: song.id, name: song.name, ar: song.artists, al: { picUrl }, originCoverType: 1 };
  const enriched = await search({}, detail);
  assert.equal(enriched.artworkKey, found.artworkKey);
  assert.equal(enriched.originCoverType, 1);
  for (const url of ['https://p1.music.126.net.example.org/file.jpg', 'http://127.0.0.1/a.png',
    'https://u:p@p2.music.126.net/img.jpg', 'https://p2.music.126.net:8443/a.jpg',
    'https://p2.music.126.net/album.svg', 'file:///tmp/a.jpg', 'https://m7.music.126.net/song.mp3']) {
    assert.equal((await search({ picUrl: url })).artworkKey, undefined);
  }
});

test('QQ 点歌借用网易云同曲时按实际录音取封面，两个页面共用一次受限请求，切歌后地址失效', async t => {
  const calls = [], playback = [];
  const fetchImpl = async (raw, init) => {
    const url = new URL(raw);
    if (url.origin+url.pathname==='https://u.y.qq.com/cgi-bin/musicu.fcg') {
      playback.push(JSON.parse(url.searchParams.get('data')).play.param.songmid);
      return Response.json({code:0,play:{code:0,data:{midurlinfo:[]}},info:{code:0}});
    }
    if (url.pathname === '/api/search/get/web') return Response.json({ code: 200, result: { songs: [song] } });
    if (url.pathname === '/api/song/detail') return Response.json({ code: 200, songs: [{...song, album: {picUrl}}] });
    if (url.pathname === '/api/song/enhance/player/url') return Response.json({ code: 200,
      data: [{ id: song.id, code: 200, url: 'https://m701.music.126.net/stream?key=secret' }] });
    if (url.hostname === 'm701.music.126.net') return new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } });
    calls.push({ url, init });
    return respond(webp, 'image/webp');
  };
  const local = new LocalPlayer({ builtin: true });
  const providers = builtinProviders({env, fetchImpl}, local);
  t.after(() => providers.forEach(p => p.close()));
  const track = { id: 'AAA12345678901', title: song.name, artist: '演唱者' };
  const row = { track, attemptId: 'internal-only', provider: 'qqmusic', status: 'starting' };
  const {url, get} = await fixture(t, { local, current: () => row, fetchImpl });
  const {lease} = local.claim('tab');
  assert.equal(url(), null);
  await providers[1].play(track, { attemptId: row.attemptId, signal: AbortSignal.timeout(3000) });
  assert.deepEqual(playback,[['AAA12345678901']]);
  assert.equal(local.artwork.neteaseId, String(song.id));
  const address = url();
  assert.match(address, /^\/api\/v1\/artwork\/[\w-]+$/);
  assert.doesNotMatch(JSON.stringify([address,local.poll(lease)]), /126\.net|secret|private|2345\.jpg/);
  assert.doesNotMatch(address, /internal-only|509098749|AAA123/);
  assert.equal((await get('/api/v1/artwork/other')).status, 404);
  assert.equal((await get(address + '?url=https://example.invalid/another.jpg')).status, 404);
  assert.equal(calls.length, 0);
  for (const r of await Promise.all([get(address),get(address)])) {
    assert.equal(r.headers.get('content-type'), 'image/webp');
    assert.equal(r.headers.get('set-cookie'), null);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), webp);
  }
  assert.equal(calls.length, 1);
  const [{url: target, init}] = calls;
  assert.equal(target.origin + target.pathname, 'https://p2.music.126.net/abcd_E-1==/2345.jpg');
  assert.equal(target.searchParams.has('token'), false);
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');
  assert.equal(new Headers(init.headers).get('cookie'), null);
  assert.equal(new Headers(init.headers).get('authorization'), null);
  local.clearJob();
  assert.equal(url(), null);
  assert.equal((await get(address)).status, 404);
});

test('网易云音频不可用时只读取实际播放的本地文件内嵌封面，标签不更改歌名，缺图不重用旧图', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'songbox-cover-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wav = await readFile(new URL('../media/星轨 - SongBox.wav', import.meta.url));
  const tagged = await updateBuffer(wav, { title: '私人标签', picture: [{ format: 'image/png', type: 'Cover (front)', data: png }] });
  await writeFile(path.join(dir, '白昼 - 歌手.wav'), tagged);
  const local = new LocalPlayer({ musicDir: dir, builtin: true });
  const providers = builtinProviders({env, fetchImpl: async () => Response.json({code: 200, data: []})}, local);
  t.after(() => providers.forEach(p => p.close()));
  const track = { id: '11', title: '白昼', artist: '歌手', artworkKey: 'p2/online.jpg' };
  const row = { track, attemptId: 'first', provider: 'netease', status: 'playing' };
  let requests = 0;
  const {url, get} = await fixture(t, { local, current: () => row, fetchImpl: async () => { requests++; } });
  local.claim('tab');
  await providers[0].play(track, { attemptId: row.attemptId, signal: AbortSignal.timeout(3000) });
  const fileId = (await local.search('白昼'))[0].id;
  assert.equal(local.artwork.fileId, fileId);
  const address = url();
  const result = await get(address);
  assert.equal(result.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), png);
  assert.equal((await local.search('白昼'))[0].title, '白昼');
  assert.equal(requests, 0);
  row.track = (await local.search('星轨 SongBox'))[0];
  row.provider = 'local';
  row.attemptId = 'next';
  await local.play(row.track, { attemptId: row.attemptId });
  assert.equal((await get(address)).status, 404);
  assert.equal((await get(url())).status, 204);
});

test('不转发图片以外的返回、伪装、重定向或超限响应，迟到的旧封面不可见', async t => {
  const track = { id: '11', artworkKey: 'p2/album.png' };
  const row = { track, provider: 'netease', status: 'playing', attemptId: 'first' };
  let response;
  const {url, get} = await fixture(t, { local: {}, current: () => row, fetchImpl: () => response() });
  for (const invalid of ['p1@localhost/a.png','p2/../bad.jpg','p2/bad.svg','https://p2.music.126.net/a.png']) {
    row.track = {...track, artworkKey:invalid};
    assert.equal(url(), null);
  }
  row.track = track;
  let i = 0;
  for (response of [
    () => respond('<svg/>', 'image/svg+xml'), () => respond('<svg/>', 'image/png'), () => respond(png, 'image/jpeg'),
    () => Response.redirect('https://localhost/a.jpg'),
    () => new Response(png,{headers:{'Content-Type':'image/png','Content-Length':'99999999'}}),
    () => respond(Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)])),
    () => { throw Error('network error'); },
  ]) {
    row.attemptId = String(++i);
    const missing = await get(url());
    assert.equal(missing.status, 204);
    assert.equal(await missing.text(), '');
  }
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  response = () => { started.resolve(); return delayed.promise; };
  row.attemptId = 'old';
  const pending = get(url());
  await started.promise;
  row.attemptId = 'new';
  delayed.resolve(respond());
  const stale = await pending;
  assert.equal(stale.status, 404);
  assert.equal(await stale.text(), '');
});

test('网易云 image/jpg 兼容实际 JPEG，字节类型不符仍拒绝', async t => {
  const row = {provider:'netease',status:'playing',attemptId:'one',
    track:{id:'509098749',artworkKey:'p1/album.jpg'}};
  const jpegHeader = Buffer.from('ffd8ffe000104a46494600010101012c012c0000', 'hex');
  let body = jpegHeader;
  const {url,get} = await fixture(t,{local:{},current:()=>row,fetchImpl:()=>respond(body,'image/jpg')});
  const result = await get(url());
  assert.equal(result.status,200);
  assert.equal(result.headers.get('content-type'),'image/jpeg');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()),jpegHeader);
  body = png;
  row.attemptId = 'two';
  assert.equal((await get(url())).status,204);
});
