import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { updateBuffer } from 'music-metadata';
import { chromium } from 'playwright';
import { createSongBox } from '../../src/app.js';

const png = await readFile(new URL('../../web/icon.png', import.meta.url));
const wav = await readFile(new URL('../../media/星轨 - SongBox.wav', import.meta.url));

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'songbox-cover-ui-'));
  const tagged = await updateBuffer(wav, { title: '内部标签', picture: [{ format:'image/png', data:png }] });
  await writeFile(path.join(dir, '白昼 - 歌手.wav'), tagged);
  const app = await createSongBox({ dataDir:dir, musicDir:dir, profile:'test', env:{}, intervalMs:30 });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    await rm(dir, {recursive:true, force:true});
  });
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  browser = await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL || undefined});
  const overlay = await browser.newPage({ viewport:{width:280,height:600} });
  overlay.setDefaultTimeout(5000);
  return { app, browser, overlay, origin };
}

async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await wait(25);
  }
  assert.fail('队列未进入预期状态');
}

test('同一首歌的真实封面和进度同步到独立展示页，暂停、减弱动态和切歌都不残留旧状态', async t => {
  const {app,browser,overlay,origin} = await setup(t);
  const q = app.engine, local = q.providers.get('local');
  const {lease} = local.claim('player');
  const timer = setInterval(() => local.touch(lease), 1000);
  t.after(() => clearInterval(timer));
  const {seq} = q.accept({id:'one',roomId:'1',text:'点歌 本地 白昼',username:'点歌人',userId:'private'});
  await until(() => local.job);
  const {trackId,attemptId} = local.job;
  const report = (state,positionMs) => local.report({lease,trackId,attemptId,state,positionMs,durationMs:4640});
  report('playing',1200);
  await until(() => q.row(seq).positionMs === 1200);
  report('playing',2200);
  await until(() => q.row(seq).status === 'playing');
  const snapshot = await (await fetch(origin + '/api/v1/display')).json();
  assert.equal(snapshot.playing.title, '白昼');
  assert.equal(snapshot.playing.positionMs, 2200);
  assert.equal(snapshot.playing.durationMs, 4640);
  assert.doesNotMatch(JSON.stringify(snapshot), /private|内部标签|trackId|attemptId|media\/|\.wav|artworkKey/);
  assert.ok(!JSON.stringify(snapshot).includes(trackId));
  assert.ok(!JSON.stringify(snapshot).includes(attemptId));
  const host = await browser.newPage();
  host.setDefaultTimeout(5000);
  await Promise.all([host.goto(origin + '/console'), overlay.goto(origin + '/overlay?width=280')]);
  const cover = host.locator('#playing-cover img'), live = overlay.locator('#overlay-cover img');
  await Promise.all([cover.waitFor(),live.waitFor()]);
  for (const image of [cover,live]) {
    assert.equal(await image.getAttribute('src'),snapshot.playing.coverUrl);
    assert.equal(await image.evaluate(el => el.naturalWidth),32);
    assert.match(await image.evaluate(el => getComputedStyle(el).animationName),/turn/);
  }
  for (const width of [320,375,768,1024,1440]) {
    await host.setViewportSize({width,height:850});
    assert.ok(await host.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await cover.isVisible());
  }
  assert.equal(await overlay.locator('audio,video,button,li img').count(),0);
  assert.equal(await overlay.locator('#overlay-time').textContent(),'0:02 / 0:04');
  assert.ok(await overlay.evaluate(() => document.body.scrollWidth <= innerWidth));
  await host.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await cover.evaluate(el => getComputedStyle(el).animationName),'none');
  report('paused',2200);
  await overlay.locator('#overlay-label').filter({hasText:'已暂停'}).waitFor();
  assert.equal(await live.evaluate(el => getComputedStyle(el).animationPlayState),'paused');
  assert.equal(await overlay.locator('#overlay-time').textContent(),'0:02 / 0:04');
  report('ended',4640);
  await overlay.locator('#overlay-title').filter({hasText:'等待点歌'}).waitFor();
  assert.equal(await live.count(),0);
  assert.equal(await overlay.locator('#overlay-progress').isVisible(),false);
  assert.equal((await fetch(origin + snapshot.playing.coverUrl)).status,404);
  await cover.waitFor({state:'detached'});
});

