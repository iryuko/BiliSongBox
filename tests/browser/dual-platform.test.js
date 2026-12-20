import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

import {qqReply} from '../qq-play-fixture.js';

async function fixture(t,playable=false) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'bsb-two-'));
  const haru={id:2114614108,name:'晴る',artists:[{id:12390232,name:'ヨルシカ'}],originCoverType:1};
  const calls=[];
  const fetchImpl=async url=>{
    const u=new URL(url);
    if (u.hostname==='a.y.qq.com') {
      calls.push('qq');
      return Response.json({songs:[{songName:'晴る',singerName:'ヨルシカ',songMid:'abcdef12345678'}]});
    }
    if (playable && u.hostname==='u.y.qq.com') return Response.json(qqReply('abcdef12345678',3));
    if (playable && u.hostname==='aqqmusic.tc.qq.com') {
      const wav=await readFile(new URL('../../media/星轨 - SongBox.wav',import.meta.url));
      return new Response(wav,{headers:{'Content-Type':'audio/wav'}});
    }
    if (u.pathname==='/api/search/get/web') {
      calls.push('wy');
      return Response.json({code:200,result:{songs:[haru]}});
    }
    if (u.pathname==='/api/song/detail') return Response.json({code:200,songs:[haru]});
    if (u.pathname==='/api/song/enhance/player/url') return Response.json({code:200,data:[{id:haru.id,code:-110,fee:1}]});
    throw Error('unexpected request');
  };
  const app=await createSongBox({dataDir,preferWeb:true,env:{},intervalMs:30,fetchImpl});
  const origin='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({args:playable?['--mute-audio','--autoplay-policy=no-user-gesture-required']:[],channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await app.close();await rm(dataDir,{recursive:true,force:true});});
  const page=await browser.newPage({viewport:{width:390,height:840}});
  page.setDefaultTimeout(5000);
  await page.goto(origin+'/console#music');
  await page.waitForSelector('#service-status.online');
  async function save() {
    await page.fill('#qq-key','test-key-in-memory');
    const saved=page.waitForResponse(r=>r.url().endsWith('/connections/qqmusic'));
    await page.click('#save-qqmusic');
    assert.ok((await saved).ok());
    await page.waitForFunction(()=>document.querySelector('#qq-key').value==='');
  }
  await save();
  return {page,save,app,calls};
}

test('双源连接时保存 QQ 不再抢默认，两个平台都能在向导中查看，显式改顺序仍有效',async t=>{
  const {page,app,calls,save}=await fixture(t);
  assert.deepEqual(calls,['qq']);
  calls.length=0;
  app.engine.pause();
  const order=async id=>{
    const {seq}=app.engine.accept({roomId:'1',id,text:'点歌 晴る'});
    await page.locator('#queue-content [data-seq="'+seq+'"] .tag').filter({hasText:'已就绪'}).waitFor({state:'attached'});
    assert.equal(app.engine.row(seq).status,'ready');
    return app.engine.row(seq);
  };
  assert.equal((await order('a')).provider,'netease');
  assert.deepEqual(calls,['wy']);
  assert.match(await page.innerText('#search-order-note'),/网易云.*QQ 音乐.*本地/);
  await page.selectOption('#default-provider','qqmusic');
  const saved=page.waitForResponse(r=>r.url().endsWith('/settings'));
  await page.click('#default-form button');
  assert.ok((await saved).ok());
  await save();
  assert.equal((await order('b')).provider,'qqmusic');
  await page.click('#menu-toggle');
  await page.locator('#tab-connect').click();
  await page.waitForSelector('#guide-music #qq-key');
  assert.ok(await page.isVisible('#guide-music #netease-web'));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
});

test('查到无音频的歌曲时显示歌手和原因，官方链接可从提示与最近记录找回',async t=>{
  const {page,app}=await fixture(t);
  await page.click('#menu-toggle');
  await page.click('#nav-console');
  await page.click('#enable-audio');
  const {seq}=app.engine.accept({roomId:'1',id:'x',text:'点歌 晴る'});
  await page.waitForSelector('#last-failure');
  const message=await page.innerText('#last-failure');
  assert.match(message,/已找到.*晴る.*ヨルシカ.*会员/);
  assert.equal(app.engine.row(seq).status,'failed');
  assert.equal(await page.locator('#last-failure a[href*="y.qq.com"]').getAttribute('href'),'https://y.qq.com/n/ryqq_v2/songDetail/abcdef12345678');
  await page.click('#tab-recent');
  assert.equal(await page.locator('#queue-content a[href*="y.qq.com"]').count(),1);
  assert.equal(await page.locator('#queue-content a[href*="music.163.com"]').count(),1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
});

test('主播可直达 QQ 音乐官方授权页，验证通过后不回显 Key，刷新仍能使用',async t=>{
  const {page,calls}=await fixture(t);
  assert.equal(await page.locator('#qq-link').getAttribute('href'),'https://y.qq.com/n/ryqq_v2/qqmusic_skills');
  assert.deepEqual(calls,['qq']);
  await page.locator('#qqmusic-connection').filter({hasText:'查歌已验证'}).waitFor();
  assert.equal(await page.inputValue('#qq-key'),'');
  await page.reload();
  await page.waitForSelector('#service-status.online');
  assert.equal(await page.inputValue('#qq-key'),'');
  assert.match(await page.innerText('#qqmusic-connection'),/已保存/);
  await page.fill('#qq-key','npx skills add tencentmusic/qqmusic-skills -g');
  await page.click('#save-qqmusic');
  await page.locator('#qq-verify-status').filter({hasText:'第 2 步'}).waitFor();
  assert.deepEqual(calls,['qq']);
  await page.fill('#qq-key','');
  const checked=page.waitForResponse(r=>r.url().endsWith('/connections/qqmusic'));
  await page.click('#save-qqmusic');
  const response=await checked;
  assert.ok(response.ok());
  assert.ok(!Object.hasOwn(response.request().postDataJSON(),'apiKey'));
  assert.deepEqual(calls,['qq','qq']);
  assert.equal(await page.inputValue('#qq-key'),'');
});

test('网易云无音频自动转 QQ，同一直播专用源收到声音，不打开新页面，播完保留实际音源',async t=>{
  const {page,app}=await fixture(t,true);
  const receiver=await page.context().browser().newPage();
  await page.click('#menu-toggle');
  await page.click('#nav-console');
  await page.locator('#broadcast-panel summary').click();
  await page.locator('#broadcast-enable').check();
  await receiver.goto(await page.locator('#broadcast-url').inputValue());
  await page.locator('#broadcast-state').filter({hasText:'已连接'}).waitFor();
  const {seq}=app.engine.accept({roomId:'1',id:'x',text:'点歌 晴る'});
  await page.waitForFunction(()=>!document.querySelector('#last-failure').hidden ||
    document.querySelector('#local-audio').currentTime>0.1);
  assert.equal(await page.isVisible('#last-failure'),false);
  await page.locator('#playing-artist').filter({hasText:/ヨルシカ.*QQ 音乐/}).waitFor();
  await receiver.waitForFunction(()=>document.body.dataset.signal==='signal',null,{timeout:4500});
  await page.click('#tab-recent');
  await page.locator('#queue-content [data-seq="'+seq+'"] .tag').filter({hasText:'已播完'}).waitFor({timeout:8500});
  assert.equal(app.engine.row(seq).status,'done');
  assert.equal(page.context().pages().length,1);
  assert.match(await page.innerText('#queue-content'),/ヨルシカ.*QQ 音乐/);
});
