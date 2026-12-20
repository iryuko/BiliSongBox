import test from 'node:test';
import assert from 'node:assert/strict';
import { access, copyFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createSongBox } from '../../src/app.js';

const extension = fileURLToPath(new URL('../../browser-extension', import.meta.url));

test('用点歌台打开直播间时先报到，慢页面和双端刷新后可查出配对失效并恢复', {timeout:35000}, async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-handshake-'));
  const service=await createSongBox({profile:'test',env:{BILI_ROOM_ID:'1001'},dataDir:dir});
  service.engine.pause();
  const blocking=Promise.withResolvers();
  let browser;
  t.after(async()=>{
    blocking.resolve();
    await browser?.close();
    await service.close();
    await rm(dir,{recursive:true,force:true});
  });
  const origin='http://127.0.0.1:'+await service.listen(0);
  browser=await chromium.launchPersistentContext(path.join(dir,'browser'),{
    channel:'chromium',headless:true,
    args:['--disable-extensions-except='+extension,'--load-extension='+extension],
  });
  await browser.route('https://live.bilibili.com/**',async route=>{
    if (route.request().url().endsWith('slow.js')) {
      await blocking.promise;
      return route.fulfill({contentType:'text/javascript',body:''});
    }
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="UTF-8">'+
      '<div id="chat-items"><div class="danmaku-item" data-danmaku="点歌 历史歌曲"></div></div>'+
      '<script src="/slow.js"></script><script>document.getElementById("chat-items").insertAdjacentHTML("beforeend",'+
      "'<div class=\"danmaku-item\" data-danmaku=\"点歌 加载中的历史\"></div>')</script>"});
  });
  const op=await browser.newPage();
  op.setDefaultTimeout(5200);
  const state=async()=> (await op.request.get(origin+'/api/v1/state')).json();
  await op.goto(origin+'/console#bilibili');
  await op.locator('#service-status.online').waitFor();
  const pair=async()=>{
    const paired=op.waitForResponse(r=>r.url().endsWith('/browser/pair'));
    await op.locator('#pair-browser').click();
    assert.ok((await paired).ok());
    await op.locator('#feedback').filter({hasText:'浏览器已配对'}).waitFor();
  };
  await pair();
  const opened=browser.waitForEvent('page');
  await op.locator('#open-room').click();
  const live=await opened;
  await live.waitForURL('https://live.bilibili.com/1001',{waitUntil:'commit',timeout:4500});
  await delay(1100);
  assert.equal((await state()).browser.status,'page-connected');
  assert.equal((await state()).browser.panelReady,false);
  assert.equal(await live.evaluate(()=>document.readyState),'loading');
  const diagnose=async pattern=>{
    await op.getByRole('button',{name:'检查网页连接'}).click();
    await op.locator('#songbox-diagnostic').filter({hasText:pattern}).waitFor();
  };
  await diagnose(/页面.*加载/);
  blocking.resolve();
  await op.locator('#browser-status').filter({hasText:'正在监听'}).waitFor();
  await Promise.all([op.reload(),live.reload()]);
  await op.locator('#browser-status').filter({hasText:'正在监听'}).waitFor();
  await diagnose(/已接通/);
  assert.deepEqual((await state()).queue,[]);
  // A different browser has replaced the server token while the extension kept its old one.
  const stale=await op.request.post(origin+'/api/v1/browser/pair',{headers:{'X-Songbox-Request':'1'},data:{}});
  assert.equal(stale.status(),200);
  await op.locator('#browser-status').filter({hasText:'等待打开房间'}).waitFor();
  await diagnose(/配对.*失效/);
  assert.ok(!(await op.locator('#songbox-diagnostic').innerText()).includes((await stale.json()).token));
  await pair();
  await op.locator('#browser-status').filter({hasText:'正在监听'}).waitFor({timeout:8000});
  await diagnose(/已接通/);
  await live.evaluate(()=>document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
    '<div class="danmaku-item" data-danmaku="点歌 雨后 SongBox"></div>'));
  await op.locator('#browser-status').filter({hasText:'上一条已入队'}).waitFor();
  assert.deepEqual((await state()).queue.map(r=>r.query),['雨后 SongBox']);
});

