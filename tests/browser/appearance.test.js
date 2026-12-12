import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createSongBox } from '../../src/app.js';

test('启动页与点歌台共用日间配色，切换到夜间不改变直播卡片的透明背景', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-palette-'));
  const app = await createSongBox({ dataDir: dir, profile: 'test', desktopProviders: [] });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  browser = await chromium.launch({ channel: process.env.BILISONGBOX_CHROME_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 320, height: 820 }, reducedMotion: 'reduce' });
  const color = selector => page.locator(selector).evaluate(el => getComputedStyle(el).color);
  await page.goto(new URL('../../web/index.html', import.meta.url).href);
  const day = await color('h1');
  await page.goto(origin + '/console');
  await page.locator('#service-status.online').waitFor();
  assert.equal(await color('#playing-title'), day);
  await page.locator('#theme-toggle').click();
  assert.notEqual(await color('#playing-title'), day);
  await page.locator('#menu-toggle').click();
  await page.locator('#tab-bilibili').click();
  await page.locator('#extension-install summary').click();
  const copy = page.locator('#copy-extension-path');
  assert.ok(await copy.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth),
    '复制路径按钮的文字应完整显示');
  await page.goto(origin + '/overlay');
  assert.equal(await color('#overlay-title'), day);
  for (const selector of ['html', 'body']) {
    assert.equal(await page.locator(selector).evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
  }
});

test('日夜切换保留输入，表情跟随新单、播放确认和断线，减弱动态时保留状态', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-appearance-'));
  const app = await createSongBox({ dataDir: dir, profile: 'test', desktopProviders: [] });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  browser = await chromium.launch({ channel: process.env.BILISONGBOX_CHROME_CHANNEL || undefined });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/console');
  await page.locator('#service-status.online').waitFor();
  await page.locator('#query').fill('星轨');
  await page.getByRole('button', { name: '夜间模式' }).click();
  assert.equal(await page.locator('#query').inputValue(), '星轨');
  await page.reload();
  await page.locator('#service-status.online').waitFor();
  assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'night');
  await page.locator('.radio-fox').evaluate(image => image.decode());
  const fox = page.locator('.radio-fox');
  assert.equal(await fox.getAttribute('data-pose'), 'idle');
  await page.evaluate(async () => {
    for (const name of ['seaside-day', 'seaside-night', 'companion', 'sleeves',
      'fox-request', 'fox-cue', 'fox-listen', 'fox-sing', 'fox-thanks']) {
      const image = new Image();
      image.src = '/assets/art/' + name + '.webp';
      await image.decode();
    }
  });
  const expression = () => page.locator('.companion').evaluate(el => getComputedStyle(el, '::before').backgroundPosition);
  assert.equal(await expression(), '0% 0%');
  await page.locator('#query').fill('星轨');
  await page.locator('#add-song').click();
  await page.locator('body.has-request').waitFor();
  assert.equal(await expression(), '0% 100%');
  assert.equal(await fox.getAttribute('data-pose'), 'request');

  // A dispatch pause affects the next song. Only a player pause silences the current one.
  const state = await page.evaluate(() => fetch('/api/v1/state').then(r => r.json()));
  state.playing = { ...state.queue[0], status: 'playing', attemptId: 'visual-test' };
  state.desktopTarget = { attemptId: 'visual-test', state: 'playing' };
  state.paused = true;
  await page.route('**/api/v1/state', route => route.fulfill({ json: state }));
  await page.locator('body.is-playing:not(.has-request)').waitFor();
  assert.equal(await expression(), '100% 0%');
  assert.equal(await fox.getAttribute('data-pose'), 'listen');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  assert.equal(await expression(), '100% 0%');
  state.desktopTarget.state = 'paused';
  await page.locator('body:not(.is-playing) #playing-label').filter({ hasText: '客户端已暂停' }).waitFor();
  assert.equal(await expression(), '0% 0%');
  assert.equal(await fox.getAttribute('data-pose'), 'cue');
  for (const width of [320, 375, 768, 790, 1024, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const frame = await page.locator('.playback').boundingBox();
    const bounds = await fox.boundingBox();
    assert.ok(bounds.x >= frame.x && bounds.x + bounds.width <= frame.x + frame.width, '狐狸横向被裁切 ' + width);
    assert.ok(bounds.y >= frame.y && bounds.y + bounds.height <= frame.y + frame.height, '狐狸纵向被裁切 ' + width);
  }
  await page.route('**/api/v1/state', route => route.fulfill({ status: 503, json: {} }));
  await page.locator('#service-status.offline').waitFor();
  assert.equal(await expression(), '100% 100%');
  assert.equal(await fox.getAttribute('data-pose'), 'idle');
  assert.deepEqual(errors, []);
});
