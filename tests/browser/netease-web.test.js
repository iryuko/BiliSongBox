import test from 'node:test';
import assert from 'node:assert/strict';
import {cp,readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

test('网页版默认访客，点击同意后只从已连接的浏览器请求指定单曲，撤销后恢复访客', {timeout:30000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-web-extension-'));
  const ext=path.join(dir,'extension');
  const song={id:501,name:'vice',artists:[{name:'Proof Nation'}],duration:88846};
  let guest=0,probes=0;
  const service=await createSongBox({env:{},dataDir:dir,fetchImpl:async raw=>{
    const url=new URL(raw);
    if (url.origin==='https://m7.music.126.net') {
      probes++;
      return new Response('probe',{status:206,headers:{'content-type':'audio/mpeg'}});
    }
    if (url.pathname==='/api/search/get/web') return Response.json({code:200,result:{songs:[song]}});
    if (url.pathname==='/api/song/detail') return Response.json({code:200,songs:[song]});
    if (url.pathname==='/api/song/enhance/player/url') {
      guest++;
      return Response.json({code:200,data:[{id:501,code:-110,url:null,fee:1}]});
    }
    throw Error('unexpected fetch');
  }});
  let browser;
  t.after(async()=>{await browser?.close();await service.close();await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+await service.listen(0);
  await cp(new URL('../../browser-extension',import.meta.url),ext,{recursive:true});
  const file=path.join(ext,'manifest.json');
  const manifest=JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(manifest.optional_host_permissions,['https://music.163.com/*']);
  assert.ok(!manifest.permissions.includes('cookies'));
  // Give this temporary test profile the site permission up front. The console
  // still needs a real user click to connect, even with permission granted.
  manifest.host_permissions.push(...manifest.optional_host_permissions);
  delete manifest.optional_host_permissions;
  await writeFile(file,JSON.stringify(manifest));
  browser=await chromium.launchPersistentContext(path.join(dir,'browser'),{channel:'chromium',headless:true,
    args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  const worker=browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await worker.evaluate(()=>{
    self.lookups=[];
    const fetchReal=fetch;
    self.fetch=async(url,init)=>{
      const req=new Request(url,init);
      if(new URL(req.url).origin!=='https://music.163.com') return fetchReal(url,init);
      if (new URL(req.url).pathname==='/api/nuser/account/get') {
        if (req.credentials!=='include' || req.redirect!=='error') throw Error('wrong session');
        return Response.json({code:200,account:self.testLogin?{id:24}:null,profile:self.testLogin?{nickname:'private-profile'}:null});
      }
      self.lookups.push({url:req.url,credentials:req.credentials,redirect:req.redirect,method:req.method});
      return Response.json({code:200,data:[{id:501,code:200,time:88846,fee:1,url:'https://m7.music.126.net/song?ephemeral=private'}]});
    };
  });
  const page=await browser.newPage();
  page.setDefaultTimeout(5500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/console#music');
  await page.locator('#service-status.online').waitFor();
  await page.locator('#netease-mode-web').click();
  await page.locator('#netease-web').waitFor();
  assert.equal(await page.locator('#netease-login').isVisible(),false);
  const testSong=async pattern=>{
    await page.locator('#test-query').fill('vice');
    await page.locator('#test-song').click();
    await page.locator('#music-test-result').filter({hasText:pattern}).waitFor();
  };
  await testSong(/访客.*-110/);
  assert.equal(guest,1);
  assert.equal(await worker.evaluate(()=>self.lookups.length),0);
  await page.locator('#netease-web-link').click();
  await page.locator('#netease-web-status').filter({hasText:'扩展已连接'}).waitFor();
  await page.reload();
  await page.locator('#netease-web-status').filter({hasText:'扩展已连接'}).waitFor();
  await page.locator('#netease-check-login').click();
  await page.locator('#netease-account-state').filter({hasText:'未检测到登录'}).waitFor();
  await worker.evaluate(()=>{self.testLogin=true;});
  await page.locator('#netease-check-login').click();
  await page.locator('#netease-account-state').filter({hasText:'网页已登录'}).waitFor();
  assert.ok(!(await page.content()).includes('private-profile'));
  assert.ok(!JSON.stringify(await worker.evaluate(()=>chrome.storage.local.get(null))).includes('private-profile'));
  await testSong(/Proof Nation.*浏览器.*音频可访问/);
  assert.equal(probes,1);
  assert.equal(guest,1);
  const requests=await worker.evaluate(()=>self.lookups);
  assert.deepEqual(requests,[{url:'https://music.163.com/api/song/enhance/player/url?ids=%5B501%5D&br=320000',
    credentials:'include',redirect:'error',method:'GET'}]);
  assert.ok(!(await page.content()).includes('ephemeral'));
  assert.ok(!(await (await page.request.get(origin+'/api/v1/state')).text()).includes('ephemeral'));
  await page.locator('#netease-web-unlink').click();
  await page.locator('#netease-web-status').filter({hasText:'访客'}).waitFor();
  await testSong(/访客.*-110/);
  assert.equal(guest,2);
  assert.equal(await page.locator('#netease-account-state').isVisible(),false);
  await page.locator('#netease-mode-cli').click();
  await page.locator('#netease-login').waitFor();
  assert.deepEqual(errors,[]);
});
