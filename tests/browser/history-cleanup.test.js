import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

test('最近记录可查看清理进度，满一百首后归零，观众展示页无此数据',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-history-'));
  const app=await createSongBox({dataDir:dir,env:{}});
  let browser;
  t.after(async()=>{await browser?.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const complete=i=>{
    const {seq}=app.engine.accept({id:String(i),roomId:'1',text:'点歌 歌曲'+i});
    app.engine.setRow(seq,{status:'done',track:{id:String(i),title:'歌曲'+i,artist:'测试'}});
  };
  for(let i=1;i<=99;i++)complete(i);
  const origin='http://127.0.0.1:'+await app.listen(0);
  browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  const page=await browser.newPage({viewport:{width:375,height:820}});
  page.setDefaultTimeout(4000);
  await page.goto(origin+'/console');
  await page.waitForSelector('#service-status.online');
  const progress=page.locator('#history-cleanup');
  assert.ok(!await progress.isVisible());
  await page.click('#tab-recent');
  await progress.filter({hasText:/99\s*\/\s*100/}).waitFor();
  assert.match(await progress.innerText(),/保留最近 30 条/);
  complete(100);
  await progress.filter({hasText:/\b0\s*\/\s*100/}).waitFor();
  assert.equal(await page.locator('#queue-content article').count(),30);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.click('#tab-queue');
  assert.ok(!await progress.isVisible());
  const display=await page.request.get(origin+'/api/v1/display');
  assert.equal(display.status(),200);
  assert.ok(!('historyCleanup' in await display.json()));
});