test('展示页拒绝迟到、损坏和站外封面，礼物条件仅显示公开规则，离线时清除信息', async t => {
  const {overlay,origin} = await setup(t);
  const state = {playing:{seq:1,status:'playing',title:'第一首',artist:'歌手',coverUrl:'/api/v1/artwork/slow'},
    queue:[{seq:9,status:'ready',title:'下一首',requestedBy:'观众'}],giftRule:{mode:'lifetime',price:300,available:true,giftReceived:true}};
  let late;
  await overlay.route('**/api/v1/display',route => route.fulfill({json:state}));
  await overlay.route('**/api/v1/artwork/slow',route => { late = route; });
  await overlay.route('**/api/v1/artwork/fast',route => route.fulfill({contentType:'image/png',body:png}));
  await overlay.route('**/api/v1/artwork/broken',route => route.fulfill({contentType:'image/png',body:'invalid'}));
  const other = [];
  await overlay.route('https://**',route => { other.push(route.request().url()); return route.abort(); });
  await overlay.goto(origin + '/overlay?rotate=0', {waitUntil:'domcontentloaded'});
  await overlay.locator('#overlay-gift-rule').filter({hasText:/3 电池.*永久/}).waitFor();
  await until(() => late);
  state.playing = {...state.playing,seq:2,title:'第二首',coverUrl:'/api/v1/artwork/fast'};
  state.giftRule.price = 450;
  const image = overlay.locator('#overlay-cover img');
  await image.waitFor();
  const companion = overlay.locator('.companion');
  for (const width of [280,420,800]) {
    await overlay.setViewportSize({width,height:650});
    assert.ok(await companion.isVisible());
    const art = await image.boundingBox(), fox = await companion.boundingBox();
    assert.ok(fox.x > art.x + art.width / 2 && fox.x + fox.width <= width);
  }
  await late.fulfill({contentType:'image/png',body:png});
  await overlay.locator('#overlay-gift-rule').filter({hasText:'4.5 电池'}).waitFor();
  assert.equal(await image.getAttribute('src'),state.playing.coverUrl);
  assert.doesNotMatch(await image.evaluate(el => getComputedStyle(el).animationName),/turn/);
  assert.equal(await overlay.locator('li img').count(),0);
  assert.equal(await overlay.locator('#overlay-progress').isVisible(),false);
  state.playing = {...state.playing,seq:3,title:'第三首',coverUrl:'/api/v1/artwork/broken',
    positionMs:70000,durationMs:200000,estimated:true};
  state.giftRule.giftReceived = false;
  await overlay.locator('#overlay-gift-rule').filter({hasText:'已解锁'}).waitFor();
  state.giftRule.available = false;
  await overlay.locator('#overlay-gift-rule').filter({hasText:'请勿投喂'}).waitFor();
  assert.equal(await image.count(),0);
  assert.ok(await companion.isVisible());
  assert.equal(await overlay.locator('#overlay-time').textContent(),'预计 1:10 / 3:20');
  state.playing = {...state.playing,seq:4,title:'第四首',coverUrl:'https://example.invalid/album.jpg'};
  delete state.giftRule;
  await overlay.locator('#overlay-title').filter({hasText:'第四首'}).waitFor();
  assert.equal(await overlay.locator('#overlay-gift-rule').isVisible(),false);
  assert.equal(await overlay.locator('#overlay-cover').isVisible(),false);
  assert.deepEqual(other,[]);
  await overlay.route('**/api/v1/display',route => route.fulfill({status:503,json:{}}));
  await overlay.locator('#overlay-title').filter({hasText:'正在重连'}).waitFor();
  assert.equal(await overlay.locator('#upcoming').isVisible(),false);
  assert.equal(await overlay.locator('#overlay-progress').isVisible(),false);
});

test('播放页实际输出带内嵌图的导入 WAV，切到无图曲目后继续播放且没有空白占位', async t => {
  const {app,browser,origin} = await setup(t);
  const host = await browser.newPage();
  host.setDefaultTimeout(6500);
  const errors = [];
  host.on('pageerror', error => errors.push(error.message));
  await host.goto(origin + '/console');
  await host.locator('#service-status.online').waitFor();
  const imported = await updateBuffer(wav, {title:'晚风', artist:'演唱者', picture:[{format:'image/png',data:png}]});
  const upload = await host.request.post(origin + '/api/v1/library/import', {
    headers:{'Content-Type':'application/octet-stream','X-Songbox-Name':'song.wav','X-Songbox-Request':'1'},
    data:Buffer.from(imported),
  });
  assert.equal(upload.status(),201);
  const order = title => app.engine.accept({id:title,text:'点歌 本地 ' + title,roomId:'1'}).seq;
  const first = order('晚风'), second = order('星轨');
  await host.locator('#enable-audio').click();
  await host.locator('#playing-cover img').waitFor();
  await host.locator('#progress').waitFor();
  await until(() => app.engine.row(first).status === 'playing');
  assert.equal(await host.locator('#playing-cover').evaluate(el => getComputedStyle(el).animationName),'cover-fade');
  assert.equal(await host.locator('#playing-title').textContent(),'晚风');
  assert.match(await host.locator('#playing-artist').textContent(),/演唱者/);
  const original = await host.locator('audio').getAttribute('src');
  await host.locator('#skip').click();
  await until(() => app.engine.row(second).status === 'playing');
  assert.equal(app.engine.row(first).status,'skipped');
  await host.locator('#playing-title').filter({hasText:'星轨'}).waitFor();
  assert.notEqual(await host.locator('audio').getAttribute('src'),original);
  assert.ok(await host.locator('audio').evaluate(el => !el.paused && el.currentTime > 0));
  assert.equal(await host.locator('#playing-cover').isVisible(),false);
  assert.equal(await host.locator('#playing-cover img,.queue-item img').count(),0);
  assert.deepEqual(errors,[]);
});
