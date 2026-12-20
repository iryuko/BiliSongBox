'use strict';

const {app, BrowserWindow, Menu, Tray, nativeImage, powerSaveBlocker, session, shell} = require('electron');
const path = require('node:path');
const {consoleURL, officialLink} = require('./bridge.cjs');
const {connectSites} = require('./sites.cjs');

function show(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function secureWindow(win, allowed, open = () => {}) {
  const wc = win.webContents;
  wc.on('will-navigate', event => { if (!allowed(event.url)) event.preventDefault(); });
  wc.on('will-redirect', event => { if (event.isMainFrame && !allowed(event.url)) event.preventDefault(); });
  wc.setWindowOpenHandler(({url}) => {
    open(url);
    return {action:'deny'};
  });
}

function preferences(partition) {
  return {session:partition, nodeIntegration:false, contextIsolation:true, sandbox:true,
    webviewTag:false, webSecurity:true, backgroundThrottling:false};
}

function holdWhilePlaying(wc) {
  let blocker;
  wc.on('media-started-playing', () => {
    blocker ??= powerSaveBlocker.start('prevent-app-suspension');
  });
  const release = () => {
    if (blocker !== undefined) powerSaveBlocker.stop(blocker);
    blocker = undefined;
  };
  wc.on('media-paused', release);
  wc.once('destroyed', release);
}

async function openDesktop({config, origin, checks, failed}) {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  if (icon.isEmpty()) throw new Error('缺少 BiliSongBox 应用图标，请重新解压。');
  const local = session.fromPartition('persist:songbox-console');
  const allowWrite = (wc, permission) => permission === 'clipboard-sanitized-write' &&
    !!wc && consoleURL(wc.getURL(), origin);
  local.setPermissionCheckHandler(allowWrite);
  local.setPermissionRequestHandler((wc, permission, callback) => callback(allowWrite(wc, permission)));
  local.webRequest.onBeforeRequest(({url}, callback) => {
    const target = new URL(url);
    callback({cancel:target.origin !== origin && target.origin !== origin.replace('http:', 'ws:') &&
      !['data:', 'blob:', 'about:'].includes(target.protocol)});
  });

  const main = new BrowserWindow({
    width:1280, height:860, minWidth:860, minHeight:620, show:false, title:'BiliSongBox',
    backgroundColor:'#f8f7f3', icon, autoHideMenuBar:true,
    webPreferences:{...preferences(local), preload:path.join(__dirname, 'console-preload.cjs')},
  });
  const wc = main.webContents;
  holdWhilePlaying(wc);
  wc.once('render-process-gone', () => failed(new Error('点歌窗口意外关闭，请重新启动 BiliSongBox。')));
  const showMain = () => show(main);
  // Hiding preserves the audio element, the playback lease and the live input.
  main.on('close', event => { event.preventDefault(); main.hide(); });
  main.on('minimize', () => main.hide());
  if (checks) {
    wc.setAudioMuted(true);
    main.setOpacity(0);
    main.showInactive();
  }
  const actions = [
    {label:'显示点歌台', click:showMain},
    {label:'打开本地曲库', click:() => { void shell.openPath(config.env.BILISONGBOX_MUSIC_DIR); }},
    {type:'separator'},
    {label:'退出 BiliSongBox', accelerator:'CmdOrCtrl+Q', click:() => app.quit()},
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'BiliSongBox', submenu:actions},
    {label:'编辑', submenu:[{role:'undo'}, {role:'redo'}, {type:'separator'}, {role:'cut'},
      {role:'copy'}, {role:'paste'}, {role:'selectAll'}]},
    {label:'窗口', submenu:[{role:'minimize'}, {role:'close'}]},
  ]));
  const side = process.platform === 'darwin' ? 18 : 24;
  const tray = new Tray(icon.resize({width:side, height:side}));
  tray.setToolTip('BiliSongBox · 点歌台');
  tray.setContextMenu(Menu.buildFromTemplate(actions));
  if (process.platform !== 'darwin') tray.on('click', showMain);

  let overlay;
  const preview = origin + '/overlay';
  secureWindow(main, url => consoleURL(url, origin), url => {
    if (url === preview || url.startsWith(preview + '#') || url.startsWith(preview + '?')) {
      if (!overlay || overlay.isDestroyed()) {
        overlay = new BrowserWindow({width:840, height:560, icon, autoHideMenuBar:true,
          title:'观众点歌单', webPreferences:preferences(local)});
        secureWindow(overlay, target => target === preview);
      }
      show(overlay);
      void overlay.loadURL(url).catch(() => {});
    } else if (!checks && officialLink(url)) {
      void shell.openExternal(url).catch(() => {});
    }
  });
  const sites = connectSites({config, origin, checks, wc, icon, preferences, secureWindow, show});
  await main.loadURL(origin + '/console');
  if (!checks) showMain();
  return {main, sites, tray, origin, showMain};
}

module.exports = {openDesktop};
