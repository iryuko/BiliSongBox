import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

async function setup(t) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'bsb-opacity-'));
  const service=await createSongBox({dataDir,env:{},preferWeb:true});
  const origin='http://127.0.0.1:'+await service.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await service.close();await rm(dataDir,{recursive:true,force:true});});
  async function open(url,legacy=false) {
    const page=await browser.newPage({viewport:{width:390,height:840}});
    page.setDefaultTimeout(5000);
    if (legacy) await page.addInitScript(()=>{AbortSignal.timeout=undefined;});
    await page.goto(origin+url);
    if (url.startsWith('/console')) await page.waitForSelector('#service-status.online');
    else await page.waitForFunction(()=>document.querySelector('#overlay-title').textContent==='等待点歌');
    return page;
  }
  return {host:await open('/console#bilibili'),open,origin};
}

const waitForAlpha=(page,percent)=>page.waitForFunction(n=>
  Number(getComputedStyle(document.querySelector('.overlay-card'),'::before').opacity)===n/100,percent);

// Check the composited browser source, including whether the page itself is transparent.
async function pixelAlpha(page,clip={x:25,y:40,width:1,height:1}) {
  const shot=await page.screenshot({omitBackground:true,clip});
  return page.evaluate(async bytes=>{
    const img=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:'image/png'}));
    const ctx=document.createElement('canvas').getContext('2d');
    ctx.canvas.width=img.width;
    ctx.canvas.height=img.height;
    ctx.drawImage(img,0,0);
    const {data}=ctx.getImageData(0,0,img.width,img.height);
    let peak=0;
    for(let i=3;i<data.length;i+=4) peak=Math.max(peak,data[i]);
    return peak;
  },Array.from(shot));
}

test('滑块松开后同步至不同浏览器的旧素材，带旧参数的地址也生效，刷新及新点歌台沿用',async t=>{
  const {host,open}=await setup(t);
  const [bare,old]=await Promise.all([open('/overlay'),open('/overlay?opacity=82&width=310&rows=3&speed=2&rotate=0')]);
  await waitForAlpha(old,82);
  await host.fill('#overlay-opacity','24');
  await Promise.all([waitForAlpha(bare,24),waitForAlpha(old,24)]);
  const alpha=await pixelAlpha(old);
  assert.ok(alpha>=59 && alpha<=63,String(alpha));
  assert.ok((await old.locator('.overlay-card').boundingBox()).width<=310);
  assert.equal(await old.getAttribute('#overlay-cover','data-rotate'),'false');
  await old.reload();
  await waitForAlpha(old,24);
  const fresh=await open('/console#bilibili');
  assert.equal(await fresh.inputValue('#overlay-opacity'),'24');
  await fresh.fill('#overlay-opacity','0');
  await waitForAlpha(old,0);
  assert.equal(await pixelAlpha(old),0);
  await fresh.fill('#overlay-opacity','100');
  await waitForAlpha(old,100);
  assert.ok(await pixelAlpha(old)>=250);
});

