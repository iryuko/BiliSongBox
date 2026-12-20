import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

async function setup(t,env={}) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'bsb-onboarding-'));
  const starts=[],errors=[];
  const service=await createSongBox({dataDir:dir,preferWeb:true,env,
    makeAdapter(mode,options) {
      return {start(){
        starts.push(mode);
        options.onStatus({status:'connected',authenticatedAt:Date.now()});
        options.onOfficial?.({type:'verified',roomId:options.roomId,anchorId:'stub-anchor'});
      },stop(){}};
    },
  });
  const root='http://127.0.0.1:'+await service.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{
    await browser.close();await service.close();await rm(dir,{recursive:true,force:true});
    assert.deepEqual(errors,[]);
  });
  const page=await browser.newPage({viewport:{width:1250,height:850}});
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(4000);
  await page.goto(root+'/console#connect');
  await page.waitForSelector('#service-status.online');
  return {page,service,starts};
}

test('一个入口完成房间保存、接收提示、查歌与试音。没有扩展时保留房号，未授权不误开付费',async t=>{
  const {page,service}=await setup(t);
  assert.equal(await page.innerText('#settings-heading'),'连接向导');
  assert.equal(await page.isVisible('#connect-pane #room-id'),true);
  assert.equal(await page.isVisible('#access-secret'),false);
  assert.equal(await page.isVisible('#netease-private-key'),false);
  await page.click('#connect-all');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'room-id');
  await page.fill('#room-id','https://live.bilibili.com/1234?from=test');
  await page.click('#connect-all');
  await page.locator('#guide-report').filter({hasText:/扩展/}).waitFor();
  assert.equal(service.engine.settings.roomId,'1234');
  assert.equal(await page.isVisible('#extension-install ol'),true);
  assert.equal(await page.isVisible('#connect-pane #test-query'),true);
  assert.equal(await page.isVisible('#connect-pane #sound-check'),true);
  assert.match(await page.innerText('#guide-gifts'),/暂未接入/);
  await page.fill('#guide-gifts #per-user-limit','5');
  await page.click('#save-gifts');
  await page.locator('#gift-state').filter({hasText:'当前免费'}).waitFor();
  assert.equal(service.engine.settings.perUserLimit,5);
  await page.click('label[for="gift-paid"]');
  assert.equal(await page.isDisabled('#save-gifts'),true);
  assert.equal(service.engine.settings.giftMode,'free');
  await page.click('label[for="gift-free"]');
  await page.fill('#test-query','未保存的歌名');
  await page.click('#tab-music');
  assert.equal(await page.inputValue('#music-pane #test-query'),'未保存的歌名');
  await page.click('#tab-connect');
  await page.waitForSelector('#connect-pane #test-query');
  assert.equal(await page.inputValue('#test-query'),'未保存的歌名');
  for (const width of [375,768,1100]) {
    await page.setViewportSize({width,height:820});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await page.setViewportSize({width:375,height:800});
  await page.click('[data-jump="gifts"]');
  const header=await page.locator('.sidebar').boundingBox();
  const steps=await page.locator('.guide-progress').boundingBox();
  assert.ok(steps.y>=header.y+header.height,'移动端不能遮住步骤按钮');
  await page.goto(new URL('/console#console',page.url()).href);
  await page.waitForSelector('#console-page #sound-check');
});

test('配置了授权服务时只向主播索取身份码，一键连接不重复开场、不自动更改门槛，解除后停止',async t=>{
  const {page,starts,service}=await setup(t,{BILISONGBOX_AUTH_ORIGIN:'https://auth.example.org'});
  await page.fill('#room-id','101');
  await page.click('#official-details summary');
  assert.match(await page.innerText('#official-form'),/auth\.example\.org/);
  assert.equal(await page.isVisible('#identity-code'),true);
  assert.equal(await page.isVisible('#app-id'),false);
  await page.fill('#identity-code','room-private');
  await page.click('#save-official');
  assert.equal(starts.length,0);
  await page.check('#allow-grant');
  await page.click('#connect-all');
  await page.locator('#guide-live-state').filter({hasText:/官方/}).waitFor();
  assert.deepEqual(starts,['openlive']);
  assert.equal(await page.inputValue('#identity-code'),'');
  assert.equal(service.engine.settings.giftMode,'free');
  assert.match(await page.innerText('#gift-connection-status'),/等待有效礼物/);
  await page.click('#connect-all');
  await page.waitForSelector('#connect-all:enabled');
  assert.equal(starts.length,1);
  await page.click('label[for="gift-paid"]');
  await page.click('#save-gifts');
  await page.locator('#gift-state').filter({hasText:/当前付费/}).waitFor();
  assert.equal(service.engine.settings.giftPrice,300);
  await page.click('#forget-official');
  await page.waitForSelector('#forget-official',{state:'hidden'});
  assert.equal(service.engine.gifts.view().verified,false);
  assert.match(await page.innerText('#guide-live-state'),/需官方/);
  assert.equal(service.engine.settings.giftMode,'lifetime');
  assert.equal(await page.isVisible('#allow-grant'),true);
});
