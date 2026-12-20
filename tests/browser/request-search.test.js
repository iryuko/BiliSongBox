import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

test('主播在点歌台核对歌手错字，确认前不取流，选曲后沿用原排号和观众名',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-confirm-'));
  const songs=[
    {id:11,name:'Hello',artists:[{id:101,name:'Adele'}],originCoverType:1},
    {id:12,name:'Hello Adele',artists:[{id:102,name:'Other Band'}],originCoverType:1},
  ];
  const unexpected=[];
  const app=await createSongBox({dataDir:dir,env:{},preferWeb:true,intervalMs:30,fetchImpl:async url=>{
    if (url.pathname==='/api/search/get/web')
      return Response.json({code:200,result:url.searchParams.get('type')==='1'?{songs}:{artists:[]}});
    if (url.pathname==='/api/song/detail') return Response.json({code:200,songs});
    unexpected.push(url.pathname);
    throw Error('意外的取流或外部请求');
  }});
  const root='http://127.0.0.1:'+await app.listen(0);
  app.engine.pause();
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage({viewport:{width:375,height:820}});
  page.on('pageerror',error=>unexpected.push(error.message));
  page.setDefaultTimeout(5000);
  await page.goto(root+'/console');
  await page.waitForSelector('#service-status.online');
  const {seq}=app.engine.accept({id:'1',roomId:'1',username:'观众甲',text:'点歌 Hello Adlee'});
  const row=page.locator('.queue-item[data-seq="'+seq+'"]');
  const choice=row.locator('.candidate-list button').filter({hasText:/Hello.*Adele/});
  await choice.waitFor();
  assert.equal(app.engine.row(seq).status,'choice');
  assert.match(await row.innerText(),/Hello Adlee/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await choice.click();
  await row.locator('.row-title').filter({hasText:/^Hello$/}).waitFor();
  assert.equal(app.engine.row(seq).track.id,'11');
  assert.match(await row.innerText(),/观众甲/);
  await page.fill('#query','《Hello Adele》');
  await page.click('#add-song');
  await page.locator('.row-title').filter({hasText:/^Hello Adele$/}).waitFor();
  assert.deepEqual(app.engine.rows().map(r=>r.track.id),['11','12']);
  assert.deepEqual(unexpected,[]);
});
