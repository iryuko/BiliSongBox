'use strict';

const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function configure({root, appData, env, smokeHome}) {
  const home = smokeHome || env.BILISONGBOX_DESKTOP_HOME || path.join(appData, 'BiliSongBox');
  if (!path.isAbsolute(home)) throw new Error('BILISONGBOX_DESKTOP_HOME 需要绝对路径');
  const saved = path.join(home, 'port.txt');
  const raw = smokeHome ? '0' : env.BILISONGBOX_PORT ||
    (fs.existsSync(saved) ? fs.readFileSync(saved, 'utf8').trim() : '17321');
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535)
    throw new Error('请检查端口号，配置文件位于 ' + saved);

  const child = {...env};
  for (const key of Object.keys(child)) {
    if (/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/i.test(key) ||
        (smokeHome && /^(BILI|NCM_|NETEASE_|QQ_)/i.test(key))) delete child[key];
  }
  const pathKey = Object.keys(child).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  child[pathKey] = path.join(root, 'runtime') + path.delimiter + (child[pathKey] || '');
  child.BILISONGBOX_DATA_DIR = child.BILISONGBOX_DATA_DIR || path.join(home, 'data');
  child.BILISONGBOX_MUSIC_DIR = child.BILISONGBOX_MUSIC_DIR || path.join(home, 'media');
  child.BILISONGBOX_PORT = String(Number(raw));
  if (smokeHome) child.BILISONGBOX_DESKTOP_SMOKE = '1';
  return {home, root, env:child, port:Number(raw)};
}

// Wait for this child to report its own bound port. An older service already
// listening on the requested port must never become the trusted console.
function launch({root, env, port}, binary, onStopped, qqSong) {
  fs.mkdirSync(env.BILISONGBOX_MUSIC_DIR, {recursive:true, mode:0o700});
  const child = spawn(binary, [path.join(root, 'src', 'server.js')], {
    cwd:root, env, stdio:['ignore','ignore','ignore','ipc'], windowsHide:true,
  });
  const {promise:ready, resolve, reject} = Promise.withResolvers();
  let running = false, closing = false;
  const timer = setTimeout(() => reject(new Error('启动本机点歌服务超时')), 45000);
  child.on('message', message => {
    if (message?.type === 'qq-song' && running && typeof message.requestId==='string') {
      const answer=entry=>{
        if (!closing && child.connected)
          child.send({type:'qq-audio',requestId:message.requestId,entry},()=>{});
      };
      void Promise.resolve().then(()=>qqSong?.(message.id)).then(answer,()=>answer(null));
      return;
    }
    if (message?.type === 'error') return reject(new Error(message.message));
    const bound = message?.port;
    if (message?.type !== 'ready' || !Number.isInteger(bound) || bound < 1 ||
        bound > 65535 || (port && bound !== port)) return;
    clearTimeout(timer);
    running = true;
    resolve('http://127.0.0.1:' + bound);
  });
  // No output streams are being drained. Wait for process exit, including
  // when the IPC pipe has already been disconnected by the parent.
  const stopped = new Promise(done => {
    child.once('error', () => {
      if (child.pid) return;
      clearTimeout(timer);
      reject(new Error('无法运行内置 Node.js，请确认程序完整解压。'));
      done();
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('本机点歌服务未能启动，请确认已完整解压并关闭旧版点歌机。'));
      done();
      if (running && !closing) onStopped?.();
    });
  });
  async function close() {
    closing = true;
    clearTimeout(timer);
    if (child.pid && child.connected) child.disconnect();
    const force = setTimeout(() => child.kill('SIGKILL'), 6000);
    await stopped;
    clearTimeout(force);
  }
  return {ready, close};
}

module.exports = {configure, launch};
