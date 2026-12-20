import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createSongBox } from '../../src/app.js';

test('点歌台批量导入、检索和移除副本，礼物界面提示与实收状态一致',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'studio-browser-'));
  const app=await createSongBox({dataDir:dir,profile:'test',env:{BILI_ROOM_ID:'101'}});
  const root='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage({viewport:{width:375,height:800}});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(5000);
  await page.goto(root+'/console');
  await page.waitForSelector('#service-status.online');
  await page.click('#library-heading');
  const folder=path.join(dir,'测试 歌曲');
  const wav=await readFile(new URL('../../media/雨后 - SongBox.wav',import.meta.url));
  await mkdir(path.join(folder,'专辑'),{recursive:true});
  await writeFile(path.join(folder,'专辑','春天 - 小雨.wav'),wav);
  await writeFile(path.join(folder,'歌词.txt'),'test');
  await page.setInputFiles('#import-folder',folder);
  await page.locator('#import-result').filter({hasText:'已导入 1'}).waitFor();
  await page.setInputFiles('#import-files',[
    {name:'同曲.wav',mimeType:'audio/wav',buffer:wav},
    {name:'损坏.mp3',mimeType:'audio/mpeg',buffer:Buffer.from('bad')},
  ]);
  await page.locator('#import-result').filter({hasText:'重复 1'}).waitFor();
  assert.match(await page.innerText('#import-result'),/失败 1/);
  await page.fill('#library-filter','春天');
  assert.equal(await page.locator('#catalog-tracks .track').count(),1);
  await page.click('[aria-label="填入春天"]');
  assert.equal(await page.inputValue('#query'),'春天 小雨');
  page.once('dialog', d=>d.accept());
  await page.click('[aria-label="移除春天的副本"]');
  await page.locator('[aria-label="填入春天"]').waitFor({state:'detached'});
  assert.deepEqual(await readFile(path.join(folder,'专辑','春天 - 小雨.wav')),wav);

  await page.click('#gift-shortcut');
  await page.waitForSelector('#gift-pane');
  assert.equal(await page.isChecked('#gift-free'),true);
  assert.equal(await page.locator('#gift-price').isVisible(),false);
  assert.equal(await page.inputValue('#per-user-limit'),'3');
  await page.fill('#per-user-limit','0');
  assert.equal(await page.locator('#per-user-limit').evaluate(el=>el.validity.valid),false);
  await page.fill('#per-user-limit','4');
  await page.click('#save-gifts');
  await page.locator('#gift-state').filter({hasText:'当前免费'}).waitFor();
  assert.equal(app.engine.settings.perUserLimit,4);
  await page.click('label[for="gift-paid"]');
  await page.fill('#per-user-limit','5');
  assert.equal(await page.inputValue('#gift-price'),'3');
  assert.equal(await page.inputValue('#room-id'),'101');
  for(const id of ['room-id','identity-code','app-id','access-id','access-secret','save-official']) {
    assert.equal(await page.locator('#gift-pane #'+id).isVisible(),true);
  }
  assert.match(await page.innerText('#save-official'),/礼物/);
  await page.click('#save-gifts');
  await page.locator('#gift-state').filter({hasText:'付费'}).waitFor();
  assert.match(await page.innerText('#gift-connection-status'),/未连接/);
  assert.match(await page.innerText('#gift-message'),/暂时无法/);
  assert.equal(app.engine.settings.giftPrice,300);
  assert.equal(app.engine.settings.giftMode,'lifetime');
  assert.equal(app.engine.settings.perUserLimit,5);
  app.engine.receiveOfficial({type:'verified',roomId:'101',anchorId:'a'});
  app.engine.receiveOfficial({type:'gift',roomId:'101',data:{room_id:101,anchor_info:{open_id:'a'},
    open_id:'v',uname:'观众甲',msg_id:'gift',paid:true,gift_num:3,price:100,r_price:100,timestamp:Math.floor(Date.now()/1000)}});
  await page.locator('#gift-accounts').filter({hasText:'观众甲'}).waitFor();
  assert.match(await page.innerText('#gift-accounts'),/3 电池.*已永久解锁/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.fill('#gift-search','观众甲');
  await page.locator('#gift-session').filter({hasText:'共 1 位'}).waitFor();
  await page.fill('#gift-search','查无此人');
  await page.locator('#gift-session').filter({hasText:'没有匹配'}).waitFor();
  assert.equal(await page.locator('#gift-accounts li').count(),0);
  await page.fill('#gift-search','');
  await page.locator('#gift-accounts').filter({hasText:'观众甲'}).waitFor();
  await page.fill('#gift-price','4.5');
  await page.click('#save-gifts');
  await page.locator('#gift-state').filter({hasText:'4.5 电池'}).waitFor();
  assert.equal(app.engine.settings.giftPrice,450);
  assert.equal(app.engine.gifts.view().unlockedCount,1);
  await page.setViewportSize({width:1300,height:900});
  await page.click('#tab-bilibili');
  await page.waitForSelector('#bilibili-pane #room-id');
  await page.click('#gift-link');
  await page.waitForSelector('#gift-pane #room-id');
  await page.fill('#room-id','202');
  await page.click('#nav-console');
  await page.click('#tab-gifts');
  assert.equal(await page.inputValue('#room-id'),'202');
  assert.equal(await page.inputValue('#gift-price'),'4.5');
  await page.reload();
  await page.waitForSelector('#service-status.online');
  assert.equal(await page.isChecked('#gift-paid'),true);
  assert.equal(await page.inputValue('#per-user-limit'),'5');
  assert.equal(await page.inputValue('#room-id'),'101');
  await page.click('label[for="gift-free"]');
  await page.click('#save-gifts');
  await page.locator('#gift-state').filter({hasText:'免费'}).waitFor();
  assert.equal(app.engine.settings.giftMode,'free');
  assert.equal(app.engine.settings.giftPrice,450);
  assert.equal(app.engine.gifts.view().unlockedCount,1);
  assert.deepEqual(errors,[]);
});

