import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

const extension=fileURLToPath(new URL('../../browser-extension',import.meta.url));

test('配对后只静音目标房间，保留点歌音频、多标签去重和手动静音，离开房间时解除扩展自己的静音', {timeout:40000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-quiet-'));
  const service=await createSongBox({profile:'test',dataDir:dir,env:{BILI_ROOM_ID:'1001'},intervalMs:100});
  let browser;
  t.after(async()=>{await browser?.close();await service.close();await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+await service.listen(0);
  browser=await chromium.launchPersistentContext(path.join(dir,'browser'),{channel:'chromium',headless:true,
    args:['--disable-extensions-except='+extension,'--load-extension='+extension]});
  const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
  const getId=async page=>{
    await page.bringToFront();
    return worker.evaluate(async()=>(await chrome.tabs.query({active:true,currentWindow:true}))[0].id);
  };
  const muted=id=>worker.evaluate(async id=>(await chrome.tabs.get(id)).mutedInfo.muted,id);
  async function expectMute(id,expected) {
    for(let i=0;i<60;i++) {if(await muted(id)===expected)return;await delay(100);}
    assert.equal(await muted(id),expected);
  }
  await browser.route('https://live.bilibili.com/**',r=>r.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><video></video><div id="chat-items"></div>'}));
  const op=await browser.newPage();
  op.setDefaultTimeout(7500);
  await op.goto(origin+'/console#bilibili');
  await op.locator('#service-status.online').waitFor();
  const controller=await getId(op);
  await op.locator('#pair-browser').click();
  await op.locator('#feedback').filter({hasText:'浏览器已配对'}).waitFor();
  const opened=browser.waitForEvent('page');
  await op.locator('#open-room').click();
  const live=await opened;
  await live.waitForURL('https://live.bilibili.com/1001');
  const listener=await getId(live);
  await op.locator('#browser-status').filter({hasText:'正在监听'}).waitFor();
  assert.equal(await muted(listener),true,'弹幕网页不能把观众端返听送回桌面采集');
  assert.equal(await muted(controller),false);
  const spare=await browser.newPage();
  const backup=await getId(spare);
  await spare.goto('https://live.bilibili.com/blanc/1001');
  await expectMute(backup,true);
  const wrong=await browser.newPage();
  const other=await getId(wrong);
  await wrong.goto('https://live.bilibili.com/2002');
  assert.equal(await muted(other),false);
  await op.bringToFront();
  await op.locator('#songbox-quiet-state').filter({hasText:/已静音/}).waitFor();
  await live.reload();
  await expectMute(listener,true);
  await delay(1400);
  const append=page=>page.evaluate(()=>document.getElementById('chat-items').insertAdjacentHTML('beforeend',
    '<div class="danmaku-item" data-danmaku="点歌 星轨 SongBox" data-msg-id="song-1"></div>'));
  await Promise.all([append(live),append(spare)]);
  await op.locator('#nav-console').click();
  await op.locator('#enable-audio').click();
  await op.waitForFunction(()=>document.querySelector('audio').currentTime>0.3);
  assert.equal(await muted(controller),false);
  const state=await (await op.request.get(origin+'/api/v1/state')).json();
  assert.equal(state.queue.length,1);
  assert.equal(state.playing.title,'星轨');
  await spare.goto('https://live.bilibili.com/3003');
  await expectMute(backup,false);
  const prior=await browser.newPage();
  const alreadyMuted=await getId(prior);
  await worker.evaluate(id=>chrome.tabs.update(id,{muted:true}),alreadyMuted);
  await prior.goto('https://live.bilibili.com/1001');
  await op.bringToFront();
  await op.locator('#tab-bilibili').click();
  await op.locator('#songbox-quiet').uncheck();
  await expectMute(listener,false);
  await delay(800);
  assert.equal(await muted(alreadyMuted),true);
  await op.locator('#songbox-quiet').check();
  await expectMute(listener,true);
  await live.goto(origin+'/console#music');
  await expectMute(listener,false);
  assert.equal(await muted(controller),false);
});

test('官方通道收到本房弹幕后才提示可以关网页，断开后撤回提示，未安装扩展也能接单',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-official-console-'));
  let input;
  const service=await createSongBox({dataDir:dir,profile:'test',env:{BILI_ROOM_ID:'1001',BILI_APP_ID:'25',
    BILI_ACCESS_KEY_ID:'fixture',BILI_ACCESS_KEY_SECRET:'fixture',BILI_IDENTITY_CODE:'fixture'},makeAdapter:(mode,options)=>{
    assert.equal(mode,'openlive');
    input=options;
    return {start(){options.onStatus({status:'connected',authenticatedAt:Date.now()});},stop(){}};
  }});
  service.engine.pause();
  let browser;
  t.after(async()=>{await browser?.close();await service.close();await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+await service.listen(0);
  browser=await chromium.launch();
  const page=await browser.newPage();
  page.setDefaultTimeout(4300);
  await page.goto(origin+'/console#bilibili');
  const help=page.locator('#room-input-note');
  await help.filter({hasText:'测试接收'}).waitFor();
  input.onEvent({id:'a',roomId:'1001',userId:'viewer',username:'观众',text:'点歌 星轨 SongBox'});
  await help.filter({hasText:'可关闭直播间网页'}).waitFor();
  assert.equal(service.engine.rows()[0].query,'星轨 SongBox');
  assert.equal(page.context().pages().length,1);
  input.onStatus({status:'reconnecting',authenticatedAt:null});
  await help.filter({hasText:'重连'}).waitFor();
  assert.doesNotMatch(await help.innerText(),/可关闭直播间网页/);
});
