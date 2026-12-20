import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

const extension=fileURLToPath(new URL('../../browser-extension',import.meta.url));
const line=(id,text)=>JSON.stringify({id,text,roomId:'1001',userId:'42',username:'观众',timestamp:Date.now()})+'\n';

async function setup(t,contents) {
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-room-coverage-'));
  const log=path.join(dir,'room.jsonl');
  let service,browser;
  t.after(async()=>{
    await browser?.close();
    await service?.close();
    await rm(dir,{recursive:true,force:true});
  });
  await writeFile(log,contents);
  service=await createSongBox({dataDir:dir,env:{},profile:'test'});
  service.engine.pause();
  const origin='http://127.0.0.1:'+await service.listen(0);
  browser=await chromium.launchPersistentContext(path.join(dir,'profile'),{
    channel:'chromium',headless:true,args:['--disable-extensions-except='+extension,'--load-extension='+extension],
  });
  await browser.route('https://live.bilibili.com/**',route=>route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><div id="chat-items">'+
      '<div class="danmaku-item" id="history" data-uid="30" data-danmaku="点歌 雨后 SongBox"></div></div>'}));
  const page=await browser.newPage();
  page.setDefaultTimeout(6500);
  await page.goto(origin+'/console#bilibili');
  await page.waitForSelector('#service-status.online');
  await page.waitForFunction(()=>document.documentElement.dataset.songboxReceiver==='1');
  await page.fill('#room-id','1001');
  await page.click('#log-details summary');
  await page.fill('#log-path',log);
  await page.click('#save-settings');
  await page.locator('#feedback').filter({hasText:/已保存日志/}).waitFor();
  await page.waitForSelector('#save-settings:enabled');
  const state=async()=> (await page.request.get(origin+'/api/v1/state')).json();
  const saved=await state();
  assert.equal(saved.source.channels.logtail.status,'connected');
  assert.equal(saved.source.coverage,null);
  return {page,browser,log,state};
}

test('空日志仍可从首页连接直播间，接收器收到新弹幕后实际入队',async t=>{
  const {page,browser,state}=await setup(t,'');
  await page.click('#nav-console');
  assert.equal(await page.innerText('#home-live-label'),'连接直播间');
  assert.match(await page.textContent('#live-summary'),/等待/);
  assert.match(await page.textContent('#log-status'),/等待新弹幕/);
  assert.match(await page.textContent('#source-brief'),/等待新弹幕/);
  await page.click('#home-connect');
  await page.waitForSelector('#home-connect[data-listening="yes"]');
  const room=browser.pages().find(p=>p.url()==='https://live.bilibili.com/1001');
  assert.ok(room);
  await room.evaluate(()=>document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
    '<div class="danmaku-item" data-uid="42" data-danmaku="点歌 星轨 SongBox"></div>'));
  await page.locator('#queue-content .queue-item').filter({hasText:'星轨'}).filter({hasText:'已就绪'}).waitFor();
  assert.deepEqual((await state()).queue.map(row=>row.query),['星轨 SongBox']);
});

test('仅有历史记录时向导仍能配对，日志收到新弹幕后不重复启动网页',async t=>{
  const {page,log,state}=await setup(t,line('old','点歌 历史歌曲'));
  await page.click('#tab-connect');
  if (await page.isVisible('#all-music')) await page.uncheck('#all-music');
  await page.click('#connect-all');
  await page.waitForSelector('#connect-all:enabled');
  assert.equal((await state()).browser.paired,true);
  await page.locator('#guide-live-state').filter({hasText:/正在监听/}).waitFor();
  await page.click('#tab-bilibili');
  await page.click('#unpair-browser');
  await page.waitForSelector('#unpair-browser',{state:'hidden'});
  await appendFile(log,line('new','点歌 雨后 SongBox'));
  await page.click('#tab-connect');
  await page.locator('#guide-live-state').filter({hasText:/日志监听/}).waitFor();
  await page.click('#connect-all');
  await page.waitForSelector('#connect-all:enabled');
  const result=await state();
  assert.equal(result.source.coverage.mode,'logtail');
  assert.equal(result.browser.paired,false);
  assert.deepEqual(result.queue.map(row=>row.query),['雨后 SongBox']);
});

