'use strict';

// Exercise the real native windows, Chromium renderer, local service and room
// observer offline. Remote sites and clipboard are replaced with fixtures.
const assert = require('node:assert/strict');
const {setTimeout:delay} = require('node:timers/promises');
let clipboardText = 'unrelated clipboard content';
let reads = 0;
function readClipboard() { reads++; return clipboardText; }

function offlineSites(music, room, qq) {
  const html = source => new Response('<!doctype html><meta charset="UTF-8">' + source,
    {headers:{'Content-Type':'text/html; charset=utf-8'}});
  music.protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.origin === 'https://music.163.com' && url.pathname === '/api/nuser/account/get')
      return Response.json({code:200, account:{id:501}, profile:{nickname:'private-test-user'}});
    return html('<title>Music fixture</title>');
  });
  room.protocol.handle('https', () => html('<div id="chat-items">' +
    '<div class="danmaku-item" data-danmaku="点歌 本地 历史消息"></div></div>'));
  qq?.protocol.handle('https', () => html('<title>QQ Music fixture</title>'));
}

async function until(label, test) {
  for (let i = 0; i < 100; i++) {
    if (await test()) return;
    await delay(60);
  }
  throw new Error('未通过桌面检查 · ' + label);
}

async function verify({main, tray, sites, origin}) {
  const wc = main.webContents;
  const view = code => wc.executeJavaScript(code);
  const state = () => view("fetch('/api/v1/state').then(res => res.json())");
  const click = async id => {
    const {x, y} = await view(`(() => {
      const elem = document.getElementById('${id}');
      elem.scrollIntoView({block:'center', behavior:'instant'});
      const rect = elem.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || elem.disabled) throw Error('找不到可用按钮 ${id}');
      return {x:rect.x+rect.width/2, y:rect.y+rect.height/2};
    })()`);
    for (const type of ['mousePressed','mouseReleased'])
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {x, y, type, button:'left', clickCount:1});
  };
  wc.debugger.attach();
  try {
    // The smoke window is intentionally inactive. Keep its renderer receiving
    // test input even when macOS has suspended frames for unfocused windows.
    if (process.platform==='darwin')
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
    await until('本机服务', () => view("!!document.querySelector('#service-status.online')"));
    const initial = await state();
    assert.equal(initial.music.neteaseBrowser, false);
    assert.equal(initial.browser.paired, false);
    assert.equal(initial.queue.length, 0);
    assert.equal(await view("document.documentElement.dataset.songboxDesktop"), '1');
    assert.equal(await view("typeof require + ':' + typeof process"), 'undefined:undefined');
    assert.ok(!tray.isDestroyed());
    assert.ok(main.isVisible());
    await until('首次打开连接向导',()=>view("!!document.querySelector('#connect-pane #room-id')?.offsetWidth"));
    // Chromium retains layout dimensions inside a closed <details> element.
    assert.equal(await view("document.getElementById('access-secret').checkVisibility()"),false);
    assert.equal(await view("document.getElementById('official-details').open"),false);
    assert.ok(await view("document.getElementById('qq-paste')?.checkVisibility()"));
    await view("document.getElementById('qq-link').click()");
    await delay(120);
    assert.equal(sites.qq,null);
    await click('qq-link');
    await until('QQ 音乐授权窗口',()=>sites.qq?.webContents.getTitle()==='QQ Music fixture');
    const qq=sites.qq.webContents;
    assert.equal(qq.getURL(),'https://y.qq.com/n/ryqq_v2/qqmusic_skills');
    assert.equal(qq.isAudioMuted(),true);
    assert.equal(await qq.executeJavaScript('typeof require'),'undefined');
    assert.notEqual(qq.session,wc.session);
    sites.qq.close();
    await until('QQ 音乐关窗回到密钥框',()=>view("document.activeElement?.id==='qq-key'"));
    await view("document.getElementById('qq-paste').click()");
    await delay(120);
    assert.equal(reads,0);
    await click('qq-paste');
    await until('无有效密钥时提示手动粘贴',()=>view("document.getElementById('qq-verify-status').textContent.includes('第 2 步')"));
    assert.equal(await view("document.getElementById('qq-key').value"),'');
    assert.equal(reads,1);
    clipboardText = ' qmk-smoke-fixture ';
    // Capture the submit locally. Do not send the fixture to Tencent.
    await view(`document.getElementById('qqmusic-form').addEventListener('submit', event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const field = document.getElementById('qq-key');
      window.qqSubmit = field.value==='qmk-smoke-fixture' && event.submitter.id==='save-qqmusic';
      field.value = '';
    }, {capture:true, once:true})`);
    await click('qq-paste');
    await until('有效格式粘贴后提交验证',()=>view('window.qqSubmit===true'));
    assert.equal(reads,2);
    assert.equal((await state()).connections.qqmusic.hasApiKey,false);
    await click('nav-console');
    await until('进入点歌台',()=>view("!!document.getElementById('random-add').offsetWidth"));
    assert.equal(initial.random.source,'roam');
    assert.equal(initial.random.recent,10);
    assert.ok(await view("document.getElementById('random-add').offsetWidth>0"));
    await view("document.querySelector('#random-settings summary').click()");
    assert.ok(await view("document.getElementById('random-source').offsetWidth>0"));
    assert.ok(await view("document.getElementById('random-roam-note').offsetWidth>0"));
    assert.equal(await view("document.getElementById('random-playlist').offsetWidth"),0);
    await view("document.querySelector('#random-settings summary').click()");
    assert.equal(initial.gifts.mode,'free');
    await click('gift-shortcut');
    await until('点歌权限和礼物连接入口', () => view(
      "['gift-free','gift-paid','gift-search','gift-filter','room-id','identity-code','save-official']" +
      ".every(id=>document.getElementById(id).offsetWidth>0)"));
    for (const field of ['app-id','access-id','access-secret']) {
      assert.equal(await view("document.getElementById('"+field+"').checkVisibility()"),
        !initial.connections.openlive.authOrigin);
    }
    if (initial.connections.openlive.authOrigin) {
      assert.ok(await view("document.getElementById('allow-grant').checkVisibility()"));
    }
    await click('gift-paid');
    assert.equal(await view("document.getElementById('gift-price').value"),'3');
    await click('save-gifts');
    await until('保存付费点歌', async () => (await state()).gifts.mode==='lifetime');
    assert.equal((await state()).gifts.price,300);
    await click('gift-free');
    await until('恢复免费控制', () => view("!document.getElementById('save-gifts').disabled"));
    await click('save-gifts');
    await until('恢复免费点歌', async () => (await state()).gifts.mode==='free');
    await click('nav-console');
    await until('返回点歌台', () => view("!!document.getElementById('sound-check').offsetWidth"));
    await click('sound-check');
    await until('启用内置试音', () => view("document.getElementById('local-audio').currentTime > 0.05"));
    main.close();
    assert.ok(!main.isDestroyed() && !main.isVisible());
    await until('收起到托盘后播放', () => view("document.getElementById('local-audio').currentTime > 0.55"));
    await view("document.getElementById('local-audio').playbackRate = 4; location.hash = 'music'");
    await until('音乐连接入口', () => view("!!document.getElementById('netease-web-link').offsetWidth"));
    await view("document.getElementById('netease-web-link').click()");
    await delay(100);
    assert.equal(sites.login, null, '不能通过合成事件授权');
    await click('netease-web-link');
    await until('网易云连接', async () => sites.login && (await state()).music.neteaseBrowser);
    assert.notEqual(sites.login.webContents.session, wc.session);
    assert.ok(sites.login.webContents.session.isPersistent());
    const musicSession = sites.login.webContents.session;
    assert.equal(await sites.login.webContents.executeJavaScript('typeof require'), 'undefined');
    await until('检查登录入口', () => view("!!document.getElementById('netease-check-login').offsetWidth"));
    await click('netease-check-login');
    await until('隔离会话登录状态', () => view("document.getElementById('netease-account-state').textContent.includes('已登录')"));
    assert.equal(await view("document.body.innerText.includes('private-test-user')"), false);
    await click('netease-web-unlink');
    await until('撤销音乐连接', async () => !(await state()).music.neteaseBrowser);
    await view("location.hash = 'bilibili'");
    await until('直播间入口', () => view("!!document.getElementById('pair-browser').offsetWidth"));
    await view("const room = document.getElementById('room-id'); room.value = '1001'; room.dispatchEvent(new Event('input', {bubbles:true}))");
    await click('pair-browser');
    await until('静音直播间配对', async () => sites.room && (await state()).browser.panelReady);
    const live = sites.room.webContents;
    assert.notEqual(live.session, wc.session);
    assert.notEqual(live.session, musicSession);
    assert.ok(live.session.isPersistent());
    assert.equal(live.isAudioMuted(), true);
    assert.equal(await live.executeJavaScript('typeof require'), 'undefined');
    assert.equal(await live.executeJavaScript('typeof window.chrome?.runtime?.sendMessage'), 'undefined');
    sites.room.close();
    assert.equal(sites.room.isVisible(), false);
    await live.executeJavaScript(`document.getElementById('chat-items').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-uname="听众" data-danmaku="点歌 本地 雨后 SongBox"></div>')`);
    await until('后台弹幕入队', async () => (await state()).browser.lastOrder?.accepted);
    const received = await state();
    assert.ok(received.queue.some(row => row.requestedBy === '听众' && row.query === '雨后 SongBox'));
    assert.ok(![...received.queue, ...received.recent].some(row => row.query === '历史消息'));
    await click('unpair-browser');
    await until('停止弹幕接收', async () => !sites.room && !(await state()).browser.paired);
    await click('nav-console');
    await until('首页连接入口',()=>view("document.getElementById('home-live-label').innerText==='连接直播间' && document.getElementById('home-connect').offsetWidth"));
    await view("document.getElementById('home-connect').click()");
    await delay(150);
    assert.equal(sites.room,null);
    await click('home-connect');
    await until('首页用已保存房号连接',async()=>sites.room && (await state()).browser.panelReady);
    assert.equal(sites.room.isVisible(),false);
    assert.equal(sites.room.webContents.isAudioMuted(),true);
    assert.equal(sites.login,null);
    await until('首页显示连接状态',()=>view("document.getElementById('home-live-label').innerText==='直播间已连接'"));
    await view("location.hash='bilibili'");
    await until('解除首页连接',()=>view("!!document.getElementById('unpair-browser').offsetWidth"));
    await click('unpair-browser');
    await until('停止首页接收',async()=>!sites.room && !(await state()).browser.paired);
    await click('tab-connect');
    await until('连接向导',()=>view("!!document.getElementById('connect-all').offsetWidth"));
    await view("document.getElementById('connect-all').click()");
    await delay(150);
    assert.equal(sites.login,null);
    assert.equal(sites.room,null);
    assert.equal((await state()).browser.paired,false);
    await view("room.value='not-a-room'; room.dispatchEvent(new Event('input',{bubbles:true}))");
    await click('connect-all');
    await delay(150);
    assert.equal(sites.login,null,'无效房号不能打开登录窗口');
    assert.equal((await state()).browser.paired,false);
    await view("room.value='1001'; room.dispatchEvent(new Event('input',{bubbles:true}))");
    await click('connect-all');
    await until('一键连接静音直播间和网易云',async()=>{
      const latest=await state();
      return sites.login && sites.room && latest.browser.panelReady && latest.music.neteaseBrowser;
    });
    assert.equal(sites.room.webContents.isAudioMuted(),true);
    sites.login.close();
    await until('关闭登录窗立即检查账号',()=>view("document.getElementById('netease-account-state').textContent.includes('已登录')"));
    assert.equal((await state()).gifts.mode,'free');
    return {guide:true,ok:true, version:initial.version, port:Number(new URL(origin).port), tray:true,
      backgroundPlayback:true, neteaseFixture:true, qqFixture:true, roomFixture:true, giftControls:true, randomControls:true};
  } finally {
    if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
  }
}

module.exports = {offlineSites, verify, readClipboard};
