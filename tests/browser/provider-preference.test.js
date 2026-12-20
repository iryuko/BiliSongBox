import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

async function setup(t,preferred,env={BILISONGBOX_QQ_API_KEY:'test-qq-key'}) {
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-preference-'));
  let app,browser;
  t.after(async()=>{await browser?.close();await app?.close();await rm(dir,{recursive:true,force:true});});
  const songs=[{id:11,name:'晴天',artists:[{id:99,name:'周杰伦'}],originCoverType:1}];
  const fetchImpl=async value=>{
    const u=new URL(value);
    if (u.hostname==='a.y.qq.com')
      return Response.json({songs:[{songName:'晴天',singerName:'周杰伦',songMid:'abcdef12345678'}],hasMore:false});
    if (u.pathname==='/api/search/get/web') return Response.json({code:200,result:{songs,songCount:1}});
    if (u.pathname==='/api/song/detail') return Response.json({code:200,songs});
    throw Error('意外网络请求 '+u.pathname);
  };
  app=await createSongBox({dataDir:dir,musicDir:dir,env,
    preferWeb:true,fetchImpl,intervalMs:50});
  app.engine.pause();
  const origin='http://127.0.0.1:'+await app.listen(0);
  browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  const page=await browser.newPage();
  await page.goto(origin+'/console#music');
  await page.waitForSelector('#service-status.online');
  await page.selectOption('#default-provider',preferred);
  const saved=page.waitForResponse(r=>r.url().endsWith('/settings')&&r.request().method()==='POST');
  await page.click('#default-form button');
  assert.equal((await (await saved).json()).settings.defaultProvider,preferred);
  await page.waitForSelector('#default-provider:not([data-edited])');
  await page.click('#netease-mode-cli');
  await page.waitForSelector('#netease-mode-web');
  return {page,engine:app.engine};
}

test('切换网易云目录后返回网页模式，已保存的 QQ 优先仍用于弹幕点歌',async t=>{
  const {page,engine}=await setup(t,'qqmusic');
  await page.click('#netease-mode-web');
  await page.waitForSelector('#netease-mode-cli');
  await page.reload();
  await page.waitForSelector('#service-status.online');
  const {seq}=engine.accept({roomId:'101',id:'order',text:'点歌 晴天'});
  await page.locator('#queue-content [data-seq="'+seq+'"] .tag').filter({hasText:'已就绪'}).waitFor({state:'attached'});
  assert.equal(engine.row(seq).status,'ready');
  assert.equal(engine.row(seq).provider,'qqmusic');
  assert.equal(await page.inputValue('#default-provider'),'qqmusic');
});

const labels={netease:'网易云',qqmusic:'QQ 音乐',local:'自动选择'};
for (const [provider,preferred] of [['netease','qqmusic'],['qqmusic','netease'],['qqmusic','local']]) {
  test('网易云目录停用时，保存「'+labels[provider]+'」连接仍保留查歌顺序「'+labels[preferred]+'」',async t=>{
    const {page}=await setup(t,preferred);
    if (provider==='netease') await page.uncheck('#netease-catalog');
    const saved=page.waitForResponse(r=>r.url().endsWith('/connections/'+provider));
    await page.click('#save-'+provider);
    const response=await saved;
    assert.equal(response.status(),200);
    assert.equal((await response.json()).settings.defaultProvider,preferred);
  });
}

test('首次配置时只保存停用目录的设置，不应指定优先平台',async t=>{
  const {page}=await setup(t,'local',{});
  await page.uncheck('#netease-catalog');
  const saved=page.waitForResponse(r=>r.url().endsWith('/connections/netease'));
  await page.click('#save-netease');
  assert.equal((await (await saved).json()).settings.defaultProvider,'local');
});

test('已手动保存自动选择，在没有可用目录时首次连接 QQ 再开启网页版仍优先网易云',async t=>{
  const {page,engine}=await setup(t,'local',{});
  await page.reload();
  await page.waitForSelector('#service-status.online');
  await page.fill('#qq-key','test-qq-key');
  const saved=page.waitForResponse(r=>r.url().endsWith('/connections/qqmusic'));
  await page.click('#save-qqmusic');
  assert.ok((await saved).ok());
  await page.click('#netease-mode-web');
  await page.waitForSelector('#netease-mode-cli');
  assert.equal(await page.inputValue('#default-provider'),'local');
  assert.equal(engine.searchOrder()[0],'netease');
});
