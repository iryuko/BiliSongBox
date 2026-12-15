// Exercise the running native launcher after the test song survives a restart.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
const origin=process.argv[2];
const browser=await chromium.launch({channel:process.env.BILISONGBOX_TEST_BROWSER,
  args:['--mute-audio','--autoplay-policy=no-user-gesture-required']});
try {
  const panel=await browser.newPage();
  const source=await browser.newPage();
  panel.setDefaultTimeout(12000);
  await panel.goto(origin+'/console');
  await panel.locator('#service-status.online').waitFor();
  await panel.locator('#broadcast-panel summary').click();
  await panel.waitForFunction(()=>document.querySelector('#broadcast-url').value.includes('/audio#'));
  await source.goto(await panel.locator('#broadcast-url').inputValue());
  // A streaming app can load the browser source before the operator opens the panel.
  await panel.locator('#broadcast-enable').check();
  await panel.locator('#broadcast-state').filter({hasText:'有信号'}).waitFor();
  assert.equal(await panel.locator('#monitor-volume').inputValue(),'0');
  await panel.locator('#playing-title').filter({hasText:'星轨'}).waitFor();
  await panel.waitForFunction(()=>document.querySelector('audio').currentTime>0.25);
  await panel.locator('#recent-count').filter({hasText:'1'}).waitFor();
  const state=await (await panel.request.get(origin+'/api/v1/state')).json();
  assert.equal(state.recent[0].status,'done');
  assert.equal(state.queue.length,0);
  console.log('ZIP browser check passed: playback progressed, broadcast signal received, queue completed.');
} finally { await browser.close(); }
