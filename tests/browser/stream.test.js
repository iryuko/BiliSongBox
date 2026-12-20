import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';
import {createDesktopProviders} from '../../src/music/desktop.js';

async function setup(t,providers) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'songbox-scene-'));
  const service=await createSongBox({dataDir,profile:'test',desktopProviders:providers,intervalMs:60});
  const origin='http://127.0.0.1:'+await service.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await service.close();await rm(dataDir,{recursive:true,force:true});});
  const page=await browser.newPage();
  await page.goto(origin+'/console');
  await page.locator('#service-status.online').waitFor();
  return {page,service,origin};
}
test('直播间设置生成可调展示地址，完整 20 首可滚动，不暴露操作信息或添加装饰封面', async t=>{
  const {service,page,origin}=await setup(t,[]);
  const q=service.engine;
  q.pause();
  for(let i=1;i<=20;i++){
    const {seq}=q.accept({id:String(i),roomId:'1',text:'点歌 晴天',username:'观众'+i,userId:'private'+i});
    q.setRow(seq,{track:{id:'1',artist:'歌手'+i,title:'曲目'+i},status:'ready'});
  }
  const result=await (await page.request.get(origin+'/api/v1/display')).json();
  assert.equal(result.queue.length,20);
  assert.ok(!JSON.stringify(result).includes('private'));
  await page.locator('.queue-item').first().waitFor();
  assert.equal(await page.locator('.queue-item .sleeve').count(),0);
  await page.goto(origin+'/console#bilibili');
  await page.locator('#overlay-width').fill('360');
  await page.locator('#overlay-rows').fill('3');
  assert.equal(await page.inputValue('#overlay-opacity'),'100');
  await page.fill('#overlay-opacity','65');
  assert.equal(await page.innerText('#opacity-value'),'65%');
  await page.reload();
  await page.waitForSelector('#service-status.online');
  assert.equal(await page.inputValue('#overlay-opacity'),'65');
  const url=await page.locator('#overlay-url').inputValue();
  assert.equal(new URL(url).searchParams.get('opacity'),'65');
  assert.ok(url.startsWith(origin+'/overlay?'));
  await page.goto(url);
  const last=page.locator('#upcoming-tracks li').last();
  await last.waitFor();
  assert.equal(await page.locator('.overlay-card').evaluate(e=>getComputedStyle(e,'::before').opacity),'0.65');
  assert.match(await last.textContent(),/曲目20.*歌手20.*观众20/);
  assert.equal(await page.locator('audio,video,button').count(),0);
  assert.ok((await page.locator('.overlay-card').boundingBox()).width<=360);
  const y=(await last.boundingBox()).y;
  await page.waitForFunction(y=>document.querySelector('#upcoming-tracks li:last-child').getBoundingClientRect().y < y-5,y,{timeout:5600});
  assert.ok((await last.boundingBox()).y < y-5);
  await page.setViewportSize({width:300,height:440});
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
});
test('桌面点播显示客户端进度和检测输出，不弹确认。展示页不泄露设备',async t=>{
  let pos=0;
  const desktop=createDesktopProviders({env:{BILISONGBOX_WINDOWS_MEDIA:'1',BILISONGBOX_NETEASE_HANDOFF:'1'},platform:'win32',
    runFile:async()=>({stdout:JSON.stringify([{device:'USB 耳机',appVolume:50,deviceVolume:80,active:true,peak:0.1}])}),
    windowsCall:async action=>action==='read'?{appId:'cloudmusic.exe',title:'又三郎',artist:'ヨルシカ',positionMs:pos+=120,durationMs:227731,state:'playing'}:{accepted:true}});
  await desktop[0].addTrack({title:'又三郎',artist:'ヨルシカ',durationMs:227731,url:'https://music.163.com/song?id=1850977722'});
  const {service,page,origin}=await setup(t,desktop);
  await page.goto(origin+'/console#music');
  await page.locator('#test-provider').selectOption('qqmusic');
  await page.locator('#test-output').click({timeout:1800});
  await page.locator('#test-output-result').filter({hasText:/QQ 音乐.*USB 耳机/}).waitFor({timeout:2500});
  await page.goto(origin+'/console');
  service.engine.accept({id:'one',text:'点歌 又三郎',roomId:'100',username:'点歌人'});
  await page.locator('#playing-title').filter({hasText:'又三郎'}).waitFor({timeout:5000});
  assert.equal(await page.locator('#desktop-target').isVisible(),false);
  await page.locator('#progress').waitFor({timeout:4000});
  assert.match(await page.locator('#progress-time').innerText(),/3:47/);
  await page.locator('#check-output').click({timeout:2500});
  await page.locator('#output-result').filter({hasText:'USB 耳机'}).waitFor({timeout:3000});
  const data=await (await fetch(origin+'/api/v1/display')).text();
  assert.ok(!data.includes('耳机'));
  assert.equal((await fetch(origin+'/api/v1/music/netease/output',{method:'POST'})).status,403);
});

test('内置网页播放器接收在线音频，单击启用后连续播歌，无外部页面或逐曲确认', {timeout:34000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-online-'));
  const {readFile}=await import('node:fs/promises');
  const wav=await readFile(new URL('../../media/星轨 - SongBox.wav',import.meta.url));
  const ids=[];
  const app=await createSongBox({dataDir:dir,intervalMs:50,env:{BILISONGBOX_NETEASE_HANDOFF:'1'},fetchImpl:async url=>{
    const id=new URL(url).searchParams.get('id');
    ids.push(id);
    return new Response(wav,{headers:{'content-type':'audio/wav','content-length':String(wav.length)}});
  }});
  const origin='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined,args:['--autoplay-policy=user-gesture-required']});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/console');
  await page.locator('#service-status.online').waitFor();
  assert.equal(await page.locator('#enable-audio').innerText(),'启用播放');
  await page.locator('#tab-music').click();
  assert.equal(await page.locator('#netease-dispatch').isVisible(),false);
  assert.equal(await page.locator('#test-output').isVisible(),false);
  await page.locator('#nav-console').click();
  for (const id of ['101','102']) {
    await app.engine.providers.get('netease').addTrack({title:'一'+id,artist:'甲',url:'https://music.163.com/song?id='+id});
    app.engine.accept({id,roomId:'1',username:'观众',text:'点歌 一'+id});
  }
  await page.locator('.queue-item').last().waitFor();
  assert.deepEqual(ids,[]);
  await page.locator('#enable-audio').click();
  await page.waitForFunction(()=>document.querySelector('audio').currentTime>0.4);
  assert.equal(await page.locator('#desktop-target').isVisible(),false);
  await page.locator('#toggle-track').click({timeout:3000});
  await page.waitForFunction(()=>document.querySelector('audio').paused);
  await page.waitForTimeout(900);
  assert.equal(app.engine.paused,false);
  await page.locator('#toggle-track').click();
  await page.waitForFunction(()=>document.querySelector('#recent-count').textContent==='2',null,{timeout:21000});
  const state=await (await page.request.get(origin+'/api/v1/state')).json();
  assert.deepEqual(state.recent.map(r=>[r.title,r.status]),[['一102','done'],['一101','done']]);
  assert.ok(state.recent.every(r=>r.positionMs>=4000));
  assert.ok(ids.every(id=>['101.mp3','102.mp3'].includes(id)));
  assert.deepEqual([...new Set(ids)],['101.mp3','102.mp3']);
  assert.equal(page.context().pages().length,1);
  assert.deepEqual(errors,[]);
});
