import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';

test('无歌手的歌曲查找完成后，观众歌单与滚动首行副本同步显示已就绪',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'bsb-overlay-status-'));
  await copyFile(new URL('../../media/星轨 - SongBox.wav',import.meta.url),path.join(dir,'无署名曲.wav'));
  const service=await createSongBox({dataDir:dir,musicDir:dir,profile:'test',env:{},intervalMs:50});
  const release=Promise.withResolvers();
  const origin='http://127.0.0.1:'+await service.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined});
  t.after(async()=>{
    release.resolve();
    await browser.close();
    await service.close();
    await rm(dir,{recursive:true,force:true});
  });
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const q=service.engine;
  q.pause();
  // Hold only the lookup to let the viewer see the pending request first.
  const local=q.providers.get('local');
  const search=local.search.bind(local);
  local.search=async (query,options)=>{
    if (query==='无署名曲') await release.promise;
    return search(query,options);
  };
  const {seq}=q.accept({id:'first',roomId:'1',text:'点歌 本地 无署名曲'});
  q.accept({id:'second',roomId:'1',text:'点歌 本地 雨后 SongBox'});
  await page.goto(origin+'/overlay?rows=1');
  const status=page.locator('#upcoming-tracks li:first-child .info span');
  await status.filter({hasText:'查歌中'}).waitFor();
  const artist=page.locator('#upcoming-tracks li:last-child .info span');
  await artist.filter({hasText:'SongBox'}).waitFor();
  release.resolve();
  await page.waitForResponse(async r=>r.url()===origin+'/api/v1/display' &&
    (await r.json()).queue[0]?.status==='ready');
  assert.equal(q.row(seq).artist,'');
  await status.filter({hasText:'已就绪'}).waitFor();
  assert.equal(await page.textContent('#seam .info span'),'已就绪');
  assert.equal(await artist.textContent(),'SongBox');
});
