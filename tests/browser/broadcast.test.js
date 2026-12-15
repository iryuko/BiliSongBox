import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

async function setup(t,autoplay=true) {
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-studio-'));
  const app=await createSongBox({dataDir:dir,env:{},profile:'test',intervalMs:60});
  const origin='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined,
    args:['--mute-audio','--autoplay-policy='+(autoplay?'no-user-gesture-required':'user-gesture-required')]});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const panel=await browser.newPage();
  const receiver=await browser.newPage();
  for (const page of [panel,receiver]) page.setDefaultTimeout(6000);
  await panel.goto(origin+'/console');
  await panel.locator('#service-status.online').waitFor();
  return {panel,receiver,origin,app};
}

const slide=(page,id,value)=>page.locator(id).evaluate((el,value)=>{
  el.value=value;
  el.dispatchEvent(new Event('input',{bubbles:true}));
},String(value));

test('普通模式可调音乐音量并保留，离线试音走真实播放器，其他标签不误报加载中',async t=>{
  const {panel,receiver,origin,app}=await setup(t);
  assert.equal(await panel.locator('#music-volume').count(),1);
  await slide(panel,'#music-volume',36);
  await panel.reload();
  await panel.locator('#service-status.online').waitFor();
  assert.equal(await panel.locator('#music-volume').inputValue(),'36');
  await panel.locator('#sound-check').click();
  await panel.waitForFunction(()=>document.querySelector('audio').currentTime>0.25);
  assert.equal(await panel.locator('audio').evaluate(a=>a.volume),.36);
  assert.equal(app.engine.rows()[0].provider,'local');
  await receiver.goto(origin+'/console');
  await receiver.locator('#audio-note').filter({hasText:'其他标签页'}).waitFor();
  assert.notEqual(await receiver.locator('#playing-label').textContent(),'正在加载音频');
  assert.equal(await receiver.locator('audio').evaluate(a=>a.currentSrc),'');
});

test('独立直播源收到非零波形，主播音量独立，直播静音、暂停和断开均可恢复', {timeout:34000},async t=>{
  const {panel,receiver,app,origin}=await setup(t);
  const errors=[];
  for(const page of [panel,receiver])page.on('pageerror',e=>errors.push(e.message));
  assert.equal(await panel.locator('#broadcast-panel').count(),1);
  await panel.locator('#broadcast-panel summary').click();
  await panel.locator('#broadcast-enable').check();
  const url=await panel.locator('#broadcast-url').inputValue();
  assert.equal(new URL(url).origin+new URL(url).pathname,origin+'/audio');
  assert.ok(new URL(url).hash.length>40);
  await receiver.goto(url);
  const status=panel.locator('#broadcast-state');
  await status.filter({hasText:'已连接'}).waitFor();
  assert.equal(await receiver.locator('body').evaluate(b=>getComputedStyle(b).backgroundColor),'rgba(0, 0, 0, 0)');
  assert.equal((await receiver.request.get(origin+'/api/v1/state')).status(),403);
  assert.equal(await panel.locator('#monitor-volume').inputValue(),'0');
  await panel.locator('#sound-check').click();
  await panel.locator('audio').evaluate(a=>{a.playbackRate=.5;});
  await status.filter({hasText:'有信号'}).waitFor();
  await panel.locator('#audio-note').filter({hasText:'直播专用音频'}).waitFor({timeout:2300});
  await slide(panel,'#monitor-volume',45);
  await slide(panel,'#music-volume',0);
  await status.filter({hasText:'直播已静音'}).waitFor();
  await receiver.waitForFunction(()=>document.body.dataset.signal==='silent');
  assert.equal(await panel.locator('#monitor-volume').inputValue(),'45');
  assert.equal(await panel.locator('audio').evaluate(a=>a.paused),false);
  await slide(panel,'#music-volume',65);
  await status.filter({hasText:'有信号'}).waitFor();
  await panel.locator('#toggle-track').click();
  await receiver.waitForFunction(()=>document.body.dataset.signal==='silent');
  await panel.locator('#toggle-track').click();
  await status.filter({hasText:'有信号'}).waitFor();
  await receiver.reload();
  await status.filter({hasText:'有信号'}).waitFor();
  await receiver.waitForFunction(()=>document.body.dataset.signal==='signal');
  assert.equal(app.engine.rows().length,1);
  await receiver.close();
  await status.filter({hasText:'等待'}).waitFor();
  await panel.locator('#broadcast-enable').uncheck();
  assert.deepEqual(errors,[]);
});

test('接收页不支持 Web Audio 时保留本机声音，切回普通模式后不影响调音', async t=>{
  const {panel,receiver}=await setup(t);
  await panel.locator('#broadcast-panel summary').click();
  await panel.locator('#broadcast-enable').check();
  await receiver.addInitScript(()=>{window.AudioContext=undefined;});
  await receiver.goto(await panel.locator('#broadcast-url').inputValue());
  await panel.locator('#broadcast-state').filter({hasText:'不支持'}).waitFor();
  assert.equal(await panel.locator('#monitor-control').isVisible(),false);
  await panel.locator('#broadcast-enable').uncheck();
  await panel.locator('#sound-check').click();
  await panel.waitForFunction(()=>document.querySelector('audio').currentTime>.3);
  assert.equal(await panel.locator('#music-label').innerText(),'音乐音量');
  assert.equal(await panel.locator('#sound-check').isEnabled(),false);
});