test('真实 MV3 扩展在本机配对，只把目标直播间页面的新弹幕送入正式接口', { timeout: 45_000 }, async (t) => {
  await access(path.join(extension, 'manifest.json'));
  const dir = await mkdtemp(path.join(tmpdir(), 'songbox-extension-'));
  let service, browser;
  t.after(async () => {
    await browser?.close();
    await service?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const musicDir = path.join(dir, 'music');
  await mkdir(musicDir);
  for (const title of ['第一首', '第二首', '后备标签', '内页新歌'])
    await copyFile(new URL('../../media/星轨 - SongBox.wav', import.meta.url), path.join(musicDir, title + '.wav'));
  service = await createSongBox({ profile: 'test', dataDir: dir, musicDir });
  service.engine.pause();
  const origin = 'http://127.0.0.1:' + (await service.listen(0));
  browser = await chromium.launchPersistentContext(path.join(dir, 'chromium'), {
    channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  // Serve a controlled room at the real matching URL. No requests reach the live platform.
  await browser.route('https://live.bilibili.com/**', (route) => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><main></main>',
  }));
  const operator = await browser.newPage();
  await operator.goto(origin + '/console#bilibili');
  await operator.waitForFunction(() => document.documentElement.dataset.songboxReceiver === '1', null, { timeout: 4000 });
  const pairFor = async (id) => {
    await operator.locator('#room-id').fill(id);
    const receipt = operator.evaluate(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(document.querySelector('#feedback').textContent)), 6000);
      window.addEventListener('message', function got(event) {
        if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'songbox:paired') return;
        window.removeEventListener('message', got);
        clearTimeout(timer);
        resolve(event.data.ok);
      });
    }));
    await operator.locator('#pair-browser').click();
    return receipt;
  };
  assert.equal(await pairFor('1001'), true);
  async function waitFor(predicate) {
    let state;
    for (let i = 0; i < 100; i++) {
      state = await operator.evaluate(() => fetch('/api/v1/state').then((r) => r.json()));
      if (predicate(state)) return state;
      await delay(70);
    }
    assert.fail(JSON.stringify({ browser: state?.browser, queue: state?.queue.map((r) => r.query) }));
  }
  const room = await browser.newPage();
  await room.goto('https://live.bilibili.com/1001');
  await waitFor((s) => s.browser?.status === 'page-connected');
  const mount = () => {
    document.querySelector('main').innerHTML = '<div id="chat-history-list"><div class="chat-items">' +
      '<div class="danmaku-item" data-danmaku="点歌 历史歌曲"></div></div></div>';
  };
  await room.evaluate(mount);
  await room.evaluate(() => document.querySelector('.chat-items').insertAdjacentHTML('beforeend',
    '<div class="danmaku-item" data-danmaku="点歌 首次渲染的历史"></div>'));
  await waitFor((s) => s.browser?.status === 'listening' && s.browser.panelReady && !s.browser.lastEventAt);
  const other = await browser.newPage();
  await other.goto('https://live.bilibili.com/1001');
  await other.evaluate(mount);
  const wrong = await browser.newPage();
  await wrong.goto('https://live.bilibili.com/2002');
  await wrong.evaluate(mount);
  const append = () => {
    const panel = document.querySelector('.chat-items');
    const row = document.createElement('div');
    row.className = 'chat-item danmaku-item';
    row.dataset.danmaku = '点歌 第一首';
    row.dataset.uname = '甲';
    row.dataset.uid = '12345';
    const second = document.createElement('div');
    second.className = 'danmaku-item';
    second.innerHTML = '<span class="user-name">乙</span><span class="danmaku-content">点歌 第二首</span>';
    panel.append(second);
    panel.insertBefore(row, second);
    panel.insertAdjacentHTML('beforeend', '<div class="chat-item system-msg" data-danmaku="点歌 系统"></div>');
  };
  await Promise.all([room.evaluate(append), other.evaluate(append), wrong.evaluate(append)]);
  const received = await waitFor((s) => s.browser.status === 'receiving' && s.queue.length >= 2);
  assert.deepEqual(received.queue.map((r) => [r.query, r.requestedBy]), [['第一首', '甲'], ['第二首', '乙']]);
  await room.evaluate(() => {
    const panel = document.querySelector('.chat-items');
    // A redraw can replace every element with a new node for the same visible message.
    panel.replaceChildren(...[...panel.children].map((row) => row.cloneNode(true)));
    const first = panel.querySelector('[data-uname]');
    first.remove();
    panel.append(first);
    const repeated = first.cloneNode(true);
    panel.append(repeated);
  });
  const repeat = await waitFor((s) => s.queue.length === 3);
  assert.deepEqual(repeat.queue.map((r) => r.query), ['第一首', '第二首', '第一首']);
  await room.close();
  await waitFor((s) => s.browser.status === 'listening');
  await other.evaluate(() => {
    document.querySelector('.chat-items').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-uname="丙" data-danmaku="点歌 后备标签"></div>');
  });
  const final = await waitFor((s) => s.queue.some((r) => r.query === '后备标签'));
  assert.deepEqual(final.queue.map((r) => r.query), ['第一首', '第二首', '第一首', '后备标签']);
  assert.deepEqual(final.recent, []);
  await other.close();
  await wrong.close();

  // Bilibili's event layout wraps a canonical long-number room in the short-number page's player.
  assert.equal(await pairFor('6'), true);
  const wrapper = await browser.newPage();
  await wrapper.goto('https://live.bilibili.com/6');
  await waitFor((s) => s.browser.status === 'page-connected');
  await wrapper.evaluate(() => {
    document.querySelector('main').innerHTML = '<aside><iframe src="/blanc/999"></iframe></aside>' +
      '<div id="player-ctnr"><div><iframe allowfullscreen width="100%" height="100%" src="/blanc/7734200"></iframe></div></div>';
  });
  const [mainFrame, adFrame] = await Promise.all([
    wrapper.frameLocator('#player-ctnr iframe').locator('main').elementHandle().then((main) => main.ownerFrame()),
    wrapper.frameLocator('aside iframe').locator('main').elementHandle().then((main) => main.ownerFrame()),
  ]);
  await mainFrame.evaluate(mount);
  await adFrame.evaluate(mount);
  await waitFor((s) => s.browser.status === 'listening' && s.browser.roomId === '6');
  const postInner = (name) => {
    const row = document.createElement('div');
    row.className = 'danmaku-item';
    row.dataset.danmaku = '点歌 内页新歌';
    row.dataset.uname = name;
    document.querySelector('.chat-items').append(row);
  };
  await adFrame.evaluate(postInner, '侧栏');
  await mainFrame.evaluate(postInner, '短号配对');
  await waitFor((s) => s.queue.some((r) => r.requestedBy === '短号配对'));
  assert.equal(await pairFor('7734200'), true);
  await waitFor((s) => s.browser.status === 'listening' && s.browser.roomId === '7734200');
  await mainFrame.evaluate(postInner, '长号配对');
  await waitFor((s) => s.queue.some((r) => r.requestedBy === '长号配对'));
  await wrapper.close();
  const full = await browser.newPage();
  await full.goto('https://live.bilibili.com/blanc/7734200');
  await full.evaluate(() => { document.querySelector('main').innerHTML = '<div id="chat-items"></div>'; });
  await waitFor((s) => s.browser.status === 'listening');
  await full.evaluate(() => {
    document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-msg-id="test-01" data-uname="直接内页" data-danmaku="点歌 内页新歌"></div>' +
      '<div class="danmaku-item" data-msg-id="test-02" data-uname="同批第二条" data-danmaku="点歌 内页新歌"></div>');
  });
  const aliases = await waitFor((s) => s.queue.some((r) => r.requestedBy === '同批第二条'));
  assert.deepEqual(aliases.queue.filter((r) => r.query === '内页新歌').map((r) => r.requestedBy),
    ['短号配对', '长号配对', '直接内页', '同批第二条']);
  assert.deepEqual(aliases.queue.slice(-2).map((r) => JSON.parse(r.eventKey)),
    [['bilibili', '7734200', 'test-01'], ['bilibili', '7734200', 'test-02']]);
  assert.deepEqual(aliases.recent, []);
  await full.evaluate(() => {
    document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-danmaku=" "><span class="danmaku-content">点歌 雨后 SongBox</span></div>' +
      '<div class="danmaku-item" data-danmaku=""><span class="danmaku-content">点歌 表情<img></span></div>' +
      '<div class="danmaku-item" data-danmaku="点歌 星轨"><span class="danmaku-content">点歌 其他</span></div>');
  });
  const extra = await waitFor(s=>s.queue.some(r=>r.query==='星轨'));
  assert.deepEqual(extra.queue.slice(-2).map(r=>r.query),['雨后 SongBox','星轨']);
  assert.deepEqual(extra.recent,[]);
  await operator.locator('#browser-detail').filter({hasText:/星轨.*#\d+/}).waitFor({timeout:4500});
  await operator.locator('#nav-console').click();
  await operator.locator('#browser-receipt').filter({hasText:/星轨.*#\d+/}).waitFor({timeout:4500});
  await full.evaluate(() => {
    const obsolete = document.querySelector('#chat-items');
    obsolete.id = 'archive';
    obsolete.insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-uname="旧容器" data-danmaku="点歌 内页新歌"></div>');
  });
  const detached = await waitFor((s) => s.browser.status === 'page-connected');
  assert.equal(detached.queue.some((r) => r.requestedBy === '旧容器'), false);
});


test('向导一次点击用扩展在后台静音打开房间，已监听时不重复开页', {timeout:20000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-quick-'));
  const app=await createSongBox({dataDir:dir,env:{},preferWeb:true});
  const origin='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launchPersistentContext(path.join(dir,'profile'),{
    channel:'chromium',headless:true,args:['--disable-extensions-except='+extension,'--load-extension='+extension],
  });
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const worker=browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await browser.route('https://live.bilibili.com/**',route=>route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><div id="chat-items"></div>'}));
  const page=await browser.newPage();
  page.setDefaultTimeout(5500);
  await page.goto(origin+'/console#connect');
  await page.waitForSelector('#service-status.online');
  await page.fill('#room-id','https://live.bilibili.com/1753886867');
  await page.uncheck('#all-music');
  await page.click('#connect-all');
  await page.locator('#guide-live-state').filter({hasText:/正在监听/}).waitFor();
  const room=browser.pages().find(p=>p.url()==='https://live.bilibili.com/1753886867');
  assert.ok(room);
  const muted=await worker.evaluate(async()=>(await chrome.tabs.query({})).some(tab=>tab.mutedInfo.muted));
  assert.equal(muted,true);
  await page.click('#connect-all');
  await page.waitForSelector('#connect-all:enabled');
  assert.equal(browser.pages().filter(p=>p.url().includes('live.bilibili.com')).length,1);
  assert.equal((await (await page.request.get(origin+'/api/v1/state')).json()).music.neteaseBrowser,false);
});
