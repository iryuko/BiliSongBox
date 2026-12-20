import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {createSongBox} from '../../src/app.js';
import {qqReply} from '../qq-play-fixture.js';

const audio = name=>readFile(new URL('../../media/'+name+' - SongBox.wav',import.meta.url));

async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'songbox-library-choice-'));
  const song={id:914,name:'春天',artists:[{id:22,name:'小雨'}],originCoverType:1};
  const lookups=[];
  const app=await createSongBox({dataDir:dir,intervalMs:40,env:{},preferWeb:true,fetchImpl:async value=>{
    const url=new URL(value);
    if (url.hostname==='u.y.qq.com') {
      lookups.push(JSON.parse(url.searchParams.get('data')).play.param.songmid[0]);
      return Response.json(qqReply('abcdef12345678',3));
    }
    if (url.hostname==='aqqmusic.tc.qq.com') return new Response(await audio('雨后'),{headers:{'Content-Type':'audio/wav'}});
    if (url.pathname==='/api/search/get/web') return Response.json({code:200,result:{songs:[song]}});
    if (url.pathname==='/api/song/detail') return Response.json({code:200,songs:[song]});
    if (url.pathname==='/api/song/enhance/player/url')
      return Response.json({code:200,data:[{id:song.id,code:200,url:'https://m7.music.126.net/music.wav'}]});
    if (url.hostname==='m7.music.126.net') return new Response(await audio('星轨'),{headers:{'Content-Type':'audio/wav'}});
    throw Error('unexpected request');
  }});
  const root='http://127.0.0.1:'+await app.listen(0);
  const browser=await chromium.launch({channel:process.env.BILISONGBOX_CHROME_CHANNEL||undefined,args:['--mute-audio']});
  t.after(async()=>{await browser.close();await app.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage();
  page.setDefaultTimeout(5500);
  await page.goto(root+'/console');
  await page.waitForSelector('#service-status.online');
  await page.click('#library-heading');
  const addFile=async(...list)=>{
    const files=await Promise.all(list.map(async name=>({name:'春天 - 小雨.wav',mimeType:'audio/wav',buffer:await audio(name)})));
    await page.setInputFiles('#import-files',files);
    await page.locator('#import-result').filter({hasText:'已导入 '+list.length}).waitFor();
    return app.engine.providers.get('local').listTracks().filter(track=>track.imported);
  };
  return {app,page,addFile,lookups};
}

test('曲库选中导入的录音后加入队列，实际播放选中的文件，即使网上有同名同歌手版本',async t=>{
  const {page,app,addFile}=await fixture(t);
  const [copy]=await addFile('雨后');
  await page.click('[aria-label="填入春天"]');
  await page.click('#enable-audio');
  await page.click('#add-song');
  await page.waitForFunction(()=>document.getElementById('local-audio').currentTime>0.08);
  assert.equal(new URL(await page.locator('#local-audio').evaluate(el=>el.currentSrc)).pathname,'/media/'+copy.id);
  assert.equal(app.engine.rows()[0].provider,'local');
});

test('内容不同的同名副本都能点选和移除，修改输入后恢复平台检索',async t=>{
  const {page,app,addFile}=await fixture(t);
  const tracks=await addFile('雨后','星轨');
  assert.equal(tracks.length,2);
  const entries=page.locator('.imported-track');
  assert.equal(await entries.count(),2);
  assert.notEqual(await entries.first().innerText(),await entries.last().innerText());
  await entries.last().locator('.track').click();
  await page.click('#add-song');
  await page.waitForSelector('#queue-content article');
  assert.equal(app.engine.rows()[0].track.id,tracks[1].id);
  await entries.first().locator('.track').click();
  await page.fill('#query','春天 - 小雨');
  await page.click('#add-song');
  await page.locator('#queue-content article').nth(1).filter({hasText:'春天'}).waitFor();
  assert.equal(app.engine.rows()[1].track.id,'914');
  page.once('dialog',d=>d.accept());
  await entries.first().locator('button').last().click();
  await page.locator('#feedback').filter({hasText:'已移除'}).waitFor();
  assert.equal(app.engine.providers.get('local').mediaPath(tracks[0].id),null);
  assert.ok(app.engine.providers.get('local').mediaPath(tracks[1].id));
});

test('选择已登记的现场版后保留平台和单曲，不能改播同名录音室版',async t=>{
  const {app,page,lookups}=await fixture(t);
  await page.selectOption('#catalog-provider','qqmusic');
  await page.click('#toggle-register');
  await page.fill('#catalog-url','https://y.qq.com/n/ryqq_v2/songDetail/abcdef12345678');
  await page.fill('#catalog-title','春天');
  await page.fill('#catalog-artist','小雨');
  await page.fill('#catalog-version','Live');
  await page.click('#catalog-form button');
  await page.click('[aria-label="填入春天"]');
  await page.click('#add-song');
  await page.locator('#queue-content article').filter({hasText:'春天'}).waitFor();
  assert.equal(app.engine.rows()[0].track?.id,'abcdef12345678');
  assert.equal(app.engine.rows()[0].provider,'qqmusic');
  assert.equal(app.engine.rows()[0].track?.version,'Live');
  assert.deepEqual(lookups,[]);
  await page.click('#enable-audio');
  await page.waitForFunction(()=>{
    const player=document.getElementById('local-audio');
    return player.currentSrc.includes('/media/stream/') && player.currentTime>0.1;
  });
  assert.deepEqual(lookups,['abcdef12345678']);
  assert.equal(app.engine.providers.get('local').job.source,'QQ 音乐');
});

test('选中的本地副本已删除，提交时明确提示且不改成同名网歌',async t=>{
  const {page,app,addFile}=await fixture(t);
  await addFile('雨后');
  await page.click('[aria-label="填入春天"]');
  page.once('dialog',d=>d.accept());
  await page.click('[aria-label="移除春天的副本"]');
  await page.locator('[aria-label="填入春天"]').waitFor({state:'detached'});
  await page.click('#add-song');
  await page.locator('#feedback').filter({hasText:'请重新选择'}).waitFor();
  assert.equal(app.engine.rows().length,0);
  await page.fill('#query','春天');
  await page.click('#add-song');
  await page.locator('#queue-content article').filter({hasText:'小雨'}).waitFor();
  assert.equal(app.engine.rows()[0].track.id,'914');
});
