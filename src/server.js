import metadata from '../package.json' with {type:'json'};
import { desktopQQ } from './music/qq-play.js';
import { createSongBox } from './app.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function openConsole(port) {
  const url = 'http://127.0.0.1:' + port + '/console';
  const command =
    process.platform === 'win32'
      ? 'rundll32.exe'
      : process.platform === 'darwin'
        ? '/usr/bin/open'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => console.log('请在浏览器打开 ' + url));
  child.unref();
}

let service;
let port;
try {
  try {
    if (process.env.BILISONGBOX_DESKTOP_SMOKE !== '1') process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (metadata.songboxAuthOrigin) process.env.BILISONGBOX_AUTH_ORIGIN = metadata.songboxAuthOrigin;
  const raw = process.env.BILISONGBOX_PORT || '17321';
  port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('BILISONGBOX_PORT 需要合法端口号');
  service = await createSongBox({preferWeb:true,
    qqLookup:process.send ? (id,signal)=>desktopQQ(process,id,signal) : undefined});
  const bound = await service.listen(port);
  console.log(
    'BiliSongBox 已启动\n控制台 http://127.0.0.1:' +
      bound +
      '/console\n直播叠加页 http://127.0.0.1:' +
      bound +
      '/overlay',
  );
  if (process.argv.includes('--open')) openConsole(bound);
  // Only a child of the desktop app has an IPC channel. The portable
  // launcher keeps its usual lifetime and can still be stopped with Ctrl+C.
  const stop = async () => {
    await service.close();
    if (process.connected) process.disconnect();
  };
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, stop);
  if (process.send) {
    process.once('disconnect', stop);
    if (process.connected) process.send({type:'ready', port:bound}, err => { if (err) void stop(); });
    else await stop();
  }
} catch (err) {
  if (service) await service.close();
  if (process.connected) {
    const message = err.code === 'EADDRINUSE' ? '端口已占用，请退出运行中的旧版点歌机' :
      err.message.includes('数据目录') ? '另一实例正在使用数据目录，请先退出旧版点歌机' : '本机点歌服务启动失败';
    process.send({type:'error', message}, () => { if (process.connected) process.disconnect(); });
  }
  let existing = false;
  if (
    process.argv.includes('--open') &&
    port > 0 &&
    (err.code === 'EADDRINUSE' || err.message.includes('数据目录'))
  ) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/v1/health', {
        signal: AbortSignal.timeout(1500),
      });
      const info = await res.json();
      if (info.application === 'BiliSongBox' && info.alive === true)
        existing = info.version===metadata.version ? 'same' : 'different';
    } catch {}
  }
  if (existing==='different') {
    console.error('本机还有其他版本的点歌机运行中。请先关闭旧版启动窗口，再双击新版启动文件。');
    process.exitCode=1;
  } else if (existing) openConsole(port);
  else {
    console.error(
      '启动失败，' + (err.code === 'EADDRINUSE' ? '端口正在使用，请检查已运行的实例' : err.message),
    );
    process.exitCode = 1;
  }
}
