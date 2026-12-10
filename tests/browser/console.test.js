import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, appendFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createSongBox } from '../../src/app.js';

test('从本地 HTML 进入点歌台，文件预览不依赖服务端资源', async (t) => {
  const browser = await chromium.launch({ channel: process.env.BILISONGBOX_CHROME_CHANNEL || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const failures = [];
  page.on('requestfailed', request => failures.push(request.url()));
  await page.goto(new URL('../../web/index.html', import.meta.url).href);
  const open = page.getByRole('link', { name: '打开点歌台', exact: true });
  assert.equal(await open.count(), 1);
  assert.equal(await open.getAttribute('href'), 'http://127.0.0.1:17321/console');
  assert.equal(await page.locator('#request-form').count(), 0);
  assert.deepEqual(failures, []);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-entry-'));
  const service = await createSongBox({ profile: 'test', dataDir: dir, desktopProviders: [] });
  t.after(async () => {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + await service.listen(0);
  // Keep the real queue on the default port untouched when following the launch link.
  await context.route('http://127.0.0.1:17321/console', route =>
    route.fulfill({ status: 302, headers: { Location: origin + '/console' } }));
  const [consolePage] = await Promise.all([context.waitForEvent('page'), open.click()]);
  await consolePage.locator('#service-status.online').waitFor();
  assert.equal(await consolePage.locator('#add-song').isEnabled(), true);
  assert.equal(await consolePage.locator('.workbench').evaluate(el => getComputedStyle(el).display), 'grid');
  await consolePage.locator('#query').fill('尚未提交的歌曲');
  const submenu = consolePage.locator('#nav-settings');
  await submenu.click();
  assert.equal(await consolePage.locator('#tab-bilibili').isVisible(), false);
  await submenu.press('Enter');
  await consolePage.locator('#tab-music').click();
  await consolePage.locator('#music-pane').waitFor();
  assert.equal(await consolePage.locator('#tab-music').getAttribute('aria-current'), 'page');
  await consolePage.setViewportSize({width:375, height:812});
  const toggle = consolePage.locator('#menu-toggle');
  await toggle.click();
  await consolePage.keyboard.press('Escape');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
  await toggle.click();
  await consolePage.locator('#nav-console').click();
  await consolePage.locator('#request-form').waitFor();
  assert.equal(await consolePage.locator('#query').inputValue(), '尚未提交的歌曲');
  assert.equal(await consolePage.locator('#side-nav').isVisible(), false);
  await consolePage.goBack();
  await consolePage.locator('#music-pane').waitFor();
});

test('浏览器从控制台、真实 JSONL 和播放器走完两首歌，直播叠加页不出声', { timeout: 65_000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'songbox-browser-'));
  let browser, service;
  t.after(async () => {
    await browser?.close();
    await service?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const log = path.join(dir, 'room.jsonl');
  await writeFile(log, '');
  const lookups = [];
  const platform = {
    id: 'netease', label: '测试音乐平台', searchInBackground: true,
    probe: async () => ({available:true}),
    search: async query => { lookups.push(query); return []; },
  };
  service = await createSongBox({ profile: 'test', dataDir: dir, intervalMs: 75, desktopProviders:[platform] });
  const port = await service.listen(0);
  browser = await chromium.launch({
    headless: true,
    channel: process.env.BILISONGBOX_CHROME_CHANNEL || undefined,
    args: ['--autoplay-policy=user-gesture-required'],
  });
  const operator = await browser.newPage({ viewport: { width: 1250, height: 850 } });
  const errors = [];
  operator.on('pageerror', (e) => errors.push(String(e)));
  const origin = 'http://127.0.0.1:' + port;
  await operator.goto(origin + '/console');
  async function waitState(predicate, timeout = 9000) {
    const deadline = Date.now() + timeout;
    let state;
    do {
      state = await operator.evaluate(() => fetch('/api/v1/state').then((r) => r.json()));
      if (predicate(state)) return state;
      await delay(100);
    } while (Date.now() < deadline);
    throw new Error(
      '状态未到达 ' +
        JSON.stringify({
          source: state.source,
          queue: state.queue.map((x) => [x.seq, x.status, x.reason]),
          recent: state.recent.map((x) => x.status),
        }),
    );
  }
  await operator.locator('#enable-audio').click();
  await waitState((s) => s.music.providers.find((p) => p.id === 'local').available);
  await operator.locator('#tab-bilibili').click();
  await operator.locator('#room-id').fill('https://live.bilibili.com/7755');
  await operator.locator('#log-details summary').click();
  await operator.locator('#log-path').fill(log);
  await operator.locator('#save-settings').click();
  await waitState((s) => s.source.channels.logtail.status === 'connected');
  const dm = (id, text) =>
    JSON.stringify({ id, roomId: '7755', text, userId: id, username: '测试观众', timestamp: Date.now() }) +
    '\n';
  await operator.locator('#nav-console').click();
  const overlay = await browser.newPage();
  await overlay.goto(origin + '/overlay');
  assert.equal(await overlay.locator('audio,video').count(), 0);
  await operator.locator('#query').fill('星轨 - SongBox');
  await operator.locator('#add-song').click();
  await waitState((s) => s.playing?.status === 'playing');
  const row = dm('same-message', '点歌 雨后 SongBox');
  await appendFile(log, row + row);
  const result = await waitState((s) => s.recent.filter((r) => r.status === 'done').length === 2, 28000);
  assert.deepEqual(
    result.recent.map((x) => x.title),
    ['雨后', '星轨'],
  );
  assert.deepEqual(result.queue, []);
  assert.deepEqual(lookups, ['星轨 SongBox', '雨后 SongBox']);
  assert.ok(result.recent.every(row => row.provider === 'local'));
  for (const item of result.recent) assert.ok(item.positionMs >= 4000);
  await operator.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await operator.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  assert.deepEqual(errors, []);
});
