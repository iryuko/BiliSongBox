import metadata from '../package.json' with {type:'json'};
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
    process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const raw = process.env.BILISONGBOX_PORT || '17321';
  port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('BILISONGBOX_PORT 需要合法端口号');
  service = await createSongBox({preferWeb:true});
  const bound = await service.listen(port);
  console.log(
    'BiliSongBox 已启动\n控制台 http://127.0.0.1:' +
      bound +
      '/console\n直播叠加页 http://127.0.0.1:' +
      bound +
      '/overlay',
  );
  if (process.argv.includes('--open')) openConsole(bound);
  for (const event of ['SIGINT', 'SIGTERM'])
    process.once(event, async () => {
      await service.close();
    });
} catch (err) {
  if (service) await service.close();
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
