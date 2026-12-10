import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSongBox } from '../src/app.js';
import { SourceManager } from '../src/sources.js';

test('测试和正式控制台共用浏览器时，两端口的本机会话互不替换', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'songbox-ports-'));
  const live = await createSongBox({ dataDir: dir, profile: 'live', desktopProviders: [] });
  const demo = await createSongBox({ dataDir: dir, profile: 'test', desktopProviders: [] });
  t.after(async () => {
    await Promise.all([live.close(), demo.close()]);
    rmSync(dir, { recursive: true, force: true });
  });
  const origins = await Promise.all(
    [live, demo].map(async (app) => 'http://127.0.0.1:' + (await app.listen(0))),
  );
  // A browser's cookie jar is shared by host, even when the ports differ.
  const jar = new Map();
  for (const origin of origins) {
    const header = (await fetch(origin + '/console')).headers.get('set-cookie').split(';')[0];
    const eq = header.indexOf('=');
    jar.set(header.slice(0, eq), header.slice(eq + 1));
  }
  const cookie = [...jar].map(([key, v]) => key + '=' + v).join('; ');
  for (const origin of origins)
    assert.equal((await fetch(origin + '/api/v1/state', { headers: { cookie } })).status, 200);
});
test('官方来源停止和单路重连期间，日志继续接单和提交断点', async (t) => {
  const accepted=[], slots=new Map(), cursors=new Map();
  const engine={
    accept:(event,cursor)=>{accepted.push(event.id);if(cursor)cursors.set(cursor.key,cursor);},
    saveCheckpoint:c=>cursors.set(c.key,c),checkpoint:k=>cursors.get(k),
  };
  const manager=new SourceManager({engine,env:{BILI_APP_ID:'1',BILI_IDENTITY_CODE:'fixture',BILI_ACCESS_KEY_ID:'fixture',BILI_ACCESS_KEY_SECRET:'fixture'},
    makeAdapter:async(mode,opts)=>{slots.set(mode,opts);return {start:async()=>opts.onStatus({status:'connected'}),stop:async()=>{}};}});
  t.after(()=>manager.close());
  const settings={roomId:'100',logPath:'/log/room'};
  await manager.configure(settings);
  const old=slots.get('openlive'), log=slots.get('logtail');
  old.onStatus({status:'stopped',detail:'房间已下播'});
  log.onEvent({id:'log',idKind:'local',roomId:'100',text:'点歌 A'},{key:'file',offset:89});
  assert.equal(cursors.get('file').offset,89);
  await manager.reconnect(settings,'openlive');
  assert.equal(slots.get('logtail'),log);
  old.onEvent({id:'expired-official',roomId:'100',text:'点歌 B'});
  slots.get('openlive').onEvent({id:'new-official',roomId:'100',text:'点歌 C'});
  assert.deepEqual(accepted,['log','new-official']);
});