test('旧版仅存在本浏览器的设置可以手动保存，向导和连接设置共用预览',async t=>{
  const {host,open}=await setup(t);
  const scene=await open('/overlay');
  await host.evaluate(()=>localStorage.setItem('overlay','?width=380&rows=5&speed=6&opacity=43'));
  await host.reload();
  await host.waitForSelector('#service-status.online');
  assert.equal(await host.inputValue('#overlay-opacity'),'43');
  await host.getByRole('button',{name:'保存不透明度'}).click();
  await host.locator('#opacity-status').filter({hasText:/已保存.*43%/}).waitFor();
  await waitForAlpha(scene,43);
  await host.goto(new URL('/console#connect',host.url()).href);
  await host.locator('summary').filter({hasText:'在直播画面显示滚动歌单'}).click();
  await host.locator('#overlay-opacity').evaluate(input=>{
    input.value='17';input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  assert.deepEqual(await host.locator('#opacity-sample').evaluate(n=>
    [getComputedStyle(n).opacity,getComputedStyle(n,'::before').opacity]),['1','0.17']);
  assert.ok(await host.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await host.getByRole('button',{name:'保存不透明度'}).click();
  await waitForAlpha(scene,17);
});

test('保存失败明确提示，刷新状态不覆盖未保存的值，重试可更新旧内核展示页',async t=>{
  const {host,open}=await setup(t);
  await host.fill('#overlay-opacity','70');
  await host.locator('#opacity-status').filter({hasText:/已保存.*70%/}).waitFor();
  const scene=await open('/overlay?opacity=50',true);
  await waitForAlpha(scene,70);
  await host.route('**/api/v1/overlay/opacity',r=>r.fulfill({status:503,json:{error:'临时不可用'}}),{times:1});
  await host.fill('#overlay-opacity','21');
  await host.locator('#opacity-status').filter({hasText:/未保存/}).waitFor();
  await host.waitForResponse(r=>r.url().endsWith('/api/v1/state'));
  assert.equal(await host.inputValue('#overlay-opacity'),'21');
  await waitForAlpha(scene,70);
  await host.click('#save-opacity');
  await waitForAlpha(scene,21);
});

test('真实鼠标把滑块拖开再拖回 100% 也能保存并恢复旧素材',async t=>{
  const {host,open}=await setup(t);
  const scene=await open('/overlay?opacity=53');
  await waitForAlpha(scene,53);
  const slider=host.locator('#overlay-opacity');
  await slider.scrollIntoViewIfNeeded();
  const {x,y,width,height}=await slider.boundingBox();
  await host.mouse.move(x+width-7,y+height/2);
  await host.mouse.down();
  await host.mouse.move(x+width*.18,y+height/2,{steps:3});
  assert.ok(Number(await slider.inputValue())<30);
  await host.mouse.move(x+width-3,y+height/2,{steps:3});
  await host.mouse.up();
  assert.equal(await slider.inputValue(),'100');
  await host.locator('#opacity-status').filter({hasText:/已保存.*100%/}).waitFor();
  await waitForAlpha(scene,100);
});

test('上次保存较慢时，连续调整以最后一次为准，0% 刷新首帧也只有背景透明',async t=>{
  const {host,open,origin}=await setup(t);
  const scene=await open('/overlay?opacity=73');
  const slow=Promise.withResolvers();
  const started=Promise.withResolvers();
  await host.route('**/api/v1/overlay/opacity',async route=>{
    started.resolve();
    await slow.promise;
    await route.continue();
  },{times:1});
  await host.fill('#overlay-opacity','92');
  await started.promise;
  try {
    await host.fill('#overlay-opacity','50');
    await host.fill('#overlay-opacity','0');
  } finally {slow.resolve();}
  await host.locator('#opacity-status').filter({hasText:/已保存 0%/}).waitFor();
  await waitForAlpha(scene,0);
  await scene.route('**/assets/overlay.js*',route=>route.abort());
  await scene.goto(origin+'/overlay?opacity=80');
  assert.equal(await pixelAlpha(scene),0);
  assert.equal(await pixelAlpha(scene,await scene.locator('#overlay-title').boundingBox()),255);
});

test('背景调至 0% 时，专辑封面、小人和滚动歌名依然不透明',async t=>{
  const {open,origin}=await setup(t);
  const scene=await open('/overlay?opacity=0');
  await scene.emulateMedia({reducedMotion:'reduce'});
  await scene.route('**/api/v1/display',route=>route.fulfill({json:{
    playing:{seq:1,status:'playing',title:'白昼',coverUrl:'/api/v1/artwork/test'},
    queue:[{seq:2,title:'星轨',requestedBy:'观众'}]
  }}));
  await scene.route('**/api/v1/artwork/test',route=>route.fulfill({path:'web/icon.png'}));
  await scene.reload();
  await scene.locator('#overlay-cover img').waitFor();
  assert.equal(await pixelAlpha(scene),0);
  for(const selector of ['#overlay-cover img','.companion','#upcoming-tracks strong']) {
    const box=await scene.locator(selector).boundingBox();
    // Sample the outer halves separately so overlapping artwork cannot mask a missing image.
    if(selector==='.companion') box.x+=box.width/2;
    box.width/=2;
    assert.ok(await pixelAlpha(scene,box)>0,selector);
  }
  // The WebP itself has translucent pixels. Compare every foreground pixel against
  // the full-strength rendering with just the backdrop removed.
  const transparent=await scene.screenshot({omitBackground:true});
  await scene.goto(origin+'/overlay?opacity=100');
  await scene.locator('#overlay-cover img').waitFor();
  const foreground=await scene.screenshot({omitBackground:true,style:'.overlay-card::before { display:none }'});
  assert.ok(transparent.equals(foreground),'改变背景不应改变前景像素');
});

test('未保存时，旧地址中的整数值 0.0 在首帧和轮询后都不闪底色',async t=>{
  const {open}=await setup(t);
  const scene=await open('/overlay?opacity=0.0');
  assert.equal(await pixelAlpha(scene),0);
  await scene.route('**/assets/overlay.js*',route=>route.abort());
  await scene.reload();
  assert.equal(await pixelAlpha(scene),0);
});