test('同一弹幕补齐编号不重复入队或重放历史，复用节点的新编号仍可点同一首歌',async t=>{
  const {page,browser,state}=await setup(t,'');
  await page.click('#pair-browser');
  await page.waitForSelector('#unpair-browser');
  const room=await browser.newPage();
  await room.goto('https://live.bilibili.com/1001');
  await page.locator('#browser-status').filter({hasText:/正在监听/}).waitFor();
  await room.evaluate(()=>document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
    '<div class="danmaku-item" id="live" data-uid="31" data-danmaku="点歌 星轨 SongBox"></div>'));
  await page.locator('#browser-status').filter({hasText:/上一条已入队/}).waitFor();
  await room.evaluate(()=>{
    document.querySelector('#history').dataset.msgId='old-id';
    document.querySelector('#live').dataset.dmId='renderer-id';
  });
  await room.evaluate(()=>{document.querySelector('#live').dataset.msgId='first-id';});
  await room.evaluate(()=>{delete document.querySelector('#live').dataset.msgId;});
  await room.evaluate(()=>{
    document.querySelector('#live').dataset.msgId='second-id';
    document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-uid="32" data-uname="结束标记" data-danmaku="点歌 雨后 SongBox"></div>');
  });
  await page.locator('#queue-content .queue-item').filter({hasText:'结束标记'}).waitFor({state:'attached'});
  const result=await state();
  assert.deepEqual(result.queue.map(row=>row.query),['星轨 SongBox','星轨 SongBox','雨后 SongBox']);
  assert.equal(JSON.parse(result.queue[1].eventKey)[2],'second-id');
  assert.deepEqual(result.recent,[]);
});

test('付费模式官方连接缺少主播身份时引导核验，重连后按最新核验结果判断',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-verify-'));
  let service,browser,official;
  t.after(async()=>{
    await browser?.close();
    await service?.close();
    await rm(dir,{recursive:true,force:true});
  });
  let anchorId='';
  service=await createSongBox({dataDir:dir,profile:'test',env:{BILI_ROOM_ID:'1001',BILI_APP_ID:'123',
    BILI_ACCESS_KEY_ID:'test',BILI_ACCESS_KEY_SECRET:'test',BILI_IDENTITY_CODE:'test'},
    makeAdapter(mode,options) {
      official=options;
      return {start(){
        options.onStatus({status:'connected',authenticatedAt:Date.now()});
        options.onOfficial({type:'verified',roomId:options.roomId,anchorId});
      },stop(){}};
    }});
  const origin='http://127.0.0.1:'+await service.listen(0);
  service.engine.setSettings({giftMode:'lifetime'});
  browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(origin+'/console');
  await page.waitForSelector('#service-status.online');
  await page.click('#home-connect');
  await page.waitForSelector('#feedback');
  assert.match(await page.innerText('#feedback'),/核验主播/);
  await page.waitForSelector('#connect-pane #guide-report.problem');
  assert.equal(service.engine.settings.giftMode,'lifetime');
  assert.equal(service.engine.gifts.view().verified,false);
  anchorId='confirmed-host';
  official.onStatus({status:'error',authenticatedAt:null});
  await page.click('#connect-all');
  await page.waitForSelector('#connect-all:enabled');
  await page.locator('#guide-live-state').filter({hasText:/官方监听/}).waitFor();
  assert.equal(await page.isVisible('#guide-report.problem'),false);
  assert.equal(service.engine.gifts.view().verified,true);
});

test('复用同一弹幕位置时，其他观众点同一首歌也能入队，后补用户 ID 不重发',async t=>{
  const {page,browser,state}=await setup(t,'');
  await page.click('#pair-browser');
  await page.waitForSelector('#unpair-browser');
  const room=await browser.newPage();
  await room.goto('https://live.bilibili.com/1001');
  await page.locator('#browser-status').filter({hasText:/正在监听/}).waitFor();
  await room.evaluate(()=>document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
    '<div class="danmaku-item" id="live" data-uid="31" data-danmaku="点歌 星轨 SongBox"></div>'));
  await page.locator('#browser-status').filter({hasText:/上一条已入队/}).waitFor();
  await room.evaluate(()=>{
    const row=document.querySelector('#live');
    row.dataset.uid='32';
    row.dataset.msgId='two';
  });
  await room.evaluate(()=>{delete document.querySelector('#live').dataset.uid;});
  await room.evaluate(()=>{
    document.querySelector('#live').dataset.uid='32';
    document.querySelector('#chat-items').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-uid="33" data-uname="结束标记" data-danmaku="点歌 雨后 SongBox"></div>');
  });
  await page.locator('#queue-content .queue-item').filter({hasText:'结束标记'}).waitFor({state:'attached'});
  const result=await state();
  assert.deepEqual(result.queue.map(row=>row.userId),['31','32','33']);
  assert.equal(JSON.parse(result.queue[1].eventKey)[2],'two');
});