test('主播可预览公开歌单再保存，随机加入不清空歌名，关闭后两端同步',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'studio-random-'));
  const calls=[];
  const app=await createSongBox({dataDir:dir,intervalMs:50,env:{BILI_ROOM_ID:'101',BILISONGBOX_NETEASE_WEB:'1'},
    fetchImpl:async url=>{
      const u=new URL(url);
      if (u.href==='https://163cn.tv/example') return Response.redirect('https://music.163.com/m/playlist?id=901');
      if (u.pathname!=='/api/playlist/detail') throw Error('意外请求');
      const id=Number(u.searchParams.get('id'));
      calls.push(id);
      return Response.json({code:200,result:{id,name:'她的歌单',privacy:0,tracks:[
        {id:100,name:'花火',artists:[{id:3,name:'歌手甲'}],originCoverType:1,duration:200000},
        {id:101,name:'雨声',artists:[{id:4,name:'歌手乙'}],originCoverType:2,duration:202000},
      ]}});
    }});
  app.engine.pause();
  const root='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage({viewport:{width:375,height:800}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(4800);
  await page.goto(root+'/console');
  await page.waitForSelector('#service-status.online');
  assert.deepEqual(calls,[]);
  await page.click('#random-settings summary');
  assert.equal(await page.inputValue('#random-source'),'roam');
  assert.match(await page.innerText('#random-options'),/未播/);
  assert.equal(await page.inputValue('#random-recent'),'10');
  await page.selectOption('#random-source','playlist');
  await page.fill('#random-playlist','https://music.163.com/#/playlist?id=901');
  await page.fill('#random-recent','4');
  await page.click('#random-preview');
  await page.locator('#random-result').filter({hasText:'花火'}).waitFor();
  assert.doesNotMatch(await page.innerText('#random-result'),/雨声/);
  await page.fill('#random-playlist','分享歌单 https://163cn.tv/example (来自@网易云音乐)');
  await page.click('#random-preview');
  await page.locator('#random-result').filter({hasText:'花火'}).waitFor();
  assert.equal(await page.inputValue('#random-playlist'),'901');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.equal(app.engine.randomSettings().source,'roam');
  assert.equal(app.engine.rows().length,0);
  await page.click('#random-save');
  await page.locator('#random-result').filter({hasText:'已保存'}).waitFor();
  await page.reload();
  await page.click('#random-settings summary');
  assert.equal(await page.inputValue('#random-playlist'),'901');
  assert.equal(await page.inputValue('#random-recent'),'4');
  await page.fill('#query','下一首');
  await page.click('#random-add');
  await page.locator('#queue-content .row-title').filter({hasText:'花火'}).waitFor();
  assert.equal(await page.inputValue('#query'),'下一首');
  assert.equal(app.engine.rows()[0].requestedBy,'主播');
  await page.selectOption('#random-source','off');
  await page.click('#random-save');
  await page.waitForSelector('#random-add:disabled');
  assert.equal(app.engine.randomSettings().source,'off');
  assert.deepEqual(calls,[901]);
  assert.deepEqual(errors,[]);
});


test('漫游不需填歌单，显示候选出处、手动点一首和切换热歌榜，重新打开后保留设置',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'studio-roam-'));
  const app=await createSongBox({dataDir:dir,intervalMs:60,env:{BILI_ROOM_ID:'101',BILISONGBOX_NETEASE_WEB:'1'},
    fetchImpl:async url=>{
      const u=new URL(url);
      if(u.pathname.endsWith('/list')) return Response.json({code:200,playlists:[]});
      const id=Number(u.searchParams.get('id'));
      return Response.json({code:200,result:{id,name:id===3778678?'热歌榜':'新作推荐榜',privacy:0,tracks:[
        {id:656,name:'星空之下',originCoverType:1,artists:[{id:88,name:'一枝花'}],duration:183000,
          album:{id:989,name:'星空',company:'唱片社',publishTime:1653300030000}}]}});
    }});
  app.engine.pause();
  const root='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage({viewport:{width:375,height:800}});
  page.setDefaultTimeout(4300);
  await page.goto(root+'/console');
  await page.waitForSelector('#service-status.online');
  assert.match(await page.innerText('#random-summary'),/漫游/);
  await page.click('#random-settings summary');
  assert.equal(await page.isVisible('#random-playlist'),false);
  await page.click('#random-preview');
  await page.locator('#random-result').filter({hasText:'新作推荐榜'}).waitFor();
  assert.match(await page.innerText('#random-result'),/星空之下/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.equal(app.engine.rows().length,0);
  await page.click('#random-add');
  await page.locator('#queue-content').filter({hasText:'新作推荐榜'}).waitFor();
  await page.selectOption('#random-source','hot');
  assert.equal(await page.isVisible('#random-roam-note'),false);
  await page.click('#random-save');
  await page.locator('#random-result').filter({hasText:'已保存'}).waitFor();
  await page.reload();
  await page.click('#random-settings summary');
  assert.equal(await page.inputValue('#random-source'),'hot');
  await page.selectOption('#random-source','roam');
  await page.click('#random-save');
  await page.locator('#random-result').filter({hasText:'已保存'}).waitFor();
  assert.equal(app.engine.randomSettings().source,'roam');
});
