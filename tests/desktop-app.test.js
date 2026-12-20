import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import runtime from '../desktop/runtime.cjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function temporaryHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'songbox-desktop-test-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  return home;
}

test('桌面端默认使用固定目录和 17321，旧版迁移文件及显式配置可保留已有配对端口', t => {
  const home = temporaryHome(t);
  const defaults = runtime.configure({root, appData:home, env:{}});
  assert.equal(defaults.home, path.join(home, 'BiliSongBox'));
  assert.equal(defaults.port, 17321);
  assert.equal(defaults.env.BILISONGBOX_DATA_DIR, path.join(defaults.home, 'data'));
  assert.equal(defaults.env.BILISONGBOX_MUSIC_DIR, path.join(defaults.home, 'media'));
  const env = {BILISONGBOX_DESKTOP_HOME:home};
  writeFileSync(path.join(home, 'port.txt'), '17322\n');
  assert.equal(runtime.configure({root, env}).port, 17322);
  const configured = runtime.configure({root, env:{...env, BILISONGBOX_PORT:'17323'}});
  assert.equal(configured.env.BILISONGBOX_PORT, '17323');
  assert.throws(() => runtime.configure({root, env:{...env, BILISONGBOX_PORT:'70000'}}), /端口/);
  assert.throws(() => runtime.configure({root, env:{BILISONGBOX_DESKTOP_HOME:'relative'}}), /绝对路径/);
});

test('冒烟环境不沿用启动机的数据目录、服务端口、直播间或音乐账号配置', t => {
  const smokeHome = temporaryHome(t);
  const env = {
    BILISONGBOX_DESKTOP_HOME:'/do-not-use', BILISONGBOX_PORT:'17322',
    BILISONGBOX_DATA_DIR:'/real-data', BILISONGBOX_MUSIC_DIR:'/real-media',
    BILI_ACCESS_KEY_SECRET:'private', BILI_ROOM_ID:'345', BILISONGBOX_NETEASE_WEB:'0',
    BILISONGBOX_NCM_CLI:'live', NODE_OPTIONS:'--inspect', PATH:process.env.PATH,
  };
  const config = runtime.configure({root, env, smokeHome});
  assert.equal(config.home, smokeHome);
  assert.equal(config.port, 0);
  assert.equal(config.env.BILISONGBOX_PORT, '0');
  assert.equal(config.env.BILISONGBOX_DATA_DIR, path.join(smokeHome, 'data'));
  assert.equal(config.env.BILISONGBOX_MUSIC_DIR, path.join(smokeHome, 'media'));
  assert.equal(config.env.BILISONGBOX_DESKTOP_SMOKE, '1');
  for (const key of ['BILI_ACCESS_KEY_SECRET','BILI_ROOM_ID','BILISONGBOX_NCM_CLI','BILISONGBOX_NETEASE_WEB','NODE_OPTIONS'])
    assert.equal(config.env[key], undefined);
});

test('本机服务只认本次启动的子进程，端口忙时拒绝接管，退出后释放端口和数据库', {timeout:25000}, async t => {
  const config = runtime.configure({root, env:process.env, smokeHome:temporaryHome(t)});
  const service = runtime.launch(config, process.execPath);
  t.after(() => service.close());
  const origin = await service.ready;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d+$/);
  const health = await (await fetch(origin + '/api/v1/health')).json();
  assert.equal(health.application, 'BiliSongBox');
  assert.equal(health.alive, true);
  const second = runtime.configure({root, env:process.env, smokeHome:temporaryHome(t)});
  second.env.BILISONGBOX_PORT = new URL(origin).port;
  const duplicate = runtime.launch(second, process.execPath);
  t.after(() => duplicate.close());
  await assert.rejects(duplicate.ready, /端口/);
  await service.close();
  await assert.rejects(fetch(origin + '/api/v1/health'));
  const restarted = runtime.launch(config, process.execPath);
  t.after(() => restarted.close());
  assert.ok(await restarted.ready);
  await restarted.close();
});

test('内置 Node.js 文件缺失时报告启动错误并可正常退出', {timeout:3000}, async t => {
  const config = runtime.configure({root, env:process.env, smokeHome:temporaryHome(t)});
  const service = runtime.launch(config, path.join(config.home, 'missing-node'));
  await assert.rejects(service.ready, /内置 Node/);
  await service.close();
});
