'use strict';

const {app, dialog, BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const runtime = require('./runtime.cjs');

const smoke = process.argv.includes('--smoke-test');
const smokeHome = smoke ? fs.mkdtempSync(path.join(os.tmpdir(), 'BiliSongBox-smoke-')) : null;
const root = app.isPackaged ? path.join(process.resourcesPath, 'songbox') : path.resolve(__dirname, '..');
let service, desktop, quitting = false, report, timer;

async function quit() {
  if (quitting) return;
  quitting = true;
  clearTimeout(timer);
  desktop?.tray.destroy();
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  await service?.close();
  if (smoke) {
    const result = JSON.stringify(report || {ok:false, error:'桌面检查提前退出'});
    console.log('BILISONGBOX_SMOKE ' + result);
    const target = process.env.BILISONGBOX_SMOKE_REPORT;
    if (target) {
      try { fs.writeFileSync(target, result + '\n', {mode:0o600}); }
      catch { return app.exit(1); }
    }
    return app.exit(report?.ok ? 0 : 1);
  }
  app.exit(0);
}

function failed(error) {
  if (quitting) return;
  if (smoke) report = {ok:false, error:error.message};
  else dialog.showErrorBox('BiliSongBox', error.message);
  void quit();
}

async function start(config) {
  const binary = app.isPackaged
    ? path.join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node')
    : process.env.BILISONGBOX_NODE || 'node';
  service = runtime.launch(config, binary,
    () => failed(new Error('本机点歌服务已停止，请重新启动 BiliSongBox。')),
    id => desktop?.sites.qqSong(id));
  const origin = await service.ready;
  if (quitting) return;
  const checks = smoke ? require('./smoke.cjs') : null;
  desktop = await require('./windows.cjs').openDesktop({config, origin, checks, failed});
  if (checks) {
    report = await checks.verify(desktop);
    await quit();
  }
}

function boot() {
  app.setName('BiliSongBox');
  if (smoke) {
    app.commandLine.appendSwitch('use-mock-keychain');
    app.commandLine.appendSwitch('disable-background-networking');
    app.commandLine.appendSwitch('disable-component-update');
    timer = setTimeout(() => failed(new Error('桌面检查超时')), 60000);
    process.on('exit', () => {
      try { fs.rmSync(smokeHome, {recursive:true, force:true}); } catch { /* Windows may still be releasing Chromium files. */ }
    });
  }
  const config = runtime.configure({root, appData:app.getPath('appData'), env:process.env, smokeHome});
  const profile = path.join(config.home, 'Chromium');
  fs.mkdirSync(profile, {recursive:true, mode:0o700});
  app.setPath('userData', config.home);
  app.setPath('sessionData', profile);
  if (!app.requestSingleInstanceLock()) return app.quit();
  const show = () => desktop?.showMain();
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('before-quit', event => {
    event.preventDefault();
    void quit();
  });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, quit);
  app.whenReady().then(() => start(config)).catch(failed);
}

try { boot(); } catch (error) { app.whenReady().then(() => failed(error)); }
